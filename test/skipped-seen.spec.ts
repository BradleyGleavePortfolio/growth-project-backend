import { CoachService } from '../src/coach/coach.service';
import { stub } from './utils/trial-fakes';

// SKIPPED-SEEN-BE: a coach plans eight exercises, the client does six of them. GET /coach/clients/:id/summary
// (recent_workouts[]) and GET /coach/clients/:id/timeline (workouts[], and the same row under events[].ref) say
// under `not_done` what was asked for and not done, and under `swapped` what the client did in place of one of the
// coach's exercises (#ALM-E218): [] when there is nothing to tell, both null when it can not be known.
// Made-up people: coaches Sam (sam) and Alex (alex), clients Jordan (Sam's) and Taylor (Alex's).

type Row = Record<string, unknown>;
type Args = { where?: Row; select?: Row; orderBy?: Row | Row[]; take?: number };
type NotDone = {
  plan_order: number;
  exercise_external_id: string;
  asked_sets: number;
  done_sets: number;
};
type Swap = {
  plan_order: number;
  exercise_external_id: string;
  done_exercise_external_id: string | null;
};
type Workout = Row & { id: string; not_done: NotDone[] | null; swapped: Swap[] | null };
type Answer = {
  error?: string;
  recent_workouts: Workout[];
  workouts: Workout[];
  events: Array<{ type: string; ref: Workout }>;
};

/** The few Prisma conditions these reads use, also on a relation. */
const holds = (row: Row, where: Row = {}): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (key === 'AND') return stub<Row[]>(want).every((part) => holds(row, part));
    if (want === null || typeof want !== 'object') return row[key] === want;
    const {
      in: list,
      notIn,
      some,
      gte,
    } = stub<Record<'in' | 'notIn', unknown[] | undefined> & { some?: Row; gte?: Date }>(want);
    if (list) return list.includes(row[key]);
    if (notIn) return !notIn.includes(row[key]);
    if (some) return stub<Row[]>(row[key]).some((one) => holds(one, some));
    if (gte) return stub<Date>(row[key]) >= gte;
    return holds(stub<Row>(row[key]), stub<Row>(want));
  });

/** A row with the fields a read names and no other, so a field the read forgets is missing here too. */
const pick = (row: Row, select?: Row): Row => {
  if (!select) return row;
  const field = ([key, want]: [string, unknown]) => {
    const value = row[key];
    if (want === true || value === null || value === undefined) return [key, value];
    const { where, select: inner } = stub<Args>(want);
    if (!Array.isArray(value)) return [key, pick(stub<Row>(value), inner)];
    return [key, stub<Row[]>(value).flatMap((r) => (holds(r, where) ? [pick(r, inner)] : []))];
  };
  return Object.fromEntries(Object.entries(select).map(field));
};

const table = (rows: Row[]) => {
  const read = async ({ where, select, orderBy = { id: 'asc' }, take }: Args) => {
    const [[by, way]] = Object.entries([orderBy].flat()[0]);
    const up = (a: Row, b: Row) => (stub<string>(a[by]) < stub<string>(b[by]) ? -1 : 1);
    const hits = rows.filter((row) => holds(row, where));
    hits.sort((a, b) => (way === 'desc' ? up(b, a) : up(a, b)));
    return hits.slice(0, take).map((row) => pick(row, select));
  };
  return {
    findMany: jest.fn(read),
    findFirst: jest.fn(async (args: Args) => (await read(args))[0] ?? null),
  };
};

const NAMES = ['squat', 'row', 'press', 'curl', 'dip', 'lunge', 'raise', 'plank'];
/** The day as it was frozen when the coach gave it: eight exercises, three sets each. */
const frozen = (names = NAMES, first = 1) =>
  names.map((exercise_external_id, i) => ({
    ...{ exercise_external_id, order: first + i, sets: 3, reps_or_duration_seconds: 8 },
    ...{ weight_lbs: 35, rest_seconds: 60, superset_group_id: null, notes: null, unit: 'reps' },
  }));
