import { EVERYDAY_NAMES, findCoachClient } from '../context/roman-coach-client';

/**
 * COACH-ROMAN-CLIENT-BE: the last check on an answer about a client. An amount in it (lb, kcal, g, percent, hours) that
 * is said of the client must stand in the block the server wrote or in the coach's own words of this chat; else its
 * sentence is taken out. A rule for people in general and what a sentence proposes are not said of the client, and stay.
 * A fact stays a fact behind a proposal too. Pure functions, no I/O.
 */
const NUMBER = '\\d{1,3}(?:,\\d{3})+(?:\\.\\d+)?|\\d+(?:\\.\\d+)?';
const split = (text: string, by = ' '): string[] => text.split(by);
const UNITS = split(
  'lbs?|pounds?;kgs?|kilos?|kilograms?;kcals?|cals?|calories?|kilocalories?;g|grams?;%|percent;h|hrs?|hours?',
  ';',
);
const unitOf = (word: string): number =>
  UNITS.findIndex((unit) => new RegExp(`^(${unit})$`, 'i').test(word));

const ONES = split(
  'zero one two three four five six seven eight nine ten eleven twelve thirteen fourteen fifteen sixteen seventeen eighteen nineteen',
);
const TENS = split('twenty thirty forty fifty sixty seventy eighty ninety');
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
    // "1 640 kcal", "1.640 kcal": one number.
    .replace(/\b(\d)[ .\u00a0\u202f'](?=\d{3} ?(?:kcal|cal|kilocal))/gi, '$1')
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
  `\\b(kcal|calories|kilocalories)(?:\\s*[:=]\\s*|\\s+(?:\\w+ )?(?:at|to|of|is|are|was|were|averag\\w+)\\s+|\\s+(?=\\d[\\d,]{2}))(?:about |around |roughly )?(${NUMBER})(?![\\d,.]*\\d)` +
    '(?!\\s*(?:%|percent|of\\b|g\\b|grams?\\b|lbs?\\b|days?\\b|times\\b|meals?\\b|weeks?\\b))',
  'giu',
);
/** "December 7 to 151.2 lb": the 7 is a day. In "in March 9 lb came off" the 9 is none. */
const DATE = new RegExp(
  '\\b(?:Jan(?:uary)?|Feb(?:ruary)?|Mar(?:ch)?|Apr(?:il)?|May|June?|July?|Aug(?:ust)?|Sept?(?:ember)?|Oct(?:ober)?|Nov(?:ember)?|Dec(?:ember)?)' +
    `\\.? \\d{1,2}(?:st|nd|rd|th)?\\b(?!,?[.\\d]\\d| ?(?:${UNITS.join('|')})(?![\\p{L}\\p{N}]))(?:, \\d{4}\\b)?`,
  'gu',
);
/** "2 g of protein per kilogram", "0.8 g/lb", "30 g at each meal"; and "per meal, 30 g". */
const PER = '(?:kgs?|kilos?|kilograms?|lbs?|pounds?|g|grams?|meals?|snacks?|servings?)\\b';
const RULE_AFTER = new RegExp(
  `^(?: of)?(?: (?:lean )?(?:protein|carbs?|carbohydrates?|fat|fib(?:er|re)|food))? ?(?:/|(?:(?:at|in|with|for) )?(?:per|an?|each|every) )${PER}`,
  'i',
);
const RULE_BEFORE = new RegExp(
  `\\b(?:per|each|every) ${PER},? (?:about |around |roughly |aim for )*$`,
  'i',
);

/**
 * Words of a proposal. "Lower A" is a workout, "lower than" a comparison, "on a cut" and "Sarah cut 3 lb" are no advice,
 * and in "sleep was lower" nothing is proposed: such a verb opens its clause, or stands behind "to", "you", "and".
 */
const DO =
  '(?<=^[^\\p{L}\\p{N}]*|[,;:.!?(\\u2013\\u2014-] *|\\b(?:and|or|then|to|you|so|but|please|just|not|also|can|should|might|may|must|I|we|instead|better|first|next|now|today)[ ,]+)';
const PROPOSES = new RegExp(
  `\\b(?:[Cc]ould|[Ww]ould)\\b|${DO}(?:[Tt]ry|[Cc]onsider|[Aa]im|[Aa]dd|[Rr]aise|[Cc]ut|` +
    "[Ll]ower(?= (?:the|her|his|their|your|it|calories|food|protein|carbs|fat|intake|[\\p{L}'\\u2019]+['\\u2019]s)\\b))\\b",
  'u',
);
/** An order at the start of a sentence: "Start the squat at 95 lb". Not "Drop of 9 lb", "Start weight". */
const ORDER =
  /^[^\p{L}\p{N}]*(?:(?:Then|And|Or|So|First|Next|Also|Now|Instead|For now)[ ,]+)?(?:Start|Begin|Drop|Increase|Decrease|Reduce|Work|Use|Eat|Drink|Deload|Keep(?! (?:an eye|in mind|going))|Go|Take|Give(?! it)|Have|Build|Bring|Move|Spread|Split|Space|Wait|Put|Set|Hold|Stay|Rest|Warm|Load|Lift|Run|Do|Allow|Get|Pick|Limit|Leave|Plan)(?! ?(?:of|weight|was|were|is|are|has|load|day)\b| ?[:=])\b/iu;

/** Where a proposal gives its reason, a fact is told again: "raise it, as Sarah ate 1,640 kcal". Not "as low as". */
const REASON =
  /\b(?:(?<!\bas \w+ )as(?! (?:an?|much|little|many|few|low|high|well)\b)|since|because|given|while|whereas) /;
/** From where to where a sentence proposes. */
function proposalIn(sentence: string): [number, number] {
  const from = ORDER.test(sentence) ? 0 : (PROPOSES.exec(sentence)?.index ?? sentence.length);
  const reason = sentence.slice(from).search(REASON);
  return [from, reason < 0 ? sentence.length : from + reason];
}

/** People in general: "most adults", "a beginner", "someone". */
const PEOPLE = new RegExp(
  '(?<!\\p{L})(?:(?:(?:most|many|some|all|other|healthy|new|average|older|younger) ){0,2}(?:[\\p{L}-]+ )?' +
    '(?:people|adults|lifters|clients|beginners|athletes|runners|women|men|trainees|folks|teenagers|teens|seniors)|(?:an?|any|every|the (?:average|typical)) (?:[\\p{L}-]+ )?' +
    '(?:person|adult|lifter|client|beginner|athlete|runner|woman|man|trainee)|someone|somebody|anyone|anybody|everyone)(?!\\p{L})',
  'iu',
);
/** "Like most people", "than most adults need": there the client is compared. */
const COMPARED = new RegExp(`\\b(?:like|unlike|than|as for|as with) ${PEOPLE.source}`, 'giu');
/** A rule by its own words, or by what it speaks of: "a common guide", "a pound of fat is", "is a sensible pace". */
const RULE = new RegExp(
  '\\b(?:as an? (?:\\w+ )?rule|rule of thumb|in general|(?:common|general|usual|good|rough) (?:guide|rule|range|amount)|guidelines?)\\b' +
    '|^[^\\p{L}\\p{N}]*(?:an?|1|each|every) (?:\\p{L}+ )?(?:pound|kilo|kilogram|gram|cup|scoop|slice|serving|portion|tablespoon|teaspoon|piece|bowl|glass|egg|banana) ' +
    '|^\\W*(?:water|salt|muscle|fat|creatine|caffeine|alcohol) (?:can|has|costs|burns|adds)\\b|\\bswings of [^.]* are (?:normal|common|usual|fine)|\\ba (?:week|month) (?:is|are|makes?) (?:an? )?(?:\\p{L}+ )?(?:pace|rate|range|start|goal|aim)\\b|\\b(?:after|before) (?:an?|each|every|any) ',
  'iu',
);
/** "80 percent of the one-rep max", "60 percent of normal". */
const OF_A_LOAD =
  /^ of (?:(?:the|an?|your|their) )?(?:1[ -]rep|1 ?rm|max|working|training max|normal|usual|load|volume|weight on)/i;
/** "A lunch of 700 kcal works well", "dinner of 800 kcal would fit": of a thing, not of what a client did. */
const A_THING =
  /^[^\p{L}\p{N}]*(?:an?|1|breakfast|lunch|dinner) (?!.*\b(?:average|total|loss|drop|gain|fall|rise|gap|low|steady|night|trend|logged|now|so far)\b).*\b(?:is|are|has|have|can|could|would|burns?|works?|suits?|covers?|takes?|gives?|needs?|makes?|helps?|fits?|adds?|leads?|holds?|costs?|moves?)\b/iu;
const FOR_PEOPLE = new RegExp(
  `^(?!.{0,30}\\bwhich\\b)[^.;:]{0,30}\\b(?:for|suits?|covers?|in) ${PEOPLE.source}`,
  'iu',
);

const ABOUT =
  '(?:(?:about|around|roughly|nearly|almost|close to|only|just|still|now|down|up|by|over|under|~) ?)*';
/** Right before a number these tell what was: "food fell to", "Sarah averaged", "which was". */
const WAS =
  /\b(?:was|were|averaged|logged|ate|slept|fell|dropped|lost|gained|went|came|hit|got|rose|moved|reached|weighed|climbed|had|stood|showed)\b/i;
const DOES = /\b(?:averages?|eats?|gets?|logs?|sleeps?|weighs?|is|has)\b/i;
/** "It is at 100 g now", "raise it from 100 to 130 g": where it is, in a proposal too. */
const NOW_AT = new RegExp(`\\b(?:it(?: i|'|\u2019)s(?: only| just)?(?: at)?|from) ${ABOUT}$`, 'i');
/** And these what is: "weight is", "protein sits at", "the gap is", "protein:". Not "the target is 7 to 9 hours". */
const IS = new RegExp(
  '(?<!\\bof )\\b(?:weight|scale|body ?fat|food|intake|calories|kcal|protein|carbs?|fat|sleep|energy|average|log|trend|total|gap|difference|target|goal)' +
    `(?: a (?:day|night))?(?:(?: (?:now|still|only|currently|also|just|often|usually))* (?:is|are|sits?|stands?|averages?|shows?|reads?|comes?|runs?)(?: at| to| near| out)*| at|:) ${ABOUT}$|\\bthey (?:\\w+ly )?(?:eat|get|sleep|weigh|log|average) ${ABOUT}$`,
  'i',
);
const LABEL = new RegExp(
  `\\b(?:weight|food|intake|calories|protein|sleep|log)[*_]*: ?${ABOUT}$`,
  'i',
);
const WAS_BEHIND =
  /^(?: (?:a|per) (?:day|night))?(?: of \w+)?(?:,? (?:(?:is |are )?gone|was|were|logged|on average|average|now|right now|at the moment|so far|since (?:\p{Lu}|the \d|last|that)|last week|yesterday|down|lighter|heavier|lost|short)\b|,? (?:on|over) the (?:last )?\d+ days)/u;
/** "The 1,640 kcal average" is a number that is there already. Not "the 45 lb bar". */
const THE =
  /\b(?:the|those|these|her|his|their|current|logged) ?(?:(?:current|logged|about|only|low) )*$/i;
const A_TOOL = /^ ?(?:bar|plates?|dumbbells?|kettlebells?|vest|sled|barbell)\b/i;

/** The question is about how things are done, or about people in general, and points at nobody. */
const POINTS =
  /\b(?:she|he|her|his|him|hers|(?:the|my|this|that|your) (?:client|one)|(?:is|was|are) (?:that|this|it)|(?:what|how) about)\b|^\W*and\b/i;
const OF_NOW =
  /\b(?:did|was|were|had|has|doing|(?:last|this|past) (?:week|month|time|block)|yesterday|today|so far|since|lately|recently|currently|now|they(?! (?:train|need|do|eat|rest)\b)|(?:do|are|have) they|their)\b/i;
const HOW = new RegExp(
  '\\b(?:how (?:do|can|should|would) (?:I|you|we|one)|how to|how (?:heavy|hard|often|long|fast|soon|early|late|slow(?:ly)?)|what (?:is|are) (?!(?:it|that|this|next|wrong|weight|sleep|protein|food|(?:the|a) (?:weight|sleep|protein|food|intake|calories|target|trend|average|numbers?|log|plan|gap|problem|reason|issue|last|next|current|latest))\\b)' +
    '|how (?:much|many) (?:\\p{L}+ )?(?:does|do|in|is (?:ideal|enough|needed|normal|typical|best|good|ok|too))(?! (?:they|it|that|this|the)\\b)\\b|how (?:much|many) (?!(?:protein|carbs?|fat|calories|kcal|sleep|hours?|food|weight|lbs?|pounds|workouts?|sessions?|days|should|did|does|is)\\b)\\p{L}+' +
    '|(?:an?|one|each|per) (?!(?:day|week|month|night|bit|lot|little|few|good|great|problem|issue|concern|better|low|high)\\b)\\p{L}{3,})',
  'iu',
);

const valueOf = (digits: string, thousand?: string): number =>
  Number(digits.replace(/,/g, '')) * (thousand ? 1000 : 1);
/** An amount with the words before and behind it. */
type Amount = { unit: number; value: number; before: string; after: string; at: number };
const plainOf = (text: string): string =>
  inDigits(text.replace(/[^\S\n]+/g, ' '))
    .replace(DATE, 'that day')
    .replace(/\bbetween ([\d.,]+k?) and (?=\d)/gi, '$1 to ');
function amountsIn(plain: string): Amount[] {
  const placed = (at: number, long: number, word: string, value: number): Amount => {
    const [before, after] = [plain.slice(0, at), plain.slice(at + long)];
    return { unit: unitOf(word), value, before, after, at };
  };
  const paired = [...plain.matchAll(AMOUNT)].flatMap((m) => {
    const [all, low, lowK, high, highK, word] = m;
    // "1.8 to 2k calories": the k stands for both. "1,840 of 2k calories": it does not.
    const first = low ? [valueOf(low, lowK ?? (valueOf(low) < 100 ? highK : undefined))] : [];
    const second = all.lastIndexOf(high);
    return [
      ...first.map((v) => placed(m.index ?? 0, all.length, word, v)),
      placed((m.index ?? 0) + second, all.length - second, word, valueOf(high, highK)),
    ];
  });
  const unitFirst = [...plain.matchAll(UNIT_FIRST)].map((m) => {
    const at = (m.index ?? 0) + m[0].lastIndexOf(m[2]);
    return placed(at, m[2].length, 'kcal', valueOf(m[2]));
  });
  return [...paired, ...unitFirst];
}

/**
 * Two percent of rounding: "about 1,850 kcal" for 1,840. Of a body weight that is 3 lb, so there it is half a pound, or
 * the rounding that is said: "about 150 lb" for 151.2.
 */
const [POUNDS, KILOS] = ['lb', 'kg'].map(unitOf);
function near({ unit, value, before }: Amount, known: number): boolean {
  const off = Math.abs(value - known) - 1e-9;
  if (known < 40 || (unit !== POUNDS && unit !== KILOS)) return off <= Math.abs(known) * 0.02;
  const said = /\b(?:about|around|roughly|nearly|almost|close to) $/i.test(before);
  if (said && value % 5 === 0) return off <= 2.5;
  return off <= (unit === KILOS && !said ? 0.25 : 0.5);
}

const HEADING = /:[\s*_]*$|^\s*#+ /;
const LIST_ITEM = /^\s*(?:[-*\u2022]|\d+[.)]) /;
const isText = ({ part }: { part: string }): boolean => /[\p{L}\p{N}]/u.test(part);

