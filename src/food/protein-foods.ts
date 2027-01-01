/**
 * PROTEIN-SEARCH-BE: shakes, bars and powders are asked for by their protein. "fairlife 30g protein" names no food that
 * weighs 30 g and no word its name must hold: it is a wish for the one whose bottle has about 30 g of protein.
 */
import { correctWord, foldedWords, type FoodVocabulary, type TypedBrands } from './food-spelling';
import type { FoodResult } from './food.service';

/** Grams of protein that were typed, and the words that are left to search for. */
export interface ProteinWish {
  grams: number;
  /** What is typed, without the grams and without a "protein" that only belongs to them. */
  text: string;
  /** False for bare grams ("fairlife 30g"): they are the protein only when a food found has about that much (isMet). */
  isSure: boolean;
  /** Whether the outside services are asked for the words as they are (askedOutside). */
  isAskedAsIs?: boolean;
}

const PROTEIN = 'prot(?:ei|ie|i)ns?';
const GRAMS = '(\\d{1,3}(?:\\.\\d+)?)\\s*(?:g|gr|gms?|grams?)';
/** What is bought for its protein and named with the word: "20g protein bar" is a protein bar. */
const KINDS =
  '(?:shakes?|drinks?|bars?|powders?|yogh?urts?|smoothies?|cookies?|chips?|puffs?|pancakes?|waffles?|cereals?|oats?|oatmeal|waters?|coffees?|pudding|ice|snacks?|balls?|bites?|isolates?|blends?|milk)';
const SURE = new RegExp(`(?:^|\\s)${GRAMS}\\s*(?:of\\s+)?${PROTEIN}\\b(\\s+${KINDS}\\b)?`, 'i');
const SURE_BEHIND = new RegExp(`\\b(${PROTEIN})\\s*:?\\s+${GRAMS}(?=\\s|$)`, 'i');
const BARE = new RegExp(`(?:^|\\s)${GRAMS}(?=\\s|$)`, 'i');
const POWDER = /\b(?:powders?|isolates?|concentrates?|casein|whey)\b/i;
const READY = /\b(?:shakes?|drinks?|bottles?|cartons?|smoothies?|rtd|bars?)\b/i;
/** No serving of a shake, a bar or a powder has less or more; other grams are a weight. */
const [LEAST, MOST] = [8, 75];

const join = (...parts: string[]) =>
  parts
    .join(' ')
    .replace(/\s+/g, ' ')
    .replace(/\s(?:with|of|and|,)$/i, '')
    .trim();

/** The typed grams of protein, or null: "30g almonds", "40g protein powder" and "chicken breast 150g" are amounts. */
export function proteinWish(typed: string): ProteinWish | null {
  const sure = SURE.exec(typed);
  const behind = sure ? null : SURE_BEHIND.exec(typed);
  const found = sure ?? behind ?? BARE.exec(typed);
  if (!found) return null;
  const grams = Number(behind ? found[2] : found[1]);
  const [before, after] = [typed.slice(0, found.index), typed.slice(found.index + found[0].length)];
  const isInFront = !before.trim();
  if (grams < LEAST || grams > MOST) return null;
  const kind = sure?.[2] ?? '';
  if (sure && isInFront && POWDER.test(`${kind} ${after}`)) return null;
  const text = join(before, kind && `protein ${kind}`, behind?.[1] ?? '', after);
  if (!text || (behind && text === behind[1])) return null;
  // Bare grams in front are the weight ("30g whey", "40g granola"), but for a bottle or a bar.
  const isWeight = isInFront ? !READY.test(text) : /\bpowders?\b/i.test(text);
  return sure || behind || !isWeight ? { grams, text, isSure: !!(sure ?? behind) } : null;
}

/** The amount of one serving of a row. */
const ofServing = (item: FoodResult, amount: number) =>
  item.nutrient_basis === 'PER_SERVING' ? amount : (amount * item.serving_size_grams) / 100;
const servingProtein = (item: FoodResult) => ofServing(item, Number(item.protein_g));
/** A label rounds its protein to whole grams, and the numbers are kept for 100 g: so near is the typed amount. */
export const SAME_PROTEIN_G = 1.5;
const isNear = (item: FoodResult, grams: number) =>
  Math.abs(servingProtein(item) - grams) <= SAME_PROTEIN_G;

/** From so many grams on, a serving that says nothing but its grams is the whole pack ("454 g" of peanut butter). */
const WHOLE_PACK_G = 400;
/** A portion of its own: any serving but the whole pack, or the 100 g a row gets when its source gives none. */
export const hasPortion = (item: Pick<FoodResult, 'serving_description'>) => {
  const grams = /^([\d.]+)\s*g$/i.exec(item.serving_description.trim())?.[1];
  return !grams || (Number(grams) !== 100 && Number(grams) < WHOLE_PACK_G);
};

