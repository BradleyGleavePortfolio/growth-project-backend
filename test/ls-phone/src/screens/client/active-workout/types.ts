import type { PickerExercise } from '../../../utils/workout/exerciseSearch';
import type { ExerciseUnit } from '../../../utils/workout/exerciseUnit';

export interface SessionExercise {
  exerciseId: string;
  exerciseName: string;
  sets: SessionSet[];
  restSec?: number;
  workoutPlanExerciseId?: string;
  /** Server MuscleGroup value saved with the workout (defaults to full_body). */
  muscleGroup?: string;
  notes?: string;
  /** The coach's note on a coach-assigned exercise, shown while training. */
  coachNote?: string;
  /** TIMED-SETS-M: "seconds" for a timed row; absent reads reps. */
  unit?: ExerciseUnit;
  /** The row's order on the assignment (SET-ASKED plan_order). */
  planOrder?: number;
  /**
   * LINE-MENU-M: swapped in for the coach's row with this `planOrder`; null: the client's own, added in this workout. Absent on
   * the coach's rows, in a workout without any, and on all of one begun in an app that did not write it.
   */
  insteadOf?: number | null;
  /** The assignment a logged exercise came from, as the server stored it. */
  planAssignmentId?: string;
  /** LOGGER-SUPERSET-M: rows next to each other with the same number are one superset (supersetRounds.ts). Saved, never sent. */
  superset?: number;
  /** The rest the coach wrote for this exercise, while `restSec` is the superset's: it rests so once it stands alone again. */
  ownRestSec?: number;
  /** Another exercise took its place in the superset: only the sets that were done with it are left. */
  swappedAway?: true;
}

export interface SessionSet {
  reps: number;
  weight: number;
  completed: boolean;
  /** The coach prescribed 0 lb (bodyweight): shown as 0, never filled from the last weight. */
  prescribedZero?: boolean;
  /** Order the client marked sets done in (1, 2, ...): Roman reads back the latest. */
  doneOrder?: number;
  /** LOGGER-WEEK-ONE-M: `weight` was carried over from the set at this index (carriedWeight.ts). Never on a done set. */
  carriedFrom?: number;
  /** LOGGER-SUPERSET-M: the round it stands in, from 0, where that is not its place: a swap in a superset goes on in the same round. */
  round?: number;
}

export interface RoutineExercise {
  exerciseId: string;
  exerciseName: string;
  sets: number;
  reps: number;
  restSec: number;
  /** The coach wrote no rest: `restSec` is the timer's own. */
  restEmpty?: true;
  /** The coach's superset; rows next to each other with the same id belong together. */
  supersetGroupId?: string;
  workoutPlanExerciseId?: string;
  /** Coach target weight (lb, 0 = bodyweight) for coach-assigned workouts. */
  weightLbs?: number;
  /** Server MuscleGroup value for routine exercises. */
  muscleGroup?: string;
  /** The coach's note on a coach-assigned exercise. */
  coachNote?: string;
  /** TIMED-SETS-M: "seconds" for a timed row; absent reads reps. */
  unit?: ExerciseUnit;
  /** The row's order on the assignment (SET-ASKED plan_order). */
  planOrder?: number;
}

export type Exercise = PickerExercise;

export type RouteParams = {
  ActiveWorkout: {
    routineId?: string;
    routineName: string;
    exercises: string;
    assignmentId?: string;
    /** MISSED-DAY-LOG-M: "Log it for {day}": the missed day ("YYYY-MM-DD") the workout is saved on. */
    logDay?: string;
  };
};
