import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';

/**
 * Minimal in-memory stand-in for the Prisma delegates the community services
 * and repositories touch. Enough of the query language for the safety flow
 * spec: equality, null, in / notIn / lt / lte / gt / gte / not, OR / AND,
 * composite unique keys, to-one relation filters, `some` on to-many
 * relations, nested select, orderBy, take, distinct, groupBy with _count and _max. It is deliberately strict: an
 * unknown delegate method throws so the spec cannot pass by accident.
 *
 * Transactions (B-610-13) behave like Postgres for what the specs assert:
 *  - the callback gets a separate transaction client (no `$transaction`);
 *  - a throw inside the callback, or a failing `beforeCommit` hook (a lost
 *    connection / process death before COMMIT), rolls back EVERY write made
 *    through that client, restoring the exact rows the tests hold;
 *  - a write through the ROOT client while a transaction is open throws: on
 *    Postgres it would commit on another connection, outside the
 *    transaction, so code that is meant to be atomic cannot pass by
 *    accident.
 */

export type Row = Record<string, unknown>;
type Where = Record<string, unknown>;
interface Args {
  where?: Where;
  select?: Record<string, unknown>;
  orderBy?: unknown;
  take?: number;
  distinct?: string[];
  /** groupBy: the fields to group on, and the `_count: { _all: true }` and `_max: { field: true }` it returns per group. */
  by?: string[];
  _count?: Record<string, boolean>;
  _max?: Record<string, boolean>;
  data?: Row;
  create?: Row;
  update?: Row;
}

const OPS = new Set([
  'in',
  'notIn',
  'lt',
  'lte',
  'gt',
  'gte',
  'not',
  'equals',
  'some',
  'startsWith',
  'path',
]);

/** relation name -> [table, local fk field, remote field] */
const TO_ONE: Record<string, [string, string, string]> = {
  workspace: ['communityWorkspace', 'workspace_id', 'id'],
  cohort: ['communityCohort', 'cohort_id', 'id'],
  blocked: ['user', 'blocked_id', 'id'],
  blocker: ['user', 'blocker_id', 'id'],
  sender: ['user', 'sender_id', 'id'],
  author: ['user', 'author_id', 'id'],
  user: ['user', 'user_id', 'id'],
  client: ['user', 'client_id', 'id'],
  coach: ['user', 'coach_id', 'id'],
};
const TO_MANY: Record<string, [string, string]> = {
  memberships: ['communityMembership', 'workspace_id'],
  // MAIN-1185: main's count rule (common/count-rule.ts) filters people with notInBlockWith (messaging/block-pair.ts):
  // `blocks_set: { none }` and `blocks_received: { none }` on User.
  blocks_set: ['userBlock', 'blocker_id'],
  blocks_received: ['userBlock', 'blocked_id'],
  cohorts: ['communityCohort', 'workspace_id'],
  // COMMUNITY-ALERT-BE: a space's own rows; `memberships` alone is a workspace's.
  'communityCohort.memberships': ['communityMembership', 'cohort_id'],
};
const toMany = (table: string, k: string): [string, string] | undefined =>
  TO_MANY[`${table}.${k}`] ?? TO_MANY[k];

let clock = Date.UTC(2026, 8, 1, 12, 0, 0);
function nextDate(): Date {
  clock += 1000;
  return new Date(clock);
}

const DEFAULTS: Record<string, () => Row> = {
  communityPost: () => ({
    cohort_id: null,
    pinned_at: null,
    deleted_at: null,
    edited_at: null,
    media_asset_id: null,
    visibility: 'active',
  }),
  communityMessage: () => ({
    cohort_id: null,
    dm_key: null,
    recipient_user_id: null,
    plan_context_type: null,
    plan_context_id: null,
    plan_context_payload: null,
    deleted_at: null,
    edited_at: null,
    coach_replied_at: null,
    voice_storage_key: null,
    voice_duration_seconds: null,
    voice_transcript: null,
  }),
  communityModerationAction: () => ({
    actor_id: null,
    action: null,
    notes: null,
    resolved_at: null,
  }),
  userBlock: () => ({}),
  communityWin: () => ({ coach_id: null, visibility: 'circle', hidden_at: null }),
  communityVoiceNote: () => ({
    cohort_id: null,
    conversation_id: null,
    waveform_peaks: null,
    soft_deleted_at: null,
  }),
  communitySearchEntry: () => ({ softDeletedAt: null }),
  communityMembership: () => ({
    dm_enabled: null,
    removed_at: null,
    last_read_message_at: null,
    notify_level: null,
  }),
  communityWorkspaceBan: () => ({
    banned_by_id: null,
    moderation_action_id: null,
    lifted_at: null,
    lifted_by_id: null,
  }),
  notification: () => ({ payload: null, deep_link: null, read_at: null }),
  communityVoiceErasure: () => ({
    attempts: 0,
    last_error: null,
    completed_at: null,
    next_attempt_at: new Date(clock),
  }),
};

