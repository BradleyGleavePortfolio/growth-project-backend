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

  it('with new numbers: they come where the later day had the old ones; the weight, given for 6, does not go on 8', () => {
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
      ['front 5x8 /120'],
      ['front 4x8 /60'],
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

  it('what that day had more of it before, when this day had it too, is its own and sends none off', () => {
    // A warm-up swapped for a front squat on every day, and back: the later day has one more light set.
    const back = [{ from: 1, ...id('squat') }, { from: 2 }];
    expect(
      lands(['front 1x5', 'squat 4x6'], back, ['front 1x5', 'squat 4x6', 'squat 1x12']),
    ).toEqual([['squat 1x5', 'squat 4x6', 'squat 1x12']]);
    const [swap, days] = [
      [{ from: 1 }, { from: 2, ...id('front') }],
      [
        ['front', 'front', 'squat'],
        ['front', 'squat', 'squat'],
      ],
    ];
    expect(lands(['front', 'squat'], swap, ...days)).toEqual([
      ['front 3x10', 'front 3x10', 'front 3x10'],
      ['front 3x10', 'front 3x10'],
    ]);
    // Fewer of it there than here is no reason to send one off.
    const third = [{ from: 1 }, { from: 2 }, { from: 3, ...id('front') }];
    expect(lands(['front', 'front', 'squat'], third, days[1])).toEqual([
      ['front 3x10', 'front 3x10', 'front 3x10'],
    ]);
  });
});

describe('swapped by hand and back again: a later day gets its own first weight, never the one of this day', () => {
  const press = { from: 1, ...id('leg-press') };
  /** The first save, squat to leg press, then `list` on the day it left; the later days start as given. */
  const back = (first: object, list: object, ...days: string[][]) => {
    const { withNewNumbers, placedRows, aloneIsNormal } = edits();
    const saved = (rows: Row[], next: Row[] | null) =>
      next &&
      withNewNumbers({ rows, note: null, edits: null, roman: [] }, aloneIsNormal(next), {
        id: 'c',
        by: 'k',
        at: 'now',
        note: null,
      });
    const here = day('squat 4x8 @155');
    const once = [{ ...press, ...first }];
    const now = saved(here, placedRows(here, once))!;
    return days.map((there) => {
      const stands = saved(day(...there), carried(here, once, day(...there)))!;
      const sent = [{ from: now.rows[0].order, ...id('squat'), weight_lbs: 155, ...list }];
      const carry = lib().changeFor(now.rows, placedRows(now.rows, sent));
      return carry(stands.rows, stands.edits)?.map(text) ?? 'stays';
    });
  };
  const days = [
    ['squat 4x8 @155'],
    ['squat 3x10 @95'],
    ['squat 1x5 @45', 'squat 4x8 @160'],
    ['squat 4x8'],
  ];
  const asGiven = [
    ['squat 4x8 @155'],
    ['squat 3x10 @95'],
    ['squat 1x5 @45', 'squat 4x8 @160'],
    ['squat 4x8'],
  ];

  it('without a weight in between, and with one', () => {
    expect(back({}, {}, ...days)).toEqual(asGiven);
    expect(back({ weight_lbs: 300 }, {}, ...days)).toEqual(asGiven);
  });

  it('only where it fits the count, and only for the exercise the day was first given', () => {
    expect(back({}, { reps_or_duration_seconds: 15 }, ...days)).toEqual([
      ...[['squat 4x15'], ['squat 3x10 @95'], ['squat 1x5 @45', 'squat 4x15'], ['squat 4x15']],
    ]);
    const front = { ...id('front'), weight_lbs: 90 };
    expect(back({}, front, days[1], days[3])).toEqual([['front 3x10 @90'], ['front 4x8 @90']]);
    // One that was not swapped takes a new weight as ever.
    const more = [
      { ...id('squat'), sets: 5 },
      { sets: 5, weight_lbs: 165 },
    ] as const;
    expect(back(...more, days[0])).toEqual([['squat 5x8 @165']]);
  });
});

