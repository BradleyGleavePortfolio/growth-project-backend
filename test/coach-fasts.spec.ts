import type { AuditService } from '../src/audit/audit.service';
import { CoachService } from '../src/coach/coach.service';
import { ConsentScope, type ConsentService } from '../src/consent/consent.service';
import type { PrismaService } from '../src/prisma.service';
import type { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';

// FAST-FOOD-BE (#DYN-E125): the coach reads the client's own fasting timer beside the food log.
// GET /coach/clients/:id/timeline carries `fasts`: id, start, end or null, and the client's own day the fast
// ended on (today for one that runs). Nothing else of the row, for the food log's readers and its days only.
// `client_time_zone` names the zone those days are counted in, for the same readers, also without a fast.

type Fast = {
  id: string;
  user_id: string;
  start_time: Date;
  end_time: Date | null;
  protocol: string | null;
  notes: string | null;
};
type EndsAt = { end_time: null | { gte: Date } };
type Scope = { coach_id?: string; id?: { in: string[] } };
type Query = {
  where: { user_id: string; OR: EndsAt[] };
  select: Partial<Record<keyof Fast, true>>;
};

const stub = <T>(part: unknown) => part as T;
const NOTE = 'Drank tea at noon';
const fast = (id: string, start: string, end: string | null): Fast => ({
  ...{ id, user_id: 'client-1', protocol: '16:8', notes: NOTE },
  start_time: new Date(start),
  end_time: end === null ? null : new Date(end),
});

/**
 * Client One is coach A's (`left`: nobody's now); T is a coach of A's team, with the clients in `team`.
 * `zones`: the zone each person's phone gave. Who is not in it has the column's default only.
 */
function world(
  fasts: Fast[],
  zones: string | Record<string, string> = 'America/Los_Angeles',
  foodShared = true,
  { left = false, team = [] as string[] } = {},
) {
  const coach_id = left ? null : 'coach-A';
  const none = { findMany: jest.fn(async () => []) };
  const fastingWindow = {
    // The stored rows by the query's own words, newest start first, with the columns it asks for.
    findMany: jest.fn(async ({ where, select }: Query) =>
      fasts
        .filter((f) => f.user_id === where.user_id)
        .filter((f) =>
          where.OR.some(({ end_time: e }) =>
            e === null ? f.end_time === null : f.end_time !== null && f.end_time >= e.gte,
          ),
        )
        .sort((a, b) => b.start_time.getTime() - a.start_time.getTime())
        .map((f) => Object.fromEntries(Object.entries(f).filter(([k]) => k in select))),
    ),
  };
  const prisma = {
    user: {
      findFirst: jest.fn(async ({ where }: { where: { AND: [unknown, Scope] } }) => {
        const [, scope] = where.AND;
        const reads = scope.id ? scope.id.in.includes('client-1') : scope.coach_id === coach_id;
        return reads ? { id: 'client-1', name: 'Client One' } : null;
      }),
      findUnique: jest.fn(async () => ({ coach_id })),
    },
    notificationPreferences: {
      findUnique: jest.fn(async ({ where }: { where: { user_id: string } }) => {
        const given = typeof zones === 'string' ? zones : zones[where.user_id];
        return { timezone: given ?? 'Asia/Tokyo', timezone_updated_at: given ? new Date(0) : null };
      }),
    },
    coachProfile: { findUnique: jest.fn(async () => null) },
    ...{ loggedFoodEntry: none, workoutSession: none, weightLog: none, checkIn: none },
    fastingWindow,
  };
  const consent = {
    coachCanAccess: async (_coach: string, _client: string, scope: string) =>
      scope !== ConsentScope.FITNESS_FOOD_MACROS || foodShared,
  };
  const service = new CoachService(
    stub<PrismaService>(prisma),
    stub<AuditService>({ write: jest.fn(async () => undefined) }),
    stub<ConsentService>(consent),
    stub<SubCoachScopeService>({
      isSubCoach: async (id: string) => id === 'coach-T',
      getAuthorizedClientIds: async () => team,
    }),
  );
  const read = (coach = 'coach-A', days = 7) =>
    service.getClientTimeline(coach, 'client-1', days, 'coach') as Promise<Record<string, unknown>>;
  return { read, fastingWindow, prisma };
}

const days = (answer: Record<string, unknown>) =>
  (answer.fasts as { id: string; day: string }[]).map((f) => `${f.id} ${f.day}`);

describe("the coach's timeline: a client's fasts beside the meals", () => {
  const at = (now: string) => jest.useFakeTimers({ now: new Date(now) });
  afterEach(() => jest.useRealTimers());

  it('sends id, start, end and the client day it ended on, over midnight, and no word of the note', async () => {
    at('2027-01-02T20:00:00Z');
    // 6:42 PM on December 31 to 8:30 PM on January 1 in Los Angeles; January 2 by the server's clock.
    const { read } = world([fast('a', '2027-01-01T02:42:00Z', '2027-01-02T04:30:00Z')]);
    const answer = await read();
    expect(answer.fasts).toEqual([
      {
        id: 'a',
        start_time: new Date('2027-01-01T02:42:00Z'),
        end_time: new Date('2027-01-02T04:30:00Z'),
        day: '2027-01-01',
      },
    ]);
    expect(JSON.stringify(answer)).not.toContain(NOTE);
    expect(JSON.stringify(answer)).not.toContain('16:8');
    // An installed phone draws `events`: nothing new in it.
    expect(answer.events).toEqual([]);
  });

  it("puts a running fast first, on the client's today", async () => {
    at('2027-01-03T05:00:00Z');
    const { read } = world([
      fast('ended', '2027-01-02T01:00:00Z', '2027-01-02T17:00:00Z'),
      fast('runs', '2027-01-03T02:00:00Z', null),
    ]);
    const answer = await read();
    expect(days(answer)).toEqual(['runs 2027-01-02', 'ended 2027-01-02']);
    expect(answer.fasts).toMatchObject([{ end_time: null }, {}]);
  });

  it('keeps the client day on both sides of the change of the clock', async () => {
    at('2027-03-16T15:00:00Z');
    const { read } = world(
      [
        // 11:30 PM on March 13, still winter time; 12:30 AM on March 15, already summer time.
        fast('before', '2027-03-13T14:00:00Z', '2027-03-14T04:30:00Z'),
        fast('after', '2027-03-14T12:00:00Z', '2027-03-15T04:30:00Z'),
      ],
      'America/New_York',
    );
    expect(days(await read())).toEqual(['after 2027-03-15', 'before 2027-03-13']);
  });

  it('covers the days of the meals, counted as the client lives them', async () => {
    at('2027-01-02T20:00:00Z');
    // Seven days back is December 26. 11 PM on the 25th is out, 1 AM on the 26th is in.
    const { read } = world([
      fast('out', '2026-12-25T18:00:00Z', '2026-12-26T07:00:00Z'),
      fast('in', '2026-12-26T08:00:00Z', '2026-12-26T09:00:00Z'),
    ]);
    expect(days(await read())).toEqual(['in 2026-12-26']);
    // In Auckland the 26th begins at 11 AM UTC on the 25th.
    const east = world(
      [fast('in', '2026-12-25T01:00:00Z', '2026-12-25T12:00:00Z')],
      'Pacific/Auckland',
    );
    expect(days(await east.read())).toEqual(['in 2026-12-26']);
  });

  it('reads no fast where the food log is not read', async () => {
    const fasts = [fast('a', '2027-01-01T02:42:00Z', null)];
    const notShared = world(fasts, undefined, false);
    expect(await notShared.read()).toMatchObject({
      ...{ fasts: [], meals: [] },
      consent: { food_macros: false },
    });
    expect(notShared.fastingWindow.findMany).not.toHaveBeenCalled();

    const other = world(fasts);
    expect(await other.read('coach-B')).toEqual({ error: 'Client not found' });
    expect(other.fastingWindow.findMany).not.toHaveBeenCalled();
  });

  describe('client_time_zone: the zone `day` is counted in', () => {
    // 12:30 AM on January 2 in New York, still January 1 in Denver and in Los Angeles.
    const ended = [fast('a', '2027-01-01T16:00:00Z', '2027-01-02T05:30:00Z')];
    const told = (answer: Record<string, unknown>) => [answer.client_time_zone, ...days(answer)];
    beforeEach(() => at('2027-01-02T20:00:00Z'));

    it("the client's own, whatever zone the coach is in", async () => {
      const zones = { 'client-1': 'America/New_York', 'coach-A': 'America/Denver' };
      expect(told(await world(ended, zones).read())).toEqual(['America/New_York', 'a 2027-01-02']);
    });

    it("no zone of the client: their coach's; nobody gave one: Pacific", async () => {
      const coachs = world(ended, { 'coach-A': 'America/Denver' });
      expect(told(await coachs.read())).toEqual(['America/Denver', 'a 2027-01-01']);
      expect(told(await world(ended, {}).read())).toEqual(['America/Los_Angeles', 'a 2027-01-01']);
    });

    it('is there without a fast too: the meals need it', async () => {
      const answer = await world([], 'America/New_York').read();
      expect(answer).toMatchObject({ fasts: [], client_time_zone: 'America/New_York' });
    });

    it('food log not shared: no key, and no zone is read', async () => {
      const { read, prisma } = world(ended, 'America/New_York', false);
      // As it goes over the wire.
      expect(JSON.stringify(await read())).not.toContain('client_time_zone');
      expect(prisma.notificationPreferences.findUnique).not.toHaveBeenCalled();
    });

    it("a team coach with the client reads what the head coach reads, never the team coach's zone", async () => {
      const team = { team: ['client-1'] };
      const phones = { 'client-1': 'America/New_York', 'coach-T': 'Asia/Tokyo' };
      const own = world(ended, phones, true, team);
      expect(told(await own.read('coach-T'))).toEqual(['America/New_York', 'a 2027-01-02']);
      const heads = { 'coach-A': 'America/Denver', 'coach-T': 'Asia/Tokyo' };
      const none = world(ended, heads, true, team);
      expect(told(await none.read('coach-T'))).toEqual(['America/Denver', 'a 2027-01-01']);
    });

    it('the client left, or is not with the team coach any more: refused, and no zone is read', async () => {
      const refused = async ({ read, prisma }: ReturnType<typeof world>, who: string) => {
        expect(Object.entries(await read(who))).toEqual([['error', 'Client not found']]);
        expect(prisma.notificationPreferences.findUnique).not.toHaveBeenCalled();
      };
      await refused(world(ended, 'America/New_York', true, { left: true }), 'coach-A');
      await refused(world(ended, 'America/New_York'), 'coach-T');
    });
  });
});