const WRITE_METHODS = new Set(['create', 'update', 'updateMany', 'upsert', 'deleteMany']);

interface TableSnapshot {
  array: Row[];
  rows: Array<[Row, Row]>;
}

export class InMemoryPrisma {
  readonly tables: Record<string, Row[]> = {};
  /** Open interactive transactions (root writes are refused while > 0). */
  openTransactions = 0;
  /**
   * Called after a transaction callback resolves and before it "commits".
   * A throw here rolls the transaction back (lost connection / process death
   * before COMMIT). Tests set it; null = commit.
   */
  beforeCommit: ((writes: string[]) => void) | null = null;

  constructor() {
    const handler: ProxyHandler<InMemoryPrisma> = {
      get: (target, prop: string) => {
        if (prop in target) return Reflect.get(target, prop);
        return target.delegate(prop);
      },
    };
    return new Proxy(this, handler);
  }

  table(name: string): Row[] {
    if (!this.tables[name]) this.tables[name] = [];
    return this.tables[name];
  }

  seed(name: string, row: Row): Row {
    const full = {
      id: randomUUID(),
      created_at: nextDate(),
      updated_at: new Date(clock),
      ...(DEFAULTS[name]?.() ?? {}),
      ...row,
    };
    this.table(name).push(full);
    return full;
  }

  /** C6-WINS-MOVE app.community_author_stays: the author no longer belongs to the community of this place. */
  authorLeft(workspaceId: string, spaceId: string | null, a: string): boolean {
    const w = this.table('communityWorkspace').find((r) => r.id === workspaceId);
    const u = this.table('user').find((r) => r.id === a);
    return (
      !!w &&
      !!u &&
      u.role === 'student' &&
      (u.coach_id ?? null) !== (w.coach_id ?? null) &&
      !this.table('communityCohort').some((c) => c.id === spaceId && c.visibility === 'public') &&
      !this.table('communityMembership').some(
        (m) =>
          m.workspace_id === w.id &&
          m.user_id === a &&
          m.role !== 'student' &&
          m.status !== 'removed',
      )
    );
  }

  /** (#168-4) NOT app.community_author_unbanned: an active ban on the author in that community. */
  authorBanned(workspaceId: string, a: string): boolean {
    return this.table('communityWorkspaceBan').some(
      (b) => b.workspace_id === workspaceId && b.user_id === a && b.lifted_at == null,
    );
  }

  /** app.users_in_block: a block either way between the two people. */
  inBlock(x: string, y: string): boolean {
    return this.table('userBlock').some(
      (b) =>
        (b.blocker_id === x && b.blocked_id === y) || (b.blocker_id === y && b.blocked_id === x),
    );
  }

  /**
   * COMMUNITY-DM-RULES-BE app.community_dm_former_client (20270502011600, 203-D12): the workspace's coach and a student
   * who is no longer that coach's client, still in the community (an active row in a space of it that is not public,
   * not archived and active; a student's package space only with a live purchase, which this store never holds; no
   * live ban) and with a DM thread between the two there (either direction, deleted or not). A space seeded without a
   * visibility or status reads as the column defaults (members, active).
   */
  dmFormerClient(workspaceId: string, coachId: string, clientId: string): boolean {
    const w = this.table('communityWorkspace').find((r) => r.id === workspaceId);
    const u = this.table('user').find((r) => r.id === clientId);
    if (!w || !u || !coachId || clientId === coachId || w.coach_id !== coachId) return false;
    if (
      u.role !== 'student' ||
      (u.coach_id ?? null) === w.coach_id ||
      this.authorBanned(workspaceId, clientId)
    )
      return false;
    const inCommunity = this.table('communityMembership').some((m) => {
      const c = this.table('communityCohort').find((s) => s.id === m.cohort_id);
      const visibility = (c?.visibility ?? 'members') as string;
      return (
        !!c &&
        m.workspace_id === workspaceId &&
        m.user_id === clientId &&
        m.status === 'active' &&
        c.workspace_id === workspaceId &&
        visibility !== 'public' &&
        c.archived_at == null &&
        (c.status ?? 'active') === 'active' &&
        (m.role !== 'student' || visibility !== 'package')
      );
    });
    const thread = this.table('communityMessage').some(
      (t) =>
        t.workspace_id === workspaceId &&
        t.scope === 'dm' &&
        ((t.sender_id === coachId && t.recipient_user_id === clientId) ||
          (t.sender_id === clientId && t.recipient_user_id === coachId)),
    );
    return inCommunity && thread;
  }

