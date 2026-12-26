/**
 * S-SCHED-2 in-memory Prisma double for the scheduling surface.
 *
 * Models just enough of Postgres to exercise the booking integrity rules in
 * unit tests:
 *   - where-filters used by the scheduling services (equality, in, not,
 *     lt/lte/gt/gte, null, `session_type: { is: {...} }`),
 *   - `$transaction(fn)` handing `fn` a transaction view whose
 *     `$executeRaw\`SELECT pg_advisory_xact_lock(...)\`` really serialises
 *     callers on the same key until the transaction callback settles
 *     (`enforceLock`),
 *   - the CoachingSession_no_overlapping_active_booking exclusion constraint
 *     on create/update/updateMany (`enforceExclusion`), raised with the
 *     constraint name in the message like Postgres does.
 * Every delegate method is async, so concurrent service calls interleave at
 * each await exactly as they would against a real pool; the control test
 * turns both guards off to prove the harness can reproduce a double booking.
 */
import * as fs from 'fs';
import * as path from 'path';
import { PrismaService } from '../../src/prisma.service';
import { ADVISORY_LOCK_NAMESPACE_COACH_CALENDAR } from '../../src/scheduling/scheduling-session-lifecycle.service';

type Row = Record<string, unknown>;

// S-SCHED-5 (B-634-7): the delivery-status values the real database accepts,
// read from the migration's own NotificationDeliveryLog_status_check, so a
// status the CHECK does not allow fails here exactly as it fails in Postgres.
export function migrationDeliveryStatuses(): string[] {
  const sql = fs.readFileSync(
    path.resolve(
      __dirname,
      '..',
      '..',
      'prisma',
      'migrations',
      '20270222000000_scheduling_lifecycle_integrity',
      'migration.sql',
    ),
    'utf8',
  );
  const m =
    /"NotificationDeliveryLog_status_check"\s*CHECK\s*\(\s*"status"\s+IN\s*\(([^)]*)\)/.exec(sql);
  if (!m)
    throw new Error('NotificationDeliveryLog_status_check not found in migration 20270222000000');
  return [...m[1].matchAll(/'([^']+)'/g)].map((x) => x[1]);
}
const DELIVERY_STATUSES = new Set(migrationDeliveryStatuses());

function checkDeliveryStatus(data: Row): void {
  if (!('status' in data)) return;
  if (DELIVERY_STATUSES.has(String(data.status))) return;
  // Postgres 23514 check_violation, surfaced by Prisma as an unknown request error.
  throw Object.assign(
    new Error(
      `new row for relation "NotificationDeliveryLog" violates check constraint "NotificationDeliveryLog_status_check" (status=${String(data.status)})`,
    ),
    { code: '23514' },
  );
}

const OCCUPYING = new Set(['requested', 'scheduled', 'pending_provider']);

export interface FakeUserInput {
  id: string;
  name: string;
  role: 'student' | 'coach' | 'owner';
  coach_id?: string | null;
  timezone?: string | null;
}

function toMs(v: unknown): number {
  if (v instanceof Date) return v.getTime();
  if (typeof v === 'number') return v;
  if (typeof v === 'string') return new Date(v).getTime();
  return Number.NaN;
}

// Ordering for range operators: dates by instant, plain strings (ids) by
// code unit, the same total order the fake's ORDER BY uses.
function compare(a: unknown, b: unknown): number {
  if (typeof a === 'string' && typeof b === 'string') {
    const da = Date.parse(a);
    const db = Date.parse(b);
    if (Number.isNaN(da) || Number.isNaN(db)) return a < b ? -1 : a > b ? 1 : 0;
  }
  return toMs(a) - toMs(b);
}

