/**
 * CHECKIN-KEPT-BE: the rules of a coach's own questions, without a database (src/check-ins/check-in-questions.ts):
 * which value fits which kind (7), how a card is read (6) and how the answers of two saves are merged (8).
 */
import * as rules from '../src/check-ins/check-in-questions';

const HARDEST = {
  id: 'q1',
  kind: 'words',
  text: 'What was the hardest part of this week?',
} as const;
const SORE = { id: 'q2', kind: 'scale', text: 'How sore are you?' } as const;
const WALKED = { id: 'q3', kind: 'yes_no', text: 'Did you walk every day?' } as const;
const WAIST = { id: 'q4', kind: 'number', text: 'Your waist today' } as const;
const FOUR = [HARDEST, SORE, WALKED, WAIST];
const [WORDS, SCALE, YES_NO, NUMBER] = ['q1', 'q2', 'q3', 'q4'];

describe('7. which value fits which question', () => {
  /** What is kept for `value`, or 'refused' when the save names the question and keeps nothing. */
  const kept = (id: string, value: unknown) => {
    const sent = [{ id, value }];
    if (rules.misfit(FOUR, sent) !== null) return 'refused';
    return rules.answered(FOUR, sent)[FOUR.findIndex((q) => q.id === id)].value;
  };
  const pair = '\ud83d\ude42';

  it.each<[string, unknown, unknown]>([
    [WORDS, 'Sleep', 'Sleep'],
    [WORDS, '  The stairs,\nafter leg day \n', 'The stairs,\nafter leg day'],
    [WORDS, 'x'.repeat(1000), 'x'.repeat(1000)],
    [WORDS, `Fine ${pair}`, `Fine ${pair}`],
    [SCALE, 1, 1],
    [SCALE, 5, 5],
    [YES_NO, false, false],
    [YES_NO, true, true],
    [NUMBER, 0, 0],
    [NUMBER, -100_000, -100_000],
    [NUMBER, 100_000, 100_000],
    [NUMBER, 99_999.99, 99_999.99],
    [NUMBER, 1.15, 1.15],
    [WORDS, null, null],
    [SCALE, null, null],
    [YES_NO, null, null],
    [NUMBER, null, null],
  ])('%s keeps %j', (id, value, stands) => {
    expect(kept(id, value)).toBe(stands);
  });

  it.each([
    ...['', '   ', 'x'.repeat(1001), 'x'.repeat(10_000), 3, true, {}, ['a'], 'a\0b', pair[0]].map(
      (value) => [WORDS, value] as const,
    ),
    ...['3', 3.5, 0, 6, -1, true, NaN, {}].map((value) => [SCALE, value] as const),
    ...['yes', 1, 0, 'true', {}].map((value) => [YES_NO, value] as const),
    ...['80', 1e9, 100_000.01, 0.005, NaN, Infinity, {}, [1]].map((v) => [NUMBER, v] as const),
    ...[WORDS, SCALE, YES_NO, NUMBER].map((id) => [id, undefined] as const),
  ])('%s refuses %j', (id, value) => {
    expect(kept(id, value)).toBe('refused');
  });

  it('names the question that is wrong: one nobody asked, one named twice, a name of the language', () => {
    const wrong = (...sent: rules.SentAnswer[]) => rules.misfit(FOUR, sent);
    expect(wrong({ id: SCALE, value: 3 }, { id: 'q9', value: 3 })).toBe('q9');
    expect(wrong({ id: SCALE, value: 3 }, { id: SCALE, value: 4 })).toBe(SCALE);
    expect(wrong({ id: '__proto__', value: null })).toBe('__proto__');
    expect(wrong({ id: 'constructor', value: 1 })).toBe('constructor');
    expect(wrong()).toBeNull();
  });
});

describe('8. the answers of two saves', () => {
  it('every question stands with its answer; a second save changes only what it names', () => {
    const first = rules.answered(FOUR, [
      { id: WORDS, value: 'Sleep' },
      { id: YES_NO, value: false },
    ]);
    expect(first).toEqual([
      { ...HARDEST, value: 'Sleep' },
      { ...SORE, value: null },
      { ...WALKED, value: false },
      { ...WAIST, value: null },
    ]);
    const second = [
      { id: WORDS, value: null },
      { id: NUMBER, value: 0 },
    ];
    const values = rules.answered(FOUR, second, first).map((q) => q.value);
    expect(values).toEqual([null, null, false, 0]);
  });
});

describe('6. what a card asks', () => {
  const card = (snapshot: unknown, more: object = {}) =>
    rules.readCard({ card_type: 'check_in', ref_id: 'piece', snapshot, ...more });
  const DAILY = ['mood', 'energy', 'sleep', 'note'];

  it('a card without ask asks the four of today, one with ask exactly those', () => {
    expect(card({ title: 'Check-in', note: null })).toEqual({
      piece: 'piece',
      ask: DAILY,
      own: [],
    });
    expect(card({ ask: ['energy'], own: [HARDEST] })).toEqual({
      piece: 'piece',
      ask: ['energy'],
      own: [HARDEST],
    });
    expect(card({ ask: [], own: FOUR })?.ask).toEqual([]);
  });

  it('no check-in of a package: another card, no piece, no card', () => {
    expect(card({}, { card_type: 'workout' })).toBeNull();
    expect(card({}, { ref_id: null })).toBeNull();
    expect(rules.readCard(null)).toBeNull();
  });

  it('leaves out what this server does not know and never throws', () => {
    for (const odd of [
      null,
      'text',
      [],
      { own: 'no list' },
      { own: { id: 'q1' } },
      { ask: 'mood' },
    ])
      expect(card(odd)).toEqual({ piece: 'piece', ask: DAILY, own: [] });
    const own = [
      ...[null, 'q', { ...SORE, kind: 'photo' }, { ...SORE, id: 7 }, { ...SORE, text: '' }],
      ...[
        { ...SORE, extra: 1 },
        { ...HARDEST, id: SORE.id },
      ],
    ];
    expect(card({ ask: ['weight', 'mood'], own })).toEqual({
      piece: 'piece',
      ask: ['mood'],
      own: [SORE],
    });
  });

  it('of 200 questions the first ten count, the most a coach can ask', () => {
    const many = Array.from({ length: 200 }, (_, i) => ({ ...SORE, id: `q${i}` }));
    expect(card({ own: many })?.own).toEqual(many.slice(0, 10));
  });

  it('answers are read back only in the form they are kept in', () => {
    const ask = { id: 'm', piece: 'p', at: '2027-01-01T00:00:00.000Z', own: [] };
    expect(rules.keptAsks({ asks: [ask, null, { id: 'm2' }, 'x'] })).toEqual([ask]);
    for (const none of [null, undefined, [], 'x', { asks: 'x' }])
      expect(rules.keptAsks(none)).toEqual([]);
  });

  it('the answers in words come out one by one, whatever else stands in the row', () => {
    const own = [
      ...[
        { ...SORE, value: 4 },
        { ...HARDEST, value: 'Sleep' },
        { ...WALKED, value: true },
      ],
      ...[{ ...HARDEST, id: 'q5', value: null }, null, 'x', [], { ...HARDEST, value: 'Stairs' }],
    ];
    const other = { id: 'n', own: [{ ...HARDEST, value: 'Hills' }] };
    expect(rules.wordsIn({ asks: [{ id: 'm', own }, other, 'x'] })).toEqual([
      ...['Sleep', 'Stairs', 'Hills'],
    ]);
    expect(rules.wordsIn(null)).toEqual([]);
  });
});
