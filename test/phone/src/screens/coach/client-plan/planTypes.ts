// @ts-nocheck
/** PLAN-DAY-DRAFT-M: a client's planned days as the server gives them, and a changed day as it takes it. Dates are "YYYY-MM-DD". */
import type { Was } from '../../../utils/workout/changeLine';
import type { ExerciseUnit } from '../../../utils/workout/exerciseUnit';

export interface PlanRow {
  order: number; // the exercise's number: every change of the exercises gives all of them new ones
  exercise_external_id: string;
  key: string; // the exercise in the app's own list, so that an old and a new id of one exercise are one
  sets: number; reps_or_duration_seconds: number; unit: ExerciseUnit;
  weight_lbs: number | null; rest_seconds: number | null;
  superset_group_id: string | null; notes: string | null;
  alternatives: number; // how many swap choices it has
  was: Was | null; // what differs from the day as first given to the client
  added: boolean; // not in the day as first given
}

export interface PlanDay {
  id: string; day: string; name: string; type: string; version: string; note: string | null;
  program: { id: string; name: string; week: number; weeks: number } | null; program_day: number | null;
  state: 'open' | 'missed' | 'left_out' | 'done'; can_change: boolean;
  kept_earlier: boolean; // the client trained the version from before the last change
  exercises: PlanRow[];
  removed: string[]; // the exercises of the day as first given that are gone
}

export interface PlanWeek {
  week_start: string; today: string; days: PlanDay[];
  can: string[]; // what this server can do, such as "save"
  ahead?: Array<{ id: string; day: string; program_id: string | null; program_day: number | null; keys: string[] }>;
  ahead_complete?: boolean;
}

/** With `from` (the number that was read) a field left out keeps its value. Without it the exercise is an added one. */
export interface SaveRow extends Was { from?: number }
/** The order of `exercises` is the new order, and one that is missing is removed. Left out, exercises and note stay. */
export interface SaveBody { version: string; exercises?: SaveRow[]; note?: string | null }
export interface SaveAnswer { change_id: string; day: PlanDay; changed: string[]; stayed: string[] }