function matchValue(value: unknown, cond: unknown): boolean {
  if (cond === undefined) return true;
  if (cond === null) return value === null || value === undefined;
  if (cond instanceof Date) return toMs(value) === cond.getTime();
  if (typeof cond === 'object' && !Array.isArray(cond)) {
    for (const [op, arg] of Object.entries(cond as Row)) {
      switch (op) {
        case 'equals':
          if (!matchValue(value, arg)) return false;
          break;
        case 'in':
          if (!Array.isArray(arg) || !arg.includes(value)) return false;
          break;
        case 'not':
          if (matchValue(value, arg)) return false;
          break;
        case 'lt':
          if (!(compare(value, arg) < 0)) return false;
          break;
        case 'lte':
          if (!(compare(value, arg) <= 0)) return false;
          break;
        case 'gt':
          if (!(compare(value, arg) > 0)) return false;
          break;
        case 'gte':
          if (!(compare(value, arg) >= 0)) return false;
          break;
        default:
          throw new TypeError(`scheduling-fake-db: unsupported operator ${op}`);
      }
    }
    return true;
  }
  return value === cond;
}

export class SchedulingFakeDb {
  users: Row[] = [];
  sessionTypes: Row[] = [];
  availability: Row[] = [];
  overrides: Row[] = [];
  sessions: Row[] = [];
  subAssignments: Row[] = [];
  teamAssignments: Row[] = [];
  deliveryLogs: Row[] = [];
  /** S-SCHED-5: SchedulingJobLease rows (name is the primary key). */
  leases: Row[] = [];
  /** Rows of UserBlock, for a query that asks for a person "in no block with". */
  blocks: Array<{ blocker_id: string; blocked_id: string }> = [];

  enforceLock = true;
  enforceExclusion = true;
  lockKeys: string[] = [];

  private seq = 0;
  private readonly locks = new Map<string, Promise<void>>();

  // ── seed helpers ─────────────────────────────────────────────────

  addUser(u: FakeUserInput): void {
    this.users.push({
      id: u.id,
      name: u.name,
      role: u.role,
      coach_id: u.coach_id ?? null,
      coach_profile: u.role === 'coach' ? { timezone: u.timezone ?? 'America/Los_Angeles' } : null,
      profile: { avatar_url: null },
    });
  }

  addSessionType(t: {
    id: string;
    coach_id: string;
    name: string;
    duration_minutes: number;
    auto_approve?: boolean;
    is_welcome?: boolean;
    default_meeting_url?: string | null;
    archived_at?: Date | null;
  }): void {
    this.sessionTypes.push({
      description: null,
      default_video_provider: 'stub',
      created_at: new Date(Date.UTC(2026, 0, 1, 0, 0, this.sessionTypes.length)),
      updated_at: new Date(),
      auto_approve: false,
      is_welcome: false,
      default_meeting_url: null,
      archived_at: null,
      ...t,
    });
  }

  addWindow(
    coachId: string,
    day: number,
    startMinute: number,
    endMinute: number,
    typeId: string | null = null,
  ): void {
    this.availability.push({
      id: `av-${++this.seq}`,
      coach_id: coachId,
      day_of_week: day,
      start_minute: startMinute,
      end_minute: endMinute,
      session_type_id: typeId,
    });
  }

  addOverride(o: {
    coach_id: string;
    date: string;
    kind: 'holiday' | 'block' | 'extra';
    start_minute: number | null;
    end_minute: number | null;
  }): void {
    this.overrides.push({
      id: `ov-${++this.seq}`,
      note: null,
      ...o,
      date: new Date(`${o.date}T00:00:00.000Z`),
    });
  }

  addSession(
    s: Row & { id: string; coach_id: string; start_at: Date; end_at: Date; status: string },
  ): Row {
    const row = this.sessionDefaults(s);
    this.sessions.push(row);
    return row;
  }

  // ── matching ─────────────────────────────────────────────────────

