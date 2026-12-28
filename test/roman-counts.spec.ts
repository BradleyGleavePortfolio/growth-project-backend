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
type Args = { where: Row; include?: Row };

const NAMES = ['squat', 'row', 'press', 'curl', 'dip', 'lunge', 'raise', 'plank'];
const frozen = (first = 1) =>
  NAMES.map((exercise_external_id, i) => ({
    ...{ exercise_external_id, order: first + i, sets: 3, reps_or_duration_seconds: 8 },
    ...{ weight_lbs: 35, rest_seconds: 60, superset_group_id: null, notes: 'Slow.', unit: 'reps' },
  }));
const planned = (id: string, more: Row = {}): Row => ({
  ...{ id, scheduled_for: new Date('2026-12-20'), completed_at: new Date('2026-12-20T18:00:00Z') },
  ...{ post_rpe: 7, post_notes: null, workout_plan: { name: 'Lower A', type: 'strength' } },
  ...{ snapshot: { exercises_json: frozen() }, adjustment_proposals: [], completion_payload: null },
  ...more,
});
type Logged = [day: string | null, order: number | null, sets: number];
const workout = (...exercises: Logged[]): Row => ({
  exercises: exercises.map(([plan_assignment_id, plan_order, sets_completed]) => ({
    ...{ plan_assignment_id, plan_order, sets_completed },
  })),
});
const did = (order: number, sets = 3, day = 'd'): Logged => [day, order, sets];
/** Six of eight, one of them 2 of 3. */
const SIX = [did(1), did(3, 2), did(4), did(5), did(6), did(7)];
const ALL = NAMES.map((_, i) => did(i + 1));

/** A related row comes only when it is asked for, as from the database. */
const RELATED = ['workout_plan', 'snapshot', 'adjustment_proposals'];
const only =
  (include: Row = {}) =>
  (row: Row): Row =>
    Object.fromEntries(
      Object.entries(row).filter(([key]) => !RELATED.includes(key) || key in include),
    );

function world(days: Row[], workouts: Row[]) {
  const none = { findMany: async () => [], findFirst: async () => null };
  const read = jest.fn(async (_args: Args) => workouts);
  const user = { id: 'jordan', name: 'Jordan', coach_id: 'sam', profile: null };
  const known: Row = {
    user: { findUnique: async () => user },
    clientWorkoutAssignment: { findMany: async ({ include }: Args) => days.map(only(include)) },
    workoutSession: { findMany: read },
  };
  const prisma = new Proxy(known, { get: (all, table: string) => all[table] ?? none });
  const service = new ClientContextService(stub(prisma));
  return { read, facts: () => service.build('jordan', 'sam') };
}
const numbersOf = (ctx: ClientContext) =>
  ctx.recent_workout_assignments.map((a) => [
    ...[a.sets_assigned, a.sets_done, a.exercises_skipped],
  ]);
const one = async (sets: Logged[], day: Row = {}) =>
  numbersOf(await world([planned('d', day)], [workout(...sets)]).facts())[0];
const NOT_KNOWN = [null, null, null];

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
    const swapped = [...SIX, [null, null, 3] satisfies Logged];
    expect(await one(swapped, { completion_payload: { exercises } })).toEqual([24, 20, 1]);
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
    }
  });
});
