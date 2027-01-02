// Natural-language quantity/unit extractor for food search queries.
//
// Users type things like "6oz chicken breast", "1/2 cup oats", "2 slices
// bread". Previously the entire string went through trigram similarity,
// which both produced bad matches and forced the user to re-enter the
// quantity in the picker. This module pulls the leading number + unit out
// of the query and hands the remaining noun phrase to the upstream search,
// leaving the quantity/unit for mobile to pre-fill.
//
// The regex is intentionally narrow — it only matches a number (decimal or
// fraction) followed by a known unit followed by at least one more token.
// Anything else falls through to "no parse, use the whole query as the food
// name", which is the safe default (one exception: a count of pieces, PIECES_RE). We do NOT try to extract brands, adjectives,
// or compound quantities ("1 cup of oats AND a banana") — those are out of
// scope for the Trainerize-grade floor (see audit §9 / §10).

export type CanonicalUnit = 'g' | 'oz' | 'cup' | 'tbsp' | 'tsp' | 'slice' | 'piece';

export interface ParsedFoodQuery {
  /** Numeric quantity if one was parsed (e.g. 0.5 for "1/2"). */
  quantity?: number;
  /** Canonical unit (plural/synonyms folded). */
  unit?: CanonicalUnit;
  /** Remaining food noun phrase, trimmed, to send to upstream search. */
  foodName: string;
  /** SEARCH-2: so many of the food's own portions: 1 for "a glass of milk", 2 for "2 cans tuna". */
  portions?: number;
  /** SEARCH-3: "plate" also for a bowl and a serving: what is eaten cooked is weighed cooked there. A wine bottle is no glass. */
  vessel?: 'plate' | 'bottle';
  /** SEARCH-3: how many packages `quantity` is the sum of: 2 for "2 cans of tuna 5 oz". Absent for one. */
  packages?: number;
}

// Plural / synonym → canonical unit. Lowercased; longest forms first to
// avoid partial matches (e.g. "tablespoons" before "tablespoon").
const UNIT_MAP: Record<string, CanonicalUnit> = {
  grams: 'g',
  gram: 'g',
  g: 'g',
  oz: 'oz',
  ounces: 'oz',
  ounce: 'oz',
  cups: 'cup',
  cup: 'cup',
  tablespoons: 'tbsp',
  tablespoon: 'tbsp',
  tbsp: 'tbsp',
  tbs: 'tbsp',
  teaspoons: 'tsp',
  teaspoon: 'tsp',
  tsp: 'tsp',
  slices: 'slice',
  slice: 'slice',
  pieces: 'piece',
  piece: 'piece',
};

// FOOD-WORDS-SMALL-BE: pounds and kilos, read as so many ounces and grams: the units every reader of the answer knows.
const LARGE_UNITS: Record<string, readonly [CanonicalUnit, number]> = {
  ...{ lb: ['oz', 16], lbs: ['oz', 16], pound: ['oz', 16], pounds: ['oz', 16] },
  ...{ kg: ['g', 1000], kgs: ['g', 1000], kilo: ['g', 1000], kilos: ['g', 1000] },
  ...{ kilogram: ['g', 1000], kilograms: ['g', 1000] },
  // SEARCH-2: "2 dozen eggs", "a couple of eggs".
  ...{ dozen: ['piece', 12], couple: ['piece', 2] },
};

// Sorted longest-first to anchor regex greedily on multi-letter units.
const UNIT_ALTERNATION = [...Object.keys(UNIT_MAP), ...Object.keys(LARGE_UNITS)]
  .sort((a, b) => b.length - a.length)
  // "1 pound cake" is one cake of that name.
  .map((unit) => (unit === 'pound' ? 'pound(?!\\s+cakes?\\b)' : unit))
  .join('|');

// Allow: decimal ("0.5", "1.25"), fraction ("1/2", "3/4", "1 1/2"), or integer ("12").
const NUMBER = '(?:\\d+\\s+)?\\d+\\/\\d+|\\d+(?:\\.\\d+)?';
// Captures: 1=quantity, 2=unit, 3=remaining food name.
// `\s*` between quantity and unit so "6oz" and "6 oz" both match.
const QUERY_RE = new RegExp(`^\\s*(${NUMBER})\\s*(${UNIT_ALTERNATION})\\b\\.?\\s+(.+?)\\s*$`, 'i');