const textOf = (item: FoodResult) =>
  `${item.name} ${item.brand_or_restaurant ?? ''} ${item.category ?? ''}`;
/** Whether a food says that it is bought for its protein. */
const saysProtein = (text: string) =>
  /\b(?:protein|whey|casein|isolate|nutrition(?:al)?)\b/i.test(text);
/** Whether a protein food is typed, by its protein or by its kind. */
export const isProteinTyped = (typed: string) =>
  new RegExp(`\\b(?:${PROTEIN}|whey|casein|isolate|shakes?)\\b`, 'i').test(typed);
/** Whether a bar, a drink or a yogurt is typed: a brand beside it may be one of protein foods (proteinBrandOf). */
export const isKindTyped = (typed: string) => KIND_TYPED.test(typed);
const KIND_TYPED =
  /\b(?:protein|whey|casein|isolate|shakes?|bars?|drinks?|yogh?urts?|skyr|smoothies?)\b/i;
/** Nobody eats 26 g of a bottle or a bar: beside such a serving bare grams are its protein. */
const KIND_SERVED = /\b(?:bars?|bottles?|cartons?|shakes?|scoops?|ml)\b/i;

/** Whether a food is bought for its protein: it says so, or its bottle, bar or scoop holds a good part of it. */
const isProteinFood = (item: FoodResult) =>
  saysProtein(textOf(item)) ||
  (KIND_SERVED.test(item.serving_description) &&
    servingProtein(item) >= 15 &&
    Number(item.protein_g) * 20 >= Number(item.calories));

/** Whether bare grams are this food's protein: its serving has about so much, and it or what is typed is such a food. */
export const isMet = (wish: ProteinWish, item: FoodResult) =>
  hasPortion(item) &&
  isNear(item, wish.grams) &&
  (KIND_TYPED.test(wish.text) || isProteinFood(item));
/** No bottle and no bar has more; larger bare grams are a weight when no food has that much protein. */
const MOST_BARE = 50;

/**
 * Whether the typed grams are protein. Bare ones are when the first of the rows that hold the typed words has about so much,
 * or when those rows are protein foods that nobody weighs: then the nearest comes ("muscle milk pro 42g chocolate").
 */
export const isProteinMeant = (wish: ProteinWish, holding: FoodResult[]) =>
  wish.isSure ||
  (holding.length > 0 &&
    (isMet(wish, holding[0]) ||
      (wish.grams <= MOST_BARE &&
        !POWDER.test(wish.text) &&
        holding.filter(isProteinFood).length * 2 > holding.length)));

/** Grams of a bar whose serving nobody knows are its weight only above this; no bar has more protein. */
const MOST_IN_BAR = 30;
/**
 * Whether the typed weight opens the food. Few grams beside a bar or a shake are a protein no row has ("quest bar 24g"): then it
 * opens with its own portion. Where the food found has none, a bar of 40 g and a whey, a powder by any name, are weighed.
 */
export function opensByWeight(wish: ProteinWish, first?: FoodResult): boolean {
  if (!first || !KIND_TYPED.test(wish.text)) return !!first;
  const isPowder = POWDER.test(wish.text) && !READY.test(wish.text);
  const isDrink = DRINK_TYPED.test(wish.text);
  if (hasPortion(first) || isDrink) return wish.grams > MOST_BARE;
  return isPowder || wish.grams > MOST_IN_BAR;
}

const KIND_ALONE = new RegExp(`^(?:${KINDS}|bottles?|cartons?|rtd)$`, 'i');
/** "shake", "bar", "powder": what kind of food is typed, and no food itself. */
export const isKindOfFood = (word: string) => KIND_ALONE.test(word);
const DRINK_TYPED = /\b(?:shakes?|drinks?|bottles?|cartons?|smoothies?|rtd)\b/i;
const POWDER_TYPED = /\b(?:powders?|mix|scoops?|whey|casein|isolate)\b/i;
/** A powder or a bar has about 380 kcal in 100 g, a shake in its bottle about 50. */
const READY_KCAL = 200;
const isReadyDrink = (item: FoodResult) =>
  Number(item.calories) <= READY_KCAL && Number(item.serving_size_grams) >= READY_KCAL / 2;

/**
 * The typed words without "protein" and the kind of food, or null when they say nothing of their own: a bar is often named by
 * its taste alone ("Caramel Cashew" of Barebells), and its serving says what it is (isOfKind).
 */
