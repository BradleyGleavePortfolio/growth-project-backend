/**
 * LOCKED-SECTIONS-BE (owner 203-D74 "let them see it with a clear "locked for you" entail", PICK #ALM-P4 "locked for
 * you - style 3 chosen"): a member's GET /community/cohorts also names, as locked stubs in a separate `locked` array,
 * the live spaces and sections of her coach's community that she cannot open, with only their id, name, kind, place
 * in the tree and the reason (CONTRACT 7422710243 on growth-project-backend#1282). `cohorts` is unchanged.
 *
 * Here: each rule of lockedStubs, one case per rule (a guard removed turns its case red), the stub's six keys, its
 * place, and getCohorts' wiring (a client gets `locked`; the coach's and the owner's answers do not change). The same
 * rules on Postgres, through the real access rule: test/rls/community-locked-spaces-rls.spec.ts.
 */
import { randomUUID } from 'crypto';
import type { User } from '@prisma/client';
import type { z } from 'zod';
import { CommunityRepository } from '../../../src/community/community.repository';
import { CommunityService } from '../../../src/community/community.service';
import type { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../../src/prisma.service';

// The shapes of CONTRACT 7422710243, as this spec reads them.
type LockReason =
  | { kind: 'package'; packages: Array<{ id: string; name: string }> }
  | { kind: 'chosen' };
type LockedSpace = {
  id: string;
  name: string;
  kind: string;
  parent_id: string | null;
  sort_order: number;
  lock_reason: LockReason;
};
/** One live row of her coach's community, with what the existing rules say of it for her. */
type LockedSpaceFact = {
  id: string;
  name: string;
  kind: string;
  visibility: string;
  status: string;
  parent_id: string | null;
  sort_order: number;
  coach_id: string;
  member: boolean;
  open: boolean;
  mine: string | null;
  left: boolean;
};
type LinkedPackage = {
  cohort_id: string;
  id: string;
  name: string;
  coach_id: string;
  is_active: boolean;
  archived_at: Date | null;
  published_at: Date | null;
};
type LockedModule = {
  lockedStubs(input: {
    facts: readonly LockedSpaceFact[];
    packages: readonly LinkedPackage[];
    selling: boolean;
    listed: ReadonlySet<string>;
  }): LockedSpace[];
  lockedSpaces(
    prisma: PrismaService,
    userId: string,
    listed: ReadonlySet<string>,
  ): Promise<LockedSpace[]>;
};
// The module and the wire shape this PR adds, read when a case runs: at the tests' own commit neither exists, so
// every case that needs them is red there.
const lockedModule = (): LockedModule =>
  jest.requireActual<LockedModule>('../../../src/community/cohorts/community-locked-spaces');
const schema = (name: 'LockedSpaceSchema' | 'CommunityCohortListResponseSchema'): z.ZodTypeAny => {
  const dto = jest.requireActual<Record<string, z.ZodTypeAny | undefined>>(
    '../../../src/community/dto/community-cohort.dto',
  );
  const found = dto[name];
  if (!found) throw new Error(`${name} is not in community-cohort.dto.ts`);
  return found;
};
const lockedStubs: LockedModule['lockedStubs'] = (input) => lockedModule().lockedStubs(input);

const COACH = 'coach-x';
const OTHER_COACH = 'coach-y';
const STUB_KEYS = ['id', 'kind', 'lock_reason', 'name', 'parent_id', 'sort_order'];

// Every space a case names gets its own uuid, so a stub reads back as the name it was made with.
const U = new Proxy({} as Record<string, string>, {
  get: (ids, k: string) => (ids[k] ??= randomUUID()),
});
const nameOf = (id: string | null) =>
  id === null ? null : (Object.entries(U).find(([, v]) => v === id)?.[0] ?? `unknown ${id}`);

/** One live row of her coach's community, as lockedSpaceFacts reads it: by default a 'members' chat she cannot open,
 *  at the top level, in a community she belongs to. */
const fact = (key: string, over: Partial<LockedSpaceFact> = {}): LockedSpaceFact => ({
  id: U[key],
  name: `Space ${key}`,
  kind: 'chat',
  visibility: 'members',
  status: 'active',
  parent_id: null,
  sort_order: 0,
  coach_id: COACH,
  member: true,
  open: false,
  mine: null,
  left: false,
  ...over,
});
const under = (parent: string, over: Partial<LockedSpaceFact> = {}) => ({
  parent_id: U[parent],
  ...over,
});

/** A package linked to a space: by default live (switched on, not archived, published) and of her coach. */
const pkg = (space: string, id: string, over: Partial<LinkedPackage> = {}): LinkedPackage => ({
  cohort_id: U[space],
  id,
  name: `Package ${id}`,
  coach_id: COACH,
  is_active: true,
  archived_at: null,
  published_at: new Date('2026-11-01T00:00:00Z'),
  ...over,
});

const run = (
  facts: LockedSpaceFact[],
  packages: LinkedPackage[] = [],
  opts: { selling?: boolean; listed?: string[] } = {},
): LockedSpace[] =>
  lockedStubs({
    facts,
    packages,
    selling: opts.selling ?? true,
    listed: new Set((opts.listed ?? []).map((k) => U[k])),
  });
/** The stubs as [name, parent name, reason] (a package reason lists its package ids). */
const read = (stubs: LockedSpace[]) =>
  stubs.map((s) => [
    nameOf(s.id),
    nameOf(s.parent_id),
    s.lock_reason.kind === 'package'
      ? `package ${s.lock_reason.packages.map((p) => p.id).join(',')}`
      : 'chosen',
  ]);

describe('LOCKED-SECTIONS-BE: the locked stubs of a member list', () => {
  describe('the stub', () => {
    it('a members space she cannot open: one stub, exactly six keys, the reason "the coach picks who joins"', () => {
      const [stub, ...rest] = run([fact('calls', { name: 'Small group calls', sort_order: 3 })]);
      expect(rest).toEqual([]);
      expect(Object.keys(stub).sort()).toEqual(STUB_KEYS);
      expect(stub).toEqual({
        id: U.calls,
        name: 'Small group calls',
        kind: 'chat',
        parent_id: null,
        sort_order: 3,
        lock_reason: { kind: 'chosen' },
      });
      expect(schema('LockedSpaceSchema').parse(stub)).toEqual(stub);
    });

    it('a package section she cannot open: the reason names the live package that opens it, by id and name only', () => {
      const [stub] = run(
        [
          fact('cut', {
            name: 'Summer Cut',
            kind: 'section',
            visibility: 'package',
            sort_order: 4,
          }),
        ],
        [pkg('cut', 'p-cut', { name: '12-week cut plan' })],
      );
      expect(stub).toEqual({
        id: U.cut,
        name: 'Summer Cut',
        kind: 'section',
        parent_id: null,
        sort_order: 4,
        lock_reason: { kind: 'package', packages: [{ id: 'p-cut', name: '12-week cut plan' }] },
      });
      expect(Object.keys(stub).sort()).toEqual(STUB_KEYS);
      expect(Object.keys((stub.lock_reason as { packages: object[] }).packages[0]).sort()).toEqual([
        'id',
        'name',
      ]);
    });

    it('the wire shape refuses a seventh key, a package with more than its id and name, an empty package list', () => {
      const stub = run([fact('calls')])[0];
      for (const extra of [
        'member_count',
        'unread_count',
        'description',
        'visibility',
        'workspace_id',
        'left_at',
      ]) {
        expect(schema('LockedSpaceSchema').safeParse({ ...stub, [extra]: 0 }).success).toBe(false);
      }
      const reason = (lock_reason: unknown) =>
        schema('LockedSpaceSchema').safeParse({ ...stub, lock_reason }).success;
      expect(reason({ kind: 'package', packages: [{ id: 'p', name: 'P' }] })).toBe(true);
      expect(
        reason({ kind: 'package', packages: [{ id: 'p', name: 'P', amount_cents: 900 }] }),
      ).toBe(false);
      expect(reason({ kind: 'package', packages: [] })).toBe(false);
      expect(reason({ kind: 'chosen', packages: [] })).toBe(false);
      expect(reason({ kind: 'open' })).toBe(false);
    });

    it('the list answer takes `locked` as an optional key, so the coach answer without it still parses', () => {
      const stub = run([fact('calls')])[0];
      const base = { feature_flag_state: 'enabled', cohorts: [] };
      const list = schema('CommunityCohortListResponseSchema');
      expect(list.parse(base)).toEqual(base);
      expect(list.parse({ ...base, locked: [stub] })).toEqual({ ...base, locked: [stub] });
      expect(list.safeParse({ ...base, locked: [{ ...stub, member_count: 4 }] }).success).toBe(
        false,
      );
    });
  });

  describe('which rows are stubs (CONTRACT rules 1 to 8, one case each)', () => {
    const cases: Array<[string, LockedSpaceFact[], string[]]> = [
      ['rule 1: a draft is never a stub', [fact('draft', { status: 'draft' })], []],
      ['rule 1: an archived row is never a stub', [fact('gone', { status: 'archived' })], []],
      [
        'rule 2: nothing for a person who is not a member of that community',
        [fact('calls', { member: false })],
        [],
      ],
      [
        'rule 3: a space the rule opens to her is in `cohorts`, never a stub',
        [fact('open', { open: true })],
        [],
      ],
      [
        'rule 4: a public space is never a stub (she can join it herself)',
        [fact('pub', { visibility: 'public' })],
        [],
      ],
      [
        'rule 4: a clients space is never a stub (closed only by a removal or a ban)',
        [fact('cli', { visibility: 'clients' })],
        [],
      ],
      [
        'rule 5: a space the coach removed her from stays hidden',
        [fact('rem', { mine: 'removed' })],
        [],
      ],
      ['rule 5: a space she is muted in stays hidden', [fact('mut', { mine: 'muted' })], []],
      ['rule 5: an invitation still waiting: a stub', [fact('inv', { mine: 'invited' })], ['inv']],
      [
        'rule 5: her own row is active but the rule closes it (a package that ran out): a stub',
        [fact('lapsed', { mine: 'active' })],
        ['lapsed'],
      ],
      ['rule 6: a space she left stays out of her list', [fact('left', { left: true })], []],
    ];
    it.each(cases)('%s', (_name, facts, stubs) => {
      expect(run(facts).map((s) => nameOf(s.id))).toEqual(stubs);
    });

    it('rule 4: the visibility makes the reason: members -> chosen, package -> the package', () => {
      expect(
        read(run([fact('calls'), fact('cut', { visibility: 'package' })], [pkg('cut', 'p1')])),
      ).toEqual([
        ['calls', null, 'chosen'],
        ['cut', null, 'package p1'],
      ]);
    });

    it('rule 4: a public or clients space with a live package still linked (switched from package) is never a stub', () => {
      const facts = [fact('pub', { visibility: 'public' }), fact('cli', { visibility: 'clients' })];
      expect(run(facts, [pkg('pub', 'p1'), pkg('cli', 'p1')])).toEqual([]);
    });
  });

  describe('rule 7: a package is named only when it is live, of her coach, for that space, and on sale to her', () => {
    const space = [fact('cut', { visibility: 'package' })];
    const cases: Array<[string, Partial<LinkedPackage>]> = [
      ['an archived package', { archived_at: new Date('2026-11-20T00:00:00Z') }],
      ['a switched-off package', { is_active: false }],
      ['an unpublished (draft) package', { published_at: null }],
      ["another coach's package", { coach_id: OTHER_COACH }],
      ["another space's package", { cohort_id: U.elsewhere }],
    ];
    it.each(cases)('%s is never named, and alone it sends no stub', (_name, over) => {
      expect(run(space, [pkg('cut', 'dead', over)])).toEqual([]);
      expect(read(run(space, [pkg('cut', 'dead', over), pkg('cut', 'live')]))).toEqual([
        ['cut', null, 'package live'],
      ]);
    });

    it('when her coach cannot sell to her now, no package space is a stub (a "members" one still is)', () => {
      expect(
        read(run([...space, fact('calls')], [pkg('cut', 'live')], { selling: false })),
      ).toEqual([['calls', null, 'chosen']]);
    });

    it('several live packages: all named, in the order they come (oldest first from the read)', () => {
      expect(read(run(space, [pkg('cut', 'old'), pkg('cut', 'new')]))).toEqual([
        ['cut', null, 'package old,new'],
      ]);
    });
  });

  describe('rule 8 and the place in the tree', () => {
    it('a stub never sits inside a stub, at any depth: a locked section brings none of the rows under it', () => {
      const facts = [
        fact('cut', { kind: 'section', visibility: 'package' }),
        fact('qa', under('cut', { visibility: 'package' })),
        fact('inner', under('cut', { kind: 'section' })),
        fact('deep', under('inner')),
      ];
      expect(read(run(facts, [pkg('cut', 'p1'), pkg('qa', 'p1')]))).toEqual([
        ['cut', null, 'package p1'],
      ]);
    });

    it('a locked row under a locked section stays out even with a section she can read in between', () => {
      const facts = [
        fact('cut', { kind: 'section' }),
        fact('mid', under('cut', { kind: 'section', visibility: 'clients', open: true })),
        fact('calls', under('mid')),
      ];
      expect(read(run(facts, [], { listed: ['mid'] }))).toEqual([['cut', null, 'chosen']]);
    });

    it('a locked row inside a section she can read sits inside it (parent_id: that section)', () => {
      const facts = [
        fact('spring', { kind: 'section', visibility: 'clients', open: true }),
        fact('calls', under('spring', { sort_order: 1 })),
      ];
      const [stub] = run(facts, [], { listed: ['spring'] });
      expect([nameOf(stub.parent_id), stub.sort_order]).toEqual(['spring', 1]);
    });

    it('a locked row whose section is not in this answer (hidden, a draft, left) sits at the top level', () => {
      const facts = [
        fact('draftsec', { kind: 'section', status: 'draft' }),
        fact('calls', under('draftsec')),
        fact('leftsec', { kind: 'section', visibility: 'clients', open: true }),
        fact('calls2', under('leftsec')),
      ];
      // leftsec is open to her but she left it, so it is not in `cohorts` (not listed).
      expect(read(run(facts))).toEqual([
        ['calls', null, 'chosen'],
        ['calls2', null, 'chosen'],
      ]);
    });

    it('a section that is locked but sends no stub (no live package) does not hide the locked rows under it', () => {
      const facts = [
        fact('cut', { kind: 'section', visibility: 'package' }),
        fact('calls', under('cut')),
      ];
      expect(read(run(facts, [pkg('cut', 'gone', { is_active: false })]))).toEqual([
        ['calls', null, 'chosen'],
      ]);
    });

    it('stubs keep the order of the facts (the read orders them as `cohorts`: sort_order, then oldest)', () => {
      const facts = [
        fact('b', { sort_order: 1 }),
        fact('a', { sort_order: 2 }),
        fact('c', { sort_order: 2 }),
      ];
      expect(run(facts).map((s) => nameOf(s.id))).toEqual(['b', 'a', 'c']);
    });

    it('a parent loop (never written: the layout rules refuse it) ends instead of hanging', () => {
      const facts = [fact('x', under('y')), fact('y', under('x'))];
      expect(run(facts)).toEqual([]);
    });
  });
});

describe('LOCKED-SECTIONS-BE: GET /community/cohorts wiring', () => {
  const prisma = {
    communitySpaceRead: { findMany: jest.fn().mockResolvedValue([]) },
    $queryRaw: jest.fn().mockResolvedValue([]),
  };
  const repo = {
    findCohortsForUser: jest.fn().mockResolvedValue([]),
    spaceFacts: jest.fn().mockResolvedValue(() => ({ is_default: false, member_count: 0 })),
  };
  const service = new CommunityService(
    prisma as unknown as PrismaService,
    repo as unknown as CommunityRepository,
    {} as CommunitySafetyService,
  );
  const stub: LockedSpace = {
    id: U.calls,
    name: 'Small group calls',
    kind: 'chat',
    parent_id: null,
    sort_order: 1,
    lock_reason: { kind: 'chosen' },
  };
  const person = (role: string) =>
    ({ id: `${role}-1`, role, coach_id: role === 'student' ? COACH : null }) as User;
  let spy: jest.SpyInstance;
  beforeEach(() => {
    spy = jest.spyOn(lockedModule(), 'lockedSpaces').mockResolvedValue([stub]);
  });
  afterEach(() => spy?.mockRestore());

  it('a client gets `locked` beside an unchanged `cohorts`, with and without ?include_left=1', async () => {
    for (const includeLeft of [false, true]) {
      const answer = await service.getCohorts(person('student'), includeLeft);
      expect(answer).toEqual({ feature_flag_state: 'enabled', cohorts: [], locked: [stub] });
    }
    expect(spy).toHaveBeenCalledWith(prisma, 'student-1', new Set());
  });

  it.each(['coach', 'owner'])(
    "the %s's answer is unchanged: no `locked` key, no locked read",
    async (role) => {
      const answer = await service.getCohorts(person(role));
      expect(answer).toEqual({ feature_flag_state: 'enabled', cohorts: [] });
      expect(Object.keys(answer)).toEqual(['feature_flag_state', 'cohorts']);
      expect(spy).not.toHaveBeenCalled();
    },
  );
});