// FOOD-PORTION-WORDS-BE: "chicken nuggets 6 piece", "tyson 5 piece nuggets": a count of pieces behind the first word.
// 1=the words before, 2=quantity, 3=the words after.
const PIECES_RE = /^(.*\S)\s+(\d+)[\s-]*(?:pieces?|pcs?)\b(.*)$/i;

// FOOD-WORDS-SMALL-BE: an amount behind the food ("steak 8oz", "eggs 2"). 1=the food, 2=the amount.
const BEHIND_RE = new RegExp(
  `^(?=.*[a-z].*\\s)(\\S.*?)\\s+((?:${NUMBER})(?:\\s*(?:${UNIT_ALTERNATION})\\.?)?)$`,
  'i',
);
const NUMBER_WORDS = 'one two three four five six seven eight nine ten eleven twelve'.split(' ');
// "half a banana", "a quarter of a cake", "a banana", "two eggs". 1=a part, 2=a number.
const SPELLED_RE = new RegExp(
  `^(?:(?:an?\\s+)?(half|quarter)(?:\\s+of)?(?:\\s+an?)?|(an?|${NUMBER_WORDS.join('|')}))\\s+(?!and\\b)(?=\\S)`,
  'i',
);

// "slice of pizza": one of it.
const UNIT_FIRST_RE = new RegExp(`^(?:(?:${UNIT_ALTERNATION})\\s+of|dozen|couple)\\s`, 'i');

// SEARCH-2: what a food is served in: "a glass of milk", "2 cans tuna", "tuna 1 can". A bottle only with "of": "premier
// protein 1 bottle" asks for the drink. 1=the number, 2=the food; behind the food the other way round.
const COUNT = `${NUMBER}|half(?: an?)?|an?|${NUMBER_WORDS.join('|')}`;
const VESSEL = '(?:glass(?:es)?|(?:bowl|mug|can|tin|plate|serving)s?)';
const SERVED_RES = [
  new RegExp(`^(?:(${COUNT}) )?(${VESSEL}|bottles?) of (.+)$`, 'i'),
  new RegExp(`^(${COUNT}) (glass(?:es)?|cans?|tins?) (.+)$`, 'i'),
];
const SERVED_BEHIND_RE = new RegExp(`^(.+) (${COUNT}) (${VESSEL})$`, 'i');

// SEARCH-3: "2 x 5 oz cans of tuna", "two 12 oz cans coke". 1=the number, 2=the size, 3=the package, 4=the food.
const SIZED_RE = new RegExp(
  `^(${COUNT})(?:\\s*x\\s*|\\s+)(\\d+(?:\\.\\d+)?[\\s-]*(?:oz|ounces?|g|grams?))\\.?\\s+` +
    '(glass(?:es)?|(?:mug|can|tin|bottle)s?)\\s+(?:of\\s+)?(.+)$',
  'i',
);
// SEARCH-3: a word behind the amount: "2 cans of tuna 5 oz each", "spaghetti 100 g dry". 1=the food, 2=the amount, 3=the word.
const AFTER_AMOUNT_RE = new RegExp(
  `^(.*\\S)\\s+((?:${NUMBER})\\s*(?:${UNIT_ALTERNATION}))\\.?\\s+(each|dry|uncooked|raw|cooked)$`,
  'i',
);
// "2 steaks 8 oz each". 1=the number, 2=the food, 3=the size, 4=its unit.
const EACH_RE = new RegExp(
  `^(?:(${COUNT})\\s+)?(?:(?:slice|piece)s?\\s+(?:of\\s+)?)?(\\S.*?)\\s+(${NUMBER})\\s*(${UNIT_ALTERNATION})\\.?\\s+each$`,
  'i',
);
// "a dozen eggs", "2 cups of rice", "tuna 2 cans": a number that is not read in front of "each".
const UNREAD_RE = new RegExp(`\\d|\\b(?:dozen|couple)\\b|^(?:${UNIT_ALTERNATION})\\b`, 'i');