  protected matches(row: Row, where: Row | undefined, table: 'session' | 'other'): boolean {
    if (!where) return true;
    for (const [key, cond] of Object.entries(where)) {
      if (key === 'OR') {
        if (!(cond as Row[]).some((w) => this.matches(row, w, table))) return false;
        continue;
      }
      if (key === 'AND') {
        if (!(cond as Row[]).every((w) => this.matches(row, w, table))) return false;
        continue;
      }
      // A User's own blocks, `none` of these (notInBlockWith, src/messaging/block-pair.ts).
      if (key === 'blocks_set' || key === 'blocks_received') {
        const side = key === 'blocks_set' ? 'blocker_id' : 'blocked_id';
        const own = this.blocks.filter((b) => b[side] === row.id);
        if (own.some((b) => this.matches(b, (cond as { none: Row }).none, 'other'))) return false;
        continue;
      }
      if (table === 'session' && key === 'session_type') {
        const is = (cond as { is?: Row }).is;
        const type = this.sessionTypes.find((t) => t.id === row.session_type_id);
        if (!type || !this.matches(type, is, 'other')) return false;
        continue;
      }
      if (table === 'session' && key === 'client') {
        const is = (cond as { is?: Row }).is;
        const client = this.users.find((u) => u.id === row.client_id);
        if (!client || !this.matches(client, is, 'other')) return false;
        continue;
      }
      if (!matchValue(row[key], cond)) return false;
    }
    return true;
  }

  private withSessionRelations(row: Row): Row {
    const type = this.sessionTypes.find((t) => t.id === row.session_type_id) ?? null;
    const coach = this.users.find((u) => u.id === row.coach_id) ?? null;
    const client = this.users.find((u) => u.id === row.client_id) ?? null;
    return {
      ...row,
      session_type: type,
      coach: coach ? { id: coach.id, name: coach.name, coach_profile: coach.coach_profile } : null,
      client: client ? { id: client.id, name: client.name } : null,
    };
  }

  private sessionDefaults(data: Row): Row {
    return {
      id: `sess-${++this.seq}`,
      client_id: null,
      session_type_id: null,
      status: 'requested',
      title: 'Session',
      coach_notes_md: null,
      client_recap_md: null,
      video_provider: 'stub',
      video_url: null,
      video_meeting_id: null,
      calendar_provider: 'stub',
      calendar_event_id: null,
      provider_idempotency_key: null,
      approved_at: null,
      ended_at: null,
      end_reason: null,
      request_expires_at: null,
      moved_from_start_at: null,
      moved_by_role: null,
      last_moved_at: null,
      series_id: null,
      created_at: new Date(),
      updated_at: new Date(),
      ...data,
    };
  }

  // Postgres EXCLUDE USING gist (coach_id WITH =, tsrange(start_at, end_at, '[)') WITH &&)
  // WHERE status IN ('requested','scheduled','pending_provider').
  private assertExclusion(candidate: Row, beside: Row[] = this.sessions): void {
    if (!this.enforceExclusion || !OCCUPYING.has(String(candidate.status))) return;
    const clash = beside.find(
      (s) =>
        s.id !== candidate.id &&
        s.coach_id === candidate.coach_id &&
        OCCUPYING.has(String(s.status)) &&
        toMs(s.start_at) < toMs(candidate.end_at) &&
        toMs(candidate.start_at) < toMs(s.end_at),
    );
    if (clash) {
      throw Object.assign(
        new TypeError(
          'conflicting key value violates exclusion constraint "CoachingSession_no_overlapping_active_booking"',
        ),
        { code: 'P2010', meta: { code: '23P01' } },
      );
    }
  }

  protected async tick(): Promise<void> {
    await new Promise<void>((resolve) => setImmediate(resolve));
  }

  // ── delegates ────────────────────────────────────────────────────

  user = {
    // The id and every other condition beside it, like Prisma.
    findUnique: async ({ where }: { where: Row & { id: string } }) => {
      await this.tick();
      const row = this.users.find((u) => u.id === where.id);
      return row && this.matches(row, where, 'other') ? row : null;
    },
    findMany: async (args: { where?: Row }) => {
      await this.tick();
      return this.users.filter((u) => this.matches(u, args.where, 'other'));
    },
  };

  // Zone provenance (recipient-timezone.ts, B-643-1 / B-647-1): the booking
  // emitter reads a zone the person supplied (timezone_updated_at stamped),
  // else a coach profile zone. `suppliedZones` holds what people supplied;
  // every coach publishes `coachZones.get(id)`, default America/Los_Angeles
  // (the zone these fixtures' availability is written in). No tick: zone
  // reads do not change the interleaving the race tests pin.
  suppliedZones = new Map<string, string>();
  coachZones = new Map<string, string | null>();