/** Whether an amount is said of the client. In an answer about the client it is, unless its sentence gives a rule. */
function isSaid(plain: string, amount: Amount, client: RegExp, generally: boolean): boolean {
  const { before, after, at } = amount;
  const [from, to] = proposalIn(plain);
  const proposed = at >= from && at < to;
  // Behind a proposal the last part tells: "look at food: Sarah averaged ...", "protein first, which was ...".
  const parts = before.slice(from).split(/[:;,](?= )|\b(?:why|that|how) /);
  const part = proposed ? parts[parts.length - 1] : before;
  const people = PEOPLE.test(part.replace(COMPARED, ' '));
  const told =
    !/\b(?:if|once|until|unless|so)\b/i.test(part) &&
    ((!people && (WAS.test(part) || WAS_BEHIND.test(after))) ||
      (proposed && ((client.test(part) && DOES.test(part)) || NOW_AT.test(before))));
  if (proposed) return told || LABEL.test(before) || (THE.test(before) && !A_TOOL.test(after));
  if (client.test(plain)) return true;
  if (RULE_AFTER.test(after) || RULE_BEFORE.test(before)) return false;
  const forPeople = FOR_PEOPLE.test(after);
  if (told || (IS.test(before) && !forPeople)) return true;
  const rule = RULE.test(plain) || A_THING.test(plain) || OF_A_LOAD.test(after);
  return !(generally || people || forPeople || rule);
}