/** "2 steaks 8 oz each" as "steaks 16 oz". Cans and glasses keep their number for `parseFoodQuery`, unread ones the whole text. */
function inAll(text: string): string {
  if (served(text)?.isPackage) return text.replace(/\s+each$/i, '');
  const [, count = 'a', food, size, unit] = EACH_RE.exec(inOunces(text)) ?? [];
  const each = size && parseNumeric(size);
  if (!each || UNREAD_RE.test(food)) return text;
  return `${food} ${Math.round(countOf(count) * each * 100) / 100} ${unit}`;
}
const amountLast = (text: string) =>
  text.replace(AFTER_AMOUNT_RE, (typed, food: string, amount: string, word: string) =>
    /^each$/i.test(word) ? inAll(typed) : `${food} ${word} ${amount}`,
  );

/** "2", "half a", "a", "two" as a number. */
function countOf(count: string): number {
  if (/^half/i.test(count)) return 1 / 2;
  if (/^an?$/i.test(count)) return 1;
  return NUMBER_WORDS.indexOf(count.toLowerCase()) + 1 || (parseNumeric(count) ?? 1);
}

/** The food and how many of its portions were typed. Seltzer stays as typed: the word alone is the name of a sausage maker. */
function served(typed: string): (ParsedFoodQuery & { isPackage: boolean }) | null {
  const text = typed.split(/\s+/).join(' ');
  const front = SERVED_RES.map((re) => re.exec(text)).find(Boolean);
  const behind = front ? null : SERVED_BEHIND_RE.exec(text);
  const [count = 'a', vessel, foodName] = front
    ? front.slice(1)
    : behind
      ? [behind[2], behind[3], behind[1]]
      : [];
  if (!foodName || /^seltzers?$/i.test(foodName)) return null;
  const isPlate = /^(?:plate|bowl|serving)/i.test(vessel);
  const kind = isPlate ? 'plate' : /^bottle/i.test(vessel) ? 'bottle' : undefined;
  return {
    foodName,
    portions: countOf(count),
    ...(kind && { vessel: kind }),
    isPackage: !isPlate,
  };
}

const NAMED_RE = new RegExp(`^(?:(${COUNT}) )?((${VESSEL}|bottles?) of .+)$`, 'i');

/**
 * SEARCH-2: the text without its count where a package may be named like that: "bowls of poke", "bottle of powerade". Null for
 * a glass, and for a counted can: the word search drops "can", so such a name finds no package that the food does not.
 */
export function servedName(q: string): string | null {
  const [, count = 'a', name, vessel = ''] = NAMED_RE.exec(q.trim().split(/\s+/).join(' ')) ?? [];
  const isCounted = !/^an?$/i.test(count);
  return !name || /^glass/i.test(vessel) || (isCounted && /^(?:can|tin)/i.test(vessel))
    ? null
    : name;
}

// SEARCH-2: "a couple slices of bread", "a couple of glasses of milk": the figure 2. "A couple of eggs" stays the unit above.
const COUPLE_RE = new RegExp(
  `^(?:an?\\s+)?couple\\s+(?:of\\s+)?(?=(?:${UNIT_ALTERNATION}|${VESSEL}|bottles?)\\s)`,
  'i',
);

/** "1 lb 8 oz" as "24 oz", as a kitchen scale shows it. */
const inOunces = (text: string) =>
  text.replace(
    /(?<![\w./])(\d+)\s*(?:lbs?|pounds?)\.?\s+(\d+(?:\.\d+)?)\s*(?:oz|ounces?)\b/i,
    (_, pounds: string, ounces: string) => `${Number(pounds) * 16 + Number(ounces)} oz`,
  );

/** The text with its amount in front and in figures, or null when there is no amount behind the food or in words. */
export function amountInFront(q: string): string | null {
  const typed = q.trim().replace(COUPLE_RE, '2 ');
  const text = inOunces(amountLast(typed));
  const counted = text.replace(UNIT_FIRST_RE, '1 $&');
  const inFigures = counted.replace(SPELLED_RE, (_, part?: string, word = '') => {
    if (part) return /half/i.test(part) ? '1/2 ' : '1/4 ';
    return `${NUMBER_WORDS.indexOf(word.toLowerCase()) + 1 || 1} `;
  });
  const front = inFigures === text ? text.replace(BEHIND_RE, '$2 $1') : inFigures;
  return front === typed ? null : front;
}