  notificationPreferences = {
    findUnique: async (args: { where: { user_id: string } }) => {
      const tz = this.suppliedZones.get(args.where.user_id);
      return tz ? { timezone: tz, timezone_updated_at: new Date('2026-01-01T00:00:00Z') } : null;
    },
  };

  coachProfile = {
    findUnique: async (args: { where: { user_id: string } }) => {
      const user = this.users.find((u) => u.id === args.where.user_id);
      if (!user || user.role !== 'coach') return null;
      const id = args.where.user_id;
      return {
        // S-AVAIL-122: booking options live on the user's coach_profile row.
        ...(user.coach_profile as Row | null),
        timezone: this.coachZones.has(id) ? this.coachZones.get(id) : 'America/Los_Angeles',
      };
    },
    // S-AVAIL-122: booking-options edits write onto the same coach_profile
    // object user.findUnique returns, so open slots see them at once.
    update: async (args: { where: { user_id: string }; data: Row }) => {
      await this.tick();
      const user = this.users.find((u) => u.id === args.where.user_id);
      const profile = user?.coach_profile as Row | null | undefined;
      if (!profile) throw new Error('CoachProfile not found');
      Object.assign(profile, args.data);
      return { ...profile };
    },
  };

  subCoachAssignment = {
    findFirst: async (args: { where?: Row }) => {
      await this.tick();
      return this.subAssignments.find((r) => this.matches(r, args.where, 'other')) ?? null;
    },
    findMany: async (args: { where?: Row }) => {
      await this.tick();
      return this.subAssignments.filter((r) => this.matches(r, args.where, 'other'));
    },
  };

  teamSubCoachAssignment = {
    findFirst: async (args: { where?: Row }) => {
      await this.tick();
      return this.teamAssignments.find((r) => this.matches(r, args.where, 'other')) ?? null;
    },
    findMany: async (args: { where?: Row }) => {
      await this.tick();
      return this.teamAssignments.filter((r) => this.matches(r, args.where, 'other'));
    },
  };

  sessionType = {
    findUnique: async (args: { where: { id: string } }) => {
      await this.tick();
      const row = this.sessionTypes.find((t) => t.id === args.where.id);
      return row ? { ...row } : null;
    },
    findMany: async (args: { where?: Row }) => {
      await this.tick();
      return this.sessionTypes
        .filter((t) => this.matches(t, args.where, 'other'))
        .map((t) => ({ ...t }));
    },
    findFirst: async (args: { where?: Row }) => {
      await this.tick();
      const row = this.sessionTypes.find((t) => this.matches(t, args.where, 'other'));
      return row ? { ...row } : null;
    },
    create: async (args: { data: Row }) => {
      await this.tick();
      const row: Row = {
        id: `st-${++this.seq}`,
        description: null,
        archived_at: null,
        is_welcome: false,
        default_meeting_url: null,
        created_at: new Date(),
        updated_at: new Date(),
        ...args.data,
      };
      this.assertOneWelcome(row);
      this.sessionTypes.push(row);
      return { ...row };
    },
    update: async (args: { where: { id: string }; data: Row }) => {
      await this.tick();
      const i = this.sessionTypes.findIndex((t) => t.id === args.where.id);
      const next = { ...this.sessionTypes[i], ...args.data, updated_at: new Date() };
      this.assertOneWelcome(next);
      this.sessionTypes[i] = next;
      return { ...next };
    },
    updateMany: async (args: { where?: Row; data: Row }) => {
      await this.tick();
      let count = 0;
      this.sessionTypes.forEach((t, i) => {
        if (this.matches(t, args.where, 'other')) {
          this.sessionTypes[i] = { ...t, ...args.data };
          count += 1;
        }
      });
      return { count };
    },
  };

