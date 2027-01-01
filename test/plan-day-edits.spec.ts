/**
 * PLAN-DAYS: what a coach changed on one client's planned day, as plain functions without a database: the column as it is
 * read, the day as first given, what the coach sees changed, the version text and the new exercise numbers.
 */
import { execFileSync } from 'child_process';
import { Logger } from '@nestjs/common';

// Loaded inside each case, so that a missing function fails the case that needs it.
const lib = () => jest.requireActual('../src/workout-builder/plan-day-edits');

const SQUAT = 'seed:legs-001'; // "back-squat" is the older id of the same exercise
const FRONT = 'seed:legs-002';
const PUSH = 'seed:push-003';
type Row = Record<string, unknown> & { order: number };
const row = (order: number, exercise_external_id: string, over: object = {}): Row => {
  const none = { weight_lbs: null, superset_group_id: null, notes: null };
  const count = { sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 90 };
  return { exercise_external_id, order, ...count, ...none, alternative_external_ids: [], ...over };
};
type Day = { rows: Row[]; note: string | null; edits: any; roman: object[] };
const day = (rows: Row[], roman: object[] = []): Day => ({ rows, note: null, edits: null, roman });
const three = () => day([row(1, SQUAT), row(2, PUSH), row(4, FRONT)]);
/** Rows of the day by their numbers, as the coach's new list has them; `add` is one the coach adds. */
const keep = (d: Day, ...numbers: number[]) =>
  numbers.map((n) => {
    const { order, ...rest } = d.rows.find((r) => r.order === n)!;
    return { ...rest, from: order };
  });
const add = (id: string) => ({ ...row(0, id), from: null });
const change = (n: number, note: string | null) => ({
  id: `c${n}`,
  by: 'coach-1',
  at: 'now',
  note,
});
const save = (d: Day, list: object[], n = 1, note = d.note): Day => {
  const out = lib().withNewNumbers(d, list, change(n, note));
  return { ...d, rows: out.rows, note, edits: out.edits };
};
const seen = (d: Day) => lib().changesOf(d.rows, d.edits, d.roman);
const numbers = (d: Day) => d.rows.map((r) => r.order);
const same = { was: null, added: false };
const was = (then: object) => ({ was: then, added: false });

