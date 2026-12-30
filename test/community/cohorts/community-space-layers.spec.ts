/**
 * COMMUNITY-LAYERS-BE (203-D62, #203-E124): a coach puts spaces inside sections, up to 3 levels deep (owner
 * #C6S2-LAYERS-DEPTH "3 or 1 is fine"), creates a space inside a section, and saves a whole new order and nesting in
 * one call (PATCH /community/workspaces/:workspaceId/layout). A deleted section's spaces move up into its place.
 *
 * The real service and repository run here on an in-memory community (every layout rule, the one transaction under
 * the community's lock, the lift). The database's own copy of the rules (the trigger), who may read the layout and the
 * list each person reads run on Postgres in test/rls/community-space-layers-rls.spec.ts.
 *
 * The world: community W of coach K, community V of coach Q.
 *   W, top level: ann (announcement, 0), all (chat, 1), S1 (section, 2), T (section, 3)
 *   inside S1:    S2 (section, 0), c2 (chat, 1)       inside S2: c3 (chat, 0)
 *   gone (archived) in W: G (section).   V: Vsec (section).
 * A case may arm the trigger's refusal (w.trigger): it is thrown where the server fires the deferred check (SET
 * CONSTRAINTS ... IMMEDIATE, a P2010 that carries the SQLSTATE) or, failing that, at COMMIT, where Prisma gives no code.
 */
import { randomUUID } from 'crypto';
import { BadRequestException, HttpException, RequestMethod, ValidationPipe } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Prisma, type User } from '@prisma/client';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { ROLES_KEY } from '../../../src/common/decorators/roles.decorator';
import { CommunityFeatureFlagGuard } from '../../../src/community/community-feature-flag.guard';
import { CommunityCohortWriteController } from '../../../src/community/cohorts/community-cohort-write.controller';
import { CommunityCohortWriteRepository } from '../../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import * as cohortDtos from '../../../src/community/cohorts/community-cohort.dto';

type Row = {
  id: string;
  workspace_id: string;
  name: string;
  description: string | null;
  status: string;
  starts_at: Date | null;
  ends_at: Date | null;
  capacity: number | null;
  sort_order: number;
  created_at: Date;
  updated_at: Date;
  archived_at: Date | null;
  visibility: string;
  kind: string;
  posting_policy: string;
  is_default_space: boolean;
  replies_enabled: boolean;
  parent_id: string | null;
  packages: { package_id: string }[];
};
type Where = Record<string, unknown>;
type OrderBy = Record<string, 'asc' | 'desc'> | Array<Record<string, 'asc' | 'desc'>>;
type Place = { id: string; parent_id: string | null; sort_order: number };
type Layouts = {
  saveLayout(
    user: User,
    workspaceId: string,
    body: { spaces: Place[] },
  ): Promise<{ spaces: Place[] }>;
};

const W = randomUUID();
const V = randomUUID();
const coach = { id: 'coach-k', role: 'coach' } as unknown as User;
const otherCoach = { id: 'coach-q', role: 'coach' } as unknown as User;
const owner = { id: 'platform-owner', role: 'owner' } as unknown as User;

