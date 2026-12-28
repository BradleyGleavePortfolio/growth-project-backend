import type { Exercise, SessionExercise, SessionSet } from './types';
import { partsOf, roundOf, sessionBlocks, withoutLone } from './supersetRounds';
import { exerciseNameKey, savedName } from '../../../utils/workout/exerciseSearch';
import { toServerMuscleGroup } from '../../../utils/workout/muscleGroup';
import { setVolume, unitField, unitOf } from '../../../utils/workout/exerciseUnit';

export interface LoggedExercise {
  exercise_name: string;
  muscle_group: string;
  sets_completed: number;
  reps_per_set: number[];
  weight_per_set: number[];
  notes?: string | null;
  rpe?: number | null;
  video_url?: string | null;
  /**
   * SET-ASKED (b#1219): the assignment and row order a logged exercise came
   * from. Sent only for an exercise logged from an assignment.
   */
  plan_assignment_id?: string | null;
  plan_order?: number | null;
  /** Read only: what the coach asked, as the server froze it. Never sent. */
  asked_sets?: number | null;
  asked_count?: number | null;
  asked_unit?: string | null;
  asked_weight_lbs?: number | null;
}

export interface LoggedWorkout {
  id: string;
  workout_name?: string;
  notes?: string | null;
  duration_minutes?: number | null;
  exercises: LoggedExercise[];
}

/**
 * API returns newest first. Match names because saved workouts have no catalog id. Under the list's own name: the
 * newest sets of the exercise, whatever name they were saved with (EXERCISE-LIST-M). Under an old name: that exact name
 * first, so "Rope Pushdown" does not show the weight of "Tricep Pushdown", then any name of the exercise.
 * LS-928R2 B1: only a past exercise counted in today's unit is offered (a saved
 * row with no asked_unit counts reps); reps and seconds are never converted.
 */
export function previousSets(history: LoggedWorkout[], name: string, unit?: unknown): SessionSet[] {
  const today = unitOf({ unit });
  for (const keyOf of savedName(name) === exerciseNameKey(name) ? [exerciseNameKey] : [savedName, exerciseNameKey]) {
    for (const workout of history) {
      const exercise = workout.exercises?.find((e) => keyOf(e.exercise_name) === keyOf(name)
        && unitOf({ unit: e.asked_unit }) === today);
      if (exercise?.sets_completed) {
        return Array.from({ length: exercise.sets_completed }, (_, i) => ({
          weight: exercise.weight_per_set[i] ?? 0,
          reps: exercise.reps_per_set[i] ?? 0,
          completed: false,
        }));
      }
    }
  }
  return [];
}

/** The saved weights a new best must beat: one exercise has one best, whatever name its sets were saved with. */
function weightsBefore(history: LoggedWorkout[], name: string): number[] {
  const key = exerciseNameKey(name);
  return history.flatMap((w) => w.exercises ?? [])
    .filter((e) => exerciseNameKey(e.exercise_name) === key)
    .flatMap((e) => e.weight_per_set);
}

/**
 * One place on, as on the coach's page (moveRow in planDraft.ts): inside a superset past the next exercise, at its edge the
 * whole superset, past a neighbouring one in one jump. The same list when there is no place to go.
 */
export function moveExercise(exercises: SessionExercise[], index: number, direction: -1 | 1) {
  const blocks = sessionBlocks(exercises);
  const at = blocks.findIndex((b) => b.includes(index));
  const parts = partsOf(exercises, blocks[at]);
  const beside = parts[parts.indexOf(index) + direction];
  if (beside === undefined && !blocks[at + direction]) return exercises;
  if (beside === undefined) [blocks[at], blocks[at + direction]] = [blocks[at + direction], blocks[at]];
  return blocks.flat().map((i) => exercises[beside === undefined ? i : i === index ? beside : i === beside ? index : i]);
}

export function newSessionExercise(exercise: Exercise): SessionExercise {
  return {
    exerciseId: exercise.id,
    exerciseName: exercise.name,
    muscleGroup: toServerMuscleGroup(exercise.muscle),
    restSec: 60,
    sets: Array.from({ length: 3 }, () => ({ weight: 0, reps: 10, completed: false })),
  };
}

/**
 * LINE-MENU-M: the coach's own exercise, picked again, is its row of the plan again, as it was opened. Else the coach would
 * read it as done and as skipped. Not while the row is in the workout, unless the swap is of that very row.
 */
function coachRow(picked: Exercise, others: readonly SessionExercise[], opened: readonly SessionExercise[], swapped?: number | null) {
  const rows = opened.filter((e) => e.planOrder !== undefined
    && (e.exerciseId === picked.id || exerciseNameKey(e.exerciseName) === exerciseNameKey(picked.name)));
  const row = rows.find((e) => e.planOrder === swapped) ?? rows.find((e) => others.every((o) => o.planOrder !== e.planOrder));
  return row && withoutLone([row])[0];
}

/** `opened`: the exercises the workout began with. In a coach's workout an added one is marked as the client's own. */
export function addExercise(exercises: SessionExercise[], exercise: Exercise, opened: readonly SessionExercise[]): SessionExercise[] {
  const mark = opened.some((e) => e.planOrder !== undefined) ? { insteadOf: null } : {};
  return [...exercises, coachRow(exercise, exercises, opened) ?? { ...newSessionExercise(exercise), ...mark }];
}