  // Partial unique index SessionType_one_active_welcome_per_coach.
  private assertOneWelcome(row: Row): void {
    if (row.is_welcome !== true || row.archived_at) return;
    const other = this.sessionTypes.find(
      (t) =>
        t.id !== row.id && t.coach_id === row.coach_id && t.is_welcome === true && !t.archived_at,
    );
    if (other) throw Object.assign(new TypeError('Unique constraint failed'), { code: 'P2002' });
  }

  coachAvailability = {
    findMany: async (args: { where?: Row }) => {
      await this.tick();
      return this.availability.filter((a) => this.matches(a, args.where, 'other'));
    },
    deleteMany: async (args: { where?: Row }) => {
      await this.tick();
      const before = this.availability.length;
      this.availability = this.availability.filter((a) => !this.matches(a, args.where, 'other'));
      return { count: before - this.availability.length };
    },
    createMany: async (args: { data: Row[] }) => {
      await this.tick();
      for (const d of args.data) this.availability.push({ id: `av-${++this.seq}`, ...d });
      return { count: args.data.length };
    },
  };

  coachAvailabilityOverride = {
    findMany: async (args: { where?: Row }) => {
      await this.tick();
      return this.overrides.filter((o) => this.matches(o, args.where, 'other'));
    },
  };

  // C4MOVED (#1021): a `select` returns only the selected keys, like Prisma,
  // so a reader that lists its columns gets nothing else. Every findUnique /
  // findMany records its select (undefined = the full row) in sessionSelects.
  sessionSelects: Array<Row | undefined> = [];
  private shapeSession(row: Row, args: { include?: Row; select?: Row }): Row {
    const full = args.include || args.select ? this.withSessionRelations(row) : { ...row };
    if (!args.select) return full;
    return Object.fromEntries(Object.keys(args.select).map((k) => [k, full[k]]));
  }

  coachingSession = {
    findUnique: async (args: { where: { id: string }; include?: Row; select?: Row }) => {
      await this.tick();
      this.sessionSelects.push(args.select);
      const row = this.sessions.find((s) => s.id === args.where.id);
      return row ? this.shapeSession(row, args) : null;
    },
    findUniqueOrThrow: async (args: { where: { id: string }; include?: Row }) => {
      await this.tick();
      const row = this.sessions.find((s) => s.id === args.where.id);
      if (!row) throw Object.assign(new TypeError('No record'), { code: 'P2025' });
      return this.shapeSession(row, args);
    },
    findFirst: async (args: { where?: Row }) => {
      await this.tick();
      const row = this.sessions.find((s) => this.matches(s, args.where, 'session'));
      return row ? { ...row } : null;
    },
    findMany: async (args: {
      where?: Row;
      include?: Row;
      select?: Row;
      orderBy?: Row | Row[];
      take?: number;
    }) => {
      await this.tick();
      this.sessionSelects.push(args.select);
      let rows = this.sessions.filter((s) => this.matches(s, args.where, 'session'));
      // Lexicographic multi-key ORDER BY, e.g. [{ start_at: 'desc' }, { id: 'desc' }].
      const keys = (Array.isArray(args.orderBy) ? args.orderBy : args.orderBy ? [args.orderBy] : [])
        .flatMap((o) => Object.entries(o))
        .map(([k, d]) => ({ k, dir: d === 'desc' ? -1 : 1 }));
      if (keys.length === 0) keys.push({ k: 'start_at', dir: 1 });
      rows = rows.slice().sort((a, b) => {
        for (const { k, dir } of keys) {
          const c = compare(a[k], b[k]);
          if (c !== 0) return dir * c;
        }
        return 0;
      });
      if (typeof args.take === 'number') rows = rows.slice(0, args.take);
      return rows.map((r) => this.shapeSession(r, args));
    },
    count: async (args: { where?: Row }) => {
      await this.tick();
      return this.sessions.filter((s) => this.matches(s, args.where, 'session')).length;
    },
    create: async (args: { data: Row }) => {
      await this.tick();
      const row = this.sessionDefaults(args.data);
      this.assertExclusion(row);
      this.sessions.push(row);
      return { ...row };
    },
    // One statement: every row or none, held against each other too (SESSIONS-REPEAT-BE).
    createMany: async (args: { data: Row[] }) => {
      await this.tick();
      const rows = args.data.map((d) => this.sessionDefaults(d));
      const all = [...this.sessions, ...rows];
      if (new Set(all.map((s) => s.id)).size < all.length) {
        throw Object.assign(new TypeError('Unique constraint failed'), { code: 'P2002' });
      }
      for (const row of rows) this.assertExclusion(row, all);
      this.sessions.push(...rows);
      return { count: rows.length };
    },
    update: async (args: { where: { id: string }; data: Row }) => {
      await this.tick();
      const i = this.sessions.findIndex((s) => s.id === args.where.id);
      if (i < 0) throw Object.assign(new TypeError('No record'), { code: 'P2025' });
      const next = { ...this.sessions[i], ...args.data, updated_at: new Date() };
      this.assertExclusion(next);
      this.sessions[i] = next;
      return { ...next };
    },
    updateMany: async (args: { where?: Row; data: Row }) => {
      await this.tick();
      let count = 0;
      for (let i = 0; i < this.sessions.length; i++) {
        if (!this.matches(this.sessions[i], args.where, 'session')) continue;
        const next = { ...this.sessions[i], ...args.data, updated_at: new Date() };
        this.assertExclusion(next);
        this.sessions[i] = next;
        count += 1;
      }
      return { count };
    },
    // The HIST-2b move cascade (cancelLeftByMove) reads back what it closed.
    updateManyAndReturn: async (args: { where?: Row; data: Row }) => {
      await this.tick();
      const out: Row[] = [];
      for (let i = 0; i < this.sessions.length; i++) {
        if (!this.matches(this.sessions[i], args.where, 'session')) continue;
        this.sessions[i] = { ...this.sessions[i], ...args.data, updated_at: new Date() };
        out.push({ ...this.sessions[i] });
      }
      return out;
    },
  };