/** An in-memory community behind the real repository: the Prisma calls it makes, nothing more. */
function world() {
  const rows: Row[] = [];
  const locks: string[] = [];
  const trigger: { refusal: Error | null; atCommit: Error | null } = {
    refusal: null,
    atCommit: null,
  };
  let clock = Date.UTC(2026, 11, 1);
  const matches = (r: Row, where: Where) =>
    Object.entries(where).every(([k, v]) =>
      v !== null && typeof v === 'object' && 'not' in v
        ? r[k as keyof Row] !== (v as { not: unknown }).not
        : r[k as keyof Row] === v,
    );
  const sorted = (list: Row[], orderBy?: OrderBy) => {
    const keys = orderBy ? (Array.isArray(orderBy) ? orderBy : [orderBy]) : [];
    return [...list].sort((a, b) => {
      for (const o of keys) {
        const [k, dir] = Object.entries(o)[0] as [keyof Row, 'asc' | 'desc'];
        const x = a[k] instanceof Date ? (a[k] as Date).getTime() : (a[k] as number);
        const y = b[k] instanceof Date ? (b[k] as Date).getTime() : (b[k] as number);
        if (x !== y) return (x < y ? -1 : 1) * (dir === 'asc' ? 1 : -1);
      }
      return 0;
    });
  };
  const pick = (r: Row, select?: Record<string, boolean>) =>
    select
      ? Object.fromEntries(Object.keys(select).map((k) => [k, r[k as keyof Row]]))
      : { ...r, packages: [...r.packages] };
  const communityCohort = {
    findMany: async (a: { where: Where; select?: Record<string, boolean>; orderBy?: OrderBy }) =>
      sorted(
        rows.filter((r) => matches(r, a.where)),
        a.orderBy,
      ).map((r) => pick(r, a.select)),
    findFirst: async (a: { where: Where; select?: Record<string, boolean>; orderBy?: OrderBy }) =>
      (await communityCohort.findMany(a))[0] ?? null,
    findUnique: async (a: { where: { id: string } }) => {
      const r = rows.find((x) => x.id === a.where.id);
      return r ? pick(r) : null;
    },
    create: async (a: {
      data: Partial<Row> & { packages?: { create: { package_id: string }[] } };
    }) => {
      const { packages, ...data } = a.data;
      const at = new Date((clock += 1000));
      const row: Row = {
        id: randomUUID(),
        description: null,
        status: 'active',
        starts_at: null,
        ends_at: null,
        capacity: null,
        archived_at: null,
        visibility: 'members',
        kind: 'chat',
        posting_policy: 'all',
        is_default_space: false,
        replies_enabled: true,
        parent_id: null,
        sort_order: 0,
        name: '',
        workspace_id: '',
        created_at: at,
        updated_at: at,
        ...data,
        packages: packages?.create ?? [],
      };
      rows.push(row);
      return pick(row);
    },
    update: async (a: { where: { id: string }; data: Partial<Row> }) => {
      const r = rows.find((x) => x.id === a.where.id);
      if (!r) throw new Error(`no row ${a.where.id}`);
      Object.assign(r, a.data);
      return pick(r);
    },
    updateMany: async (a: { where: Where; data: Partial<Row> }) => {
      const hit = rows.filter((r) => matches(r, a.where));
      for (const r of hit) Object.assign(r, a.data);
      return { count: hit.length };
    },
  };
  const prisma = {
    communityCohort,
    communityMembership: { updateMany: async () => ({ count: 0 }) },
    coachPackage: { count: async () => 0 },
    $queryRaw: async (sql: TemplateStringsArray) => {
      locks.push(sql.join('?'));
      return [];
    },
    $executeRaw: async (sql: TemplateStringsArray) => {
      const refusal = trigger.refusal;
      if (sql.join('?').includes('SET CONSTRAINTS') && refusal) {
        trigger.refusal = trigger.atCommit = null;
        throw refusal;
      }
      return 0;
    },
    $transaction: async (work: unknown): Promise<unknown> => {
      if (Array.isArray(work)) return Promise.all(work);
      const done = await (work as (tx: unknown) => Promise<unknown>)(prisma);
      if (trigger.atCommit) throw trigger.atCommit;
      return done;
    },
  };
  const access = {
    findWorkspace: async (id: string) =>
      id === W
        ? { id: W, coach_id: coach.id }
        : id === V
          ? { id: V, coach_id: otherCoach.id }
          : null,
    isWorkspaceCoach: async (ws: string, userId: string) =>
      (ws === W && userId === coach.id) || (ws === V && userId === otherCoach.id),
    canAccessCohort: async () => false,
  };
  const repo = new CommunityCohortWriteRepository(prisma as never);
  const service = new CommunityCohortWriteService(access as never, repo, safetyWithBlocks());
  const add = (
    workspace_id: string,
    name: string,
    kind: string,
    sort_order: number,
    parent_id: string | null = null,
  ) => {
    const at = new Date((clock += 1000));
    const row: Row = {
      id: randomUUID(),
      workspace_id,
      name,
      description: null,
      status: 'active',
      starts_at: null,
      ends_at: null,
      capacity: null,
      sort_order,
      created_at: at,
      updated_at: at,
      archived_at: null,
      visibility: 'clients',
      kind,
      posting_policy: kind === 'announcement' ? 'coach' : 'all',
      is_default_space: false,
      replies_enabled: true,
      parent_id,
      packages: [],
    };
    rows.push(row);
    return row.id;
  };
  const ann = add(W, 'Announcements', 'announcement', 0);
  const all = add(W, 'Everyone', 'chat', 1);
  const S1 = add(W, 'Programs', 'section', 2);
  const T = add(W, 'Extras', 'section', 3);
  const S2 = add(W, 'Week plans', 'section', 0, S1);
  const c2 = add(W, 'Questions', 'chat', 1, S1);
  const c3 = add(W, 'Week 1', 'chat', 0, S2);
  const G = add(W, 'Old', 'section', 4);
  rows.find((r) => r.id === G)!.archived_at = new Date(clock);
  const Vsec = add(V, 'Their section', 'section', 0);
  const id = { ann, all, S1, T, S2, c2, c3, G, Vsec };
  const at = (x: string) => {
    const r = rows.find((y) => y.id === x)!;
    return [r.parent_id, r.sort_order] as const;
  };
  const layouts = service as unknown as Layouts;
  return { rows, locks, trigger, service, layouts, id, at };
}

