/**
 * PROTEIN-SEARCH-BE: what a row of the search says: names that read like names, and one row for one product. Only the answer
 * of a search is written so; what the sources say and what is stored stay as they are.
 */
import { COMPANY_WORDS, foldedWords } from './food-spelling';
import type { FoodResult } from './food.service';
import { hasPortion } from './protein-foods';

/**
 * Words with a vowel that are written in capitals, from the names and brands of the two sources that are not all in capitals
 * (2026-10-29 and 2026-12-28). A word without a vowel is written so ("GNC", "BBQ") unless it is one of NORMAL.
 */
const CAPITALS =
  /^(?:usa?|usda|gmo|i{2,3}|iv|vi|bcaa|eaa|dha|epa|ipa|uht|mre|abc|iq|owyn|rxbar|eas|heb|ikea|tgi|iga|ihop|ufc|zoa)$/;
const NORMAL = /^(?:dr|mrs?|ms|[sm]t|[jsp]r|fl|lbs?|ct|ch|cr|pk|pcs?|pkg|mfg|ltd|bjs|th|n)$/;
const SMALL = /^(?:and|with|of|in|the|for|an?|or|to|on|by|from|de|la|le|con|y|et)$/;

const wordOf = (caps: string, at: number, text: string): string => {
  const word = caps.toLowerCase();
  const [before, after] = [text[at - 1] ?? '', text[at + caps.length] ?? ''];
  // "MUSCLE MILK'S", "S'MORES", but "O'REILLY".
  if (/['’!]/.test(before))
    return /^[odl]$/i.test(text[at - 2] ?? '') && word.length > 2 ? caps[0] + word.slice(1) : word;
  if (/\d/.test(before)) return /^(?:g|mg|oz|ml|lb|ct|pk|th|st|nd|rd|in)$/.test(word) ? word : caps;
  if (word === 'w' && after === '/') return word;
  const isFirst = !/[\p{L}\p{N}]/u.test(text.slice(0, at));
  if (SMALL.test(word) && !isFirst) return word;
  const isShort = word.length <= 5 && !/[aeiouy]/.test(word.normalize('NFD')) && !NORMAL.test(word);
  return CAPITALS.test(word) || (isShort && /^[a-z]+$/.test(word)) ? caps : caps[0] + word.slice(1);
};
/** A text that is written in capitals only, as a name is written: "PROTEIN SHAKE, CHOCOLATE" is "Protein Shake, Chocolate". */
const inNameCase = (text: string) =>
  /\p{Ll}/u.test(text) ? text : text.replace(/\p{L}[\p{L}\p{M}]*/gu, wordOf);

const holds = (text: string, part: string) =>
  ` ${foldedWords(text).join(' ')} `.includes(` ${foldedWords(part).join(' ')} `);
/** A packaged food's name without a part that repeats an earlier one: "Jerky, Teriyaki, Teriyaki". */
export function readableName(name: string): string {
  const parts = name.split(/,\s+/);
  const said = parts.filter(
    (part, i) => i === 0 || !part.trim() || !parts.slice(0, i).some((p) => holds(p, part)),
  );
  return inNameCase(said.join(', '));
}
/** "PREMIER PROTEIN, Premier Nutrition Corporation": each part by itself, for the company is written well. */
const readableBrand = (brand: string) => brand.split(', ').map(inNameCase).join(', ');

/** USDA's codes for the units and its "None" are no words: "12 OZA (355 ml)" is 12 fl oz, "None (240 ml)" is 240 ml. */
export function readableServing(text: string, grams: number): string {
  const isDrink = /\bml\b/i.test(text);
  const words = text
    .replace(/\s*\|.*$/, '')
    .replace(/\b(?:OZA|ONZ)\b/g, (code) => (code === 'OZA' || isDrink ? 'fl oz' : 'oz'))
    .replace(/\b(?:GRM|GRAM)\b/g, 'g')
    .replace(/\bMLT\b/g, 'ml')
    .replace(/^None\s*\(([^()]*)\)$/i, '$1')
    .replace(/^([\d.]+)\s*(\S+) \(\1\s*\2\)$/, '$1 $2')
    .replace(/^\./, '0.');
  if (/^(?:none|null)?$/i.test(words)) return `${grams} g`;
  const [, said, amount] = /^([^(]*)(.*)$/s.exec(words) ?? [];
  return /\p{Ll}/u.test(said.replace(/\b(?:fl oz|oz|g|ml)\b/g, ''))
    ? words
    : said.toLowerCase() + amount;
}

/** The row as it reads. A basic food and a member's own one are written well already. */
export const readable = (item: FoodResult): FoodResult => ({
  ...item,
  name: readableName(item.name),
  brand_or_restaurant: item.brand_or_restaurant && readableBrand(item.brand_or_restaurant),
  serving_description: readableServing(item.serving_description, item.serving_size_grams),
});

/**
 * The brand of a USDA food as our own list writes it (pack_and_maker in scripts/brand-foods/build.py): the name on the pack,
 * then its company: "PURE PROTEIN, Rexall Sundown, Inc."; the company alone when it or the food's name holds the pack's.
 */
export function packBrand(name: string, maker?: string, pack?: string): string | null {
  const brand = typeof pack === 'string' ? pack.trim() : '';
  const isNone = /^(?:no|none|not|n\/?a|unbranded)\b/i.test(brand);
  if (!maker || !brand || isNone) return maker || (isNone ? null : brand) || null;
  const ofMaker = foldedWords(maker);
  if (holds(name, brand) || foldedWords(brand).every((w) => ofMaker.includes(w))) return maker;
  return holds(brand, maker) ? brand : `${brand}, ${maker}`;
}

/** The words of a name that are in many names of one product and say nothing of it. */
const SAYS_NOTHING = /^(?:flavou?r(?:ed)?|naturally|artificially|\d+g)$/;
const makerOf = ({ brand_or_restaurant: brand }: FoodResult) =>
  foldedWords(brand?.split(',')[0] ?? '').filter((w) => !COMPANY_WORDS.has(w));
/** A label's numbers are rounded, and kept for 100 g: so near in one serving they are the same. */
const [SAME_KCAL, SAME_G, SAME_SIZE] = [5, 1, 0.03];

/**
 * Whether two rows are one product: the same maker, the same words beside the maker's, and of one serving the same size,
 * calories and protein, which is what a row shows.
 */
function isSameProduct(a: FoodResult, b: FoodResult): boolean {
  const [ofA, ofB] = [makerOf(a), makerOf(b)];
  // The same maker, in more words or fewer ("Fair life", "fairlife", "Premier" and "Premier Protein"), or one row names in
  // the food what the other has as its maker: "Muscle Milk" of CytoSport.
  const [inOneA, inOneB] = [ofA, ofB].map((words) => words.join(''));
  const isOneMaker = inOneA && inOneB && (inOneA.startsWith(inOneB) || inOneB.startsWith(inOneA));
  const names = (row: FoodResult, maker: string[]) => {
    const words = foldedWords(row.name);
    return maker.length > 0 && maker.every((w) => words.includes(w));
  };
  if (!isOneMaker && !names(a, ofB) && !names(b, ofA)) return false;
  const maker = new Set([...ofA, ...ofB]);
  const wordsOf = ({ name }: FoodResult) =>
    [...new Set(foldedWords(name))]
      .filter((w) => !maker.has(w) && !SAYS_NOTHING.test(w))
      .sort()
      .join(' ');
  if (wordsOf(a) !== wordsOf(b)) return false;
  const [gramsA, gramsB] = [a, b].map((item) => (hasPortion(item) ? item.serving_size_grams : 0));
  const grams = gramsA || gramsB;
  if (gramsA && gramsB && Math.abs(gramsA - gramsB) > SAME_SIZE * grams) return false;
  const [kcal, protein] = [a.calories - b.calories, a.protein_g - b.protein_g].map(Math.abs);
  // By 100 g alone nothing was rounded for a serving.
  if (!grams) return kcal <= 1 && protein <= 0.1;
  return (kcal * grams) / 100 < SAME_KCAL && (protein * grams) / 100 <= SAME_G;
}

/** Each product once, where its first row stands, with the row that has a portion of its own rather than 100 g. */
export function oneOfEach(rows: FoodResult[], own: ReadonlySet<string>): FoodResult[] {
  const kept: FoodResult[] = [];
  for (const item of rows) {
    const isPackaged = !own.has(item.id) && !item.basic_food && item.nutrient_basis === 'PER_100G';
    const at = isPackaged
      ? kept.findIndex((k) => !own.has(k.id) && !k.basic_food && isSameProduct(k, item))
      : -1;
    if (at < 0) kept.push(item);
    else if (!hasPortion(kept[at]) && hasPortion(item)) kept[at] = item;
  }
  return kept;
}
