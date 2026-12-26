/**
 * PLAN-DAYS-LATER-BE, LO lens round 3: more reps on the edited day never put a heavier weight on a later day that was
 * written lighter: a deload week, a light day, a warm-up. No weight, or the day's own, is right; the edited day's is not.
 */
import { placedRows, type PlacedRow } from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';
import type { PlanDayRowDto } from '../src/workout-builder/plan-days.dto';
import type { AssignmentExerciseRow } from '../src/workout-builder/plan-exercise-fields';

/** Sets, reps and weight of each squat of a day. */
type Squat = [sets: number, reps: number, weight: number];
const day = (...squats: Squat[]): AssignmentExerciseRow[] =>
  squats.map(([sets, reps, weight], i) => ({
    ...{ exercise_external_id: 'back-squat', order: i + 1, sets, reps_or_duration_seconds: reps },
    ...{ unit: 'reps' as const, weight_lbs: weight, rest_seconds: 90, superset_group_id: null },
    ...{ notes: null, alternative_external_ids: [] },
  }));

it.each<[string, Squat, Partial<PlanDayRowDto>, Squat[]]>([
  ['a deload week, only the reps are new', [5, 5, 200], {}, [[3, 5, 150]]],
  ['a deload week, reps and weight are new', [5, 5, 200], { weight_lbs: 175 }, [[3, 5, 150]]],
  ['a light day', [5, 5, 100], {}, [[5, 5, 70]]],
  [
    'a warm-up in front of the work sets',
    [3, 5, 200],
    { weight_lbs: 175 },
    [
      [1, 5, 45],
      [3, 5, 205],
    ],
  ],
])('B1: 5 reps become 8 here: %s gets no heavier weight', (_what, squat, over, squats) => {
  const [edited, later] = [day(squat), day(...squats)];
  const sent = [{ from: 1, reps_or_duration_seconds: 8, ...over }] as PlanDayRowDto[];
  const [first] = changeFor(edited, placedRows(edited, sent) as PlacedRow[])(later) ?? [];
  expect(first?.reps_or_duration_seconds).toBe(8);
  expect(first?.weight_lbs ?? 0).toBeLessThanOrEqual(squats[0][2]);
});
