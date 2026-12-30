/**
 * PLAN-DAYS-LATER-BE, LS lens round 2: a swap that is taken back leaves a later day as it was, also when that day holds
 * the exercise once more than the edited one. The first case is the sign-up program for an experienced client who trains
 * in a gym on five days: the bike stands twice on each strength day and three times on the cardio day.
 */
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { materialiseClientPlans, parseFixture } from '../src/onboarding/consultation-programs';
import {
  aloneIsNormal,
  type PlacedRow,
  placedRows,
  withNewNumbers,
} from '../src/workout-builder/plan-day-edits';
import { changeFor } from '../src/workout-builder/plan-day-later';
import type { PlanDayRowDto } from '../src/workout-builder/plan-days.dto';
import {
  type AssignmentExerciseRow,
  parseAssignmentRows,
} from '../src/workout-builder/plan-exercise-fields';

type Rows = AssignmentExerciseRow[];
const text = (rows: Rows) =>
  rows.map((r) => `${r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds}`);
const state = (rows: Rows) => ({ rows, note: null, edits: null, roman: [] });
const change = { id: 'key', by: 'coach', at: '2026-12-25T18:00:00.000Z', note: null };

/** One save as saveDay does it, with another exercise in one place of the edited day, and the later days after it. */
function swap(edited: Rows, later: Rows[], at: number, over: Partial<PlanDayRowDto>) {
  const sent = edited.map((r, i) => ({ from: r.order, ...(i === at ? over : {}) }));
  const list = placedRows(edited, sent as PlanDayRowDto[]) as PlacedRow[];
  const carry = changeFor(edited, list);
  const numbered = (rows: Rows, next: PlacedRow[] | null) =>
    (next && withNewNumbers(state(rows), next, change)?.rows) ?? rows;
  return {
    edited: numbered(edited, aloneIsNormal(list)),
    later: later.map((rows) => numbered(rows, carry(rows))),
  };
}
/** Swapped on every later day too, and then swapped back the same way. */
function thereAndBack(edited: Rows, later: Rows[], at: number, other: string) {
  const { exercise_external_id, notes } = edited[at];
  const there = swap(edited, later, at, { exercise_external_id: other });
  return swap(there.edited, there.later, at, { exercise_external_id, notes });
}

it.each(['last', 'first'])(
  'B1: the %s bike of a strength day swapped for a rower on all days, and back: each cardio day has its long ride',
  (which) => {
    const seed = join(__dirname, '..', 'seed');
    const file = readdirSync(seed).find((name) => name.endsWith('-programs.v1.json')) as string;
    const fx = parseFixture(readFileSync(join(seed, file), 'utf8'));
    const program = fx.programs.find((p) => p.fixture_key === 'strength-and-balance');
    const days = materialiseClientPlans(
      program?.plans ?? [],
      'strength-and-balance',
      { selected_days: 5, equipment_variant: 'gym', overlay: null },
      fx.materialisation,
    ).map((plan) => parseAssignmentRows(plan.exercises));
    const [edited, ...later] = days;
    const ride = (rows: Rows) => rows.some((r) => r.reps_or_duration_seconds >= 600);
    expect(later.filter(ride)).toHaveLength(4);

    const bike = edited[edited.length - 1].exercise_external_id;
    const at = edited.findIndex((r) => r.exercise_external_id === bike);
    const back = thereAndBack(
      edited,
      later,
      which === 'last' ? edited.length - 1 : at,
      'rowing-machine',
    );
    expect(at).toBeLessThan(edited.length - 1);
    expect(text(back.edited)).toEqual(text(edited));
    expect(back.later.map(text)).toEqual(later.map(text));
  },
);

it('B1: the work squat swapped for a leg press and back: a later day with one more light set keeps its work sets', () => {
  const day = (...sets: [number, number][]): Rows =>
    sets.map(([n, count], i) => ({
      ...{ exercise_external_id: 'back-squat', order: i + 1, sets: n },
      ...{ reps_or_duration_seconds: count, unit: 'reps' as const, weight_lbs: null },
      ...{ rest_seconds: 90, superset_group_id: null, notes: null, alternative_external_ids: [] },
    }));
  const [tuesday, friday] = [day([1, 5], [4, 6]), day([1, 5], [4, 6], [1, 12])];
  const back = thereAndBack(tuesday, [friday], 1, 'leg-press');
  expect(text(back.edited)).toEqual(text(tuesday));
  expect(back.later.map(text)).toEqual([text(friday)]);
});
