/**
 * PLAN-DAYS-LATER-BE: how one change of a day lands on a later day, as plain functions without a database. A day is written
 * as the coach reads it: 'squat 5x8 /120 @80 "Deep" (g)' is five sets of 8 reps (30s: seconds), 2:00 rest, 80 lb, a note and
 * superset g; what is left out is 3x10, 1:30 rest and none of the others.
 */
// Loaded inside each case, so that a missing function fails the case that needs it.
const edits = () => jest.requireActual('../src/workout-builder/plan-day-edits');
const lib = () => jest.requireActual('../src/workout-builder/plan-day-later');

const LISTED: Record<string, string> = { squat: 'seed:legs-001', front: 'seed:legs-002' };
type Row = Record<string, any> & { order: number };
const FORM =
  /^(\S+)(?: (\d+)x(\d+)(s?))?(?: \/(\d+))?(?: @([\d.]+))?(?: "([^"]*)")?(?: \((\w)\))?$/;
const day = (...rows: string[]): Row[] =>
  rows.map((text, i) => {
    const [, id, sets, count, seconds, rest, weight, notes, group] = FORM.exec(text)!;
    return {
      ...{ exercise_external_id: LISTED[id] ?? id, order: i + 1, sets: Number(sets ?? 3) },
      ...{ reps_or_duration_seconds: Number(count ?? 10), unit: seconds ? 'seconds' : 'reps' },
      ...{ rest_seconds: Number(rest ?? 90), weight_lbs: weight ? Number(weight) : null },
      ...{ notes: notes ?? null, superset_group_id: group ?? null },
      alternative_external_ids: ['choice'],
    };
  });
const text = (r: Row) =>
  [
    Object.keys(LISTED).find((name) => LISTED[name] === r.exercise_external_id) ??
      r.exercise_external_id,
    `${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}`,
    r.rest_seconds === 90 ? null : `/${r.rest_seconds}`,
    r.weight_lbs === null ? null : `@${r.weight_lbs}`,
    r.notes === null ? null : `"${r.notes}"`,
    r.superset_group_id === null ? null : `(${r.superset_group_id})`,
  ]
    .filter((part) => part !== null)
    .join(' ');
/** The coach's list put on `here`, as the save does it, and carried to `there`: the later day after it, or null: it stays. */
const carried = (here: Row[], list: object[], there: Row[]): Row[] | null =>
  lib().changeFor(here, edits().placedRows(here, list))(there);
const lands = (here: string[], list: object[], ...days: string[][]) =>
  days.map((there) => carried(day(...here), list, day(...there))?.map(text) ?? 'stays');
const id = (name: string) => ({ exercise_external_id: LISTED[name] ?? name });
const add = (name: string, over: object = {}) => ({
  ...{ ...id(name), sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 90 },
  ...over,
});

