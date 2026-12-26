/**
 * COACH-ROMAN-CLIENT-BE: the last check on an answer about a client. Every amount in it (lb, kcal, g, percent, hours)
 * must stand in the block the server wrote or in the coach's own words of this chat; a sentence with any other amount
 * is taken out. A sentence that proposes something states no fact and is left alone. Pure function, no I/O.
 */
const NUMBER = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?';
const UNITS =
  'lbs?|pounds? kgs?|kilos?|kilograms? kcals?|cals?|calories? g|grams? %|percent h|hrs?|hours?'.split(
    ' ',
  );
const unitOf = (word: string): number =>
  UNITS.findIndex((unit) => new RegExp(`^(${unit})$`, 'i').test(word));
/** "2k calories". The k of "2000kcal" and "68kg" belongs to the unit. */
const THOUSAND = '(k(?=[\\s\\u2013-]))?';
/** "1,840 kcal", "121g", "1,800 to 1,900 kcal". Not "and": "energy 3 of 5 and 6.5 hours". */
const AMOUNT = new RegExp(
  `(?<![\\d.,])(?:(${NUMBER})${THOUSAND}\\s?(?:-|\\u2013|to)\\s?)?(${NUMBER})${THOUSAND}[\\s-]?` +
    `(${UNITS.join('|')})(?![\\p{L}\\p{N}])`,
  'giu',
);
/** "Calories: 1,840", "calories averaged 1,840". */
const UNIT_FIRST = new RegExp(
  `\\b(kcal|calories)(?:\\s*[:=]|\\s+(?:at|of|is|are|was|were|averag\\w+))\\s*(?:about |around |roughly )?(${NUMBER})(?![\\d,.]*\\d)` +
    '(?!\\s*(?:%|percent|of\\b|days?\\b|times\\b|meals?\\b|weeks?\\b))',
  'giu',
);
/** Words of a proposal. "Lower A" is a workout, "lower than" a comparison, and "on a cut" is no advice. */
const PROPOSES =
  /(?<!\b(?:an?|the|this|that|'s)\s)\b(?:[Cc]ould|[Ww]ould|[Tt]ry|[Cc]onsider|[Aa]im|[Aa]dd|[Cc]ut|[Rr]aise|[Ll]ower(?!\s+(?:than\b|[A-Z0-9]\b|[Bb]ody)))\b/;

type Amount = { unit: number; value: number };
const valueOf = (digits: string, thousand?: string): number =>
  Number(digits.replace(/,/g, '')) * (thousand ? 1000 : 1);
const amountsIn = (text: string): Amount[] => [
  ...[...text.matchAll(AMOUNT)].flatMap(([, low, lowK, high, highK, word]) => [
    ...(low ? [{ unit: unitOf(word), value: valueOf(low, lowK ?? highK) }] : []),
    { unit: unitOf(word), value: valueOf(high, highK) },
  ]),
  ...[...text.matchAll(UNIT_FIRST)].map(([, , digits]) => ({
    unit: unitOf('kcal'),
    value: valueOf(digits),
  })),
];

/** Two percent of rounding: "about 1,850 kcal" for 1,840. */
const near = (said: number, known: number): boolean =>
  Math.abs(said - known) <= Math.abs(known) * 0.02 + 1e-9;

/** The answer without the sentences whose amounts nobody gave, or the fixed line when nothing is left. */
export function checkCoachNumbers(
  reply: string,
  given: { block: string; coachWords: readonly string[]; first: string },
): string {
  const known = amountsIn(given.block);
  const written = given.coachWords
    .flatMap((words) => [...words.matchAll(new RegExp(NUMBER, 'g'))])
    .map(([digits]) => valueOf(digits));
  const stands = ({ unit, value }: Amount): boolean =>
    known.some((k) => k.unit === unit && near(value, k.value)) ||
    written.some((n) => near(value, n));
  // Each part keeps the space before it, so what stays reads as it was written.
  const parts = reply.split(
    /(?<=[.!?]["')]?)(?<!\b(?:vs|approx|e\.g|i\.e|[ap]\.m)\.)(?=\s)|(?=\n)/,
  );
  const kept = parts.filter((part) => PROPOSES.test(part) || amountsIn(part).every(stands));
  if (kept.length === parts.length) return reply;
  const text = kept.join('').trim();
  return /\p{L}/u.test(text)
    ? text
    : `I could not check my numbers. ${given.first}'s page in Clients has them.`;
}