  /**
   * The raw SQL readers the community code runs, answered from the tables by RAW_SQL_BRANCHES: the first branch
   * whose marker the SQL holds answers it, and it is handed only the predicates it lists in `reads`, each true only
   * when the SQL names it (LO-1185 B2, LO-1185R2 B1). Both are read in the active SQL only (activeSql, LS-1185R3
   * B3): a predicate or marker inside a comment or a string literal is not asked for. A real query that drops a
   * rule, or comments it out, therefore makes the specs that run it red instead of being covered by this double;
   * SQL no branch knows is refused.
   */
  async $queryRaw(strings: TemplateStringsArray, ...values: unknown[]): Promise<Row[]> {
    const sql = activeSql(strings);
    const hit = RAW_SQL_BRANCHES.find((b) => sql.includes(b.marker));
    if (!hit) throw new Error('InMemoryPrisma: unsupported $queryRaw');
    const asks: Partial<Record<RawSqlAsk, boolean>> = {};
    for (const k of hit.reads) asks[k] = sql.includes(RAW_SQL_ASKS[k]);
    return hit.answer(this, asks, values);
  }

  async $transaction<T>(fn: (tx: InMemoryPrisma) => Promise<T>): Promise<T> {
    const snapshot = this.snapshot();
    const writes: string[] = [];
    const tx = new Proxy(this, {
      get: (target, prop: string) => {
        if (prop === '$transaction') return undefined;
        if (prop in target) return Reflect.get(target, prop);
        return target.delegate(prop, writes);
      },
    });
    this.openTransactions += 1;
    try {
      const out = await fn(tx);
      this.beforeCommit?.(writes);
      return out;
    } catch (err) {
      this.restore(snapshot);
      throw err;
    } finally {
      this.openTransactions -= 1;
    }
  }

  private snapshot(): Record<string, TableSnapshot> {
    const snap: Record<string, TableSnapshot> = {};
    for (const [name, array] of Object.entries(this.tables)) {
      snap[name] = { array, rows: array.map((r) => [r, structuredClone(r)]) };
    }
    return snap;
  }

  /** Roll back in place: the same array and row objects, original fields. */
  private restore(snap: Record<string, TableSnapshot>): void {
    for (const name of Object.keys(this.tables)) {
      if (!snap[name]) delete this.tables[name];
    }
    for (const [name, { array, rows }] of Object.entries(snap)) {
      array.length = 0;
      for (const [row, fields] of rows) {
        for (const k of Object.keys(row)) delete row[k];
        Object.assign(row, fields);
        array.push(row);
      }
      this.tables[name] = array;
    }
  }

  private matches(name: string, row: Row, where: Where | undefined): boolean {
    if (!where) return true;
    for (const [k, v] of Object.entries(where)) {
      if (k === 'OR') {
        if (!(v as Where[]).some((w) => this.matches(name, row, w))) return false;
        continue;
      }
      if (k === 'AND') {
        if (!(v as Where[]).every((w) => this.matches(name, row, w))) return false;
        continue;
      }
      if (k === 'NOT') {
        if ([v].flat().some((w) => this.matches(name, row, w as Where))) return false;
        continue;
      }
      const cell = row[k];
      if (v === null) {
        if (cell !== null && cell !== undefined) return false;
        continue;
      }
      if (typeof v === 'object' && !(v instanceof Date) && !Array.isArray(v)) {
        const obj = v as Record<string, unknown>;
        const keys = Object.keys(obj);
        if (keys.length > 0 && keys.every((op) => OPS.has(op)) && !(k in TO_MANY)) {
          if (!this.ops(cell, obj)) return false;
          continue;
        }
        if (TO_ONE[k]) {
          const [t, fk, remote] = TO_ONE[k];
          const target = this.table(t).find((r) => r[remote] === row[fk]);
          if (!target || !this.matches(t, target, obj)) return false;
          continue;
        }
        const many = toMany(name, k);
        if (many) {
          const [t, fk] = many;
          const children = this.table(t).filter((r) => r[fk] === row.id);
          const some = obj.some as Where | undefined;
          if (some && !children.some((c) => this.matches(t, c, some))) return false;
          const none = obj.none as Where | undefined;
          if (none && children.some((c) => this.matches(t, c, none))) return false;
          const every = obj.every as Where | undefined;
          if (every && !children.every((c) => this.matches(t, c, every))) return false;
          continue;
        }
        // composite unique key (e.g. id_created_at, cohort_id_user_id)
        if (!this.matches(name, row, obj)) return false;
        continue;
      }
      if (!eq(cell, v)) return false;
    }
    return true;
  }