describe('which exercise of the later day a change is for', () => {
  it('an old and a new id are one exercise, and the later day keeps its own id', () => {
    const list = [{ from: 1, sets: 4 }];
    expect(lands(['squat'], list, ['back-squat', 'press'])).toEqual([
      ['back-squat 4x10', 'press 3x10'],
    ]);
    expect(lands(['back-squat'], list, ['press', 'squat'])).toEqual([['press 3x10', 'squat 4x10']]);
  });

  it('twice in a workout: the first stands for the first and the second for the second; one more is on its own', () => {
    const twice = ['squat 2x10', 'press', 'squat 2x10'];
    const second = [{ from: 1 }, { from: 2 }, { from: 3, sets: 5 }];
    const [same, once, thrice] = [
      twice,
      ['squat 2x10'],
      ['squat 2x10', 'squat 2x10', 'squat 2x10'],
    ];
    expect(lands(twice, second, same, once, thrice)).toEqual([
      ['squat 2x10', 'press 3x10', 'squat 5x10'],
      'stays',
      ['squat 2x10', 'squat 5x10', 'squat 2x10'],
    ]);
    const swap = [{ from: 1 }, { from: 2 }, { from: 3, ...id('front') }];
    expect(lands(twice, swap, same, once, thrice)).toEqual([
      ['squat 2x10', 'press 3x10', 'front 2x10'],
      'stays',
      ['squat 2x10', 'front 2x10', 'squat 2x10'],
    ]);
    expect(lands(['squat 2x10'], [{ from: 1, sets: 5 }], same)).toEqual([
      ['squat 5x10', 'press 3x10', 'squat 2x10'],
    ]);
  });

  it('every one of them swapped or taken off here: every one there too, and more there follow the last one here', () => {
    const one = [{ from: 1, ...id('front'), sets: 4 }];
    expect(lands(['squat'], one, ['squat', 'press', 'squat 5x5'])).toEqual([
      ['front 4x10', 'press 3x10', 'front 5x5'],
    ]);
    const [here, thrice] = [
      ['squat', 'squat', 'press'],
      ['squat', 'squat', 'squat', 'press'],
    ];
    const each = [{ from: 1, ...id('front') }, { from: 2, ...id('lunge') }, { from: 3 }];
    expect(lands(here, each, ['squat'], thrice)).toEqual([
      ['front 3x10'],
      ['front 3x10', 'lunge 3x10', 'lunge 3x10', 'press 3x10'],
    ]);
    expect(lands(here, [{ from: 1, ...id('front') }, { from: 3 }], ['squat'], thrice)).toEqual([
      ['front 3x10'],
      ['front 3x10', 'press 3x10'],
    ]);
    expect(lands(here, [{ from: 3 }], thrice, ['press'])).toEqual([['press 3x10'], 'stays']);
    expect(lands(here, [{ from: 1 }, { from: 3 }], thrice)).toEqual([
      ['squat 3x10', 'squat 3x10', 'press 3x10'],
    ]);
  });
});

describe('a swap', () => {
  const here = ['squat 3x10 @60 "Slow"', 'press'];

  it('happens where the exercise stands: its own sets, count, unit, rest and superset stay, the rest goes', () => {
    const own = ['press', 'squat 5x30s /120 @80 "Deep" (g)', 'row 5x5 (g)'];
    const rows = carried(day(...here), [{ from: 1, ...id('front') }, { from: 2 }], day(...own))!;
    expect(rows.map(text)).toEqual(['press 3x10', 'front 5x30s /120 (g)', 'row 5x5 (g)']);
    expect(rows.map((r) => r.alternative_external_ids)).toEqual([['choice'], [], ['choice']]);
    const noted = [{ from: 1, ...id('front'), notes: 'Light' }, { from: 2 }];
    expect(lands(here, noted, own)).toEqual([
      ['press 3x10', 'front 5x30s /120 "Light" (g)', 'row 5x5 (g)'],
    ]);
  });

  it('with new numbers: they come where the later day had the old ones, the weight always: it is of the new one', () => {
    const list = [
      {
        from: 1,
        ...id('front'),
        sets: 4,
        reps_or_duration_seconds: 6,
        rest_seconds: 60,
        weight_lbs: 95,
      },
      { from: 2 },
    ];
    expect(lands(here, list, here, ['squat 5x8 /120 @80'], ['squat 3x8 @60'])).toEqual([
      ['front 4x6 /60 @95', 'press 3x10'],
      ['front 5x8 /120 @95'],
      ['front 4x8 /60 @95'],
    ]);
  });

  it('from reps to seconds, or back: count and unit come along, its own sets and rest stay', () => {
    const sit = [{ from: 1, ...id('sit'), reps_or_duration_seconds: 30, unit: 'seconds' }];
    const weeks = [['squat 2x8'], ['squat 2x9'], ['squat 3x10 /120 @60'], ['squat 2x20s']];
    expect(lands(['squat 2x8'], sit, ...weeks)).toEqual([
      ...[['sit 2x30s'], ['sit 2x30s'], ['sit 3x30s /120'], ['sit 2x30s']],
    ]);
    const curl = [{ from: 1, ...id('curl'), reps_or_duration_seconds: 12, unit: 'reps' }];
    expect(lands(['plank 3x45s'], curl, ['plank 4x60s /30'])).toEqual([['curl 4x12 /30']]);
  });

  it('for an exercise that stands there already: the old one goes where the new one would stand more often than here', () => {
    const list = [{ from: 1, ...id('front') }, { from: 2 }];
    expect(lands(here, list, ['squat 5x5', 'front 4x8'], ['front 4x8', 'press', 'squat'])).toEqual([
      ['front 4x8'],
      ['front 4x8', 'press 3x10'],
    ]);
    const both = [
      { from: 1, ...id('front') },
      { from: 2, ...id('front') },
    ];
    const own = ['press', 'row', 'squat'];
    expect(lands(here, both, own, ['front 4x8', ...own], ['front', 'front', ...own])).toEqual([
      ['front 3x10', 'row 3x10', 'front 3x10'],
      ['front 4x8', 'front 3x10', 'row 3x10'],
      ['front 3x10', 'front 3x10', 'row 3x10'],
    ]);
    // Three of the old one before, three of the new one after.
    const three = ['squat', 'squat', 'press', 'squat'];
    expect(lands(here, both, three)).toEqual([['front 3x10', 'front 3x10', 'front 3x10']]);
  });
});

