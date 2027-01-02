import { Injectable, Logger, OnModuleInit } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { FoodItem, Prisma } from '@prisma/client';
import { describeFailure } from '../observability/log-pii';
import { PrismaService } from '../prisma.service';
import { BRAND_MIN_PREFIX, type BrandFood } from '../brand-foods/brand-foods.read';
import { BUILT_TAG } from './built-meal';
import {
  CHAIN_ID_PREFIX,
  chainAnswer,
  chainFoodRow,
  chainMenus,
  storeChainFood,
} from './chain-foods';
import {
  brandFoodId,
  brandFoodKey,
  LIST_TAG,
  brandListUnread,
  isUnpackedDish,
  listTags,
  notYetListed,
  readBrandFood,
  readBrandList,
  sharedFoodId,
  storedFromList,
  withBarcode,
  zeroCanBeTrue,
  zeroTyped,
} from './food-brand-list';
import { volumeWeightsFor } from './food-density';
import { amountInFront, parseFoodQuery, servedName, servingsCounted } from './food-query-parser';
import {
  COMPANY_WORDS,
  FoodVocabulary,
  NO_BRANDS,
  TypedBrands,
  VocabularyRow,
  brandedQuery,
  buildFoodVocabulary,
  correctFoodQuery,
  foldWord,
  foldedWords,
  typedBrands,
} from './food-spelling';
import { MAX_WORDS } from '../brand-foods/brand-foods.read';
import { oneOfEach, packBrand, readable } from './food-names';
import { brandOfTypedStore, storeBrandQuery, storeOwnWords } from './food-stores';
import {
  CHAIN_TAG,
  SourceEvidence,
  StoredFoodTruth,
  TRUTH_TAG_PREFIX,
  evidenceTags,
  heldRowConfirmed,
  legacyPackagedZero,
  numbersCanBeTrue,
  storedFoodTruth,
  storedNumbersCanBeTrue,
  withinHardCaps,
} from './food-truth';
import { wordRoot } from './food-word-root';
import { plainFood, type PlainFood } from './plain-foods';
import {
  asKnownBrand,
  everydayFood,
  isKnownBrand,
  isKnownWord,
  isProteinBrand,
  isProteinBrandTyped,
  proteinBrandOf,
  proteinBrandWords,
} from './protein-brands';
import {
  askedOutside,
  hasPortion,
  isKindOfFood,
  isKindTyped,
  isMet,
  isOfKind,
  isOtherKind,
  isProteinMeant,
  isProteinTyped,
  opensByWeight,
  proteinFirst,
  proteinWish,
  withoutKind,
  withKind,
  withProtein,
  withSpace,
  type ProteinWish,
} from './protein-foods';

export interface FoodSearchResponse {
  results: FoodResult[];
  suggestions: FoodResult[];
  did_you_mean: boolean;
  query: string;
  /** Quantity extracted from the natural-language query, if any (e.g. 6 for "6oz chicken"). */
  parsed_quantity?: number;
  /** Canonical unit extracted from the query (g, oz, cup, tbsp, tsp, slice, piece). */
  parsed_unit?: string;
  /**
   * FOOD-SEARCH-FIX-BE: the words searched when a typed word was misspelled ("fairlife protein shake" for "fairlife
   * protien shake"), lower case, without the amount; did_you_mean is then true. Absent when nothing was corrected.
   */
  corrected_query?: string;
}

/** BRAND-FOODS-BE: the shared answer as it is kept: which rows came from our own brand list, for the ranking only. */
type SharedAnswer = TypedAnswer & { list_ids?: string[] };
/** PROTEIN-SEARCH-BE: which service refused, so that it is not asked again at once; `usda` also when our own list did. */
type TypedAnswer = FoodSearchResponse & { refused?: { usda: boolean; off: boolean } };

interface UsdaNutrient {
  nutrientName?: string;
  name?: string;
  unitName?: string;
  value?: number;
  amount?: number;
  nutrient?: { name?: string; unitName?: string };
}

interface UsdaFood {
  fdcId: number | string;
  description: string;
  foodNutrients?: UsdaNutrient[];
  brandOwner?: string;
  /** The name on the pack of a Branded food ("PURE PROTEIN"), beside its company in brandOwner. */
  brandName?: string;
  foodCategory?: string | { id?: number; code?: string; description?: string };
  householdServingFullText?: string;
  servingSize?: number;
  servingSizeUnit?: string;
  /** 'Foundation', 'SR Legacy', 'Survey (FNDDS)', 'Branded'. */
  dataType?: string;
  /** The barcode on a Branded food's package. */
  gtinUpc?: string;
}

interface UsdaSearchResponse {
  foods?: UsdaFood[];
}

interface OpenFoodFactsNutriments {
  [key: string]: number | undefined;
}

interface OpenFoodFactsProduct {
  code?: string;
  _id?: string;
  product_name?: string;
  brands?: string;
  nutriments?: OpenFoodFactsNutriments;
  image_front_small_url?: string;
  /** FOOD-SEARCH-FIX-BE: the label's serving as printed ("1 bottle (340 ml)") and its grams or ml (340). */
  serving_size?: string;
  serving_quantity?: number | string;
}

interface OpenFoodFactsSearchResponse {
  products?: OpenFoodFactsProduct[];
}

interface OpenFoodFactsProductResponse {
  product?: OpenFoodFactsProduct;
}

// Common shape produced by both Prisma's FoodItem rows and the raw $queryRaw
// results in searchLocalDB. Numeric columns may come back as Prisma.Decimal,
// number, or a string from the raw query path; toResult coerces with Number().
interface FoodItemRow {
  id: string;
  name: string;
  brand_or_restaurant: string | null;
  category: string;
  serving_description: string;
  serving_size_grams: number | string | { toString(): string };
  calories: number | string | { toString(): string };
  protein_g: number | string | { toString(): string };
  carbs_g: number | string | { toString(): string } | null;
  fat_g: number | string | { toString(): string } | null;
  fiber_g: number | string | { toString(): string } | null;
  sugar_g: number | string | { toString(): string } | null;
  sodium_mg: number | string | { toString(): string } | null;
  tags?: string[] | null;
  search_aliases?: string[] | null;
  image_url?: string | null;
  nutrient_basis?: 'PER_100G' | 'PER_SERVING' | null;
}

export interface FoodResult {
  id: string;
  name: string;
  brand_or_restaurant: string | null;
  category: string;
  serving_description: string;
  serving_size_grams: number;
  calories: number;
  protein_g: number;
  /** Carbs and fat are null only for a food the person typed without them (food-not-known.ts). */
  carbs_g: number | null;
  fat_g: number | null;
  fiber_g: number | null;
  sugar_g: number | null;
  sodium_mg: number | null;
  tags: string[];
  search_aliases: string[];
  image_url: string | null;
  /**
   * Canonical basis for the macro fields above. PER_100G is the default for all
   * USDA + OpenFoodFacts hits and for seeded local entries; PER_SERVING is
   * reserved for legacy/hand-curated rows. Mobile uses this to choose between
   * (grams / 100) * macro and (qty * macro) at log time.
   */
  nutrient_basis: 'PER_100G' | 'PER_SERVING';
  /**
   * Whether the category has a density entry in food-density.ts — mobile uses
   * this to enable/disable the cup/tbsp/tsp unit chips. False means the
   * picker should fall back to g/oz/serving only.
   */
  supports_volume_units: boolean;
  cup_grams?: number;
  tbsp_grams?: number;
  tsp_grams?: number;
  /**
   * FOOD-1-BE (R3): a basic food — USDA Foundation or SR Legacy, or the seeded
   * common-foods catalog. Search ranks its whole-word matches first.
   */
  basic_food: boolean;
  /**
   * FOOD-SEARCH-FIX-BE (R1): true when serving_description and serving_size_grams are the label's own serving and its
   * per-serving calories agree with calories x serving_size_grams / 100 within 10%. The numbers stay per 100 g.
   * Absent otherwise.
   */
  label_serving?: boolean;
  /**
   * FOOD-PLAIN-WORDS-BE: how many of this row's own portions the typed words mean: 2 for "2 eggs" on "1 large (50g)", and
   * 2 for "croissant" on "1 oz". Only on the first food of a plain everyday word (plain-foods.ts), and with a typed count
   * of slices or pieces on the other foods that are counted by them.
   */
  typed_servings?: number;
}

// Tags on stored rows: the seed importer's and the USDA importer's marks.
const SEED_TAG = 'seed:common-foods';
const BASIC_TAG = 'basic-food';
const CATEGORY_TAG = 'category:';

/**
 * R1 (no guessed portions): volume chips only with a weight from the food's
 * own household measure or the density table for its real category.
 */
function portionFields(
  measure: string,
  grams: number,
  category: string | null,
  name: string | null,
) {
  const w = volumeWeightsFor(measure, grams, category, name);
  return {
    supports_volume_units: w !== null,
    cup_grams: w?.cup_grams,
    tbsp_grams: w?.tbsp_grams,
    tsp_grams: w?.tsp_grams,
  };
}

/**
 * SEARCH-2: "2 glasses of milk" are two portions of whatever row is picked, and "a glass of milk" is one: a food that was
 * logged before would open with its last portion.
 */
function inPortions(items: FoodResult[], portions?: number): FoodResult[] {
  if (!portions) return items;
  const all = (item: FoodResult) => (item.typed_servings ?? 1) * portions;
  return items.map((item) => ({ ...item, typed_servings: Math.round(all(item) * 100) / 100 }));
}

/**
 * UX-FOOD-PRIV-124: rows a signed-in caller may see — the shared catalog
 * (no creator) and their own custom foods. A custom food is private.
 */
function visibleFoodsWhere(viewerId: string): Prisma.FoodItemWhereInput {
  return { OR: [{ created_by_user_id: null }, { created_by_user_id: viewerId }] };
}

/**
 * FOOD-USDA-BE (U3): the words of a typed search, letters and digits only, lower-cased, at most 8. Everything else
 * (quotes, colons, &, |, !, backslashes, emoji, %) separates words and never reaches SQL or tsquery syntax.
 */
export function foodSearchWords(query: string): string[] {
  return foodWords(query).slice(0, 8);
}

/** The words of a text, letters and digits only, lower-cased. */
const foodWords = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/**
 * The two tsquery texts for the typed words, passed to to_tsquery('english', $n) as bound parameters: `whole` needs
 * every word as a whole (stemmed) word; `typing` lets the last one be the start of a word, because the phone searches
 * as the client types (LogScreen sends q after a 600 ms pause from 2 characters on), so "chick" finds chicken.
 * Built from foodSearchWords only: letters, digits, " & " and a final ":*".
 */
export function foodWordQueries(query: string): { whole: string; typing: string } {
  const words = foodSearchWords(query);
  return {
    whole: words.join(' & '),
    typing: words.map((w, i) => (i === words.length - 1 ? `${w}:*` : w)).join(' & '),
  };
}

/**
 * Rows the word search hands to rankFoodResults (U3): more than a page, because the SQL order (how well the words
 * match, then built-in foods, then shorter names) is not rankFoodResults' order, and the right food must be among
 * them. Set from the score (PR body): every right answer the catalog holds was within the first 40.
 */
export const LOCAL_SEARCH_TAKE = 40;

/**
 * U4: when the catalog already has this many shared rows holding every typed word as a whole word, the shared search
 * answers from the catalog alone and does not wait on USDA or Open Food Facts (set from the score, PR body).
 */
export const LOCAL_ENOUGH_WHOLE = 5;

function canSeeFood(item: { created_by_user_id?: string | null }, viewerId: string): boolean {
  return item.created_by_user_id == null || item.created_by_user_id === viewerId;
}

/** Words of a name or query, lowercased, a plain plural folded ("eggs" -> "egg"); "&" is "and". */
function words(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}%]+/u)
    .filter(Boolean)
    .map((w) => {
      if (w.length <= 3) return w;
      if (w.endsWith('ies')) return `${w.slice(0, -3)}y`;
      if (w.endsWith('oes')) return w.slice(0, -2);
      return w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
    });
}

const startsWithWords = (list: string[], q: string[]) => q.every((w, i) => list[i] === w);
const sameWords = (list: string[], q: string[]) =>
  list.length === q.length && startsWithWords(list, q);
const containsRun = (list: string[], q: string[]) =>
  list.some((_, i) => startsWithWords(list.slice(i), q));

/**
 * FOOD-RANK-BE: a plant drink is a milk: "Almond Non-Dairy Beverage", "Oat Beverage" and "Almondmilk" are read as "Almond
 * milk" and "Oat milk". Only to compare; the name a member sees stays.
 */
const PLANT_DRINK =
  /\b(almond|oat|soy|coconut|cashew|rice)(?:milk| (?:(?:non-? ?dairy|dairy-? ?free) )?beverage)\b/gi;
const asMilk = (text: string) => text.replace(PLANT_DRINK, '$1 milk');
/** A row's name as it is written, and as the milk it is. */
const namesOf = (item: Pick<FoodResult, 'name'>) => [...new Set([item.name, asMilk(item.name)])];

function isBranded(item: FoodResult): boolean {
  return (
    !!item.brand_or_restaurant ||
    item.id.startsWith('off_') ||
    (item.tags ?? []).some((t) => t.startsWith('off:')) ||
    brandInUsdaName(item)
  );
}

// FR-1212R1 (LO-1212 B2): SR Legacy and Foundation keep a brand inside the name, written in capitals
// ("Yogurt, Greek, whole, plain, CHOBANI", "Cereals, QUAKER, ..."), and USDA marks them as basic foods all the same.
// A USDA row (loaded or live) with a run of 3 or more capitals is a brand, except USDA's own words: NFS (not
// further specified), USDA, NFSMI (its school-meals recipes) and BBQ.
const USDA_CAPITALS = new Set(['NFS', 'USDA', 'NFSMI', 'BBQ']);
function brandInUsdaName(item: FoodResult): boolean {
  const usda = item.id.startsWith('usda_') || (item.tags ?? []).some((t) => t.startsWith('usda:'));
  return usda && (item.name.match(/[A-Z]{3,}/g) ?? []).some((run) => !USDA_CAPITALS.has(run));
}

/**
 * Match quality of a name for the query. `whole`: every query word is a whole
 * word of the name ("egg" is not in "eggplant"). USDA names lead with the food
 * ("Bananas, raw"), so the part before the first comma counts as the name.
 */
function matchOf(item: FoodResult, rawQuery: string): { score: number; whole: boolean } {
  const q = words(rawQuery);
  const name = words(item.name);
  const head = words(item.name.split(',')[0]);
  const whole = q.length > 0 && q.every((w) => name.includes(w));
  if (sameWords(name, q) || sameWords(head, q)) return { score: 100, whole };
  if (startsWithWords(head, q)) return { score: 80, whole };
  if (containsRun(name, q)) return { score: 60, whole };
  if (whole) return { score: 40, whole };
  const text = item.name.toLowerCase();
  if (text.includes(rawQuery.toLowerCase().trim())) return { score: 20, whole };
  if (q.every((w) => text.includes(w))) return { score: 15, whole };
  // FIX-1343-2: a stored copy of a brand list row keeps its category as a tag; the list's own row has none to match.
  const tags = storedFromList(item)
    ? []
    : (item.tags || []).filter((t) => !t.startsWith(TRUTH_TAG_PREFIX));
  const aliases = words([...tags, ...(item.search_aliases || [])].join(' '));
  return { score: q.some((w) => aliases.includes(w)) ? 10 : 5, whole };
}

/**
 * R5 (LS-FOOD B5): one food, not one name. Same name with another brand,
 * barcode / USDA id or calories is another food. A stored import carries its
 * source tag (usda:<fdcId>, off:<barcode>), so it still meets its upstream row.
 */
function identityOf(item: FoodResult): string {
  // FR-1198 (LS-1198 B2): a stored row with no upstream source (a custom or
  // seeded food) is its own food, so its id is its identity; two custom foods
  // with one name and calories but other macros both stay.
  const source = /^(usda|off)_/.test(item.id)
    ? item.id.replace('_', ':')
    : ((item.tags ?? []).find((t) => /^(usda|off):/.test(t)) ?? `id:${item.id}`);
  return [nameAndBrandOf(item), Math.round(Number(item.calories)), source].join('|');
}

