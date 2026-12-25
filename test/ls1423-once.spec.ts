/** LS lens, growth-project-backend#1423: once here, twice there; the numbers the phone sends for a swap back. */
import { type PlacedRow, placedRows } from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';

const row = (order: number, id: string, sets: number, count: number, weight: number | null = 0) => ({
  ...{ exercise_external_id: id, order, sets, reps_or_duration_seconds: count, unit: 'reps' as const },
  ...{ weight_lbs: weight, rest_seconds: 75, superset_group_id: null, notes: null, alternative_external_ids: [] },
});
const text = (rows: PlacedRow[] | null) => rows?.map((r) => `${r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds} @${r.weight_lbs}`) ?? 'stays';
it('the warm-up was taken off on this day alone; a weight for the work sets, on every workout with the squat', () => {
  const here = [row(1, 'back-squat', 2, 6), row(2, 'push-up', 2, 6)];
  const there = [row(1, 'back-squat', 1, 3), row(2, 'back-squat', 2, 6), row(3, 'push-up', 2, 6)];
  const out = text(changeFor(here, placedRows(here, [{ from: 1, weight_lbs: 95 }, { from: 2 }]) as PlacedRow[])(there));
  process.stdout.write(`\nLS| once here, twice there: ${JSON.stringify(out)}\n`);
  expect(out).toEqual(['back-squat 1x3 @95', 'back-squat 2x6 @0', 'push-up 2x6 @0']);
});
