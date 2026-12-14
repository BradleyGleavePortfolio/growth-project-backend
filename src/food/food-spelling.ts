// FOOD-SEARCH-FIX-BE: the food vocabulary and the spelling fix ("fairlife protien shake" searches as "fairlife protein
// shake"), and the typed words that name a brand. The vocabulary is built in code from the shared catalog's names and
// brands (never a member's own food) and the store table, so it knows the foods and brands the catalog holds.
//
// The fix is cautious, because a brand the catalog does not hold is unknown too ("quest" is one letter from "queso"):
// a word of 6 or more letters is changed only to a known word one edit away (a letter added, dropped or changed, or two
// neighbours swapped); a 5-letter word only by a swap ("appel"); a shorter word, or one holding a digit or an
// apostrophe ("6oz", "2%", "o'brien's"), never. The known word has the same first letter and appears at least twice;
// the most frequent wins, then A-Z. How often it changes a brand, and how many common misspellings it fixes, is
// measured in the PR body (FOOD-SEARCH-FIX-BE).
import { STORE_BRANDS, StoreBrand, storeBrandQuery, typedStores } from './food-stores';

export interface VocabularyRow {
  name: string;
  brand_or_restaurant: string | null;
}

export interface FoodVocabulary {
  /** Shared catalog rows read (0: no vocabulary, so no correction and no brand word). */
  rows: number;
  /** Every word of a shared name or brand and of the store table, lower case, with how often it appears. */
  counts: Map<string, number>;
  /** The same words with a plain plural folded ("eggs" is known by "egg"). */
  folded: Set<string>;
  /** Folded words of the names of shared rows with no brand: a typed word among them names a food. */
  foodWords: Set<string>;
  /** Folded words of shared brands and store brands that name no food and are not a company word ("inc"). */
  brandWords: Set<string>;
}

const MIN_LENGTH = 5;
const MIN_COUNT = 2;
/** Company words that are part of many brands and name none: "Quest Nutrition, LLC", "Costco Companies Inc.". */
const COMPANY_WORDS = new Set([
  'inc',
  'llc',
  'ltd',
  'co',
  'corp',
  'corporation',
  'company',
  'the',
  'and',
  'of',
  'brand',
  'group',
  'usa',
  'us',
  'international',
  'holding',
  'food',
  'product',
  'wholesale',
]);

const lowerWords = (text: string): string[] => text.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];

/** A plain plural folded, as food.service.ts words() reads names ("eggs" -> "egg", "berries" -> "berry"). */
export function foldWord(w: string): string {
  if (w.length <= 3) return w;
  if (w.endsWith('ies')) return `${w.slice(0, -3)}y`;
  if (w.endsWith('oes')) return w.slice(0, -2);
  return w.endsWith('s') && !w.endsWith('ss') ? w.slice(0, -1) : w;
}

/** Words of a name, brand or query as food.service.ts words() reads them: lower case, split as there, folded. */
export const foldedWords = (text: string): string[] =>
  text
    .toLowerCase()
    .split(/[^\p{L}\p{N}%]+/u)
    .filter(Boolean)
    .map(foldWord);

export function buildFoodVocabulary(rows: readonly VocabularyRow[]): FoodVocabulary {
  const counts = new Map<string, number>();
  const foodWords = new Set<string>();
  const brands = new Set<string>();
  const add = (text: string) => {
    for (const w of lowerWords(text)) counts.set(w, (counts.get(w) ?? 0) + 1);
  };
  for (const row of rows) {
    add(row.name ?? '');
    if (row.brand_or_restaurant) {
      add(row.brand_or_restaurant);
      foldedWords(row.brand_or_restaurant).forEach((w) => brands.add(w));
    } else foldedWords(row.name ?? '').forEach((w) => foodWords.add(w));
  }
  for (const store of STORE_BRANDS) {
    [...store.names, store.brand].forEach(add);
    foldedWords(store.brand).forEach((w) => brands.add(w));
  }
  const brandWords = new Set([...brands].filter((w) => namesNoFood(w, foodWords)));
  return {
    rows: rows.length,
    counts,
    folded: new Set([...counts.keys()].map(foldWord)),
    foodWords,
    brandWords,
  };
}

const namesNoFood = (w: string, foodWords: ReadonlySet<string>) =>
  w.length >= 2 && /\p{L}/u.test(w) && !foodWords.has(w) && !COMPANY_WORDS.has(w);

/** One edit apart: a letter added, dropped or changed, or two neighbours swapped. */
function oneEditApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  if (a.length === b.length) {
    const diff = [...a].flatMap((ch, i) => (ch === b[i] ? [] : [i]));
    return diff.length === 1 || swapped(a, b);
  }
  const [short, long] = a.length < b.length ? [a, b] : [b, a];
  let i = 0;
  while (i < short.length && short[i] === long[i]) i++;
  return short.slice(i) === long.slice(i + 1);
}

