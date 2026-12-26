/**
 * PLAN-DAYS-UNDO-BE: a change of a client's day taken back, as plain functions without a database: the exercises, the note
 * and who wrote it as they were before, with new numbers; and the days a change is not taken back from.
 */
import type { AssignmentExerciseRow } from '../src/workout-builder/plan-exercise-fields';

// Loaded inside each case, so that a missing function fails the case that needs it.
const lib = () => jest.requireActual('../src/workout-builder/plan-day-edits');

const [SQUAT, FRONT, PUSH] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
type Row = AssignmentExerciseRow;
type Day = { rows: Row[]; note: string | null; edits: any; roman: object[] };
const row = (order: number, exercise_external_id: string, over: Partial<Row> = {}): Row => ({
  ...{ exercise_external_id, order, sets: 3, reps_or_duration_seconds: 10, unit: 'reps' as const },
  ...{ rest_seconds: 90, weight_lbs: null, superset_group_id: null, notes: null },
  ...{ alternative_external_ids: [], ...over },
});
/** The day as given: its own weight, note and swap choice, a superset, and a note that came with the plan. */
const given = (): Day => ({
  rows: [
    row(1, SQUAT, { weight_lbs: 60, notes: 'Slow', alternative_external_ids: [PUSH] }),
    row(2, PUSH, { superset_group_id: 'g' }),
    row(4, FRONT, { superset_group_id: 'g' }),
  ],
  ...{ note: 'From the plan', edits: null, roman: [] },
});
/** The column as it is read back from where it is stored. */
const stored = (edits: object) => lib().readEdits(JSON.parse(JSON.stringify(edits)), 'a1');
const add = (id: string) => ({ exercise_external_id: id, ...{ sets: 2, unit: 'reps' }, reps: 8 });
/** One save as the route does it: `list` in the words of the request (1 is the first exercise that stands), or the note alone. */
const save = (d: Day, key: string, list: any[] | null, note = d.note): Day => {
  const change = { id: key, by: 'kim', at: 'now', note };
  if (!list) return { ...d, note, edits: stored(lib().withNewNote(d, change)) };
  const sent = list.map(({ at, reps, ...r }) => ({
    ...{ ...r, ...(at ? { from: d.rows[at - 1].order } : {}) },
    ...(reps ? { reps_or_duration_seconds: reps } : {}),
  }));
  const next = lib().aloneIsNormal(lib().placedRows(d.rows, sent));
  const { rows, edits } = lib().withNewNumbers(d, next, change);
  return { ...d, rows, note, edits: stored(edits) };
};
const undo = (d: Day, change: string, key = `undo ${change}`): Day | null => {
  const out = lib().takenBack(d, change, { id: key, by: 'sam', at: 'later' });
  return out && { ...d, ...out, edits: stored(out.edits) };
};
const numbers = (d: Day) => d.rows.map((r) => r.order);
const plain = (d: Day) => [d.rows.map(({ order: _order, ...r }) => r), d.note];
/** What the coach and the client read as changed. */
const marks = (d: Day) => {
  const { rows, removed } = lib().changesOf(d.rows, d.edits, d.roman);
  const told = lib().coachChanges(d.rows, d.edits, d.roman);
  return { was: rows.map((r: any) => r.was), added: rows.map((r: any) => r.added), removed, told };
};
const NONE = { was: [null, null, null], added: [false, false, false], removed: [], told: null };

describe('a day taken back to its first state reads as given, for the coach and for the client', () => {
  it.each<[string, any[] | null, string | null]>([
    ['an exercise that was taken off', [{ at: 2 }, { at: 3 }], 'From the plan'],
    ['a note over the one that came with the plan', null, 'Easy'],
    ['a note of the plan that was cleared', null, null],
    ['both together', [{ at: 2 }, { at: 3 }], 'Easy'],
    ['a swap', [{ at: 1, ...add(PUSH) }, { at: 2 }, { at: 3 }], 'From the plan'],
    ['every one but one taken off', [{ at: 3 }], 'From the plan'],
    ['an added exercise', [{ at: 1 }, add(SQUAT), { at: 2 }, { at: 3 }], 'From the plan'],
    ['a new order', [{ at: 3 }, { at: 1 }, { at: 2 }], 'From the plan'],
    [
      'the rounds of a superset',
      [{ at: 1 }, { at: 2, sets: 5 }, { at: 3, sets: 5 }],
      'From the plan',
    ],
    ['a superset that came apart', [{ at: 2 }, { at: 1 }, { at: 3 }], 'From the plan'],
  ])('%s', (_what, list, note) => {
    const changed = save(given(), 'c1', list, note);
    expect(plain(changed)).not.toEqual(plain(given()));
    const back = undo(changed, 'c1')!;
    expect([plain(back), marks(back)]).toEqual([plain(given()), NONE]);
    // A save like any other, with its own key: new numbers for the exercises, and what stood is kept.
    const { last, versions, first, next, note_by } = back.edits;
    const by = { change_id: 'undo c1', by: 'sam', at: 'later' };
    const version = lib().versionText(back.rows, back.note);
    expect(last).toMatchObject({ ...by, version, exercises: list !== null, note_before: note });
    expect([first, note_by]).toEqual([given().rows, null]);
    if (list) {
      const start = changed.edits.next;
      expect([numbers(back), next]).toEqual([[start, start + 1, start + 2], start + 3]);
      expect(versions[1]).toEqual({
        ...by,
        rows: changed.rows,
        note,
        note_by: note === 'Easy' ? 'kim' : null,
      });
    } else expect([numbers(back), versions]).toEqual([[1, 2, 4], []]);
  });
});

