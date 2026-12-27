import { CoachService } from '../src/coach/coach.service';
import { stub } from './utils/trial-fakes';

// COACH-SEES-NOTE-BE: at the end of a planned workout the client says how hard it was and writes a
// note for the coach. GET /coach/clients/:id/summary carries both on that workout
// (recent_workouts[].post_rpe, .post_notes), found by the id of the planned day on its sets.
// Made-up people: coaches Sam (sam) and Alex (alex), Kim on Sam's team, clients Jordan and Riley (Sam's)
// and Taylor (Alex's).

type Row = Record<string, unknown>;
type Args = { where?: Row; select?: Row; include?: Row; orderBy?: Row; take?: number };
type Workout = { id: string; post_rpe: unknown; post_notes: unknown };
type Summary = {
  error?: string;
  recent_workouts: Workout[];
  recent_assignments: Array<{ id: string }>;
};

/** The few Prisma conditions these reads use: AND, equality and `in`. */
const holds = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (key === 'AND') return stub<Row[]>(want).every((part) => holds(row, part));
    const one = stub<{ in?: unknown[] } | null>(want);
    return Array.isArray(one?.in) ? one.in.includes(row[key]) : row[key] === want;
  });

const table = (rows: Row[]) => {
  const read = async ({ where, select, orderBy, take }: Args) => {
    const [[by, way]] = Object.entries(orderBy ?? { id: 'asc' });
    const up = (a: Row, b: Row) => (String(a[by]) < String(b[by]) ? -1 : 1);
    const hits = rows
      .filter((row) => holds(row, where))
      .sort((a, b) => (way === 'desc' ? up(b, a) : up(a, b)))
      .slice(0, take);
    const only = ([key]: [string, unknown]) => !select || key in select;
    return hits.map((row) => Object.fromEntries(Object.entries(row).filter(only)));
  };
  return {
    findMany: jest.fn(read),
    findFirst: jest.fn(async (args: Args) => (await read(args))[0] ?? null),
  };
};

const iso = (day: number) => new Date(Date.UTC(2027, 0, day, 12)).toISOString();
/** A day on a client's plan; without words it is not finished. */
const planned = (id: string, day: number, said: Row = {}, client_id = 'jordan') => ({
  id,
  client_id,
  scheduled_for: iso(day),
  post_rpe: null,
  post_notes: null,
  ...said,
});
/** A logged workout; `days` holds the planned day of each of its sets, null for a set of the client's own. */
const logged = (id: string, day: number, days: Array<string | null>, user_id = 'jordan') => ({
  id,
  user_id,
  workout_name: 'Lower A',
  created_at: iso(day),
  exercises: days.map((plan_assignment_id, i) => ({ id: `${id}-${i}`, plan_assignment_id })),
  comments: [],
});

const PRIVATE = 'Slept two hours, said to Alex only';

function world(days: Row[], workouts: Row[], opts: { shares?: boolean; kims?: string[] } = {}) {
  const person = (id: string, coach_id: string) => ({ id, coach_id, name: id, profile: null });
  const prisma = {
    user: table([person('jordan', 'sam'), person('riley', 'sam'), person('taylor', 'alex')]),
    loggedFoodEntry: table([]),
    weightLog: table([]),
    coachAlert: table([]),
    workoutSession: table(workouts),
    clientWorkoutAssignment: table(days),
    exerciseSet: table([]),
  };
  const audit = { write: jest.fn(async () => undefined) };
  const consent = { coachCanAccess: jest.fn(async () => opts.shares ?? true) };
  const scope = {
    isSubCoach: async (id: string) => id === 'kim',
    getAuthorizedClientIds: async () => opts.kims ?? [],
  };
  const service = new CoachService(stub(prisma), stub(audit), stub(consent), stub(scope));
  const summary = async (who = 'sam', client = 'jordan', role = 'coach') =>
    stub<Summary>(await service.getClientSummary(who, client, undefined, role));
  /** What the reader finds on each workout: [id, rating, note]. */
  const said = async (...who: string[]) =>
    (await summary(...who)).recent_workouts.map((w) => [w.id, w.post_rpe, w.post_notes]);
  /** The reads of the planned days by id; the 20 latest days are the other read of that table. */
  const byId = () =>
    prisma.clientWorkoutAssignment.findMany.mock.calls
      .map(([args]) => args)
      .filter((args) => 'id' in (args.where ?? {}));
  return { prisma, audit, summary, said, byId };
}

const FINISHED = [
  planned('day-1', 1, { post_rpe: 6, post_notes: 'Moved well.' }),
  planned('day-3', 3, { post_rpe: 9, post_notes: 'Left knee felt tight on the last set.' }),
  planned('day-5', 5, { post_rpe: 7, post_notes: 'Short on time.\nSkipped the walk.' }),
];
const TRAINED = [
  logged('w-1', 1, ['day-1', 'day-1']),
  logged('w-3', 3, ['day-3']),
  logged('w-5', 5, ['day-5', null, 'day-5']),
];
const SAID = [
  ['w-5', 7, 'Short on time.\nSkipped the walk.'],
  ['w-3', 9, 'Left knee felt tight on the last set.'],
  ['w-1', 6, 'Moved well.'],
];