export function withoutKind(text: string, brands: TypedBrands): string | null {
  const all = text.split(/\s+/);
  const left = all.filter((w) => !isKindOfFood(w) && !/^protein$/i.test(w));
  const isOwn =
    left.length > 1 || left.some((w) => foldedWords(w).some((f) => brands.words.has(f)));
  return isOwn && left.length < all.length ? left.join(' ') : null;
}
/** Whether a row's serving is of the kind that is typed: a bar, a bottle, a scoop. */
export function isOfKind(typed: string, item: FoodResult): boolean {
  const serving = item.serving_description;
  if (!isProteinFood(item)) return false;
  if (/\bbars?\b/i.test(typed)) return /\bbars?\b/i.test(serving);
  if (POWDER_TYPED.test(typed)) return /\bscoops?\b/i.test(serving);
  return DRINK_TYPED.test(typed) && isReadyDrink(item) && KIND_SERVED.test(serving);
}

/**
 * What the outside services are asked. Beside a brand alone the word "protein" finds its shakes, and not its milk. Of the many
 * thousand foods called "protein shake" Open Food Facts gives twenty: with the grams those that are named for them.
 */
export function askedOutside(text: string, wish: ProteinWish | null, brands: TypedBrands) {
  const words = foldedWords(text);
  if (!wish || wish.isAskedAsIs) return { usda: text, off: text };
  if (words.every((w) => brands.words.has(w)))
    return { usda: `${text} protein`, off: `${text} protein` };
  const isAnyBrand = words.every((w) => isKindOfFood(w) || isProteinTyped(w));
  return { usda: text, off: isAnyBrand ? `${wish.grams}g ${text}` : text };
}

/** USDA's measure of a basic food, which is no serving of it: a spoon of powder, an ounce of a shake. */
const isMeasure = (item: FoodResult) =>
  item.basic_food && /^\s*1\s*(?:tbsp|tsp|fl oz|oz)\b/i.test(item.serving_description);

/** One serving of the same size, give or take a tenth ("11 fl oz" is 325 ml or 312 g), with the same numbers. */
const saySame = (a: FoodResult, b: FoodResult) =>
  Math.abs(a.serving_size_grams - b.serving_size_grams) * 10 <= a.serving_size_grams &&
  Math.abs(ofServing(a, Number(a.calories)) - ofServing(b, Number(b.calories))) <= 10 &&
  isNear(a, servingProtein(b));

/** What the order below reads of a ranked row: whether it holds every typed word, and how many more its name has. */
interface RankedRow {
  item: FoodResult;
  holdsAll: number;
  extra: number;
}

/**
 * The order of a search for a protein food, on top of the one it has.
 * With a wish: the rows that hold every typed word and whose one serving has about that much protein, a name that says the
 * number itself first; then the nearest of the same kind; then those whose serving nobody knows (100 g); then the rest.
 * Without one, when what is typed says protein or half of the rows with a serving are protein foods: what is sold under that
 * name, a bottle or a scoop, before a spoon of powder and before 100 g.
 * Among equals the kind that is typed ("shake", "powder") or that most of them are goes first, then a name that says no more
 * than what is typed, then the numbers most of the rows agree on.
 */