/**
 * A swap affects unlogged work only; logged sets retain their real exercise identity. In a superset every set keeps its
 * round, so the new exercise goes on where the old one stopped; with nothing left to do it takes all its rounds again.
 */
export function swapExercise(exercises: SessionExercise[], index: number, replacement: Exercise, opened: readonly SessionExercise[] = []) {
  const original = exercises[index];
  const superset = original.superset === undefined ? null : { superset: original.superset, ownRestSec: original.ownRestSec };
  const sets = superset ? original.sets.map((s, i) => ({ ...s, round: roundOf(original, i) })) : original.sets;
  const open = sets.filter((s) => !s.completed);
  const remaining = open.length || !superset ? open : sets;
  // Swapped again, it still stands for the coach's own exercise, not for the one between.
  const insteadOf = original.planOrder ?? original.insteadOf;
  const row = coachRow(replacement, exercises.filter((_, i) => i !== index), opened, insteadOf);
  const next: SessionExercise = { ...(row ?? { ...newSessionExercise(replacement), ...(insteadOf === undefined ? {} : { insteadOf }) }), ...superset };
  next.restSec = original.restSec ?? 60;
  if (remaining.length) {
    next.sets = remaining.map((s) => ({ reps: s.reps, weight: 0, completed: false, ...(superset ? { round: s.round } : {}) }));
  }
  const result = [...exercises];
  const logged = sets.filter((s) => s.completed);
  if (logged.length) result.splice(index, 1, { ...original, sets: logged, ...(superset ? { swappedAway: true as const } : {}) }, next);
  else result.splice(index, 1, next);
  return result;
}

/**
 * TIMED-SETS-M: `{ plan_assignment_id, plan_order }` for an exercise logged
 * from an assignment (both known), else `{}`. A free workout, an added or a
 * swapped-in exercise has no plan order, so it sends neither.
 */
function planRowFields(
  exercise: SessionExercise,
  planAssignmentId?: string,
): { plan_assignment_id?: string; plan_order?: number } {
  const id = exercise.planAssignmentId ?? planAssignmentId;
  return typeof id === 'string' && id.length > 0 && typeof exercise.planOrder === 'number'
    ? { plan_assignment_id: id, plan_order: exercise.planOrder }
    : {};
}

export function completedExercisePayload(exercise: SessionExercise, planAssignmentId?: string): LoggedExercise {
  const sets = exercise.sets.filter((s) => s.completed);
  return {
    exercise_name: exercise.exerciseName,
    muscle_group: toServerMuscleGroup(exercise.muscleGroup),
    sets_completed: sets.length,
    weight_per_set: sets.map((s) => s.weight),
    reps_per_set: sets.map((s) => s.reps),
    notes: exercise.notes ?? '',
    ...planRowFields(exercise, planAssignmentId),
  };
}

export function workoutSummary(exercises: SessionExercise[], history: LoggedWorkout[]) {
  const done = exercises.filter((e) => e.sets.some((s) => s.completed));
  const sets = done.flatMap((e) => e.sets.filter((s) => s.completed));
  const records = done.flatMap((exercise) => {
    const prior = weightsBefore(history, exercise.exerciseName);
    const best = Math.max(0, ...exercise.sets.filter((s) => s.completed && s.reps > 0).map((s) => s.weight));
    return prior.length && best > Math.max(...prior)
      ? [{ name: exercise.exerciseName, weight: best }]
      : [];
  });
  // LS-928 B4: a set counted in seconds adds no lb volume.
  const volume = done.reduce((sum, e) => sum + e.sets.reduce(
    (inner, s) => inner + (s.completed ? setVolume(s.weight, s.reps, e.unit) : 0), 0), 0);
  return { exercises: done.length, sets: sets.length, volume, records };
}

export function loggedWorkoutExercises(workout: LoggedWorkout): SessionExercise[] {
  return workout.exercises.map((e, index) => ({
    exerciseId: `logged:${index}`,
    exerciseName: e.exercise_name,
    muscleGroup: e.muscle_group,
    notes: e.notes ?? '',
    // LS-928 B1: a saved timed exercise stays in seconds in the history edit.
    ...unitField(e.asked_unit),
    // The plan row the server stored is sent back as it was (PUT is replace-all).
    ...(typeof e.plan_assignment_id === 'string' && e.plan_assignment_id && typeof e.plan_order === 'number'
      ? { planAssignmentId: e.plan_assignment_id, planOrder: e.plan_order }
      : {}),
    sets: Array.from({ length: e.sets_completed }, (_, i) => ({
      weight: e.weight_per_set[i] ?? 0,
      reps: e.reps_per_set[i] ?? 0,
      completed: true,
    })),
  }));
}

/** Replace-all endpoint: preserve every unedited exercise field, not server row ids. */
export function loggedWorkoutEditPayload(workout: LoggedWorkout, exercises: SessionExercise[], notes: string) {
  return {
    notes,
    exercises: exercises.map((e, i) => ({
      ...completedExercisePayload(e),
      rpe: workout.exercises[i].rpe ?? undefined,
      video_url: workout.exercises[i].video_url ?? undefined,
    })),
  };
}
