import { SMALL_WORDS } from '../food/food.service';
import { wordRoot } from '../food/food-word-root';

/**
 * ROMAN-LOG-BOX-BE: what the client's own words hold. Roman writes one line that asks for a box; this file says whether
 * the client really said it: the food, the number, the unit, the day, and that they had it. What they did not say is never
 * filled in from the line. Pure: no database, no clock.
 */
const FRACTION_SIGNS: Record<string, string> = {
  '½': '1/2',
  '¼': '1/4',
  '¾': '3/4',
  '⅓': '1/3',
  '⅔': '2/3',
};
/** Lower case, no accents, one kind of apostrophe, and a space between a number and its unit ("6oz"). */
const plain = (text: string) =>
  text
    .replace(/[½¼¾⅓⅔]/g, (c) => ` ${FRACTION_SIGNS[c]} `)
    .toLowerCase()
    .normalize('NFD')
    .replace(/\p{M}/gu, '')
    .replace(/[\u2018\u2019`]/g, "'")
    .replace(/(\d)(?=[a-z])/g, '$1 ');
const wordsOf = (text: string) => plain(text).match(/[\p{L}\p{N}']+/gu) ?? [];
/** The words that name a food, by their roots ("eggs" is "egg"), without the small ones ("a", "of", "with"). */
export const foodRoots = (text: string): string[] => [
  ...new Set(
    (plain(text).match(/[\p{L}\p{N}]+/gu) ?? [])
      .filter((w) => !SMALL_WORDS.has(w))
      .map((w) => wordRoot(w)),
  ),
];

const COUNTS = new Map(
  (
    'a:1 an:1 one:1 two:2 three:3 four:4 five:5 six:6 seven:7 eight:8 nine:9 ten:10 eleven:11 twelve:12 fifteen:15 ' +
    'sixteen:16 twenty:20 couple:2'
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
export const numberOf = (raw: string): number => {
  const [over, under] = raw.replace(/,/g, '').split('/').map(Number);
  return under ? over / under : over;
};
/** Whether the text holds this number, in digits or words: "two", "half a", "1 1/2", "one and a half", "a dozen". */
export function saysNumber(text: string, n: number): boolean {
  const found: string[] =
    plain(text).match(/\d+\/\d+|\d+(?:,\d{3})+(?:\.\d+)?|\d*\.?\d+|[a-z]+/g) ?? [];
  const whole = found.flatMap((t) => (/^[\d.,]+$/.test(t) ? [numberOf(t)] : (COUNTS.get(t) ?? [])));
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
/** Words that say how many, not how much of what: "2 pieces", "1 large" is a count of the food's own portion. */
const JUST_A_COUNT = /^(?:serving|portion|piece|whole|each|item|large|medium|small|big)s?$/;
/** One spelling for each unit; another word ("slices", "scoop") by itself in the singular; a plain count is null. */
export function unitOf(raw: string | null | undefined): string | null {
  const w = plain(raw ?? '')
    .replace(/[^a-z ]/g, '')
    .trim();
  if (!w || JUST_A_COUNT.test(w)) return null;
  if (/^(?:fl|fluid) ?(?:oz|ounces?)$/.test(w)) return 'fl oz';
  return UNIT_OF.get(w) ?? (w.endsWith('ss') ? w : w.replace(/(?<=ss)es$|s$/, ''));
}
export const saysUnit = (text: string, unit: string): boolean =>
  wordsOf(text).some((w) => unitOf(w) === (unit === 'fl oz' ? 'oz' : unit));

const joined = (text: string) => ` ${wordsOf(text).join(' ')} `;
/** Whether the text holds these words, one after the other. */
export const says = (text: string, words: string): boolean =>
  words.trim() !== '' && joined(text).includes(joined(words));

const TO_LOG = '(?:log|track|record|enter|add|forget|mention|count|write)';
/** They did not have it ("I did not eat", "I skipped", "instead of"); "I have not logged" is no such word. */
const NOT_HAD = new RegExp(
  `\\b(?:didn'?t|did not|haven'?t|have not|hadn'?t|never|skipped|instead of|rather than)(?! (?:\\w+ )?${TO_LOG})\\b`,
);
/** They may have it later, or only ask about it. Not when the message asks to log it all the same. */
const LATER = new RegExp(
  `\\b(?:should i|could i|can i|may i|if i|going to|gonna|i will|i'll|plan(?:ning)? to|want to|wanted to|like to|` +
    `thinking (?:of|about)|tomorrow|how many|how much|calories in|protein in)(?! (?:\\w+ )?${TO_LOG})\\b`,
);
const ASKS_TO_LOG = new RegExp(`\\b${TO_LOG}\\b`);
export const asksToLog = (text: string): boolean => ASKS_TO_LOG.test(plain(text));
/** Whether every part of the message that names these words says that they did not have it, or not yet. */
export function notHad(message: string, words: string): boolean {
  const parts = plain(message)
    .split(/[.;:!?\n]+|,|\bbut\b|\bthen\b/)
    .filter((part) => says(part, words));
  return (
    parts.length > 0 &&
    parts.every((part) => {
      const before = joined(part).split(joined(words))[0];
      return NOT_HAD.test(before) || (LATER.test(before) && !asksToLog(message));
    })
  );
}

const A_DAY =
  /\b(?:yesterday|last night|night before|ago|(?:mon|tues|wednes|thurs|fri|satur|sun)day|mon|tue|tues|wed|thu|thurs|fri)\b|\d\/\d|\b(?:jan|feb|mar|apr|may|jun|jul|aug|sep|oct|nov|dec)[a-z]* \d|\bthe \d+ ?(?:st|nd|rd|th)\b/;
export const LOG_DAYS_BACK = 7;
/** The day meant, as YYYY-MM-DD: today unless the client named another; null when it lies outside the days Roman logs. */
export function dayMeant(
  asked: string | null | undefined,
  today: string,
  texts: readonly string[],
): string | null {
  const named = asked && asked !== 'today' && texts.some((t) => A_DAY.test(plain(t)));
  if (!named) return today;
  const at = (n: number) =>
    new Date(Date.parse(`${today}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);
  const day = asked === 'yesterday' ? at(-1) : asked;
  return /^\d{4}-\d{2}-\d{2}$/.test(day) && day <= today && day >= at(-LOG_DAYS_BACK) ? day : null;
}

/** The meal of the hour, as the Food tab has it (phone: kitchen.ts mealOfHour). `time` is HH:MM. */
export function mealOfHour(time: string): 'breakfast' | 'lunch' | 'dinner' | 'snack' {
  if (time < '10:30') return 'breakfast';
  if (time < '15:00') return 'lunch';
  return time >= '17:00' && time < '21:00' ? 'dinner' : 'snack';
}