// "2 slices (16g)", "1 PAN FRIED SLICE", "4 PCS", and not "1 cup slices" or "1 inch slice".
const COUNTED_RE =
  /^\s*(\d+(?:\.\d+)?)\s*(?:(?!(?:cup|tbsp|tsp|oz|fl|m?l|k?g|lb|in|inch|serving|portion|pack|package|box|bag|container)s?\b)[a-z]+[\s.-]+){0,3}?(slice|piece|pc)s?\b/i;

/**
 * How many servings a typed count of slices or pieces is of a food whose serving words count them: 4 slices of "2 slices
 * (16g)" are 2. Undefined for other serving words ("56 g"). The phone's rule for a typed unit (typedServings).
 */
export function servingsCounted(count: number, unit: string, serving: string): number | undefined {
  const [, each, what = ''] = COUNTED_RE.exec(serving) ?? [];
  const isUnit = what.toLowerCase().replace('pc', 'piece') === unit;
  return isUnit && Number(each) > 0 ? Math.round((count / Number(each)) * 100) / 100 : undefined;
}

/** A typed number: "2", "1.5", "3/4", "1 1/2"; null for no number. */
export function parseNumeric(raw: string): number | null {
  const [whole, part] = raw.trim().split(/\s+/);
  if (part) return Number(whole) + (parseNumeric(part) ?? NaN);
  if (raw.includes('/')) {
    const [num, denom] = raw.split('/').map((s) => parseFloat(s));
    if (!Number.isFinite(num) || !Number.isFinite(denom) || denom === 0) return null;
    return num / denom;
  }
  const n = parseFloat(raw);
  return Number.isFinite(n) ? n : null;
}

/**
 * Pull a leading "<qty> <unit>" off the query, if present, and return the
 * remaining food name. On no match returns `{ foodName: original.trim() }`
 * with no quantity/unit. Always safe — never throws. `readsPieces` false: a count behind the first word stays in the name.
 * `readsServed` false: so does what the food is served in.
 */
export function parseFoodQuery(
  q: string,
  readsPieces = true,
  readsServed = readsPieces,
): ParsedFoodQuery {
  const typedText = (q || '').trim();
  if (!typedText) return { foodName: '' };
  // SEARCH-2
  const trimmed = readsPieces
    ? amountLast(typedText.replace(COUPLE_RE, '2 ').replace(SIZED_RE, '$1 $3 of $4 $2'))
    : typedText;
  if (readsPieces && /^pb ?(?:&|and|n)? ?j$/i.test(trimmed))
    return { foodName: 'peanut butter and jelly sandwich' };
  const inVessel = readsServed ? served(trimmed) : null;
  if (inVessel) {
    const { isPackage, ...portion } = inVessel;
    // "bowl of rice 200 g": the weight or the cup beside it is the amount.
    const weighed = parseFoodQuery(amountInFront(portion.foodName) ?? portion.foodName);
    const { quantity, unit } = weighed;
    if (!unit || !quantity) return portion;
    // SEARCH-3: "2 cans of tuna 5 oz" are 10 oz: so many packages of that size.
    const isSize = isPackage && /^(?:oz|g|cup)$/.test(unit);
    const times = isSize ? (portion.portions ?? 1) : 1;
    return {
      ...weighed,
      quantity: Math.round(quantity * times * 100) / 100,
      ...(portion.vessel && { vessel: portion.vessel }),
      ...(times !== 1 && { packages: times }),
    };
  }

  const match = QUERY_RE.exec(inOunces(trimmed));
  const pieces = match || !readsPieces ? null : PIECES_RE.exec(trimmed);
  if (pieces)
    return {
      quantity: Number(pieces[2]),
      unit: 'piece',
      foodName: `${pieces[1]} ${pieces[3].trim()}`.trim(),
    };
  if (!match) return { foodName: trimmed };

  const [, qtyRaw, unitRaw, foodName] = match;
  const [unit, times] = LARGE_UNITS[unitRaw.toLowerCase()] ?? [UNIT_MAP[unitRaw.toLowerCase()], 1];
  const typed = parseNumeric(qtyRaw);
  if (typed == null || !unit || !foodName.trim()) {
    return { foodName: trimmed };
  }

  return {
    // Rounded: 1.1 kg are 1100 g, and not 1100.0000000000002.
    quantity: times === 1 ? typed : Math.round(typed * times * 100) / 100,
    unit,
    foodName: foodName.trim(),
  };
}
