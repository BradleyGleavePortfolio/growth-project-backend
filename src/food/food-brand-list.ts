/**
 * BRAND-FOODS-BE (#ALM-E94 option 3, #ALM-E122 item 34): our own brand list (brand_foods) as food search and food
 * logging read it, so a brand is found and logged when USDA or Open Food Facts does not answer. The read itself is
 * src/brand-foods/brand-foods.read.ts; food.service.ts maps a row to the phone's shape.
 */
import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import {
  BRAND_SEARCH_MAX_ROWS,
  BrandFood,
  BrandFoodsReader,
  findBrandFoodByKey,
  searchBrandFoods,
} from '../brand-foods/brand-foods.read';
import { storeBrandQuery } from './food-stores';
import { TRUTH_TAG_PREFIX } from './food-truth';

/**
 * The longest a search or a log waits for the list; past it the read counts as failed, as a slow live source does, and
 * the database stops the query, so its connection comes back (FIX-1343-1).
 */
export const BRAND_LIST_WAIT_MS = 3000;

/** What the reads need: a transaction, so the time limit holds for that one read only. */
type BrandListDb = Pick<PrismaClient, '$transaction'>;

class BrandListTimeout extends Error {}

/** The list was not read (too slow, or the database refused), which is not the same as the list having no such food. */
export const brandListUnread = (err: unknown): boolean =>
  err instanceof BrandListTimeout || (err instanceof Error && err.name.startsWith('PrismaClient'));

