import type { AuditService } from '../src/audit/audit.service';
import { CoachService } from '../src/coach/coach.service';
import { ConsentScope, type ConsentService } from '../src/consent/consent.service';
import type { PrismaService } from '../src/prisma.service';

// FAST-FOOD-BE (#DYN-E125): the coach reads the client's own fasting timer beside the food log.
// GET /coach/clients/:id/timeline carries `fasts`: id, start, end or null, and the client's own day the fast
// ended on (today for one that runs). Nothing else of the row, for the food log's readers and its days only.

type Fast = {
  id: string;
  user_id: string;
  start_time: Date;
  end_time: Date | null;
  protocol: string | null;
  notes: string | null;
};
type EndsAt = { end_time: null | { gte: Date } };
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

function world(fasts: Fast[], timezone = 'America/Los_Angeles', foodShared = true) {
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
      findFirst: jest.fn(async ({ where }: { where: unknown }) =>
        JSON.stringify(where).includes('coach-A') ? { id: 'client-1', name: 'Client One' } : null,
      ),
    },
    notificationPreferences: {
      findUnique: jest.fn(async () => ({ timezone, timezone_updated_at: new Date(0) })),
    },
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
  );
  const read = (coach = 'coach-A', days = 7) =>
    service.getClientTimeline(coach, 'client-1', days, 'coach') as Promise<Record<string, unknown>>;
  return { read, fastingWindow };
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
});