describe('what the coach sees changed: always against the day as first given', () => {
  it('without a change by the coach it is the day itself; the set counts of Roman are taken back', () => {
    const d = three();
    expect(lib().firstGiven(d.rows, null, [])).toEqual(d.rows);
    expect(seen(d)).toEqual({ rows: [same, same, same], removed: [] });
    const roman = { order: 2, sets: 5, sets_before: 3, client_reason: null };
    const more = day([row(1, SQUAT), row(2, PUSH, { sets: 5 })], [roman]);
    expect(seen(more).rows).toEqual([same, was({ sets: 3 })]);
    expect(seen({ ...more, roman: [{ ...roman, sets_before: null }] }).rows).toEqual([same, same]);
    const none = lib().firstGiven(more.rows, null, [{ ...roman, sets_before: 0 }]);
    expect(none.map((r: Row) => r.sets)).toEqual([3, 0]);
    // The first change of the coach keeps the count from before Roman.
    const after = { ...save(more, keep(more, 1, 2)), roman: [] };
    expect(after.edits.first.map((r: Row) => r.sets)).toEqual([3, 3]);
    expect(seen(after).rows).toEqual([same, was({ sets: 3 })]);
  });

  it('two changes read as one, and a number back where it began reads as none', () => {
    let d = three();
    d = save(d, [{ ...keep(d, 1)[0], sets: 4 }, ...keep(d, 2, 4)], 1);
    d = save(d, [{ ...keep(d, 5)[0], sets: 5, rest_seconds: 120 }, ...keep(d, 6, 7)], 2);
    expect(seen(d).rows).toEqual([was({ sets: 3, rest_seconds: 90 }), same, same]);
    d = save(d, [{ ...keep(d, 8)[0], sets: 3, rest_seconds: 90 }, ...keep(d, 9, 10)], 3);
    expect(seen(d)).toEqual({ rows: [same, same, same], removed: [] });
  });

  it('every field the coach can write is compared; a note without the spaces around it, a blank one as none', () => {
    const d = day([row(1, SQUAT, { notes: 'Slow ' }), row(2, PUSH, { notes: '  ' })]);
    const [a, b] = keep(d, 1, 2);
    const other = { superset_group_id: 'g1', alternative_external_ids: [PUSH] };
    const none = save(d, [
      { ...a, ...other, notes: 'Slow' },
      { ...b, notes: null },
    ]);
    expect(seen(none).rows).toEqual([same, same]);
    const all = { reps_or_duration_seconds: 45, unit: 'seconds', weight_lbs: 20, notes: null };
    const then = { reps_or_duration_seconds: 10, unit: 'reps', weight_lbs: null, notes: 'Slow ' };
    expect(seen(save(d, [{ ...a, ...all }, b])).rows).toEqual([was(then), same]);
  });

  it('a swap names the exercise it was, also after a second swap; an older id of the same exercise is no swap', () => {
    let d = day([row(1, 'back-squat'), row(2, 'my-own-move')]);
    const [squat, own] = keep(d, 1, 2);
    const renamed = save(d, [{ ...squat, exercise_external_id: SQUAT }, own]);
    expect(seen(renamed)).toEqual({ rows: [same, same], removed: [] });
    d = save(d, [{ ...squat, exercise_external_id: FRONT }, own], 1);
    d = save(d, [{ ...keep(d, 3)[0], exercise_external_id: PUSH }, ...keep(d, 4)], 2);
    const swapped = was({ exercise_external_id: 'back-squat' });
    expect(seen(d)).toEqual({ rows: [swapped, same], removed: [] });
    expect([lib().keyOf('back-squat'), lib().keyOf('my-own-move')]).toEqual([SQUAT, 'my-own-move']);
  });

  it('a removal stays named when the same exercise stands in another row or is added again', () => {
    let d = day([row(1, SQUAT), row(2, PUSH), row(3, SQUAT)]);
    d = save(d, keep(d, 1, 2));
    expect(seen(d)).toEqual({ rows: [same, same], removed: [SQUAT] });
    d = save(d, [...keep(d, 5), add(SQUAT)], 2);
    expect(seen(d)).toEqual({ rows: [same, { was: null, added: true }], removed: [SQUAT, SQUAT] });
  });

  it('the same exercise twice: each row keeps its own past when they change places', () => {
    let d = day([row(1, SQUAT, { sets: 2 }), row(2, SQUAT, { sets: 6 })]);
    d = save(d, keep(d, 2, 1));
    expect([d.rows.map((r) => r.sets), seen(d)]).toEqual([
      [6, 2],
      { rows: [same, same], removed: [] },
    ]);
  });
});