it('one by one: each change is taken back to the day before it, and no number is used twice', () => {
  const steps: [any[] | null, string | null][] = [
    [[{ at: 1 }, { at: 3 }], 'From the plan'], // the first exercise of the superset goes off
    [[{ at: 2 }, { at: 1, sets: 5 }, add(PUSH)], 'Easy'],
    [null, 'Hard'],
    [[{ at: 3 }], 'Hard'], // only the added one stays
    [[{ at: 1, ...add(SQUAT) }], null],
  ];
  let d = given();
  const used = numbers(d);
  for (const [i, [list, note]] of steps.entries()) {
    const before = d;
    const changed = save(before, `c${i}`, list, note);
    const back = undo(changed, `c${i}`)!;
    expect([i, plain(back)]).toEqual([i, plain(before)]);
    const { told, ...coach } = marks(back);
    const { told: earlier, ...same } = marks(before);
    expect(coach).toEqual(same);
    const place = ({ rows, ...rest }: any, of: Day) => ({
      ...rest,
      rows: rows.map((r: any) => ({ ...r, order: numbers(of).indexOf(r.order) })),
    });
    const [now, then] = [told && place(told, back), earlier && place(earlier, before)];
    // What is told is the same; whose change gave the exercises is the one who took it back.
    expect(now && { ...now, by: null }).toEqual(then && { ...then, by: null });
    // And of an undo: the change is there again, with the one who wrote its note.
    const again = undo(back, `undo c${i}`, `again c${i}`)!;
    expect([plain(again), again.edits.note_by]).toEqual([plain(changed), changed.edits.note_by]);
    if (list) used.push(...numbers(changed), ...numbers(back), ...numbers(again));
    d = again;
  }
  expect(new Set(used).size).toBe(used.length);
});

it('with 30 versions kept the latest change is still taken back whole', () => {
  let d = given();
  for (let n = 1; n <= 35; n++) d = save(d, `c${n}`, [{ at: 1, sets: n }, { at: 2 }, { at: 3 }]);
  const gone = save(d, 'off', [{ at: 2 }]);
  const back = undo(gone, 'off')!;
  expect([back.edits.versions.length, plain(back)]).toEqual([30, plain(d)]);
  expect(marks(back)).toMatchObject({ was: [{ sets: 3 }, null, null], removed: [] });
});

it('not taken back: another change, a later save, a note or a set count from elsewhere, a version of a finish', () => {
  const d = save(given(), 'c1', [{ at: 1 }, { at: 2 }]);
  const [first, second] = d.rows;
  const { edits } = d;
  const finish = { change_id: null, by: null, at: null, rows: d.rows, note: null, note_by: null };
  const cases: [string, Day, string][] = [
    ['a change nobody knows', d, 'c2'],
    ['no change at all', given(), 'c1'],
    ['a later save', save(d, 'c2', [{ at: 1 }]), 'c1'],
    ['a later note', save(d, 'c2', null, 'Easy'), 'c1'],
    ['a note from elsewhere', { ...d, note: 'New' }, 'c1'],
    ['a set count of Roman', { ...d, rows: [{ ...first, sets: 2 }, second] }, 'c1'],
    ['what stood before it is not kept', { ...d, edits: { ...edits, versions: [finish] } }, 'c1'],
  ];
  for (const [what, day, change] of cases) expect([what, undo(day, change)]).toEqual([what, null]);
  // The version a finish put there stands behind the one of the change, which is still found.
  const kept = { ...d, edits: { ...edits, versions: [...edits.versions, finish] } };
  expect(plain(undo(kept, 'c1')!)).toEqual(plain(given()));
});

it('Roman changed the sets before the coach did: that count stands again, with its reason', () => {
  const roman = [{ order: 1, sets: 2, sets_before: 3, client_reason: 'Rest' }];
  const d = given();
  const eased = { ...d, rows: [{ ...d.rows[0], sets: 2 }, ...d.rows.slice(1)], roman };
  const back = undo(save(eased, 'c1', [{ at: 1, sets: 6 }, { at: 2 }, { at: 3 }]), 'c1')!;
  expect(plain(back)).toEqual(plain(eased));
  expect(marks(back).told.rows).toEqual([{ order: 8, was: { sets: 3 }, reason: 'Rest' }]);
});

it('a column of before, without the writer of the old note, is read and taken back', () => {
  const d = save(given(), 'c1', null, 'Easy');
  const { note_by_before: _none, ...last } = d.edits.last;
  const back = undo({ ...d, edits: stored({ ...d.edits, last }) }, 'c1')!;
  expect([back.note, back.edits.note_by]).toEqual(['From the plan', null]);
});