it.each<[string, object, string, string, string]>([
  ['sets', { sets: 4 }, 'squat 4x8 "Up"', 'squat 3x8 "Up"', 'squat 5x10'],
  ['the count', { reps_or_duration_seconds: 8 }, 'squat 4x8', 'squat 4x10', 'squat 3x12'],
  [
    'the count and its unit',
    { reps_or_duration_seconds: 30, unit: 'seconds' },
    'squat 4x30s',
    'squat 4x10',
    'squat 3x10s',
  ],
  ['the rest', { rest_seconds: 60 }, 'squat 4x8 /60', 'squat 4x8', 'squat 3x10 /120'],
  ['a weight', { weight_lbs: 187.5 }, 'squat 3x8 @187.5', 'squat 3x8', 'squat 3x10 @80'],
  ['the note', { notes: 'Deep' }, 'squat 3x8 "Deep"', 'squat 3x8 " "', 'squat 3x10 "Slow"'],
])('%s: only where the later day had the old value', (_what, change, after, before, own) => {
  expect(lands(['squat'], [{ from: 1, ...change }], [before], [own])).toEqual([[after], 'stays']);
});

it('a program that builds from 8 to 10 reps: new sets leave the reps alone', () => {
  const weeks = [['squat 3x8'], ['squat 3x9'], ['squat 3x10'], ['squat 2x6']];
  expect(lands(['squat 3x8'], [{ from: 1, sets: 4 }], ...weeks)).toEqual([
    ...[['squat 4x8'], ['squat 4x9'], ['squat 4x10']],
    'stays',
  ]);
});

it('the rounds of a superset: all its rows or none, and only when every one of them had the old number', () => {
  const pair = [
    { from: 1, sets: 4 },
    { from: 2, sets: 4 },
  ];
  const [here, longer] = [
    ['squat (g)', 'press (g)'],
    ['squat (h)', 'press (h)', 'row (h)', 'dip'],
  ];
  expect(lands(here, pair, longer, ['squat (h)', 'row 5x10 (h)', 'press'])).toEqual([
    ['squat 4x10 (h)', 'press 4x10 (h)', 'row 4x10 (h)', 'dip 3x10'],
    ['squat 3x10 (h)', 'row 5x10 (h)', 'press 4x10'],
  ]);
  // Two numbers here, one superset there: it cannot have both, so it keeps its own.
  const two = [
    { from: 1, sets: 4 },
    { from: 2, sets: 5 },
  ];
  expect(lands(['squat', 'press'], two, longer, ['press', 'squat'])).toEqual([
    'stays',
    ['press 5x10', 'squat 4x10'],
  ]);
});