/** Two neighbouring letters swapped and nothing else ("protien", "protein"). */
function swapped(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  const diff = [...a].flatMap((ch, i) => (ch === b[i] ? [] : [i]));
  return (
    diff.length === 2 &&
    diff[1] === diff[0] + 1 &&
    a[diff[0]] === b[diff[1]] &&
    a[diff[1]] === b[diff[0]]
  );
}

function correctWord(piece: string, vocab: FoodVocabulary): string | null {
  if (piece.length < MIN_LENGTH || !/^\p{L}+$/u.test(piece)) return null;
  if (vocab.counts.has(piece) || vocab.folded.has(foldWord(piece))) return null;
  let best: { word: string; count: number } | null = null;
  for (const [word, count] of vocab.counts) {
    if (count < MIN_COUNT || word[0] !== piece[0] || word.length < 4) continue;
    if (!(piece.length === MIN_LENGTH ? swapped(piece, word) : oneEditApart(piece, word))) continue;
    if (!best || count > best.count || (count === best.count && word < best.word))
      best = { word, count };
  }
  return best?.word ?? null;
}

/**
 * The search with each unknown word corrected, lower case ("fairlife protein shake"), or null when none is.
 * FIX-1292-1 (F1): a word a name or brand of `keptBy` holds (a row the typed words found, the member's own food) is a
 * food or brand word ("string cheese"), kept as typed.
 */
export function correctFoodQuery(
  query: string,
  vocab: FoodVocabulary,
  keptBy: readonly { name: string; brand_or_restaurant: string | null }[] = [],
): string | null {
  if (!vocab.rows) return null;
  const kept = new Set(
    keptBy.flatMap((r) => foldedWords(`${r.name} ${r.brand_or_restaurant ?? ''}`)),
  );
  const pieces = query.toLowerCase().split(/\s+/).filter(Boolean);
  const fixed = pieces.map((piece) =>
    kept.has(foldWord(piece)) ? piece : (correctWord(piece, vocab) ?? piece),
  );
  return fixed.some((w, i) => w !== pieces[i]) ? fixed.join(' ') : null;
}

/** Rows that share a brand word before it holds a typed word: one row's brand is typed by the public. */
const SHARED_BRAND_ROWS = 2;

/**
 * FIX-1292-2 (LS-1292-2 B1): the folded brand words two or more of these rows' brands hold (a row counts once per
 * word), as rows for correctFoodQuery's keptBy. Open Food Facts rows keep a word only this way ("gardein", "pantry"):
 * one row's brand or any name can keep a public misspelling ("Premier Protien").
 */
export function sharedBrands(
  rows: readonly { brand_or_restaurant: string | null }[],
): { name: string; brand_or_restaurant: string }[] {
  const seen = new Map<string, number>();
  for (const row of rows)
    for (const w of new Set(foldedWords(row.brand_or_restaurant ?? '')))
      seen.set(w, (seen.get(w) ?? 0) + 1);
  return [...seen]
    .filter(([, n]) => n >= SHARED_BRAND_ROWS)
    .map(([w]) => ({ name: '', brand_or_restaurant: w }));
}

/** The typed words that can only name a brand: no word of an unbranded shared name. None without a vocabulary. */
export function typedBrandWords(query: string, vocab: FoodVocabulary): Set<string> {
  if (!vocab.rows) return new Set();
  return new Set(foldedWords(query).filter((w) => namesNoFood(w, vocab.foodWords)));
}

/** What a search typed that names a brand: brand words, and stores (a store's name reads as its own brand). */
export interface TypedBrands {
  words: ReadonlySet<string>;
  stores: readonly StoreBrand[];
  /** Folded words of the typed store names ("costco"). */
  storeWords: ReadonlySet<string>;
}

export const NO_BRANDS: TypedBrands = { words: new Set(), stores: [], storeWords: new Set() };

export function typedBrands(query: string, vocab: FoodVocabulary): TypedBrands {
  const stores = typedStores(query);
  const storeWords = new Set(stores.flatMap((s) => foldedWords(s.name)));
  return { words: typedBrandWords(query, vocab), stores: stores.map((s) => s.store), storeWords };
}

/**
 * The words to ask USDA's Branded foods for, or null: a typed store, read as its brand ("kirkland signature protein
 * bar"), or the search itself when a typed word is a brand the vocabulary or a listed catalog row knows ("fairlife").
 */
export function brandedQuery(
  query: string,
  vocab: FoodVocabulary,
  listedBrands: readonly (string | null)[],
): string | null {
  const store = storeBrandQuery(query);
  if (store) return store;
  const listed = new Set(listedBrands.flatMap((b) => (b ? foldedWords(b) : [])));
  return [...typedBrandWords(query, vocab)].some((w) => vocab.brandWords.has(w) || listed.has(w))
    ? query
    : null;
}
