// FOOD-SEARCH-FIX-BE: a store's own brand. A typed store name also searches as its brand ("costco protein bar" also
// asks USDA's Branded foods for "kirkland signature protein bar"), and a row of that brand, or of the store, ranks as
// the typed brand. Each row is a fact read from the store's own page (the PR body names the page and the date).
import { wordRoot } from './food-word-root';

export interface StoreBrand {
  /** The store, as a client types it (lower case; every spelling a client may type). */
  names: string[];
  /** The store's own brand, as its packages print it. */
  brand: string;
  /** What is typed so is no name of the store: "365 day", "365 calories". */
  notTyped?: RegExp;
  /** FOOD-RANK-BE: the name is no store, it is what people call the brand ("coke"); see food.service.ts rankFoodResults. */
  nickname?: true;
}

export const STORE_BRANDS: readonly StoreBrand[] = [
  // https://www.costco.com/kirkland-signature.html (read 2026-12-10): Costco's own brand.
  { names: ['costco'], brand: 'Kirkland Signature' },
  // https://www.samsclub.com/browse/members-mark/1593 (read 2026-12-10): Sam's Club's own brand.
  { names: ["sam's club", 'sams club'], brand: "Member's Mark" },
  // https://www.wholefoodsmarket.com/departments/365-products (read 2026-12-24): "365 by Whole Foods Market".
  {
    names: ['whole foods market', 'whole foods', '365'],
    brand: '365',
    notTyped: /^365 (days?|calories?|kcal)\b/,
  },
  // https://www.coca-colacompany.com/brands/sparkling-soft-drinks/coca-cola (read 2026-12-24) lists Diet Coke as its own;
  // the packages print both names ("COKE WITH LIME FLAVOR", brand owner Coca-Cola USA Operations).
  { names: ['coke'], brand: 'Coca-Cola', nickname: true },
];

/** Lower-case letters and digits only, as the search reads typed words (foodSearchWords). */
export const storeWords = (text: string): string[] =>
  text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

const runAt = (list: string[], run: string[]) =>
  list.findIndex((_, i) => run.length > 0 && run.every((w, k) => list[i + k] === w));

/** The words of a store's names and of its brand. */
export const storeOwnWords = (store: StoreBrand): string[] =>
  [...store.names, store.brand].flatMap(storeWords);

/** A store a typed search names: the name typed, and where it sits in the typed words. */
export interface TypedStore {
  store: StoreBrand;
  name: string;
  at: number;
  length: number;
}

/** The stores a typed search names. */
export function typedStores(query: string): TypedStore[] {
  const typed = storeWords(query);
  const last = typed.length - 1;
  const found: TypedStore[] = [];
  for (const store of STORE_BRANDS) {
    for (const name of store.names) {
      const run = storeWords(name);
      // A nickname is read by its root ("cokes").
      let at = store.nickname
        ? typed.findIndex((w) => wordRoot(w) === wordRoot(name))
        : runAt(typed, run);
      // A nickname counts while its last letters are typed ("cok").
      if (store.nickname && typed[last]?.length >= 3 && name.startsWith(typed[last])) at = last;
      if (at < 0 || store.notTyped?.test(typed.slice(at).join(' '))) continue;
      found.push({
        store,
        name: typed.slice(at, at + run.length).join(' '),
        at,
        length: run.length,
      });
      break;
    }
  }
  return found;
}

/** The typed search with each store name read as its brand ("costco protein bar" -> "kirkland signature protein bar"). */
export function storeBrandQuery(query: string): string | null {
  const stores = typedStores(query);
  if (!stores.length) return null;
  const typed = storeWords(query);
  const out: string[] = [];
  for (let i = 0; i < typed.length; i++) {
    const hit = stores.find((s) => s.at === i);
    // "2 cokes" counts them; no Coke has the count in its name.
    if (i === 0 && /^\d+$/.test(typed[0]) && stores.some((s) => s.at === 1 && s.store.nickname))
      continue;
    if (!hit) out.push(typed[i]);
    else {
      out.push(hit.store.brand.toLowerCase());
      i += hit.length - 1;
    }
  }
  return out.join(' ');
}

/** A brand that is a typed store's, or names the store itself ("Costco Companies Inc.", "Kirkland Signature"). */
export function brandOfTypedStore(brand: string | null, stores: readonly StoreBrand[]): boolean {
  if (!brand || !stores.length) return false;
  return stores.some((s) => {
    // A nickname is the brand, not its maker: "GOLD PEAK TEA, Coca-Cola USA Operations" is no Coke.
    const words = storeWords(s.nickname ? brand.split(',')[0] : brand);
    return [...s.names, s.brand].some((name) => runAt(words, storeWords(name)) >= 0);
  });
}
