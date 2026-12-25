import { canonicalIngredientUnit, isIngredientUnit } from './ingredient-unit';

/** One line of a recipe, read into its parts. What the line does not say is null (unit: ''). */
export interface IngredientLine {
  /** What to buy: "onion". A line nobody can read stands here as it was written. */
  name: string;
  /** The amount in the words of the line: "1 1/2 cups". */
  amount: string | null;
  /** What follows the name: "diced". */
  note: string | null;
  /** The grams the line gives in brackets, "(240 g)"; never worked out from another unit. */
  grams: number | null;
  /** The amount as a number, always above zero: 1.5. */
  quantity: number | null;
  /** The one short form of the unit: "cup". '' for a thing that is counted, and without an amount. */
  unit: string;
}

// "1 1/2", "1/2", "2" or "1.5", of at most 6 digits each, in this order: "1/2" read as "1" first
// would leave "/2 cup" to the name. After it comes a space or a letter ("600g"), so "1-2" and "1,5"
// are no amounts.
const AMOUNT =
  /^(?:(\d{1,6})\s+)?(\d{1,6})\/(\d{1,6})(?=[\sa-z]|$)|^\d{1,6}(?:\.\d{1,6})?(?=[\sa-z]|$)/i;
const GRAMS = /(?:^|\s)\((\d{1,6}(?:\.\d{1,6})?) ?g\)/i;

/**
 * Reads "1 1/2 cups onion (240 g), diced". The name ends at the grams in brackets, so it may hold a
 * comma; without them it ends at the first comma. A line that begins with neither a letter nor an
 * amount that can be read, or that has an amount and no name, is one name as it stands.
 */
export function readIngredientLine(raw: string): IngredientLine {
  const line = raw.trim();
  const whole = { name: line, amount: null, note: null, grams: null, quantity: null, unit: '' };

  const found = AMOUNT.exec(line);
  if (!found) return /^\p{L}/u.test(line) ? { ...whole, ...readName(line) } : whole;

  const [digits, wholes, top, bottom] = found;
  const quantity = top ? Number(wholes ?? 0) + Number(top) / Number(bottom) : Number(digits);
  if (!(quantity > 0 && Number.isFinite(quantity))) return whole;

  const rest = line.slice(digits.length);
  // "1 to 2 cups", "1 - 2 cups", "1 1/2-2 lb": the amount goes on, so nobody can read it here.
  if (/^\s+(?:[^\s\p{L}\d(]|(?:to|or|and)\s+\d|\d+\s*[\/\u2044]\s*\d)/iu.test(rest)) return whole;
  const word = /^\s*([a-z]+)\.?(?=[\s,(]|$)/i.exec(rest);
  const measured = word !== null && isIngredientUnit(word[1]);
  // "2x eggs": a word that touches the number must be a unit.
  if (!measured && !/^\s/.test(rest)) return whole;

  const amount = measured ? digits + word[0] : digits;
  const named = readName(line.slice(amount.length));
  if (named.name === '') return whole;
  return { ...named, amount, quantity, unit: measured ? canonicalIngredientUnit(word[1]) : '' };
}

function readName(text: string): Pick<IngredientLine, 'name' | 'note' | 'grams'> {
  const grams = GRAMS.exec(text);
  const comma = text.indexOf(',');
  const end = grams ? grams.index : comma < 0 ? text.length : comma;
  const after = text.slice(end + (grams ? grams[0].length : 0)).replace(/^\s*,/, '');
  return {
    name: text.slice(0, end).trim(),
    note: after.trim() || null,
    grams: grams ? Number(grams[1]) : null,
  };
}
