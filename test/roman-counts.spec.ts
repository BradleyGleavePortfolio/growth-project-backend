import type * as Pieces from '../src/checkout/dunning-v2/unpaid-plan-pieces';
import { ClientContextService } from '../src/ai/context/client-context.service';
import type { ClientContext } from '../src/ai/context/client-context.types';
import { ClientInsightPrompt } from '../src/ai/prompts/client-insight.prompt';
import { WorkoutProgramPrompt } from '../src/ai/prompts/workout-program.prompt';
import { stub } from './utils/trial-fakes';

/**
 * ROMAN-COUNTS-BE: what Roman is told of a planned day for the coach is how many sets were asked for and done and how
 * many exercises were skipped, in numbers only. The rules of what is known are those of the coach's page
 * (skipped-seen.spec.ts). Fictional people: jordan is the client, sam the coach.
 */
type Row = Record<string, unknown>;
type Args = { where: Row; select?: Row; include?: Row; orderBy?: Row; take?: number };

const NAMES = ['squat', 'row', 'press', 'curl', 'dip', 'lunge', 'raise', 'plank'];
const frozen = (first = 1) =>
  NAMES.map((exercise_external_id, i) => ({
    ...{ exercise_external_id, order: first + i, sets: 3, reps_or_duration_seconds: 8 },
    ...{ weight_lbs: 35, rest_seconds: 60, superset_group_id: null, notes: 'Slow.', unit: 'reps' },
  }));
const planned = (id: string, more: Row = {}): Row => ({
  ...{ id, client_id: 'jordan', scheduled_for: new Date('2026-12-20') },
  ...{ completed_at: NOON },
  ...{ post_rpe: 7, post_notes: null, workout_plan: { name: 'Lower A', type: 'strength' } },
  ...{ snapshot: { exercises_json: frozen() }, adjustment_proposals: [], completion_payload: null },
  ...more,
});
type Logged = [day: string | null, order: number | null, sets: number, name?: string];
const workout = (...exercises: Logged[]): Row => ({
  exercises: exercises.map(([plan_assignment_id, plan_order, sets_completed, name = '']) => ({
    ...{ plan_assignment_id, plan_order, sets_completed, exercise_name: name },
  })),
});
const did = (order: number, sets = 3, day = 'd'): Logged => [day, order, sets];
/** Six of eight, one of them 2 of 3. */
const SIX = [did(1), did(3, 2), did(4), did(5), did(6), did(7)];
const ALL = NAMES.map((_, i) => did(i + 1));

/** Now, for the client in New York: Sunday the 20th, one in the afternoon. */
const NOON = new Date('2026-12-20T18:00:00Z');
beforeEach(() => jest.useFakeTimers({ now: NOON, doNotFake: ['nextTick', 'setImmediate'] }));
afterEach(() => jest.useRealTimers());

const timeOf = (at: unknown) => (at instanceof Date ? at.getTime() : at);
/** What a `where` lets through, as far as the reads of the days use it. */
const holds = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return stub<Row[]>(want).some((one) => holds(row, one));
    if (key === 'AND') return stub<Row[]>(want).every((one) => holds(row, one));
    if (key === 'NOT') return !holds(row, stub<Row>(want));
    const from = want instanceof Date ? undefined : stub<{ gte?: Date }>(want).gte;
    return from ? Number(timeOf(row[key])) >= from.getTime() : timeOf(row[key]) === timeOf(want);
  });

/** A related row comes only when it is asked for, as from the database. */
const RELATED = ['workout_plan', 'snapshot', 'adjustment_proposals'];
const only =
  (include: Row = {}) =>
  (row: Row): Row =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) => !RELATED.includes(key) || key in include),
    );