describe('COACH-SEES-NOTE: the rating and the note reach the coach with the workout', () => {
  it('also when the coach has planned twenty days ahead', async () => {
    const ahead = Array.from({ length: 20 }, (_, i) => planned(`next-${i}`, 10 + i));
    const { said, summary, byId } = world([...FINISHED, ...ahead], TRAINED);
    expect(await said()).toEqual(SAID);
    // One read more for all of them, of this client's days alone and of nothing but the two values
    // and what SKIPPED-SEEN-BE tells the undone sets from (skipped-seen.spec.ts).
    expect(byId()).toEqual([
      {
        where: { id: { in: ['day-5', 'day-3', 'day-1'] }, client_id: 'jordan' },
        select: {
          ...{ id: true, post_rpe: true, post_notes: true, completion_payload: true },
          snapshot: { select: { exercises_json: true } },
          adjustment_proposals: {
            where: { status: { in: ['approved', 'edited'] } },
            select: { applied_change: true, decided_at: true },
            orderBy: { decided_at: 'asc' },
          },
        },
      },
    ]);
    // The 20 latest days stay as they are: older apps read them.
    const latest = (await summary()).recent_assignments.map((day) => day.id);
    expect(latest).toEqual(ahead.map((day) => day.id).reverse());
  });

  it('each workout keeps every field it had', async () => {
    const { summary } = world(FINISHED, TRAINED);
    const words = { post_rpe: 9, post_notes: 'Left knee felt tight on the last set.' };
    expect((await summary()).recent_workouts[1]).toEqual({
      ...{ ...TRAINED[1], ...words, not_done: null },
    });
  });

  it.each<[string, Row[], Row[], unknown, unknown]>([
    [
      'a rating without a note',
      [planned('d', 1, { post_rpe: 8 })],
      [logged('w', 1, ['d'])],
      8,
      null,
    ],
    [
      'a note without a rating',
      [planned('d', 1, { post_notes: 'Ok' })],
      [logged('w', 1, ['d'])],
      null,
      'Ok',
    ],
    [
      'a note as it was typed',
      [planned('d', 1, { post_notes: ' Ok\n' })],
      [logged('w', 1, ['d'])],
      null,
      ' Ok\n',
    ],
    [
      'a note of spaces only',
      [planned('d', 1, { post_rpe: 8, post_notes: ' \n ' })],
      [logged('w', 1, ['d'])],
      8,
      null,
    ],
    [
      'a planned day that is not finished yet',
      [planned('d', 1)],
      [logged('w', 1, ['d'])],
      null,
      null,
    ],
    ['a planned day that is gone', [], [logged('w', 1, ['d'])], null, null],
    ['sets of two planned days', FINISHED, [logged('w', 1, ['day-1', 'day-3'])], null, null],
  ])('%s', async (_name, days, workouts, rating, note) => {
    expect(await world(days, workouts).said()).toEqual([['w', rating, note]]);
  });

  it("another client's day on a set gives nothing, and those words are nowhere in the answer", async () => {
    const theirs = planned('day-t', 2, { post_rpe: 10, post_notes: PRIVATE }, 'taylor');
    const { said, summary } = world([...FINISHED, theirs], [logged('w', 2, ['day-t'])]);
    expect(await said()).toEqual([['w', null, null]]);
    expect(JSON.stringify(await summary())).not.toContain(PRIVATE);
  });

  it.each<[string, Row[]]>([
    ['a workout of their own', [logged('w', 1, [null, null])]],
    ['a workout without a set', [logged('w', 1, [])]],
  ])('%s has neither, and nothing more is read', async (_name, workouts) => {
    const { said, byId } = world(FINISHED, workouts);
    expect(await said()).toEqual([['w', null, null]]);
    expect(byId()).toEqual([]);
  });

  it('a client who does not share Workouts: an empty list, and no planned day is read', async () => {
    const { summary, prisma } = world(FINISHED, TRAINED, { shares: false });
    expect(await summary()).toMatchObject({ recent_workouts: [], recent_assignments: [] });
    expect(prisma.clientWorkoutAssignment.findMany).not.toHaveBeenCalled();
  });

  it('is read by the coach of today, an assistant with that client, and the owner; by nobody else', async () => {
    const { said, summary, prisma } = world(FINISHED, TRAINED, { kims: ['jordan'] });
    for (const who of [['sam'], ['kim'], ['admin', 'jordan', 'owner']]) {
      expect(await said(...who)).toEqual(SAID);
    }
    prisma.clientWorkoutAssignment.findMany.mockClear();
    const alone = world(FINISHED, TRAINED, { kims: ['riley'] });
    const refused = { error: 'Client not found' };
    expect(await summary('alex')).toEqual(refused);
    expect(await alone.summary('kim')).toEqual(refused);
    expect(await world(FINISHED, TRAINED).summary('kim')).toEqual(refused);
    expect(prisma.clientWorkoutAssignment.findMany).not.toHaveBeenCalled();
    expect(alone.prisma.clientWorkoutAssignment.findMany).not.toHaveBeenCalled();
  });

  it('the audit row holds neither', async () => {
    const { summary, audit } = world(FINISHED, TRAINED);
    await summary();
    expect(audit.write).toHaveBeenCalledTimes(1);
    const row = JSON.stringify(audit.write.mock.calls);
    for (const word of ['knee', 'post_', 'rpe']) expect(row).not.toContain(word);
  });
});
