/**
 * COACH-ROMAN-CLIENT-BE: the last check on an answer about a client. Every amount in it (lb, kcal, g, percent, hours)
 * must stand in the block the server wrote or in the coach's own words of this chat; a sentence with any other amount
 * is taken out. Two kinds state no fact about the client and are left alone: what a sentence proposes, from the word
 * that proposes on, and an amount per kilogram, per pound or per meal, which is a rule. Pure functions, no I/O.
 */
const NUMBER = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?';
const UNITS =
  'lbs?|pounds? kgs?|kilos?|kilograms? kcals?|cals?|calories?|kilocalories? g|grams? %|percent h|hrs?|hours?'.split(
    ' ',
  );
const unitOf = (word: string): number =>
  UNITS.findIndex((unit) => new RegExp(`^(${unit})$`, 'i').test(word));

const ONES =
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen'.split(
    ' ',
  );
const TENS = 'twenty thirty forty fifty sixty seventy eighty ninety'.split(' ');
const WORD = `(?:${[...TENS, ...ONES].join('|')}|hundred|thousand)`;
const IN_WORDS = new RegExp(
  `\\b(?:an? (?=hundred|thousand))?${WORD}(?:(?:[ -]|(?<=hundred|thousand) and )${WORD})*\\b`,
  'gi',
);
function valueOfWords(said: string): number {
  let [total, part] = [0, 0];
  for (const word of said.toLowerCase().split(/[ -]/)) {
    if (word === 'hundred') part = (part || 1) * 100;
    else if (word === 'thousand') [total, part] = [total + (part || 1) * 1000, 0];
    else
      part +=
        Math.max(0, ONES.indexOf(word)) +
        10 * (TENS.indexOf(word) + 2) * Number(TENS.includes(word));
  }
  return total + part;
}
/** "Twenty-two hundred calories" is 2200 calories, "six and a half hours" 6.5 hours. For the checks only. */
export const inDigits = (text: string): string =>
  text
    .replace(IN_WORDS, (said) => String(valueOfWords(said)))
    .replace(/(\d) and a half\b/gi, '$1.5')
    .replace(/(\d) point (\d)/gi, '$1.$2');

/** "2k calories". The k of "2000kcal" and "68kg" belongs to the unit. */
const THOUSAND = '(k(?=[\\s\\u2013/-]))?';
/**
 * What makes a pair of two numbers with one unit: "1,800 to 1,900 kcal", "1,840 of the 2,000 kcal target",
 * "1,840/2,000 kcal", "1,840 a day against a target of 2,000 kcal". Not "and": "energy 3 of 5 and 6.5 hours".
 */
const GOAL = '(?:target|goal|plan)';
const WHOSE = "(?:an?|the|her|his|their|\\p{L}+['\\u2019]s)";
const PAIR =
  '(?: (?:a|per) day| on average)?,? ?(?:[-\\u2013\\u2014/]|\\((?:out of )?|(?:to|or|of|out of|vs\\.?|versus|against|compared (?:to|with)|' +
  `instead of|rather than|(?:for|with|under|below|over|above|short of|when|where|while)(?= (?:${WHOSE} )?(?:[\\p{L}]+ )?${GOAL}))(?![\\p{L}\\p{N}]))` +
  ` ?(?:${WHOSE} )?(?:(?:daily|current|set) )?(?:${GOAL}(?:,|:| of| is| was)? ?)?(?:(?:about|around|roughly) )?`;
/** "1,840 kcal", "121g", and both numbers of a pair. The 5 of "energy 3 of 5 - 6.5 hours" is no first number. */
const AMOUNT = new RegExp(
  `(?<![\\d.,])(?:(?<!\\bof |/)(${NUMBER})${THOUSAND}${PAIR})?(${NUMBER})${THOUSAND}[ -]?` +
    `(${UNITS.join('|')})(?![\\p{L}\\p{N}])`,
  'giu',
);
/** "Calories: 1,840", "calories averaged 1,840". */
const UNIT_FIRST = new RegExp(
  `\\b(kcal|calories|kilocalories)(?:\\s*[:=]|\\s+(?:at|of|is|are|was|were|averag\\w+))\\s*(?:about |around |roughly )?(${NUMBER})(?![\\d,.]*\\d)` +
    '(?!\\s*(?:%|percent|of\\b|days?\\b|times\\b|meals?\\b|weeks?\\b))',
  'giu',
);
/** "December 7 to 151.2 lb": the 7 is a day. In "in March 9 lb came off" the 9 is none. */
const DATE = new RegExp(
  '\\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)' +
    `\\.? \\d{1,2}(?:st|nd|rd|th)?\\b(?!,?[.\\d]\\d| ?(?:${UNITS.join('|')})(?![\\p{L}\\p{N}]))(?:, \\d{4}\\b)?`,
  'gu',
);
/** "2 g of protein per kilogram", "0.8 g/lb", "30 g at each meal"; and "per meal, 30 g". */
const PER = '(?:kgs?|kilos?|kilograms?|lbs?|pounds?|meals?|snacks?|servings?)\\b';
const RULE_AFTER = new RegExp(
  `^(?: of)?(?: (?:lean )?(?:protein|carbs?|carbohydrates?|fat|fib(?:er|re)|food))? ?(?:/|(?:(?:at|in|with|for) )?(?:per|an?|each|every) )${PER}`,
  'i',
);
const RULE_BEFORE = new RegExp(
  `\\b(?:per|each|every) ${PER},? (?:about |around |roughly |aim for )*$`,
  'i',
);