  private ops(value: unknown, o: Record<string, unknown>): boolean {
    // A JSON column's `path`: the condition is on the value at that path.
    const at = (v: unknown, k: string) => (v as Row | null | undefined)?.[k];
    const cell = 'path' in o ? (o.path as string[]).reduce<unknown>(at, value) : value;
    if ('startsWith' in o && !(typeof cell === 'string' && cell.startsWith(o.startsWith as string)))
      return false;
    if ('equals' in o && !eq(cell, o.equals)) return false;
    if ('in' in o && !(o.in as unknown[]).some((x) => eq(cell, x))) return false;
    if ('notIn' in o && (o.notIn as unknown[]).some((x) => eq(cell, x))) return false;
    if ('not' in o) {
      if (o.not === null ? cell === null || cell === undefined : eq(cell, o.not)) return false;
    }
    const c = cell instanceof Date ? cell.getTime() : (cell as number);
    const n = (x: unknown) => (x instanceof Date ? x.getTime() : (x as number));
    if ('lt' in o && !(c < n(o.lt))) return false;
    if ('lte' in o && !(c <= n(o.lte))) return false;
    if ('gt' in o && !(c > n(o.gt))) return false;
    if ('gte' in o && !(c >= n(o.gte))) return false;
    return true;
  }

  private project(name: string, row: Row, select?: Record<string, unknown>): Row {
    if (!select) return { ...row };
    const out: Row = {};
    for (const [k, v] of Object.entries(select)) {
      if (!v) continue;
      if (TO_ONE[k] && typeof v === 'object') {
        const [t, fk, remote] = TO_ONE[k];
        const target = this.table(t).find((r) => r[remote] === row[fk]);
        out[k] = target
          ? this.project(t, target, (v as { select?: Record<string, unknown> }).select)
          : null;
      } else if (toMany(name, k) && typeof v === 'object') {
        const [t, fk] = toMany(name, k)!;
        const { where, select: of } = v as { where?: Where; select?: Record<string, unknown> };
        out[k] = this.table(t)
          .filter((r) => r[fk] === row.id && this.matches(t, r, where))
          .map((r) => this.project(t, r, of));
      } else {
        out[k] = row[k];
      }
    }
    return out;
  }

  private sort(rows: Row[], orderBy: unknown): Row[] {
    if (!orderBy) return rows;
    const specs = (Array.isArray(orderBy) ? orderBy : [orderBy]) as Array<
      Record<string, 'asc' | 'desc'>
    >;
    return [...rows].sort((a, b) => {
      for (const spec of specs) {
        const [k, dir] = Object.entries(spec)[0];
        const av = a[k] instanceof Date ? (a[k] as Date).getTime() : (a[k] as number);
        const bv = b[k] instanceof Date ? (b[k] as Date).getTime() : (b[k] as number);
        if (av === bv) continue;
        if (av === null || av === undefined) return 1;
        if (bv === null || bv === undefined) return -1;
        return (av < bv ? -1 : 1) * (dir === 'desc' ? -1 : 1);
      }
      return 0;
    });
  }

  private delegate(
    name: string,
    txWrites?: string[],
  ): Record<string, (args?: Args) => Promise<unknown>> {
    const methods = this.delegateMethods(name);
    const guarded: Record<string, (args?: Args) => Promise<unknown>> = {};
    for (const [method, impl] of Object.entries(methods)) {
      if (!WRITE_METHODS.has(method)) {
        guarded[method] = impl;
        continue;
      }
      guarded[method] = async (args?: Args) => {
        if (txWrites) {
          txWrites.push(`${name}.${method}`);
        } else if (this.openTransactions > 0) {
          throw new Error(
            `InMemoryPrisma: ${name}.${method} went through the root client while a transaction is open; on Postgres it would commit outside that transaction`,
          );
        }
        return impl(args);
      };
    }
    return guarded;
  }

