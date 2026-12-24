/**
 * C1V2-C1: the coach's swaps (WorkoutPlanExercise.alternative_external_ids)
 * as a planned-exercise row has them, for every copy of that row: a save and
 * its revision, a fork, clone, program delivery, copied or duplicated day, an
 * assignment snapshot (coach or AI assign), an Ask AI create or edit, an
 * autosave, an undo and a Roman adjustment. A fresh list of strings, or
 * undefined for a row frozen before swaps existed (read as none).
 */
export function alternativesOf(row: unknown): string[] | undefined {
  const v = (row as { alternative_external_ids?: unknown } | null)?.alternative_external_ids;
  return Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string') : undefined;
}

/**
 * The workout's own part of a version (WorkoutPlanRevision.plan_meta_json), for
 * every writer of one. BUILDER-NOTE-BE: a version without `day_note` would take
 * the coach's note away on the next undo.
 */
export function planMetaJson(plan: {
  name: string;
  type: string;
  duration_estimate_minutes?: number | null;
  week_index?: number | null;
  day_index?: number | null;
  day_note: string | null;
}) {
  return {
    name: plan.name,
    type: plan.type,
    duration_estimate_minutes: plan.duration_estimate_minutes ?? null,
    week_index: plan.week_index ?? null,
    day_index: plan.day_index ?? null,
    day_note: plan.day_note ?? null,
  };
}

export const PLAN_EXERCISE_UNITS = ['reps', 'seconds'] as const;
export type PlanExerciseUnitValue = (typeof PLAN_EXERCISE_UNITS)[number];

/**
 * TIMED-SETS-BE: whether a planned-exercise row's reps_or_duration_seconds is
 * reps or seconds (WorkoutPlanExercise.unit), for the same copies as the swaps
 * above and every read that sends the row to the phone. A row that says its
 * unit keeps it. A row without one (a snapshot frozen before units, or a
 * request without the field) reads as the migration read the stored rows:
 * seconds only when its program note starts "SECONDS." (the consultation
 * programs' own marker), otherwise reps. The number is never used to guess.
 */
export function unitOf(row: unknown): PlanExerciseUnitValue {
  const r = row as { unit?: unknown; notes?: unknown } | null;
  const unit = r?.unit;
  if (unit === 'seconds' || unit === 'reps') return unit;
  const notes = r?.notes;
  return typeof notes === 'string' && notes.startsWith('SECONDS.') ? 'seconds' : 'reps';
}

/** One exercise row of an assignment snapshot (MWB-1 `exercises_json`). */
export interface AssignmentExerciseRow {
  exercise_external_id: string;
  order: number;
  sets: number;
  reps_or_duration_seconds: number;
  weight_lbs: number | null;
  rest_seconds: number | null;
  superset_group_id: string | null;
  notes: string | null;
  /** C1V2-C1: the coach's swaps; absent on a row frozen before them. */
  alternative_external_ids?: string[];
  /** TIMED-SETS-BE: reps or seconds; a row frozen before units reads reps. */
  unit?: PlanExerciseUnitValue;
}

/** Defensive parse of a snapshot's `exercises_json`; malformed rows are skipped. */
export function parseAssignmentRows(json: unknown): AssignmentExerciseRow[] {
  if (!Array.isArray(json)) return [];
  const out: AssignmentExerciseRow[] = [];
  for (const r of json) {
    if (!r || typeof r !== 'object') continue;
    const o = r as Record<string, unknown>;
    if (
      typeof o.exercise_external_id !== 'string' ||
      typeof o.order !== 'number' ||
      typeof o.sets !== 'number'
    )
      continue;
    out.push({
      exercise_external_id: o.exercise_external_id,
      order: o.order,
      sets: o.sets,
      reps_or_duration_seconds:
        typeof o.reps_or_duration_seconds === 'number' ? o.reps_or_duration_seconds : 0,
      weight_lbs: typeof o.weight_lbs === 'number' ? o.weight_lbs : null,
      rest_seconds: typeof o.rest_seconds === 'number' ? o.rest_seconds : null,
      superset_group_id: typeof o.superset_group_id === 'string' ? o.superset_group_id : null,
      notes: typeof o.notes === 'string' ? o.notes : null,
      alternative_external_ids: alternativesOf(o),
      unit: unitOf(o),
    });
  }
  return out.sort((a, b) => a.order - b.order);
}