it('a removal: where the exercise stands; its neighbour in a superset of two is a normal one; never an empty day', () => {
  const list = [{ from: 2, sets: 4 }];
  const days = [
    ['dip', 'press', 'squat'],
    ['squat (h)', 'press (h)'],
    ['squat'],
    ['squat', 'squat'],
  ];
  expect(lands(['squat', 'press'], list, ...days)).toEqual([
    ...[['dip 3x10', 'press 4x10'], ['press 4x10']],
    ...['stays', 'stays'],
  ]);
});

describe('an added exercise', () => {
  it('stands behind the exercise it stands behind here, or first, or at the end when that one is missing', () => {
    const [here, own] = [
      ['squat', 'press'],
      ['dip', 'squat 5x5', 'row'],
    ];
    const more = add('curl', { sets: 2, weight_lbs: 20, notes: 'Easy' });
    const curl = 'curl 2x10 @20 "Easy"';
    expect(lands(here, [more, { from: 1 }, { from: 2 }], own)).toEqual([
      [curl, 'dip 3x10', 'squat 5x5', 'row 3x10'],
    ]);
    expect(lands(here, [{ from: 1 }, more, add('plank'), { from: 2 }], own)).toEqual([
      ['dip 3x10', 'squat 5x5', curl, 'plank 3x10', 'row 3x10'],
    ]);
    expect(lands(here, [{ from: 1 }, { from: 2 }, more], own)).toEqual([
      ['dip 3x10', 'squat 5x5', 'row 3x10', curl],
    ]);
    // Behind the second of two, and at the end where there is no second one.
    const twice = ['squat', 'press', 'squat'];
    const behind = [{ from: 1 }, { from: 2 }, { from: 3 }, more];
    expect(lands(twice, behind, [...twice, 'row'], ['squat', 'row'])).toEqual([
      ['squat 3x10', 'press 3x10', 'squat 3x10', curl, 'row 3x10'],
      ['squat 3x10', 'row 3x10', curl],
    ]);
    // Behind one that the same save swapped, also where the new one stood already.
    const swap = [{ from: 1, ...id('front') }, more, { from: 2 }];
    expect(lands(here, swap, own, ['front', 'dip', 'squat'])).toEqual([
      ['dip 3x10', 'front 5x5', curl, 'row 3x10'],
      ['front 3x10', curl, 'dip 3x10'],
    ]);
  });

  it('never inside a superset: behind its last row, where the superset stays whole', () => {
    const list = [{ from: 1 }, add('curl'), { from: 2 }];
    expect(lands(['squat', 'press'], list, ['squat (g)', 'press (g)', 'row'])).toEqual([
      ['squat 3x10 (g)', 'press 3x10 (g)', 'curl 3x10', 'row 3x10'],
    ]);
  });

  it('no more often than on this day, what stands there first; the next one stands behind it there', () => {
    const list = [{ from: 1 }, add('front'), add('curl')];
    expect(lands(['squat'], list.slice(0, 2), ['front 5x5', 'squat'])).toEqual(['stays']);
    expect(lands(['squat'], list, ['front 5x5', 'squat'])).toEqual([
      ['front 5x5', 'curl 3x10', 'squat 3x10'],
    ]);
    // Two are added here and one of them stands there: one more comes.
    const both = [{ from: 1 }, add('front', { sets: 1 }), add('front')];
    const days = [['front 5x5', 'squat'], ['front', 'front', 'squat'], ['squat']];
    expect(lands(['squat'], both, ...days)).toEqual([
      ['front 5x5', 'squat 3x10', 'front 1x10'],
      'stays',
      ['squat 3x10', 'front 1x10', 'front 3x10'],
    ]);
  });

  it('a second, lighter one of an exercise that stands here comes along, and the next one stands behind it', () => {
    const here = ['squat 4x5 @100', 'press'];
    const light = add('back-squat', { sets: 2, reps_or_duration_seconds: 12, weight_lbs: 60 });
    const last = [{ from: 1 }, { from: 2 }, light];
    const days = [
      ['squat 4x6 @105', 'press', 'dip'],
      ['squat 5x5', 'press', 'squat 1x3'],
      ['press'],
    ];
    expect(lands(here, last, here, ...days)).toEqual([
      ['squat 4x5 @100', 'press 3x10', 'back-squat 2x12 @60'],
      ['squat 4x6 @105', 'press 3x10', 'back-squat 2x12 @60', 'dip 3x10'],
      'stays',
      ['press 3x10', 'back-squat 2x12 @60'],
    ]);
    const next = [{ from: 1 }, light, add('curl'), { from: 2 }];
    expect(lands(here, next, here)).toEqual([
      ['squat 4x5 @100', 'back-squat 2x12 @60', 'curl 3x10', 'press 3x10'],
    ]);
    // One that a swap here brought counts too: the squat that stands there, and one more.
    const swap = [{ from: 1 }, { from: 2, ...id('squat') }, light];
    expect(lands(here, swap, ['squat 4x5', 'press'], ['squat 4x5', 'squat 1x3', 'press'])).toEqual([
      ['squat 4x5', 'squat 3x10', 'back-squat 2x12 @60'],
      ['squat 4x5', 'squat 1x3', 'squat 3x10'],
    ]);
  });
});

