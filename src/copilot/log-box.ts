import { z } from 'zod';
import type { LoggedFoodEntry, FoodItem, Prisma } from '@prisma/client';
import { BUILT_TAG } from '../food/built-meal';
import { CHAIN_TAG } from '../food/food-truth';
import type { FoodResult } from '../food/food.service';
import { plainFood } from '../food/plain-foods';
import {
  foodRoots,
  isVague,
  namesFood,
  partAbout,
  saysNumber,
  saysUnit,
  saysWord,
  unitOf,
  vagueIn,
  type Meal,
} from './log-words';

/**
 * ROMAN-LOGS: the green box in Roman's chat that logs a meal after one tap. Roman's model writes only words (a <log> line);
 * the server finds each food in the app's food list and does every sum. No food, no number. The box is kept in the message
 * (RomanMessage.copilot.box); Roman logs nothing: the phone saves through POST /log/food with a line's key.
 */
export const LOG_BOX = 5;

/** `x-roman-copilot` is a list of numbers ("5", "1,5"): 1 is Path Copilot, 5 the log box. Unknown ones are ignored. */
export const copilotNumbers = (raw: unknown): Set<number> =>
  new Set(
    (typeof raw === 'string' ? raw.split(',') : [])
      .map((n) => n.trim())
      .filter((n) => /^\d{1,2}$/.test(n))
      .map(Number),
  );

/** What Roman says in the chat's text. The phone draws the box in its place. */
export const LOG_SAY = {
  box: 'Here is what I would log. Nothing is logged until you confirm.',
  none: 'Nothing was logged. Tell me what you had, and how much.',
  day: 'I can log today and the last 7 days. You can add other days in Food.',
  down: 'I cannot reach the food list right now. You can add it in Food.',
  /** Foods of two meals in one message: the box holds the first meal. */
  meal: 'This box is for one meal. Tell me the next meal after it.',
  /** To an app without the box. */
  old: 'I cannot log it on this version of the app. You can add it in Food.',
} as const;
/** A correction of a food that is in the log already. The meals as the Food tab names them. */
export const saysLogged = (meal: Meal): string =>
  `That is already logged. You can change it in Food, under ${meal === 'snack' ? 'Snacks' : `${meal[0].toUpperCase()}${meal.slice(1)}`}.`;

/** The log section of Roman's system prompt, on a turn of an app that draws the box. */
export const LOG_SECTION = [
  '# LOG BOX',
  'The app can show the client a box that logs food after they tap Confirm. You log nothing yourself, and you never say that',
  'something was logged. When the client says they had a food or a drink, or asks you to log one, end the reply with exactly',
  'one line:',
  '<log>{"foods":[{"name":"eggs","amount":2},{"name":"oatmeal","amount":1,"unit":"bowl"}],"day":"today"}</log>',
  'If that is all they said, write only this line. Name each food in their own words, spelled right, without the amount; PB is',
  'peanut butter. Give an amount and a unit only when they said them, with their unit ("slice", "bowl", "oz"). At most 8 foods.',
  'The day is "today", "yesterday" or YYYY-MM-DD, the day they had it. One line is one meal: when they name two, write the foods',
  'of the first one, and ask for the next one after it. When they change an amount or a food of an earlier message, write the',
  'line again with that food, and in "instead_of" the food it replaces: {"name":"eggs","amount":3,"instead_of":"eggs"}.',
  'No line for a question, a wish, a plan, a recipe, a food they did not have, or water. Never write calories or protein of',
  'these foods: the app finds them.',
].join('\n');

const askedSchema = z.object({
  foods: z
    .array(
      z.object({
        name: z.string().trim().min(1).max(80),
        amount: z.number().positive().max(5000).nullish(),
        unit: z.string().max(24).nullish(),
        instead_of: z.string().max(80).nullish(),
      }),
    )
    .min(1)
    .max(8),
  day: z.string().max(10).nullish(),
});
export type LogAsked = z.infer<typeof askedSchema>;

