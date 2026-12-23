/**
 * EXERCISE-HISTORY-BE: the two smaller reads that compare lifts by the name they were saved with know every name of a
 * row of our own list, as GET /workouts/exercise-history does (its cases: test/rls/exercise-history-names-rls.spec.ts).
 * EXERCISE-HISTORY-2-BE: the order of that rule (the id, else the name, else an id written as words), the coach
 * builder's load check and what Roman's exercise tool asks for. The coach's Home, Roman and the page side by side over
 * a real database: test/rls/one-best-everywhere-rls.spec.ts.
 */
import {
  coachStyleFromPlans,
  historyFromSessions,
} from '../src/ai/context/workout-context.service';
import { applyProgramSafety } from '../src/ai/gateway/workout-builder/training-substitutions';
import {
  exerciseChanges,
  readExerciseSets,
  romanExerciseSession,
} from '../src/roman/tools/roman-exercise-history';
import { setsOfSameExercise } from '../src/workout/same-exercise';
import { cast } from './engagement/_fake-db';

describe('EXERCISE-HISTORY-BE: Roman and the first-to-last change', () => {
  const session = (
    date: string,
    exercise_name: string,
    lbs: number,
    asked_unit: 'reps' | 'seconds' | null = null,
  ) =>
    romanExerciseSession({
      exercise_name,
      sets_completed: 1,
      reps_per_set: [5],
      weight_per_set: [lbs],
      rpe: null,
      asked_unit,
      workout: { date: new Date(`${date}T00:00:00.000Z`) },
    });
  const told = (sessions: ReturnType<typeof session>[]) =>
    exerciseChanges(sessions).map((c) => [c.exercise, c.sessions, c.change.top_weight_lbs]);

  it('an old name and the new name are one lift, told under the newest name', () => {
    expect(
      told([session('2026-01-05', 'Barbell Squat', 225), session('2026-06-01', 'Back Squat', 215)]),
    ).toEqual([['Back Squat', 2, -10]]);
  });

  it('two rows, a name outside the list and a timed hold stay apart', () => {
    expect(
      told([
        session('2026-01-05', 'Back Squat', 225),
        session('2026-01-06', 'Front Squat', 185),
        session('2026-01-07', 'Plank', 10),
        session('2026-01-08', 'Front Plank', 25, 'seconds'),
        session('2026-01-09', 'Sled Drag March', 90),
        session('2026-01-10', 'Sled-Drag March', 95),
      ]),
    ).toEqual([]);
  });
});

describe('EXERCISE-HISTORY-BE: what the coach builder knows of a client and of the coach', () => {
  it('sets under an old name and the new name are one history', () => {
    const set = (exercise_name: string, lbs: number) => ({
      exercise_name,
      reps_per_set: [5],
      weight_per_set: [lbs],
    });
    // Newest first.
    expect(
      historyFromSessions([
        { id: 's2', exercises: [set('Back Squat', 215)] },
        { id: 's1', exercises: [set('Barbell Squat', 225), set('My own secret move', 20)] },
      ]),
    ).toEqual([
      {
        id: 'seed:legs-001',
        last_weight_lbs: 215,
        last_reps: 5,
        best_e1rm_lbs: 262.5,
        sessions: 2,
      },
    ]);
  });

  it('a plan whose ids are words counts for the split like a plan with seed ids', () => {
    const plan = (exercise_external_id: string) => ({
      exercises: [
        {
          exercise_external_id,
          sets: 3,
          reps_or_duration_seconds: 8,
          unit: 'reps' as const,
          rest_seconds: 90,
          superset_group_id: null,
        },
      ],
    });
    const split = (refs: string[]) => coachStyleFromPlans(refs.map((ref) => plan(ref)))?.split;
    expect(split(['seed:push-001', 'seed:pull-001', 'seed:legs-001'])).toBe('push_pull_legs');
    expect(split(['barbell-bench-press', 'pull-up', 'barbell-back-squat'])).toBe('push_pull_legs');
    // An id that is no name of ours says nothing about the day.
    expect(split(['my-own-1', 'my-own-2', 'my-own-3'])).toBe('mixed');
  });
});