const DAY = 86_400_000;
/** A planned day; `ago` counts back from today, so it is negative for a day ahead. */
const planned = (id: string, ago: number, more: Row = {}): Row => ({
  ...{ id, client_id: 'jordan', scheduled_for: new Date(Date.now() - ago * DAY) },
  ...{ post_rpe: 7, post_notes: 'Short on time.', completion_payload: null },
  ...{ snapshot: { exercises_json: frozen() }, adjustment_proposals: [], ...more },
});
/** A logged exercise: the planned day and the number there (null for one of the client's own), sets done, its name. */
type Logged = [day: string | null, order: number | null, sets: number, name?: string];
/** What an exercise is called in a workout and in the save; one on no plan is "Sled" where the case names none. */
const called = (order?: number | null) => (order ? `n${order}` : 'Sled');
const workout = (id: string, ago: number, exercises: Logged[], user_id = 'jordan'): Row => ({
  ...{ id, user_id, workout_name: 'Lower A', duration_minutes: 43, comments: [] },
  ...{ date: new Date(Date.now() - ago * DAY), created_at: new Date(Date.now() - ago * DAY) },
  exercises: exercises.map(([plan_assignment_id, plan_order, sets_completed, name], i) => ({
    ...{ id: `${id}-${i}`, workout_id: id, exercise_external_id: null },
    exercise_name: name ?? called(plan_order),
    ...{ plan_assignment_id, plan_order, sets_completed, asked_sets: plan_order && 3 },
  })),
});

/** An entry of the phone's save at Finish: `done` sets completed, `open` ones left. */
const entry = (done: number, open: number, keys: Row = {}): Row => ({
  ...{ exerciseName: called(), workoutPlanExerciseId: null },
  sets: [...Array<string>(done).fill('completed'), ...Array<string>(open).fill('skipped')].map(
    (status, i) => ({ set_index: i + 1, status, actual_reps: 8, actual_weight_lbs: 35 }),
  ),
  ...keys,
});
const coachs = (plan_order: number, done: number, open = 3 - done) =>
  entry(done, open, { exerciseName: called(plan_order), plan_order, asked_sets: 3 });

function world(days: Row[], workouts: Row[], shares = true) {
  const person = (id: string, coach_id: string) => ({ id, coach_id, name: id, profile: null });
  const prisma = {
    user: table([person('jordan', 'sam'), person('taylor', 'alex')]),
    ...{
      loggedFoodEntry: table([]),
      weightLog: table([]),
      checkIn: table([]),
      fastingWindow: table([]),
    },
    ...{ workoutSession: table(workouts), clientWorkoutAssignment: table(days) },
  };
  const audit = { write: jest.fn(async () => undefined) };
  const consent = { coachCanAccess: jest.fn(async () => shares) };
  const scope = { isSubCoach: async () => false, getAuthorizedClientIds: async () => [] };
  const service = new CoachService(stub(prisma), stub(audit), stub(consent), stub(scope));
  const summary = async (who = 'sam') =>
    stub<Answer>(await service.getClientSummary(who, 'jordan', undefined, 'coach'));
  const timeline = async (who = 'sam') =>
    stub<Answer>(await service.getClientTimeline(who, 'jordan', 90, 'coach'));
  /** `not_done` of every workout, the newest first; both routes say the same, and the event as the row. */
  const seen = async () => {
    const of = (list: Workout[]) => list.map((w) => [w.id, w.not_done, w.swapped]);
    const { recent_workouts: told } = await summary();
    const { workouts: rows, events } = await timeline();
    expect(of(rows).slice(0, 10)).toEqual(of(told));
    expect(events.map((e) => e.ref)).toEqual(rows);
    for (const w of rows) expect([w.id, w.swapped === null]).toEqual([w.id, w.not_done === null]);
    return Object.fromEntries(told.map((w) => [w.id, w.not_done]));
  };
  const swapped = async () => (await seen(), (await summary()).recent_workouts[0].swapped);
  /** How many reads one answer took, of all tables. */
  const reads = async (ask: () => Promise<unknown>) => {
    const all = Object.values(prisma).flatMap((t) => [t.findMany, t.findFirst]);
    all.forEach((read) => read.mockClear());
    await ask();
    return all.reduce((sum, read) => sum + read.mock.calls.length, 0);
  };
  return { prisma, audit, summary, timeline, seen, swapped, reads };
}
/** `not_done` of one workout `w` on one day `d`. */
const one = async (exercises: Logged[], day: Row = {}) =>
  (await world([planned('d', 1, day)], [workout('w', 1, exercises)]).seen()).w;