  private delegateMethods(name: string): Record<string, (args?: Args) => Promise<unknown>> {
    const rows = () => this.table(name);
    const find = (args: Args = {}) => rows().filter((r) => this.matches(name, r, args.where));
    const apply = (r: Row, data: Row) => {
      for (const [k, v] of Object.entries(data)) r[k] = v;
      r.updated_at = new Date(clock);
    };
    return {
      findUnique: async (a = {}) => {
        const r = find(a)[0];
        return r ? this.project(name, r, a.select) : null;
      },
      findFirst: async (a = {}) => {
        const r = this.sort(find(a), a.orderBy)[0];
        return r ? this.project(name, r, a.select) : null;
      },
      findMany: async (a = {}) => {
        let out = this.sort(find(a), a.orderBy);
        if (a.distinct?.length) {
          const seen = new Set<string>();
          out = out.filter((r) => {
            const k = JSON.stringify((a.distinct as string[]).map((f) => r[f] ?? null));
            return seen.has(k) ? false : (seen.add(k), true);
          });
        }
        if (typeof a.take === 'number') out = out.slice(0, a.take);
        return out.map((r) => this.project(name, r, a.select));
      },
      count: async (a = {}) => find(a).length,
      groupBy: async (a = {}) => {
        const groups = new Map<string, Row[]>();
        for (const r of find(a)) {
          const k = JSON.stringify((a.by ?? []).map((f) => r[f] ?? null));
          groups.set(k, [...(groups.get(k) ?? []), r]);
        }
        return [...groups.values()].map((rs) => ({
          ...Object.fromEntries((a.by ?? []).map((f) => [f, rs[0][f] ?? null])),
          ...(a._count ? { _count: { _all: rs.length } } : {}),
          ...(a._max
            ? {
                _max: Object.fromEntries(
                  Object.keys(a._max).map((f) => [f, this.sort(rs, { [f]: 'desc' })[0][f] ?? null]),
                ),
              }
            : {}),
        }));
      },
      create: async (a = {}) => {
        // The primary key, as Postgres holds it.
        if (a.data?.id !== undefined && rows().some((r) => r.id === a.data!.id))
          throw Object.assign(new Error(`${name}.create: id taken`), { code: 'P2002' });
        // UserBlock_pair_key: one row for a pair.
        const { blocker_id, blocked_id } = a.data ?? {};
        if (
          name === 'userBlock' &&
          rows().some((r) => r.blocker_id === blocker_id && r.blocked_id === blocked_id)
        )
          throw new Prisma.PrismaClientKnownRequestError('userBlock.create: pair taken', {
            code: 'P2002',
            clientVersion: 'test',
          });
        return this.project(name, this.seed(name, a.data ?? {}), a.select);
      },
      update: async (a = {}) => {
        const r = find(a)[0];
        if (!r) throw new Error(`${name}.update: no row`);
        apply(r, a.data ?? {});
        return this.project(name, r, a.select);
      },
      updateMany: async (a = {}) => {
        const hit = find(a);
        hit.forEach((r) => apply(r, a.data ?? {}));
        return { count: hit.length };
      },
      upsert: async (a = {}) => {
        const r = find(a)[0];
        if (r) {
          apply(r, a.update ?? {});
          return { ...r };
        }
        return this.seed(name, a.create ?? {});
      },
      deleteMany: async (a = {}) => {
        const keep = rows().filter((r) => !this.matches(name, r, a.where));
        const count = rows().length - keep.length;
        this.tables[name] = keep;
        return { count };
      },
    };
  }
}

function eq(a: unknown, b: unknown): boolean {
  if (a instanceof Date && b instanceof Date) return a.getTime() === b.getTime();
  return a === b;
}

/**
 * The SQL Postgres runs from a tagged template's text (LS-1185R3 B3): every comment (`--` to the end of the line,
 * `/* ... *\/`, nested as Postgres nests them) is cut out and every string literal ('...', E'...', $$...$$,
 * $tag$...$tag$) is emptied, so a predicate, marker or table named only there is not asked for. Quoted identifiers
 * ("deleted_at") stay as written. Each ${} value is a bind parameter, so it joins the parts as one.
 */