  notificationDeliveryLog = {
    create: async (args: { data: Row }) => {
      await this.tick();
      // start_at is NOT NULL with no default (migration 20270301000000).
      if (!(args.data.start_at instanceof Date)) {
        throw new TypeError('NotificationDeliveryLog.start_at is required');
      }
      const forStart = args.data.start_at.getTime();
      // Claim key (session_id, user_id, kind, start_at) (B-NOTIF-4).
      const dup = this.deliveryLogs.find(
        (l) =>
          l.session_id === args.data.session_id &&
          l.user_id === args.data.user_id &&
          l.kind === args.data.kind &&
          l.start_at instanceof Date &&
          l.start_at.getTime() === forStart,
      );
      if (dup) throw Object.assign(new TypeError('Unique constraint failed'), { code: 'P2002' });
      checkDeliveryStatus(args.data);
      // Column defaults of migrations 20270222000000 / 20270301000000.
      const row = {
        id: `log-${++this.seq}`,
        status: 'sent',
        attempts: 1,
        lease_until: null,
        claim_token: null,
        inapp_done_at: null,
        push_done_at: null,
        notification_id: null,
        last_error: null,
        created_at: new Date(),
        ...args.data,
      };
      this.deliveryLogs.push(row);
      return { ...row };
    },
    findFirst: async (args: { where?: Row }) => {
      await this.tick();
      const row = this.deliveryLogs.find((l) => this.matches(l, args.where, 'other'));
      return row ? { ...row } : null;
    },
    findMany: async (args: { where?: Row; orderBy?: Row; take?: number }) => {
      await this.tick();
      let rows = this.deliveryLogs.filter((l) => this.matches(l, args.where, 'other'));
      const [key, dir] = Object.entries(args.orderBy ?? { created_at: 'asc' })[0] ?? [];
      if (key) {
        rows = rows.slice().sort((a, b) => (dir === 'desc' ? -1 : 1) * compare(a[key], b[key]));
      }
      if (typeof args.take === 'number') rows = rows.slice(0, args.take);
      return rows.map((r) => ({ ...r }));
    },
    updateMany: async (args: { where?: Row; data: Row }) => {
      await this.tick();
      checkDeliveryStatus(args.data);
      let count = 0;
      this.deliveryLogs.forEach((l, i) => {
        if (!this.matches(l, args.where, 'other')) return;
        this.deliveryLogs[i] = { ...l, ...args.data };
        count += 1;
      });
      return { count };
    },
    deleteMany: async (args: { where?: Row }) => {
      await this.tick();
      const before = this.deliveryLogs.length;
      this.deliveryLogs = this.deliveryLogs.filter((l) => !this.matches(l, args.where, 'other'));
      return { count: before - this.deliveryLogs.length };
    },
  };