/** Words of a proposal. "Lower A" is a workout, "lower than" a comparison, and "on a cut" is no advice. */
const PROPOSES =
  /(?<!\b(?:an?|the|this|that|'s)\s)\b(?:[Cc]ould|[Ww]ould|[Tt]ry|[Cc]onsider|[Aa]im|[Aa]dd|[Cc]ut|[Rr]aise|[Ll]ower(?!\s+(?:than\b|[A-Z0-9]\b|[Bb]ody)))\b/;

/** Where a proposal gives its reason, a fact is told again: "raise it, as Sarah ate 1,640 kcal". Not "as low as". */
const REASON =
  /\b(?:(?<!\bas \w+ )as(?! (?:an?|much|little|many|few|low|high|well)\b)|since|because|given|while|whereas) /;
/** The parts of a sentence that tell a fact: all of it, or what stands before and behind a proposal. */
function factsOf(sentence: string): string[] {
  const at = PROPOSES.exec(sentence)?.index;
  if (at === undefined) return [sentence];
  const reason = sentence.slice(at).search(REASON);
  return [sentence.slice(0, at), reason < 0 ? '' : sentence.slice(at + reason)];
}

type Amount = { unit: number; value: number };
const valueOf = (digits: string, thousand?: string): number =>
  Number(digits.replace(/,/g, '')) * (thousand ? 1000 : 1);
function amountsIn(text: string): Amount[] {
  const plain = inDigits(text.replace(/[^\S\n]+/g, ' '))
    .replace(DATE, 'that day')
    .replace(/\bbetween ([\d.,]+k?) and (?=\d)/gi, '$1 to ');
  const paired = [...plain.matchAll(AMOUNT)].flatMap((m) => {
    const [all, low, lowK, high, highK, word] = m;
    const at = m.index ?? 0;
    if (RULE_AFTER.test(plain.slice(at + all.length)) || RULE_BEFORE.test(plain.slice(0, at)))
      return [];
    const unit = unitOf(word);
    // "1.8 to 2k calories": the k stands for both. "1,840 of 2k calories": it does not.
    const first = low ? [valueOf(low, lowK ?? (valueOf(low) < 100 ? highK : undefined))] : [];
    return [...first, valueOf(high, highK)].map((value) => ({ unit, value }));
  });
  const unitFirst = [...plain.matchAll(UNIT_FIRST)].map(([, , digits]) => ({
    unit: unitOf('kcal'),
    value: valueOf(digits),
  }));
  return [...paired, ...unitFirst];
}

/** Two percent of rounding: "about 1,850 kcal" for 1,840. */
const near = (said: number, known: number): boolean =>
  Math.abs(said - known) <= Math.abs(known) * 0.02 + 1e-9;

const HEADING = /:[\s*_]*$|^\s*#+ /;
const LIST_ITEM = /^\s*(?:[-*\u2022]|\d+[.)]) /;
const isText = ({ part }: { part: string }): boolean => /[\p{L}\p{N}]/u.test(part);

/** The answer without the sentences whose amounts nobody gave, or the fixed line when nothing is left. */
export function checkCoachNumbers(
  reply: string,
  given: { block: string; coachWords: readonly string[]; first: string },
): string {
  const known = amountsIn(given.block);
  const written = given.coachWords
    .flatMap((words) => [...inDigits(words).matchAll(new RegExp(NUMBER, 'g'))])
    .map(([digits]) => valueOf(digits));
  const stands = ({ unit, value }: Amount): boolean =>
    known.some((k) => k.unit === unit && near(value, k.value)) ||
    written.some((n) => near(value, n));
  // Each part keeps the space before it, so what stays reads as it was written.
  const parts = reply.split(
    /(?<=[.!?]["')]?)(?<!\b(?:vs|approx|e\.g|i\.e|[ap]\.m|Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.)(?=\s)|(?=\n)/,
  );
  const stay = parts.map((part) => factsOf(part).every((fact) => amountsIn(fact).every(stands)));
  if (stay.every(Boolean)) return reply;
  // A heading goes with the lines it stood over ("Here is the week:"), the last one first.
  for (let i = parts.length - 1; i >= 0; i--) {
    if (!stay[i] || !HEADING.test(parts[i])) continue;
    const below = parts.map((part, at) => ({ part, stays: stay[at] })).slice(i + 1);
    const [next, left] = [below.find(isText), below.find((line) => line.stays && isText(line))];
    const itsOwn = left && LIST_ITEM.test(next?.part ?? '') === LIST_ITEM.test(left.part);
    if (next && !next.stays && (!itsOwn || HEADING.test(left.part))) stay[i] = false;
  }
  const text = parts
    .filter((_, i) => stay[i])
    .join('')
    .trim();
  return /\p{L}/u.test(text)
    ? text
    : `I could not check the numbers in my answer, so I left it out. ${given.first}'s own numbers are on ${given.first}'s page in Clients.`;
}
