/**
 * PLAN-DAYS-LATER-BE, LS lens round 1: a later day must not lose an exercise that the edited day has. The days are those of
 * a sign-up program for beginners: the squat stands twice in each, as a warm-up and as the work sets.
 */
import {
  aloneIsNormal,
  type PlacedRow,
  placedRows,
  withNewNumbers,
} from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';
import type { PlanDayRowDto } from '../src/workout-builder/plan-days.dto';
import type { AssignmentExerciseRow } from '../src/workout-builder/plan-exercise-fields';

const row = (order: number, id: string, sets: number, count: number, notes: string | null) => ({
  ...{ exercise_external_id: id, order, sets, reps_or_duration_seconds: count },
  ...{ unit: 'reps' as const, weight_lbs: 0, rest_seconds: 75, superset_group_id: null, notes },
  alternative_external_ids: [],
});
/** A day of the program; the count of the work sets goes up from week to week. */
const day = (count: number): AssignmentExerciseRow[] => [
  row(1, 'cat-cow', 1, 4, 'WARM-UP'),
  row(2, 'back-squat', 1, 3, 'WARM-UP'),
  row(3, 'back-squat', 2, count, 'WORK'),
  row(4, 'romanian-deadlift', 2, count, 'WORK'),
];
const text = (rows: readonly AssignmentExerciseRow[]) =>
  rows.map((r) => `${r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds}`);
const state = (rows: AssignmentExerciseRow[]) => ({ rows, note: null, edits: null, roman: [] });
const change = { id: 'key', by: 'coach', at: '2026-10-14T18:00:00.000Z', note: null };

/** One save as saveDay does it: the edited day and the later ones after it. */
function save(
  edited: AssignmentExerciseRow[],
  later: AssignmentExerciseRow[][],
  over: Record<number, Partial<PlanDayRowDto>>,
) {
  const sent = edited.map((r) => ({ from: r.order, ...over[r.order] })) as PlanDayRowDto[];
  const list = placedRows(edited, sent) as PlacedRow[];
  const carry = changeFor(edited, list);
  const numbered = (rows: AssignmentExerciseRow[], next: PlacedRow[] | null) =>
    (next && withNewNumbers(state(rows), next, change)?.rows) ?? rows;
  return {
    edited: numbered(edited, aloneIsNormal(list)),
    later: later.map((rows) => numbered(rows, carry(rows))),
  };
}

it('B1: the work squat swapped for a leg press on every later day, and back again: the work sets are back on every one', () => {
  const press = save(day(6), [day(6), day(7), day(8)], {
    3: { exercise_external_id: 'leg-press' },
  });
  expect(press.later.map(text)).toEqual(
    [6, 7, 8].map((n) => [
      ...['cat-cow 1x4', 'back-squat 1x3'],
      ...[`leg-press 2x${n}`, `romanian-deadlift 2x${n}`],
    ]),
  );
  const at = press.edited[2].order;
  const back = save(press.edited, press.later, {
    [at]: { exercise_external_id: 'back-squat', weight_lbs: 0, notes: 'WORK' },
  });
  expect(text(back.edited)).toEqual(text(day(6)));
  expect(back.later.map(text)).toEqual([6, 7, 8].map((n) => text(day(n))));
});

it('B1: a later day that is the very same as the edited one gets what that one gets, also with an exercise twice', () => {
  const out = save(day(6), [day(6)], { 4: { exercise_external_id: 'cat-cow' } });
  expect(text(out.edited)).toEqual([
    'cat-cow 1x4',
    'back-squat 1x3',
    'back-squat 2x6',
    'cat-cow 2x6',
  ]);
  expect(out.later.map(text)).toEqual([text(out.edited)]);
});

it('holds today, and has to go on: where this day has it once, the old one goes off and none stands twice', () => {
  const edited = [row(1, 'back-squat', 3, 10, null), row(2, 'push-up', 3, 10, null)];
  const later = [row(1, 'leg-press', 4, 8, null), row(2, 'back-squat', 3, 10, null)];
  const out = save(edited, [later], { 1: { exercise_external_id: 'leg-press' } });
  expect(out.later.map(text)).toEqual([['leg-press 4x8']]);
});