const norm = (v: string | null | undefined) => (v ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
const nameAndBrandOf = (item: FoodResult) => `${norm(item.name)}|${norm(item.brand_or_restaurant)}`;

/**
 * FOOD-TRUE-BE (LO-FOOD C9): where a shared row came from: USDA (live, or loaded or stored with its usda: tag), Open
 * Food Facts (live, or stored with its off: tag) or our own catalog (the built-in foods and other shared rows). Null
 * for the caller's own custom food, which is theirs and is never folded into a shared row.
 */
function sourceOf(item: FoodResult, own: ReadonlySet<string>): string | null {
  if (own.has(item.id)) return null;
  const tagged = (item.tags ?? []).find((t) => /^(usda|off):/.test(t));
  return /^(usda|off)_/.exec(item.id)?.[1] ?? tagged?.split(':')[0] ?? 'catalog';
}

// USDA names the plain form of a food "..., raw" or "..., whole" ("Bananas, raw",
// "Eggs, Grade A, Large, egg whole"); among equal matches it comes before a part
// of the food ("egg yolk") or a prepared form. FR-1198 (LO-1198 C3): "whole"
// counts only as its own comma part ("Milk, whole") or "egg whole", not inside
// "whole grain" or "whole milk".
const PLAIN_PARTS = new Set(['whole', 'egg whole']);
const plainForm = (item: FoodResult) =>
  words(item.name).includes('raw') ||
  item.name.split(',').some((part) => PLAIN_PARTS.has(words(part).join(' ')))
    ? 1
    : 0;

/**
 * FR-1198R2 (LS-1198R2 B1, LO-1198R2 C1): how a row names the food. 2: the
 * food is the row's whole name or whole head before the first comma
 * ("Oatmeal, NFS", "Pancakes, plain"). 1: USDA's group-first form
 * "<Group>, <food>, <form>", a one-word group then the food ("Fish, sardine,
 * Atlantic, ...", "Beans, black, ...", "Yogurt, Greek, ..." for "greek
 * yogurt"), or a head of the query's words in another order ("Greek yogurt,
 * plain" for "yogurt greek"). 0: a head that only begins with the food and
 * goes on to another dish ("Sardine sandwich", "Salmon salad") or any other
 * mention.
 */
function namesFood(item: FoodResult, score: number, rawQuery: string): 0 | 1 | 2 {
  const q = words(rawQuery);
  const [group, food, ...rest] = item.name.split(',').map((part) => words(part));
  // FR-1212R1 (LO-1212 B3): USDA's "Babyfood, <food>, ..." rows are a baby food made of the food, not the food in
  // its group, so they get no group-first credit ("Babyfood, green beans, ..." is not "green beans").
  if (group.join(' ') === 'babyfood') return 0;
  if (score === 100) {
    // FR-1198R3 (LO-1198R3 B1): a head-only match whose later comma part holds
    // the head's words inside a longer name ("Fish, fish sticks, ...",
    // "Butter, Clarified butter (ghee)", "Pork, cured, salt pork, raw") is
    // USDA's group-first form for that other food, so 1, not 2. "egg whole"
    // (PLAIN_PARTS) is the plain form of the head, not another food.
    if (sameWords(words(item.name), q)) return 2;
    const otherFood = [food, ...rest].some(
      (part) =>
        !!part &&
        part.length > group.length &&
        containsRun(part, group) &&
        !PLAIN_PARTS.has(part.join(' ')),
    );
    return otherFood ? 1 : 2;
  }
  const sorted = (list: string[]) => [...list].sort().join(' ');
  // The query's words in another order ("yogurt greek" for "Greek yogurt, plain").
  if (sorted(group) === sorted(q)) return 1;
  if (!food || group.length !== 1) return 0;
  return sameWords(food, q) || sorted([...group, ...food]) === sorted(q) ? 1 : 0;
}

/** USDA's food category of a row (a stored row keeps it as a category:<name> tag); '' when it has none. */
function categoryOf(item: FoodResult): string {
  const tagged = (item.tags ?? [])
    .find((t) => t.startsWith(CATEGORY_TAG))
    ?.slice(CATEGORY_TAG.length);
  const category = tagged ?? item.category ?? '';
  return category === 'generic' ? '' : category;
}
/** FR-1212R1: an unbranded row holding every typed word as a whole word and named for the food (namesFood level 2). */
function namesTheFood(item: FoodResult, q: string): boolean {
  const { score, whole } = matchOf(item, q);
  return whole && !isBranded(item) && namesFood(item, score, q) === 2;
}
/**
 * FOOD-SPEED-BE: whether a row is the typed food itself: a basic food named for it, or a packaged one whose name says all
 * that is typed and nothing else, but for its brand. A typed word is found in a brand only when that brand is typed to its
 * end, without "Company": "best foods mayo" is no Cajun mayo of Best Stop Cajun Food. The company behind the comma of
 * "PowerBar, Premier Nutrition" is not the brand. Open Food Facts then adds more foods, but no better first one. A row of
 * 0 kcal is not taken for it: the rows still to come may say more (zeroBehind).
 */
function isTypedFood(item: FoodResult, q: string, brands: TypedBrands): boolean {
  if (isZero(item)) return false;
  const { score, whole } = matchOf(item, q);
  if (whole && !isBranded(item) && namesFood(item, score, q)) return true;
  const typed = words(q);
  const brand = words((item.brand_or_restaurant ?? '').split(',')[0]);
  while (brand.length > 1 && COMPANY_WORDS.has(brand[brand.length - 1])) brand.pop();
  if (!brand.length || ![...brands.words].every((w) => brand.includes(w))) return false;
  const isBrandTyped = brand.every((w) => typed.includes(w));
  const name = words(item.name);
  const at = name.findIndex((_, i) => startsWithWords(name.slice(i), brand));
  const food = at < 0 ? name : name.filter((_, i) => i < at || i >= at + brand.length);
  return (
    typed.every((w) => name.includes(w) || (isBrandTyped && brand.includes(w))) &&
    food.every((w) => typed.includes(w))
  );
}
/**
 * FOOD-FAST-BE: which rows of the brand list stand where a service's would in an early answer: all of them, but when our own
 * catalog holds the food of the typed brand (USDA writes it in capitals: "Sauce, barbecue, SWEET BABY RAY'S") only those
 * named as it is typed, with its calories or with calories that no fewer rows of the list say. So "Fritos" goes before
 * "Dip, FRITO'S, bean"; a jerky "Sweet Baby Ray's" of Bridgford, the one "DASANI" of 200 kcal and the powder of Pedialyte,
 * where most rows are its drink, stand behind ours, as in a full answer (placeListRows).
 */
function passesCatalog(
  catalog: readonly FoodResult[],
  list: readonly FoodResult[],
  q: string,
  brands: TypedBrands,
): (row: FoodResult) => boolean {
  const read = (text: string) => words(spoken(text).join(' '));
  const typed = read(q);
  const held = (rows: readonly FoodResult[]) => rows.filter(holdsEveryWord(q, brands, rows));
  const isOfTypedBrand = (row: FoodResult) =>
    row.basic_food &&
    brandInUsdaName(row) &&
    read((row.name.match(/[A-Z][A-Z'\u2019]{2,}/g) ?? []).join(' ')).some((w) => typed.includes(w));
  const ours = held(catalog).filter(isOfTypedBrand);
  if (!ours.length) return () => true;
  const listed = held(list);
  const agree = (a: FoodResult, b: FoodResult) =>
    saysTheSame(Number(a.calories), Number(b.calories));
  const sayers = (row: FoodResult) => listed.filter((other) => agree(other, row)).length;
  const passing = listed.filter(
    (row) =>
      read(row.name).every((w) => typed.includes(w)) &&
      ours.every((our) => agree(our, row) || sayers(our) <= sayers(row)),
  );
  return (row) => passing.includes(row);
}
/** The best match of a row, its name and what is typed read in each of their ways. */
const bestMatch = (item: FoodResult, typed: readonly string[]) =>
  namesOf(item)
    .flatMap((name) => typed.map((q) => matchOf({ ...item, name }, q)))
    .reduce((best, match) => (match.score > best.score ? match : best));
const wholeName = (item: FoodResult, q: string[]) => (sameWords(words(item.name), q) ? 1 : 0);
const builtIn = (item: FoodResult) => ((item.tags ?? []).includes(SEED_TAG) ? 1 : 0);

/**
 * De-duplicate by food identity (the first source listed wins), then rank.
 * R3 (LO-FOOD B1): whole-word matches come first, a basic food before any
 * other unbranded food before a branded one, then the rest by match quality.
 * FR-1198 (LS-1198 B1, LO-1198 B1) and FR-1198R2: ahead of all of those, an
 * unbranded row that names the food (namesFood: its whole head first, then
 * USDA's group-first form) comes before an unbranded row that only mentions
 * it ("Oatmeal, NFS" before "Bread, oatmeal"; "Fish, sardine, ..." before
 * "Sardine sandwich"), whatever its USDA data type. FR-1198R3: at each naming
 * level a row filed under another category than the food's own rows comes
 * after them. The exact whole name, the plain form, a built-in row, shorter
 * names and then A-Z break ties.
 * FOOD-SEARCH-FIX-BE: ahead of all of those, a row whose brand a typed word names ("fairlife"), or the brand of a typed
 * store ("costco": Kirkland Signature), then among those the row that best matches the other typed words ("protein
 * shake"). With no typed brand word the order is as before.
 * BRAND-FOODS-BE, FIX-1343-1: `fromList` are the ids of our own brand list's rows (each a packaged food, whether its
 * source names a brand or not). They never change the order of the other rows: each is placed among them
 * (placeListRows). With no list row the order is as before.
 */
function rankFoodResults(
  items: FoodResult[],
  typed: string,
  limit: number,
  own: ReadonlySet<string> = new Set(),
  brands: TypedBrands = NO_BRANDS,
  fromList: ReadonlySet<string> = new Set(),
  wish: ProteinWish | null = null,
): FoodResult[] {
  const q = asMilk(typed);
  const byIdentity = new Map<string, FoodResult>();
  // FOOD-TRUE-BE (LO-FOOD C9): one food from two sources shows once. A name plus brand already listed from another
  // source is that food again (the first source listed wins: catalog, then USDA, then Open Food Facts); one source's
  // other products with that name and brand (another barcode or USDA id) stay, as R5 keeps them.
  const sourceOfName = new Map<string, string>();
  for (const item of items) {
    if (fromList.has(item.id) && isZero(item) && countsThePack(typed, item)) continue;
    const key = identityOf(item);
    const kept = byIdentity.get(key);
    if (kept) {
      if (item.basic_food && !kept.basic_food) byIdentity.set(key, { ...kept, basic_food: true });
      continue;
    }
    const source = sourceOf(item, own);
    if (source) {
      const first = sourceOfName.get(nameAndBrandOf(item));
      if (first && first !== source) continue;
      if (!first) sourceOfName.set(nameAndBrandOf(item), source);
    }
    byIdentity.set(key, item);
  }

  const qWords = words(q);
  const otherWords = q
    .toLowerCase()
    .split(/[^\p{L}\p{N}%]+/u)
    .filter((w) => w && !brands.words.has(foldWord(w)) && !brands.storeWords.has(foldWord(w)))
    .join(' ');
  const otherWordsTyped = words(otherWords);
  // FOOD-RANK-BE: a nickname ("coke") is also read as its brand ("coca cola"), and a row's better match counts.
  const nickname = brands.stores.some((s) => s.nickname);
  const asked = [q, nickname ? storeBrandQuery(q) : null].filter((t): t is string => !!t);
  const tierOf = (item: FoodResult) =>
    item.basic_food && !brandInUsdaName(item)
      ? 2
      : isBranded(item) || fromList.has(item.id)
        ? 0
        : 1;
  const listed = [...byIdentity.values()];
  const holdsTyped = holdsTypedFood(q, brands, listed, wish);
  const knownFood = listed.some(
    (item) => !fromList.has(item.id) && (item.basic_food || tierOf(item) > 0) && holdsTyped(item),
  );
  /** The brand's own words when all of them, two or more, are typed as a run; else none. */
  const typedRun = (item: FoodResult): string[] => {
    const run = words((item.brand_or_restaurant ?? '').split(',')[0]);
    const isTyped = () => run.length > 1 && containsRun(qWords, run);
    while (run.length > 1 && !isTyped() && COMPANY_WORDS.has(run[run.length - 1])) run.pop();
    return isTyped() ? run : [];
  };
  const brandRun = (item: FoodResult) => (knownFood ? [] : typedRun(item));
  const runs = listed.map(typedRun).filter((run) => run.length);
  /** FOOD-RANK-BE: whether something beside the brand is typed. */
  const more = (runs.length ? qWords : otherWordsTyped).some(
    (w) => !runs.some((run) => run.includes(w)),
  );
  /**
   * FOOD-RANK-BE: a brand written in the name of a row without a brand is its brand ("365 Original Hummus"), when more
   * than the brand is typed and the row states a portion (a row of 100 g without a brand says neither whose nor how much).
   */
  const brandNamed = (item: FoodResult) => {
    const brand = item.brand_or_restaurant || (more && hasPortion(item) ? item.name : '');
    return (
      foldedWords(brand).some((w) => brands.words.has(w)) || brandOfTypedStore(brand, brands.stores)
    );
  };
  const { silent, untyped } = untypedWords(asked, brands);
  const scored = listed.map((item): Scored => {
    const tier = tierOf(item);
    const holdsAll = holdsTyped(item) ? 1 : 0;
    // A nickname's brand never passes a plain food that holds every typed word ("Beverages, coke or cola").
    const plain = nickname && tier > 0 && holdsAll;
    const brand = plain ? 2 : brandNamed(item) ? 1 : 0;
    // FIX-1292-1 (F2): among the brand's rows, one whose name (before a comma or " - ") is or ends with the other typed
    // words is that food ("Organic Creamy Peanut Butter"); the brand's other products ("Peanut Butter Cups") follow,
    // and each part keeps the order below on the whole typed words.
    // A first part that is only the brand ("365 EVERYDAY VALUE, PRETZELS") is not the food.
    const heads = namesOf(item).map((name) => {
      const parts = name.split(/,| - /).map((part) => words(part));
      return (
        parts.find((part) => part.some((w) => !silent.has(w) && !brands.words.has(w))) ?? parts[0]
      );
    });
    const namesOther =
      brand &&
      otherWordsTyped.length > 0 &&
      heads.some((head) => sameWords(head.slice(-otherWordsTyped.length), otherWordsTyped))
        ? 1
        : 0;
    const { score, whole } = bestMatch(item, asked);
    const named = whole && tier > 0 ? namesFood(item, score, q) : 0;
    // FR-1212R1 (LO-1212 B3): a whole-word unbranded row whose first comma part holds a typed word ("Milk, ...",
    // "Beans, snap, green, ...") comes before one holding the words only in a later part ("Egg custards, dry mix,
    // prepared with 2% milk").
    const lead =
      whole && tier > 0 && words(item.name.split(',')[0]).some((w) => qWords.includes(w)) ? 1 : 0;
    return {
      item,
      score,
      named,
      tier,
      whole,
      group: whole ? tier : 0,
      lead,
      offCategory: 0,
      brand,
      // The whole brand typed, then a word of it.
      inBrand: brandRun(item).length ? 2 : Number(brandNamed(item)),
      namesOther,
      holdsAll,
      ...untyped(item),
    };
  });

  // FR-1198R3 (LO-1198R3 C1, owner #192-D2 op 1): USDA's food category. The
  // basic rows (SR Legacy, Foundation and the built-in foods) are filed under
  // USDA's food groups ("Pork Products"), the other unbranded rows (FNDDS)
  // under its survey categories ("Sausages"), so a category is compared only
  // inside its own tier. The food's own category in a tier is the one most of
  // that tier's whole-word rows are filed under (a tie: none). A row that is
  // named for the food (level 2) but filed under another category ranks after
  // the rows named for it at that level ("Sausage, NFS" before a "Sausage, ..."
  // row filed under legumes). A row with no category ranks as before.
  // A built-in food is the catalog's own row for its food, so when built-in
  // rows are named for the food their category is the basic tier's own one.
  const ownCategory = new Map<number, string>();
  for (const tier of [1, 2]) {
    const inTier = scored.filter((s) => s.whole && s.tier === tier && categoryOf(s.item));
    const builtInNamed = inTier.filter((s) => s.named === 2 && builtIn(s.item));
    const counts = new Map<string, number>();
    for (const s of builtInNamed.length ? builtInNamed : inTier) {
      const category = categoryOf(s.item);
      counts.set(category, (counts.get(category) ?? 0) + 1);
    }
    const [top, next] = [...counts].sort((a, b) => b[1] - a[1]);
    if (top && (!next || top[1] > next[1])) ownCategory.set(tier, top[0]);
  }
  for (const s of scored) {
    const category = categoryOf(s.item);
    const own = ownCategory.get(s.tier);
    s.offCategory = s.named === 2 && category && own && category !== own ? 1 : 0;
  }

  // The row that names and matches the food best; 0 when only the name's length and letters are left to tell.
  const byMatch = (a: Scored, b: Scored) =>
    b.named - a.named ||
    a.offCategory - b.offCategory ||
    b.group - a.group ||
    b.lead - a.lead ||
    b.score - a.score ||
    // FR-1198R3 (LO-1198R3 C2): the row named exactly the query before a row
    // whose head only is the query (ahead of the plain form), and a built-in
    // row before a USDA row (ahead of the length tiebreak).
    wholeName(b.item, qWords) - wholeName(a.item, qWords) ||
    plainForm(b.item) - plainForm(a.item) ||
    builtIn(b.item) - builtIn(a.item);
  const byName = (a: Scored, b: Scored) =>
    a.item.name.length - b.item.name.length || a.item.name.localeCompare(b.item.name);
  // FOOD-RANK-BE: among the rows of a typed brand, when more than the brand is typed, or a nickname: those that hold every
  // typed word, then those with the fewest words that name another product ("elite"), then as before, then the plainest.
  const plainest = more || nickname;
  const byBrand = (a: Scored, b: Scored) =>
    b.brand - a.brand ||
    (a.brand && plainest ? b.holdsAll - a.holdsAll || a.names - b.names : 0) ||
    b.namesOther - a.namesOther ||
    (a.brand && plainest ? byPlainness(a, b) : 0);
  scored.sort((a, b) => byBrand(a, b) || byMatch(a, b) || byName(a, b));
  const ranked = fromList.size
    ? placeListRows(scored, {
        otherWordsTyped,
        brands,
        fromList,
        byMatch,
        byName,
        holdsTyped,
        silent,
        brandRun,
        plainest,
      })
    : scored;
  const withoutCaloriesBehind = (rows: Scored[]) =>
    zeroTyped(typed) ? rows : zeroBehind(rows, { typed, own, brandAlone: !plainest });
  const inOrder = withoutCaloriesBehind(ranked);
  // FOOD-BRAND-ALONE-BE: only where neither a known food nor a brand word says what is typed.
  const isRead = knownFood || brands.words.size > 0 || brands.stores.length > 0;
  const ofBrand = isRead ? [] : withoutCaloriesBehind(brandFirst(inOrder, q, own, fromList));
  const placed = [...ofBrand, ...inOrder.filter((s) => !ofBrand.includes(s))];
  return proteinFirst(oddBehind(placed, own, words(typed)), typed, wish?.grams ?? null, own)
    .slice(0, limit)
    .map((s) => s.item);
}

/**
 * Whether a row holds every typed word. PROTEIN-SEARCH-BE: a brand's bar whose name is only its taste ("Caramel Cashew") says
 * in its serving ("1 bar") that it is the typed kind of food.
 */
function holdsTypedFood(
  typed: string,
  brands: TypedBrands,
  rows: FoodResult[],
  wish: ProteinWish | null,
): (item: FoodResult) => boolean {
  const holds = holdsEveryWord(typed, brands, rows);
  if (!wish && !isProteinTyped(typed) && !isProteinBrandTyped(typed)) return holds;
  const less = withoutKind(typed, brands);
  const holdsLess = less ? holdsEveryWord(less, brands, rows) : () => false;
  return (item) =>
    (holds(item) && !isOtherKind(typed, item)) || (holdsLess(item) && isOfKind(typed, item));
}

/**
 * PROTEIN-SEARCH-BE: the rows in the order of the typed grams of protein. Bare grams that are no protein ("kind bar 40g") are an
 * amount: then the order is the one without them.
 */
function rankForWish(
  items: FoodResult[],
  typed: string,
  limit: number,
  own: ReadonlySet<string> | undefined,
  brands: TypedBrands,
  fromList: ReadonlySet<string>,
  wish: ProteinWish | null,
): { results: FoodResult[]; isAmount: boolean } {
  const rank = (by: ProteinWish | null) =>
    rankFoodResults(items, typed, limit, own, brands, fromList, by);
  if (!wish || wish.isSure) return { results: rank(wish), isAmount: false };
  const results = rank(null);
  const holding = results.filter(holdsTypedFood(typed, brands, results, wish));
  const isAmount = !isProteinMeant(wish, holding);
  return { results: isAmount ? results : rank(wish), isAmount };
}

/**
 * The portion of a USDA food. R2 (LO-FOOD B2): with no package serving it is 100 g, so it is called "100 g", never "1 serving".
 * PROTEIN-SEARCH-BE: a packaged food's serving is its label's. USDA counts the numbers for 100 g out of that serving, so they
 * agree with the label's own calories for it (all but 9 of 409,252 foods in its file of 2026-10-29). Millilitres are written
 * behind the words, as in the brand list ("1 Bottle (414 ml)").
 */
function usdaServing(food: UsdaFood): { text: string; isLabel: boolean } {
  const { householdServingFullText: words, servingSize: size, servingSizeUnit = '' } = food;
  const unit = /^(?:g|grm|gm)$/i.test(servingSizeUnit)
    ? 'g'
    : /^mlt?$/i.test(servingSizeUnit)
      ? 'ml'
      : '';
  if (food.dataType !== 'Branded' || !unit || !size || !(size > 0))
    return {
      text: words || (size ? `${size}${servingSizeUnit || 'g'}` : HUNDRED_GRAMS),
      isLabel: false,
    };
  const amount = `${Math.round(size * 10) / 10} ${unit}`;
  const isSaid = unit === 'g' || /\bml\b/i.test(words ?? '');
  const text = !words ? amount : isSaid ? words : `${words} (${amount})`;
  return { text, isLabel: text !== HUNDRED_GRAMS };
}

/** Two rows whose calories in 100 g are this near say the same of a food: a fifth, or the 5 a label rounds to. */
const SAME_KCAL_SHARE = 0.2;
const LABEL_STEP = 5;
const saysTheSame = (a: number, b: number): boolean =>
  Math.abs(a - b) <= Math.max(LABEL_STEP, SAME_KCAL_SHARE * Math.max(a, b));
/** So many times more or less is no other kind of the food but a wrong number. */
const WRONG_TIMES = 1.5;
/**
 * ODD-NUMBER-BE: a first row the public typed in gives way when its calories are WRONG_TIMES away from what most others
 * say. Of the packaged rows of the same food, by every word of its name, each counts those that say the same. The first of
 * those with the most, three or more, goes before a first row that has at most half as many: "Silk oat milk" 160, where
 * the others say 45. Public rows hold the numbers of a bottle, or of a spoon, as those of 100 g. A label's number is its
 * own: rice of 192 kcal beside one of 378 is cooked. A row of 0 says nothing here: a label prints 0 for a spoon of
 * mustard. No row is left out.
 */
function oddBehind(ranked: Scored[], own: ReadonlySet<string>, typed: string[]): Scored[] {
  const [first] = ranked;
  const kcal = (s: Scored) => Number(s.item.calories);
  // The member's own foods are theirs (sourceOf says so): none gives way, and none says anything of a public one.
  const isPublic = (s: Scored) => sourceOf(s.item, own) === 'off';
  const says = (s: Scored) =>
    s.tier === 0 &&
    !s.item.basic_food &&
    s.holdsAll > 0 &&
    !own.has(s.item.id) &&
    kcal(s) > NO_KCAL;
  if (!first || !isPublic(first) || !says(first)) return ranked;
  const agree = (a: Scored, b: Scored) => saysTheSame(kcal(a), kcal(b));
  // Also a word its brand holds ("Cola" of Pepsi-Cola) or that only starts as typed ("Rotelle" is no "Rotel").
  const beside = (s: Scored) => words(s.item.name).filter((w) => !typed.includes(w));
  const foodOf = (s: Scored) =>
    `${s.namesOther} ${[...new Set([...s.untyped, ...beside(s)])].sort().join(' ')}`;
  const same = ranked.filter(
    (s) => says(s) && s.inBrand >= first.inBrand && foodOf(s) === foodOf(first),
  );
  // The public's rows are each typed in by somebody; a maker's label is one, however many packs carry it.
  const voice = (s: Scored) =>
    isPublic(s) ? s.item.id : `${s.item.brand_or_restaurant} ${kcal(s)}`;
  const sayers = (a: Scored) => new Set(same.filter((b) => agree(a, b)).map(voice)).size;
  const most = Math.max(...same.map(sayers));
  const next = same.find((s) => sayers(s) === most) ?? first;
  const [less, more] = [kcal(first), kcal(next)].sort((a, b) => a - b);
  if (most < 3 || sayers(first) > most / 2 || more <= WRONG_TIMES * less) return ranked;
  return [next, ...ranked.filter((s) => s !== next)];
}

/**
 * FOOD-RANK-BE: of two rows of a typed brand, the plainer: the one with fewer words nobody typed, first those that name
 * no food ("elite"), then the one that states a portion.
 */
const byPlainness = (a: Scored, b: Scored) =>
  a.names - b.names || a.extra - b.extra || byPortion(a, b);
const byPortion = (a: Scored, b: Scored) => Number(hasPortion(b.item)) - Number(hasPortion(a.item));

const isZero = (item: FoodResult) => Number(item.calories) === 0;
/** So many calories in 100 g are as good as none: a public row of Dasani water has 5. */
const NO_KCAL = 5;
/** Words by which a food's name or brand says that it is the one without calories. */
const WITHOUT_CALORIES =
  /\b(?:diet|zero|light|lite|max|(?:sugar|calorie)[- ]free|(?:no|low)[- ]calories?)\b/i;
/** The words as they are typed, without the apostrophe: "French's" and "frenchs" are one, "french" is another. */
const spoken = (text: string) =>
  text
    .toLowerCase()
    .replace(/['\u2019]/g, '')
    .replace(/&/g, ' and ')
    .split(/[^\p{L}\p{N}%]+/u)
    .filter(Boolean);
/**
 * FOOD-BRAND-ALONE-BE: a brand whose words are food words too ("old bay", "french's") is not read as a brand by the
 * vocabulary, so another maker's product flavored with it can come first ("Old Bay Tuna", a pretzel named "French's
 * Mustard", "Buffalo Hummus and Tostitos Tortilla Chips"). When what is typed starts with the whole name of a brand of two
 * listed rows or more, or of one that ends in 's, these are the brand's own rows that go before such a first row, those
 * with the fewest words that nobody typed first:
 *  - the brand alone is typed ("old bay"; one word only if it ends in 's): those whose name starts with it;
 *  - a food is typed beside it ("frenchs mustard"): those that hold every typed word. A row of our own list does not pass
 *    a first row of a live source here. A first row whose name holds all that is typed as it is typed ("Reese's Puffs
 *    Cereal") gives way only to one that says no more beside it.
 * None when the first row is the member's own, or is of that brand or its company ("Heinz USA"), or is named for it by its
 * owner or by nobody else ("Smucker's Strawberry Jam" of The J.M. Smucker Company); beside a brand without 's, also when it
 * says no maker or starts with the brand.
 */
function brandFirst(
  ranked: Scored[],
  q: string,
  own: ReadonlySet<string>,
  fromList: ReadonlySet<string>,
): Scored[] {
  const typed = spoken(q);
  const makerOf = ({ item }: Scored) => (item.brand_or_restaurant ?? '').split(',')[0].trim();
  const isPossessive = (run: string[]) =>
    ranked.some((s) => /['\u2019]s$/i.test(makerOf(s)) && sameWords(spoken(makerOf(s)), run));
  const run = ranked
    .map((s) => spoken(makerOf(s)))
    .filter((maker) => maker.length > 0 && startsWithWords(typed, maker))
    .sort((a, b) => b.length - a.length)
    .find((maker, _, makers) => {
      const isMany = makers.filter((other) => sameWords(other, maker)).length > 1;
      if (maker.length < typed.length) return isMany || isPossessive(maker);
      return isMany && (typed.length > 1 || isPossessive(maker));
    });
  if (!run) return [];
  // USDA writes the brand as the first part of the name, too: "OLD BAY, SEASONING".
  const isIts = (s: Scored) => {
    const [start, ...rest] = s.item.name.split(',');
    return [makerOf(s), rest.length ? start : ''].some((text) => sameWords(spoken(text), run));
  };
  const [top] = ranked;
  const name = spoken(top.item.name);
  const owners = words(makerOf(top).replace(/^the /i, ''));
  const plainRun = words(run.join(' '));
  const isNamedForIt = startsWithWords(name, run);
  const isOwners = !owners.length || plainRun.some((w) => owners.includes(w));
  if (own.has(top.item.id) || isIts(top) || startsWithWords(owners, plainRun)) return [];
  if (isNamedForIt && isOwners) return [];
  const isAlone = run.length === typed.length;
  const isPlain = !isPossessive(run) && (isNamedForIt || !owners.length);
  if (isAlone ? sameWords(name, typed) : isPlain) return [];
  // "green giant green beans": the second "green" is to be in the name, not in the brand.
  const twice = typed.slice(run.length).filter((w) => run.includes(w));
  // A label says 0 for a spoon of mustard: that is no better number than the calories of the same food.
  const hasLess = (s: Scored, called: string[]) =>
    isZero(s.item) && !isZero(top.item) && !isNamedForIt && name.every((w) => called.includes(w));
  // "Cream Soda" of A&W without calories, where another of that name has them: an empty row, or the diet one.
  const isOtherZero = (s: Scored, called: string[]) =>
    isZero(s.item) &&
    !zeroTyped(q) &&
    (WITHOUT_CALORIES.test(s.item.name) ||
      ranked.some((o) => !isZero(o.item) && sameWords(spoken(o.item.name), called)));
  const beside = (text: string[]) => text.filter((w) => !typed.includes(w)).length;
  const isCalledSo = containsRun(name, typed);
  const passes = (s: Scored) => {
    const called = spoken(s.item.name);
    if (isAlone) return startsWithWords(called, run);
    return (
      s.holdsAll > 0 &&
      twice.every((w) => called.includes(w)) &&
      !hasLess(s, called) &&
      !isOtherZero(s, called) &&
      (!fromList.has(s.item.id) || fromList.has(top.item.id)) &&
      (!isCalledSo || beside(called) <= beside(name))
    );
  };
  return ranked.filter((s) => isIts(s) && passes(s)).sort((a, b) => a.extra - b.extra);
}

/**
 * FOOD-RANK-BE: a packaged food of 0 kcal gives way to rows that hold all that is typed and have calories, in two cases:
 *  - it says that it is the one without calories, and what is typed does not ("coke": a Coke before Coke Zero);
 *  - the other row is the same food, with no word it lacks: beside a typed brand no word at all ("mio": a water enhancer
 *    is no "Mio & Rio Vanilla Curd Dessert"), else no word that names a food ("ice mountain": no ice cream), or no word
 *    of its name when none of them is typed ("pam": the fusilli of a brand PAM is no cooking spray).
 * So a food that has none for real (a pickle, a water, a seasoning) stays. Not when a typed word says that it can be 0
 * (zeroTyped); the member's own foods are theirs. A food of the typed brand gives way to that brand's foods only, and when
 * the brand is all that is typed (`brandAlone`) its plain food stays ("bubly" before "Bubly burst"). None gives way to a
 * packaged row that names no brand: "dasani" has a public one of 200 kcal. The rows it gives way to are lifted before it,
 * so no other row passes it.
 */
function zeroBehind(
  ranked: Scored[],
  o: { typed: string; own: ReadonlySet<string>; brandAlone: boolean },
): Scored[] {
  const textOf = ({ item }: Scored) => `${item.name} ${item.brand_or_restaurant ?? ''}`;
  const typedSo = WITHOUT_CALORIES.test(o.typed);
  const typedWords = words(o.typed);
  const placed = new Set<Scored>();
  for (const zero of ranked) {
    const stays =
      zero.tier > 0 ||
      !isZero(zero.item) ||
      o.own.has(zero.item.id) ||
      (o.brandAlone && zero.inBrand > 0 && zero.extra === 0);
    if (!stays) {
      const saysSo = !typedSo && WITHOUT_CALORIES.test(textOf(zero));
      const held = new Set(words(textOf(zero)));
      const sameFood = (s: Scored) =>
        (zero.inBrand > 0
          ? s.untyped
          : words(s.item.name).some((w) => typedWords.includes(w))
            ? s.untypedFood
            : words(s.item.name)
        ).every((w) => held.has(w));
      ranked
        .filter(
          (s) =>
            s.holdsAll &&
            Number(s.item.calories) > NO_KCAL &&
            s.inBrand >= zero.inBrand &&
            (s.tier > 0 || !!s.item.brand_or_restaurant) &&
            (saysSo || sameFood(s)),
        )
        .forEach((s) => placed.add(s));
    }
    placed.add(zero);
  }
  return [...placed];
}

/** The text about a pack: "6 Pack", "6-16.9 Fl Oz", "1 L BOTTLE". */
const PACK_TEXT =
  /\b\d+(?:[-.x\s]+\d+)*[-\s]*(?:pack|pk|ct|count|l|liter|litre|ml|fl|oz|ounce|can|bottle)s?\b/gi;
/** FOOD-RANK-BE: a count typed in front ("6 grapes") that a row holds only in the text about its pack. */
function countsThePack(typed: string, item: FoodResult): boolean {
  const count = /^\s*(\d+)\s/.exec(typed)?.[1];
  if (!count || zeroTyped(typed)) return false;
  const text = `${item.name} ${item.brand_or_restaurant ?? ''}`;
  const holds = (t: string) => foodWords(t).includes(count);
  return holds(text) && !holds(text.replace(PACK_TEXT, ' '));
}

/** Words that name no other food of a brand: the plain one, words that describe, the trade's words, the text about a pack. */
const PLAIN_WORDS: ReadonlySet<string> = new Set(
  (
    'original plain organic natural classic regular ultra filtered purified spring the and with of by a market everyday ' +
    'value brand can bottle glass glasse half gallon liter pack count ct fl oz ounce ml'
  ).split(' '),
);
/**
 * FOOD-RANK-BE: the words of a row's name nobody typed: `extra` counts them, `names` those that name no food either
 * ("elite" for "core power chocolate"). `silent` are the words that are never counted.
 */
function untypedWords(asked: readonly string[], brands: TypedBrands) {
  const typed = asked.map(words);
  const silent = new Set(
    [...PLAIN_WORDS, ...brands.stores.flatMap((s) => words(storeOwnWords(s).join(' ')))].filter(
      (w) => !typed[0].includes(w) || brands.storeWords.has(w),
    ),
  );
  const known = new Set([...typed.flat(), ...silent, ...brands.words]);
  // The last word can be half typed ("core power choc").
  const last = typed[0][typed[0].length - 1] ?? '';
  const isTyped = (w: string) =>
    known.has(w) ||
    /^\d+[a-z]{0,2}$/.test(w) ||
    (last.length >= BRAND_MIN_PREFIX && w.startsWith(last));
  const untyped = (item: FoodResult) => {
    const brand = new Set(words(item.brand_or_restaurant ?? ''));
    const [left] = namesOf(item)
      .map((name) => [...new Set(words(name))].filter((w) => !isTyped(w) && !brand.has(w)))
      .sort((a, b) => a.length - b.length);
    const untypedFood = left.filter((w) => brands.foodWords.has(w));
    const names = brands.foodWords.size ? left.length - untypedFood.length : 0;
    return { extra: left.length, names, untyped: left, untypedFood };
  };
  return { silent, untyped };
}

interface Scored {
  item: FoodResult;
  score: number;
  named: number;
  tier: number;
  whole: boolean;
  group: number;
  lead: number;
  offCategory: number;
  brand: number;
  inBrand: number;
  namesOther: number;
  /** Its name and brand hold every typed word (holdsEveryWord). */
  holdsAll: number;
  /** How many words of its name nobody typed, and how many of them name no food (untypedWords); the words themselves. */
  extra: number;
  names: number;
  untyped: string[];
  untypedFood: string[];
}

/** The small words Postgres' English word search drops from what is typed (its own list, english.stop). */
export const SMALL_WORDS: ReadonlySet<string> = new Set(
  (
    'i me my myself we our ours ourselves you your yours yourself yourselves he him his himself she her hers herself it ' +
    'its itself they them their theirs themselves what which who whom this that these those am is are was were be been ' +
    'being have has had having do does did doing a an the and but if or because as until while of at by for with about ' +
    'against between into through during before after above below to from up down in out on off over under again further ' +
    'then once here there when where why how all any both each few more most other some such no nor not only own same so ' +
    'than too very s t can will just don should now'
  ).split(' '),
);

/**
 * FIX-1343-2, FIX-1343-3, FIX-1343-4: whether a row's name and brand together hold what is typed. One rule: a row must hold
 * every typed word that names something, and what names no food counts only when one of `rows` is written with it and with
 * the words typed around it. What names no food:
 *  - a small word ("a banana", "chicken so" on the way to soup): it counts when a brand has it beside the word typed before
 *    or after it ("chicken of the sea"), or, from two letters on, a food of such a brand has ("just egg"; not "a waffle",
 *    which Chick-Fil-A sells);
 *  - a count in front ("2 boiled eggs"): when a row whose name or brand starts with it holds the other words that count
 *    ("7 up", "365"; not "3 chicken tenders" for "3 OZ BEEF TENDER");
 *  - a last word of one or two letters ("a pl"): when a name or a brand starts with all that is typed ("special k").
 * Words are read as the word search reads them (foodWordQueries, brand-foods.read.ts): by their root as Postgres takes it
 * ("dried" is "dry", "mixed" is "mix"; food-word-root.ts, with the few words that stay as they are written), and the last
 * one, from BRAND_MIN_PREFIX letters on, also as the start of a word, because the phone asks while the member types.
 * Beyond that they are the same as a person reads them: "90/10" is in "90% lean meat / 10% fat", and a brand is the same
 * with or without its accents, its apostrophe or its "and", in one word or in two ("land o lakes", "Land O'Lakes"; "7 up",
 * "7UP"; "ben and jerrys", "Ben & Jerry's"). A typed store is held by a row of its own brand ("costco", Kirkland
 * Signature), as everywhere in the search.
 */
function holdsEveryWord(
  typed: string,
  brands: TypedBrands,
  rows: readonly FoodResult[],
): (item: FoodResult) => boolean {
  const read = (text: string | null) =>
    foodWords((text ?? '').normalize('NFD').replace(/\p{M}/gu, '')).filter((w) => w !== 'and');
  // Each word alone and joined to the next one, by its root.
  const forms = (list: string[]) =>
    list.map((w, i) => [w, w + (list[i + 1] ?? '')].map((f) => wordRoot(f)));
  const q = read(foodSearchWords(typed).join(' '));
  const asked = forms(q);
  const last = q.length - 1;
  const written = rows.map((r) => [read(r.name), read(r.brand_or_restaurant)]);
  /** Whether a name or a brand of these starts with `run`, written in one word or in more. */
  const starts = (run: string, texts: string[][]) =>
    texts.some((t) => t.some((_, i) => t.slice(0, i + 1).join('') === run));
  const holds = ({ name, brand_or_restaurant: brand }: FoodResult, wanted: number[]) => {
    const store = brandOfTypedStore(brand || name, brands.stores) ? [...brands.storeWords] : [];
    const row = read([...namesOf({ name }), brand ?? '', ...store].join(' '));
    const held = new Set(forms(row).flat());
    const starting = (start: string) =>
      row.some((w, i) => (w + (row[i + 1] ?? '')).startsWith(start));
    return wanted.every(
      (i) =>
        [...asked[i], asked[i - 1]?.[1] ?? ''].some((f) => held.has(f)) ||
        (i === last && q[i].length >= BRAND_MIN_PREFIX && starting(q[i])),
    );
  };
  const counts = (w: string, i: number) => {
    if (!SMALL_WORDS.has(w))
      return i < last || !/^\p{L}{1,2}$/u.test(w) || starts(q.join(''), written.flat());
    const beside = [asked[i - 1]?.[1], i < last ? asked[i][1] : undefined];
    return written.some(([name, brand]) => {
      const [inName, inBrand] = [name, brand].map((t) => forms(t).flat());
      const isBeside = (list: string[]) => list.some((f) => beside.includes(f));
      return (
        isBeside(inBrand) || (w.length > 1 && inBrand.includes(asked[i][0]) && isBeside(inName))
      );
    });
  };
  const count = /^\d+$/.test(q[0] ?? '');
  const wanted = [...q.keys()].filter((i) => (i > 0 || !count) && counts(q[i], i));
  if (count && rows.some((r, n) => starts(q[0], written[n]) && holds(r, wanted))) wanted.push(0);
  return (item) => holds(item, wanted);
}

/**
 * FIX-1343-1, FIX-1343-2: where our own brand list's rows stand. The list adds foods; it never makes a search start worse
 * than it does without it. The other rows keep the order they have without the list, and a list row stands behind:
 *  - the first of them, when it holds every typed word (holdsEveryWord);
 *  - the last of them that is as good a match or better;
 *  - when it has no portion of its own (Open Food Facts: "100 g", numbers the public typed), every one of them that has
 *    a portion and holds every typed word.
 * What is typed as a brand counts wherever a row writes it: in the brand, in the brand's part before the first comma
 * without its company words ("Chicken of the Sea International"), or in the food's name ("ARCHER FARMS, TRAIL MIX", sold
 * by Target Stores). A run of two or more typed words is a brand when a row's brand is those words ("market pantry"),
 * unless a basic or plain food holds every typed word. Of list rows with one name and brand, the one nearest the middle
 * of their calories goes first.
 */
function placeListRows(
  scored: Scored[],
  o: {
    otherWordsTyped: string[];
    brands: TypedBrands;
    fromList: ReadonlySet<string>;
    byMatch: (a: Scored, b: Scored) => number;
    byName: (a: Scored, b: Scored) => number;
    holdsTyped: (item: FoodResult) => boolean;
    silent: ReadonlySet<string>;
    /** The brand's own words when all of them, two or more, are typed as a run; else none. */
    brandRun: (item: FoodResult) => string[];
    /** Whether the plainest row of the brand goes first: something beside the brand is typed, or a nickname. */
    plainest: boolean;
  },
): Scored[] {
  const { holdsTyped } = o;
  const others = scored.filter((s) => !o.fromList.has(s.item.id));
  const runs = scored.map((s) => o.brandRun(s.item)).filter((run) => run.length);
  const holdsBrand = (text: string | null) =>
    foldedWords(text ?? '').some((w) => o.brands.words.has(w)) ||
    brandOfTypedStore(text, o.brands.stores);
  const placed = scored.map((s) => {
    const { item, inBrand } = s;
    const own = o.brandRun(item);
    const parts = item.name.split(/,| - /);
    const inName = (r: string[]) => parts.some((part) => containsRun(words(part), r));
    const run = own.length ? own : (runs.find(inName) ?? []);
    const typedBrand = inBrand > 0 || run.length > 0 || holdsBrand(item.name);
    // The food itself, without a first part that is only the brand: 2 when it is the other typed words, 1 when it ends
    // with them. When only the brand is typed: 2 for a row of that brand, 1 for one that has it in its name.
    const rest = o.otherWordsTyped.filter((w) => !run.includes(w));
    const onlyBrand = (part: string) =>
      (holdsBrand(part) || (run.length > 0 && containsRun(words(part), run))) &&
      !words(part).some((w) => rest.includes(w));
    const food = words(parts.find((part) => !onlyBrand(part)) ?? parts[0]).filter(
      (w) => !run.includes(w) && !o.brands.words.has(w) && !o.silent.has(w),
    );
    const names = !typedBrand
      ? 0
      : !rest.length
        ? own.length
          ? 2
          : Math.sign(run.length)
        : sameWords(food, rest)
          ? 2
          : Number(sameWords(food.slice(-rest.length), rest));
    const holdsAll = typedBrand && o.plainest ? s.holdsAll : 0;
    return { s, typedBrand: Number(typedBrand), names, inBrand, holdsAll };
  });
  type Placed = (typeof placed)[number];
  const better = (a: Placed, b: Placed) =>
    b.typedBrand - a.typedBrand ||
    b.holdsAll - a.holdsAll ||
    (a.typedBrand && o.plainest ? a.s.names - b.s.names : 0) ||
    b.names - a.names ||
    (a.typedBrand && o.plainest ? byPlainness(a.s, b.s) : 0) ||
    // "mug root beer": the root beer of Mug that states its can, then the one of the brand "Mug Root Beer".
    (a.names === 2 && a.inBrand !== b.inBrand ? byPortion(a.s, b.s) : 0) ||
    b.inBrand - a.inBrand ||
    o.byMatch(a.s, b.s);

  const rest = placed.filter((p) => !o.fromList.has(p.s.item.id));
  const list = nearestMiddleFirst(
    placed
      .filter((p) => o.fromList.has(p.s.item.id))
      .sort((a, b) => better(a, b) || o.byName(a.s, b.s)),
    scored.map((s) => s.item),
    (p) => p.s.item,
    o.plainest,
  );
  const lastOf = (test: (p: Placed) => boolean) =>
    rest.reduce((last, p, i) => (test(p) ? i : last), -1);
  const first = others.length > 0 && holdsTyped(others[0].item) ? 0 : -1;
  // FOOD-RANK-BE: a plainer food of the typed brand that states its portion does not wait for a first row of 100 g.
  const passesFirst = (p: Placed) =>
    p.typedBrand > 0 &&
    others[0].tier === 0 &&
    o.plainest &&
    holdsTyped(p.s.item) &&
    hasPortion(p.s.item) &&
    !hasPortion(others[0].item);
  const lastPortion = lastOf(({ s }) => hasPortion(s.item) && holdsTyped(s.item));
  const behind = list.map((p) =>
    Math.max(
      first === 0 && passesFirst(p) ? -1 : first,
      lastOf((other) => better(other, p) <= 0),
      hasPortion(p.s.item) ? -1 : lastPortion,
    ),
  );
  return [-1, ...rest.keys()].flatMap((at) => [
    ...(at < 0 ? [] : [rest[at].s]),
    ...list.filter((_, i) => behind[i] === at).map((p) => p.s),
  ]);
}

/**
 * `list` with the rows of one name and brand put, in the places they hold, nearest the middle of their calories first.
 * FOOD-RANK-BE: with `portions`, first those that state a portion; and of two as near (each of a pair is as far from the
 * middle of the two), the one nearest the middle of every row of that name.
 */
function nearestMiddleFirst<T>(
  list: T[],
  all: FoodResult[],
  itemOf: (t: T) => FoodResult,
  portions: boolean,
): T[] {
  const nameOf = (item: FoodResult) => words(item.name).join(' ');
  const groupOf = (item: FoodResult) =>
    `${nameOf(item)}|${words(item.brand_or_restaurant ?? '').join(' ')}`;
  /** How far a row's calories are from the middle of the rows with its key. */
  const offMiddleOf = (keyOf: (item: FoodResult) => string) => {
    const groups = new Map<string, number[]>();
    for (const item of all)
      groups.set(keyOf(item), [...(groups.get(keyOf(item)) ?? []), Number(item.calories)]);
    return (t: T) => {
      const kcal = [...(groups.get(keyOf(itemOf(t))) ?? [])].sort((a, b) => a - b);
      const middle = (kcal[(kcal.length - 1) >> 1] + kcal[kcal.length >> 1]) / 2;
      return Math.abs(Number(itemOf(t).calories) - middle);
    };
  };
  const [offMiddle, offName] = [groupOf, nameOf].map(offMiddleOf);
  const queues = new Map<string, T[]>();
  for (const t of list)
    queues.set(groupOf(itemOf(t)), [...(queues.get(groupOf(itemOf(t))) ?? []), t]);
  const bare = (t: T) => (portions && !hasPortion(itemOf(t)) ? 1 : 0);
  for (const queue of queues.values())
    queue.sort(
      (a, b) => bare(a) - bare(b) || offMiddle(a) - offMiddle(b) || offName(a) - offName(b),
    );
  return list.map((t) => queues.get(groupOf(itemOf(t)))?.shift() ?? t);
}

// 24h TTL on cached search results — USDA/OFF data is effectively static at
// the per-day level and the upstream APIs are slow + rate-limited.
const SEARCH_CACHE_TTL_MS = 24 * 60 * 60 * 1000;
// v3 (FOOD-USDA-BE): the catalog's word search and catalog-first answers; v1 and
// b#1198's v2 entries are never served after this change. v4 (FOOD-TRUE-BE): an
// answer holds no food whose numbers cannot be true, so a v3 answer (which may) is
// never served. v5 (FIX-1222): real low-energy foods, alcohol held in tags and the
// limit taken after the check, so a v4 answer (which may hide them) is never served. v6 (FIX-1222R2): an answer
// holds no USDA Branded row stored before FIX-1222 with a 0 g macro and keeps foods whose fibre sits outside
// their carbohydrate, so a v5 answer (which may show the one and hide the other) is never served. v7
// (FOOD-SEARCH-FIX-BE): an answer holds the correction, brand order and label servings, so a v6 answer is never served.
// v8 (BRAND-FOODS-BE): an answer holds the brand list's foods and always SHARED_ANSWER_ROWS rows.
// v9 (FOOD-RANK-BE): which rows an answer holds follows the new order, so a v8 answer (cut in the old one) is not served.
// v10 (PROTEIN-SEARCH-BE): the same for a shake or a bar, and a USDA row states its pack's brand and its label's serving.
const SEARCH_CACHE_KEY_PREFIX = 'food:search:v10:';
/**
 * BRAND-FOODS-BE: the rows a kept answer holds, GET /foods/search's own default. The cache key holds only the words, so
 * a 20-row search must not leave 20 rows for the next 50-row one; search() cuts to the caller's own limit.
 */
const SHARED_ANSWER_ROWS = 50;
// R2's label "100 g", with a no-break space so the number and unit stay on one line.
export const HUNDRED_GRAMS = '100\u00a0g';

/** FOOD-SECOND-TRY-BE: how long after a refusal Open Food Facts is asked once more. */
const OFF_SECOND_TRY_MS = 500;
/**
 * FOOD-SPEED-BE: so long the first answer waits for Open Food Facts when the typed food is at hand (isTypedFood). Asked 73
 * times on 2026-12-30, it gave no rows in less than 2.6 s: half a second more would not bring them, and with this wait the
 * rows at hand are there within about a second.
 */
const OFF_SHORT_WAIT_MS = 600;
/**
 * FOOD-SPEED-BE: the latest early answer, when USDA is slow or a word may be a mistake: what no service said by then counts as
 * refused. 34 of 40 answers of Open Food Facts with rows came within it. When the typed food is not at hand then either, there
 * is no limit but the services' own: another food, or an empty page, would say that the typed one is not there.
 */
const LATEST_LOOK_MS = 4000;
/** What a word that may be a mistake needs of that time: it is still to be searched corrected. */
const CORRECTED_SEARCH_MS = 600;
/** Keeps no process open. */
const pause = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms).unref());

/** FOOD-SPEED-BE: how one search asks its sources, and when its first answer may go out (firstAnswer). */
interface SearchReads {
  /** A question of one search is asked once, however often its answer is put together. */
  once<T>(question: string, ask: () => Promise<T>): Promise<T>;
  /** The same for USDA. For an early answer, what it has not said by the latest look counts as refused. */
  usda(question: string, ask: () => Promise<FoodResult[]>): Promise<FoodResult[]>;
  /** The same for Open Food Facts, where what it has not said yet does. */
  off(q: string, ask: () => Promise<FoodResult[]>): Promise<FoodResult[]>;
  /** Early answers are put together then, and the first with the typed food at hand goes out. */
  look(search: SearchLook): void;
  /** Whether this is such an early answer. */
  isEarly?: boolean;
  /** PROTEIN-SEARCH-BE: the grams of protein typed beside the words. */
  wish: ProteinWish | null;
}
/** What the time of an early answer hangs on: whether the brand list has rows for the search, and what kind of word is typed. */
interface SearchLook {
  listed: Promise<boolean>;
  isDoubted: boolean;
  isCorrected: boolean;
}

/** Throws on an upstream answer we must not keep; a 404 is "nothing found", as before. */
function upstreamFailed(response: Response, source: string): void {
  if (!response.ok && response.status !== 404)
    throw new Error(`${source} search failed: ${response.status}`);
}

const USDA_MACROS = ['Protein', 'Carbohydrate, by difference', 'Total lipid (fat)'];

/** A USDA nutrient's raw amount per 100 g, or null when the food does not list it. */
function usdaAmount(food: UsdaFood, name: string): number | null {
  const match = (food.foodNutrients ?? []).find((n) => {
    const nutrientName = n.nutrientName ?? n.name ?? n.nutrient?.name;
    return (
      nutrientName === name ||
      (name === USDA_MACROS[1] && nutrientName === 'Carbohydrates, by difference')
    );
  });
  const value = match ? Number(match.value ?? match.amount) : Number.NaN;
  return Number.isFinite(value) ? value : null;
}

/**
 * FOOD-TRUE-BE: a USDA food the phone may get. A packaged (Branded) food must list its protein, carbs and fat (never
 * read as 0 g); every food's numbers must be able to be true, its alcohol counted at 7 kcal a gram.
 */
function usdaNumbersUsable(food: UsdaFood, mapped: FoodResult): boolean {
  if (food.dataType === 'Branded' && USDA_MACROS.some((name) => usdaAmount(food, name) === null))
    return false;
  return numbersCanBeTrue(mapped, usdaAlcoholG(food), usdaPolyolsG(food));
}

/** The sugar alcohols a USDA food lists, in grams per 100 g (0 when it lists none). */
function usdaPolyolsG(food: UsdaFood): number {
  return usdaAmount(food, 'Total sugar alcohols') ?? usdaAmount(food, 'Sugar alcohols') ?? 0;
}

/**
 * FIX-1222R2: what USDA lists for a food. A basic (non-Branded) food missing a macro lists it as 0 g, as its import
 * reads it (generic USDA missing macro reads 0 g); a Branded label that leaves one out lists nothing for it.
 */
function usdaEvidence(food: UsdaFood): SourceEvidence {
  const macro = (name: string) =>
    usdaAmount(food, name) ?? (food.dataType === 'Branded' ? null : 0);
  return {
    protein_g: macro(USDA_MACROS[0]),
    carbs_g: macro(USDA_MACROS[1]),
    fat_g: macro(USDA_MACROS[2]),
    alcoholG: usdaAlcoholG(food),
    polyolsG: usdaPolyolsG(food),
  };
}

/** The alcohol a USDA food lists, in grams per 100 g (0 when it lists none). */
function usdaAlcoholG(food: UsdaFood): number {
  return usdaAmount(food, 'Alcohol, ethyl') ?? 0;
}

/**
 * FOOD-TRUE-BE: an Open Food Facts product the phone may get: its label lists calories (kcal or kJ), protein, carbs
 * and fat per 100 g (never read as 0 g), and the numbers can be true. Open Food Facts gives alcohol as % by volume;
 * at about 0.79 g a millilitre that is its grams per 100 g.
 */
function offNumbersUsable(product: OpenFoodFactsProduct, mapped: FoodResult): boolean {
  const n = product.nutriments ?? {};
  const listed = (k: string) => n[k] != null && Number.isFinite(Number(n[k]));
  if (!listed('energy-kcal_100g') && !listed('energy_100g')) return false;
  if (!['proteins_100g', 'carbohydrates_100g', 'fat_100g'].every(listed)) return false;
  return numbersCanBeTrue(mapped, offAlcoholG(product), offEvidence(product).polyolsG);
}

/** FIX-1222R2: what an Open Food Facts label lists per 100 g (a macro it leaves out lists nothing). */
function offEvidence(product: OpenFoodFactsProduct): SourceEvidence {
  const n = product.nutriments ?? {};
  const amount = (k: string) =>
    n[k] != null && Number.isFinite(Number(n[k])) ? Number(n[k]) : null;
  return {
    protein_g: amount('proteins_100g'),
    carbs_g: amount('carbohydrates_100g'),
    fat_g: amount('fat_100g'),
    alcoholG: offAlcoholG(product),
    polyolsG: amount('polyols_100g') ?? 0,
  };
}

/** The alcohol an Open Food Facts product lists, in grams per 100 g (0 when it lists none). */
function offAlcoholG(product: OpenFoodFactsProduct): number {
  const value = Number((product.nutriments ?? {})['alcohol_100g']);
  return Number.isFinite(value) ? value * 0.789 : 0;
}

/**
 * FIX-1222 (LS-1222 B4), FIX-1222R2 (LS-1222R2 B2): a stored shared row a list may show (lists cannot ask the source):
 * its numbers can be true, read with the alcohol its tags hold, and it is not a packaged row (an Open Food Facts or
 * USDA Branded import) stored before FIX-1222 with a 0 g macro (its 0 may be a macro the label left out; search
 * still shows the source's own record). USDA gives a brand only on a Branded food (mapUSDAFood), so a USDA row with
 * no brand is a generic food, whose missing macro reads 0 g. The caller's own foods are theirs.
 */
function storedRowShows(row: FoodItemRow & { created_by_user_id?: string | null }): boolean {
  if (row.created_by_user_id) return true;
  const branded =
    (row.tags ?? []).some((t) => t.startsWith('off:')) || !!row.brand_or_restaurant?.trim();
  return storedNumbersCanBeTrue(row) && !(branded && legacyPackagedZero(row, BASIC_TAG));
}

/**
 * SEARCH-3: USDA's own row of a wine: its calories are alcohol, which the loaded list has no column for, so they do not add
 * up. Only for a row that the list of plain foods names by its number; a log still asks USDA for the alcohol (heldUsable).
 */
function isAlcoholListed(row: FoodItemRow): boolean {
  return (
    (row.tags ?? []).includes(BASIC_TAG) &&
    /^alcoholic beverages?,/i.test(row.name) &&
    withinHardCaps(row)
  );
}

/**
 * FIX-1222, FIX-1222R2: where a held row is read again. `read` gives what the source lists for it now (null when the
 * source has no such food); `listsAlcohol` when that source lists a food's alcohol (the only evidence that can make
 * failing stored numbers true: listed polyols only narrow the check).
 */
interface HeldSource {
  listsAlcohol: boolean;
  read: () => Promise<SourceEvidence | null>;
}

@Injectable()
export class FoodService implements OnModuleInit {
  private readonly logger = new Logger(FoodService.name);

  /** ioredis client when REDIS_URL is set; null otherwise (in-memory fallback only). */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private redis: any | null = null;

  /**
   * In-process fallback cache for environments without Redis (unit tests, dev
   * boxes without a local Redis). Capped at 200 entries.
   */
  private readonly memoryCache = new Map<string, { value: SharedAnswer; expiresAt: number }>();
  private readonly memoryCacheMax = 200;

  /**
   * FOOD-SEARCH-FIX-BE: the food vocabulary (food-spelling.ts), read from the shared catalog once a day per instance
   * (as the search cache lives a day); a read that failed or found nothing is tried again after 10 minutes.
   */
  private vocabulary: { value: FoodVocabulary; readAt: number } | null = null;
  private vocabularyRead: Promise<FoodVocabulary> | null = null;

  constructor(
    private prisma: PrismaService,
    private readonly config?: ConfigService,
  ) {}

  async onModuleInit(): Promise<void> {
    // CHAIN-FOODS-BE: read now, so no search waits for it and a file that cannot be read is in the log of the start.
    chainMenus();
    const redisUrl = this.config?.get<string>('REDIS_URL');
    if (!redisUrl) {
      this.logger.log(
        'FoodService: REDIS_URL unset — using in-memory search cache (200 entries, 24h TTL)',
      );
      return;
    }
    try {
      // Lazy import so unit tests and dev boots without ioredis still work.
      const { default: Redis } = await import('ioredis');
      this.redis = new Redis(redisUrl, { lazyConnect: true, maxRetriesPerRequest: 1 });
      await this.redis.connect();
      this.logger.log('FoodService: Redis search cache connected');
    } catch (err) {
      this.logger.warn(
        `FoodService: Redis unavailable, falling back to in-memory cache: ${(err as Error).message}`,
      );
      this.redis = null;
    }
  }

  /**
   * UX-FOOD-PRIV-124: `viewerId` is the signed-in caller. They see the shared
   * catalog (created_by_user_id null: seeded, USDA, OpenFoodFacts) plus their
   * own custom foods, never another person's. The search cache holds shared
   * results only; the caller's own foods are read per request.
   */
  async search(query: string, limit: number, viewerId: string): Promise<FoodSearchResponse> {
    const typed = (query || '').trim();
    if (typed.length < 2) {
      const { refused: _, ...list } = await this.searchTyped(typed, limit, viewerId, null);
      return list;
    }
    const catalog = await this.foodVocabulary();
    // PROTEIN-SEARCH-BE: grams of protein leave the typed words; they order what those find (protein-foods.ts).
    const spaced = withSpace(typed);
    const grams = withProtein(spaced);
    const said = withKind(grams, catalog);
    const asked = chainAnswer(typed) ? null : proteinWish(said, catalog);
    const wish = asked?.isSure || (asked && !plainFood(asked.text)) ? asked : null;
    const text = wish?.text ?? said;
    const isProtein = wish !== null || isProteinTyped(said);
    let spelled = isProtein || isKindTyped(text) ? await this.brandSpelled(text) : null;
    if (said !== spaced && (said !== grams || isProteinTyped(text))) spelled ??= text;
    let { refused, ...found } = await this.searchTyped(spelled ?? text, limit, viewerId, wish);
    let known: string | null = null;
    if (isProtein && !(await this.holdsIt(found, spelled ?? text, wish))) {
      // Nothing holds the words: a known brand may be typed with a mistake ("carnaton"). What stands in a brand that was
      // found is none ("body armor" of Bodyarmor). USDA that refused did not say that there is none: then our list does.
      const shown = found.results.map((r) => r.brand_or_restaurant ?? '').join(' ');
      const words = found.corrected_query ?? spelled ?? text;
      const ofFound = foldedWords(words).filter((w) => shown.toLowerCase().includes(w));
      known = asKnownBrand(words, {
        ...catalog,
        folded: new Set([...catalog.folded, ...ofFound]),
      });
      const isAsked = !!known && (!refused?.usda || (await this.isListed(known)));
      const others = known && isAsked ? await this.searchTyped(known, limit, viewerId, wish) : null;
      const isMore = !found.results.length && !!others?.results.length;
      if (known && others && (isMore || (await this.holdsIt(others, known, wish)))) {
        spelled = known;
        ({ refused, ...found } = others);
      }
    }
    if (isProtein && !(await this.holdsIt(found, spelled ?? text, wish))) {
      // No such food of the brand: its own others, rather than nothing or another maker's. One round more, and a second one
      // only when that finds nothing.
      const { corrected_query, did_you_mean } = found;
      const words = corrected_query ?? spelled ?? text;
      const by = wish && { ...wish, isAskedAsIs: true };
      const others = await this.ofBrand(words, limit, viewerId, by, found, refused);
      if (others) found = { ...others, corrected_query, did_you_mean };
      else if (known && !found.results.length) {
        const ofKnown = await this.ofBrand(known, limit, viewerId, by, found, refused);
        if (ofKnown) [found, spelled] = [ofKnown, known];
      }
    } else if (wish?.isSure || wish?.isOfBrand)
      found = await this.withNearOfBrand(found, spelled ?? text, wish, limit, viewerId, refused);
    return {
      ...found,
      query: typed,
      ...(spelled
        ? { did_you_mean: true, corrected_query: found.corrected_query ?? spelled.toLowerCase() }
        : {}),
    };
  }

  /** PROTEIN-SEARCH-BE: whether our own list holds these words. */
  private async isListed(words: string): Promise<boolean> {
    return (await readBrandList(this.prisma, words).catch(() => [])).length > 0;
  }

  /** PROTEIN-SEARCH-BE: the brand's other foods, asked for with fewer of the words, or null when there are none. */
  private async ofBrand(
    words: string,
    limit: number,
    viewerId: string,
    by: ProteinWish | null,
    found: FoodSearchResponse,
    refused: TypedAnswer['refused'],
  ): Promise<FoodSearchResponse | null> {
    const fewer = await this.fewerWords(words, by, !found.results.length);
    for (const less of refused?.usda && !fewer.isListed ? [] : fewer.searches) {
      const { refused: _, ...others } = await this.searchTyped(less, limit, viewerId, by, {
        isOffAsked: !refused?.off,
      });
      const isOfBrand = (item: FoodResult) =>
        foldedWords(item.brand_or_restaurant ?? '')[0] === foldedWords(less)[0];
      if (fewer.isBrandKnown ? others.results.length : others.results.some(isOfBrand))
        return others;
    }
    return null;
  }

  /**
   * PROTEIN-SEARCH-BE: the typed words with a misspelled protein brand as it is written ("farlife"), or null. Our catalog holds
   * no such brand, so the spelling fix knows none. A word that a brand of our own list holds is no mistake.
   */
  private async brandSpelled(text: string): Promise<string | null> {
    const catalog = await this.foodVocabulary();
    const fixed = await Promise.all(
      text.split(/\s+/).map(async (word, at) => {
        if (at >= MAX_WORDS) return word;
        const w = word.toLowerCase();
        const brand =
          isKnownWord(w, catalog) || everydayFood(w, catalog) ? null : proteinBrandOf(w, text);
        if (!brand) return word;
        const rows = await readBrandList(this.prisma, w).catch(() => []);
        const isBrand = rows.some((r) => foldedWords(r.brand ?? '').includes(foldWord(w)));
        return isBrand ? word : brand;
      }),
    );
    const spelled = fixed.join(' ');
    return spelled === text.split(/\s+/).join(' ') ? null : spelled;
  }

  /**
   * PROTEIN-SEARCH-BE: what was found, behind the brand's foods with so much protein when none of it has. Each service gives
   * twenty rows, and those for "dannon protein" may hold none of Dannon's cups with 15 g: so they are asked for the brand as
   * it is, and for its protein where they were asked so. Our own list gave the nearest already.
   */
  private async withNearOfBrand(
    found: FoodSearchResponse,
    text: string,
    wish: ProteinWish,
    limit: number,
    viewerId: string,
    refused: TypedAnswer['refused'],
  ): Promise<FoodSearchResponse> {
    const words = (found.corrected_query ?? text).toLowerCase().replace(/['’]/g, '');
    const catalog = await this.foodVocabulary();
    const brands = typedBrands(words, catalog);
    const ofBrand = proteinBrandWords(words);
    const isOfBrand = (w: string) =>
      ofBrand.has(w) || isKnownBrand(w, catalog) || foldedWords(w).some((f) => brands.words.has(f));
    const brand = words.split(/\s+/).filter(isOfBrand).join(' ');
    const heldOf = (rows: FoodResult[]) => rows.filter(holdsTypedFood(words, brands, rows, wish));
    const held = heldOf(found.results);
    if (!brand || brands.stores.length || refused?.usda || held.some((item) => isMet(wish, item)))
      return found;
    if (await this.isListed(brand)) return found;
    const asIs = { ...wish, isAskedAsIs: true };
    const again = askedOutside(words, wish, brands).usda === brand ? `${brand} protein` : brand;
    const others = await this.searchTyped(again, limit, viewerId, asIs, {
      isOffAsked: !refused?.off,
    });
    const near = heldOf(others.results).filter((item) => isMet(wish, item));
    if (!near.length || !isProteinMeant(wish, [...near, ...held])) return found;
    const isNew = (item: FoodResult) => !near.some((n) => n.id === item.id);
    const results = [...near, ...found.results.filter(isNew)].slice(0, limit);
    // Bare grams were read as a weight when none of the foods had so much protein.
    const amount = wish.isSure ? {} : { parsed_quantity: undefined, parsed_unit: undefined };
    return { ...found, ...amount, results };
  }

  /** Whether a protein food was found: a row that holds every typed word, and where no brand is typed any row at all. */
  private async holdsIt(found: FoodSearchResponse, typed: string, wish: ProteinWish | null) {
    const words = found.corrected_query ?? typed;
    const food = parseFoodQuery(amountInFront(words) ?? words).foodName || words;
    const brands = typedBrands(food, await this.foodVocabulary());
    if (!brands.words.size) return found.results.length > 0;
    return found.results.some(holdsTypedFood(food, brands, found.results, wish));
  }

  /**
   * PROTEIN-SEARCH-BE: what to search for, one after the other, when a brand has no such shake or bar ("kirkland protein
   * shake"): the typed words without the kind of food, then one less at a time from the end, as far as the brand's own, and of
   * these the first our own list knows (isListed). Else, from the outside services, a known brand with its "protein", then the
   * brand alone. On an empty page the first word may be a brand that only they know (isBrandKnown).
   */
  private async fewerWords(
    text: string,
    wish: ProteinWish | null,
    isEmpty: boolean,
  ): Promise<{ searches: string[]; isListed: boolean; isBrandKnown: boolean }> {
    // "1 scoop whey": a scoop is the serving. Of a long text only the words that the list is read for.
    const all = text
      .replace(/^(?:\d+|an?|one|two)\s+scoops?\s+(?:of\s+)?/i, '')
      .split(/\s+/)
      .slice(0, MAX_WORDS);
    const food = all.join(' ');
    const { words: known, storeWords } = typedBrands(text, await this.foodVocabulary());
    // Beside a protein brand another word is its taste ("quest lava cake bar"), whatever brand it also is.
    const ofProtein = proteinBrandWords(text);
    const isBrand = (w: string) =>
      foldedWords(w).some((f) => storeWords.has(f) || (!ofProtein.size && known.has(f))) ||
      ofProtein.has(w.toLowerCase().replace(/['’]/g, ''));
    const tries: string[] = [];
    let left = all.filter((w) => isBrand(w) || !isKindOfFood(w));
    const ofBrand = left.filter(isBrand);
    if (food !== text) tries.push(food);
    if (left.length && left.length < all.length) tries.push(left.join(' '));
    while (left.length > Math.max(ofBrand.length, ofBrand.length ? 1 : 2)) {
      const at = left.map(isBrand).lastIndexOf(false);
      left = left.filter((_, i) => i !== (at < 0 ? left.length - 1 : at));
      tries.push(left.join(' '));
    }
    const read = (words: string) => readBrandList(this.prisma, words).catch(() => []);
    if (isEmpty) {
      // "core powr elite": first without the words that no food of our list has, then without any one of them, the last first.
      const held = await Promise.all(all.map(read));
      const real = all.filter((_, i) => held[i].length > 0).join(' ');
      if (real && real !== food) tries.unshift(real);
      if (all.length > 2)
        tries.push(...all.map((_, at) => all.filter((_, i) => i !== at).join(' ')).reverse());
    }
    for (const words of new Set(tries))
      if ((await read(words)).length)
        return { searches: [words], isListed: true, isBrandKnown: true };
    const upToProtein = all.slice(0, all.findIndex((w) => isProteinTyped(w)) + 1).join(' ');
    const brandAlone = ofBrand.join(' ');
    const mayBeBrand = isEmpty && !isKindOfFood(all[0]) && !isProteinTyped(all[0]);
    // A brand alone was asked for with "protein" (askedOutside), so it is asked for once more as it is.
    const isNew = (words: string) => words && (words !== text || (wish && words === brandAlone));
    const searches = (brandAlone ? [upToProtein, brandAlone] : mayBeBrand ? [all[0]] : []).filter(
      isNew,
    );
    return { searches, isListed: false, isBrandKnown: ofBrand.length > 0 };
  }

  private async searchTyped(
    rawQ: string,
    limit: number,
    viewerId: string,
    wish: ProteinWish | null,
    { isFirst = true, isOffAsked = true, readsServed = true } = {},
  ): Promise<TypedAnswer> {
    // FIX-1343-1: a limit that is not a number reads as the default, so no search is kept empty for everybody.
    if (!Number.isFinite(limit)) limit = SHARED_ANSWER_ROWS;

    if (!rawQ || rawQ.length < 2) {
      const defaults = await this.prisma.foodItem.findMany({
        // FOOD-USDA-BE (U6): not the loaded USDA rows (shared + basic-food).
        where: {
          AND: [
            visibleFoodsWhere(viewerId),
            { NOT: { created_by_user_id: null, tags: { has: BASIC_TAG } } },
            { NOT: { created_by_user_id: null, tags: { has: CHAIN_TAG } } },
            { NOT: { tags: { has: BUILT_TAG } } },
          ],
        },
        take: limit,
        orderBy: { name: 'asc' },
      });
      return {
        // FOOD-TRUE-BE: a shared row whose numbers cannot be true is left out; the caller's own foods are theirs.
        results: defaults
          .filter((row) => storedRowShows(row) && !storedFromList(row))
          .map(this.toResult),
        suggestions: [],
        did_you_mean: false,
        query: rawQ,
      };
    }

    // 1) Parse natural-language quantity/unit out of the query so users can
    //    type "6oz chicken breast" and get usable results.
    // 2) The caller's own custom foods: per request, never cached. FOOD-PORTION-WORDS-BE: a count behind the first word is
    //    read as an amount, unless a food of theirs is found with it ("Wings 10 pcs").
    // FOOD-PLAIN-WORDS-BE: so are a number and a size in front of a plain everyday food ("2 eggs", "1 medium banana").
    const typed = parseFoodQuery(rawQ, false);
    let counted = parseFoodQuery(rawQ, true, readsServed);
    // CHAIN-FOODS-BE: a typed restaurant chain is answered from its own menu, and no outside service is asked.
    const chain = chainAnswer(rawQ);
    let plain = chain ? null : plainFood(counted.foodName, counted);
    // FOOD-WORDS-SMALL-BE: "steak 8oz", "eggs 2" and "two eggs" are read as "8oz steak" and "2 eggs".
    const inFront = chain || plain || counted.portions ? null : amountInFront(rawQ);
    const moved = inFront ? parseFoodQuery(inFront) : null;
    if (moved) plain = plainFood(moved.foodName, moved);
    if (moved && plain) counted = moved;
    const food = plain?.word ?? counted.foodName;
    const named =
      typed.foodName === food ? [] : await this.searchLocalDB(typed.foodName, 10, viewerId);
    // SEARCH-2: a package may be named like that: "bowl of poke", "bottle of powerade". It comes before the food alone.
    const isServed = readsServed && isFirst && (counted.portions || counted.unit);
    const name = chain || plain || named.length || !isServed ? null : servedName(rawQ);
    if (name) {
      const options = { isOffAsked, readsServed: false };
      const asNamed = await this.searchTyped(name, limit, viewerId, wish, options);
      if (asNamed.results.length) {
        // SEARCH-3: "2 bottles of powerade 20 oz" are 40 oz, or two where the size is in the name of the package.
        const portions = asNamed.parsed_quantity
          ? undefined
          : (counted.portions ?? counted.packages);
        const isSized = asNamed.parsed_quantity && asNamed.parsed_unit === counted.unit;
        return {
          ...asNamed,
          ...(isSized && { parsed_quantity: counted.quantity }),
          query: rawQ,
          results: inPortions(asNamed.results, portions),
        };
      }
    }
    const parsed = named.length ? typed : { ...counted, foodName: food };
    const q = parsed.foodName || rawQ;
    const ownPromise = named.length ? named : this.searchLocalDB(q, 10, viewerId);

    if (chain) {
      const menu = chain.foods.map((food) => ({
        ...this.toResult(chainFoodRow(food)),
        id: `${CHAIN_ID_PREFIX}${food.key}`,
      }));
      return {
        results: [...(await ownPromise), ...menu].slice(0, limit),
        suggestions: [],
        did_you_mean: chain.corrected !== undefined,
        query: rawQ,
        // A typed "8 piece" that is the size of the food found is no amount of it.
        ...(chain.sized ? {} : { parsed_quantity: parsed.quantity, parsed_unit: parsed.unit }),
        ...(chain.corrected !== undefined ? { corrected_query: chain.corrected } : {}),
      };
    }

    // 3) Shared results, cache first — keyed off the *parsed* food name so
    //    "chicken breast" and "6oz chicken breast" share a cache entry.
    const cacheKey = `${SEARCH_CACHE_KEY_PREFIX}${q.toLowerCase()}${wish ? `|${wish.grams}g protein${wish.isAskedAsIs ? ' as is' : ''}` : ''}`;
    const cached = await this.getCachedSearch(cacheKey);
    // FOOD-SEARCH-FIX-BE: a misspelled word is searched corrected; the correction rides on the cached answer.
    const vocabulary = await this.foodVocabulary();
    const own = await ownPromise;
    // FIX-1292-1 (F1): a word of the member's own foods is never corrected, so a shared answer (cached or not) that
    // would correct it is not theirs: they search for themselves, and that answer is not cached.
    const mine = correctFoodQuery(q, vocabulary, own) !== correctFoodQuery(q, vocabulary);
    const shared =
      (!mine && cached) ||
      (await this.firstAnswer(
        q,
        Math.max(limit, SHARED_ANSWER_ROWS),
        mine ? null : cacheKey,
        vocabulary,
        own,
        wish,
        isOffAsked,
      ));
    const corrected = shared.corrected_query;
    const searched = corrected ?? q;

    // Own foods first on a name tie, then the same relevance order as before.
    const theirIds = new Set(own.map((item) => item.id));
    const { results: inOrder, isAmount } = rankForWish(
      [...own, ...shared.results],
      searched,
      own.length + Math.max(limit, SHARED_ANSWER_ROWS),
      theirIds,
      typedBrands(searched, vocabulary),
      new Set(shared.list_ids ?? []),
      wish,
    );
    const results = oneOfEach(inOrder, theirIds).slice(0, limit);
    if (wish && isAmount && opensByWeight(wish, results[0]))
      Object.assign(parsed, { quantity: wish.grams, unit: 'g' });

    // FOOD-PLAIN-WORDS-BE: a plain everyday word starts with its own food (plain-foods.ts), behind the member's own.
    const everyday = plain ?? plainFood(searched);
    const everydayRow = everyday && (await this.plainFoodRow(everyday));
    // PROTEIN-SEARCH-BE: "greek yogurt 20g protein" is the cup with 20 g, when there is one.
    const first = results[0] && wish && isMet(wish, results[0]) ? null : everydayRow;
    let { quantity, unit } = parsed;
    if (everyday && first) {
      const nameOf = (text: string) => foldedWords(text).join(' ');
      const ownIds = new Set(own.map((item) => item.id));
      const at = results.findIndex((item) => !ownIds.has(item.id));
      const ahead = at < 0 ? results : results.slice(0, at);
      // Their own food of that very name stands before it, wherever the order above has it.
      const theirs = own.filter((item) => nameOf(item.name) === nameOf(everyday.word));
      let lead = [...theirs, ...ahead.filter((item) => !theirs.some((t) => t.id === item.id))];
      const placed = new Set([...lead.map((item) => item.id), first.id, `usda_${everyday.row}`]);
      let rest = results.filter((item) => !placed.has(item.id));
      const { grams = 0, counted: isCounted } = everyday;
      const portions = grams / Number(first.serving_size_grams);
      const near = Math.round(portions * 4) / 4;
      const fits = near > 0 && Math.abs(portions - near) <= near / 100;
      if (grams && isCounted && /^(piece|slice)?$/.test(unit ?? '')) {
        // A typed number or size: so many portions of this food, or its weight where they are no whole or quarter ones.
        if (fits) first.typed_servings = near;
        if (fits && unit) {
          // The typed slices are the first food's weight now: each other food that is counted by the slice keeps them.
          const [count, what] = [Number(quantity), unit];
          const counts = (item: FoodResult) => ({
            ...item,
            typed_servings: servingsCounted(count, what, item.serving_description),
          });
          [lead, rest] = [lead.map(counts), rest.map(counts)];
        }
        if (fits || !named.length) {
          quantity = fits ? undefined : Math.round(grams * 10) / 10;
          unit = fits ? undefined : 'g';
        }
      } else if (
        grams &&
        !isCounted &&
        (parsed.portions || !(await this.hasLogged(viewerId, first.id)))
      ) {
        // The word alone opens with one of it, unless the member logged this food before: then their last portion does.
        first.typed_servings = fits ? near : Math.round(portions * 100) / 100;
      }
      results.splice(0, results.length, ...[...lead, first, ...rest].slice(0, limit));
    }
    // FOOD-WORDS-SMALL-BE: any other food with such an amount and its unit is searched once more with it in front when
    // the text as typed has no amount and finds nothing ("kirkland chicken breast 4 oz"). A large weight is the pack
    // ("kirkland almonds 3 lb"): then the food opens with its own serving.
    if (
      isFirst &&
      !results.length &&
      inFront &&
      moved?.unit &&
      !plain &&
      typed.quantity === undefined
    ) {
      const { quantity = 0, unit: typedUnit, foodName } = moved;
      const mostOunces = /^[\d\s./]+(lb|pound)/i.test(inFront) ? 35 : 64;
      const isWeight =
        typedUnit === 'g' ? quantity <= 1000 : typedUnit !== 'oz' || quantity <= mostOunces;
      return this.searchTyped(isWeight ? inFront : foodName, limit, viewerId, null, {
        isFirst: false,
        readsServed,
      });
    }

    return {
      results: inPortions(results, parsed.portions).map((item) =>
        theirIds.has(item.id) || item.basic_food ? item : readable(item),
      ),
      suggestions: [],
      did_you_mean: corrected !== undefined,
      query: rawQ,
      parsed_quantity: quantity,
      parsed_unit: unit,
      ...(corrected !== undefined ? { corrected_query: corrected } : {}),
      refused: shared.refused,
    };
  }

  /**
   * FOOD-SPEED-BE: the first answer that will do, or the full one (searchShared). The full one goes on without the request and
   * is kept for the next search; what goes wrong in it then reaches nobody. An early answer is put together as if the outside
   * services had refused.
   * FOOD-FAST-BE: with rows of our own brand list, which holds the packaged foods of both services, the answer goes out at once
   * when its first row holds every typed word, and no service is waited for. Only USDA says whether a word is a mistake: such a
   * search waits for that one answer. What our own foods do not hold goes out when USDA is in.
   */
  private firstAnswer(
    q: string,
    limit: number,
    cacheKey: string | null,
    vocabulary: FoodVocabulary,
    own: readonly FoodResult[],
    wish: ProteinWish | null,
    isOffAsked = true,
  ): Promise<SharedAnswer> {
    const asked = new Map<string, Promise<unknown>>();
    const once = <T>(question: string, ask: () => Promise<T>) => {
      const answer = asked.get(question) ?? ask();
      asked.set(question, answer);
      return answer as Promise<T>;
    };
    const offAsked = new Map<string, Promise<FoodResult[]>>();
    const late = () => Promise.reject<FoodResult[]>(new Error('an outside service is late'));
    /**
     * The first shared row, or one of the member's own, is the typed food; so is the row of a plain everyday word. With rows of
     * the brand list a first row that holds every typed word is enough.
     */
    const isAtHand = async ({ results, query }: SharedAnswer, isListed: boolean) => {
      const everyday = plainFood(query);
      if (everyday && (await this.plainFoodRow(everyday))) return true;
      const brands = typedBrands(query, vocabulary);
      const first = results.slice(0, 1);
      if (isListed && first.some(holdsEveryWord(query, brands, results))) return true;
      // PROTEIN-SEARCH-BE: with no list, a brand's milk is no early answer to its shake.
      if (wish && !first.some((row) => isMet(wish, row))) return false;
      return [...own, ...first].some((row) => isTypedFood(row, query, brands));
    };
    return new Promise((resolve, reject) => {
      let isOut = false;
      const end = pause(LATEST_LOOK_MS);
      /** An early answer out of our own foods and what USDA says, until the latest look, to what it is waited for. */
      const answerNow = async (isListed: boolean, isWaitedFor: (question: string) => boolean) => {
        if (isOut) return;
        const answer = await this.searchShared(q, limit, null, vocabulary, own, {
          once,
          usda: (question, ask) =>
            isWaitedFor(question) ? Promise.race([once(question, ask), end.then(late)]) : late(),
          off: (text) => Promise.race([offAsked.get(text) ?? late(), late()]),
          look: () => {},
          isEarly: true,
          wish,
        });
        if (isOut || !(await isAtHand(answer, isListed))) return;
        isOut = true;
        resolve(answer);
      };
      const lookAt = async ({ listed, isDoubted, isCorrected }: SearchLook) => {
        const [short, long] = [OFF_SHORT_WAIT_MS, LATEST_LOOK_MS - CORRECTED_SEARCH_MS].map(pause);
        const isListed = await listed;
        if (isListed && !isCorrected)
          await answerNow(true, (question) => isDoubted && question === `usda ${q}`);
        await (isDoubted && !isListed ? long : short);
        await answerNow(isListed, () => true);
      };
      const look = (search: SearchLook) =>
        void lookAt(search).catch((err) => {
          this.logger.warn(`FoodService: no early answer: ${describeFailure(err)}`);
        });
      const reads: SearchReads = {
        once,
        usda: once,
        off: (text, ask) => {
          const answer = isOffAsked ? ask() : late();
          offAsked.set(text, answer);
          return answer;
        },
        look,
        wish,
      };
      this.searchShared(q, limit, cacheKey, vocabulary, own, reads)
        .then(resolve, reject)
        .finally(() => (isOut = true));
    });
  }

  /**
   * The shared local catalog, then USDA + OpenFoodFacts only for gaps (FOOD-USDA-BE U4), ranked and cached. When the
   * catalog has LOCAL_ENOUGH_WHOLE rows holding every typed word as a whole word, it answers alone. BRAND-FOODS-BE:
   * when it does not, our own brand list is read too, so a brand is found when a live source refuses.
   */
  private async searchShared(
    q: string,
    limit: number,
    cacheKey: string | null,
    vocabulary: FoodVocabulary,
    own: readonly FoodResult[],
    reads: SearchReads,
    corrected?: string,
    // FIX-1292-4 (LO-1292-4 B1): in the corrected phase, the USDA and Open Food Facts rows the typed words found.
    // BRAND-FOODS-BE: and the brand list's.
    typed?: { usda: FoodResult[]; off: FoodResult[]; list: BrandFood[]; offRefused: boolean },
  ): Promise<SharedAnswer> {
    // FIX-1292-1 (F1): a search the vocabulary would correct asks for the typed words first (below).
    const correction = corrected === undefined ? correctFoodQuery(q, vocabulary, own) : null;
    const candidate = correction !== null;
    // R4 (b#1198): set when USDA or Open Food Facts fails or times out, so the list stays out of the cache below.
    // FOOD-TRUE-BE (LO-FOOD C8): the catalog is a source too; a catalog query the database refuses finds nothing, as
    // before (and still asks USDA and Open Food Facts), and that answer is not cached either.
    let failed = false;
    const readCatalog = () => this.searchCatalog(q, LOCAL_SEARCH_TAKE, null);
    const catalog = await reads.once(`catalog ${q}`, readCatalog).catch(() => {
      failed = true;
      return { rows: [], whole: 0 };
    });
    // FIX-1343-1: a stored food that came from the brand list is a list row in every rule below, not a catalog row.
    const local = catalog.rows.filter((item) => !storedFromList(item));
    let usda: FoodResult[] = [];
    let off: FoodResult[] = [];
    let branded: FoodResult[] = [];
    let list: BrandFood[] = [];
    let listed = false;
    let listRefused = false;
    let brandWords: string | null = null;
    // FIX-1292-2-R (F1): USDA refused or timed out the typed words (an answer, even an empty one, is not a refusal).
    let usdaRefused = false;
    // FOOD-SECOND-TRY-BE: the same for Open Food Facts: counted brand words stand in for its rows (food-spelling.ts).
    let offRefused = false;
    const askBranded = (text: string) =>
      reads.usda(`branded ${text}`, () => this.searchUSDA(text, 20, 'Branded'));
    // FR-1212R1 (LS-1212 B1, LO-1212 B1): the catalog answers alone only when it also holds a row named for the food
    // itself; 40 rows made with it ("Bread, oatmeal", "Cookies, oatmeal") still ask USDA, as on main.
    // PROTEIN-SEARCH-BE: which packaged food has the wished protein, only the other sources say.
    const { wish } = reads;
    if (
      wish ||
      catalog.whole < LOCAL_ENOUGH_WHOLE ||
      !local.some((item) => namesTheFood(item, q))
    ) {
      const brands = typedBrands(q, vocabulary);
      // A word that may be a mistake is asked for alone, for its rows say whether it is a brand ("chomps", no "chops").
      const isUnsure = candidate && !q.split(/\s+/).some(isProteinBrand);
      const outside = askedOutside(q, isUnsure ? null : wish, brands);
      const less = wish || isProteinTyped(q) ? withoutKind(q, brands) : null;
      const isOfKindRow = (row: BrandFood) => {
        const food = this.mapBrandFood(row);
        return food !== null && isOfKind(q, food);
      };
      // FOOD-SEARCH-FIX-BE: a typed brand or store also asks USDA for its Branded foods (one request more, only then),
      // FIX-1292-1: once, for the words finally searched.
      brandWords = brandedQuery(
        q,
        vocabulary,
        local.map((item) => item.brand_or_restaurant),
      );
      listed = true;
      const readList = (text: string) =>
        reads.once(`list ${text}`, () => readBrandList(this.prisma, text, wish?.grams));
      const listRead = readList(q).catch(() => {
        // As a live source that refused: these rows are missing, so the answer is not cached.
        failed = true;
        listRefused = true;
        return typed?.list ?? [];
      });
      // PROTEIN-SEARCH-BE: the brand's bars that are named by their taste alone.
      const ofKind = less
        ? readList(less)
            .then((rows) => rows.filter((row) => isOfKindRow(row)))
            .catch(() => [])
        : [];
      const usdaAsked = reads.usda(`usda ${q}`, () => this.searchUSDA(outside.usda, 20));
      const brandedAsked = brandWords && !candidate ? [askBranded(brandWords)] : [];
      // FOOD-SECOND-TRY-BE: whether a row of the other sources holds every typed word.
      const isFound = async () => {
        const answers = await Promise.allSettled([usdaAsked, ...brandedAsked]);
        const rows = [
          ...catalog.rows,
          ...answers.flatMap((r) => (r.status === 'fulfilled' ? r.value : [])),
          ...(await listRead).flatMap((row) => this.mapBrandFood(row) ?? []),
        ];
        return rows.some(holdsEveryWord(q, typedBrands(q, vocabulary), rows));
      };
      // FOOD-SPEED-BE: a word that may be a mistake is not corrected so early: the rows of Open Food Facts say if it is a
      // brand. An everyday word is none. FOOD-FAST-BE: the brand list's rows, for the word as typed or corrected, say it too.
      const isDoubted = candidate && !plainFood(q);
      const lists = [listRead, ...(isDoubted ? [readList(correction).catch(() => [])] : [])];
      const hasListRows = Promise.all(lists).then((found) => found.some((rows) => rows.length > 0));
      reads.look({ listed: hasListRows, isDoubted, isCorrected: corrected !== undefined });
      const settled = await Promise.allSettled([
        usdaAsked,
        reads.off(q, () =>
          this.searchOpenFoodFacts(outside.off, 20, typed?.offRefused ? undefined : isFound),
        ),
        ...brandedAsked,
      ]);
      [usda, off, branded = []] = settled.map((r) => (r.status === 'fulfilled' ? r.value : []));
      list = [...(await listRead), ...(await ofKind)];
      failed = failed || settled.some((r) => r.status === 'rejected');
      usdaRefused = settled[0].status === 'rejected';
      offRefused = settled[1].status === 'rejected';
      // FIX-1292-4 (LO-1292-4 B1): a source that refused the corrected words is answered by the rows it gave the typed
      // words; a source that answered them keeps its own answer. A refusal set failed, so this answer is not cached.
      if (typed && usdaRefused) usda = typed.usda;
      if (typed && offRefused) off = typed.off;
    }
    // BRAND-FOODS-BE: one food shows once, so the list adds only what the catalog and the live sources did not list. A
    // stored copy of a list row stands in for that row, and shows only where the list is read.
    const fromList = () =>
      notYetListed(
        [
          ...(listed ? catalog.rows.filter(storedFromList) : []),
          ...list.flatMap((row) => this.mapBrandFood(row) ?? []),
        ],
        [...local, ...usda, ...branded, ...off],
      );
    if (candidate) {
      // FIX-1292-1 (F1): a typed word a catalog or USDA row found here holds is kept; only the rest is corrected and
      // searched, and that answer is cached only when this one was a real answer too. An Open Food Facts name is typed
      // by the public and keeps misspellings ("Premier protien shake"), so it keeps no word.
      // FIX-1292-2-R (F1): a word the brands of two or more Open Food Facts rows found here hold is kept too. While
      // USDA refused the typed words nothing could show a word is real: they are answered as typed, asked for nothing
      // more and not cached (failed).
      // FIX-1292-3 (F1): only the member's own foods and curated rows (basic_food) keep a swap misspelling; a row the
      // public typed (a USDA Branded or Survey row, a stored import) keeps a word from the other corrections only.
      // BRAND-FOODS-BE: the brand list's USDA rows count as USDA rows, its Open Food Facts rows as those.
      // FIX-1343-2: by their brand alone: USDA's own misspelled names ("GREEK YOUGURT") would keep "greek yougurt" from
      // the correction it gets without the list, and it would start with that row, not with Greek yogurt.
      const [listOff, listUsda] = [true, false].map((isOff) =>
        fromList().filter((item) => /\boff[_:]/.test([item.id, ...item.tags].join(' ')) === isOff),
      );
      const [curated, typedByPublic] = [true, false].map((basic) =>
        [...local, ...usda].filter((item) => item.basic_food === basic),
      );
      const fixed =
        !usdaRefused &&
        correctFoodQuery(q, vocabulary, [...own, ...curated], {
          heldBy: [...typedByPublic, ...listUsda.map((item) => ({ ...item, name: '' }))],
          brandRows: [...off, ...listOff],
          offRefused,
        });
      if (fixed)
        return this.searchShared(
          fixed,
          limit,
          failed ? null : cacheKey,
          vocabulary,
          own,
          reads,
          fixed,
          { usda, off, list, offRefused },
        );
      if (brandWords && !usdaRefused)
        branded = await askBranded(brandWords).catch(() => {
          failed = true;
          return [];
        });
    }

    // Merge: local catalog first, then USDA (reliable nutrition, its Branded foods next), then OFF (images), then
    // our own brand list.
    // FOOD-FAST-BE: in an early answer the list's rows of each source stand where that service's would: they are its own
    // foods. Which of them do beside a food of ours, passesCatalog says. Of rows with one name and brand, the one nearest the
    // middle of their calories goes first.
    if (reads.isEarly && list.length) {
      const rows = list.flatMap((row) => this.mapBrandFood(row) ?? []);
      const ordered = nearestMiddleFirst(rows, rows, (row) => row, true).filter(
        passesCatalog(local, rows, q, typedBrands(q, vocabulary)),
      );
      const [listOff, listUsda] = [true, false].map((isOff) =>
        ordered.filter((row) => row.id.startsWith('off_') === isOff).slice(0, 20),
      );
      off = [...listOff, ...off];
      branded = [...listUsda, ...branded];
    }
    const listRows = fromList();
    const { results } = rankForWish(
      [...local, ...usda, ...branded, ...off, ...listRows],
      q,
      limit,
      undefined,
      typedBrands(q, vocabulary),
      new Set(listRows.map((item) => item.id)),
      reads.wish,
    );

    const answer: SharedAnswer = {
      list_ids: listRows.map((item) => item.id),
      results,
      suggestions: [],
      did_you_mean: corrected !== undefined,
      query: q,
      ...(corrected !== undefined ? { corrected_query: corrected } : {}),
      refused: { usda: usdaRefused || listRefused, off: offRefused },
    };
    // R4 (LS-FOOD B4): a failed or timed-out upstream is not an answer. Keep
    // this list out of the cache so the next search asks again; a real
    // (possibly empty) answer from every source is cached as before.
    // Cache the merged+scored shared list (sans the query echo / parsed_*
    // fields, which are rebuilt per-call so callers with different leading
    // quantities still see their own parse). Never holds a custom food.
    // FIX-1292-1: nor a member's own search (no key).
    if (!failed && cacheKey) await this.setCachedSearch(cacheKey, answer);

    return answer;
  }

  private async foodVocabulary(): Promise<FoodVocabulary> {
    const held = this.vocabulary;
    if (held && Date.now() - held.readAt < (held.value.rows ? SEARCH_CACHE_TTL_MS : 10 * 60 * 1000))
      return held.value;
    this.vocabularyRead ??= this.readVocabulary().finally(() => {
      this.vocabularyRead = null;
    });
    return this.vocabularyRead;
  }

  /** Every shared row's name and brand (never a member's own food); a failed read is an empty vocabulary. */
  private async readVocabulary(): Promise<FoodVocabulary> {
    const started = Date.now();
    let rows: VocabularyRow[] = [];
    try {
      const found = await this.prisma.foodItem.findMany({
        where: { created_by_user_id: null },
        select: { name: true, brand_or_restaurant: true, tags: true },
      });
      // FIX-1343-1: a stored copy of a brand list row teaches the search no word, as the list itself does not; nor does
      // one of a chain's menu.
      rows = Array.isArray(found)
        ? found.filter((row) => !storedFromList(row) && !row.tags?.includes(CHAIN_TAG))
        : [];
    } catch (err) {
      this.logger.warn(`FoodService: food vocabulary not read: ${describeFailure(err)}`);
    }
    const value = buildFoodVocabulary(rows);
    this.vocabulary = { value, readAt: Date.now() };
    this.logger.log(
      `FoodService: food vocabulary of ${value.counts.size} words from ${rows.length} shared rows in ${Date.now() - started} ms`,
    );
    return value;
  }

  /** Redis GET with in-memory fallback. Returns null on miss or any error. */
  private async getCachedSearch(key: string): Promise<SharedAnswer | null> {
    try {
      if (this.redis) {
        const raw = await this.redis.get(key);
        if (raw) return JSON.parse(raw) as SharedAnswer;
        return null;
      }
      const entry = this.memoryCache.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        this.memoryCache.delete(key);
        return null;
      }
      return entry.value;
    } catch {
      return null;
    }
  }

  /** Redis SETEX with in-memory fallback. Failures are non-fatal. */
  private async setCachedSearch(key: string, value: SharedAnswer): Promise<void> {
    try {
      if (this.redis) {
        await this.redis.set(key, JSON.stringify(value), 'PX', SEARCH_CACHE_TTL_MS);
        return;
      }
      if (this.memoryCache.size >= this.memoryCacheMax) {
        const oldest = this.memoryCache.keys().next().value;
        if (oldest !== undefined) this.memoryCache.delete(oldest);
      }
      this.memoryCache.set(key, { value, expiresAt: Date.now() + SEARCH_CACHE_TTL_MS });
    } catch {
      // Cache writes are best-effort.
    }
  }

  /**
   * Local rows matching the query. `ownerId` null: the shared catalog only
   * (cacheable); a user id: that user's own custom foods only.
   */
  private async searchLocalDB(
    query: string,
    limit: number,
    ownerId: string | null,
  ): Promise<FoodResult[]> {
    // As before, a query the database refuses finds nothing rather than failing the search.
    return (await this.searchCatalog(query, limit, ownerId).catch(() => ({ rows: [] }))).rows;
  }

  /** FOOD-PLAIN-WORDS-BE: the catalog's row of a plain everyday food; without one the answer stays as it was. */
  private async plainFoodRow({ row }: PlainFood): Promise<FoodResult | null> {
    const key =
      typeof row === 'number'
        ? { tags: { has: `usda:${row}` } }
        : { name: row, tags: { has: SEED_TAG } };
    try {
      const where = { created_by_user_id: null, ...key };
      const found = await this.prisma.foodItem.findFirst({ where });
      const isTrue = found && (storedRowShows(found) || isAlcoholListed(found));
      const shows = isTrue && Number(found.calories) > 0;
      return shows ? this.toResult(found) : null;
    } catch {
      // As searchLocalDB: a query the database refuses finds nothing rather than failing the search.
      return null;
    }
  }

  private async hasLogged(user_id: string, food_item_id: string): Promise<boolean> {
    try {
      const where = { user_id, food_item_id };
      return !!(await this.prisma.loggedFoodEntry.findFirst({ where, select: { id: true } }));
    } catch {
      return true;
    }
  }

  /**
   * FOOD-USDA-BE (U3): the word search. A row matches when every typed word is among its words (name, brand,
   * search_aliases) under Postgres's built-in 'english' text search, so "eggs" finds "Egg", in any order, the last
   * word also as the start of a word ("chick" finds "Chicken"); or, for text the word search drops (2%, 80/20, a lone
   * stop word), when it contains the typed text, as the ILIKE fallback matched before. Ordered by how well the words
   * match (all whole words, then the last as a word start, then contains only; the name's first part holding the first
   * word first), then built-in foods, then shorter names. The words reach SQL only as bound parameters (foodWordQueries).
   *
   * Without an index (U3): the to_tsvector of every row is the cost (about 55 ms over the 8,000-row catalog), so a
   * cheap LIKE first keeps it to the rows holding each typed word's English stem ("chick", "egg", "berr" for berry:
   * a stem ending in i or e loses that letter, which stemming may have changed, as in berry -> berri). A row the word
   * search matches holds a word with that stem, and a row containing the typed text holds the typed words, so the
   * LIKE never drops a match. Stop words have no stem, so they ask nothing. The patterns are built in SQL from the
   * stems of the letters-and-digits words (a bound parameter), so no wildcard the member typed reaches them.
   *
   * The pg_trgm similarity query that stood here is gone: production and CI have no pg_trgm extension, so it failed
   * on every search, and its ILIKE fallback failed too (SELECT DISTINCT with an ORDER BY outside the select list), so
   * the shared catalog answered no search at all. No extension is needed now.
   * `whole` counts the rows that hold every typed word as a whole word, for U4. FIX-1343-1: a stored copy of a brand list
   * row comes last and is not counted, so it never takes a catalog row's place.
   */
  private async searchCatalog(
    query: string,
    limit: number,
    ownerId: string | null,
  ): Promise<{ rows: FoodResult[]; whole: number }> {
    const { whole, typing } = foodWordQueries(query);
    const first = foodSearchWords(query)[0];
    const lead = first ? `${first}:*` : '';
    const words = foodSearchWords(query).join(' ');
    const contains = `%${query}%`;
    const owner =
      ownerId === null
        ? Prisma.sql`f."created_by_user_id" IS NULL AND (f."tags" @> ARRAY[${CHAIN_TAG}]::text[]) IS NOT TRUE`
        : Prisma.sql`f."created_by_user_id" = ${ownerId} AND (f."tags" @> ARRAY[${BUILT_TAG}]::text[]) IS NOT TRUE`;
    const doc = Prisma.sql`to_tsvector('english'::regconfig, f."name" || ' ' || coalesce(f."brand_or_restaurant", '') || ' ' ||
      array_to_string(f."search_aliases", ' '))`;
    const rows = await this.prisma.$queryRaw<(FoodItemRow & { word_match: number })[]>`
      SELECT f."id", f."name", f."brand_or_restaurant", f."category", f."serving_description",
             f."serving_size_grams", f."calories", f."protein_g", f."carbs_g", f."fat_g",
             f."fiber_g", f."sugar_g", f."sodium_mg", f."tags", f."search_aliases", f."image_url", f."nutrient_basis",
             CASE WHEN numnode(to_tsquery('english', ${whole})) > 0 AND ${doc} @@ to_tsquery('english', ${whole}) THEN 0
                  WHEN numnode(to_tsquery('english', ${typing})) > 0 AND ${doc} @@ to_tsquery('english', ${typing}) THEN 1
                  ELSE 2 END AS word_match
      FROM "FoodItem" f
      WHERE ${owner}
        AND lower(f."name" || ' ' || coalesce(f."brand_or_restaurant", '') || ' ' || array_to_string(f."search_aliases", ' '))
            LIKE ALL (ARRAY(SELECT '%' || CASE WHEN right(l, 1) IN ('i', 'e') THEN left(l, length(l) - 1) ELSE l END || '%'
                            FROM unnest(tsvector_to_array(to_tsvector('english', ${words}))) AS l))
        AND ((numnode(to_tsquery('english', ${typing})) > 0 AND ${doc} @@ to_tsquery('english', ${typing}))
             OR lower(f."name") LIKE lower(${contains})
             OR lower(coalesce(f."brand_or_restaurant", '')) LIKE lower(${contains})
             OR EXISTS (SELECT 1 FROM unnest(f."search_aliases") a WHERE lower(a) LIKE lower(${contains})))
      ORDER BY CASE WHEN f."tags" @> ARRAY[${LIST_TAG}]::text[] THEN 1 ELSE 0 END,
               word_match,
               CASE WHEN numnode(to_tsquery('english', ${lead})) > 0
                         AND to_tsvector('english'::regconfig, split_part(f."name", ',', 1)) @@ to_tsquery('english', ${lead})
                    THEN 0 ELSE 1 END,
               CASE WHEN f."tags" @> ARRAY[${SEED_TAG}]::text[] THEN 0 ELSE 1 END,
               length(f."name"), f."name", f."id"
      LIMIT ${limit}
    `;
    // FOOD-TRUE-BE: a shared row whose numbers cannot be true is left out; and a built-in food (C9) is listed only
    // for typed words that are its own words (word_match 0 or 1), never for typed text inside another word ("ham" in
    // "Graham crackers"). The caller's own foods are theirs and stay as they are.
    const kept =
      ownerId !== null
        ? rows
        : rows.filter(
            (r) =>
              storedRowShows(r) &&
              !((r.tags ?? []).includes(SEED_TAG) && Number(r.word_match) === 2),
          );
    return {
      rows: kept.map(this.toResult),
      whole: kept.filter((r) => Number(r.word_match) === 0 && !storedFromList(r)).length,
    };
  }

  private async searchUSDA(
    query: string,
    limit: number = 20,
    dataType?: 'Branded',
  ): Promise<FoodResult[]> {
    // USDA_API_KEY is required — validated at boot in main.ts. DEMO_KEY was a shared
    // 30-req/hr-per-IP bucket that silently returned [] under any real user volume.
    const apiKey = process.env.USDA_API_KEY;
    if (!apiKey) return [];
    const only = dataType ? `&dataType=${dataType}` : '';
    const url = `https://api.nal.usda.gov/fdc/v1/foods/search?query=${encodeURIComponent(query)}&pageSize=${Math.min(limit, 25)}${only}&api_key=${apiKey}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    // A failure or timeout throws (R4): searchShared then skips the cache.
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'TheGrowthProject/1.0' },
      });
      upstreamFailed(response, 'USDA');
      if (!response.ok) return [];

      const data = (await response.json()) as UsdaSearchResponse;
      const foods: UsdaFood[] = data?.foods || [];

      return (
        foods
          .filter((f) => f.description && f.description.trim())
          .map((f) => ({ food: f, mapped: this.mapUSDAFood(f) }))
          // FOOD-TRUE-BE: a food whose numbers cannot be true, or a packaged one missing a macro, is left out, before
          // the limit is taken (FIX-1222), so a left-out food does not cost a usable one its place.
          .filter(({ food, mapped }) => usdaNumbersUsable(food, mapped))
          .slice(0, limit)
          .map(({ mapped }) => mapped)
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private mapUSDAFood(food: UsdaFood): FoodResult {
    const nutrients: UsdaNutrient[] = food.foodNutrients || [];

    const getNutrient = (name: string, unit?: string): number => {
      const match = nutrients.find((n) => {
        const nutrientName = n.nutrientName ?? n.name ?? n.nutrient?.name;
        const nutrientUnit = n.unitName ?? n.nutrient?.unitName;
        const nameMatches =
          nutrientName === name ||
          (name === 'Carbohydrate, by difference' &&
            nutrientName === 'Carbohydrates, by difference');
        return nameMatches && (!unit || nutrientUnit?.toLowerCase() === unit.toLowerCase());
      });
      return match ? Math.round((match.value ?? match.amount ?? 0) * 10) / 10 : 0;
    };

    const calories =
      getNutrient('Energy', 'KCAL') ||
      getNutrient('Energy (Atwater General Factors)', 'KCAL') ||
      getNutrient('Energy (Atwater Specific Factors)', 'KCAL') ||
      Math.round(getNutrient('Energy', 'kJ') / 4.184);
    const protein = getNutrient('Protein');
    const carbs = getNutrient('Carbohydrate, by difference');
    const fat = getNutrient('Total lipid (fat)');
    const fiber = getNutrient('Fiber, total dietary');
    const sugar = getNutrient('Sugars, total including NLEA') || getNutrient('Sugars, total');
    const sodium = getNutrient('Sodium, Na');

    const { text: servingDesc, isLabel } = usdaServing(food);

    // CANONICAL BASIS: USDA FDC's `foodNutrients[].value` is reported per 100g
    // for Foundation / SR Legacy / Branded entries. We keep that basis verbatim
    // (nutrient_basis = PER_100G) and store `serving_size_grams` separately so
    // mobile can multiply (grams_consumed / 100) * macros. The previous bug was
    // that mobile assumed the macros were per-serving, which 3.5x'd almonds.
    // Do NOT scale macros here — that's mobile's job, based on nutrient_basis.
    const category =
      (typeof food.foodCategory === 'string'
        ? food.foodCategory
        : food.foodCategory?.description) || 'generic';
    const mapped: FoodResult = {
      id: `usda_${food.fdcId}`,
      name: food.description.trim(),
      brand_or_restaurant: packBrand(food.description, food.brandOwner?.trim(), food.brandName),
      category,
      serving_description: servingDesc,
      serving_size_grams: food.servingSize || 100,
      calories: Math.round(calories),
      protein_g: protein,
      carbs_g: carbs,
      fat_g: fat,
      fiber_g: fiber || null,
      sugar_g: sugar || null,
      sodium_mg: sodium ? Math.round(sodium) : null,
      tags: [],
      search_aliases: [],
      image_url: null,
      nutrient_basis: 'PER_100G',
      // R1: its own household measure ("1/2 cup" of servingSize g), else its
      // USDA category's density, else no volume.
      ...portionFields(servingDesc, food.servingSize || 100, category, food.description),
      basic_food: food.dataType === 'Foundation' || food.dataType === 'SR Legacy',
      ...(isLabel ? { label_serving: true } : {}),
    };
    return withBarcode(mapped, food.gtinUpc);
  }

  /**
   * Search OpenFoodFacts API and map results to FoodResult shape.
   *
   * FOOD-SECOND-TRY-BE: it refuses many searches with a 503 and answers most of them half a second later (23 of 60 refused,
   * 15 of those 23 then answered; 2026-12-30). So a refusal is asked once more, never a third time, within the same 10 s.
   */
  private async searchOpenFoodFacts(
    query: string,
    limit: number = 20,
    isFound?: () => Promise<boolean>,
  ): Promise<FoodResult[]> {
    const url = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${encodeURIComponent(query)}&search_simple=1&action=process&json=1&page_size=${Math.min(limit, 40)}`;

    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);

    // A failure or timeout throws (R4): searchShared then skips the cache.
    try {
      const ask = () =>
        fetch(url, {
          signal: controller.signal,
          headers: { 'User-Agent': 'TheGrowthProject/1.0' },
        });
      let response = await ask();
      if (response.status === 503 && isFound) {
        const paused = pause(OFF_SECOND_TRY_MS);
        if (!(await isFound())) {
          await paused;
          response = await ask();
        }
      }
      upstreamFailed(response, 'OpenFoodFacts');
      if (!response.ok) return [];

      const data = (await response.json()) as OpenFoodFactsSearchResponse;
      const products: OpenFoodFactsProduct[] = data?.products || [];

      return (
        products
          // Products with no name are left out. A listed 0 kcal is kept (FIX-1222, LS-1222 B1: water, sweeteners);
          // offNumbersUsable leaves out a product whose label lists no calories.
          .filter((p) => p.product_name && p.product_name.trim())
          .map((p) => ({ product: p, mapped: this.mapOpenFoodFactsProduct(p) }))
          // FOOD-TRUE-BE: a product whose numbers cannot be true, or missing its protein, carbs or fat, is left out,
          // before the limit is taken (FIX-1222).
          .filter(({ product, mapped }) => offNumbersUsable(product, mapped))
          // OFF-PHOTO-BE: a product with neither a code nor an _id has no id a log can import, so it is not listed.
          .filter(({ product }) => product.code || product._id)
          // ODD-NUMBER-BE: nor a restaurant dish without a pack's number, whose numbers are often of another size.
          .filter(
            ({ product, mapped }) =>
              !isUnpackedDish(
                String(product.code || product._id),
                mapped.name,
                mapped.brand_or_restaurant,
              ),
          )
          .slice(0, limit)
          .map(({ mapped }) => mapped)
      );
    } finally {
      clearTimeout(timeout);
    }
  }

  private mapOpenFoodFactsProduct(product: OpenFoodFactsProduct): FoodResult {
    const n: OpenFoodFactsNutriments = product.nutriments || {};
    const energyKcal = n['energy-kcal_100g'];
    const energyKj = n['energy_100g'];
    const calories = energyKcal ?? (energyKj != null ? energyKj / 4.184 : 0);
    const fiber = n['fiber_100g'];
    const sugars = n['sugars_100g'];
    const sodium = n['sodium_100g'];
    // FOOD-SEARCH-FIX-BE (R1): the label's serving ("1 bottle (340 ml)", 340 g or ml) only when the label's own calories
    // for it agree with calories x serving / 100 within 10%; else 100 g, as before. The numbers stay per 100 g.
    const servingKcal =
      n['energy-kcal_serving'] ??
      (n['energy_serving'] != null ? n['energy_serving'] / 4.184 : null);
    const labelText = product.serving_size?.trim();
    const labelGrams = Math.round(Number(product.serving_quantity) * 10) / 10;
    const label =
      labelText &&
      labelGrams > 0 &&
      servingKcal != null &&
      servingKcal > 0 &&
      Math.abs((Math.round(calories) * labelGrams) / 100 - servingKcal) <= 0.1 * servingKcal
        ? { text: labelText, grams: labelGrams }
        : null;

    // CANONICAL BASIS: OpenFoodFacts returns *_100g fields per 100g. Same
    // contract as mapUSDAFood — store the per-100g macro verbatim, set
    // nutrient_basis = PER_100G, and let mobile scale by grams_consumed.
    return {
      id: `off_${product.code || product._id || ''}`,
      name: (product.product_name || '').trim(),
      brand_or_restaurant: product.brands?.split(',')[0]?.trim() || null,
      category: 'generic',
      serving_description: label?.text ?? '100g',
      serving_size_grams: label?.grams ?? 100,
      calories: Math.round(calories),
      protein_g: Math.round((n['proteins_100g'] ?? 0) * 10) / 10,
      carbs_g: Math.round((n['carbohydrates_100g'] ?? 0) * 10) / 10,
      fat_g: Math.round((n['fat_100g'] ?? 0) * 10) / 10,
      fiber_g: fiber != null ? Math.round(fiber * 10) / 10 : null,
      sugar_g: sugars != null ? Math.round(sugars * 10) / 10 : null,
      sodium_mg: sodium != null ? Math.round(sodium * 1000) : null,
      tags: [],
      search_aliases: [],
      image_url: product.image_front_small_url || null,
      nutrient_basis: 'PER_100G',
      // R1 (LO-FOOD B3): a product row has no category density here, so cup / tbsp / tsp only from its label's own
      // measure ("2 tbsp (32 g)"); else grams and ounces only.
      ...portionFields(label?.text ?? '100g', label?.grams ?? 100, null, null),
      basic_food: false,
      ...(label ? { label_serving: true } : {}),
    };
  }

  /**
   * BRAND-FOODS-BE: a brand list row as the phone knows a USDA or Open Food Facts food, per 100 g. Null when its key is
   * neither source's, or its numbers cannot be true (the list holds no alcohol, so wines and spirits are left out), or
   * it says 0 for everything and is no food that can be (zeroCanBeTrue).
   */
  private mapBrandFood(row: BrandFood): FoodResult | null {
    const id = brandFoodId(row.source_key);
    if (!id) return null;
    const isOff = id.startsWith('off_');
    // 'generic' has no density, so an Open Food Facts row gets no cup weight from its category, as when it is live.
    const category = (!isOff && row.category) || 'generic';
    const grams = Number(row.serving_size_grams);
    // The loader writes 100 g for a food whose label serving is missing or unproven, so 100 g is no label serving.
    const label = !(row.serving_description === HUNDRED_GRAMS && grams === 100);
    const optional = (v: number | null) => (v != null ? Number(v) : null);
    const mapped: FoodResult = {
      id,
      name: row.name,
      brand_or_restaurant: row.brand,
      category,
      serving_description: row.serving_description,
      serving_size_grams: grams,
      calories: Number(row.calories),
      protein_g: Number(row.protein_g),
      carbs_g: Number(row.carbs_g),
      fat_g: Number(row.fat_g),
      fiber_g: optional(row.fiber_g),
      sugar_g: optional(row.sugar_g),
      sodium_mg: optional(row.sodium_mg),
      tags: [],
      search_aliases: [],
      image_url: null,
      nutrient_basis: 'PER_100G',
      ...portionFields(row.serving_description, grams, category, row.name),
      basic_food: false,
      ...(label ? { label_serving: true } : {}),
    };
    const zero = !mapped.calories && !mapped.protein_g && !mapped.carbs_g && !mapped.fat_g;
    if (!numbersCanBeTrue(mapped) || (zero && !zeroCanBeTrue(row))) return null;
    return withBarcode(mapped, row.barcode);
  }

  /** Another person's custom food reads as not found (null), like a missing id. */
  async getById(id: string, viewerId: string) {
    const item = await this.prisma.foodItem.findUnique({ where: { id } });
    return item && canSeeFood(item, viewerId) ? this.toResult(item) : null;
  }

  /**
   * Look up a food by UPC barcode via OpenFoodFacts.
   * Caches the result in FoodItem so subsequent lookups are instant.
   * Returns the resolved FoodItem.id.
   */
  async lookupByBarcode(upc: string, viewerId: string): Promise<string> {
    return this.upsertFromOpenFoodFacts(upc, viewerId);
  }

  /**
   * POST /foods — a custom food, private to `creatorId` (UX-FOOD-PRIV-124).
   * The only path that sets created_by_user_id; imports stay shared.
   */
  async create(data: import('./food.dto').CreateFoodDto, creatorId: string) {
    // Explicit field mapping — previously spread the whole body into
    // prisma.foodItem.create, which would let a client set `id`, `created_at`,
    // or arbitrary extra columns. See audit C4. Only DTO-whitelisted fields
    // reach the database.
    return this.prisma.foodItem.create({
      data: {
        name: data.name,
        brand_or_restaurant: data.brand_or_restaurant,
        category: data.category ?? 'generic',
        serving_description: data.serving_description,
        serving_size_grams: data.serving_size_grams,
        nutrient_basis: data.nutrient_basis ?? 'PER_100G',
        calories: data.calories,
        protein_g: data.protein_g,
        carbs_g: data.carbs_g,
        fat_g: data.fat_g,
        saturated_fat_g: data.saturated_fat_g,
        mono_fat_g: data.mono_fat_g,
        poly_fat_g: data.poly_fat_g,
        fiber_g: data.fiber_g,
        sugar_g: data.sugar_g,
        sodium_mg: data.sodium_mg,
        tags: data.tags ?? [],
        search_aliases: data.search_aliases ?? [],
        image_url: data.image_url,
        barcode: data.barcode,
        created_by_user_id: creatorId,
      },
    });
  }

  /**
   * Resolve a (possibly synthetic) food id to a real FoodItem.id.
   *
   * The mobile client can hand us:
   *  - a real uuid from our FoodItem table (pass-through after existence check)
   *  - "usda_<fdcId>"  — USDA FDC external id (fetched + upserted)
   *  - "off_<code>"    — OpenFoodFacts barcode (fetched + upserted)
   *  - "chain_<key>"   — a restaurant chain's food (chain-foods.ts, stored now)
   *
   * Synthetic ids broke LoggedFoodEntry.food_item_id's FK to FoodItem. Upserting
   * into FoodItem first (keyed by barcode for OFF, by a "usda_*" alias for USDA)
   * gives us a real primary key we can reference without schema changes.
   */
  async resolveOrImportId(id: string, viewerId: string): Promise<string> {
    if (!id) throw new Error('food_item_id is required');

    if (id.startsWith(CHAIN_ID_PREFIX)) return storeChainFood(this.prisma, id);

    if (id.startsWith('usda_')) {
      return this.orFromBrandList(id, null, () => this.upsertFromUSDA(id.slice(5)));
    }

    if (id.startsWith('off_')) {
      return this.orFromBrandList(id, null, () =>
        this.upsertFromOpenFoodFacts(id.slice(4), viewerId),
      );
    }

    // Assume real uuid — verify it exists to surface a clean 404 before the FK explodes.
    // Another person's custom food is reported exactly like a missing id.
    const existing = await this.prisma.foodItem.findUnique({ where: { id } });
    if (!existing || !canSeeFood(existing, viewerId)) throw new Error(`FoodItem ${id} not found`);
    // FIX-1222 (LS-1222 B4), FIX-1222R2 (LS-1222R2 B1, LO-1222R2 B1): a saved id (recents, repeat, favourites, saved
    // meals) passes the same numbers check as its usda_ or off_ id and never newly logs a missing macro as 0 g.
    const source =
      (existing.tags ?? []).find((t) => /^(usda|off):/.test(t)) ?? `off:${existing.barcode ?? ''}`;
    return this.orFromBrandList(source, existing, async () => {
      if (!(await this.heldUsable(existing, this.sourceFor(existing))))
        throw new Error(`FoodItem ${id} not found`);
      return existing.id;
    });
  }

  /**
   * BRAND-FOODS-BE: the live source first, as before; our own brand list's row when the live source fails, has no such
   * food or gives numbers that cannot be true. When the list has none either, what the live source threw is thrown: "not
   * found" is final for the phone (log.service.ts resolveFood) and anything else is tried again, so a "not found" is not
   * passed on while the list could not be read.
   */
  private async orFromBrandList(
    source: string,
    held: FoodItem | null,
    live: () => Promise<string>,
  ): Promise<string> {
    try {
      return await live();
    } catch (err) {
      const key = brandFoodKey(source);
      const stored = key
        ? await this.storeFromBrandList(key, held).catch((unread: unknown) => {
            const final = err instanceof Error && /not found/i.test(err.message);
            throw final && brandListUnread(unread) ? unread : err;
          })
        : null;
      if (stored) return stored;
      throw err;
    }
  }

  /**
   * The shared food for a brand list key, stored now when no row holds it. A row already stored is never changed: it is
   * used only when its own numbers pass with what the list says (heldRowConfirmed), as with a live source.
   */
  private async storeFromBrandList(key: string, held: FoodItem | null): Promise<string | null> {
    const code = key.startsWith('off:') ? key.slice(4) : null;
    const tag = code !== null ? key : `usda:${key.slice('usda-branded:'.length)}`;
    const existing =
      held ??
      (code !== null
        ? await this.prisma.foodItem.findUnique({ where: { barcode: code } })
        : await this.prisma.foodItem.findFirst({
            where: { tags: { has: tag }, created_by_user_id: null },
          }));
    // Another person's own food, or stored numbers that cannot be true: the list changes neither.
    if (existing && (existing.created_by_user_id || this.storedTruth(existing) === 'held'))
      return null;
    const row = await readBrandFood(this.prisma, key);
    const food = row && this.mapBrandFood(row);
    if (!food) return null;
    if (existing) {
      const { protein_g, carbs_g, fat_g } = food;
      const listed = { protein_g, carbs_g, fat_g, alcoholG: 0, polyolsG: 0 };
      return heldRowConfirmed(existing, listed, BASIC_TAG) ? existing.id : null;
    }
    const evidence = [...evidenceTags(0), ...listTags(row)];
    return code !== null
      ? this.storeOffFood(code, food, evidence)
      : this.storeUsdaFood(tag, food, evidence);
  }

  /**
   * FIX-1343-2, FIX-1343-3: a food whose own source ('usda:<id>', 'off:<code>') answered the log, as it is stored: with
   * the list's tags and brand when the list holds it, so it stays a list row for everybody, found by the brand on the
   * pack. A list that cannot be read stops no log: the food is stored as its source gives it, as a catalog row, and the
   * log line says so.
   */
  private async asListed(source: string, food: FoodResult): Promise<[FoodResult, string[]]> {
    try {
      const key = brandFoodKey(source);
      const row = key && (await readBrandFood(this.prisma, key));
      if (row)
        return [
          { ...food, brand_or_restaurant: row.brand ?? food.brand_or_restaurant },
          listTags(row),
        ];
    } catch (err) {
      this.logger.warn(
        `FoodService: brand list not read, food stored untagged: ${describeFailure(err)}`,
      );
    }
    return [food, []];
  }

  /**
   * FIX-1222 (LS-1222 B3, LO-1222 B1, C1), FIX-1222R2 (LS-1222R2 B1, B2; LO-1222R2 B1, B2): a stored shared row read
   * again (barcode, usda_, off_, saved id, saved meal) passes what a new import of it passes. Its numbers are read
   * with the alcohol its tags hold. When they fail (within the hard caps, from a source that lists alcohol: a wine
   * stored before FIX-1222), or it is a packaged row stored before FIX-1222 with a 0 g macro, its source is read
   * again and the stored numbers must pass with what the source lists (heldRowConfirmed), never the source's own
   * numbers. Nothing stored is changed; a source that cannot be reached throws, so a queued log retries.
   */
  private async heldUsable(row: FoodItem, source: HeldSource | null): Promise<boolean> {
    if (row.created_by_user_id !== null) return true;
    const truth = this.storedTruth(row);
    if (truth === 'ok') return true;
    if (source === null || (truth === 'held' && !(source.listsAlcohol && withinHardCaps(row))))
      return false;
    const listed = await source.read();
    return listed !== null && heldRowConfirmed(row, listed, BASIC_TAG);
  }

  /**
   * SAVED-FOODS-TRUTH-BE: heldUsable's first step, what the stored row says before its source is read. The saved
   * food lists show it on each item (they never ask USDA or Open Food Facts).
   */
  storedTruth(row: FoodItem): StoredFoodTruth {
    return storedFoodTruth(row, BASIC_TAG);
  }

  /** The source a stored row came from: its USDA id, else its Open Food Facts code or barcode. */
  private sourceFor(row: FoodItem): HeldSource | null {
    const fdcId = (row.tags ?? []).find((t) => t.startsWith('usda:'))?.slice(5);
    if (fdcId) return this.usdaSource(fdcId, (row.tags ?? []).includes(BASIC_TAG));
    const code = (row.tags ?? []).find((t) => t.startsWith('off:'))?.slice(4) ?? row.barcode;
    return code ? this.offSource(code) : null;
  }

  /** USDA lists alcohol for its basic foods (SR Legacy, Foundation), not on a Branded label. */
  private usdaSource(fdcId: string, basic: boolean): HeldSource {
    return {
      listsAlcohol: basic,
      read: async () => {
        const food = await this.fetchUSDAFood(fdcId);
        return food === null ? null : usdaEvidence(food);
      },
    };
  }

  private offSource(code: string): HeldSource {
    return {
      listsAlcohol: true,
      read: async () => {
        const product = await this.fetchOpenFoodFactsProduct(code);
        return product === null ? null : offEvidence(product);
      },
    };
  }

  /** USDA's record for one food, or null when USDA has none (404). Any other failure throws. */
  private async fetchUSDAFood(fdcId: string): Promise<UsdaFood | null> {
    const apiKey = process.env.USDA_API_KEY;
    if (!apiKey) throw new Error('USDA_API_KEY is not configured');

    const url = `https://api.nal.usda.gov/fdc/v1/food/${encodeURIComponent(fdcId)}?api_key=${apiKey}`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'TheGrowthProject/1.0' },
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`USDA fetch failed: ${response.status}`);
      return (await response.json()) as UsdaFood;
    } finally {
      clearTimeout(timeout);
    }
  }

  /** Open Food Facts' product for one code, or null when it has none (404 or no product). Any other failure throws. */
  private async fetchOpenFoodFactsProduct(code: string): Promise<OpenFoodFactsProduct | null> {
    const url = `https://world.openfoodfacts.org/api/v2/product/${encodeURIComponent(code)}.json`;
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 10000);
    try {
      const response = await fetch(url, {
        signal: controller.signal,
        headers: { 'User-Agent': 'TheGrowthProject/1.0' },
      });
      if (response.status === 404) return null;
      if (!response.ok) throw new Error(`OpenFoodFacts fetch failed: ${response.status}`);
      const payload = (await response.json()) as OpenFoodFactsProductResponse;
      return payload?.product ?? null;
    } finally {
      clearTimeout(timeout);
    }
  }

  private async upsertFromUSDA(fdcId: string): Promise<string> {
    // Use tags array with "usda:<fdcId>" as the idempotency key — no schema change needed.
    const tag = `usda:${fdcId}`;
    // Shared rows only: a custom food may carry any tag, so it never stands in
    // for a USDA import.
    const existing = await this.prisma.foodItem.findFirst({
      where: { tags: { has: tag }, created_by_user_id: null },
    });
    // prettier-ignore
    if (existing) {
      // FIX-1222 (LS-1222 B3): a held USDA row passes what a new import of it passes, or reads as not found.
      const source = this.usdaSource(fdcId, (existing.tags ?? []).includes(BASIC_TAG));
      if (!(await this.heldUsable(existing, source))) throw new Error(`USDA food ${fdcId} not found`);
      return existing.id;
    }

    const food = await this.fetchUSDAFood(fdcId);
    if (!food) throw new Error(`USDA food ${fdcId} not found`);
    const mapped = this.mapUSDAFood(food);
    // FOOD-TRUE-BE: the stored import keeps search's rules; such a food is not stored and reads as not found.
    if (!usdaNumbersUsable(food, mapped)) throw new Error(`USDA food ${fdcId} not found`);
    const [stored, listed] = await this.asListed(tag, mapped);
    return this.storeUsdaFood(tag, stored, [...evidenceTags(usdaAlcoholG(food)), ...listed]);
  }

  /**
   * Stores a USDA food (live, or from our brand list) as a shared row. Two saves at the same time store one row: the id
   * comes from the tag (sharedFoodId), so the second create is refused (P2002) and reads the first one's row.
   */
  private async storeUsdaFood(
    tag: string,
    mapped: FoodResult,
    evidence: string[],
  ): Promise<string> {
    try {
      const created = await this.prisma.foodItem.create({
        data: {
          id: sharedFoodId(tag),
          name: mapped.name,
          brand_or_restaurant: mapped.brand_or_restaurant,
          category: 'generic',
          serving_description: mapped.serving_description,
          serving_size_grams: mapped.serving_size_grams,
          calories: mapped.calories,
          protein_g: mapped.protein_g,
          carbs_g: mapped.carbs_g,
          fat_g: mapped.fat_g,
          fiber_g: mapped.fiber_g,
          sugar_g: mapped.sugar_g,
          sodium_mg: mapped.sodium_mg,
          // The USDA category and basic mark, so the stored row offers the
          // same portions and rank as its search row (R1, R3).
          tags: [
            tag,
            ...(mapped.category !== 'generic' ? [`${CATEGORY_TAG}${mapped.category}`] : []),
            ...(mapped.basic_food ? [BASIC_TAG] : []),
            // FIX-1222 (LS-1222 B2, LO-1222 B1): checked, and the alcohol USDA listed, so a later read passes too.
            ...evidence,
          ],
          search_aliases: [],
          image_url: mapped.image_url,
        },
      });
      return created.id;
    } catch (err) {
      // P2002 = Prisma unique constraint violation — a concurrent flush already
      // inserted this row. Re-query to get the winning row's id.
      if ((err as { code?: string }).code === 'P2002') {
        const race = await this.prisma.foodItem.findFirst({
          where: { tags: { has: tag }, created_by_user_id: null },
        });
        if (race) return race.id;
      }
      throw err;
    }
  }

  private async upsertFromOpenFoodFacts(code: string, viewerId: string): Promise<string> {
    // Barcode is unique across shared and custom rows. A row already holding it
    // answers directly; another person's custom food reads as not found.
    const held = await this.prisma.foodItem.findUnique({ where: { barcode: code } });
    if (held) {
      if (!canSeeFood(held, viewerId)) throw new Error(`OpenFoodFacts product ${code} not found`);
      // FOOD-TRUE-BE, FIX-1222 (LO-1222 B1, C1): a held shared row passes what a new scan of it passes, or reads as
      // not found (the row is not changed).
      if (!(await this.heldUsable(held, this.offSource(code)))) {
        throw new Error(`OpenFoodFacts product ${code} not found`);
      }
      return held.id;
    }

    // Barcode is unique in FoodItem — use a true Prisma upsert so concurrent
    // flush calls don't race to create a duplicate row (Fix 3).
    const product = await this.fetchOpenFoodFactsProduct(code);
    if (!product) throw new Error(`OpenFoodFacts product ${code} not found`);
    const mapped = this.mapOpenFoodFactsProduct(product);
    // FOOD-TRUE-BE: the barcode and the stored import keep search's rules: a product missing its calories, protein,
    // carbs or fat, or whose numbers cannot be true, is not stored as 0 g and reads as not found.
    if (!offNumbersUsable(product, mapped))
      throw new Error(`OpenFoodFacts product ${code} not found`);
    const [stored, listed] = await this.asListed(`off:${code}`, mapped);
    return this.storeOffFood(code, stored, [...evidenceTags(offAlcoholG(product)), ...listed]);
  }

  /** Stores an Open Food Facts food (live, or from our brand list) as a shared row, once per barcode. */
  private async storeOffFood(
    code: string,
    mapped: FoodResult,
    evidence: string[],
  ): Promise<string> {
    // upsert on barcode (unique) with a no-op update. Two saves at the same time can still both insert, and Postgres
    // refuses one (P2002): that one reads the row the other stored.
    const save = this.prisma.foodItem.upsert({
      where: { barcode: code },
      create: {
        name: mapped.name,
        brand_or_restaurant: mapped.brand_or_restaurant,
        category: 'generic',
        serving_description: mapped.serving_description,
        serving_size_grams: mapped.serving_size_grams,
        calories: mapped.calories,
        protein_g: mapped.protein_g,
        carbs_g: mapped.carbs_g,
        fat_g: mapped.fat_g,
        fiber_g: mapped.fiber_g,
        sugar_g: mapped.sugar_g,
        sodium_mg: mapped.sodium_mg,
        // FIX-1222 (LS-1222 B2, LO-1222 B1): checked, and the alcohol the label listed, so a later read passes too.
        tags: [`off:${code}`, ...evidence],
        search_aliases: [],
        image_url: mapped.image_url,
        barcode: code,
      },
      update: {}, // no-op if the row already exists
    });
    const stored = await save.catch(async (err: unknown) => {
      const race =
        (err as { code?: string }).code === 'P2002' &&
        (await this.prisma.foodItem.findUnique({ where: { barcode: code } }));
      if (race && race.created_by_user_id === null) return race;
      throw err;
    });
    return stored.id;
  }

  /** Normalize a raw DB row or Prisma object to FoodResult shape */
  // prettier-ignore
  private toResult = (item: FoodItemRow): FoodResult => {
    const tags = item.tags ?? [];
    const grams = Number(item.serving_size_grams);
    // R2: a USDA import stored before FOOD-1-BE says "1 serving" for 100 g.
    const serving =
      item.serving_description === '1 serving' && grams === 100 && tags.some((t) => t.startsWith('usda:'))
        ? HUNDRED_GRAMS
        : item.serving_description;
    // R1: the row's own household measure, else its real category (seeded and
    // USDA-imported rows keep it as a category:<name> tag), else none.
    const category = tags.find((t) => t.startsWith(CATEGORY_TAG))?.slice(CATEGORY_TAG.length) ?? item.category;
    return {
      id: item.id,
      name: item.name,
      brand_or_restaurant: item.brand_or_restaurant ?? null,
      category: item.category,
      serving_description: serving,
      serving_size_grams: grams,
      calories: Number(item.calories),
      protein_g: Number(item.protein_g),
      carbs_g: item.carbs_g != null ? Number(item.carbs_g) : null,
      fat_g: item.fat_g != null ? Number(item.fat_g) : null,
      fiber_g: item.fiber_g != null ? Number(item.fiber_g) : null,
      sugar_g: item.sugar_g != null ? Number(item.sugar_g) : null,
      sodium_mg: item.sodium_mg != null ? Number(item.sodium_mg) : null,
      tags,
      search_aliases: item.search_aliases ?? [],
      image_url: item.image_url ?? null,
      // Default for legacy rows / raw query paths that don't select the column:
      // PER_100G matches the assumption the rest of the system already makes.
      nutrient_basis: item.nutrient_basis ?? 'PER_100G',
      ...portionFields(item.serving_description, grams, category, item.name),
      basic_food: tags.includes(SEED_TAG) || tags.includes(BASIC_TAG),
      // FIX-1343-2: a stored copy of a brand list row stands in for it, so it keeps the label's portion on the phone.
      ...(storedFromList(item) && hasPortion({ serving_description: serving }) ? { label_serving: true } : {}),
    };
  };
}