describe('the list of the coach on the rows that stand', () => {
  it('an older id of the same exercise is no swap: its weight, note and choices stay', () => {
    const own = { weight_lbs: 60, notes: 'Slow', alternative_external_ids: [PUSH] };
    const rows = [row(1, 'back-squat', own)];
    const [placed] = lib().placedRows(rows, [{ from: 1, exercise_external_id: SQUAT }]);
    expect(placed).toMatchObject({ ...own, exercise_external_id: SQUAT, from: 1 });
    expect(lib().leavesAll(rows, [placed])).toBe(true);
    const [swapped] = lib().placedRows(rows, [{ from: 1, exercise_external_id: FRONT }]);
    expect(lib().leavesAll(rows, [swapped])).toBe(false);
    expect(lib().placedRows(rows, [{ from: 2 }])).toBeNull();
    // The same exercise twice, changed over: each keeps what it was, so it is a change.
    const twice = [row(1, PUSH), row(2, PUSH)];
    const over = lib().placedRows(twice, [{ from: 2 }, { from: 1 }]);
    expect(lib().leavesAll(twice, over)).toBe(false);
  });

  it('a note alone keeps the day as first given, before Roman, and all that was kept', () => {
    const roman = { order: 2, sets: 5, sets_before: 3, client_reason: null };
    const d = day([row(1, SQUAT), row(2, PUSH, { sets: 5 })], [roman]);
    const first = lib().withNewNote(d, change(1, 'Easy'));
    expect(first).toMatchObject({ next: 3, origins: {}, versions: [], note_by: 'coach-1' });
    expect(first.first.map((r: Row) => r.sets)).toEqual([3, 3]);
    const later = save(d, keep(d, 2, 1), 1, 'Easy');
    later.edits.kept_earlier = true;
    const again = lib().withNewNote({ ...later, roman: [] }, change(2, null));
    const last = { change_id: 'c2', exercises: false, note_before: 'Easy' };
    expect(again).toMatchObject({ ...later.edits, note_by: null, last });
    expect([lib().isKnownKey(again, 'c1'), lib().isKnownKey(again, 'c2')]).toEqual([true, true]);
    expect([lib().isKnownKey(again, 'c3'), lib().isKnownKey(null, 'c1')]).toEqual([false, false]);
  });
});

describe('new numbers', () => {
  it('all exercises get new ones in the order of the coach, and origins follow them', () => {
    const d = three();
    const one = save(d, [...keep(d, 4, 1), add(PUSH)], 1);
    expect([numbers(one), one.edits.next, one.edits.first]).toEqual([[5, 6, 7], 8, d.rows]);
    expect(one.edits.origins).toEqual({ 5: 4, 6: 1 });
    const two = save(one, keep(one, 7, 6), 2);
    expect([numbers(two), two.edits.next, two.edits.first]).toEqual([[8, 9], 10, d.rows]);
    expect(two.edits.origins).toEqual({ 5: 4, 6: 1, 9: 1 });
    expect(seen(two).rows).toEqual([{ was: null, added: true }, same]);
  });

  it('no number is used twice, also after the highest one or every exercise was taken away', () => {
    let d = three();
    const used = numbers(d);
    for (const step of [[1, 2], [5], [], null, [8], null]) {
      d = save(d, step ? keep(d, ...step) : [...keep(d, ...numbers(d)), add(FRONT)]);
      used.push(...numbers(d));
    }
    expect(new Set(used).size).toBe(used.length);
    expect([numbers(d), d.edits.next]).toEqual([[10, 11], 12]);
  });

  it('gives no number that a logged set cannot hold, and never one twice', () => {
    for (const top of [2147483647, 2 ** 53, 1.5]) {
      const d = day([row(1, PUSH), row(top, SQUAT)]);
      const out = lib().withNewNumbers(d, keep(d, 1, top), change(1, null));
      const given: number[] = out ? out.rows.map((r: Row) => r.order) : [];
      expect(given.filter((n) => Number.isInteger(n) === false || n > 2147483647)).toEqual([]);
      expect(new Set(given).size).toBe(given.length);
      if (out) expect(lib().readEdits(JSON.parse(JSON.stringify(out.edits)), 'a1')).not.toBeNull();
    }
  });

  it('the day before each change is kept, 30 at most: at 31 the second oldest goes, with its origins', () => {
    let d = save(three(), [{ ...keep(three(), 1)[0], sets: 9 }], 1, 'Easy');
    const by = { by: 'coach-1', at: 'now' };
    const oldest = { change_id: 'c1', ...by, rows: three().rows, note: null, note_by: null };
    expect(d.edits.versions).toEqual([oldest]);
    for (let n = 2; n <= 31; n++) d = save(d, keep(d, d.rows[0].order), n);
    const { versions, origins } = d.edits;
    const left = Array.from({ length: 29 }, (_, i) => `c${i + 3}`);
    expect(versions.map((v: { change_id: string }) => v.change_id)).toEqual(['c1', ...left]);
    expect(versions[0]).toEqual(oldest);
    expect(versions[1]).toMatchObject({ note: 'Easy', note_by: 'coach-1' });
    // Numbers 5 to 35 were given; 5 stood only in the version that went.
    const kept = Array.from({ length: 30 }, (_, i) => [String(i + 6), 1]);
    expect(Object.entries(origins)).toEqual(kept);
    expect(seen(d)).toEqual({ rows: [was({ sets: 3 })], removed: [PUSH, FRONT] });
  });

  it('the latest save: its version text, the note before it, and who wrote the note that stands', () => {
    const d = save({ ...three(), note: 'Old' }, keep(three(), 1), 1, 'New');
    const version = lib().versionText(d.rows, 'New');
    const last = { change_id: 'c1', by: 'coach-1', at: 'now', version, note_before: 'Old' };
    expect(d.edits).toMatchObject({ last: { ...last, exercises: true }, note_by: 'coach-1' });
    const by = { ...change(2, 'New'), by: 'coach-2' };
    expect(lib().withNewNumbers(d, keep(d, 5), by).edits.note_by).toBe('coach-1');
    expect(save(d, keep(d, 5), 3, null).edits.note_by).toBeNull();
    const early = { ...d, edits: { ...d.edits, kept_earlier: true } };
    expect(save(early, []).edits.kept_earlier).toBe(false);
  });

  it('refuses rows that share a number, a number twice in the list, and one that does not stand', () => {
    const d = three();
    const twin = day([row(1, SQUAT), row(1, PUSH)]);
    const refused = (of: Day, list: object[]) => lib().withNewNumbers(of, list, change(1, null));
    expect(refused(twin, [])).toBeNull();
    expect(refused(d, keep(d, 1, 1))).toBeNull();
    expect(refused(d, [{ ...keep(d, 1)[0], from: 3 }])).toBeNull();
    expect(seen(twin)).toEqual({ rows: [same, same], removed: [] });
    const whole = [
      [twin.rows, twin.rows],
      [[...d.rows, 'x'], d.rows],
      ['', []],
      [d.rows, d.rows],
    ];
    expect(whole.map(([a, b]) => lib().isWhole(a, b))).toEqual([false, false, false, true]);
  });
});