describe('taken off and added again in the same save: the same exercise, moved', () => {
  const here = ['squat 4x7 @165 "Slow"', 'press', 'row'];

  it('just as it was: nothing goes on', () => {
    const over = { sets: 4, reps_or_duration_seconds: 7, weight_lbs: 165, notes: 'Slow' };
    const list = [add('squat', over), { from: 2 }, { from: 3 }];
    const days = [['squat 4x9 @175', 'press', 'row'], ['press', 'squat 4x7'], ['press']];
    expect(lands(here, list, here, ...days)).toEqual(['stays', 'stays', 'stays', 'stays']);
  });

  it('in another place with other numbers: each lands where it fits, and none is added', () => {
    const list = [{ from: 2 }, { from: 3 }, add('squat')];
    const days = [['squat 4x9 @175 "Slow"', 'press', 'row'], ['row', 'squat 3x7 /120'], ['press']];
    expect(lands(here, list, here, ...days)).toEqual([
      ['press 3x10', 'row 3x10', 'squat 3x10'],
      ['press 3x10', 'row 3x10', 'squat 3x9 @175'],
      ['row 3x10', 'squat 3x10 /120'],
      'stays',
    ]);
    // An added one stands behind it, wherever it stands there.
    const own = ['squat 5x5', 'dip'];
    expect(lands(here, [...list, add('curl')], own)).toEqual([
      ['squat 5x5', 'curl 3x10', 'dip 3x10'],
    ]);
  });

  it('one of two: the other stays the other, and one more is an added one', () => {
    const [twice, later] = [
      ['squat 1x3', 'press', 'squat 2x6'],
      ['squat 1x3', 'press', 'squat 2x8'],
    ];
    const light = add('squat', { sets: 1, reps_or_duration_seconds: 3 });
    expect(lands(twice, [{ from: 2 }, { from: 3 }, light], later)).toEqual([
      ['press 3x10', 'squat 2x8', 'squat 1x3'],
    ]);
    expect(lands(twice, [light, { from: 2 }, { from: 3 }, light], later)).toEqual([
      ['squat 1x3', 'press 3x10', 'squat 2x8', 'squat 1x3'],
    ]);
  });
});

it('a new order: only on a day that had the same exercises in the same old order; the rest of the change lands', () => {
  const list = [{ from: 3 }, { from: 1, sets: 4 }, add('curl'), { from: 2 }];
  const here = ['squat', 'press', 'row'];
  const same = ['back-squat 5x5', 'press (g)', 'row (g)'];
  expect(lands(here, list, same, ['press', 'squat', 'row'])).toEqual([
    ['row 3x10', 'back-squat 5x5', 'curl 3x10', 'press 3x10'],
    ['press 3x10', 'squat 4x10', 'curl 3x10', 'row 3x10'],
  ]);
  const order = [{ from: 2 }, { from: 1 }, { from: 3 }];
  const others = [
    ['squat', 'press'],
    [...here, 'dip'],
    ['squat', 'row', 'press'],
  ];
  expect(lands(here, order, here, ...others)).toEqual([
    ['press 3x10', 'squat 3x10', 'row 3x10'],
    ...['stays', 'stays', 'stays'],
  ]);
});

