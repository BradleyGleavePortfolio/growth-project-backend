// FOOD-SEARCH-FIX-BE: the food vocabulary and the spelling fix ("fairlife protien shake" searches as "fairlife protein
// shake"), and the typed words that name a brand. The vocabulary is built in code from the shared catalog's names and
// brands (never a member's own food) and the store table, so it knows the foods and brands the catalog holds.
//
// The fix is cautious, because a brand the catalog does not hold is unknown too ("quest" is one letter from "queso"):
// a word of 6 or more letters is changed only to a known word one edit away (a letter added, dropped or changed, or two
// neighbours swapped); one of 4 or 5 letters only when a letter is lost, one too many or two are swapped ("chese"); a
// shorter word, or one holding a digit or an apostrophe ("6oz", "2%", "o'brien's"), never. The known word has the same
// first letter and appears at least twice or is a store's; the most frequent wins, then A-Z. How often it changes a brand,
// and how many common misspellings it fixes, is measured in the PR body (FOOD-SEARCH-FIX-BE).
import { BRAND_WORDS, PACK_WORDS } from './food-brand-words';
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

/** No word of fewer letters is corrected; one of SHORT_LENGTH or fewer only when a letter is lost, doubled or swapped. */
const MIN_LENGTH = 4;
const SHORT_LENGTH = 5;
const MIN_COUNT = 2;
/** Brands too few packs carry to be counted ("Fleet Farm", "Wilde" chips); never corrected. */
const KEPT_BRANDS: ReadonlySet<string> = new Set(['fleet', 'wilde']);
/** Company words that are part of many brands and name none: "Quest Nutrition, LLC", "Costco Companies Inc.". */
export const COMPANY_WORDS: ReadonlySet<string> = new Set([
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
    // Twice: a store's word is known however few of its foods the catalog holds ("kirkand").
    [...store.names, store.brand, ...store.names, store.brand].forEach(add);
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
export function oneEditApart(a: string, b: string): boolean {
  if (a === b) return false;
  const changed = [...a].filter((ch, i) => ch !== b[i]).length;
  if (a.length === b.length) return changed === 1 || swapped(a, b);
  return lacksALetter(a, b) || lacksALetter(b, a);
}

/** One letter dropped and nothing else ("almon", "almond"). */
function lacksALetter(a: string, b: string): boolean {
  if (b.length !== a.length + 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  return a.slice(i) === b.slice(i + 1);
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

/**
 * How a typed word is misspelled, the likeliest first; null when it is not one edit from the known word. A word of 4 or 5
 * letters is one letter from many, so another letter is not read as a mistake there ("quest" is no "queso").
 */
function mistake(piece: string, word: string): number | null {
  if (piece.length > SHORT_LENGTH) return oneEditApart(piece, word) ? 0 : null;
  if (swapped(piece, word)) return 0;
  return lacksALetter(piece, word) ? 1 : lacksALetter(word, piece) ? 2 : null;
}

/**
 * The known word a word nobody knows is one edit from, or null. A word that a known one starts with is half typed, so it
 * is not read as a shorter one: "blueb" is on the way to blueberries, no "blue" with a letter too many.
 */
export function correctWord(piece: string, vocab: FoodVocabulary): string | null {
  if (piece.length < MIN_LENGTH || !/^\p{L}+$/u.test(piece)) return null;
  if (vocab.counts.has(piece) || vocab.folded.has(foldWord(piece))) return null;
  const isHalfTyped = [...vocab.counts.keys()].some((word) => word.startsWith(piece));
  const shortest = isHalfTyped ? piece.length : MIN_LENGTH;
  let best: { word: string; count: number; how: number } | null = null;
  for (const [word, count] of vocab.counts) {
    if (count < MIN_COUNT || word[0] !== piece[0] || word.length < shortest) continue;
    const how = mistake(piece, word);
    if (how === null) continue;
    const order = best ? how - best.how || best.count - count || (word < best.word ? -1 : 1) : -1;
    if (order < 0) best = { word, count, how };
  }
  return best?.word ?? null;
}

/**
 * FIX-1292-3 (F1): the word two neighbouring letters swapped from `piece` that the vocabulary holds at least ten times
 * as often as `piece` and twice or more ("protien" -> "protein", 48 to 0), or null. A real word stays ("pinot" 3, "pinto"
 * 15; "brine" 1, "brien" 3). It wins over a row the public typed and over a counted word.
 */
function swapCorrection(piece: string, vocab: FoodVocabulary): string | null {
  if (piece.length < SHORT_LENGTH || !/^\p{L}+$/u.test(piece)) return null;
  const typed =
    vocab.counts.get(piece) ??
    vocab.counts.get(foldWord(piece)) ??
    (vocab.folded.has(foldWord(piece)) ? 1 : 0);
  let best: { word: string; count: number } | null = null;
  for (const [word, count] of vocab.counts) {
    if (count < Math.max(MIN_COUNT, 10 * typed) || word[0] !== piece[0]) continue;
    if (!swapped(piece, word)) continue;
    if (!best || count > best.count || (count === best.count && word < best.word))
      best = { word, count };
  }
  return best?.word ?? null;
}

/**
 * FIX-1292-2-R (F1): the folded words the brands of two or more of `rows` hold ("pantry": Market Pantry's rows). One
 * row's brand ("Premier Protien") and every name are typed by the public and keep misspellings, so they hold none.
 */
function sharedBrandWords(rows: readonly { brand_or_restaurant: string | null }[]): Set<string> {
  const rowsHolding = new Map<string, number>();
  for (const r of rows)
    for (const w of new Set(foldedWords(r.brand_or_restaurant ?? '')))
      rowsHolding.set(w, (rowsHolding.get(w) ?? 0) + 1);
  return new Set([...rowsHolding].filter(([, n]) => n >= 2).map(([w]) => w));
}

/**
 * The search with each unknown word corrected, lower case ("fairlife protein shake"), or null when none is.
 * FIX-1292-1 (F1): a word a name or brand of `keptBy` holds (a row the typed words found, the member's own food) is a
 * food or brand word ("string cheese"), kept as typed. FIX-1292-2-R (F1): so is a word the brands of two or more
 * `brandRows` hold (the Open Food Facts rows the typed words found), never their names.
 * FIX-1292-3 (F1, F2): `keptBy` is the member's own foods and curated rows (basic_food) only. A word `heldBy` (rows the
 * public typed: USDA Branded or Survey rows, stored imports) or two `brandRows` brands hold is kept from every
 * correction but a swap (swapCorrection). FOOD-SECOND-TRY-BE: so is a word many packs carry (PACK_WORDS: "string" cheese is
 * no "spring"). While Open Food Facts refused the typed words (`offRefused`) no brand row is left to hold one, so the
 * counted BRAND_WORDS do ("gardein" is no "garden"); any other word is corrected then as well.
 */
export function correctFoodQuery(
  query: string,
  vocab: FoodVocabulary,
  keptBy: readonly { name: string; brand_or_restaurant: string | null }[] = [],
  answered: {
    heldBy?: readonly { name: string; brand_or_restaurant: string | null }[];
    brandRows?: readonly { brand_or_restaurant: string | null }[];
    offRefused?: boolean;
  } = {},
): string | null {
  if (!vocab.rows) return null;
  const words = (rows: readonly { name: string; brand_or_restaurant: string | null }[]) =>
    rows.flatMap((r) => foldedWords(`${r.name} ${r.brand_or_restaurant ?? ''}`));
  const kept = new Set(words(keptBy));
  const held = new Set([
    ...words(answered.heldBy ?? []),
    ...sharedBrandWords(answered.brandRows ?? []),
  ]);
  const pieces = query.toLowerCase().split(/\s+/).filter(Boolean);
  const fixed = pieces.map((piece) => {
    if (kept.has(foldWord(piece))) return piece;
    const isHeld =
      held.has(foldWord(piece)) ||
      PACK_WORDS.has(piece) ||
      KEPT_BRANDS.has(piece) ||
      (answered.offRefused && BRAND_WORDS.has(piece));
    const plain = isHeld ? null : correctWord(piece, vocab);
    return plain ?? swapCorrection(piece, vocab) ?? piece;
  });
  return fixed.some((w, i) => w !== pieces[i]) ? fixed.join(' ') : null;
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
  /** FOOD-RANK-BE: the words of the unbranded shared names; empty without a vocabulary. */
  foodWords: ReadonlySet<string>;
}

export const NO_BRANDS: TypedBrands = {
  words: new Set(),
  stores: [],
  storeWords: new Set(),
  foodWords: new Set(),
};

export function typedBrands(query: string, vocab: FoodVocabulary): TypedBrands {
  const stores = typedStores(query);
  const storeWords = new Set(stores.flatMap((s) => foldedWords(s.name)));
  return {
    words: typedBrandWords(query, vocab),
    stores: stores.map((s) => s.store),
    storeWords,
    foodWords: vocab.foodWords,
  };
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
