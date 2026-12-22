/**
 * BRAND-FOODS-BE (#ALM-E94 option 3, #ALM-E122 item 34): our own brand list (brand_foods) as food search and food
 * logging read it, so a brand is found and logged when USDA or Open Food Facts does not answer. The read itself is
 * src/brand-foods/brand-foods.read.ts; food.service.ts maps a row to the phone's shape.
 */
import { createHash } from 'node:crypto';
import {
  BRAND_SEARCH_MAX_ROWS,
  BrandFood,
  BrandFoodsReader,
  findBrandFoodByKey,
  searchBrandFoods,
} from '../brand-foods/brand-foods.read';
import { storeBrandQuery } from './food-stores';

/** The longest a search or a log waits for the list; past it the read counts as failed, as a slow live source does. */
export const BRAND_LIST_WAIT_MS = 3000;

class BrandListTimeout extends Error {}

/** The list was not read (too slow, or the database refused), which is not the same as the list having no such food. */
export const brandListUnread = (err: unknown): boolean =>
  err instanceof BrandListTimeout || (err instanceof Error && err.name.startsWith('PrismaClient'));

async function inTime<T>(read: Promise<T>): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new BrandListTimeout('brand list read timed out')),
      BRAND_LIST_WAIT_MS,
    );
  });
  try {
    return await Promise.race([read, late]);
  } finally {
    clearTimeout(timer);
  }
}

/** The list's rows for the typed words and, when a store is typed, for its brand's words. A failed read throws. */
export async function readBrandList(db: BrandFoodsReader, typed: string): Promise<BrandFood[]> {
  const store = storeBrandQuery(typed);
  const reads = [typed, ...(store ? [store] : [])].map((words) =>
    searchBrandFoods(db, words, BRAND_SEARCH_MAX_ROWS),
  );
  return (await inTime(Promise.all(reads))).flat();
}

export const readBrandFood = (db: BrandFoodsReader, sourceKey: string): Promise<BrandFood | null> =>
  inTime(findBrandFoodByKey(db, sourceKey));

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

/** A barcode without its leading zeros: a 12-digit UPC-A and its 13-digit EAN form are one code. */
const bareCode = (code: string) => code.replace(/^0+/, '');

/**
 * One food shows once: the list's rows that are none of the `listed` foods. A row is a listed food when one has its id,
 * its source in a usda: or off: tag, or is an Open Food Facts food with its barcode. The listed food stays (its photo).
 */
export function notYetListed(
  rows: readonly BrandFood[],
  listed: readonly { id: string; tags: readonly string[] }[],
): BrandFood[] {
  const taken = new Set<string>();
  const take = (id: string) =>
    taken.add(id.startsWith('off_') ? `off_${bareCode(id.slice(4))}` : id);
  for (const item of listed) {
    for (const source of [item.id, ...(item.tags ?? [])]) {
      if (/^(usda|off)[_:]/.test(source)) take(source.replace(':', '_'));
    }
  }
  return rows.filter((row) => {
    const id = brandFoodId(row.source_key);
    if (!id) return false;
    const ids = [id.startsWith('off_') ? `off_${bareCode(id.slice(4))}` : id];
    if (row.barcode) ids.push(`off_${bareCode(row.barcode)}`);
    if (ids.some((x) => taken.has(x))) return false;
    take(id);
    return true;
  });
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