it('the version text changes with every field of an exercise and with the note, and with nothing else', () => {
  const { rows } = three();
  const base = lib().versionText(rows, null);
  expect(base).toMatch(/^[0-9a-f]{64}$/);
  const words = { exercise_external_id: 'back-squat', unit: 'seconds', superset_group_id: 'g' };
  const counts = {
    order: 0,
    sets: 4,
    reps_or_duration_seconds: 11,
    weight_lbs: 5,
    rest_seconds: 0,
  };
  const each = Object.entries({
    ...words,
    ...counts,
    notes: 'n',
    alternative_external_ids: [PUSH],
  });
  const [first, ...rest] = rows;
  const texts = each.map(([k, v]) => lib().versionText([{ ...first, [k]: v }, ...rest], null));
  expect(new Set([base, lib().versionText(rows, 'n'), ...texts]).size).toBe(12);
  expect(lib().versionText([...rows].reverse(), null)).toBe(base);
  const old = rows.map(({ alternative_external_ids: _a, unit: _u, ...r }) => r);
  expect(lib().versionText(old, null)).toBe(base);
});

describe('what the client is told a coach changed', () => {
  const told = (d: Day, roman = d.roman) => lib().coachChanges(d.rows, d.edits, roman);
  const by = { by: 'coach-1', note_by: null, removed: [] };

  it('only what differs: a swap, a new set count, an added exercise, one taken out; nothing without a change', () => {
    const d = three();
    expect(told(d, [{ order: 1, sets: 3, sets_before: 5, client_reason: 'Rest' }])).toBeNull();
    const [a, b] = keep(d, 1, 2);
    const next = save(d, [b, { ...a, exercise_external_id: FRONT, sets: 4 }, add(PUSH)]);
    const swap = { order: 6, was: { exercise_external_id: SQUAT, sets: 3 } };
    const rows = [swap, { order: 7, added: true }];
    expect(told(next)).toEqual({ ...by, rows, removed: [FRONT] });
    expect(told(save(d, keep(d, 1, 2)))).toEqual({ ...by, rows: [], removed: [FRONT] });
  });

  it('a change back to the start is nothing; a note alone has its writer and no change of the exercises', () => {
    const d = three();
    const changed = save(d, [{ ...keep(d, 1)[0], sets: 4 }, ...keep(d, 2, 4)]);
    const back = save(changed, [{ ...keep(changed, 5)[0], sets: 3 }, ...keep(changed, 6, 7)], 2);
    expect(told(back)).toBeNull();
    const noted = { ...d, edits: { ...back.edits, versions: [], note_by: 'coach-2' } };
    expect(told(noted)).toEqual({ by: null, note_by: 'coach-2', rows: [], removed: [] });
  });

  it('a set count of Roman, before and after the change of the coach, keeps its reason as long as it stands', () => {
    const count = (order: number, sets: number, sets_before: number, why: string | null) => ({
      ...{ order, sets, sets_before, client_reason: why },
    });
    const roman = [count(1, 4, 3, 'More'), count(2, 2, 3, null)];
    const d = day([row(1, SQUAT, { sets: 4 }), row(2, PUSH, { sets: 2 })], roman);
    const next = save(d, keep(d, 2, 1));
    const reason = { order: 4, was: { sets: 3 }, reason: 'More' };
    expect(told(next)!.rows).toEqual([{ order: 3, was: { sets: 3 } }, reason]);
    const [push, squat] = next.rows;
    const later = { ...next, rows: [push, { ...squat, sets: 5 }] };
    const all = [...roman, count(4, 5, 4, 'Even more')];
    expect(told(later, all)!.rows[1]).toEqual({ ...reason, reason: 'Even more' });
    // The coach writes the first count again: the reason of the later one is not its reason.
    const again = save({ ...later, roman: all }, [{ ...squat, sets: 4, from: 4 }], 2);
    expect(told(again)!.rows).toEqual([{ order: 5, was: { sets: 3 } }]);
    // The earlier version, kept at the finish, has the reason it had.
    expect(told({ ...again, rows: d.rows })!.rows[0]).toEqual({ ...reason, order: 1 });
  });

  it('an earlier version kept at the finish names the coach whose change it was', () => {
    let d = three();
    const stood = [d.rows];
    for (const who of ['coach-1', 'coach-2']) {
      const list = [{ ...keep(d, d.rows[0].order)[0], sets: 9 }];
      d = { ...d, ...lib().withNewNumbers(d, list, { ...change(1, null), by: who }) };
      stood.push(d.rows);
    }
    const by = stood.map((rows) => told({ ...d, rows })?.by);
    expect(by).toEqual([undefined, 'coach-1', 'coach-2']);
  });
});

