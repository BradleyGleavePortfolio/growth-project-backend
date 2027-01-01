import { canonicalIngredientUnit, isIngredientUnit } from './ingredient-unit';

/** One line of a recipe, read into its parts. What the line does not say is null (unit: ''). */
export interface IngredientLine {
  /** What to buy: "onion". A line nobody can read stands here as it was written. */
  name: string;
  /** The amount in the words of the line: "1 1/2 cups". */
  amount: string | null;
  /** What follows the name: "diced". */
  note: string | null;
  /**
   * How big one piece is, in the words of the line: "28 oz", "10-inch". Only where a line counts packs
   * or things. Two sizes are two things to buy: whoever adds lines up keeps them apart.
   */
  size: string | null;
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
// An amount that goes on, with or without a unit, is none of its own: "1 to 2 cups", "1 - 2 cups",
// "1 cup plus 2 tbsp".
const GOES_ON = /^\s*(?:[-+&\u2013\u2014]|(?:to|or|and|plus|x)\s)/i;
// The same right after a number: any sign (a half written as one), the rest of a fraction
// ("1 1/2-inch"), or a group of three digits ("1 000 g").
const NUMBER_GOES_ON = /^\s+(?:[^\s\p{L}\d(]|\d+\s*[/\u2044\u2215]|\d{3}(?!\d))/u;
const GRAMS = /(?:^|\s)\((\d{1,6}(?:\.\d{1,6})?) ?g\)/i;
const SIZE = /^(?:\d+ )?\d+(?:[./]\d+)?[\s-]?(?:oz|lb|kg|g|ml|l|inch)\b/i;
/** One piece of a note that is a size and nothing else: "15 oz", "15 oz each". */
const WHOLE_SIZE = new RegExp(`(${SIZE.source})(?: each)?$`, 'i');
/** Units that say nothing about how much is in them. */
const PACKS = new Set(['bag', 'block', 'can', 'container', 'package', 'packet', 'pouch']);
/** At home already: nobody is sent to the shop for these (the whole name, in any case). */
const NOT_BOUGHT = new Set(['water', 'ice cubes', 'cooking spray']);

export const isBought = (name: string): boolean => !NOT_BOUGHT.has(name.trim().toLowerCase());

/**
 * Reads "1 1/2 cups onion (240 g), diced". The name ends at the grams in brackets, so it may hold a
 * comma; without them it ends at the first comma. A line that begins with neither a letter nor an
 * amount that can be read whole, or that has an amount and no name, is one name as it stands.
 */
export function readIngredientLine(raw: string): IngredientLine {
  const line = raw.trim();
  const whole: IngredientLine = {
    name: line,
    amount: null,
    note: null,
    size: null,
    grams: null,
    quantity: null,
    unit: '',
  };

  const found = AMOUNT.exec(line);
  if (!found) return /^\p{L}/u.test(line) ? { ...whole, ...readName(line) } : whole;

  const [digits, wholes, top, bottom] = found;
  const quantity = top ? Number(wholes ?? 0) + Number(top) / Number(bottom) : Number(digits);
  if (!(quantity > 0 && Number.isFinite(quantity))) return whole;

  const rest = line.slice(digits.length);
  if (NUMBER_GOES_ON.test(rest)) return whole;
  const word = /^\s*([a-z]+)\.?(?=[\s,(]|$)/i.exec(rest);
  const measured = word !== null && isIngredientUnit(word[1]);
  // "2x eggs": a word that touches the number must be a unit.
  if (!measured && !/^\s/.test(rest)) return whole;

  const amount = measured ? digits + word[0] : digits;
  const unit = measured ? canonicalIngredientUnit(word[1]) : '';
  const after = line.slice(amount.length);
  if (GOES_ON.test(after)) return whole;
  // "1 pinch of salt" is salt.
  const named = readName(measured ? after.replace(/^\s+of(?!\S)/i, '') : after);
  if (named.name === '') return whole;
  return { ...named, size: sizeOf(named, quantity, unit), amount, quantity, unit };
}

/**
 * Right behind the name: "2 cans tomatoes, 28 oz each". A pack may say it further on, "1 can beans, drained, 15 oz",
 * and the grams of one pack are its size, "1 can tomatoes (400 g)"; those of two may be of both or of each.
 */
function sizeOf(
  { note, grams }: Pick<IngredientLine, 'note' | 'grams'>,
  quantity: number,
  unit: string,
): string | null {
  const pack = PACKS.has(unit);
  if (!pack && unit !== '') return null;
  const first = SIZE.exec(note ?? '')?.[0] ?? null;
  if (first !== null || !pack) return first;
  for (const piece of (note ?? '').split(',')) {
    const size = WHOLE_SIZE.exec(piece.trim());
    if (size) return size[1];
  }
  return quantity === 1 && grams !== null ? `${grams} g` : null;
}

/** A saved row says the size behind the name: "diced tomatoes, 28 oz" (PrepGuideService writes it so). */
export function splitSize(name: string): Pick<IngredientLine, 'name' | 'size'> {
  const comma = name.lastIndexOf(',');
  const size = comma > 0 ? WHOLE_SIZE.exec(name.slice(comma + 1).trim()) : null;
  return size ? { name: name.slice(0, comma).trim(), size: size[1] } : { name, size: null };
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