function world(
  days: Row[],
  workouts: Row[],
  zone: string | null = 'America/New_York',
  coachZones: Record<string, string> = { sam: 'Pacific/Auckland' },
) {
  const none = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
  };
  const read = jest.fn(async ({ select }: Args) => {
    const { exercises } = stub<{ exercises: { select: Row } }>(select);
    const asked = (row: Row) =>
      Object.fromEntries(Object.keys(exercises.select).map((key) => [key, row[key]]));
    return workouts.map((w) => ({ exercises: stub<Row[]>(w.exercises).map(asked) }));
  });
  const readDays = jest.fn(async ({ where, include, orderBy = {}, take }: Args) => {
    const back = orderBy.scheduled_for === 'desc' ? -1 : 1;
    const hits = days.filter((day) => holds(day, where));
    hits.sort((a, b) => back * (Number(a.scheduled_for) - Number(b.scheduled_for)));
    return hits.slice(0, take).map(only(include));
  });
  const user = { id: 'jordan', name: 'Jordan', coach_id: 'sam', profile: null };
  const own = zone && { timezone: zone, timezone_updated_at: NOON };
  const known: Row = {
    user: { findUnique: async () => user },
    notificationPreferences: {
      findUnique: async ({ where }: Args) => (where.user_id === 'jordan' ? own : null),
    },
    coachProfile: {
      findUnique: async ({ where }: Args) => {
        const timezone = coachZones[stub<string>(where.user_id)];
        return timezone ? { timezone } : null;
      },
    },
    clientWorkoutAssignment: { findMany: readDays },
    workoutSession: { findMany: read },
  };
  const prisma = new Proxy(known, { get: (all, table: string) => all[table] ?? none });
  const service = new ClientContextService(stub(prisma));
  const facts = (windowDays?: number, viewer = 'sam') =>
    service.build('jordan', viewer, windowDays);
  return { read, readDays, facts };
}
const numbersOf = (ctx: ClientContext) =>
  ctx.recent_workout_assignments.map((a) => [
    ...[a.sets_assigned, a.sets_done, a.exercises_skipped],
  ]);
const one = async (sets: Logged[], day: Row = {}) =>
  numbersOf(await world([planned('d', day)], [workout(...sets)]).facts())[0];
const NOT_KNOWN = [null, null, null];

const DAY = 86_400_000;
/** The day so many days from the 20th, as a coach's plan saves it: a plain date. */
const at = (n: number) => new Date(Date.UTC(2026, 11, 20) + n * DAY);
const dateOf = (n: number) => at(n).toISOString().slice(0, 10);
const from = (first: number, last: number, step = 1) =>
  Array.from({ length: (last - first) / step + 1 }, (_, i) => first + i * step);
const plan = (ns: number[]) => ns.map((n) => planned(`d${n}`, { scheduled_for: at(n) }));
/** The days in the two texts for the coach, in their order. */
const told = (ctx: ClientContext, windowDays = 7) => {
  const sent = (text: string) =>
    JSON.parse(text.slice(text.indexOf('<client_data>') + 13, text.lastIndexOf('</client_data>')));
  const days = (list: Array<{ date: string }>) => list.map(({ date }) => date);
  const insight = sent(ClientInsightPrompt.buildUser(ctx, { windowDays }));
  const program = sent(WorkoutProgramPrompt.buildUser(ctx, { weeks: 4, daysPerWeek: 3 }));
  expect(JSON.stringify([insight, program])).not.toContain('workouts_today');
  return {
    week: days(insight.recent_workout_assignments),
    program: days(program.recent_workouts),
  };
};

