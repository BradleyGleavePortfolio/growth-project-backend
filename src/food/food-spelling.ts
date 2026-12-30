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
  /**
   * FOOD-RANK-2-BE: per food the words that such names write behind it ("Pickles, cucumber, dill": dill is a pickle), and
   * under "chocolate" and the like, that are a food alone ("Milk, chocolate"), an entry of their own.
   */
  kinds: Map<string, Set<string>>;
  /** Folded words of shared brands and store brands that name no food and are not a company word ("inc"). */
  brandWords: Set<string>;
}

const MIN_LENGTH = 5;
const MIN_COUNT = 2;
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
  const kinds: FoodVocabulary['kinds'] = new Map();
  const brands = new Set<string>();
  const add = (text: string) => {
    for (const w of lowerWords(text)) counts.set(w, (counts.get(w) ?? 0) + 1);
  };
  for (const row of rows) {
    add(row.name ?? '');
    if (row.brand_or_restaurant) {
      add(row.brand_or_restaurant);
      foldedWords(row.brand_or_restaurant).forEach((w) => brands.add(w));
    } else {
      const [food, ...behind] = (row.name ?? '').split(',').map(foldedWords);
      [...food, ...behind.flat()].forEach((w) => foodWords.add(w));
      const said = kinds.get(food.join(' ')) ?? new Set();
      // Behind the second comma stands how it is made or sold ("Pickles, cucumber, dill, drained").
      behind
        .slice(0, 2)
        .flat()
        .forEach((w) => said.add(w));
      kinds.set(food.join(' '), said);
    }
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
    kinds,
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
 * FIX-1292-3 (F1): the word two neighbouring letters swapped from `piece` that the vocabulary holds at least ten times
 * as often as `piece` and twice or more ("protien" -> "protein", 48 to 0), or null. A real word stays ("pinot" 3, "pinto"
 * 15; "brine" 1, "brien" 3). It wins over a row the public typed and over a counted word.
 */
function swapCorrection(piece: string, vocab: FoodVocabulary): string | null {
  if (piece.length < MIN_LENGTH || !/^\p{L}+$/u.test(piece)) return null;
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
 * correction but a swap (swapCorrection), and so is every word while Open Food Facts refused the typed words
 * (`offRefused`), since no brand row is left to hold one.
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
    const plain =
      answered.offRefused || held.has(foldWord(piece)) ? null : correctWord(piece, vocab);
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
  /** FOOD-RANK-2-BE: the words that name a kind of the food typed beside the brand, and no food alone. */
  kinds: ReadonlySet<string>;
}

export const NO_BRANDS: TypedBrands = {
  words: new Set(),
  stores: [],
  storeWords: new Set(),
  foodWords: new Set(),
  kinds: new Set(),
};

export function typedBrands(query: string, vocab: FoodVocabulary): TypedBrands {
  const stores = typedStores(query);
  const storeWords = new Set(stores.flatMap((s) => foldedWords(s.name)));
  const words = typedBrandWords(query, vocab);
  const food = foldedWords(query).filter((w) => !words.has(w) && !storeWords.has(w));
  const kinds = [...(vocab.kinds.get(food.join(' ')) ?? [])].filter((w) => !vocab.kinds.has(w));
  return {
    words,
    stores: stores.map((s) => s.store),
    storeWords,
    foodWords: vocab.foodWords,
    kinds: new Set(kinds),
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