describe('the column', () => {
  const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  beforeEach(() => warn.mockClear());
  afterAll(() => warn.mockRestore());

  it('what was written is read back whole; none is none, without a word in the log', () => {
    const { edits } = save(three(), keep(three(), 4, 1), 1, 'Easy');
    expect(lib().readEdits(JSON.parse(JSON.stringify(edits)), 'a1')).toEqual(edits);
    expect([lib().readEdits(null, 'a1'), lib().readEdits(undefined, 'a1')]).toEqual([null, null]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a version put back at the finish has no change behind it, and the day still says what it was', () => {
    const d = save(three(), [{ ...keep(three(), 1)[0], sets: 4 }]);
    const stood = { change_id: null, by: null, at: null, rows: d.rows, note: null, note_by: null };
    const column = { ...d.edits, versions: [...d.edits.versions, stood], kept_earlier: true };
    const read = lib().readEdits(JSON.parse(JSON.stringify(column)), 'a1');
    expect(read).toEqual(column);
    expect(seen({ ...d, edits: read }).rows).toEqual([was({ sets: 3 })]);
    expect(warn).not.toHaveBeenCalled();
  });

  it('a damaged one reads as no edits known, and the log names the day only', () => {
    const good = save({ ...three(), note: 'Secret' }, keep(three(), 1)).edits;
    const twin = [row(1, SQUAT), row(1, PUSH)];
    const bad = [
      ...[
        { next: 'Secret' },
        { first: [{ notes: 'Secret' }] },
        { first: twin },
        { last: 'Secret' },
      ],
      ...[{ origins: { 5: 'Secret' } }, { versions: [{ ...good.versions[0], rows: 'Secret' }] }],
      { kept_earlier: undefined },
    ].map((over) => ({ ...good, ...over }));
    for (const column of ['Secret', [], ...bad]) expect(lib().readEdits(column, 'a1')).toBeNull();
    expect(warn).toHaveBeenCalledTimes(9);
    expect(JSON.stringify(warn.mock.calls)).toContain('a1');
    expect(JSON.stringify(warn.mock.calls)).not.toMatch(/Secret|seed:/);
  });

  it('only this feature and the deletion manifest name it, and no read takes the whole copy of a day (the five that are left are shared cards)', () => {
    const files = (re: string) =>
      execFileSync('git', ['grep', '-lE', re, '--', 'src'], { cwd: `${__dirname}/..` })
        .toString()
        .trim()
        .split('\n');
    expect(files('\\bsnapshot: true')).toEqual([
      'src/account-deletion/account-deletion.service.ts',
      'src/data-export/data-export.service.ts',
      'src/messaging/message-actions.service.ts',
      'src/messaging/messaging.service.ts',
      'src/scheduling/time-offer.ts',
    ]);
    expect(files('coach_edits_json')).toEqual([
      'src/account-deletion/account-deletion.manifest.ts',
      'src/workout-builder/plan-day-edits.ts',
      'src/workout-builder/plan-days.service.ts',
      'src/workout-builder/planned-workout-removal.ts',
      'src/workout-builder/trained-version.ts',
      'src/workout-builder/workout-builder.service.ts',
      'src/workout/workout.service.ts',
    ]);
  });
});

describe('PLAN-DAYS-MOVE-BE: what a move leaves in the column', () => {
  const moved = {
    ...{ change_id: 'm1', by: 'kim', at: 'now', from: '2026-10-13', to: '2026-10-15' },
    ids: ['a1', 'a2'],
  };

  it('a column with a move alone holds no edits and is no damage; one with both gives both', () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { readEdits, moveOf, hasEdits } = lib();
    const { edits } = save(three(), keep(three(), 2, 1));
    const both = { ...edits, moved };
    const cases: [unknown, unknown, unknown, boolean][] = [
      [null, null, null, false],
      [undefined, null, null, false],
      [{ moved }, null, moved, false],
      [edits, edits, null, true],
      [both, both, moved, true],
    ];
    for (const [column, holds, move, has] of cases) {
      expect([readEdits(column, 'a1'), moveOf(column), hasEdits(column)]).toEqual([
        holds,
        move,
        has,
      ]);
    }
    expect(warn).not.toHaveBeenCalled();
    for (const damaged of [{ next: 'x', moved }, {}, 5, [moved]]) {
      expect([readEdits(damaged, 'a1'), hasEdits(damaged)]).toEqual([null, true]);
    }
    expect(warn).toHaveBeenCalledTimes(4);
    warn.mockRestore();
  });

  it('a move alone is no edit, but the coach did touch the day', () => {
    const touched = (column: unknown) => lib().touchedByCoach({ coach_edits_json: column });
    const { edits } = save(three(), keep(three(), 2, 1));
    expect([{ moved }, edits, { ...edits, moved }, {}].map(touched)).toEqual(Array(4).fill(true));
    expect([touched(null), lib().touchedByCoach(null)]).toEqual([false, false]);
  });
});