describe('ROMAN-COUNTS: which days Roman reads', () => {
  it('forty days ahead and full weeks behind: the last seven days first, then the nearest ahead', async () => {
    const { facts } = world(plan(from(-20, 40)), [workout(did(1, 3, 'd-1'))]);
    const ctx = await facts();
    expect(told(ctx)).toEqual({
      week: [0, -1, -2, -3, -4, -5, -6, 1, 2, 3].map(dateOf),
      program: [0, -1, -2, -3, 1, 2, 3, 4].map(dateOf),
    });
    // Read are the ten newest with today, and the ten nearest from tomorrow on.
    const read = ctx.recent_workout_assignments.map(({ date }) => date);
    expect(read).toEqual([...from(0, 9).map((n) => dateOf(-n)), ...from(1, 10).map(dateOf)]);
    // What was done yesterday reaches both, in numbers.
    for (const text of [
      ClientInsightPrompt.buildUser(ctx, {}),
      WorkoutProgramPrompt.buildUser(ctx, { weeks: 4, daysPerWeek: 3 }),
    ]) {
      expect(text).toMatch(/"sets_assigned": 24,\s+"sets_done": 3,\s+"exercises_skipped": 7/);
    }
  });

  it('three days a week and a long plan: the week behind, the days ahead, then what is older', async () => {
    // The 14th is the first of the last seven days, the 13th is not one of them.
    const { facts } = world(plan([...from(-15, -7, 2), -6, -4, -2, 1, 3, 5]), []);
    expect(told(await facts())).toEqual({
      week: [-2, -4, -6, 1, 3, 5, -7, -9, -11, -13].map(dateOf),
      program: [-2, -4, -6, -7, -9, 1, 3, 5].map(dateOf),
    });
  });

  it('nothing ahead: the newest days, as many as the texts always held', async () => {
    const { facts } = world(plan(from(-40, -2, 2)), []);
    expect(told(await facts())).toEqual({
      week: from(1, 10).map((n) => dateOf(-2 * n)),
      program: from(1, 8).map((n) => dateOf(-2 * n)),
    });
  });

  it('a client who begins today: today and the nearest days ahead', async () => {
    const { facts } = world(plan(from(0, 40)), []);
    expect(told(await facts())).toEqual({
      week: from(0, 9).map(dateOf),
      program: from(0, 7).map(dateOf),
    });
  });

  it('two workouts a day: seven of the week, then the days ahead', async () => {
    const days = from(-6, 5).flatMap((n) => [
      planned(`a${n}`, { scheduled_for: at(n) }),
      ...plan([n]),
    ]);
    const { week } = told(await world(days, []).facts());
    expect(week).toEqual([0, 0, -1, -1, -2, -2, -3, 1, 1, 2].map(dateOf));
  });

  it.each<[string, string | null, string, number[]]>([
    ['New York, half an hour before midnight', 'America/New_York', '2026-12-21T04:30:00Z', [0, 1]],
    [
      'New York, half an hour after midnight',
      'America/New_York',
      '2026-12-21T05:30:00Z',
      [1, 0, 2],
    ],
    ['Auckland, half an hour before midnight', 'Pacific/Auckland', '2026-12-20T10:30:00Z', [0, 1]],
    [
      'Auckland, half an hour after midnight',
      'Pacific/Auckland',
      '2026-12-20T11:30:00Z',
      [1, 0, 2],
    ],
    ["no zone of the client's own: the coach's", null, '2026-12-20T11:30:00Z', [1, 0, 2]],
  ])('today is the day of the client: %s', async (_name, zone, now, first) => {
    jest.setSystemTime(new Date(now));
    const { week } = told(await world(plan([0, 1, 2]), [], zone).facts());
    expect(week.slice(0, first.length)).toEqual(first.map(dateOf));
  });

  it("the client has no zone: today is the day of the one who asks, not of the client's own coach", async () => {
    jest.setSystemTime(new Date('2026-12-20T11:30:00Z'));
    const { facts } = world(plan([0, 1, 2]), [], null, { riley: 'Pacific/Auckland' });
    expect((await facts(7, 'riley')).workouts_today).toBe(dateOf(1));
    expect((await facts(7, 'sam')).workouts_today).toBe(dateOf(0));
  });

  it.each<[string, string, string, number]>([
    ['Los Angeles, eight in the evening', 'America/Los_Angeles', '2026-12-21T04:00:00Z', 0],
    ['Los Angeles, ten past midnight', 'America/Los_Angeles', '2026-12-21T08:10:00Z', 1],
    ['New York, eight in the evening', 'America/New_York', '2026-12-21T01:00:00Z', 0],
    ['New York, ten past midnight', 'America/New_York', '2026-12-21T05:10:00Z', 1],
    ['Auckland, eight in the evening', 'Pacific/Auckland', '2026-12-20T07:00:00Z', 0],
    ['Auckland, ten past midnight', 'Pacific/Auckland', '2026-12-20T11:10:00Z', 1],
  ])("both texts say the client's own day once: %s", async (_name, zone, now, n) => {
    jest.setSystemTime(new Date(now));
    const ctx = await world(plan(from(-3, 3)), [], zone).facts();
    const line = `Today is ${dateOf(n)} for this client: a workout of that day may still be done, a later one is ahead, not missed.`;
    const insight = ClientInsightPrompt.buildUser(ctx, { windowDays: 7 });
    const program = WorkoutProgramPrompt.buildUser(ctx, { weeks: 4, daysPerWeek: 3 });
    for (const text of [insight, program]) {
      expect(text.split('Today is ')).toHaveLength(2);
      expect(text.indexOf(line)).toBeGreaterThan(0);
      // Above the facts, not inside them.
      expect(text.indexOf(line)).toBeLessThan(text.indexOf('<client_data>'));
    }
    // The food beside `today.date` is that of the UTC day, so that date stays, and the text says so.
    expect(insight).toContain(`"date": "${now.slice(0, 10)}",\n    "calories": 0`);
    expect(insight).toContain('today.date is the UTC day of the food beside it.');
    expect(program).not.toContain('today.date');
  });

  it.each([14, 30])(
    'a look at %i days with a long plan: every day of them, then the nearest ahead',
    async (days) => {
      const { facts, readDays } = world(plan(from(-60, 60)), []);
      const { week, program } = told(await facts(days), days);
      expect(week).toEqual([...from(0, days - 1).map((n) => dateOf(-n)), ...[1, 2, 3].map(dateOf)]);
      // The draft of a program does not grow with it.
      expect(program).toHaveLength(8);
      expect(readDays.mock.calls.map(([{ take }]) => take)).toEqual([2 * days, 10]);
    },
  );

  it('a look at 30 days, trained every other day: those of 30 days, not older ones, and as many ahead as before', async () => {
    const { facts } = world(plan([...from(-60, 0, 2), ...from(1, 60)]), []);
    const behind = from(0, 14).map((n) => dateOf(-2 * n));
    expect(told(await facts(30), 30).week).toEqual([...behind, ...[1, 2, 3].map(dateOf)]);
    // Only two in the time: the days ahead fill the ten, as in the look at a week.
    const { week } = told(await world(plan([-9, -2, ...from(1, 60)]), []).facts(30), 30);
    expect(week).toEqual([-2, -9, 1, 2, 3, 4, 5, 6, 7, 8].map(dateOf));
    // None ahead: no older one stands beside the fifteen.
    const done = await world(plan(from(-60, 0, 2)), []).facts(30);
    expect(told(done, 30).week).toEqual(behind);
  });

  it('a look at 30 days with two workouts a day holds all sixty', async () => {
    const twice = from(-40, 20).flatMap((n) => [
      planned(`a${n}`, { scheduled_for: at(n) }),
      ...plan([n]),
    ]);
    const { week } = told(await world(twice, []).facts(30), 30);
    expect(week.filter((date) => date <= dateOf(0))).toEqual(
      from(0, 29).flatMap((n) => [dateOf(-n), dateOf(-n)]),
    );
  });

  it('a look at a day or at three stays the look at a week', async () => {
    const { facts } = world(plan(from(-20, 40)), []);
    const week = told(await facts()).week;
    for (const days of [1, 3]) expect(told(await facts(days), days).week).toEqual(week);
  });

  it('a workout planned for an hour stands on the day of the client it falls on', async () => {
    jest.setSystemTime(new Date('2026-12-21T04:30:00Z'));
    const hours = ['2026-12-21T03:00:00Z', '2026-12-21T05:00:00Z', '2026-12-21T04:59:00Z'];
    const days = hours.map((hour, i) => planned(`h${i}`, { scheduled_for: new Date(hour) }));
    const { recent_workout_assignments: list } = await world(days, []).facts();
    expect(list.map((a) => a.date)).toEqual(['2026-12-20', '2026-12-20', '2026-12-21']);
  });

  it('two reads of ten days at most, of this client, and no day before the last 90', async () => {
    const theirs = plan([-1, 1]).map((day) => ({ ...day, client_id: 'taylor' }));
    const { facts, readDays } = world([...theirs, ...plan([-100, -3, 3])], []);
    const { recent_workout_assignments: list } = await facts();
    expect(list.map((a) => a.date)).toEqual([-3, 3].map(dateOf));
    expect(readDays.mock.calls.map(([{ take }]) => take)).toEqual([10, 10]);
  });

  it('a day of a plan closed for want of payment is asked for in neither read', async () => {
    const closed = { ids: ['d-1', 'd1'], program_keys: [] };
    // jest.setup.ts puts its own module there: the one the service asks.
    const pieces = jest.requireMock<typeof Pieces>('../src/checkout/dunning-v2/unpaid-plan-pieces');
    const asked = jest.spyOn(pieces, 'closedPieces').mockResolvedValue(closed);
    const { facts, readDays } = world([], []);
    await facts();
    asked.mockRestore();
    const { AND } = pieces.openWorkoutsWhere(closed);
    expect(readDays.mock.calls.map(([{ where }]) => where.AND)).toEqual([AND, AND]);
  });
});