it('two changes in one save: each lands where it fits', () => {
  const list = [{ from: 1, ...id('front'), sets: 4 }, { from: 3, rest_seconds: 60 }, add('curl')];
  const days = [['squat', 'press', 'row'], ['row /120', 'squat 5x5'], ['press'], ['dip']];
  expect(lands(['squat', 'press', 'row'], list, ...days)).toEqual([
    ['front 4x10', 'row 3x10 /60', 'curl 3x10'],
    ['row 3x10 /120', 'curl 3x10', 'front 5x5'],
    ['curl 3x10'],
    ['dip 3x10', 'curl 3x10'],
  ]);
});

it.each([3, 11, 2026])('random days, seed %i: new numbers, no more often than here', (seed) => {
  let last = seed;
  const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
  const pick = <X>(...from: X[]): X => from[Math.floor(r() * from.length)];
  const name = () => pick('squat', 'back-squat', 'front', 'press', 'row', 'dip', 'curl');
  const fields = () => ({
    ...(r() < 0.3 ? { sets: pick(3, 4, 5) } : {}),
    ...(r() < 0.3 ? { reps_or_duration_seconds: pick(8, 10), unit: pick('reps', 'seconds') } : {}),
    ...(r() < 0.3 ? { weight_lbs: pick(null, 60), notes: pick(null, 'Slow') } : {}),
  });
  const random = () =>
    day(
      ...Array.from(
        { length: 1 + Math.floor(r() * 6) },
        () => `${name()} ${pick(3, 4)}x${pick(8, 10)}`,
      ),
    ).map((row, i) => ({ ...row, superset_group_id: r() < 0.3 ? 'ghi'[i >> 1] : null }));
  const keys = (rows: Row[]) => rows.map((row) => edits().keyOf(row.exercise_external_id));
  const times = (rows: Row[], key: string) => keys(rows).filter((other) => other === key).length;
  const seen = { changed: 0, stayed: 0, twice: 0 };
  for (let n = 0; n < 1500; n++) {
    const [here, there] = [random(), random()];
    const list: any[] = here
      .filter(() => r() > 0.2)
      .map((row) => ({ from: row.order, ...fields(), ...(r() < 0.25 ? id(name()) : {}) }));
    if (list.length === 0 || r() < 0.3) list.splice(pick(0, 1, 9), 0, add(name()));
    if (r() < 0.3) list.push(...list.splice(0, 1));
    const rows = carried(here, list, there);
    if (!rows) seen.stayed++;
    else {
      seen.changed++;
      const change = { id: 'c', by: 'k', at: 'now', note: null };
      const state = { rows: there, note: null, edits: null, roman: [] };
      const next = edits().withNewNumbers(state, rows, change);
      expect(next.rows.map((row: Row) => row.order)).toEqual(
        rows.map((_, i) => there.length + 1 + i),
      );
      expect(rows.length).toBeGreaterThan(0);
      // No exercise stands more often than on this day after the save, unless it, or the one it stands for, did so before.
      const after: any[] = edits().placedRows(here, list);
      for (const key of keys(rows)) {
        const stoodFor = here.filter((row) =>
          keys(after.filter((p) => p.from === row.order)).includes(key),
        );
        const before = [key, ...keys(stoodFor)].map((one) => times(there, one));
        expect([n, times(rows, key) <= Math.max(times(after, key), ...before)]).toEqual([n, true]);
      }
    }
    // A later day that is this very day reads as this day does, also with an exercise twice.
    const twin = here.map((row) => ({ ...row, superset_group_id: null }));
    const placed: any[] = edits().placedRows(twin, list);
    const read = (all: any[]) =>
      all.map((row, i) => text({ ...row, exercise_external_id: keys(all)[i] }));
    expect([n, read(carried(twin, list, twin) ?? twin)]).toEqual([n, read(placed)]);
    if (keys(placed).some((key) => times(placed, key) > 1)) seen.twice++;
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(100);
});