/** The refusal's status and code, or 'ok'. */
async function outcome(p: Promise<unknown>): Promise<string> {
  try {
    await p;
    return 'ok';
  } catch (e) {
    if (e instanceof HttpException) {
      const body = e.getResponse() as { code?: string };
      return `${e.getStatus()} ${body.code ?? ''}`.trim();
    }
    throw e;
  }
}

describe('COMMUNITY-LAYERS-BE: a space inside a section, created there', () => {
  it('a new space takes its section, under the community lock, and the answer names the parent', async () => {
    const w = world();
    const res = await w.service.create(coach, W, {
      name: 'Week 2',
      kind: 'chat',
      visibility: 'clients',
      parent_id: w.id.S2,
    } as never);
    const made = w.rows.find((r) => r.name === 'Week 2')!;
    expect([made.parent_id, (res.cohort as Record<string, unknown>).parent_id]).toEqual([
      w.id.S2,
      w.id.S2,
    ]);
    expect(w.locks.filter((l) => l.includes('FOR NO KEY UPDATE'))).toHaveLength(1);
  });

  it('with no parent (or null) the space sits at the top level and nothing locks', async () => {
    const w = world();
    const a = await w.service.create(coach, W, {
      name: 'Lobby',
      kind: 'chat',
      visibility: 'clients',
    } as never);
    const b = await w.service.create(coach, W, {
      name: 'Hall',
      kind: 'chat',
      visibility: 'clients',
      parent_id: null,
    } as never);
    expect([a.cohort, b.cohort].map((c) => (c as Record<string, unknown>).parent_id)).toEqual([
      null,
      null,
    ]);
    expect(w.locks).toEqual([]);
  });

  // [case, parent key, kind of the new space, expected]
  const CREATE: Array<[string, keyof ReturnType<typeof world>['id'] | 'missing', string, string]> =
    [
      ['a chat inside a level-2 section sits at level 3', 'S2', 'chat', 'ok'],
      ['a section inside a level-2 section sits at level 3', 'S2', 'section', 'ok'],
      ['a section inside a top-level section', 'T', 'section', 'ok'],
      [
        'inside a chat: only a section holds spaces',
        'c3',
        'chat',
        '400 community.layout.invalid_parent',
      ],
      ['inside an announcement space', 'ann', 'chat', '400 community.layout.invalid_parent'],
      ["inside another community's section", 'Vsec', 'chat', '400 community.layout.invalid_parent'],
      ['inside a deleted (archived) section', 'G', 'chat', '400 community.layout.invalid_parent'],
      [
        'inside a space that does not exist',
        'missing',
        'chat',
        '400 community.layout.invalid_parent',
      ],
    ];
  it.each(CREATE)('%s', async (_case, parent, kind, expected) => {
    const w = world();
    const parent_id = parent === 'missing' ? randomUUID() : w.id[parent];
    const before = w.rows.length;
    const got = await outcome(
      w.service.create(coach, W, {
        name: 'New one',
        kind,
        visibility: 'clients',
        parent_id,
      } as never),
    );
    expect([got, w.rows.length - before]).toEqual([expected, expected === 'ok' ? 1 : 0]);
  });

  it('a level-3 section holds nothing: a space inside it would be level 4', async () => {
    const w = world();
    const deep = await w.service.create(coach, W, {
      name: 'Deep',
      kind: 'section',
      visibility: 'clients',
      parent_id: w.id.S2,
    } as never);
    const got = await outcome(
      w.service.create(coach, W, {
        name: 'Deeper',
        kind: 'chat',
        visibility: 'clients',
        parent_id: deep.cohort.id,
      } as never),
    );
    expect(got).toBe('400 community.layout.too_deep');
  });

  it('another coach cannot put a space into this community (403 before any layout read)', async () => {
    const w = world();
    expect(
      await outcome(
        w.service.create(otherCoach, W, { name: 'In', kind: 'chat', parent_id: w.id.S1 } as never),
      ),
    ).toBe('403 community.cohort.not_coach');
    expect(w.locks).toEqual([]);
  });
});