export function activeSql(strings: readonly string[]): string {
  const s = strings.join(' $0 ');
  let out = '';
  let i = 0;
  while (i < s.length) {
    const c = s[i];
    const next = s[i + 1];
    if (c === '-' && next === '-') {
      const end = s.indexOf('\n', i);
      i = end < 0 ? s.length : end;
      out += ' ';
    } else if (c === '/' && next === '*') {
      let depth = 1;
      i += 2;
      while (i < s.length && depth > 0) {
        const pair = s.slice(i, i + 2);
        depth += pair === '/*' ? 1 : pair === '*/' ? -1 : 0;
        i += pair === '/*' || pair === '*/' ? 2 : 1;
      }
      out += ' ';
    } else if (c === "'") {
      // E'...' takes backslash escapes; every form takes '' for a quote.
      const escapes = /[eE]/.test(s[i - 1] ?? '') && !/\w/.test(s[i - 2] ?? '');
      i += 1;
      while (i < s.length) {
        if (escapes && s[i] === '\\') i += 2;
        else if (s[i] === "'" && s[i + 1] === "'") i += 2;
        else if (s[i] === "'") break;
        else i += 1;
      }
      i += 1;
      out += "''";
    } else if (c === '"') {
      // A quoted identifier is SQL, kept whole ("" is a quote inside it).
      let j = i + 1;
      while (j < s.length && !(s[j] === '"' && s[j + 1] !== '"')) j += s[j] === '"' ? 2 : 1;
      out += s.slice(i, j + 1);
      i = j + 1;
    } else if (
      c === '$' &&
      !/\w/.test(s[i - 1] ?? '') &&
      /^\$(?:[A-Za-z_]\w*)?\$/.test(s.slice(i))
    ) {
      const tag = (/^\$(?:[A-Za-z_]\w*)?\$/.exec(s.slice(i)) as RegExpExecArray)[0];
      const end = s.indexOf(tag, i + tag.length);
      i = end < 0 ? s.length : end + tag.length;
      out += "''";
    } else {
      out += c;
      i += 1;
    }
  }
  return out;
}

/** The predicates a raw SQL text can name; a branch reads one only when it lists it, true only when the SQL names it. */
export const RAW_SQL_ASKS = {
  stays: 'app.community_author_stays',
  unbanned: 'app.community_author_unbanned',
  block: 'app.users_in_block',
  live: '"deleted_at" IS NULL',
  access: 'app.community_can_access',
  // COMMUNITY-GUARDS-BE: a community's coach whose role may not coach today is not its coach.
  coachRole: '"role" NOT IN',
} as const;
export type RawSqlAsk = keyof typeof RAW_SQL_ASKS;

export interface RawSqlBranch {
  /** The src reader whose SQL this branch answers. */
  reader: string;
  /** Text only that reader's SQL holds (the first branch whose marker matches answers). */
  marker: string;
  /** Every predicate the answer reads from `asks`; it is handed no other. */
  reads: readonly RawSqlAsk[];
  answer(db: InMemoryPrisma, asks: Partial<Record<RawSqlAsk, boolean>>, values: unknown[]): Row[];
}

/**
 * LO-1185R2 B1 class: every $queryRaw branch of the double, the SQL shape it answers and the predicates it reads.
 * test/community/access/member-content-double.spec.ts holds each branch to "no rule its SQL does not name" and runs
 * the removal sweep (each predicate cut from the real reader's SQL turns that reader's check red).
 */
