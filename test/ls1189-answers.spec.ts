/** Review seat, throwaway, lane only: the answers the server's own functions build, for the phone's tests. */
import { coachChanges, placedRows, withNewNote, withNewNumbers, type PlanDayState } from '../src/workout-builder/plan-day-edits';

const row = (order: number, id: string, more: Record<string, unknown> = {}) => ({
  order, exercise_external_id: id, sets: 3, reps_or_duration_seconds: 10, unit: 'reps', weight_lbs: null, rest_seconds: null, superset_group_id: null, notes: null, ...more,
});
const GIVEN = [row(1, '9001'), row(2, '9002', { weight_lbs: 95, rest_seconds: 90 }), row(3, '9003', { superset_group_id: 'g' }), row(4, '9004', { superset_group_id: 'g' }), row(5, '9006')];
const start = (): PlanDayState => ({ rows: GIVEN as never, note: null, edits: null, roman: [] });
const at = '2026-11-24T10:00:00.000Z';
const save = (day: PlanDayState, by: string, note: string | null, list: Array<Record<string, unknown>>): PlanDayState => {
  const next = withNewNumbers(day, placedRows(day.rows, list as never)!, { id: `c${Math.random()}`, by, at, note })!;
  return { ...day, rows: next.rows, note, edits: next.edits };
};
const keep = (day: PlanDayState) => day.rows.map((r) => ({ from: r.order }) as Record<string, unknown>);
const answer = (day: PlanDayState) => ({ exercises: day.rows, client_note: day.note, roman_adjusted_sets: day.roman, coach_changes: coachChanges(day.rows, day.edits, day.roman) });

it('prints', () => {
  const said: Record<string, unknown> = {};
  let day = start();
  said.untouched = answer(day);
  // 3 x 10 to 3 x 8, a swap in the superset, glute bridge added, deadlift out, a note.
  day = save(day, 'sam', 'Go slow.', [{ from: 1, reps_or_duration_seconds: 8 }, { from: 2, rest_seconds: 0 }, { from: 3 }, { from: 4, exercise_external_id: '9007' }, { from: null, exercise_external_id: '9005', sets: 3, reps_or_duration_seconds: 12, unit: 'reps' }]);
  said.all = answer(day);
  // Everything put back but the note.
  const back = save(day, 'sam', 'Go slow.', [{ from: day.rows[0].order, reps_or_duration_seconds: 10 }, { from: day.rows[1].order, rest_seconds: 90 }, { from: day.rows[2].order }, { from: day.rows[3].order, exercise_external_id: '9004' }]);
  said.back = answer(back);
  // The squat alone is changed by Sam, then its note by Alex.
  let two = save(start(), 'sam', null, [{ from: 1, sets: 4 }, ...keep(start()).slice(1)]);
  two = save(two, 'alex', null, [{ from: two.rows[0].order, notes: 'Pause at the bottom.' }, ...keep(two).slice(1)]);
  said.two = answer(two);
  // Roman takes a set, then only a note is written.
  const roman = [{ order: 1, sets: 2, sets_before: 3, client_reason: 'Easy week.' }];
  const r: PlanDayState = { ...start(), rows: GIVEN.map((x) => (x.order === 1 ? { ...x, sets: 2 } : x)) as never, roman };
  said.roman = answer(r);
  said.romanNote = answer({ ...r, note: 'Go slow.', edits: withNewNote(r, { id: 'n', by: 'alex', at, note: 'Go slow.' }) });
  // The coach asks 4 sets of the squat; then Roman's count takes it back to the 3 it was first given with.
  const four = save(start(), 'sam', null, [{ from: 1, sets: 4 }, ...keep(start()).slice(1)]);
  const n = four.rows[0].order;
  said.romanBack = answer({ ...four, rows: four.rows.map((x) => (x.order === n ? { ...x, sets: 3 } : x)), roman: [{ order: n, sets: 3, sets_before: 4, client_reason: 'Easy week.' }] });
  process.stdout.write(`\nLSJSON ${JSON.stringify(said)}\n`);
});