/** The answer without the sentences whose amounts nobody gave, or the fixed line when nothing is left. */
export function checkCoachNumbers(
  reply: string,
  given: { block: string; coachWords: readonly string[]; first: string },
): string {
  const known = amountsIn(plainOf(given.block));
  const written = given.coachWords
    .flatMap((words) => [...inDigits(words).matchAll(new RegExp(NUMBER, 'g'))])
    .map(([digits]) => valueOf(digits));
  const stands = (amount: Amount): boolean =>
    known.some((k) => k.unit === amount.unit && near(amount, k.value)) ||
    written.some((n) => near(amount, n));
  const name = /^(.+), a client of this coach\./m.exec(given.block)?.[1] ?? given.first;
  const names = name.split(' ').filter((n, i) => i === 0 || !EVERYDAY_NAMES.has(n.toLowerCase()));
  const client = new RegExp(
    `(?<![\\p{L}\\p{N}])(?:${names.map((n) => n.replace(/\W/g, '.')).join('|')}|[Ss]he|[Hh]e|[Hh]ers?|[Hh]is|[Hh]im)(?![\\p{L}\\p{N}])`,
    'u',
  );
  const asked = given.coachWords[given.coachWords.length - 1] ?? '';
  const generally =
    findCoachClient([{ id: name, name }], asked).kind === 'nobody' &&
    !POINTS.test(asked) &&
    (PEOPLE.test(asked) || (HOW.test(asked) && !OF_NOW.test(asked)));
  // Each part keeps the space before it, so what stays reads as it was written.
  const parts = reply.split(
    /(?<=[.!?]["')]?)(?<!\b(?:vs|approx|e\.g|i\.e|[ap]\.m|Jan|Feb|Mar|Apr|Aug|Sept?|Oct|Nov|Dec)\.)(?=\s)|(?=\n)/,
  );
  const stay = parts
    .map(plainOf)
    .map((plain) =>
      amountsIn(plain).every((a) => stands(a) || !isSaid(plain, a, client, generally)),
    );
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