export function proteinFirst<T extends RankedRow>(
  ranked: T[],
  typed: string,
  wish: number | null,
  own: ReadonlySet<string>,
): T[] {
  const holding = ranked.filter((s) => s.holdsAll);
  const isSold = ({ item }: T) => hasPortion(item) && !isMeasure(item);
  const sold = holding.filter(isSold);
  const sayers = sold.filter((s) => isProteinFood(s.item));
  const isNamedSo = ({ item }: T) =>
    [item.name, item.brand_or_restaurant ?? ''].some((text) => plain(text).includes(plain(typed)));
  const isSaid = /\b(?:protein|whey|casein|isolate)\b/i.test(typed);
  // "g zero" is no "Zero Protein 20 G Shake": a name that is no kind of food stands in one of them as it is typed.
  const isSoldSo =
    sayers.length * 2 >= sold.length && (KIND_TYPED.test(typed) || sayers.some(isNamedSo));
  if (!holding.length || (wish === null && !isSaid && !isSoldSo)) return ranked;
  const near = wish === null ? [] : sold.filter((s) => isNear(s.item, wish));
  const alike = near.length ? near : sold;
  const ready = alike.filter((s) => isReadyDrink(s.item)).length;
  // As many of each: the kind of the first.
  const isMostly =
    ready * 2 > alike.length ||
    (ready * 2 === alike.length && ready > 0 && isReadyDrink(alike[0].item));
  const isDrink = !POWDER_TYPED.test(typed) && (DRINK_TYPED.test(typed) || isMostly);
  const isWanted = ({ item }: T) => isReadyDrink(item) === isDrink;
  const [first] = ranked;
  // "whey protein": our own row of it has its scoop already.
  if (wish === null && first.item.basic_food && isSold(first) && isWanted(first)) return ranked;
  /** How many rows say the same of one serving: its size, its calories and its protein. */
  const agreeing = new Map(
    holding.map((s) => [s, alike.filter((t) => saySame(s.item, t.item)).length]),
  );
  const agreed = Math.max(0, ...agreeing.values());
  const number = new RegExp(`(?<![\\d.])${wish}\\s*(?:g|grams?)\\b`, 'i');
  const orderOf = (s: T): number[] => {
    const isOwn = own.has(s.item.id);
    if (!s.holdsAll) return [9];
    if (!isOwn && (wish === null ? !isSold(s) : !hasPortion(s.item))) return [5];
    const kind = isOwn || isWanted(s) ? 0 : 1;
    // Numbers that a quarter as many rows have as the ones most of them have are no slip of one person.
    const odd = !isOwn && (agreeing.get(s) ?? 0) * 4 < agreed ? 1 : 0;
    if (wish === null) return [1, kind, isOwn || isProteinFood(s.item) ? 0 : 1, odd];
    const plainest = [
      kind,
      number.test(textOf(s.item)) ? 0 : 1,
      odd,
      isNamedSo(s) ? 0 : 1,
      s.extra,
      -(agreeing.get(s) ?? 0),
    ];
    if (isNear(s.item, wish)) return [isOwn ? 0 : 1, ...plainest];
    return [2, kind, Math.round(Math.abs(servingProtein(s.item) - wish)), ...plainest];
  };
  const order = new Map(ranked.map((s) => [s, orderOf(s)]));
  const compare = (a: number[], b: number[]) =>
    a.map((n, i) => n - (b[i] ?? 0)).find((d) => d !== 0) ?? 0;
  return [...ranked].sort((a, b) => compare(order.get(a) ?? [], order.get(b) ?? []));
}

/** Lower case, one space between the words and around them, and no "&" for "and": only to compare. */
const plain = (text: string) =>
  ` ${(
    text
      .toLowerCase()
      .replace(/&/g, ' and ')
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).join(' ')} `;

/**
 * Counted and not chosen, from USDA's Branded Foods of 2026-10-29 (public domain): the words of five letters or more in the
 * brands of five or more foods with 10 g of protein in a serving, a quarter of their calories or more from it, that are sold
 * as a protein food, a shake, a yogurt or a milk, and are a quarter or more of the brand's foods; without the words our own
 * catalog knows. Do not edit by hand.
 */
const PROTEIN_BRANDS = (
  'activia advant advantedge alani aloha alpina anabar ascent barebells bestself bipro bucked ' +
  'builder builders built bulletproof carbmaster carbrite cellucor chike chilly chocorite ' +
  'designer detour dymatize ehrmann ellenos equate essntl evolve fairlife finish fitcrunch ' +
  'fitjoy fitness flourish formulas fortress foundation friendship fulfil genceutic genius ' +
  'gevina ghost glucerna grenade helios hunger icelandic iconic ignite incogmeato integrated ' +
  'iqbar isopure jarrow jocko kaged kalypso kiito killa labrada legendary lindora ' +
  'lindoranutrition luckybar musclepharm muscletech myoplex natreve naturade naturi nitro nogii ' +
  'norman nostimo nounos nutricost nutrisystem nutritionals oatmega ohyeah optimum orgain peaks ' +
  'performix philos phorm pillars plantfusion plenti powerbar powerful premier prevention ' +
  'probar proganics promax proteinplus proteins protes proyo puori purefit quest recover rlife ' +
  'rockin shanti shared shrewd sidehill siggi simplyprotein sinfit slate slingshot smari ' +
  'smashpack sport sports stronger stryve supplements swell syntha think thinkthin transformhq ' +
  'trublend viking voskos wallaby wellness wunder'
).split(' ');
const PROTEIN_VOCABULARY: FoodVocabulary = {
  rows: 1,
  counts: new Map(PROTEIN_BRANDS.map((w) => [w, 2])),
  folded: new Set(foldedWords(PROTEIN_BRANDS.join(' '))),
  foodWords: new Set(),
  brandWords: new Set(),
};
/** Whether a word is of a protein brand our catalog does not know ("fairlife"). */
export const isProteinBrand = (word: string) => PROTEIN_VOCABULARY.counts.has(word.toLowerCase());
/** The protein brand that a word nobody knows is one letter away from ("farlife", "orgian"), or null. */
export const proteinBrandOf = (word: string) => correctWord(word.toLowerCase(), PROTEIN_VOCABULARY);