describe('ROMAN-COUNTS: how much of a planned day was done, in numbers', () => {
  it('eight exercises of three sets, six done, one of them 2 of 3: 17 of 24 sets, two skipped', async () => {
    expect(await one(SIX)).toEqual([24, 17, 2]);
    expect(await one(ALL)).toEqual([24, 24, 0]);
  });

  it('more sets than asked do not make up for an exercise left out', async () => {
    expect(await one([...ALL.slice(1, 7), did(1, 6)])).toEqual([24, 21, 1]);
  });

  it('an exercise with all its sets taken out later is a skipped one', async () => {
    expect(await one([...SIX, did(2, 0)])).toEqual([24, 17, 2]);
  });

  it('a set count the coach approved is the asked one', async () => {
    const exercises = [{ order: 3, sets_before: 3, sets_after: 2 }];
    const adjustment_proposals = [
      { status: 'approved', applied_change: { exercises }, decided_at: new Date() },
    ];
    expect(await one(SIX, { adjustment_proposals })).toEqual([23, 17, 2]);
  });

  it('an exercise with no set asked for is not skipped, as on the page of the coach', async () => {
    const exercises_json = frozen().map((row) => (row.order === 8 ? { ...row, sets: 0 } : row));
    expect(await one(SIX, { snapshot: { exercises_json } })).toEqual([21, 17, 1]);
  });

  it('sets of an exercise that was swapped in count for the one it stood in for', async () => {
    const sets = (done: number) => Array(done).fill({ status: 'completed' });
    const exercises = [
      { plan_order: 1, exerciseName: 'Squat', sets: sets(3) },
      { instead_of: 2, exerciseName: 'Leg Press', sets: sets(3) },
    ];
    const swapped = [...SIX, [null, null, 3, 'Leg Press'] satisfies Logged];
    expect(await one(swapped, { completion_payload: { exercises } })).toEqual([24, 20, 1]);
    // Corrected in Edit workout since: as on the coach's page nobody can say.
    const corrected = [...SIX, [null, null, 2, 'Leg Press'] satisfies Logged];
    expect(await one(corrected, { completion_payload: { exercises } })).toEqual(NOT_KNOWN);
    // An older app does not say what it stood in for.
    expect(await one(swapped)).toEqual(NOT_KNOWN);
  });

  it('all workouts of the day count together, each day for itself', async () => {
    const days = [planned('d'), planned('e'), planned('f', { completed_at: null })];
    const { facts } = world(days, [
      workout(...SIX),
      workout(did(2), did(8)),
      workout(did(1, 3, 'e')),
    ]);
    expect(numbersOf(await facts())).toEqual([[24, 23, 0], [24, 3, 7], NOT_KNOWN]);
  });

  it.each<[string, Row, Logged[]]>([
    ['a day that no workout names: still ahead, or finished in an older app', {}, []],
    ['a day without a frozen copy', { snapshot: null }, SIX],
    ['another version of the day', { snapshot: { exercises_json: frozen(9) } }, SIX],
    [
      "exercises of the client's own of which the save does not tell",
      {},
      [...SIX, [null, null, 3]],
    ],
  ])('%s: null, never "0 of 24"', async (_name, day, sets) => {
    expect(await one(sets, day)).toEqual(NOT_KNOWN);
  });

  it('one read for all days, of this client only, and none without a day', async () => {
    const { facts, read } = world([planned('d'), planned('e')], []);
    await facts();
    expect(read).toHaveBeenCalledTimes(1);
    const exercises = { some: { plan_assignment_id: { in: ['d', 'e'] } } };
    expect(read.mock.calls[0][0].where).toEqual({ user_id: 'jordan', exercises });
    const free = world([], []);
    await free.facts();
    expect(free.read).not.toHaveBeenCalled();
  });

  it('the other facts of the day are as they were', async () => {
    const { facts } = world([planned('d')], [workout(...SIX)]);
    const { recent_workout_assignments } = await facts();
    expect(recent_workout_assignments).toEqual([
      {
        ...{ date: '2026-12-20', completed_at: '2026-12-20T18:00:00.000Z', post_rpe: 7 },
        ...{ post_notes: null, plan_name: 'Lower A', plan_type: 'strength' },
        ...{ sets_assigned: 24, sets_done: 17, exercises_skipped: 2 },
      },
    ]);
  });

  it('both texts for the coach carry the numbers, no exercise by name, and the rule never to say why', async () => {
    const ctx = await world([planned('d')], [workout(...SIX)]).facts();
    const insight = ClientInsightPrompt.buildUser(ctx, { windowDays: 7 });
    const program = WorkoutProgramPrompt.buildUser(ctx, { weeks: 4, daysPerWeek: 3 });
    for (const text of [insight, program]) {
      expect(text).toMatch(/"sets_assigned": 24,\s+"sets_done": 17,\s+"exercises_skipped": 2/);
      for (const name of [...NAMES, 'Slow.']) expect(text).not.toContain(name);
    }
    for (const { system } of [ClientInsightPrompt, WorkoutProgramPrompt]) {
      expect(system).toMatch(/"12 of 19 sets"\), never why\./);
      // null is said of these three alone: completed_at null is a workout that was not done.
      expect(system).toMatch(/When these three are null it is not known: say nothing about them\./);
      expect(system).not.toMatch(/\. null is|\n\s+null is/);
    }
    // The summary becomes the name of each workout, and a note stands at its exercise: the client reads both.
    const forCoach =
      /only in coach_notes, never in summary, a day's name or\s+the notes of an exercise: the client reads those/;
    expect(WorkoutProgramPrompt.system).toMatch(forCoach);
    expect(ClientInsightPrompt.system).not.toContain('coach_notes');
  });
});