describe('COMMUNITY-LAYERS-BE: PATCH /community/workspaces/:workspaceId/layout saves the whole layout in one call', () => {
  it('is a coach-and-owner PATCH behind the community switch', () => {
    const handler = (CommunityCohortWriteController.prototype as unknown as Record<string, unknown>)
      .saveLayout as object;
    expect(typeof handler).toBe('function');
    expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe('workspaces/:workspaceId/layout');
    expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.PATCH);
    expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
      JwtAuthGuard,
      RolesGuard,
      CommunityFeatureFlagGuard,
    ]);
    expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(['coach', 'owner']);
  });

  it('moves, nests and reorders in one transaction under the community lock, and answers the saved layout', async () => {
    const w = world();
    const { id } = w;
    const res = await w.layouts.saveLayout(coach, W, {
      spaces: [
        { id: id.all, parent_id: id.S1, sort_order: 0 },
        { id: id.S2, parent_id: id.S1, sort_order: 1 },
        { id: id.c2, parent_id: null, sort_order: 2 },
        { id: id.ann, parent_id: null, sort_order: 0 },
        { id: id.S1, parent_id: null, sort_order: 1 },
        { id: id.T, parent_id: null, sort_order: 3 },
      ],
    });
    expect([
      w.at(id.all),
      w.at(id.S2),
      w.at(id.c2),
      w.at(id.ann),
      w.at(id.S1),
      w.at(id.c3),
    ]).toEqual([
      [id.S1, 0],
      [id.S1, 1],
      [null, 2],
      [null, 0],
      [null, 1],
      [id.S2, 0],
    ]);
    expect(w.locks.filter((l) => l.includes('FOR NO KEY UPDATE'))).toHaveLength(1);
    const live = w.rows.filter((r) => r.workspace_id === W && !r.archived_at);
    expect(new Set(res.spaces.map((s) => s.id))).toEqual(new Set(live.map((r) => r.id)));
    expect(res.spaces.find((s) => s.id === id.all)).toEqual({
      id: id.all,
      parent_id: id.S1,
      sort_order: 0,
    });
  });

  it('a row not sent keeps its place; the whole new layout is still checked', async () => {
    const w = world();
    await w.layouts.saveLayout(coach, W, {
      spaces: [{ id: w.id.c3, parent_id: null, sort_order: 9 }],
    });
    expect([w.at(w.id.c3), w.at(w.id.S2), w.at(w.id.c2)]).toEqual([
      [null, 9],
      [w.id.S1, 0],
      [w.id.S1, 1],
    ]);
  });

  type Key = keyof ReturnType<typeof world>['id'];
  // [case, moves as [space, new parent (null: top level)], expected]
  const MOVES: Array<[string, Array<[Key | 'missing', Key | 'missing' | null]>, string]> = [
    ['a chat to the top level', [['c3', null]], 'ok'],
    ['the announcement space to level 3', [['ann', 'S2']], 'ok'],
    ['a section and what is inside it, one level up', [['S2', null]], 'ok'],
    [
      'a section into a section inside it (a cycle)',
      [['S1', 'S2']],
      '400 community.layout.invalid_parent',
    ],
    [
      'two sections into each other (a cycle)',
      [
        ['T', 'S1'],
        ['S1', 'T'],
      ],
      '400 community.layout.invalid_parent',
    ],
    ['a section into itself', [['T', 'T']], '400 community.layout.invalid_parent'],
    [
      'a section with a level-3 space inside, down one level (level 4)',
      [['S1', 'T']],
      '400 community.layout.too_deep',
    ],
    ['a space into a chat', [['c2', 'all']], '400 community.layout.invalid_parent'],
    [
      "a space into another community's section",
      [['c2', 'Vsec']],
      '400 community.layout.invalid_parent',
    ],
    ['a space into a deleted section', [['c2', 'G']], '400 community.layout.invalid_parent'],
    [
      'a space into a section that does not exist',
      [['c2', 'missing']],
      '400 community.layout.invalid_parent',
    ],
    ["another community's space", [['Vsec', null]], '400 community.layout.unknown_space'],
    ['a deleted space', [['G', null]], '400 community.layout.unknown_space'],
    ['a space that does not exist', [['missing', null]], '400 community.layout.unknown_space'],
    [
      'the same space twice',
      [
        ['c2', null],
        ['c2', 'T'],
      ],
      '400 community.layout.unknown_space',
    ],
  ];
  it.each(MOVES)('%s', async (_case, moves, expected) => {
    const w = world();
    const key = (k: Key | 'missing') => (k === 'missing' ? randomUUID() : w.id[k]);
    const before = JSON.stringify(w.rows);
    const spaces = moves.map(([s, p], i) => ({
      id: key(s),
      parent_id: p === null ? null : key(p),
      sort_order: i,
    }));
    const got = await outcome(w.layouts.saveLayout(coach, W, { spaces }));
    expect(got).toBe(expected);
    if (expected !== 'ok') expect(JSON.stringify(w.rows)).toBe(before);
  });

  // [caller, community, expected]
  const WHO: Array<[string, User, string, string]> = [
    ["the community's coach", coach, 'W', 'ok'],
    ['the platform owner', owner, 'W', 'ok'],
    ['another coach', otherCoach, 'W', '403 community.cohort.not_coach'],
    [
      'anyone, for a community that does not exist',
      coach,
      'none',
      '404 community.cohort.not_found',
    ],
  ];
  it.each(WHO)('who may save: %s', async (_case, user, ws, expected) => {
    const w = world();
    const before = JSON.stringify(w.rows);
    const got = await outcome(
      w.layouts.saveLayout(user, ws === 'W' ? W : randomUUID(), {
        spaces: [{ id: w.id.c3, parent_id: null, sort_order: 5 }],
      }),
    );
    expect(got).toBe(expected);
    if (expected !== 'ok') expect([JSON.stringify(w.rows), w.locks]).toEqual([before, []]);
  });
});