/** Takes Roman's log line out of the reply (also an unclosed one). `isAsked`: there was one, whatever it held. */
export function splitLogReply(raw: string): {
  text: string;
  asked: LogAsked | null;
  isAsked: boolean;
} {
  let body: string | null = null;
  const text = raw
    .replace(/<log>([\s\S]*?)<\/log>/gi, (_, line: string) => {
      body ??= line;
      return '';
    })
    .replace(/<log>[\s\S]*$/i, () => {
      body ??= '';
      return '';
    })
    .replace(/<\/log>/gi, '')
    .trim();
  let asked: LogAsked | null = null;
  try {
    asked = body === null ? null : (askedSchema.safeParse(JSON.parse(body)).data ?? null);
  } catch {
    // Not JSON: no box.
  }
  return { text, asked, isAsked: body !== null };
}

/** "I have logged it": Roman never logs, so it never says so. "You logged 1,900" stays. */
const OWN_CLAIM =
  /\bI(?:['’]ve| have)?(?: just| now| already)? (?:logged|added|recorded|saved|tracked|entered)\b/i;
/** "It is logged", "I changed it": beside a log line only. Elsewhere it is an answer ("Did my breakfast log?"). */
const CLAIM =
  /\b(?:I(?:['’]ve| have)?(?: just| now| already)? (?:updated|changed|corrected)|(?:it|that|this|they|these|those)(?:['’]s| is| are| has been| have been)(?: now| all| already)? (?:logged|recorded|tracked|saved|updated|changed|corrected))\b/i;
const OWN_NUMBER = /\d.*\b(?:k?cals?|calories|protein|carbs?|fat)\b/i;
/** Roman's own sentences without one that claims a log, or gives numbers for a food of the box. `isLine`: it wrote a log line. */
export function withoutClaims(text: string, foods: readonly string[], isLine: boolean): string {
  const isOut = (s: string) =>
    OWN_CLAIM.test(s) ||
    (isLine && CLAIM.test(s)) ||
    (OWN_NUMBER.test(s) && foods.some((f) => namesFood(s, f)));
  const all = text.match(/[^.!?\n]+(?:[.!?]+(?=\s|$)|[.!?](?=\S)|\n|$)+\s*/g) ?? [];
  // A point inside a number ends no sentence: join what was cut there.
  const whole: string[] = [];
  for (const part of all) {
    if (/\d\.$/.test(whole[whole.length - 1] ?? '')) whole[whole.length - 1] += part;
    else whole.push(part);
  }
  return whole.some(isOut)
    ? whole
        .filter((s) => !isOut(s))
        .join('')
        .trim()
    : text;
}

// ─── A food and how much of it ──────────────────────────────────────────────

export type LogSource = 'usda' | 'label' | 'open_food_facts' | 'restaurant' | 'own' | null;
/** So much of a food, counted as the phone counts it (utils/log/macros.ts), and what the phone saves it with. */
export interface LogPortion {
  /** "2 large", "1 slice", "1½ cups". */
  label: string;
  quantity: number;
  unit: string;
  grams: number | null;
  kcal: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  save: {
    food_item_id: string;
    quantity_multiplier: number;
    original_quantity: number;
    original_unit: string;
  } | null;
}
export interface LogFood extends LogPortion {
  name: string;
  brand: string | null;
  source: LogSource;
  /** The number of the source: "usda:173424", "off:0123456789". */
  source_id: string | null;
  /** The food as GET /foods/search gives it, for the amount page; null on a logged line. */
  item: FoodResult | null;
}
export interface LogLine {
  /** Roman's word for it. */
  asked: string;
  /**
   * ready: one tap logs `food`. choose: several foods fit, `options`. ask_amount: `food` fits, and how much is not known:
   * `measures` (none: the phone opens the amount page in grams). not_found: no food, no number.
   */
  status: 'ready' | 'choose' | 'ask_amount' | 'not_found';
  /** False: the client did not say how much, and `food` is one usual portion. The phone asks in gold. */
  amount_said: boolean;
  /** The client's word for an amount without a weight: "bowl", "some". */
  vague: string | null;
  food: LogFood | null;
  options: LogFood[];
  measures: LogPortion[];
}
/** What the message keeps. */
export interface StoredLogBox {
  v: 1;
  day: string;
  meal: Meal;
  /** False when Roman wrote a sentence of its own, which stays above the box. */
  replaces_text: boolean;
  expires_at: string;
  dismissed_at: string | null;
  /** Lines the client took out before Confirm. */
  removed: number[];
  lines: LogLine[];
  /** The key of a line that came from an older box; null or none: its own (lineKey). */
  keys?: (string | null)[];
  /** Lines that a newer box took over (a correction): they are logged there, under the same key. */
  moved?: number[];
}
/** What the message keeps, as plain JSON. */
export const asJson = (value: object): Prisma.InputJsonObject => JSON.parse(JSON.stringify(value));
export const storedLogBoxOf = (copilot: unknown): StoredLogBox | null => {
  const box = (copilot as { box?: StoredLogBox } | null | undefined)?.box;
  return box?.v === 1 && Array.isArray(box.lines) ? box : null;
};

const OZ = 28.3495;
const VOLUMES: Record<string, number> = { cup: 8, tbsp: 0.5, tsp: 1 / 6 };
const FULL: Record<string, string> = {
  ...{ g: 'gram', oz: 'ounce', lb: 'pound', cup: 'cup', tbsp: 'tablespoon', tsp: 'teaspoon' },
  ...{ 'fl oz': 'fluid ounce', ml: 'ml', serving: 'serving' },
};
const FRACTIONS: [number, string][] = [
  [1 / 4, '¼'],
  [1 / 3, '⅓'],
  [1 / 2, '½'],
  [2 / 3, '⅔'],
  [3 / 4, '¾'],
];
const shown = (n: number): string => {
  const whole = Math.floor(n + 0.02);
  const part = FRACTIONS.find(([v]) => Math.abs(n - whole - v) <= 0.02)?.[1];
  return part ? `${whole || ''}${part}` : String(Math.round(n * 100) / 100);
};
/** Words behind a count that stay as they are: "2 large", "4 ounces cooked". */
const NO_PLURAL = /^(?:inch|extra|large|medium|small|big|whole|white|raw|cooked|dry|drained|ml)$/;
const many = (n: number, word: string) => {
  const one = word.replace(/(?<=ss|x|ch)es$|(?<=[^s])s$/, '');
  return n <= 1 || NO_PLURAL.test(word) ? one : `${one}${/(?:ss|x|ch)$/.test(one) ? 'es' : 's'}`;
};

/** "2 slices (16g)" is 2 of "slices"; "1/2 cup dry (40g)" is half a cup, `measure` cup. "6 inch sub" is one sub: inch is a measure. */
function servingOf(text: string): { count: number; words: string[]; measure: string | null } {
  const [, number = '1', rest = 'serving'] =
    /^\s*(\d+\/\d+|\d+(?:\.\d+)?)\s*([a-z][^(,]*)/i.exec(text) ?? [];
  // "1 each taco" is a taco; "1 item 3.1 oz" an item.
  const words = rest
    .toLowerCase()
    .replace(/^each\s+(?=[a-z])|\s\d.*$/g, '')
    .trim()
    .split(/\s+/);
  const [over, under] = number.split('/').map(Number);
  const isFluid = /^(?:fl|fluid)$/.test(words[0]) && words.length > 1;
  const unit = unitOf(isFluid ? 'fl oz' : words[0]);
  // "1 oz slice": a slice of an ounce.
  const isPiece = !!words[1] && /^(?:slice|piece|bar|patty)/.test(words[1]);
  const measure = unit && (FULL[unit] || unit === 'inch') && !isPiece ? unit : null;
  return {
    count: (under ? over / under : over) || 1,
    words: measure ? words.slice(isFluid ? 2 : 1) : isPiece ? words.slice(1) : words,
    measure,
  };
}
const servingLabel = (food: FoodResult, servings: number): string => {
  const { count, words, measure } = servingOf(food.serving_description);
  const n = servings * count;
  const [first, ...rest] = measure ? [FULL[measure] ?? measure, ...words] : words;
  return [shown(n), many(n, first), ...rest].join(' ');
};

const measureGrams = (food: FoodResult, unit: string) =>
  ({ cup: food.cup_grams, tbsp: food.tbsp_grams, tsp: food.tsp_grams })[unit];
/** The phone's rule (utils/log/macros.ts quantityMultiplier), or null where nobody knows what it weighs. */
function multiplierOf(food: FoodResult, quantity: number, unit: string): number | null {
  const isServing = food.nutrient_basis === 'PER_SERVING';
  if (unit === 'serving' && isServing) return quantity;
  const basis = isServing ? food.serving_size_grams : 100;
  const each =
    unit === 'g'
      ? 1
      : unit === 'oz'
        ? OZ
        : unit === 'serving'
          ? food.serving_size_grams
          : measureGrams(food, unit);
  return each && basis ? (quantity * each) / basis : null;
}

/** So much of this food with its numbers, or null when it cannot be weighed or is more than one entry may hold. */
export function portionOf(
  food: FoodResult,
  quantity: number,
  unit: string,
  label?: string,
): LogPortion | null {
  const times = multiplierOf(food, quantity, unit);
  // The bounds of POST /log/food.
  if (times === null || times < 0.001 || times > 50) return null;
  const basis = food.nutrient_basis === 'PER_SERVING' ? food.serving_size_grams : 100;
  return {
    label:
      label ??
      (unit === 'serving'
        ? servingLabel(food, quantity)
        : `${shown(quantity)} ${many(quantity, FULL[unit] ?? unit)}`),
    quantity: Math.round(quantity * 1000) / 1000,
    unit,
    grams: basis ? Math.round(times * basis * 10) / 10 : null,
    // Rounded line by line, as Food adds them (phone utils/log/dailyEntry.ts).
    kcal: Math.round(food.calories * times),
    protein_g: Math.round(food.protein_g * times),
    carbs_g: Math.round(food.carbs_g * times),
    fat_g: Math.round(food.fat_g * times),
    save: {
      food_item_id: food.id,
      quantity_multiplier: times,
      original_quantity: Math.round(quantity * 1000) / 1000,
      original_unit: unit,
    },
  };
}

/** How much the client said they had. */
export interface SaidAmount {
  /** Undefined: nothing was said. */
  amount?: number;
  unit: string | null;
  size: string | null;
  vague: string | null;
}
const SIZE = /^(small|medium|large|whole)$/;
/** Roman's amount for one food, as far as the client's own words hold it. `earlier`: what they wrote before this message. */
export function saidAmount(
  { name, amount, unit: rawUnit }: LogAsked['foods'][number],
  message: string,
  earlier: string,
  isOnly: boolean,
): SaidAmount {
  const isNamed = namesFood(message, name);
  // "make it 200 g": this message first, and for what it does not say the one that named the food.
  const texts = isNamed
    ? [isOnly ? message : partAbout(message, name)]
    : [message, partAbout(earlier, name)];
  const text = texts.find((t) => amount && saysNumber(t, amount, name));
  const size = SIZE.exec((rawUnit ?? '').trim().toLowerCase())?.[1] ?? null;
  const unit = unitOf(rawUnit);
  const saidUnit = unit && texts.some((t) => saysUnit(t, unit)) ? unit : null;
  const said = {
    amount: text === undefined ? undefined : (amount ?? undefined),
    unit: saidUnit,
    size: size && texts.some((t) => saysWord(t, size)) ? size : null,
  };
  const isCounted = said.amount !== undefined && (said.amount !== 1 || (saidUnit ?? said.size));
  const vague = isVague(saidUnit)
    ? saidUnit
    : isCounted
      ? null
      : (texts.map((t) => vagueIn(t, name)).find(Boolean) ?? null);
  return vague ? { unit: null, size: null, vague } : { ...said, vague: null };
}

/** The food of a plain everyday word with this amount: its row and, where USDA weighed one of it, its grams. */
function everyday(name: string, { amount = 1, unit, size }: Omit<SaidAmount, 'vague'>) {
  const n = Math.round(amount * 100) / 100;
  if (unit === null || unit === 'piece')
    return plainFood([n, size, name].filter(Boolean).join(' '));
  const asked = ({ lb: ['oz', n * 16], kg: ['g', n * 1000] } as const)[unit as 'lb'] ?? [unit, n];
  return /^(?:g|oz|cup|tbsp|tsp|slice)$/.test(asked[0])
    ? plainFood(name, { unit: asked[0] as 'g', quantity: asked[1] })
    : null;
}
const isRow = (food: FoodResult, row: string | number | undefined) =>
  row !== undefined &&
  food.basic_food &&
  (typeof row === 'number' ? food.tags.includes(`usda:${row}`) : food.name === row);

/** What to type into the food search for one food: a plain everyday word with its amount, for that may mean another row. */
export function searchText(name: string, said: SaidAmount): string {
  const { amount, unit, size } = said;
  if (amount === undefined || !everyday(name, said)) return name;
  const n = Math.round(amount * (unit === 'lb' ? 16 : unit === 'kg' ? 1000 : 1) * 100) / 100;
  const typed = unit === 'lb' ? 'oz' : unit === 'kg' ? 'g' : unit;
  return [n, typed ?? size, name].filter(Boolean).join(' ');
}

const inServings = (food: FoodResult, grams: number, label: string) => {
  const servings = grams / food.serving_size_grams;
  const near = Math.round(servings * 4) / 4;
  return near > 0 && Math.abs(servings - near) <= near / 100
    ? portionOf(food, near, 'serving', label)
    : portionOf(food, Math.round(grams * 10) / 10, 'g', label);
};
/** This food in the amount the client said, or null when nobody knows what that weighs. */
function saidPortion(food: FoodResult, name: string, said: SaidAmount): LogPortion | null {
  const { amount = 1, unit, size } = said;
  const plain = everyday(name, said);
  const { count, words, measure } = servingOf(food.serving_description);
  if (plain?.grams && isRow(food, plain.row)) {
    const what = unit === 'slice' || unit === 'piece' ? many(amount, unit) : size;
    const own =
      unit || size || measure || words[0] === 'serving'
        ? [shown(amount), what].filter(Boolean).join(' ')
        : '';
    return inServings(
      food,
      plain.grams,
      own || servingLabel(food, plain.grams / food.serving_size_grams),
    );
  }
  if (size) return words.includes(size) ? portionOf(food, amount / count, 'serving') : null;
  if (unit === null) return measure ? null : portionOf(food, amount / count, 'serving');
  // A drink listed by the fluid ounce: "12 oz of beer" is no weight.
  const fluid = unit === 'fl oz' || (unit === 'oz' && measure === 'fl oz') ? 1 : VOLUMES[unit];
  if (fluid && measure === 'fl oz')
    return portionOf(
      food,
      (amount * fluid) / count,
      'serving',
      `${shown(amount)} ${many(amount, FULL[unit === 'oz' ? 'fl oz' : unit])}`,
    );
  if (unit === 'fl oz') return portionOf(food, amount / 8, 'cup');
  if (unit === 'lb') return portionOf(food, amount * 16, 'oz');
  if (unit === 'kg') return portionOf(food, amount * 1000, 'g');
  if (FULL[unit]) return portionOf(food, amount, unit);
  return unit === measure || words.some((w) => unitOf(w) === unit)
    ? portionOf(food, amount / count, 'serving')
    : null;
}
/** One usual portion: the list's own, or one of it where the list has only a weight ("1 slice" of toast, not "1 oz"). */
function usualPortion(food: FoodResult, name: string): LogPortion | null {
  const { measure } = servingOf(food.serving_description);
  const bare = plainFood(name);
  const isWeight = measure === 'oz' || measure === 'fl oz' || measure === 'g';
  const slice = isWeight ? plainFood(name, { unit: 'slice', quantity: 1 }) : null;
  const one = isWeight ? plainFood(`1 ${name}`) : null;
  const label = `1 ${name.replace(/oes$/i, 'o').replace(/(?<=[^s])s$/i, '')}`;
  if (slice?.grams && isRow(food, slice.row)) return inServings(food, slice.grams, '1 slice');
  if (bare?.grams && isRow(food, bare.row)) return inServings(food, bare.grams, label);
  if (one?.grams && isRow(food, one.row)) return inServings(food, one.grams, label);
  return portionOf(food, 1, 'serving');
}
/** The food's own measures to pick from when the client's word has no weight. */
function measuresOf(food: FoodResult): LogPortion[] {
  const { count, measure } = servingOf(food.serving_description);
  const isSpoon = measure === 'tbsp' || measure === 'tsp';
  const isNoPortion = measure === 'g' || food.serving_size_grams === 100;
  const list: [number, string][] =
    isSpoon && food.tbsp_grams
      ? [
          [1, 'tsp'],
          [1, 'tbsp'],
          [2, 'tbsp'],
        ]
      : measure && food.cup_grams
        ? [1, 1.5, 2].map((n) => [n, 'cup'])
        : isNoPortion
          ? []
          : measure === 'fl oz'
            ? [8, 12, 16].map((n) => [n / count, 'serving'])
            : [1, 2, 3].map((n) => [measure === 'inch' ? n : n / count, 'serving']);
  return list.flatMap(([n, unit]) => portionOf(food, n, unit) ?? []);
}

const SOURCE_TAG = /^(?:usda|off):/;
/** Where the numbers come from. `isOwn`: the client made this food. */
function sourceOf(food: FoodResult, isOwn: boolean): Pick<LogFood, 'source' | 'source_id'> {
  const id = /^(usda|off)_(.+)$/.exec(food.id);
  const source_id = id ? `${id[1]}:${id[2]}` : (food.tags.find((t) => SOURCE_TAG.test(t)) ?? null);
  const source: LogSource =
    food.tags.includes(CHAIN_TAG) || food.tags.includes(BUILT_TAG)
      ? 'restaurant'
      : isOwn
        ? 'own'
        : food.basic_food
          ? 'usda'
          : source_id?.startsWith('off:')
            ? 'open_food_facts'
            : source_id
              ? 'label'
              : null;
  return { source, source_id };
}
const logFood = (food: FoodResult, portion: LogPortion, own: ReadonlySet<string>): LogFood => ({
  name: food.name,
  brand: food.brand_or_restaurant,
  ...portion,
  ...sourceOf(food, own.has(food.id)),
  item: { ...food, search_aliases: [] },
});

// ─── Which food ─────────────────────────────────────────────────────────────

const nameRoots = (food: FoodResult) =>
  foodRoots([food.name, food.brand_or_restaurant ?? '', ...food.search_aliases].join(' '));
/** 3: the asked words are its whole name; 2: the part before the first comma; 1: some of it; 0: an asked word is missing. */
function fit(food: FoodResult, roots: readonly string[]): number {
  const all = nameRoots(food);
  // "Pork, cured, ham -- water added" is no water: the front of the name must hold one of the words.
  const front = foodRoots(
    [
      food.brand_or_restaurant ?? '',
      ...food.search_aliases,
      ...food.name.split(',').slice(0, 2),
    ].join(' '),
  );
  if (
    !roots.length ||
    !roots.every((r) => all.includes(r)) ||
    !roots.some((r) => front.includes(r))
  )
    return 0;
  const isAsked = (text: string) => foodRoots(text).every((r) => roots.includes(r));
  return isAsked(food.name) ? 3 : isAsked(food.name.split(',')[0]) ? 2 : 1;
}
/** In front of a food's own name: "Snacks, granola bars", "McDONALD'S, Side Salad". */
const SHELF = /^(?:Fast [Ff]oods?|Snacks?|Restaurant|(?:Mc)?[A-Z][A-Z'&. -]+), /;
/** The asked words are all of the food's own name ("Big Mac" of "McDonald's Big Mac"), not some of it ("red wine" of "Vinegar, red wine"). */
function isWhole(food: FoodResult, roots: readonly string[]): boolean {
  const known = [...roots, ...foodRoots(food.brand_or_restaurant ?? '')];
  const [own] = food.name.replace(SHELF, '').split(/[,;]/);
  return foodRoots(own).every((r) => known.includes(r));
}

/** A food of the client's own log, and how often it is there. */
export interface LoggedBefore {
  food: FoodResult;
  times: number;
}
/** What the client logs by this name ("butter" is not peanut butter): one food that is there alone, or twice as often as the next. */
export function usualFood(name: string, logged: readonly LoggedBefore[]): FoodResult | null {
  const roots = foodRoots(name);
  const [first, second] = logged
    .filter(({ food }) => fit(food, roots) >= (roots.length > 1 ? 1 : 2))
    .sort((a, b) => b.times - a.times);
  return first && (!second || first.times >= 2 * second.times) ? first.food : null;
}

/** One line of the box from the foods found. */
export function lineOf(
  name: string,
  said: SaidAmount,
  usual: FoodResult | null,
  found: { results: readonly FoodResult[]; corrected_query?: string },
  own: ReadonlySet<string>,
): LogLine {
  const line = { asked: name, amount_said: false, vague: said.vague };
  const none = { food: null, options: [], measures: [] };
  const roots = foodRoots(name);
  const corrected = foodRoots(found.corrected_query ?? name);
  const row =
    (said.amount === undefined ? null : everyday(name, said))?.row ?? plainFood(name)?.row;
  const ranked = found.results
    .map((food) => ({
      food,
      rank: isRow(food, row) ? 4 : Math.max(fit(food, roots), fit(food, corrected)),
    }))
    .filter(({ rank }) => rank > 0)
    .sort((a, b) => b.rank - a.rank);
  const foods = [...(usual ? [usual] : []), ...ranked.map((r) => r.food)];
  if (!foods.length) return { ...line, ...none, status: 'not_found' };
  const ask = (food: FoodResult): LogLine => {
    const portion = usualPortion(food, name) ?? portionOf(food, 100, 'g');
    if (!portion) return { ...line, ...none, status: 'not_found' };
    return {
      ...line,
      status: 'ask_amount',
      food: logFood(food, portion, own),
      options: [],
      measures: measuresOf(food),
    };
  };
  // Only some of the food's name is never taken by itself: "Which one?".
  const isLoose =
    !usual &&
    ranked[0].rank === 1 &&
    ![roots, corrected].some((asked) => isWhole(ranked[0].food, asked));
  if (said.vague && !isLoose) return ask(foods[0]);

  const isOne = said.amount === undefined || (said.amount === 1 && !said.unit && !said.size);
  const weigh = (food: FoodResult, isUsual = false) => {
    const exact = said.amount === undefined ? null : saidPortion(food, name, said);
    // "a curry" of a food listed by the cup: one usual portion, and the phone asks whether it is right.
    const portion = exact ?? (isOne || isUsual ? usualPortion(food, name) : null);
    return portion && { food: logFood(food, portion, own), isSaid: exact !== null };
  };
  const ready = ({ food, isSaid }: { food: LogFood; isSaid: boolean }): LogLine => ({
    ...line,
    ...none,
    status: 'ready',
    amount_said: isSaid,
    food,
  });
  const first = usual && weigh(usual);
  if (first) return ready(first);
  const weighAll = (isUsual: boolean) =>
    ranked.flatMap(({ food, rank }) => {
      const w = weigh(food, isUsual);
      return w ? [{ ...w, rank }] : [];
    });
  const exact = weighAll(false);
  const weighed = exact.length ? exact : weighAll(isLoose);
  if (!weighed.length) return ask(foods[0]);
  const [best] = weighed;
  const peers = weighed.filter(({ rank }) => rank === best.rank).slice(0, 3);
  const isSame = peers.every(
    ({ food }) => Math.abs(food.kcal - best.food.kcal) <= 0.1 * best.food.kcal,
  );
  if (best.rank === 4 || (isSame && !isLoose)) return ready(best);
  return {
    ...line,
    ...none,
    status: 'choose',
    amount_said: peers.every(({ isSaid }) => isSaid),
    options: peers.map(({ food }) => food),
  };
}

// ─── What the phone reads ───────────────────────────────────────────────────

export type Entry = LoggedFoodEntry & { food_item: FoodItem };
/** What a saved row holds: the client may have changed the food or the amount before Confirm. */
const entryFood = (e: Entry, food: FoodResult, line: LogLine, clientId: string): LogFood => {
  const offered = [line.food, ...line.options].find(
    (f) =>
      f?.name === food.name &&
      Math.abs((f.save?.quantity_multiplier ?? 0) - e.quantity_multiplier) < 0.0001,
  );
  if (offered) return offered;
  const unit = e.original_unit ?? 'serving';
  const portion = portionOf(food, e.original_quantity ?? e.quantity_multiplier, unit);
  const times = e.quantity_multiplier;
  const basis = food.nutrient_basis === 'PER_SERVING' ? food.serving_size_grams : 100;
  return {
    name: food.name,
    brand: food.brand_or_restaurant,
    label: portion?.label ?? '',
    quantity: e.original_quantity ?? times,
    unit,
    grams: basis ? Math.round(times * basis * 10) / 10 : null,
    kcal: Math.round(food.calories * times),
    protein_g: Math.round(food.protein_g * times),
    carbs_g: Math.round(food.carbs_g * times),
    fat_g: Math.round(food.fat_g * times),
    save: null,
    ...sourceOf(food, e.food_item.created_by_user_id === clientId),
    item: null,
  };
};

export interface LogBoxView {
  /** The message's id. */
  id: string;
  kind: 'log';
  state: 'waiting' | 'part' | 'done' | 'dismissed' | 'expired';
  replaces_text: boolean;
  day: string;
  meal: Meal;
  expires_at: string;
  lines: Array<LogLine & { key: string; entry_id: string | null; removed: boolean }>;
  /** The sum of the lines with a number, each rounded; null when none has one. */
  total: { kcal: number; protein_g: number } | null;
}
export const lineKey = (messageId: string, line: number) => `${messageId}:${line}`;
/** The one-time key a line is logged under. */
export const keyOfLine = (id: string, box: StoredLogBox, line: number) =>
  box.keys?.[line] ?? lineKey(id, line);

/** A box of this chat as it stands, for a message that corrects it. */
export interface BoxBefore {
  id: string;
  box: StoredLogBox;
  view: LogBoxView;
}
const isSameFood = (a: string, b: string, whole: boolean) => {
  const [x, y] = [foodRoots(a), foodRoots(b)];
  const isIn = (p: string[], q: string[]) => p.length > 0 && p.every((r) => q.includes(r));
  return whole ? isIn(x, y) && isIn(y, x) : isIn(x, y) || isIn(y, x);
};
/** Where a food stands in these boxes, newest first: by its whole name, else by some of it ("eggs" of "scrambled eggs"). */
export function lineBefore(
  name: string,
  boxes: readonly BoxBefore[],
  taken: ReadonlySet<string>,
): { from: BoxBefore; at: number } | null {
  for (const from of boxes)
    for (const whole of [true, false]) {
      const at = from.view.lines.findIndex(
        (l) => !l.removed && !taken.has(l.key) && isSameFood(l.asked, name, whole),
      );
      if (at >= 0) return { from, at };
    }
  return null;
}

/** The box as it stands now: what is logged is read from the client's rows by the lines' keys, never kept in the box. */
export function logBoxView(
  id: string,
  box: StoredLogBox,
  entries: readonly Entry[],
  foodOf: (row: FoodItem) => FoodResult,
  clientId: string,
  now: Date,
): LogBoxView {
  const isMoved = (i: number) => !!box.moved?.includes(i);
  const entryOf = (i: number) =>
    isMoved(i) ? undefined : entries.find((e) => e.client_uuid === keyOfLine(id, box, i));
  // Every line lives on in a newer box: this one is over, and cannot be confirmed.
  const isReplaced =
    !!box.moved?.length &&
    box.lines.every((_, i) => !entryOf(i) && (isMoved(i) || box.removed.includes(i)));
  const lines = box.lines.map((line, i) => {
    const key = `${keyOfLine(id, box, i)}${isMoved(i) ? ':moved' : ''}`;
    const entry = entryOf(i);
    const removed = !entry && (box.removed.includes(i) || (isMoved(i) && !isReplaced));
    return entry
      ? {
          ...line,
          food: entryFood(entry, foodOf(entry.food_item), line, clientId),
          options: [],
          measures: [],
          key,
          entry_id: entry.id,
          removed,
        }
      : { ...line, key, entry_id: null, removed };
  });
  const logged = lines.filter((l) => l.entry_id);
  const isOpen = lines.some((l) => !l.entry_id && !l.removed && l.status !== 'not_found');
  const state = logged.length
    ? isOpen
      ? 'part'
      : 'done'
    : isReplaced
      ? 'expired'
      : box.dismissed_at
        ? 'dismissed'
        : now.toISOString() >= box.expires_at
          ? 'expired'
          : 'waiting';
  const counted = (state === 'done' ? logged : lines).filter(
    (l) => !l.removed && (l.entry_id || l.status === 'ready') && l.food,
  );
  const sum = (of: 'kcal' | 'protein_g') => counted.reduce((n, l) => n + (l.food?.[of] ?? 0), 0);
  const saved = entries.find((e) => e.client_uuid === logged[0]?.key);
  return {
    id,
    kind: 'log',
    state,
    replaces_text: box.replaces_text,
    day: saved ? saved.date.toISOString().slice(0, 10) : box.day,
    meal: saved?.meal_type ?? box.meal,
    expires_at: box.expires_at,
    lines,
    total: counted.length ? { kcal: sum('kcal'), protein_g: sum('protein_g') } : null,
  };
}