describe('a weight never meets work it was not given for', () => {
  const swap = (weight_lbs: number, over = {}) => [
    { from: 1, ...id('front'), weight_lbs, ...over },
  ];

  it.each([
    [4, 5, true],
    [8, 10, true],
    [12, 15, true],
    [10, 12, true],
    [10, 5, true],
    [3, 5, false],
    [5, 15, false],
    [3, 12, false],
    [10, 13, false],
  ])('given for %i, and %i there: it fits, %s', (given, count, fits) => {
    const [here, there] = [[`squat 3x${given} @100`], [`squat 3x${count} @100`]];
    expect(lands(here, swap(90), there)).toEqual([[`front 3x${count}${fits ? ' @90' : ''}`]]);
    const heavier = [{ from: 1, weight_lbs: 110 }];
    expect(lands(here, heavier, there)).toEqual([fits ? [`squat 3x${count} @110`] : 'stays']);
  });

  it('after a swap: only where the old exercise was no lighter there than here; a warm-up and a light day have none', () => {
    const [warmUp, work] = ['squat 1x10 @45 "Warm up"', 'squat 4x6 @155'];
    expect(lands([work], swap(300), [warmUp, work], ['squat 1x5 @45'])).toEqual([
      ['front 1x10', 'front 4x6 @300'],
      ['front 1x5'],
    ]);
    const weeks = [['squat 3x5 @185'], ['squat 3x15 @95'], ['squat 1x5 @225']];
    expect(lands(['squat 3x5 @185'], swap(360), ...weeks)).toEqual([
      ...[['front 3x5 @360'], ['front 3x15'], ['front 1x5 @360']],
    ]);
    const own = [['squat 3x12 @135'], ['squat 5x2 @245'], ['squat 5x3 @215']];
    expect(lands(['squat 5x3 @225'], swap(185), ...own)).toEqual([
      ...[['front 3x12'], ['front 5x2 @185'], ['front 5x3']],
    ]);
    const light = ['squat 1x10 @45', 'squat 4x8 @145'];
    expect(lands(['squat 4x8 @135'], swap(200), light)).toEqual([['front 1x10', 'front 4x8 @200']]);
  });

  it('without a swap: as the later day had it; where that does not fit the count it ends with, the lighter of the two', () => {
    const list = [{ from: 1, sets: 3, reps_or_duration_seconds: 10, weight_lbs: 155 }];
    const days = [['squat 5x3 @225'], ['squat 5x3 @235'], ['squat 5x3'], ['squat 4x2 @245']];
    expect(lands(['squat 5x3 @225'], list, ...days, ['squat 3x12 @135'])).toEqual([
      ...[['squat 3x10 @155'], ['squat 3x10 @155'], ['squat 3x10']],
      ...['stays', 'stays'],
    ]);
    const more = [{ from: 1, sets: 4, weight_lbs: 110 }];
    expect(lands(['squat 3x10 @100'], more, ['squat 3x15 @100'])).toEqual([['squat 4x15 @100']]);
    // Only the reps go up: a deload, a warm-up and a day without a weight stay as light as they were, a heavier week comes down.
    const reps = [{ from: 1, reps_or_duration_seconds: 8 }];
    const weeks = [['squat 3x5 @150'], ['squat 1x5 @45'], ['squat 5x5 @220'], ['squat 5x5']];
    expect(lands(['squat 5x5 @200'], reps, ...weeks)).toEqual([
      ...[['squat 3x8 @150'], ['squat 1x8 @45'], ['squat 5x8 @200'], ['squat 5x8']],
    ]);
    // Its own weight is held against the new one of this day, not against the old one.
    expect(lands(['squat 5x3 @225'], list, ['squat 5x3 @135'], ['squat 5x3 @200'])).toEqual([
      ...[['squat 3x10 @135'], ['squat 3x10 @155']],
    ]);
    // Taken off and added again it is the same exercise: the same rule.
    const [here, week] = [
      ['squat 5x3 @225', 'press'],
      ['squat 5x3 @235', 'press'],
    ];
    expect(lands(here, [{ from: 2 }, add('squat')], here, week)).toEqual([
      ['press 3x10', 'squat 3x10'],
      ['press 3x10', 'squat 3x10'],
    ]);
    expect(lands(here, [{ from: 2 }, add('squat', { weight_lbs: 155 })], week)).toEqual([
      ['press 3x10', 'squat 3x10 @155'],
    ]);
  });

  it('a weight for reps does not fit seconds', () => {
    expect(lands(['squat 3x10 @100'], swap(90), ['squat 3x10s @100'])).toEqual([['front 3x10s']]);
    const held = [{ from: 1, reps_or_duration_seconds: 12, unit: 'seconds', weight_lbs: 60 }];
    expect(lands(['squat 3x10 @100'], held, ['squat 3x10 @110'])).toEqual([['squat 3x12s @60']]);
  });

  it('no weight, 0 lb, and a row without a count', () => {
    const [none, zero, loaded] = [['squat 3x5'], ['squat 3x5 @0'], ['squat 3x5 @80']];
    // Of the old exercise: none and 0 lb are alike. 80 lb is more than 0 lb, but nobody knows whether it is more than none.
    expect(lands(none, swap(95), none, zero, loaded)).toEqual([
      ...[['front 3x5 @95'], ['front 3x5 @95'], ['front 3x5']],
    ]);
    expect(lands(zero, swap(95), none, zero, loaded)).toEqual([
      ...[['front 3x5 @95'], ['front 3x5 @95'], ['front 3x5 @95']],
    ]);
    expect(lands(loaded, swap(95), none, zero)).toEqual([['front 3x5'], ['front 3x5']]);
    // Of the new one: 0 lb is body weight and fits every day, as before.
    const others = [none, ['squat 3x15 @45'], ['squat 3x30s @0']];
    expect(lands(loaded, swap(0), ...others)).toEqual([
      ...[['front 3x5 @0'], ['front 3x15 @0'], ['front 3x30s @0']],
    ]);
    const body = [{ from: 1, reps_or_duration_seconds: 12 }];
    expect(lands(zero, body, zero, none)).toEqual([['squat 3x12 @0'], ['squat 3x12']]);
    // A row stored without a count reads 0: a weight given for it fits no count, and one given for a count fits it.
    expect(lands(['squat 3x0 @80'], swap(95), ['squat 3x0 @80'], loaded)).toEqual([
      ...[['front 3x0 @95'], ['front 3x5']],
    ]);
    expect(lands(loaded, swap(95), ['squat 3x0 @80'])).toEqual([['front 3x0 @95']]);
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

  it('no more often than on this day, what stands there first; the next one goes where it stands here', () => {
    const [list, there] = [
      [{ from: 1 }, add('front'), add('curl')],
      ['front 5x5', 'squat', 'dip'],
    ];
    expect(lands(['squat'], list.slice(0, 2), there)).toEqual(['stays']);
    expect(lands(['squat'], list, there, there.slice(0, 2))).toEqual([
      ['front 5x5', 'squat 3x10', 'curl 3x10', 'dip 3x10'],
      ['front 5x5', 'squat 3x10', 'curl 3x10'],
    ]);
    expect(lands(['squat'], [add('front'), add('curl'), { from: 1 }], there)).toEqual([
      ['curl 3x10', 'front 5x5', 'squat 3x10', 'dip 3x10'],
    ]);
  });

  it('two new ones of one kind both come; where one stands already one comes, where two stand none', () => {
    const [warmUp, work] = [
      { sets: 1, reps_or_duration_seconds: 15 },
      { sets: 3, reps_or_duration_seconds: 8 },
    ];
    const both = [{ from: 1 }, add('curl', warmUp), add('curl', work), add('row')];
    const days = [
      ['squat', 'dip'],
      ['curl 5x5', 'squat'],
      ['curl', 'curl', 'squat'],
    ];
    expect(lands(['squat'], both, ...days)).toEqual([
      ['squat 3x10', 'curl 1x15', 'curl 3x8', 'row 3x10', 'dip 3x10'],
      ['curl 5x5', 'squat 3x10', 'curl 1x15', 'row 3x10'],
      ['curl 3x10', 'curl 3x10', 'squat 3x10', 'row 3x10'],
    ]);
    expect(lands(['squat'], both.slice(0, 3), days[2])).toEqual(['stays']);
  });

  it('a second, lighter one of an exercise that stands here comes along, and the next one stands behind it', () => {
    const here = ['squat 4x5 @100', 'press'];
    const light = add('back-squat', { sets: 2, reps_or_duration_seconds: 12, weight_lbs: 60 });
    const set = 'back-squat 2x12 @60';
    // What the later day had more of it before is its own and does not count.
    const days = [
      ['squat 4x6 @105', 'press', 'dip'],
      ['squat 5x5', 'press', 'squat 1x3'],
      ['press'],
    ];
    expect(lands(here, [{ from: 1 }, { from: 2 }, light], here, ...days)).toEqual([
      ['squat 4x5 @100', 'press 3x10', set],
      ['squat 4x6 @105', 'press 3x10', set, 'dip 3x10'],
      ['squat 5x5', 'press 3x10', set, 'squat 1x3'],
      ['press 3x10', set],
    ]);
    expect(lands(here, [{ from: 1 }, light, add('curl'), { from: 2 }], here)).toEqual([
      ['squat 4x5 @100', set, 'curl 3x10', 'press 3x10'],
    ]);
    expect(lands(here, [light, add('curl'), { from: 1 }, { from: 2 }], here)).toEqual([
      [set, 'curl 3x10', 'squat 4x5 @100', 'press 3x10'],
    ]);
    // One that a swap of the same save brought there counts too.
    const swap = [{ from: 1 }, { from: 2, ...id('front') }, add('front', { sets: 1 })];
    expect(lands(here, swap, here, ['front', 'squat', 'press'], ['front', 'squat'])).toEqual([
      ['squat 4x5 @100', 'front 3x10', 'front 1x10'],
      ['front 3x10', 'squat 3x10', 'front 3x10'],
      ['front 3x10', 'squat 3x10', 'front 1x10'],
    ]);
    // Fewer of it there than here is no reason to leave it out.
    const second = [{ from: 1 }, { from: 2, ...id('squat') }, add('front', { sets: 1 })];
    expect(lands(['front', 'front'], second, ['front'])).toEqual([['front 3x10', 'front 1x10']]);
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

  it('two of them off and added again: the first taken off is the first added', () => {
    const [here, later] = [
      ['squat 1x3', 'press', 'squat 4x6'],
      ['squat 1x3', 'press', 'squat 4x7'],
    ];
    const five = add('squat', { sets: 1, reps_or_duration_seconds: 5 });
    const eight = add('squat', { sets: 4, reps_or_duration_seconds: 8 });
    expect(lands(here, [{ from: 2 }, five, eight], here, later)).toEqual([
      ['press 3x10', 'squat 1x5', 'squat 4x8'],
      ['press 3x10', 'squat 1x5', 'squat 4x7'],
    ]);
    // One of the two added: it is the first, and the second one is gone.
    expect(lands(here, [{ from: 2 }, five], later)).toEqual([['press 3x10', 'squat 1x5']]);
  });
});

describe('taken out of its superset: off and added again, as an added one stands in none', () => {
  const here = ['squat 4x8 (g)', 'row 4x10 (g)', 'curl 3x12'];
  const again = (over = {}) => [{ from: 1 }, { from: 3 }, add('row', over)];

  it('it leaves the superset of the later day too, and its partner keeps its own sets', () => {
    const week = ['squat 4x9 @145 (g)', 'row 4x11 (g)', 'curl 3x12'];
    expect(lands(here, again(), here, week)).toEqual([
      ['squat 4x8', 'curl 3x12', 'row 3x10'],
      ['squat 4x9 @145', 'curl 3x12', 'row 3x11'],
    ]);
    // With the numbers it had: only the superset is gone, and a day where it stands in none stays as it is.
    const days = [
      ['dip', 'squat 4x8 (h)', 'row 4x10 (h)'],
      ['row 4x10', 'squat 4x8'],
    ];
    expect(lands(here, again({ sets: 4 }), here, ...days)).toEqual([
      ['squat 4x8', 'curl 3x12', 'row 4x10'],
      ['dip 3x10', 'squat 4x8', 'row 4x10'],
      'stays',
    ]);
  });

  it('of three: the two others stay one superset with their own rounds, also on a day with other exercises', () => {
    const three = ['squat 4x10 (g)', 'press 4x10 (g)', 'row 4x10 (g)', 'plank'];
    const middle = [{ from: 1, sets: 5 }, { from: 3, sets: 5 }, { from: 4 }, add('press')];
    expect(lands(three, middle, three, ['dip', ...three])).toEqual([
      ['squat 5x10 (g)', 'row 5x10 (g)', 'plank 3x10', 'press 3x10'],
      ['dip 3x10', 'squat 5x10 (g)', 'row 5x10 (g)', 'press 3x10', 'plank 3x10'],
    ]);
    const first = [{ from: 2 }, { from: 3 }, { from: 4 }, add('squat')];
    expect(lands(three, first, ['dip', ...three])).toEqual([
      ['dip 3x10', 'squat 3x10', 'press 4x10 (g)', 'row 4x10 (g)', 'plank 3x10'],
    ]);
    const both = [add('squat'), add('press')];
    const pair = ['squat (h)', 'press (h)'];
    expect(lands(pair, both, ['dip', ...pair])).toEqual([['dip 3x10', 'squat 3x10', 'press 3x10']]);
  });

  it('one that stood in none here: the later day keeps the superset it has', () => {
    const list = [{ from: 2 }, add('squat')];
    const there = ['dip', 'squat (h)', 'press (h)'];
    expect(lands(['squat', 'press'], list, there)).toEqual(['stays']);
    // A superset of one is a normal exercise.
    expect(lands(['squat (g)', 'press'], list, there)).toEqual(['stays']);
    // Also there: a day that reads the same after it is not a changed one.
    const alone = ['row 4x10 (h)', 'squat 4x8'];
    expect(lands(here, again({ sets: 4 }), alone)).toEqual(['stays']);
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
    ...(r() < 0.3 ? { reps_or_duration_seconds: pick(8, 10), unit: pick('reps', 'seconds') } : {}),
    ...(r() < 0.3 ? { weight_lbs: pick(null, 60), notes: pick(null, 'Slow') } : {}),
  });
  /** Two next to each other are a superset now and then, with one number of rounds, as the phone has it. */
  const random = (): Row[] => {
    const names = Array.from({ length: 1 + Math.floor(r() * 6) }, name);
    const rows = names.map((one) => `${one} ${pick(3, 4)}x${pick(6, 8, 10)}${pick('', ' @45')}`);
    const pairs = [r() < 0.4, r() < 0.4, r() < 0.4];
    return day(...rows).map((row, i, all) => ({
      ...row,
      sets: all[pairs[i >> 1] ? i & ~1 : i].sets,
      superset_group_id: pairs[i >> 1] ? 'ghi'[i >> 1] : null,
    }));
  };
  const keys = (rows: Row[]) => rows.map((row) => edits().keyOf(row.exercise_external_id));
  const times = (rows: Row[], key: string) => keys(rows).filter((other) => other === key).length;
  const seen = { changed: 0, stayed: 0, twice: 0, supersets: 0, moved: 0, weights: 0 };
  for (let n = 0; n < 1500; n++) {
    const [here, there] = [random(), random()];
    const rounds = here.map(() => (r() < 0.3 ? { sets: pick(3, 4, 5) } : {}));
    const list: any[] = here
      .map((row, i) => ({
        ...{ from: row.order, ...fields() },
        ...rounds[row.superset_group_id ? i & ~1 : i],
      }))
      .filter(() => r() > 0.2)
      .map((row) => ({ ...row, ...(r() < 0.25 ? id(name()) : {}) }));
    if (r() < 0.3) list.push(...list.splice(0, 1));
    // Now and then the one added is one that was taken off.
    const gone = here.find((row) => !list.some((p) => p.from === row.order));
    const added = pick(gone?.exercise_external_id, undefined) ?? name();
    if (list.length === 0 || r() < 0.3) list.splice(pick(0, 9), 0, add(added));
    if (r() < 0.2) list.push(add(added, { sets: 1 }));
    const after: any[] = edits().placedRows(here, list);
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
      expect([n, edits().dayText(rows, null) === edits().dayText(there, null)]).toEqual([n, false]);
      // No exercise stands more often than on this day after the save, and what that day had more of it before, when this
      // day had it too; unless it, or the one it stands for, did so before.
      for (const key of keys(rows)) {
        const stoodFor = here.filter((row) =>
          keys(after.filter((p) => p.from === row.order)).includes(key),
        );
        const before = [key, ...keys(stoodFor)].map((one) => times(there, one));
        const more = times(here, key) && Math.max(0, times(there, key) - times(here, key));
        const most = Math.max(times(after, key) + more, ...before);
        expect([n, times(rows, key) <= most]).toEqual([n, true]);
      }
      // Every weight was given to that exercise, here or there, for the same unit and at least four fifths of the count; one
      // that the day keeps may also be lighter than such a one. And none goes up, unless the coach raised it here and that
      // day had the old one.
      for (const row of rows) {
        const [key] = keys([row]);
        const its = (all: any[]) => all.filter((one) => keys([one])[0] === key);
        const was = its(there).find((one) => one.order === row.from);
        const kept = was?.weight_lbs === row.weight_lbs;
        const given = its([...after, ...there]).filter(
          (one) =>
            (one.weight_lbs === row.weight_lbs || (kept && one.weight_lbs > row.weight_lbs)) &&
            one.unit === row.unit &&
            one.reps_or_duration_seconds * 1.25 >= row.reps_or_duration_seconds,
        );
        expect([n, !row.weight_lbs || given.length > 0]).toEqual([n, true]);
        if (row.weight_lbs) seen.weights++;
        const raised = its(after).filter((p) =>
          its(here).some(
            (h) => [h.order, null].includes(p.from) && h.weight_lbs === was?.weight_lbs,
          ),
        );
        const up = was && row.weight_lbs > was.weight_lbs;
        expect([n, !up || raised.some((p) => p.weight_lbs === row.weight_lbs)]).toEqual([n, true]);
      }
    }
    // A later day that is this very day ends as this day does, supersets, swap choices and the number each row came from
    // too. Only one that was taken off and added again keeps the swap choices it has there: it is the first of those taken
    // off.
    const off = here.filter((row) => !after.some((p) => p.from === row.order));
    const own = after.map((row) => {
      const at = row.from ? -1 : off.findIndex((one) => keys([one])[0] === keys([row])[0]);
      if (at < 0) return row;
      seen.moved++;
      return { ...row, from: off.splice(at, 1)[0].order, alternative_external_ids: ['choice'] };
    });
    const read = (all: any[]) =>
      edits()
        .aloneIsNormal(all)
        .map((row: any, i: number) => [
          text({ ...row, exercise_external_id: keys(all)[i] }),
          ...[row.from, row.alternative_external_ids],
        ]);
    const twin = carried(here, list, here);
    if (twin) expect([n, read(twin)]).toEqual([n, read(own)]);
    else expect([n, edits().dayText(here, null)]).toEqual([n, edits().dayText(own, null)]);
    if (keys(own).some((key) => times(own, key) > 1)) seen.twice++;
    if (
      edits()
        .aloneIsNormal(own)
        .some((row: any) => row.superset_group_id)
    )
      seen.supersets++;
  }
  expect(Math.min(...Object.values(seen))).toBeGreaterThan(100);
});