describe('COMMUNITY-LAYERS-BE: deleting a section keeps the spaces inside it', () => {
  it('they move up into its place, in their own order, and the siblings close up', async () => {
    const w = world();
    const { id } = w;
    await w.service.archive(coach, id.S1);
    expect([w.at(id.ann), w.at(id.all), w.at(id.S2), w.at(id.c2), w.at(id.T), w.at(id.c3)]).toEqual(
      [
        [null, 0],
        [null, 1],
        [null, 2],
        [null, 3],
        [null, 4],
        [id.S2, 0],
      ],
    );
    expect(w.rows.find((r) => r.id === id.S1)!.archived_at).not.toBeNull();
  });

  it("a nested section's spaces move up into that section's parent", async () => {
    const w = world();
    const { id } = w;
    await w.service.archive(coach, id.S2);
    expect([w.at(id.c3), w.at(id.c2)]).toEqual([
      [id.S1, 0],
      [id.S1, 1],
    ]);
  });

  it('deleting a chat moves nothing', async () => {
    const w = world();
    const before = w.rows
      .filter((r) => r.id !== w.id.c2)
      .map((r) => [r.id, r.parent_id, r.sort_order]);
    await w.service.archive(coach, w.id.c2);
    expect(
      w.rows.filter((r) => r.id !== w.id.c2).map((r) => [r.id, r.parent_id, r.sort_order]),
    ).toEqual(before);
  });
});

