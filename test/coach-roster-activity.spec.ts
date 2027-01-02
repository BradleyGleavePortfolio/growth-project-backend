import { CoachController } from '../src/coach/coach.controller';
import { CoachService } from '../src/coach/coach.service';
import { ConsentScope, ConsentService } from '../src/consent/consent.service';
import type { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';

/** Typed test double: the fake implements only what the unit under test calls. */
function stub<T>(v: unknown): T {
  return v as T;
}
type CoachServiceArgs = ConstructorParameters<typeof CoachService>;
type CoachControllerArgs = ConstructorParameters<typeof CoachController>;

// UX-COACHLOOKUP-124: GET /coach/clients carries, per client, the latest
// logged day and the check-ins waiting for review, so the coach's Clients
// list can show how each client is doing without opening them. Every slice
// follows the client summary's rule (#SHARE-SIMPLE, #SHARE-JOIN: every slice,
// with the profile, for the coach's current clients, whatever the old
// switches say); token columns never leave the server.

const day = (s: string) => new Date(`${s}T00:00:00.000Z`);

function rosterRow(id: string, name: string) {
  return {
    id,
    name,
    email: `${id}@example.test`,
    role: 'student',
    coach_id: 'coach-A',
    archived_at: null,
    created_at: day('2026-09-01'),
    deletion_token_hash: 'hash-secret',
    full_name_shown: true,
    full_name_coach_id: 'an-earlier-coach',
    deletion_token_expires_at: day('2026-12-01'),
    expo_push_token: 'ExponentPushToken[secret]',
    profile: { id: `p-${id}`, current_weight_lbs: 180, injuries: ['knee'] },
  };
}

// NEEDS-YOU-BE: logged_at feeds oldest_check_in_to_review_at.
const defaultCheckIns = [
  {
    user_id: 'c1',
    date: '2026-10-03',
    reviewed_by_coach: false,
    logged_at: '2026-10-03T07:15:00Z',
  },
  {
    user_id: 'c1',
    date: '2026-10-04',
    reviewed_by_coach: false,
    logged_at: '2026-10-04T08:00:00Z',
  },
  {
    user_id: 'c2',
    date: '2026-10-05',
    reviewed_by_coach: false,
    logged_at: '2026-10-05T09:30:00Z',
  },
];

// A message counts as not quiet: Ana wrote to this coach, and earlier to the coach before.
const messages = [
  { client_id: 'c1', coach_id: 'coach-A', created_at: new Date('2026-10-12T02:30:00Z') },
  { client_id: 'c1', coach_id: 'an-earlier-coach', created_at: new Date('2026-10-13T09:00:00Z') },
];

function makePrisma(consentRows: Array<Record<string, unknown>>, checkIns = defaultCheckIns) {
  const maxBy = (rows: Array<{ user_id: string; date: string }>) =>
    jest.fn(async ({ where }: { where: { user_id: { in: string[] } } }) => {
      const out = new Map<string, Date>();
      for (const r of rows) {
        if (!where.user_id.in.includes(r.user_id)) continue;
        const d = day(r.date);
        const prev = out.get(r.user_id);
        if (!prev || d > prev) out.set(r.user_id, d);
      }
      return [...out].map(([user_id, date]) => ({ user_id, _max: { date } }));
    });
  return {
    user: {
      findMany: jest
        .fn()
        .mockResolvedValue([rosterRow('c1', 'Ana Lopez'), rosterRow('c2', 'Ben Cho')]),
    },
    clientCoachConsent: { findMany: jest.fn().mockResolvedValue(consentRows) },
    loggedFoodEntry: {
      groupBy: maxBy([
        { user_id: 'c1', date: '2026-10-05' },
        { user_id: 'c1', date: '2026-10-01' },
        { user_id: 'c2', date: '2026-10-06' },
      ]),
    },
    workoutSession: {
      groupBy: maxBy([
        { user_id: 'c1', date: '2026-10-02' },
        { user_id: 'c2', date: '2026-10-06' },
      ]),
    },
    weightLog: {
      groupBy: maxBy([
        { user_id: 'c1', date: '2026-10-06' },
        { user_id: 'c2', date: '2026-10-06' },
      ]),
    },
    coachMessage: {
      groupBy: jest.fn(async () =>
        messages.map(({ created_at, ...of }) => ({ ...of, _max: { created_at } })),
      ),
    },
    checkIn: {
      groupBy: jest.fn(
        async (args: {
          where: { user_id: { in: string[] }; reviewed_by_coach?: boolean };
          _count?: unknown;
          _min?: unknown;
        }) => {
          const rows = checkIns.filter(
            (c) =>
              args.where.user_id.in.includes(c.user_id) &&
              (args.where.reviewed_by_coach === undefined ||
                c.reviewed_by_coach === args.where.reviewed_by_coach),
          );
          const ids = [...new Set(rows.map((r) => r.user_id))];
          if (args._count) {
            return ids.map((user_id) => {
              const mine = rows.filter((r) => r.user_id === user_id);
              const oldest = new Date(Math.min(...mine.map((r) => Date.parse(r.logged_at))));
              return {
                user_id,
                _count: { _all: mine.length },
                ...(args._min ? { _min: { logged_at: oldest } } : {}),
              };
            });
          }
          return ids.map((user_id) => ({
            user_id,
            _max: {
              date: rows
                .filter((r) => r.user_id === user_id)
                .map((r) => day(r.date))
                .sort((a, b) => +b - +a)[0],
            },
          }));
        },
      ),
    },
  };
}

const audit = stub<CoachServiceArgs[1]>({ write: jest.fn(async () => undefined) });
// The real rule; coach-A coaches c1 and c2 now.
const consentFor = (prisma: unknown) =>
  new ConsentService(
    stub(prisma),
    stub({ write: jest.fn() }),
    stub<SubCoachScopeService>({
      getAuthorizedClientIds: async (id: string) => (id === 'coach-A' ? ['c1', 'c2'] : []),
    }),
  );
const granted = (client_id: string, scope: string) => ({
  client_id,
  scope,
  granted_at: day('2026-09-02'),
  revoked_at: null,
});

describe('GET /coach/clients roster activity (UX-COACHLOOKUP-124)', () => {
  it('coach sees every slice and the profile for each client they coach, switches or not; tokens never sent', async () => {
    const prisma = makePrisma([
      granted('c1', ConsentScope.FITNESS_FOOD_MACROS),
      granted('c1', ConsentScope.FITNESS_WORKOUTS),
      granted('c1', ConsentScope.FITNESS_HABITS_PROGRESS),
      // c2 granted food once and later revoked it: hidden.
      { ...granted('c2', ConsentScope.FITNESS_FOOD_MACROS), revoked_at: day('2026-09-10') },
    ]);
    const svc = new CoachService(stub<CoachServiceArgs[0]>(prisma), audit, consentFor(prisma));
    const controller = new CoachController(
      svc,
      stub<CoachControllerArgs[1]>({ capture: jest.fn() }),
      stub<CoachControllerArgs[2]>({}),
    );

    const req = stub<Parameters<CoachController['getClients']>[0]>({
      user: { id: 'coach-A', role: 'coach' },
    });
    const rows = await controller.getClients(req, 'all');

    expect(prisma.clientCoachConsent.findMany).not.toHaveBeenCalled(); // no switch left to read
    const [ana, ben] = rows;
    expect(ana.id).toBe('c1');
    expect(ana.activity).toEqual({
      shared: true,
      last_active_on: '2026-10-06',
      last_food_on: '2026-10-05',
      last_workout_on: '2026-10-02',
      last_weigh_in_on: '2026-10-06',
      last_check_in_on: '2026-10-04',
      check_ins_to_review: 2,
      oldest_check_in_to_review_at: '2026-10-03T07:15:00.000Z',
      last_message_at: '2026-10-12T02:30:00.000Z',
    });
    expect(ana.profile).toEqual(expect.objectContaining({ id: 'p-c1' }));

    // c2 turned Food logs off before #SHARE-SIMPLE and never shared check-ins.
    expect(ben.activity).toEqual({
      shared: true,
      last_active_on: '2026-10-06',
      last_food_on: '2026-10-06',
      last_workout_on: '2026-10-06',
      last_weigh_in_on: '2026-10-06',
      last_check_in_on: '2026-10-05',
      check_ins_to_review: 1,
      oldest_check_in_to_review_at: '2026-10-05T09:30:00.000Z',
      last_message_at: null,
    });
    expect(ben.profile).toEqual(expect.objectContaining({ id: 'p-c2' }));
    expect(prisma.loggedFoodEntry.groupBy.mock.calls[0][0].where.user_id.in).toEqual(['c1', 'c2']);

    for (const r of rows) {
      expect(r).not.toHaveProperty('deletion_token_hash');
      expect(r).not.toHaveProperty('deletion_token_expires_at');
      expect(r).not.toHaveProperty('expo_push_token');
      expect(r).not.toHaveProperty('full_name_shown'); // NAMES-OPT-IN
      expect(r).not.toHaveProperty('full_name_coach_id');
      expect(r).toEqual(
        expect.objectContaining({
          name: expect.any(String),
          email: expect.any(String),
          archived_at: null,
        }),
      );
    }
  });

  it('the profile, the weigh-in and the check-ins count without a stored grant', async () => {
    const prisma = makePrisma([
      granted('c1', ConsentScope.FITNESS_BODY_METRICS),
      granted('c1', ConsentScope.FITNESS_FOOD_MACROS),
    ]);
    const svc = new CoachService(stub<CoachServiceArgs[0]>(prisma), audit, consentFor(prisma));
    const [ana] = await svc.withRosterActivity(
      'coach-A',
      'coach',
      await svc.getClients('coach-A', 'all', 'coach'),
    );
    expect(ana.profile).toEqual(expect.objectContaining({ id: 'p-c1' }));
    expect(ana.activity.last_weigh_in_on).toBe('2026-10-06');
    expect(ana.activity.last_active_on).toBe('2026-10-06');
    expect(ana.activity.check_ins_to_review).toBe(2);
  });

  it('owner sees every slice without a consent read', async () => {
    const prisma = makePrisma([]);
    const svc = new CoachService(stub<CoachServiceArgs[0]>(prisma), audit, consentFor(prisma));
    const rows = await svc.withRosterActivity(
      'owner-1',
      'owner',
      await svc.getClients('owner-1', 'all', 'owner'),
    );
    expect(prisma.clientCoachConsent.findMany).not.toHaveBeenCalled();
    expect(rows[1].activity).toEqual(
      expect.objectContaining({
        shared: true,
        last_active_on: '2026-10-06',
        check_ins_to_review: 1,
        oldest_check_in_to_review_at: '2026-10-05T09:30:00.000Z',
      }),
    );
    expect(rows[1].profile).toEqual(expect.objectContaining({ id: 'p-c2' }));
  });

  // NEEDS-YOU-BE: how long the oldest check-in has waited, from the same rows
  // as check_ins_to_review and behind the same habits consent.
  it('oldest_check_in_to_review_at skips reviewed check-ins and is null with none waiting', async () => {
    const prisma = makePrisma(
      [],
      [
        {
          user_id: 'c1',
          date: '2026-10-03',
          reviewed_by_coach: true,
          logged_at: '2026-10-03T07:15:00Z',
        },
        {
          user_id: 'c1',
          date: '2026-10-04',
          reviewed_by_coach: false,
          logged_at: '2026-10-04T08:00:00Z',
        },
        {
          user_id: 'c2',
          date: '2026-10-05',
          reviewed_by_coach: true,
          logged_at: '2026-10-05T09:30:00Z',
        },
      ],
    );
    const svc = new CoachService(stub<CoachServiceArgs[0]>(prisma), audit, consentFor(prisma));
    const [ana, ben] = await svc.withRosterActivity(
      'coach-A',
      'coach',
      await svc.getClients('coach-A', 'all', 'coach'),
    );
    expect(ana.activity.check_ins_to_review).toBe(1);
    expect(ana.activity.oldest_check_in_to_review_at).toBe('2026-10-04T08:00:00.000Z');
    expect(ben.activity.check_ins_to_review).toBe(0);
    expect(ben.activity.oldest_check_in_to_review_at).toBeNull();
  });

  it('oldest_check_in_to_review_at is null, never a time, without habits consent', async () => {
    // coach-B does not coach c1 or c2 (moved away): no slice is shared.
    const prisma = makePrisma([granted('c1', ConsentScope.FITNESS_HABITS_PROGRESS)]);
    const svc = new CoachService(stub<CoachServiceArgs[0]>(prisma), audit, consentFor(prisma));
    const rows = await svc.withRosterActivity(
      'coach-B',
      'coach',
      await svc.getClients('coach-B', 'all', 'coach'),
    );
    for (const r of rows) {
      expect(r.activity.check_ins_to_review).toBeNull();
      expect(r.activity.oldest_check_in_to_review_at).toBeNull();
    }
    expect(prisma.checkIn.groupBy).not.toHaveBeenCalled();
  });

  it('an empty page makes no extra queries', async () => {
    const prisma = makePrisma([]);
    const svc = new CoachService(stub<CoachServiceArgs[0]>(prisma), audit, consentFor(prisma));
    expect(await svc.withRosterActivity('coach-A', 'coach', [])).toEqual([]);
    expect(prisma.clientCoachConsent.findMany).not.toHaveBeenCalled();
    expect(prisma.loggedFoodEntry.groupBy).not.toHaveBeenCalled();
  });
});
