/**
 * LINE-MENU-M: what Finish saves of a workout for the coach (`completion_payload.exercises`), so that a coach can tell what
 * was assigned and not done. The workout is compared with what it opened with. Pure.
 *
 * - An exercise of the coach has its number on the plan (`plan_order`) and the sets that were asked for (`asked_sets`): the
 *   client can add a set and leave it open, so counting the sets would say more.
 * - One that was swapped in says which exercise of the coach it was done in place of (`instead_of`, `instead_of_name`).
 * - A coach's set that is no longer in the workout is there as `skipped`, and so is a whole exercise.
 * - An exercise the client added has none of these.
 */
import type { SessionExercise, SessionSet } from './types';

export interface SavedExercise {
  exerciseName: string;
  workoutPlanExerciseId: string | null;
  plan_order?: number;
  instead_of?: number;
  instead_of_name?: string;
  asked_sets?: number;
  sets: Array<{ set_index: number; status: 'completed' | 'skipped'; actual_reps: number; actual_weight_lbs: number }>;
}

const savedSet = ({ completed, reps, weight }: SessionSet, i: number): SavedExercise['sets'][number] => (
  { set_index: i + 1, status: completed ? 'completed' : 'skipped', actual_reps: reps, actual_weight_lbs: weight });

/** `opened`: the exercises the workout began with (routineSessionExercises). */
export function assignedWork(exercises: readonly SessionExercise[], opened: readonly SessionExercise[]): SavedExercise[] {
  // In a workout begun in an older app an exercise can stand there that was added or swapped in, and nobody can say which.
  // Then nothing is said about the plan, or a swapped exercise would be called skipped.
  const known = exercises.every((e) => e.planOrder !== undefined || e.insteadOf !== undefined);
  const rows = new Map(known ? opened.flatMap((e) => (e.planOrder === undefined ? [] : [[e.planOrder, e] as const])) : []);

  const saved = exercises.map((e): SavedExercise => {
    const order = e.planOrder ?? e.insteadOf;
    const row = typeof order === 'number' ? rows.get(order) : undefined;
    return {
      exerciseName: e.exerciseName,
      workoutPlanExerciseId: e.workoutPlanExerciseId ?? null,
      ...(row && (e.planOrder === undefined ? { instead_of: order as number, instead_of_name: row.exerciseName } : { plan_order: order as number })),
      ...(row && { asked_sets: row.sets.length }),
      sets: e.sets.map(savedSet),
    };
  });

  rows.forEach((row, order) => {
    const swappedIn = saved.filter((e) => e.instead_of === order);
    const all = [...saved.filter((e) => e.plan_order === order), ...swappedIn];
    const missing = row.sets.slice(all.reduce((n, e) => n + e.sets.length, 0));
    if (!missing.length) return;
    // They are of the exercise that was there last: of the swapped-in one, as the old one is not skipped.
    let last = all.pop();
    if (!last) {
      last = { exerciseName: row.exerciseName, workoutPlanExerciseId: row.workoutPlanExerciseId ?? null, plan_order: order, asked_sets: row.sets.length, sets: [] };
      saved.push(last);
    }
    // The coach's weight is of the coach's exercise (as swapExercise).
    for (const set of missing) last.sets.push(savedSet(swappedIn.length ? { ...set, weight: 0 } : set, last.sets.length));
  });
  return saved;
}

/** Sets done, of the sets in the workout and the coach's that were taken out of it: one count for every "Line by line" page. */
export function countedSets(saved: readonly SavedExercise[]): { done: number; sets: number } {
  const sets = saved.flatMap((e) => e.sets);
  return { done: sets.filter((s) => s.status === 'completed').length, sets: sets.length };
}
