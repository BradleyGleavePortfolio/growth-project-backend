import { SMALL_WORDS } from '../food/food.service';
import { wordRoot } from '../food/food-word-root';

/**
 * ROMAN-LOGS: what the client's own words hold. Roman writes one line that names the foods; this file says whether the
 * client really said it: the number, the unit, the day, the meal, and that they had it. What they did not say is never
 * taken from the line. Pure: no database, no clock.
 */
const SIGNS: Record<string, string> = {
  '½': '1/2',
  '¼': '1/4',
  '¾': '3/4',
  '⅓': '1/3',
  '⅔': '2/3',
};
/** Lower case, no accents, one kind of apostrophe, and a space between a number and its unit ("6oz"). */
const plain = (text: string) =>
  text
    .replace(/[½¼¾⅓⅔]/g, (c) => ` ${SIGNS[c]} `)
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u2018\u2019`]/g, "'")
    .replace(/(\d)(?=[a-z])/g, '$1 ');
const wordsOf = (text: string): string[] => plain(text).match(/[\p{L}\p{N}]+/gu) ?? [];
/** The words that name a food, by their roots ("eggs" is "egg"), without the small ones ("a", "of", "with"). */
export const foodRoots = (text: string): string[] => [
  ...new Set(
    wordsOf(text)
      .filter((w) => !SMALL_WORDS.has(w))
      .map(wordRoot),
  ),
];
const namesAny = (text: string, roots: readonly string[]) =>
  foodRoots(text).some((r) => roots.includes(r));
export const namesFood = (text: string, name: string) => namesAny(text, foodRoots(name));

/** A new food starts at a comma, "and", "with" or "plus"; "one and a half" and "1,200" are one number. */
const NEXT_FOOD =
  /[;!?\n+]+|\.(?!\d)|,(?!\d{3})|\b(?:with|plus|then|but)\b|\band\b(?! (?:an? )?(?:half|quarter|third|\d+\/\d+)\b)/;
/** The part of the text that is about this food, or '' when no part names it. */
export const partAbout = (text: string, name: string): string => {
  const roots = foodRoots(name);
  return plain(text)
    .split(NEXT_FOOD)
    .filter((part) => namesAny(part, roots))
    .join(' ');
};

const COUNTS = new Map(
  (
    'a:1 an:1 one:1 two:2 couple:2 three:3 four:4 five:5 six:6 seven:7 eight:8 nine:9 ten:10 eleven:11 twelve:12 ' +
    'fifteen:15 sixteen:16 twenty:20'
  )
    .split(' ')
    .map((pair): [string, number] => [pair.split(':')[0], Number(pair.split(':')[1])]),
);
const PARTS = new Map([
  ['half', 1 / 2],
  ['quarter', 1 / 4],
  ['quarters', 1 / 4],
  ['third', 1 / 3],
  ['thirds', 1 / 3],
]);
/** "1/2", "1,200", "0.5" as a number. */
const numberOf = (raw: string): number => {
  const [over, under] = raw.replace(/,/g, '').split('/').map(Number);
  return under ? over / under : over;
};
/** Whether the text holds this number, in digits or words: "two", "half a", "1 1/2", "one and a half", "a dozen". */
export function saysNumber(text: string, n: number, name = ''): boolean {
  const found: string[] =
    plain(text).match(/\d+\/\d+|\d+(?:,\d{3})+(?:\.\d+)?|\d*\.?\d+|[a-z]+/g) ?? [];
  const roots = foodRoots(name);
  const whole = found.flatMap((t, i) => {
    if (/^[\d.,]+$/.test(t)) return [numberOf(t)];
    // "a" counts what follows it: "a good day, and toast" is no one toast.
    const near = found.slice(i + 1, i + 4).join(' ');
    const counts = !/^an?$/.test(t) || !namesAny(text, roots) || namesAny(near, roots);
    return counts ? (COUNTS.get(t) ?? []) : [];
  });
  const parts = found.flatMap((t) => (t.includes('/') ? [numberOf(t)] : (PARTS.get(t) ?? [])));
  const held = [...whole, ...parts, ...whole.flatMap((w) => parts.flatMap((p) => [w + p, w * p]))];
  const all = found.includes('dozen') ? [...held, ...held.map((v) => v * 12)] : held;
  return all.some((v) => Math.abs(v - n) <= 0.02);
}

const UNITS: Record<string, string> = {
  g: 'g gram grams gm gms',
  kg: 'kg kgs kilo kilos kilogram kilograms',
  oz: 'oz ounce ounces',
  lb: 'lb lbs pound pounds',
  ml: 'ml milliliter milliliters',
  l: 'l liter liters litre litres',
  cup: 'cup cups',
  tbsp: 'tbsp tbsps tbs tablespoon tablespoons',
  tsp: 'tsp tsps teaspoon teaspoons',
};
const UNIT_OF = new Map(
  Object.entries(UNITS).flatMap(([unit, list]) =>
    list.split(' ').map((w): [string, string] => [w, unit]),
  ),
);
/** Words that say how many, not how much of what: "1 large" is a count of the food's own portion. */
const JUST_A_COUNT = /^(?:serving|portion|whole|each|item|large|medium|small|big)s?$/;
/** One spelling for each unit; another word ("slices", "scoop") by itself in the singular; a plain count is null. */
export function unitOf(raw: string | null | undefined): string | null {
  const w = plain(raw ?? '')
    .replace(/[^a-z ]/g, '')
    .trim();
  if (!w || JUST_A_COUNT.test(w)) return null;
  if (/^(?:fl|fluid) ?(?:oz|ounces?)$/.test(w)) return 'fl oz';
  return UNIT_OF.get(w) ?? (w.endsWith('ss') ? w : w.replace(/(?<=ss|x|ch)es$|s$/, ''));
}
export const saysUnit = (text: string, unit: string): boolean =>
  wordsOf(text).some((w) => unitOf(w) === (unit === 'fl oz' ? 'oz' : unit));
export const saysWord = (text: string, word: string): boolean => wordsOf(text).includes(word);

/** An amount nobody can weigh: "a bowl of oatmeal", "some rice". Roman asks. */
const VAGUE = new Set(
  'bowl plate handful glass mug some few bit little bunch splash drizzle pile'.split(' '),
);
/** These count only right before the food ("a little bit of rice"): "a bit tired" and "a little walk" are no amount. */
const SMALL_AMOUNT = /^(?:some|few|bit|little)$/;
export const vagueIn = (text: string, name: string): string | null => {
  const isNamed = namesFood(text, name);
  return (
    plain(text)
      .split(/[.;:!?,\n]+/)
      .map(wordsOf)
      .flatMap((words) =>
        words.map((w, i) => ({ word: unitOf(w) ?? w, near: words.slice(i + 1, i + 4).join(' ') })),
      )
      .find(
        ({ word, near }) =>
          VAGUE.has(word) && (!isNamed || !SMALL_AMOUNT.test(word) || namesFood(near, name)),
      )?.word ?? null
  );
};
export const isVague = (unit: string | null) => !!unit && VAGUE.has(unit);

const TO_LOG = '(?:log|track|record|enter|add|forget|mention|count|write)';
/** They did not have it ("I did not eat", "I skipped", "instead of", "no" right before the food); "I have not logged" is no such word. */
const NOT_HAD = new RegExp(
  `\\b(?:didn'?t|did not|haven'?t|have not|hadn'?t|never|skipped|instead of|rather than)(?! (?:\\w+ )?${TO_LOG})\\b|\\bno\\s*$`,
);
/** They may have it later, or only ask about it. Not when the message asks to log it all the same. */
const LATER = new RegExp(
  `\\b(?:should i|could i|can i|may i|if i|going to|gonna|i will|i'll|plan(?:ning)? to|want to|wanted to|like to|` +
    `thinking (?:of|about)|tomorrow|how many|how much|calories in|protein in)(?! (?:\\w+ )?${TO_LOG})\\b`,
);
const ASKS_TO_LOG = new RegExp(`\\b${TO_LOG}\\b`);
/** "I didn't have time to cook so I had ...": what stands before "I had" is not about the food. "If I had" eats nothing. */
const I_ATE =
  /^.*(?<!\b(?:if|when|wish|whether|unless) )\b(?:i|we)(?:'ve| have)? (?:(?:just|only|then|also|already|actually|finally) )*(?:had|ate|drank|eaten)\b(?! (?:to|planned|wanted|never|not)\b)/s;
/** Whether every part of the message that names this food says that they did not have it, or not yet. */
export function notHad(message: string, name: string): boolean {
  const text = plain(message);
  const roots = foodRoots(name);
  const all = text
    .split(
      /[.;:!?\n]+|,|\b(?:but|then)\b|\bso\b(?! (?:many|much|far)\b)|\band (?=(?:i |just |only )*(?:had|ate|drank)\b)/,
    )
    .filter((part) => part.trim());
  const named = all.filter((part) => namesAny(part, roots));
  const parts = named.length ? named : all;
  return (
    parts.length > 0 &&
    parts.every((part) => {
      const at = [...part.matchAll(/[\p{L}\p{N}]+/gu)].find((w) => roots.includes(wordRoot(w[0])));
      const before = part.slice(0, at?.index ?? part.length).replace(I_ATE, '');
      return NOT_HAD.test(before) || (LATER.test(before) && !ASKS_TO_LOG.test(text));
    })
  );
}

/** "make it 3", "sorry, 3 eggs", "3 eggs, not 2": an earlier message is put right. */
const CORRECTS =
  /^\s*no(?:,| (?:it|that|they|i|make|only|just|\d+)\b)|\b(?:sorry|oops|actually|correction|wrong|mistake|i mean(?:t)?|make (?:it|that|them|the)|change|should (?:be|have been))\b|\bnot (?:\d|(?:one|two|three|four|five|six)\b)|\b(?:it|that|they) (?:was|were) (?:only |actually )?(?:\d|(?:one|two|three|four|five|six)\b)/;
/** "another egg", "the same for lunch": more food, not other food. */
const MORE = /\b(?:more|another|also|extra|again|too|as well|same)\b/;
/** Whether the message changes this food of an earlier one, and does not tell of food that was had besides. */
export function isCorrection(message: string, name: string): boolean {
  const about = partAbout(message, name);
  if (MORE.test(about || plain(message))) return false;
  return CORRECTS.test(plain(message)) || (!about && !/\b(?:had|ate|drank)\b/.test(plain(message)));
}

const LAST_DAY = /\b(?:yesterday|last night)\b/;
const A_DAY =
  /\b(?:yesterday|last night|night before|ago|(?:mon|tues|wednes|thurs|fri|satur|sun)day|(?:on|for|from) \d{1,2}\/\d{1,2})\b|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d|\bthe \d+ ?(?:st|nd|rd|th)\b/;
export const LOG_DAYS_BACK = 7;
export const saysDay = (text: string): boolean => A_DAY.test(plain(text));
/**
 * The day meant, as YYYY-MM-DD: today unless the client named another; null when it lies outside the days Roman logs.
 * Roman's own "today" stays: "I slept badly last night. Had two eggs" is of today.
 */
export function dayMeant(asked: string | undefined, today: string, text: string): string | null {
  const said = plain(text);
  const at = (n: number) =>
    new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const day = asked === 'yesterday' ? at(-1) : (asked ?? 'today');
  // A day after today is never read as today.
  const isNamed = day !== 'today' && (A_DAY.test(said) || (/^\d/.test(day) && day > today));
  if (!isNamed) return !asked && LAST_DAY.test(said) ? at(-1) : today;
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= today && day >= at(-LOG_DAYS_BACK) ? day : null;
}

export const MEALS = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
export type Meal = (typeof MEALS)[number];
/** "I skipped breakfast" does not say what meal the food was. */
const NO_MEAL =
  /\b(?:skip(?:ped)?|missed|no|without|instead of|(?:did(?:n't| not)|have(?:n't| not)|hadn't|never) (?:have |had |eat |eaten |ate |make )?)(?: ?(?:any |my |time for ))?\s*(?:breakfast|lunch|dinner|supper|snack)s?\b/g;
const MEAL_OF = new Map<string, Meal>([
  ...MEALS.map((m): [string, Meal] => [m, m]),
  ['supper', 'dinner'],
]);
const mealOfWord = (word: string) => MEAL_OF.get(word.replace(/s$/, ''));
/**
 * The meal the client named for each food, or null. One meal in the text is that of every food; of two, a food has the one
 * of its own part, else the one before it ("Lunch was a banana and toast") or after it ("a banana and toast for lunch").
 */
export function mealsSaid(text: string, names: readonly string[]): (Meal | null)[] {
  const said = plain(text).replace(NO_MEAL, ' ');
  const roots = names.map(foodRoots);
  const words = wordsOf(said);
  const all = new Set(words.flatMap((w) => mealOfWord(w) ?? []));
  if (all.size < 2) return names.map(() => [...all][0] ?? null);
  const parts = said.split(NEXT_FOOD);
  const meals = parts.map((part) => wordsOf(part).map(mealOfWord).find(Boolean) ?? null);
  const isMealFirst =
    words.findIndex(mealOfWord) <
    words.findIndex((w) => roots.some((list) => list.includes(wordRoot(w))));
  return roots.map((list) => {
    const i = parts.findIndex((part) => namesAny(part, list));
    if (i < 0) return null;
    const before = meals.slice(0, i).reverse().find(Boolean) ?? null;
    const after = meals.slice(i + 1).find(Boolean) ?? null;
    return meals[i] ?? (isMealFirst ? (before ?? after) : (after ?? before));
  });
}
/** The meal of the hour as the Food tab has it (phone: kitchen.ts mealOfHour). `time` is HH:MM. */
export function mealOfHour(time: string): Meal {
  if (time < '10:30') return 'breakfast';
  if (time < '15:00') return 'lunch';
  return time >= '17:00' && time < '21:00' ? 'dinner' : 'snack';
}
export const saysLastNight = (text: string): boolean => /\blast night\b/.test(plain(text));