  // S-SCHED-5: SchedulingJobLease (primary key on name, like the table).
  schedulingJobLease = {
    create: async (args: { data: Row }) => {
      await this.tick();
      if (this.leases.some((l) => l.name === args.data.name)) {
        throw Object.assign(new TypeError('Unique constraint failed'), { code: 'P2002' });
      }
      const row = { updated_at: new Date(), ...args.data };
      this.leases.push(row);
      return { ...row };
    },
    updateMany: async (args: { where?: Row; data: Row }) => {
      await this.tick();
      let count = 0;
      this.leases.forEach((l, i) => {
        if (!this.matches(l, args.where, 'other')) return;
        this.leases[i] = { ...l, ...args.data, updated_at: new Date() };
        count += 1;
      });
      return { count };
    },
    findUnique: async (args: { where: { name: string } }) => {
      await this.tick();
      const row = this.leases.find((l) => l.name === args.where.name);
      return row ? { ...row } : null;
    },
  };

  // Outside a transaction a bare $executeRaw is a no-op.
  $executeRaw: (strings?: TemplateStringsArray, ...values: unknown[]) => Promise<number> =
    async () => 0;

  // Row locks (the reminder fence's SELECT ... FOR SHARE, Sol B-647-1) are
  // not modelled: every write here is atomic, so a FOR SHARE read sees the
  // latest committed state. Counted so tests can see the fence ran.
  forShareReads = 0;
  $queryRaw = async (strings?: TemplateStringsArray): Promise<unknown[]> => {
    const sql = strings ? strings.join('?') : '';
    if (sql.includes('FOR SHARE')) this.forShareReads += 1;
    return [];
  };

  $transaction = async <T>(fn: (tx: SchedulingFakeDb) => Promise<T>): Promise<T> => {
    const held: Array<() => void> = [];
    const tx: SchedulingFakeDb = Object.create(this);
    tx.$executeRaw = async (
      strings?: TemplateStringsArray,
      ...values: unknown[]
    ): Promise<number> => {
      const sql = strings ? strings.join('?') : '';
      if (!this.enforceLock || !sql.includes('pg_advisory_xact_lock')) return 0;
      const key = values.map(String).join(':');
      this.lockKeys.push(key);
      const prev = this.locks.get(key) ?? Promise.resolve();
      let release: () => void = () => undefined;
      const mine = new Promise<void>((resolve) => {
        release = resolve;
      });
      this.locks.set(
        key,
        prev.then(() => mine),
      );
      await prev;
      held.push(release);
      return 1;
    };
    try {
      return await fn(tx);
    } finally {
      for (const r of held) r();
    }
  };

  /** Somebody else holds the calendar of this coach: `press` waits for it, and `meanwhile` happens. */
  async whileCalendarIsHeld<T>(
    coachId: string,
    press: () => Promise<T>,
    meanwhile: () => void,
  ): Promise<T> {
    const waiting = await this.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE_COACH_CALENDAR}::int4, hashtext(${coachId}))`;
      const before = this.lockKeys.length;
      const answer = press();
      for (let i = 0; i < 5000 && this.lockKeys.length === before; i++) await this.tick();
      if (this.lockKeys.length === before)
        throw new Error('the press never asked for the calendar');
      meanwhile();
      return { answer };
    });
    return waiting.answer;
  }
}

/** Typed PrismaService view of the fake (repo pattern, no cast tokens). */
export function asPrisma(db: SchedulingFakeDb): PrismaService {
  return Object.assign(Object.create(PrismaService.prototype) as PrismaService, db);
}