describe('EXERCISE-HISTORY-2-BE: which row a saved set is', () => {
  type Saved = [name: string, id: string | null];
  /** The names of the saved sets an answer takes. */
  async function taken(asked: { name?: string; exercise_id?: string }, saved: Saved[]) {
    const groupBy = async () =>
      saved.map(([exercise_name, exercise_external_id]) => ({
        exercise_name,
        exercise_external_id,
      }));
    const where = JSON.stringify(
      await setsOfSameExercise(cast({ exerciseSet: { groupBy } }), 'me', asked),
    );
    return saved
      .filter(
        ([n, id]) =>
          where.includes(JSON.stringify(n)) || (id && where.includes(JSON.stringify(id))),
      )
      .map(([n]) => n);
  }

  it('an old number beside two names takes only the sets of the name asked for', async () => {
    expect(
      await taken({ name: 'Back Squat' }, [
        ['Back Squat', '0043'],
        ['Leg Press', '0043'],
      ]),
    ).toEqual(['Back Squat']);
  });

  it('the id asked for decides over the name asked for', async () => {
    expect(
      await taken({ exercise_id: 'seed:legs-002', name: 'Back Squat' }, [
        ['Front Squat', null],
        ['Barbell Squat', null],
      ]),
    ).toEqual(['Front Squat']);
  });

  it('the name asked for decides over an id written as words', async () => {
    expect(
      await taken({ exercise_id: 'shoulder-press', name: 'Dumbbell Shoulder Press' }, [
        ['Overhead Press', null],
        ['Dumbbell Shoulder Press', null],
      ]),
    ).toEqual(['Dumbbell Shoulder Press']);
  });
});

describe("EXERCISE-HISTORY-2-BE: the coach builder's load check", () => {
  // The last weights the client logged, by row of our list.
  const lastWeightById = new Map([
    ['seed:push-004', 135], // Overhead Press
    ['seed:push-005', 50], // Dumbbell Shoulder Press
    ['seed:push-001', 190], // Barbell Bench Press
    ['seed:push-011', 80], // Dumbbell Bench Press
    ['seed:legs-001', 225], // Back Squat
  ]);
  it.each<[string, string, string, number, number | null]>([
    ['an id in words and a more exact name', 'shoulder-press', 'Dumbbell Shoulder Press', 120, 53],
    ['the same for a bench press', 'bench-press', 'Dumbbell Bench Press', 200, 84],
    ['an id in words and an old name', 'barbell-back-squat', 'Barbell Squat', 300, 236],
    ['an id in words and a name of no row', 'shoulder-press', 'Press day special', 200, 142],
    ['a listed id beside the name of another row', 'seed:legs-001', 'Front Squat', 300, 236],
    ['a name only', 'ex-9', 'BB squats', 300, 236],
    ['an id only', 'seed:legs-001', '', 300, 236],
    ['neither', 'ex-9', 'Sled Drag March', 90, null],
    ['a row never logged', 'front-squat', 'Front Squat', 90, null],
    ['a load under the limit', 'shoulder-press', 'Dumbbell Shoulder Press', 45, 45],
  ])('%s', (_what, exercise_external_id, name, asked, kept) => {
    const row = {
      exercise_external_id,
      name,
      sets: 3,
      reps_or_duration_seconds: 8,
      weight_lbs: asked,
    };
    const days = [{ exercises: [row] }];
    applyProgramSafety(days, { injuries: [], coachText: '', lastWeightById });
    expect(days[0].exercises.map((e) => e.weight_lbs)).toEqual([kept]);
  });
});