async function inTime<T>(db: BrandListDb, read: (tx: BrandFoodsReader) => Promise<T>): Promise<T> {
  const limited = db.$transaction(
    async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL statement_timeout = ${BRAND_LIST_WAIT_MS}`);
      return read(tx);
    },
    { maxWait: BRAND_LIST_WAIT_MS, timeout: 2 * BRAND_LIST_WAIT_MS },
  );
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrandListTimeout('brand list read timed out')),
      BRAND_LIST_WAIT_MS,
    );
  });
  try {
    return await Promise.race([limited, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** A plant drink as its label names it: "365 almond milk" is sold as "Original Almond Non-Dairy Beverage". */
const PLANT_MILK = /\b(almond|oat|soy|coconut|cashew|rice) ?milk\b/i;

/**
 * The list's rows for the typed words and, when a store is typed, for its brand's words; for a plant milk also those that
 * are named a beverage (FOOD-FAST-BE). With `protein`, those whose serving has about so many grams of it first. A failed
 * read throws.
 */
export async function readBrandList(
  db: BrandListDb,
  typed: string,
  protein?: number,
): Promise<BrandFood[]> {
  const store = storeBrandQuery(typed);
  const searches = [typed, ...(store ? [store] : [])];
  const drinks = searches
    .filter((words) => PLANT_MILK.test(words))
    .map((words) => words.replace(PLANT_MILK, '$1 beverage'));
  const reads = [...searches, ...drinks].map((words) =>
    inTime(db, (tx) => searchBrandFoods(tx, words, BRAND_SEARCH_MAX_ROWS, protein)),
  );
  return (await Promise.all(reads)).flat();
}

export const readBrandFood = (db: BrandListDb, sourceKey: string): Promise<BrandFood | null> =>
  inTime(db, (tx) => findBrandFoodByKey(tx, sourceKey));

/** 'usda-branded:<id>' is the food 'usda_<id>', 'off:<code>' is 'off_<code>'; any other key is no food we can log. */
export function brandFoodId(sourceKey: unknown): string | null {
  const key = /^(usda-branded|off):(\S+)$/.exec(String(sourceKey ?? ''));
  return key ? `${key[1] === 'off' ? 'off' : 'usda'}_${key[2]}` : null;
}

/** The list's key for a food id ('usda_<id>', 'off_<code>') or a stored row's source tag ('usda:<id>', 'off:<code>'). */
export function brandFoodKey(source: string): string | null {
  const id = /^(usda|off)[_:](\S+)$/.exec(source);
  return id ? `${id[1] === 'off' ? 'off' : 'usda-branded'}:${id[2]}` : null;
}

/**
 * FIX-1343-1: a stored food that came from the list carries this tag, so every rule still reads it as a list row, and
 * its barcode when it has one (a USDA food is stored without a barcode).
 */
export const LIST_TAG = `${TRUTH_TAG_PREFIX}brand-list`;
const BARCODE_TAG = `${TRUTH_TAG_PREFIX}barcode=`;
export const listTags = (row: BrandFood): string[] => [
  LIST_TAG,
  ...(row.barcode ? [`${BARCODE_TAG}${bareCode(row.barcode)}`] : []),
];
export const storedFromList = (item: { tags?: readonly string[] | null }): boolean =>
  (item.tags ?? []).includes(LIST_TAG);

/** A barcode without its leading zeros: a 12-digit UPC-A and its 13-digit EAN form are one code. */
const bareCode = (code: string) => code.trim().replace(/^0+/, '');

/**
 * ODD-NUMBER-BE: whether an Open Food Facts food is a restaurant dish and no pack: its number is longer than a barcode (14
 * digits), or it is named as those dishes are, its own brand, a comma and the dish ("Taco Bell, Double Tostada"), under a
 * number that is no pack's. Many carry the numbers of another size ("Subway, Italian BMT Salad" 19 kcal in 100 g). The
 * brand list's builder leaves the same ones out (scripts/brand-foods/build.py, barcode and dish_number).
 */
export function isUnpackedDish(code: string, name: string, brand: string | null): boolean {
  const digits = bareCode(code).padStart(14, '0');
  if (!/^\d+$/.test(digits)) return false;
  if (digits.length > 14) return true;
  if (!brand || !name.toLowerCase().startsWith(`${brand.toLowerCase()},`)) return false;
  // The last digit of a barcode is worked out from the ones before it.
  const sum = [...digits].reduce((n, d, i) => n + Number(d) * (i % 2 ? 1 : 3), 0);
  return digits[0] !== '0' || sum % 10 !== 0;
}

/** The barcodes of live USDA foods and list rows, kept beside the row: the phone's answer has no such field. */
const barcodes = new WeakMap<object, string>();
export function withBarcode<T extends object>(item: T, code: string | null | undefined): T {
  if (code) barcodes.set(item, code);
  return item;
}

interface Listed {
  id: string;
  tags: readonly string[];
}

/** What says which package a food is: its id, its usda: or off: tag, and its barcode. */
function packageKeys(item: Listed): string[] {
  const tags = item.tags ?? [];
  const sources = [item.id, ...tags].filter((s) => /^(usda|off)[_:]/.test(s));
  const code =
    barcodes.get(item) ??
    tags.find((t) => t.startsWith(BARCODE_TAG))?.slice(BARCODE_TAG.length) ??
    '';
  return [
    ...sources.map((s) =>
      s.startsWith('off') ? `off_${bareCode(s.slice(4))}` : s.replace(':', '_'),
    ),
    ...(bareCode(code) ? [`off_${bareCode(code)}`] : []),
  ];
}

/**
 * One package shows once: the `rows` that are none of the `listed` foods and none of the rows before them. A row left out
 * for a listed food says which package that food is: a stored USDA food has no barcode, the list's row of it has.
 */
export function notYetListed<T extends Listed>(rows: readonly T[], listed: readonly Listed[]): T[] {
  const taken = new Set(listed.flatMap(packageKeys));
  const isTaken = (row: T) => packageKeys(row).some((k) => taken.has(k));
  const take = (row: T) => packageKeys(row).forEach((k) => taken.add(k));
  rows.filter(isTaken).forEach(take);
  return rows.filter((row) => {
    if (isTaken(row)) return false;
    take(row);
    return true;
  });
}

/**
 * FIX-1343-1: a list row that says 0 kcal and 0 g of protein, carbohydrate and fat is shown only when its name or
 * category says so: one of `can`, and none of `cannot` (alcohol, and foods that are made with a word of `can`). `soft` is
 * no alcohol: the soft drinks named after a beer or an ale, and "non alcoholic" (USDA's category of all soft drinks). A
 * beer or a wine without alcohol still says beer or wine, and has calories.
 */
const ZERO_WORDS = {
  can: /\b(waters?|seltzers?|teas?|coffees?|espresso|diet|zero|sweeteners?|stevia|sucralose|erythritol|monk ?fruit|salts?|spices?|seasonings?)\b/,
  cannot:
    /\b(wines?|beers?|ales?|lagers?|spirits?|liquors?|liqueurs?|alcohol(ic)?|cocktails?|hard|proof|vodka|rum|gin|tequila|mezcal|whiske?y|bourbon|brandy|cognac|bars?|cakes?|cookies?|biscuits?|breads?|chips?|crackers?|cand(y|ies)|chocolates?|creamers?|ice cream|nuts?|peanuts?|chestnuts?|almonds?|pistachios?|proteins?|lattes?|shakes?|tuna|chicken|beef|jerky|popcorn|rice)\b/,
  soft: /\b((root|birch|ginger) (beer|ale)s?|non alcoholic)\b/g,
};
/** FOOD-RANK-BE: whether a typed word says that the food can be 0 ("diet coke", "sparkling water"). */
export const zeroTyped = (typed: string): boolean => ZERO_WORDS.can.test(typed.toLowerCase());
export function zeroCanBeTrue(row: Pick<BrandFood, 'name' | 'category'>): boolean {
  const text = `${row.name} ${row.category ?? ''}`
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .replace(ZERO_WORDS.soft, ' ');
  return ZERO_WORDS.can.test(text) && !ZERO_WORDS.cannot.test(text);
}

/**
 * The id a shared USDA import is stored under, made from its usda: tag. Two saves of one new food at the same time both
 * ask for this id, so the database refuses the second, which then reads the first one's row.
 */
export function sharedFoodId(tag: string): string {
  const h = createHash('sha256').update(`shared-food:${tag}`).digest('hex');
  const variant = ((parseInt(h[16], 16) & 0x3) | 0x8).toString(16);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-${variant}${h.slice(17, 20)}-${h.slice(20, 32)}`;
}