describe('COMMUNITY-LAYERS-BE: what the layout call accepts', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const accepts = async (dto: string, value: unknown) => {
    const metatype = (cohortDtos as Record<string, unknown>)[dto] as (new () => object) | undefined;
    if (!metatype) return `no ${dto}`;
    try {
      await pipe.transform(value, { type: 'body', metatype });
      return 'ok';
    } catch (e) {
      if (e instanceof BadRequestException) return 'refused';
      throw e;
    }
  };
  const a = randomUUID();
  const b = randomUUID();
  const many = Array.from({ length: 201 }, () => ({
    id: randomUUID(),
    parent_id: null,
    sort_order: 0,
  }));
  const BODIES: Array<[string, string, unknown, string]> = [
    [
      'a move into a section',
      'SaveLayoutDto',
      { spaces: [{ id: a, parent_id: b, sort_order: 0 }] },
      'ok',
    ],
    [
      'a move to the top level',
      'SaveLayoutDto',
      { spaces: [{ id: a, parent_id: null, sort_order: 3 }] },
      'ok',
    ],
    ['200 rows', 'SaveLayoutDto', { spaces: many.slice(0, 200) }, 'ok'],
    ['201 rows', 'SaveLayoutDto', { spaces: many }, 'refused'],
    ['no rows', 'SaveLayoutDto', { spaces: [] }, 'refused'],
    ['no spaces field', 'SaveLayoutDto', {}, 'refused'],
    [
      'an id that is not a uuid',
      'SaveLayoutDto',
      { spaces: [{ id: 'x', parent_id: null, sort_order: 0 }] },
      'refused',
    ],
    [
      'a parent that is not a uuid',
      'SaveLayoutDto',
      { spaces: [{ id: a, parent_id: 'x', sort_order: 0 }] },
      'refused',
    ],
    ['parent_id left out', 'SaveLayoutDto', { spaces: [{ id: a, sort_order: 0 }] }, 'refused'],
    [
      'a negative order',
      'SaveLayoutDto',
      { spaces: [{ id: a, parent_id: null, sort_order: -1 }] },
      'refused',
    ],
    [
      'a fractional order',
      'SaveLayoutDto',
      { spaces: [{ id: a, parent_id: null, sort_order: 1.5 }] },
      'refused',
    ],
    [
      'another field on a row',
      'SaveLayoutDto',
      { spaces: [{ id: a, parent_id: null, sort_order: 0, name: 'x' }] },
      'refused',
    ],
    ['a new space with a parent', 'CreateCohortDto', { name: 'Week 2', parent_id: b }, 'ok'],
    ['a new space with parent null', 'CreateCohortDto', { name: 'Week 2', parent_id: null }, 'ok'],
    [
      'a new space with a parent that is not a uuid',
      'CreateCohortDto',
      { name: 'Week 2', parent_id: 'x' },
      'refused',
    ],
  ];
  it.each(BODIES)('%s', async (_case, dto, value, expected) => {
    expect(await accepts(dto, value)).toBe(expected);
  });
});

describe('COMMUNITY-LAYERS-BE: a write the database trigger refuses answers 400, never 500', () => {
  // app.community_space_layout_check raises 23514 with a message that starts "community_space_layout: ". The layout
  // transaction fires that deferred check itself, last, where Prisma keeps the SQLSTATE (P2010, meta.code); left to
  // COMMIT, the refusal reaches Prisma with no code and the global filter answers 500.
  const raw = (sqlstate: string, message: string) =>
    new Prisma.PrismaClientKnownRequestError(`Raw query failed. Code: \`${sqlstate}\``, {
      code: 'P2010',
      clientVersion: Prisma.prismaVersion.client,
      meta: { code: sqlstate, message },
    });
  const LAYOUT = 'ERROR: community_space_layout: what sits inside space x breaks the layout rules';
  const atCommit = new Prisma.PrismaClientUnknownRequestError(
    `Error in connector: Error querying the database: ${LAYOUT}`,
    { clientVersion: Prisma.prismaVersion.client },
  );
  const CHECK = 'ERROR: new row for relation "community_cohorts" violates check constraint "x"';
  // [case, the write, the error where the check fires, the same at COMMIT (null: the same error), expected]
  const REFUSED: Array<[string, 'save' | 'create', Error, Error | null, string]> = [
    [
      'the layout trigger (23514, its own message) on a layout save',
      'save',
      raw('23514', LAYOUT),
      atCommit,
      '400 community.layout.invalid_parent',
    ],
    [
      'the layout trigger on a new space inside a section',
      'create',
      raw('23514', LAYOUT),
      atCommit,
      '400 community.layout.invalid_parent',
    ],
    [
      'another check (23514, another message) is passed on unchanged',
      'save',
      raw('23514', CHECK),
      null,
      'same',
    ],
    [
      'another SQLSTATE with the trigger message is passed on unchanged',
      'save',
      raw('40001', LAYOUT),
      null,
      'same',
    ],
    ['an error that is not Prisma is passed on unchanged', 'save', new Error(LAYOUT), null, 'same'],
  ];
  it.each(REFUSED)('%s', async (_case, write, refusal, commit, expected) => {
    const w = world();
    w.trigger.refusal = refusal;
    w.trigger.atCommit = commit ?? refusal;
    const done =
      write === 'save'
        ? w.layouts.saveLayout(coach, W, {
            spaces: [{ id: w.id.T, parent_id: w.id.S1, sort_order: 2 }],
          })
        : w.service.create(coach, W, {
            name: 'Week 2',
            kind: 'chat',
            visibility: 'clients',
            parent_id: w.id.S2,
          } as never);
    if (expected === 'same') await expect(done).rejects.toBe(refusal);
    else expect(await outcome(done)).toBe(expected);
  });
});