describe('PLAN-DAYS-MOVE-BE: a saved workout as the first state of a new day', () => {
  const by = (note: string | null) => ({ id: 'a1', by: 'kim', at: 'now', note });
  const workout = () => ({ rows: three().rows, note: 'Of the workout' });

  it('as it is there is nothing to keep; a list that changes nothing is the same', () => {
    const { rows, note } = workout();
    const all = keep(three(), 1, 2, 4);
    for (const list of [undefined, all]) {
      expect(lib().firstState(workout(), list, by(note))).toEqual({ rows, edits: null });
    }
  });

  it('with changes nothing is marked, nothing can be taken back, and the numbers are used by no other row', () => {
    const [push, squat] = keep(three(), 2, 1);
    const list = [{ ...push, sets: 5, superset_group_id: 'g' }, add(FRONT), squat];
    const { rows, edits } = lib().firstState(workout(), list, by('Easy'));
    expect(rows.map((r: Row) => [r.order, r.exercise_external_id, r.sets])).toEqual([
      [5, PUSH, 5],
      [6, FRONT, 3],
      [7, SQUAT, 3],
    ]);
    expect(rows[0].superset_group_id).toBeNull(); // alone in it
    const none = { origins: {}, versions: [], last: null, kept_earlier: false };
    expect(edits).toEqual({ next: 8, first: rows, note_by: 'kim', ...none });
    const read = lib().readEdits(JSON.parse(JSON.stringify(edits)), 'a1');
    const d = { rows, note: 'Easy', edits: read, roman: [] };
    expect(seen(d)).toEqual({ rows: [same, same, same], removed: [] });
    expect(lib().takenBack(d, 'a1', by(null))).toBeNull();
    const told = { by: null, note_by: 'kim', rows: [], removed: [] };
    expect(lib().coachChanges(rows, read, [])).toEqual(told);
    // The next change is marked against it.
    const next = save(d, keep(d, 5, 6));
    expect(seen(next)).toEqual({ rows: [same, same], removed: [SQUAT] });
  });

  it('a note alone keeps the numbers; without one nobody has signed it', () => {
    const { rows } = workout();
    for (const [note, note_by] of [
      ['Easy', 'kim'],
      [null, null],
    ] as const) {
      const out = lib().firstState(workout(), undefined, by(note));
      expect(out).toMatchObject({ rows, edits: { first: rows, last: null, note_by } });
    }
  });
});

it('PLAN-DAYS-MOVE-BE: the moment of a day: noon UTC, the plain date where that is the next day', () => {
  const { plannedDay, plannedMoment } = jest.requireActual('../src/workout/planned-day');
  const zones: [string, string][] = [
    ['Pacific/Pago_Pago', 'T12'],
    ['Pacific/Honolulu', 'T12'],
    ['America/New_York', 'T12'],
    ['Asia/Kolkata', 'T12'],
    ['Pacific/Noumea', 'T12'], // 11 hours ahead
    ['Pacific/Fiji', 'T00'],
    ['Pacific/Auckland', 'T00'],
    ['Pacific/Kiritimati', 'T00'],
  ];
  for (const [timeZone, hour] of zones) {
    const local = new Intl.DateTimeFormat('en-CA', { timeZone });
    for (const day of ['2026-10-14', '2026-11-01', '2027-04-04', '2028-02-29']) {
      const at = plannedMoment(day, (moment: Date) => local.format(moment));
      const read = plannedDay(at, (moment: Date) => local.format(moment));
      expect([timeZone, at.toISOString().slice(0, 13), read]).toEqual([timeZone, day + hour, day]);
    }
  }
});