/** `swapped` of the same. */
const swaps = (exercises: Logged[], day: Row = {}) =>
  world([planned('d', 1, day)], [workout('w', 1, exercises)]).swapped();

const left = (plan_order: number, done_sets: number, asked_sets = 3): NotDone => ({
  ...{ plan_order, exercise_external_id: NAMES[plan_order - 1], asked_sets, done_sets },
});
const did = (order: number, sets = 3): Logged => ['d', order, sets];
/** An exercise that is not on the plan: added, or swapped in. */
const own = (sets: number, name?: string): Logged => [null, null, sets, name];
const ALL = NAMES.map((_, i) => did(i + 1));
/** Six of eight, one of them 2 of 3; the client did them in another order than the plan's. */
const SIX = [did(7), did(1), did(3, 2), did(4), did(5), did(6)];
const LEFT = [left(2, 0), left(3, 2), left(8, 0)];
const NEW = [1, 2, 3, 4, 5, 6, 7, 8].map((n) => coachs(n, [0, 3, 0, 2, 3, 3, 3, 3, 0][n]));
const OLD = [entry(3, 0), entry(0, 3), entry(2, 1), entry(3, 0), entry(3, 0), entry(3, 0)];

describe('SKIPPED-SEEN: the coach reads what was asked for and not done', () => {
  it('eight exercises, six done, one of them 2 of 3 sets: three entries in the order of the plan', async () => {
    expect(await one(SIX, { completion_payload: { exercises: NEW } })).toEqual(LEFT);
  });

  it('all done, or more than asked: an empty list', async () => {
    expect(await one(ALL)).toEqual([]);
    expect(await one([...ALL.slice(1), did(1, 5)])).toEqual([]);
  });

  it.each<[string, unknown]>([
    ['of the new app', { exercises: NEW }],
    ['of an older app', { exercises: OLD }],
    ['of an older app, all taken out', { exercises: [] }],
    ['without a list', {}],
    ['that is not there', null],
  ])('the same day answers alike with a save %s', async (_name, completion_payload) => {
    expect(await one(SIX, { completion_payload })).toEqual(LEFT);
    expect(await one(ALL, { completion_payload })).toEqual([]);
  });

  describe('an exercise swapped in for the second one', () => {
    const others = ALL.filter(([, order]) => order !== 2);
    const rest = [1, 3, 4, 5, 6, 7, 8].map((n) => coachs(n, 3));
    const saved = (...entries: Row[]) => ({
      completion_payload: { exercises: [...rest, ...entries] },
    });
    const instead = (exerciseName: unknown, done: number, open = 0) =>
      entry(done, open, { instead_of: 2, exerciseName });
    const [PRESS, GOBLET] = ['seed:legs-004', 'seed:legs-027'];
    const swap = (done_exercise_external_id: string | null) => ({
      ...{ plan_order: 2, exercise_external_id: 'row', done_exercise_external_id },
    });

    it('before a set: its sets count for the row it stands for', async () => {
      const all = saved(instead('Leg Press', 3));
      expect(await one([...others, own(3, 'Leg Press')], all)).toEqual([]);
      expect(await swaps([...others, own(3, 'Leg Press')], all)).toEqual([swap(PRESS)]);
      const some = saved(instead('Leg Press', 1, 2));
      expect(await one([...others, own(1, 'Leg Press')], some)).toEqual([left(2, 1)]);
      expect(await swaps([...others, own(1, 'Leg Press')], some)).toEqual([swap(PRESS)]);
    });

    it('after one set: both count together, "1 of 3" when the new one was left too', async () => {
      const after = (done: number) => saved(coachs(2, 1, 0), instead('Leg Press', done, 2 - done));
      expect(await one([...others, did(2, 1), own(2, 'Leg Press')], after(2))).toEqual([]);
      expect(await swaps([...others, did(2, 1), own(2, 'Leg Press')], after(2))).toEqual([
        swap(PRESS),
      ]);
      expect(await one([...others, did(2, 1)], after(0))).toEqual([left(2, 1)]);
      // Nothing was done in its place.
      expect(await swaps([...others, did(2, 1)], after(0))).toEqual([]);
    });

    it('swapped twice: every one that stood in counts, and each is named', async () => {
      const twice = saved(instead('leg press', 1), instead('Kettlebell squat', 2));
      expect(
        await one([...others, own(1, 'Leg Press'), own(2, 'Kettlebell Squat')], twice),
      ).toEqual([]);
      expect(
        await swaps([...others, own(1, 'Leg Press'), own(2, 'Kettlebell Squat')], twice),
      ).toEqual([swap(PRESS), swap(GOBLET)]);
    });

    it.each<[string, unknown]>([
      ['is no text', { name: 'Leg Press' }],
      ['is not there', undefined],
      ['is too long', 'Leg Press'.repeat(500)],
    ])('a name that %s can not be found in the workout: nobody can say', async (_what, name) => {
      expect(await one([...others, own(3, 'Leg Press')], saved(instead(name, 3)))).toBeNull();
    });

    it('a name our list does not hold is never handed on; its sets count all the same', async () => {
      const name = 'My own <b>thing</b>';
      const save = saved(instead(name, 3));
      expect(await one([...others, own(3, name)], save)).toEqual([]);
      expect(await swaps([...others, own(3, name)], save)).toEqual([swap(null)]);
    });

    it('taken out of the workout later: the save and the workout differ, so nobody can say', async () => {
      expect(await one(others, saved(instead('Leg Press', 3)))).toBeNull();
      // Or all its sets were: it stands there with 0.
      expect(await one([...others, own(0)], saved(instead('Leg Press', 3)))).toBeNull();
    });

    it.each<[string, saved: [done: number, open: number], now: number]>([
      ['a set that was not ticked is added in Edit workout', [2, 1], 3],
      ['a set is taken out in Edit workout', [3, 0], 2],
    ])('%s: the save tells of other sets, so nobody can say', async (_what, was, now) => {
      const save = saved(instead('Leg Press', ...was));
      const before = left(2, was[0]);
      expect(await one([...others, own(was[0], 'Leg Press')], save)).toEqual(
        was[1] ? [before] : [],
      );
      expect(await one([...others, own(now, 'Leg Press')], save)).toBeNull();
      expect(await swaps([...others, own(now, 'Leg Press')], save)).toBeNull();
    });

    it('two that stood in, or one and an added one of its name: each with its own sets', async () => {
      const two = saved(instead('Leg Press', 1), entry(3, 0, { exerciseName: 'Leg Press' }));
      const both = (...sets: number[]) => sets.map((n) => own(n, 'Leg Press'));
      expect(await one([...others, ...both(3, 1)], two)).toEqual([left(2, 1)]);
      expect(await one([...others, ...both(2, 2)], two)).toBeNull();
      // Another one now stands where the swapped-in one was.
      expect(await one([...others, own(1), own(3, 'Leg Press')], two)).toBeNull();
    });

    it.each(['seed:legs-027', 'goblet-squat'])(
      "swapped away and back to the coach's own exercise (%s): neither swapped nor left out",
      async (id) => {
        const exercises_json = frozen(NAMES.map((name, i) => (i === 1 ? id : name)));
        const back = (...entries: Row[]) => ({
          ...saved(...entries),
          snapshot: { exercises_json },
        });
        const all = back(instead('Goblet Squat', 3));
        expect(await one([...others, own(3, 'Goblet Squat')], all)).toEqual([]);
        expect(await swaps([...others, own(3, 'Goblet Squat')], all)).toEqual([]);
        const some = back(instead('Goblet Squat', 2, 1));
        expect(await one([...others, own(2, 'Goblet Squat')], some)).toEqual([
          { ...left(2, 2), exercise_external_id: id },
        ]);
        expect(await swaps([...others, own(2, 'Goblet Squat')], some)).toEqual([]);
        // One set of another in between: that one is named, the coach's own is not.
        const between = back(instead('Leg Press', 1), instead('Goblet Squat', 2));
        expect(
          await one([...others, own(1, 'Leg Press'), own(2, 'Goblet Squat')], between),
        ).toEqual([]);
        expect(
          await swaps([...others, own(1, 'Leg Press'), own(2, 'Goblet Squat')], between),
        ).toEqual([{ ...swap(PRESS), exercise_external_id: id }]);
      },
    );
  });

  describe('an exercise of the coach done under its own name, but not as its own', () => {
    // As the app shows the coach's first, third and eighth exercise; our list does not hold the eighth.
    const [SQUAT, PRESS, OWN] = ['Back Squat', 'Leg Press', "Sam's carry"];
    const exercises_json = frozen(
      NAMES.map((name, i) => ({ 0: 'seed:legs-001', 2: 'seed:legs-004', 7: 'x-1' })[i] ?? name),
    );
    const row = (n: number, exerciseName: string, done: number): Row => ({
      ...coachs(n, done),
      exerciseName,
    });
    const rest = [2, 4, 5, 6, 7].map((n) => coachs(n, 3));
    const fives = [2, 4, 5, 6, 7].map((n) => did(n));
    const day = (...entries: Row[]) => ({
      ...{ snapshot: { exercises_json }, completion_payload: { exercises: [...rest, ...entries] } },
    });

    it('two swapped for each other: nobody can say, and never "skipped"', async () => {
      const save = day(
        entry(3, 0, { exerciseName: PRESS, instead_of: 1 }),
        ...[row(1, SQUAT, 3), row(3, PRESS, 0), row(8, OWN, 3)],
      );
      const workout = [...fives, did(1), did(8), own(3, PRESS)];
      expect(await one(workout, save)).toBeNull();
      expect(await swaps(workout, save)).toBeNull();
    });

    it("swapped away, left there, and the coach's own one added again: the save has no row of its own for it", async () => {
      const save = day(
        entry(1, 2, { exerciseName: PRESS, instead_of: 1 }),
        ...[row(3, PRESS, 3), row(8, OWN, 3), entry(3, 0, { exerciseName: SQUAT })],
      );
      const workout = [...fives, did(3), did(8), own(1, PRESS), own(3, SQUAT)];
      expect(await one(workout, save)).toBeNull();
    });

    it.each([
      ['of our list', 3, PRESS, 'leg press'],
      ['our list does not hold', 8, OWN, "SAM'S carry "],
    ])('one %s left open, added again and done there', async (_what, n, name, typed) => {
      const others = [row(1, SQUAT, 3), row(3, PRESS, 3), row(8, OWN, 3)];
      const open = others.map((e) => (e.plan_order === n ? row(n, name, 0) : e));
      const workout = [...fives, ...[1, 3, 8].filter((order) => order !== n).map((o) => did(o))];
      const again = entry(2, 1, { exerciseName: typed });
      expect(await one([...workout, own(2, typed)], day(...open, again))).toBeNull();
      // Another one added: the open one was left out.
      const other = entry(2, 1, { exerciseName: SQUAT });
      expect(await one([...workout, own(2, SQUAT)], day(...open, other))).toMatchObject([
        { plan_order: n, done_sets: 0 },
      ]);
      // Added again after all its sets were done: nothing is short, and it is no entry.
      expect(await one([...workout, did(n), own(2, typed)], day(...others, again))).toEqual([]);
    });
  });

  it("an exercise the client added is told of by its name; its sets are the client's own", async () => {
    const save = { completion_payload: { exercises: [...NEW, entry(2, 1)] } };
    expect(await one([...SIX, own(3)], save)).toEqual(LEFT);
    expect(await one([...SIX, own(2, 'Plank')], save)).toBeNull();
  });

  it('an exercise the client added is never an entry; with the save of an older app nobody can say', async () => {
    const added: Logged[] = [...SIX, own(3)];
    const save = (...exercises: Row[]) => ({ completion_payload: { exercises } });
    expect(await one(added, save(...NEW, entry(3, 0)))).toEqual(LEFT);
    expect(await swaps(added, save(...NEW, entry(3, 0)))).toEqual([]);
    expect(await one(SIX, save(...NEW, entry(0, 3)))).toEqual(LEFT);
    expect(await one(added, save(...OLD, entry(3, 0)))).toBeNull();
    // The workout arrived, the finish did not yet.
    expect(await one(added)).toBeNull();
  });

  it('all sets taken out in Edit workout: it stands there with 0 sets and is named once, as skipped', async () => {
    expect(await one([...SIX, did(2, 0)])).toEqual(LEFT);
    expect(await one([...SIX, did(2, 0), did(2, 0), did(8, 0)])).toEqual(LEFT);
    // One of the client's own with no set left can not have stood in for anything.
    expect(await one([...SIX, own(0)])).toEqual(LEFT);
  });

  it("a set count changed by the coach's approved proposal is the asked number", async () => {
    const change = (order: number, sets_after: number) => ({
      applied_change: { exercises: [{ order, sets_before: 3, sets_after }] },
      decided_at: new Date(),
    });
    const adjustment_proposals = [
      { status: 'approved', ...change(3, 2) },
      { status: 'edited', ...change(8, 1) },
      { status: 'dismissed', ...change(2, 1) },
    ];
    expect(await one(SIX, { adjustment_proposals })).toEqual([left(2, 0), left(8, 0, 1)]);
  });

  it('two workouts of one day are counted together: neither says skipped for what the other holds', async () => {
    const days = [planned('d', 1)];
    const both = [workout('early', 2, SIX), workout('late', 1, [did(2), did(3, 1)])];
    expect(await world(days, both).seen()).toEqual({ early: [left(8, 0)], late: [left(8, 0)] });
    // An exercise of the client's own in the other one, of which the save says nothing.
    const again = [workout('early', 2, SIX), workout('late', 1, [did(2), own(3)])];
    const told = [planned('d', 1, { completion_payload: { exercises: NEW } })];
    expect(await world(told, again).seen()).toEqual({ early: null, late: null });
  });

  it('a workout too old for the answer counts as well', async () => {
    const early = workout('early', 40, [did(2), did(3, 1), did(8)]);
    const between = Array.from({ length: 10 }, (_, i) => workout(`w${i}`, i + 2, [own(3)]));
    const { seen } = world([planned('d', 1)], [early, ...between, workout('late', 1, SIX)]);
    const told = await seen();
    expect(told).toMatchObject({ late: [], w0: null });
    expect(told).not.toHaveProperty('early');
  });

  it.each<[string, Row, Logged[]]>([
    ['a day without a frozen copy', { snapshot: null }, SIX],
    ['a day without exercises', { snapshot: { exercises_json: [] } }, SIX],
    ['a copy that is no list', { snapshot: { exercises_json: 'squat' } }, SIX],
    [
      'a row that can not be read',
      { snapshot: { exercises_json: [...frozen(), { order: 9 }] } },
      SIX,
    ],
    ['two rows with one number', { snapshot: { exercises_json: [...frozen(), ...frozen()] } }, SIX],
    ['a set of another version of the day', {}, [...SIX, did(9)]],
    ['every set of another version', { snapshot: { exercises_json: frozen(NAMES, 9) } }, SIX],
    ['a set of the day without a number', {}, [...SIX, ['d', null, 3]]],
    [
      'a save of another version',
      { completion_payload: { exercises: [...NEW, coachs(9, 0)] } },
      SIX,
    ],
    [
      'a save that swapped for another version',
      { completion_payload: { exercises: [...NEW, entry(0, 3, { instead_of: 9 })] } },
      SIX,
    ],
    ["another client's day", { client_id: 'taylor' }, SIX],
    ['sets of two planned days', {}, [...SIX, ['other', 1, 3]]],
    ['only exercises of the client', {}, [own(3)]],
    ['a workout without a set', {}, []],
  ])('%s: null, never "skipped"', async (_name, day, exercises) => {
    expect(await one(exercises, day)).toBeNull();
  });

  it('a day that is gone from the plan: null', async () => {
    expect(await world([], [workout('w', 1, SIX)]).seen()).toEqual({ w: null });
  });

  it.each<[string, unknown]>([
    ['text', 'all done'],
    ['a list', [1, 'two', null]],
    ['a list of nothing', { exercises: [null, 3, 'x', []] }],
    ['text for a number', { exercises: [{ ...coachs(2, 3), plan_order: '2' }] }],
    ['negative numbers', { exercises: [entry(3, 0, { instead_of: -2 }), coachs(-1, 3)] }],
    ['half a number', { exercises: [coachs(2.5, 3)] }],
    [
      'sets of the wrong shape',
      { exercises: [{ ...coachs(2, 0), sets: { status: 'completed' } }] },
    ],
    [
      'a word nobody knows',
      { exercises: [...NEW, entry(3, 0), { ...entry(0, 0), sets: [{ status: 'half' }] }] },
    ],
  ])('a broken save (%s) is as none: the page answers', async (_name, completion_payload) => {
    expect(await one(SIX, { completion_payload })).toEqual(LEFT);
    expect(await one([...SIX, own(3)], { completion_payload })).toBeNull();
  });

  it('a save of 5,000 entries: the page answers, and nothing of the save is in the new fields', async () => {
    const many = Array.from({ length: 5000 }, () => entry(0, 3, { exerciseName: 'x'.repeat(50) }));
    const { seen } = world(
      [planned('d', 1, { completion_payload: { exercises: [...NEW, ...many], more: 'yes' } })],
      [workout('w', 1, SIX)],
    );
    expect(await seen()).toEqual({ w: LEFT });
  });

  it('a save, and the sets of one exercise in it, are read up to 200; a longer one is as none', async () => {
    const save = (count: number, sets = 3) => ({
      completion_payload: {
        exercises: [...NEW, entry(sets, 0), ...Array(count - 9).fill(entry(0, 1))],
      },
    });
    const added: Logged[] = [...SIX, own(3)];
    expect(await one(added, save(200, 200))).toEqual(LEFT);
    expect(await one(added, save(201))).toBeNull();
    expect(await one(added, save(10, 201))).toBeNull();
    expect(await one(SIX, save(201))).toEqual(LEFT);
  });

  it('with 25 days planned ahead the finished one still has it', async () => {
    const ahead = Array.from({ length: 25 }, (_, i) => planned(`next-${i}`, -1 - i));
    const { seen, summary } = world([planned('d', 1), ...ahead], [workout('w', 1, SIX)]);
    expect(await seen()).toEqual({ w: LEFT });
    const { recent_assignments } = stub<{ recent_assignments: Row[] }>(await summary());
    expect(recent_assignments.map((day) => day.id)).not.toContain('d');
  });

  it('ten workouts take as many reads as one, a hundred on the Timeline too', async () => {
    const many = (count: number) => {
      const ids = Array.from({ length: count }, (_, i) => i);
      const sets = (i: number): Logged[] => [[`d${i}`, 1, 3]];
      return world(
        ids.map((i) => planned(`d${i}`, i % 80)),
        ids.map((i) => workout(`w${i}`, i % 80, sets(i))),
      );
    };
    const [single, ten, hundred] = [many(1), many(10), many(100)];
    expect(await ten.reads(ten.summary)).toBe(await single.reads(single.summary));
    expect(await hundred.reads(hundred.timeline)).toBe(await single.reads(single.timeline));
    const { workouts } = await hundred.timeline();
    expect(workouts).toHaveLength(100);
    expect(workouts.every((w) => w.not_done?.length === 7)).toBe(true);
  });

  it('a workout that names no day: no read more than today', async () => {
    const free = world([planned('d', 1)], [workout('w', 1, [own(3)])]);
    expect(await free.reads(free.summary)).toBe(5);
    // FAST-FOOD-BE: and the client's fasts.
    expect(await free.reads(free.timeline)).toBe(6);
    expect(free.prisma.workoutSession.findMany).toHaveBeenCalledTimes(1);
  });

  it('another coach is refused, a client who does not share Workouts has no workout: nothing more is read', async () => {
    const theirs = world([planned('d', 1)], [workout('w', 1, SIX)]);
    const refused = { error: 'Client not found' };
    expect(await theirs.summary('alex')).toEqual(refused);
    expect(await theirs.timeline('alex')).toEqual(refused);
    const closed = world([planned('d', 1)], [workout('w', 1, SIX)], false);
    expect(await closed.summary()).toMatchObject({ recent_workouts: [], recent_assignments: [] });
    expect(await closed.timeline()).toMatchObject({ workouts: [], events: [] });
    for (const { prisma } of [theirs, closed]) {
      expect(prisma.clientWorkoutAssignment.findMany).not.toHaveBeenCalled();
      expect(prisma.workoutSession.findMany).not.toHaveBeenCalled();
    }
  });

  it('the days and the other workouts are read for this client alone', async () => {
    const { summary, prisma } = world([planned('d', 1)], [workout('w', 1, SIX)]);
    await summary();
    const [days] = prisma.clientWorkoutAssignment.findMany.mock.calls.slice(-1);
    expect(days[0].where).toEqual({ id: { in: ['d'] }, client_id: 'jordan' });
    const [others] = prisma.workoutSession.findMany.mock.calls.slice(-1);
    const names = { exercises: { some: { plan_assignment_id: { in: ['d'] } } } };
    expect(others[0].where).toEqual({ user_id: 'jordan', id: { notIn: ['w'] }, ...names });
  });

  it("without the two new keys the answer is today's, key for key", async () => {
    const [day, row] = [planned('d', 1), workout('w', 1, SIX)];
    const { summary, timeline } = world([day], [row]);
    const answer = await summary();
    expect(Object.keys(answer)).toEqual([
      ...['profile', 'client_name', 'today', 'weight_logs', 'recent_workouts'],
      ...['recent_assignments', 'consent', 'open_safety_alert'],
    ]);
    const words = { post_rpe: 7, post_notes: 'Short on time.' };
    const more = { not_done: LEFT, swapped: [] };
    expect(answer.recent_workouts).toEqual([{ ...row, ...words, ...more }]);
    const all = await timeline();
    expect(Object.keys(all)).toEqual([
      ...['client', 'meals', 'workouts', 'weights', 'checkIns'],
      ...['fasts', 'client_time_zone', 'events', 'consent'],
    ]);
    expect(all.workouts).toEqual([{ ...row, ...more }]);
    expect(all.events).toEqual([{ type: 'workout', date: row.date, ref: { ...row, ...more } }]);
  });
});