export const RAW_SQL_BRANCHES: readonly RawSqlBranch[] = [
  {
    reader: 'authorsWhoLeft (src/community/community-space-access.ts)',
    marker: 'WITH t AS MATERIALIZED',
    reads: ['live', 'stays', 'unbanned', 'block'],
    // [space, author] pairs of these spaces' rows whose author is gone or in a block with the viewer.
    answer(db, asks, values) {
      const [spaceIds, , viewer] = values as [string[], string[], string];
      const pairs = new Map<string, Row>();
      for (const r of [...db.table('communityMessage'), ...db.table('communityPost')]) {
        const a = (r.sender_id ?? r.author_id) as string;
        if (spaceIds.includes(r.cohort_id as string) && (!asks.live || r.deleted_at == null)) {
          pairs.set(`${r.cohort_id}:${a}`, { w: r.workspace_id, s: r.cohort_id, a });
        }
      }
      return [...pairs.values()]
        .filter(
          (p) =>
            (asks.stays && db.authorLeft(p.w as string, p.s as string, p.a as string)) ||
            (asks.unbanned && db.authorBanned(p.w as string, p.a as string)) ||
            (asks.block && db.inBlock(viewer, p.a as string)),
        )
        .map((p) => ({ s: p.s, a: p.a }));
    },
  },
  {
    reader: 'unbannedSpaces (src/community/community-public-row.ts)',
    marker: 'AS t("id", "w")',
    reads: ['unbanned'],
    // The spaces whose community has no active ban on the viewer; without the ban line, every space.
    answer(db, asks, values) {
      const [ids, ws, viewer] = values as [string[], string[], string];
      return ids.flatMap((id, n) =>
        asks.unbanned && db.authorBanned(ws[n], viewer) ? [] : [{ id }],
      );
    },
  },
  {
    // FR-1173 rule D report readers: this store models no one on another community's team or coaching a member
    // there; test/rls/community-rule-d-readers-rls.spec.ts runs that SQL on Postgres.
    reader: 'CommunityModerationRepository.listForRuleDReader (src/community/moderation)',
    marker: '"community_moderation_actions" a',
    reads: [],
    answer: () => [],
  },
  {
    reader: 'rowsByAuthorsWhoStay (src/community/community-space-access.ts)',
    marker: 'WITH ORDINALITY',
    reads: ['stays', 'unbanned'],
    // The positions of the [workspace, space, author] triples the query keeps.
    answer(db, asks, values) {
      const [ws, spaces, authors] = values as [string[], string[], string[]];
      return authors.flatMap((a, n) =>
        (asks.stays && db.authorLeft(ws[n], spaces[n] || null, a)) ||
        (asks.unbanned && db.authorBanned(ws[n], a))
          ? []
          : [{ n }],
      );
    },
  },
  {
    // COMMUNITY-DM-RULES-BE (#203-E49, 203-D12): the coach and a former client who keep their DM thread. The function
    // is the rule, so it is the marker (as app.community_can_access). Listed before that branch: a SQL text that
    // names both is this reader's.
    reader: 'CommunityAccessService.formerClientsIn (src/community/community-access.service.ts)',
    marker: 'app.community_dm_former_client',
    reads: [],
    // The clients of the [coach, client] pairs the function lets keep their thread. The coach's role (the query's
    // second condition) is not modelled here: test/rls/community-coach-role-rls.spec.ts runs it on Postgres.
    answer(db, _rules, values) {
      const [coaches, clients, workspaceId] = values as [string[], string[], string];
      return clients.flatMap((k, i) =>
        db.dmFormerClient(workspaceId, coaches[i], k) ? [{ id: k }] : [],
      );
    },
  },
  {
    reader: 'spacesOpenTo (src/community/community-space-access.ts)',
    marker: 'app.community_can_access',
    reads: ['access', 'coachRole'],
    // app.community_can_access (20270502005600): the space's coach, or a member in good standing who is not banned
    // and, for a student, still coached by the community's coach. The function is the rule, so it is the marker.
    answer(db, asks, values) {
      const [spaces, people, listed] = values as [string[], string[], boolean | undefined];
      if (!asks.access) return [];
      return spaces.flatMap((c, i) => {
        const u = people[i];
        const ws = db
          .table('communityWorkspace')
          .find((w) =>
            db.table('communityCohort').some((r) => r.id === c && r.workspace_id === w.id),
          );
        const person = db.table('user').find((p) => p.id === u);
        const lostRole =
          asks.coachRole &&
          ws?.coach_id === u &&
          !['coach', 'owner'].includes(person?.role as string);
        const open =
          !!ws &&
          !lostRole &&
          (ws.coach_id === u ||
            (!db.authorBanned(ws.id as string, u) &&
              db
                .table('communityMembership')
                .some(
                  (m) =>
                    m.cohort_id === c &&
                    m.user_id === u &&
                    (m.status === 'active' || (!!listed && m.status !== 'removed')) &&
                    (m.role !== 'student' ||
                      db.table('user').some((p) => p.id === u && p.coach_id === ws.coach_id)),
                )));
        return open ? [{ k: `${c}:${u}` }] : [];
      });
    },
  },
];
