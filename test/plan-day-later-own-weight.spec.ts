/**
 * PLAN-DAYS-LATER-BE, LS lens round 3: new reps never put the weight of the heavy day on a light one. A coach plans squats
 * heavy on Tuesday and light on Friday; "Every workout with Back squat" carries the new reps to both.
 */
import { type PlacedRow, placedRows } from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';
import type { PlanDayRowDto } from '../src/workout-builder/plan-days.dto';
import type { AssignmentExerciseRow } from '../src/workout-builder/plan-exercise-fields';

type Sets = [sets: number, count: number, weight: number | null];
const day = (...sets: Sets[]): AssignmentExerciseRow[] =>
  sets.map(([n, count, weight_lbs], i) => ({
    ...{ exercise_external_id: 'back-squat', order: i + 1, sets: n, weight_lbs },
    ...{ reps_or_duration_seconds: count, unit: 'reps' as const, rest_seconds: 90 },
    ...{ superset_group_id: null, notes: null, alternative_external_ids: [] },
  }));
/** The later day's squats after the save, or null where it stays as it is. */
function lands(edited: Sets, change: Partial<PlanDayRowDto>, later: Sets[]): Sets[] | null {
  const here = day(edited);
  const list = placedRows(here, [{ from: 1, ...change }] as PlanDayRowDto[]) as PlacedRow[];
  const rows = changeFor(here, list)(day(...later));
  return rows && rows.map((r) => [r.sets, r.reps_or_duration_seconds, r.weight_lbs]);
}

it('B1: only the reps change, 8 to 12: the light day does not get the weight of the heavy one', () => {
  const [[, count, weight]] = lands([3, 8, 155], { reps_or_duration_seconds: 12 }, [[3, 8, 95]])!;
  expect(count).toBe(12);
  expect(weight ?? 0).toBeLessThanOrEqual(95);
});

it('B1: 5x3 at 225 becomes 3x10 at 155: a light 5x3 at 135 is not made heavier, a heavier week gets 155', () => {
  const change = { sets: 3, reps_or_duration_seconds: 10, weight_lbs: 155 };
  const [[, , light]] = lands([5, 3, 225], change, [[5, 3, 135]])!;
  expect(light ?? 0).toBeLessThanOrEqual(135);
  expect(lands([5, 3, 225], change, [[5, 3, 235]])).toEqual([[3, 10, 155]]);
});

it('B1: a warm-up of 8 reps at 45 lb never gets the weight of the work sets', () => {
  const change = { reps_or_duration_seconds: 12, weight_lbs: 135 };
  const [warmUp] = lands([3, 8, 155], change, [
    [1, 8, 45],
    [3, 8, 165],
  ])!;
  expect(warmUp[2] ?? 0).toBeLessThanOrEqual(45);
});
