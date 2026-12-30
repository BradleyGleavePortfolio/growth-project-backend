/**
 * COACH-LIST-PACKAGE-IDS-BE (#203-D73): inside a package section, Next opens the package pick with the section's
 * packages already ticked, so the coach's space list carries each space's package ids. GET /community/cohorts rows
 * carry package_ids with the rule GET /community/cohorts/:cohortId already has (getCohort's coachView): the space's
 * package ids ([] when it has none) to the coach of the space's community and to the owner role, null to everyone
 * else. A member read never carries an id, another coach never lists the space, and ?include_left=1 follows the
 * same rule.
 *
 * The real service and repository run here on an in-memory database: communityCohort.findMany answers the where and
 * the include the repository sends, as Prisma does (one query for the links of the whole list). The same reads on
 * Postgres: test/rls/community-list-package-ids-rls.spec.ts.
 *
 * The world: community W of coach K holds pkg (package space, packages pa and pb) and cli (clients space, none);
 * community V of coach Q holds vpkg (package space, package pq). M is K's client with an active row in pkg and in
 * cli. O has the owner role.
 */
import type { User } from '@prisma/client';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import { CommunityCohortListResponseSchema } from '../../../src/community/dto/community-cohort.dto';
import { CommunityCohortListWithLeftSchema } from '../../../src/community/leave-mute/community-leave-mute.dto';
import type { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../../src/prisma.service';

const W = '11111111-1111-4111-8111-111111111111';
const V = '22222222-2222-4222-8222-222222222222';
const PKG = '33333333-3333-4333-8333-333333333333';
const CLI = '44444444-4444-4444-8444-444444444444';
const VPKG = '55555555-5555-4555-8555-555555555555';
const [K, Q, M, O] = ['coach-k', 'coach-q', 'member-m', 'owner-o'];
const NAME: Record<string, string> = { [PKG]: 'pkg', [CLI]: 'cli', [VPKG]: 'vpkg' };

const COACH_OF: Record<string, string> = { [W]: K, [V]: Q };
const space = (id: string, workspace_id: string, visibility: string, sort_order: number) => ({
  id,
  workspace_id,
  name: NAME[id],
  description: null,
  kind: 'chat',
  posting_policy: 'all',
  visibility,
  is_default_space: false,
  replies_enabled: true,
  parent_id: null,
  sort_order,
  archived_at: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
});
const SPACES = [
  space(PKG, W, 'package', 0),
  space(CLI, W, 'clients', 1),
  space(VPKG, V, 'package', 0),
];
const LINKS = [
  { cohort_id: PKG, package_id: 'pa' },
  { cohort_id: PKG, package_id: 'pb' },
  { cohort_id: VPKG, package_id: 'pq' },
];
const ROWS = [
  { cohort_id: PKG, user_id: M, status: 'active' },
  { cohort_id: CLI, user_id: M, status: 'active' },
];
type Space = (typeof SPACES)[number];
type Where = Record<string, unknown>;
type FindMany = {
  where?: Where;
  include?: { packages?: unknown };
  select?: { packages?: unknown };
};

/** The repository's three list queries (owner, coach, member) and getCohort's single read, as Prisma answers them. */
function world(left: Array<{ user_id: string; cohort_id: string }> = []) {
  const matches = (c: Space, where: Where = {}): boolean =>
    Object.entries(where).every(([key, value]) => {
      const v = value as Record<string, unknown>;
      if (key === 'archived_at') return c.archived_at === value;
      if (key === 'workspace') return COACH_OF[c.workspace_id] === v.coach_id; // no archived community here
      if (key === 'OR') return (value as Where[]).some((w) => matches(c, w));
      if (key === 'id')
        return typeof value === 'string' ? c.id === value : (v.in as string[]).includes(c.id);
      if (key === 'memberships') {
        const some = v.some as { user_id: string; status: string };
        return ROWS.some(
          (r) => r.cohort_id === c.id && r.user_id === some.user_id && r.status === some.status,
        );
      }
      throw new Error(`the in-memory database has no where.${key}`);
    });
  const links = (c: Space) =>
    LINKS.filter((l) => l.cohort_id === c.id).map((l) => ({ package_id: l.package_id }));
  const lists: FindMany[] = [];
  const prisma = {
    communityCohort: {
      findMany: jest.fn(async (args: FindMany) => {
        lists.push(args);
        const withLinks = Boolean(args.include?.packages ?? args.select?.packages);
        return SPACES.filter((c) => matches(c, args.where)).map((c) =>
          withLinks ? { ...c, packages: links(c) } : { ...c },
        );
      }),
      findUnique: jest.fn(async (args: FindMany) => {
        const c = SPACES.find((s) => matches(s, args.where));
        return c ? { ...c, packages: links(c) } : null;
      }),
      findFirst: jest.fn(async () => null), // isDefaultCohort: no default space here
    },
    communityWorkspace: {
      findMany: jest.fn(async () => []), // spaceFacts: the same for the list
      findUnique: jest.fn(async (args: { where: { id: string } }) => ({
        id: args.where.id,
        coach_id: COACH_OF[args.where.id],
      })),
    },
    communityMembership: { findUnique: jest.fn(async () => null) },
    communitySpaceRead: {
      findUnique: jest.fn(async () => null), // notifyRowOf: nobody chose how loud a space is
      // leftSpaces (the caller's left spaces) and membersNow (nobody reads a space here, so never asked)
      findMany: jest.fn(async (args: { where: { user_id: string; cohort_id: { in: string[] } } }) =>
        left
          .filter(
            (l) =>
              l.user_id === args.where.user_id && args.where.cohort_id.in.includes(l.cohort_id),
          )
          .map((l) => ({ cohort_id: l.cohort_id, left_at: new Date('2026-02-01T00:00:00Z') })),
      ),
    },
    user: {
      findUnique: jest.fn(async (args: { where: { id: string } }) => ({
        coach_id: args.where.id === M ? K : null,
      })),
    },
    communitySpacePin: { findUnique: jest.fn(async () => null) }, // CHAT-PIN-BE: nothing is pinned here
    // spacesOpenTo: every [space, person] asked passes (the rule itself runs on Postgres in the live suite);
    // readersNow, the list's member counts and the unread counts find nobody and nothing.
    $queryRaw: jest.fn(async (sql: TemplateStringsArray, ...values: unknown[]) => {
      if (!sql.join('').includes('unnest(')) return [];
      const [cohorts, people] = values as [string[], string[]];
      return cohorts.map((c, i) => ({ k: `${c}:${people[i]}` }));
    }),
  };
  const db = prisma as unknown as PrismaService;
  const service = new CommunityService(
    db,
    new CommunityRepository(db),
    {} as CommunitySafetyService,
  );
  return { service, prisma, lists };
}

const user = (id: string, role: string): User =>
  ({ id, role, coach_id: id === M ? K : null }) as unknown as User;
const ROLE: Record<string, string> = { [K]: 'coach', [Q]: 'coach', [M]: 'student', [O]: 'owner' };

/** Each listed space by name: its package ids (sorted) or null. */
async function listed(who: string, includeLeft = false, w = world()) {
  const res = await w.service.getCohorts(user(who, ROLE[who]), includeLeft);
  return Object.fromEntries(
    res.cohorts.map((r) => {
      const ids = (r as { package_ids?: string[] | null }).package_ids;
      return [NAME[r.id], ids === undefined ? 'absent' : ids && [...ids].sort()];
    }),
  );
}

describe('COACH-LIST-PACKAGE-IDS-BE: GET /community/cohorts carries each space package ids to its coach only', () => {
  it('the coach of the space: a package space gives its two packages, a clients space gives []', async () => {
    expect(await listed(K)).toEqual({ pkg: ['pa', 'pb'], cli: [] });
  });

  it('the owner role: every space with its own package ids', async () => {
    expect(await listed(O)).toEqual({ pkg: ['pa', 'pb'], cli: [], vpkg: ['pq'] });
  });

  it('a member of the space: null on every row, never an id', async () => {
    expect(await listed(M)).toEqual({ pkg: null, cli: null });
  });

  it('another coach: null for nothing of his, and the space never listed (as today)', async () => {
    expect(await listed(Q)).toEqual({ vpkg: ['pq'] });
  });

  it('?include_left=1 follows the same rule (the member left cli; the coach and the owner keep the ids)', async () => {
    const left = [{ user_id: M, cohort_id: CLI }];
    expect(await listed(K, true, world(left))).toEqual({ pkg: ['pa', 'pb'], cli: [] });
    expect(await listed(O, true, world(left))).toEqual({
      pkg: ['pa', 'pb'],
      cli: [],
      vpkg: ['pq'],
    });
    expect(await listed(M, true, world(left))).toEqual({ pkg: null, cli: null });
    const rows = (await world(left).service.getCohorts(user(M, 'student'), true)).cohorts;
    expect(rows.find((r) => r.id === CLI)?.left_at).toBe('2026-02-01T00:00:00.000Z'); // control: the left row
    expect(await listed(M, false, world(left))).toEqual({ pkg: null }); // control: without include_left it drops out
  });

  it('the same answer as GET /community/cohorts/:cohortId for every person and listed space', async () => {
    for (const who of [K, Q, M, O]) {
      const w = world();
      const rows = (await w.service.getCohorts(user(who, ROLE[who]))).cohorts;
      expect(rows.length).toBeGreaterThan(0);
      for (const r of rows) {
        const one = await w.service.getCohort(user(who, ROLE[who]), r.id);
        expect([who, NAME[r.id], (r as { package_ids?: unknown }).package_ids]).toEqual([
          who,
          NAME[r.id],
          one.package_ids,
        ]);
      }
    }
  });

  it('one list query; the links ride on it for the coach and the owner, and a member list loads none', async () => {
    for (const [who, links] of [
      [K, true],
      [O, true],
      [M, false],
    ] as const) {
      const w = world();
      await w.service.getCohorts(user(who, ROLE[who]));
      expect([who, w.lists.length]).toEqual([who, 1]);
      const asked = w.lists[0].include?.packages ?? w.lists[0].select?.packages;
      expect([who, Boolean(asked)]).toEqual([who, links]);
    }
  });
});

describe('COACH-LIST-PACKAGE-IDS-BE: the list row schema stays strict', () => {
  const row = (extra: object) => ({
    id: PKG,
    workspace_id: W,
    name: 'pkg',
    is_default: false,
    kind: 'chat',
    posting_policy: 'all',
    visibility: 'package',
    is_default_space: false,
    replies_enabled: true,
    description: null,
    member_count: 0,
    my_role: 'coach',
    unread_count: 0,
    parent_id: null,
    sort_order: 0,
    starts_at: null,
    ends_at: null,
    notify_mode: 'mute_low',
    ...extra,
  });
  const ok = (extra: object) =>
    CommunityCohortListResponseSchema.safeParse({
      feature_flag_state: 'enabled',
      cohorts: [row(extra)],
    }).success;
  const okLeft = (extra: object) =>
    CommunityCohortListWithLeftSchema.safeParse({
      feature_flag_state: 'enabled',
      cohorts: [row(extra)],
    }).success;

  it('package_ids is a list of ids or null, and always present', () => {
    expect(ok({ package_ids: ['pa', 'pb'] })).toBe(true);
    expect(ok({ package_ids: [] })).toBe(true);
    expect(ok({ package_ids: null })).toBe(true);
    expect(okLeft({ package_ids: null, left_at: null })).toBe(true);
    expect(ok({})).toBe(false);
    expect(ok({ package_ids: 'pa' })).toBe(false);
    expect(ok({ package_ids: [1] })).toBe(false);
  });

  it('a key the contract does not name is refused (both list shapes)', () => {
    expect(ok({ package_ids: null, packages: [] })).toBe(false);
    expect(okLeft({ package_ids: null, left_at: null, package_names: [] })).toBe(false);
  });
});
