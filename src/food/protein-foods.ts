/**
 * PROTEIN-SEARCH-BE: shakes, bars and powders are asked for by their protein. "fairlife 30g protein" names no food that
 * weighs 30 g and no word its name must hold: it is a wish for the one whose bottle has about 30 g of protein.
 */
import {
  foldedWords,
  oneEditApart,
  typedBrandWords,
  type FoodVocabulary,
  type TypedBrands,
} from './food-spelling';
import type { FoodResult } from './food.service';
import {
  asKnownBrand,
  isKnownBrand,
  isKnownWord,
  isProteinBrandTyped,
  proteinBrandWords,
} from './protein-brands';

/** Grams of protein that were typed, and the words that are left to search for. */
export interface ProteinWish {
  grams: number;
  /** What is typed, without the grams and without a "protein" that only belongs to them. */
  text: string;
  /** False for bare grams ("fairlife 30g"): they are the protein only when the foods found say so (isProteinMeant). */
  isSure: boolean;
  /** Whether the brand of protein foods is typed beside them. */
  isOfBrand: boolean;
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

/** The text with the space between the grams and "protein" that is easily missed on a phone: "fairlife 30gprotein". */
export const withSpace = (text: string) =>
  text.replace(/(\d\s*(?:g|gr|gms?|grams?))(?=prot)/gi, '$1 ');

/** "protene", "protine", "proteen": as it sounds. "proteina" and "proteine" are the word of another language. */
const SOUNDS_SO = /^prot(?:e|i|ee|ea|ie)ne?s?$/i;
/**
 * The text with "protein" where it is typed with a slip: one letter away, or as it sounds. "protien" and "protin" are read as
 * they are, and the spelling fix of the search knows them.
 */
export const withProtein = (text: string) =>
  text.replace(/\p{L}+/gu, (word) => {
    if (new RegExp(`^${PROTEIN}$`, 'i').test(word)) return word;
    const isSlip = oneEditApart(word.toLowerCase(), 'protein') && !/^protein[^n]/i.test(word);
    return isSlip || SOUNDS_SO.test(word) ? 'protein' : word;
  });

const KINDS_MEANT = ['whey', 'bar', 'shake', 'bars', 'shakes'];
/** Words on packs that are one letter from such a kind and no slip of it; our catalog does not know them. */
const NO_KIND = new Set(
  (
    'bac bad bae bag bags bai bam ban bans bao baos bap baps bara bard bari bark barks barm barms barq barqs ' +
    'baru barz bat bats btr shaka share shave snake snakes stake stakes whet'
  ).split(' '),
);
/**
 * The text with "whey", "bar" and "shake" where a word nobody knows is one letter away from it, when protein is typed too:
 * "clif baar 10g protein" is a bar of Clif. A word that our catalog or a brand has stays ("bran", "boar", "shank"), and so does
 * a first word with more behind it than its protein: it may be a brand.
 */
export function withKind(text: string, catalog: FoodVocabulary): string {
  // "When Pigs Fly" is a baker, and its "when" no "whey".
  if (!new RegExp(`${PROTEIN}\\b`, 'i').test(text) || /\bpigs fly\b/i.test(text)) return text;
  const isBrandFirst = !/^\S+\s+(?:\d|prot)/i.test(text);
  const meant = (word: string, at: number) => {
    const w = word.toLowerCase();
    if ((!at && isBrandFirst) || w.length < 3 || NO_KIND.has(w)) return word;
    if (isKnownWord(w, catalog) || isKnownBrand(w, catalog)) return word;
    return KINDS_MEANT.find((kind) => kind[0] === w[0] && oneEditApart(w, kind)) ?? word;
  };
  return text.replace(/\S+/g, meant);
}

/**
 * The typed grams of protein, or null: "30g almonds", "40g protein powder" and "chicken breast 150g" are amounts. So are bare
 * grams beside an everyday food ("trail mix 30g"): they are a wish only beside a kind of protein food or the brand of such
 * foods, and beside a powder only with a brand, which is a word that is no food.
 */
export function proteinWish(typed: string, catalog?: FoodVocabulary): ProteinWish | null {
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
  const isPowder = /\bpowders?\b/i.test(text);
  const spelled = (catalog && asKnownBrand(text, catalog)) ?? text;
  const isOfBrand =
    isProteinBrandTyped(spelled) ||
    (isPowder && !!catalog && typedBrandWords(text, catalog).size > 0);
  // Bare grams in front are the weight ("30g whey", "40g granola"), but for a bottle or a bar.
  const isWish = isInFront
    ? READY.test(text)
    : proteinBrandWords(spelled).size > 0 || isOfBrand || (KIND_TYPED.test(text) && !isPowder);
  // "pea protein 60g": more than any serving has is a weight, but for a brand.
  const isSure = !!sure || (!!behind && (isOfBrand || grams <= MOST_BARE));
  return isSure || isWish ? { grams, text, isSure, isOfBrand } : null;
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

/** Whether the typed grams are this food's protein: its serving has about so much, and it or what is typed is such a food. */
export const isMet = (wish: ProteinWish, item: FoodResult) =>
  hasPortion(item) &&
  isNear(item, wish.grams) &&
  (wish.isOfBrand || KIND_TYPED.test(wish.text) || isProteinFood(item));
/** No bottle and no bar has more; larger bare grams are a weight when no food has that much protein. */
const MOST_BARE = 50;
/** What is bought for its protein under any brand. A bar, a drink or a yogurt is not: of those the first one is asked. */
const ALWAYS_PROTEIN = /\b(?:protein|whey|casein|isolate|shakes?)\b/i;

/**
 * Whether the typed grams are protein. `holding` are the rows that hold the typed words, in the order without the wish: in
 * its own order one bar among fifty foods would take the weight from all of them. Bare grams are protein when one serving of
 * the brand's foods has as much, unless more of them weigh as much ("protein powder 31g"). When none has, they are for foods
 * that nobody weighs: then the nearest comes ("muscle milk pro 42g chocolate").
 */
export function isProteinMeant(wish: ProteinWish, holding: FoodResult[]): boolean {
  if (wish.isSure) return true;
  const most = (is: (item: FoodResult) => boolean) => holding.filter(is).length;
  const met = most((item) => isMet(wish, item));
  const weighing = most(
    (item) => hasPortion(item) && Math.abs(item.serving_size_grams - wish.grams) <= SAME_PROTEIN_G,
  );
  if (met && (wish.isOfBrand || ALWAYS_PROTEIN.test(wish.text))) return met >= weighing;
  // "boost vanilla 20g": a word that is ordinary too is the brand when foods of that brand have so much.
  const typed = proteinBrandWords(wish.text);
  const isOfIt = (item: FoodResult) =>
    [...proteinBrandWords(item.brand_or_restaurant ?? '')].some((w) => typed.has(w));
  const metOfIt = most((item) => isMet(wish, item) && isOfIt(item));
  if (metOfIt) return metOfIt >= weighing;
  if (met) return isMet(wish, holding[0]);
  const isServed = (item: FoodResult) =>
    isProteinFood(item) && KIND_SERVED.test(item.serving_description);
  return wish.grams <= MOST_BARE && !POWDER.test(wish.text) && most(isServed) * 2 > holding.length;
}

/** Grams of a bar whose serving nobody knows are its weight only above this; no bar has more protein. */
const MOST_IN_BAR = 30;
/**
 * Whether the typed weight opens the food. Few grams beside a bar or a shake are a protein no row has ("quest bar 24g"): then it
 * opens with its own portion, and so does a brand's whey. Where the food found has none, a bar of 40 g and a whey are weighed.
 * Any other food is: a yogurt, a cookie, a whey of no brand, a powder that is called so.
 */
export function opensByWeight(wish: ProteinWish, first?: FoodResult): boolean {
  const isWhey = wish.isOfBrand && /\b(?:casein|whey|isolate)\b/i.test(wish.text);
  // "sports drink 30g", "smoothie 30g": no drink that has protein.
  const isPlainDrink =
    DRINK_TYPED.test(wish.text) && !wish.isOfBrand && !ALWAYS_PROTEIN.test(wish.text);
  if (!first || isPlainDrink) return !!first;
  if (/\bpowders?\b/i.test(wish.text) || !(isWhey || READY.test(wish.text))) return true;
  if (hasPortion(first) || DRINK_TYPED.test(wish.text)) return wish.grams > MOST_BARE;
  return !READY.test(wish.text) || wish.grams > MOST_IN_BAR;
}

/** A snack is the last word that is typed: "quest cookies and cream" is a taste. */
const SNACK =
  /\b(cookies?|chips|crisps|puffs|pancakes?|waffles?|cereal|oats|oatmeal|pudding|ice cream|balls|bites|pretzels|popcorn|brownies?|donuts?|muffins?|granola|bagels?|bread|wraps?|crackers|jerky)$/i;
const TASTE =
  /\b(?:choc\w*|mint|butterscotch|caramel|peanut butter) chips?\b|\bcookies?\s*(?:&|and|'?n'?)\s*cr[eè]a?me?\b|\bcookie dough\b/gi;
/** Whether a snack is typed and the row is none: a bar, a shake or a powder, or a food that only tastes of it. */
export function isOtherKind(typed: string, item: FoodResult): boolean {
  const snack = SNACK.exec(typed.trim())?.[1];
  if (!snack) return false;
  // "Choc Chip Protein Cookie" is no chips; "Protein Oatmeal" is oats.
  const named = SNACK.exec(item.name.trim())?.[1];
  if (named && named.slice(0, 3).toLowerCase() !== snack.slice(0, 3).toLowerCase()) return true;
  const said = `${item.name} ${item.serving_description}`;
  const less = said.replace(TASTE, ' ');
  // Whether a word of the row begins with the snack; a typed word builds no regular expression.
  const parts = less.toLowerCase().split(snack.toLowerCase().replace(/s$/, ''));
  const isSaid = parts.slice(0, -1).some((before) => !/\w$/.test(before));
  return (
    /\b(?:bars?|shakes?|bottles?|cartons?|scoops?|powders?)\b/i.test(less) ||
    (less !== said && !isSaid)
  );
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
  // "g zero" is no "Zero Protein 20 G Shake", and "trail mix" no "Protein Pack, Trail Mix": only the brand of such foods, or
  // one that most of the rows are of, makes a name that is no kind of food one of them.
  const isSoldSo =
    KIND_TYPED.test(typed) || isProteinBrandTyped(typed)
      ? sayers.length * 2 >= sold.length
      : sayers.length * 2 > sold.length &&
        sayers.some(({ item }) => plain(item.brand_or_restaurant ?? '').includes(plain(typed)));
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