describe("EXERCISE-HISTORY-2-BE: what Roman's exercise tool asks for", () => {
  const q = { from: '2026-07-09', to: '2026-10-06' };
  const own = {
    user_id: 'me',
    date: { gte: new Date('2026-07-09'), lte: new Date('2026-10-06') },
  };
  async function asked(exercise: string, names: string[] = []) {
    const groupBy = jest.fn(async (_args: unknown) => [
      ...names.map((exercise_name) => ({ exercise_name, exercise_external_id: null })),
      { exercise_name: 'Barbell Squat', exercise_external_id: null },
      { exercise_name: 'Exercise 1', exercise_external_id: 'barbell-back-squat' },
      { exercise_name: 'Leg Press', exercise_external_id: null },
    ]);
    const findMany = jest.fn(async (_args: { where: unknown }) => []);
    await readExerciseSets(cast({ exerciseSet: { groupBy, findMany } }), 'me', { exercise, ...q });
    return { groupBy, where: findMany.mock.calls.map(([a]) => a.where) };
  }

  it('the name of a row: the text as before, and the other names and ids this person saved it with', async () => {
    const { groupBy, where } = await asked('back squat');
    expect(where).toEqual([
      {
        OR: [
          { exercise_name: { contains: 'back squat', mode: 'insensitive' } },
          { exercise_name: { in: ['Barbell Squat'] } },
          { exercise_external_id: { in: ['barbell-back-squat'] } },
        ],
        workout: own,
      },
    ]);
    // The read of the saved names is held to the same person.
    expect(groupBy.mock.calls).toEqual([
      [expect.objectContaining({ where: { workout: { user_id: 'me' } } })],
    ]);
  });

  it.each(['press', 'lats', 'traps', 'hams', 'sled drag march'])(
    '"%s" is the name of no row: the text alone, as before, and no read more',
    async (exercise) => {
      const { groupBy, where } = await asked(exercise);
      expect(where).toEqual([
        { exercise_name: { contains: exercise, mode: 'insensitive' }, workout: own },
      ]);
      expect(groupBy).not.toHaveBeenCalled();
    },
  );

  const holds = (text: string) => ({ exercise_name: { contains: text, mode: 'insensitive' } });

  /** Names in which a word starts with the text. */
  const starts = (text: string) => [
    { exercise_name: { startsWith: text, mode: 'insensitive' } },
    holds(` ${text}`),
    holds(`-${text}`),
  ];
  const among = (names: string[], ids: string[] = []) => [
    { exercise_name: { in: names } },
    { exercise_external_id: { in: ids } },
  ];

  it.each([
    ['squat', ['Barbell Squat'], ['barbell-back-squat']],
    ['bench', ['Barbell Chest Press'], []],
    ['row', ['Bent Over Row'], []],
  ])(
    'EXERCISE-HISTORY-3-BE: "%s" fits many rows and names one: the text, and the sets of that row',
    async (exercise, names, ids) => {
      const { groupBy, where } = await asked(exercise, exercise === 'squat' ? [] : names);
      expect(where).toEqual([{ OR: [holds(exercise), ...among(names, ids)], workout: own }]);
      expect(groupBy).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    ['Squats', 'squat', among(['Barbell Squat'], ['barbell-back-squat'])],
    ['benches', 'bench', among([])],
    ['Rows', 'row', among([])],
    ['flyes', 'flye', []],
    ['flies', 'fly', []],
    ['chins', 'chin', []],
    ['House squats', 'House squat', []],
    // The name of a row this person has no set of.
    ['leg curls', 'leg curl', among([])],
  ])(
    'EXERCISE-HISTORY-3-BE: "%s" is asked as typed, and as "%s" where a word starts',
    async (plural, one, row) => {
      const { where } = await asked(plural);
      expect(where).toEqual([{ OR: [holds(plural), ...starts(one), ...row], workout: own }]);
    },
  );

  it.each(['back squats', 'Back-Squats'])(
    'EXERCISE-HISTORY-3-BE: "%s", with a set of that row saved, stays as typed',
    async (exercise) => {
      expect((await asked(exercise)).where).toEqual([
        {
          OR: [holds(exercise), ...among(['Barbell Squat'], ['barbell-back-squat'])],
          workout: own,
        },
      ]);
    },
  );

  it.each([
    ['Skullcrusher', [], 'Lying Triceps Extension', 'Tricep Pushdown'],
    ['deadlifts', starts('deadlift'), 'Conventional Deadlift', 'Romanian Deadlift'],
    ['Crunch', [], 'ab crunch', 'Bicycle Crunch'],
    ['thruster', [], 'Barbell Thruster', 'Front Squat'],
    ['dips', starts('dip'), 'Parallel bar dip', 'Bench Dip'],
  ])(
    'EXERCISE-HISTORY-3-BE: "%s" is the whole name of a row: its other names too',
    async (exercise, singular, other, notThis) => {
      const { groupBy, where } = await asked(exercise, [other, notThis]);
      expect(where).toEqual([
        {
          OR: [holds(exercise), ...singular, ...among([other])],
          workout: own,
        },
      ]);
      expect(groupBy).toHaveBeenCalledTimes(1);
    },
  );
});
