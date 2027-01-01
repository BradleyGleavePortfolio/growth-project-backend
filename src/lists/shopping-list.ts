import { createHash } from 'crypto';
import { isBought, readIngredientLine, splitSize } from '../common/ingredient-line';
import { canonicalIngredientUnit, isIngredientUnit } from '../common/ingredient-unit';

/**
 * SHOP-V1-BE-1: what a planned meal and a saved row bring to the one shopping list. Pure. Every food is read into its
 * parts and scaled to the client's portion here; adding two foods up is the phone's work, so its line can say what it
 * was added up from. Where the text gives no amount there is none.
 */
export interface ShopFood {
  name: string;
  quantity: number | null;
  /** The one short form, "cup"; '' for a thing that is counted, and without an amount. */
  unit: string;
  /** How big one pack or piece is: "15 oz". Two sizes are two things to buy. */
  size: string | null;
  /** The grams the text gives for the whole amount. */
  grams: number | null;
  /** An amount only words say, "2 x 1 large (50g)": to be shown as it is, never added up. */
  words: string | null;
}

const NO_AMOUNT = { quantity: null, unit: '', size: null, grams: null, words: null };
const DAY_MS = 86_400_000;
const DAYS = 7;

/** So many days after this one, both as "2027-01-28". */
export const dayAfter = (day: string, days: number): string =>
  new Date(Date.parse(day) + days * DAY_MS).toISOString().slice(0, 10);

/** The coming seven days, this one first. */
export const windowFrom = (day: string): string[] =>
  Array.from({ length: DAYS }, (_, n) => dayAfter(day, n));

const sameName = (a: string, b: string) => a.trim().toLowerCase() === b.trim().toLowerCase();
const above0 = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n) && n > 0;
/** Thirds of a cup over a week still add up to whole cups. */
const round = (n: number) => Math.round(n * 1e6) / 1e6;

interface MealItem {
  name: string;
  portion?: unknown;
  quantity?: unknown;
  unit?: unknown;
  grams?: unknown;
}

/** MealTemplate.items is free JSON: only what has a name is a food. */
function itemsOf(raw: unknown): MealItem[] {
  if (!Array.isArray(raw)) return [];
  return raw.filter(
    (item: unknown): item is MealItem =>
      typeof item === 'object' &&
      item !== null &&
      'name' in item &&
      typeof item.name === 'string' &&
      item.name.trim() !== '',
  );
}

/**
 * The food of one planned meal, in the client's own portion.
 *  - The foods the coach wrote for the meal are that portion, also beside a recipe.
 *  - The dish itself, or a meal of a recipe without foods, brings the lines of the recipe, times the servings the meal
 *    says (one when it says none) over those the recipe makes. What the coach wrote beside the dish stays a food.
 * `recipe` is the meal's recipe as the client can open it, else null.
 */
export function mealFoods(
  meal: { name: string; items: unknown },
  recipe: { title: string; servings: number; ingredients: string[] } | null,
): { servings: number | null; foods: ShopFood[] } {
  const own = itemsOf(meal.items);
  // Beside other foods, the "Oats" of the meal "Oats" are oats: there only the recipe's own title is the dish.
  const isDish = ({ name }: MealItem) =>
    recipe !== null &&
    (sameName(name, recipe.title) || (own.length === 1 && sameName(name, meal.name)));
  const dishes = own.filter(isDish);
  const sides = own
    .filter((item) => !isDish(item))
    .map(itemFood)
    .filter((food) => isBought(food.name));
  if (recipe === null || (own.length > 0 && dishes.length === 0)) {
    return { servings: null, foods: sides };
  }
  const servings = dishes
    .map((dish) => (dish.unit === 'serving' && above0(dish.quantity) ? dish.quantity : 1))
    .reduce((sum, n) => sum + n, dishes.length === 0 ? 1 : 0);
  const share = servings / Math.max(1, recipe.servings);
  const dish = recipeLines(recipe).map((line) => scaled(lineFood(line), share));
  return { servings, foods: [...dish, ...sides] };
}

/** The lines of a recipe somebody has to buy. */
export const recipeLines = (recipe: { ingredients: string[] }): string[] =>
  recipe.ingredients
    .map((line) => line.trim())
    .filter((line) => line !== '' && isBought(readIngredientLine(line).name));

function itemFood(item: MealItem): ShopFood {
  const food = { ...NO_AMOUNT, name: item.name.trim() };
  if (above0(item.grams)) return { ...food, quantity: item.grams, unit: 'g', grams: item.grams };
  const words = typeof item.portion === 'string' ? item.portion.trim() : '';
  return { ...food, words: words || null };
}

function lineFood(line: string): ShopFood {
  const { name, quantity, unit, size, grams } = readIngredientLine(line);
  return { name, quantity, unit, size, grams, words: null };
}

const scaled = (food: ShopFood, by: number): ShopFood => ({
  ...food,
  quantity: food.quantity === null ? null : round(food.quantity * by),
  grams: food.grams === null ? null : round(food.grams * by),
});

interface SavedRow {
  name: string;
  quantity: number;
  unit: string | null;
}

/**
 * A saved row that came from a recipe: the line as it stands there, a food with its amount as an older phone saves it,
 * or a sum of the Prep guide. `lines`: the recipe's own, where the client can open it.
 */
export function rowFood(row: SavedRow, lines: readonly string[] = []): ShopFood {
  const unit = canonicalIngredientUnit(row.unit);
  const { name, size } = splitSize(row.name.trim());
  // One, and no unit, is what a row says when nobody gave an amount, and also for "1 onion": the line itself may say.
  if (row.quantity === 1 && unit === '' && (size === null || /^\d/.test(name))) {
    const food = lineFood(row.name);
    const isOne = (line: ShopFood) =>
      line.quantity === 1 && line.unit === '' && sameName(line.name, food.name);
    return (food.quantity === null && lines.map(lineFood).find(isOne)) || food;
  }
  if (!(row.quantity > 0)) return { ...NO_AMOUNT, name: row.name.trim() };
  if (/\d/.test(unit)) {
    const words = row.quantity === 1 ? unit : `${row.quantity} x ${unit}`;
    return { ...NO_AMOUNT, name: row.name.trim(), words };
  }
  return { ...NO_AMOUNT, name, quantity: row.quantity, unit, size };
}

/** The lines of a recipe that none of its open rows stands for: a row stands for one line, its own or one of that food. */
export function linesNotOpen(lines: readonly string[], open: readonly SavedRow[]): string[] {
  const rows = [...open];
  const taken = (is: (row: SavedRow) => boolean) => {
    const at = rows.findIndex(is);
    return at >= 0 && rows.splice(at, 1).length > 0;
  };
  return lines
    .filter((line) => !taken((row) => row.name === line))
    .filter((line) => !taken((row) => sameName(rowFood(row).name, lineFood(line).name)));
}

/** From here to there of one food's amount: of 90 g, the 80 that were bought are 0 to 80, the rest is 80 to 90. */
export interface Piece {
  from: number;
  to: number;
}

/** What a client did with one food of one meal: so much of it is ticked, so much is off the list. */
export interface Mark {
  checked_to: number;
  off_to: number;
}

export const UNTOUCHED: Mark = { checked_to: 0, off_to: 0 };
/** A meal, or a food without an amount, is ticked and taken off whole. */
export const WHOLE: Piece = { from: 0, to: 1 };

const LEAST = 1e-6;
const MOST = 1e9;

/**
 * How much of what: "2 x 1 large (50g)" is 2 of "1 large (50g)", "1.5 cup" is 1.5 of the unit cup (the two ways the
 * coach's page writes a portion). Other words are one of themselves.
 */
function amountOf(food: ShopFood): { much: number; of: string; isUnit: boolean } {
  const known = (n: number) => Math.min(Math.max(round(n), LEAST), MOST);
  if (food.quantity !== null) return { much: known(food.quantity), of: food.unit, isUnit: true };
  if (food.words === null) return { much: WHOLE.to, of: 'whole', isUnit: false };
  const [, times = '1', one = food.words] = /^(\d+(?:\.\d+)?) x (.+)$/.exec(food.words) ?? [];
  const [, n = '1', word = ''] = /^(\d+(?:\.\d+)?) ([a-z]+)$/i.exec(one) ?? [];
  const unit = /^servings$/i.test(word) ? 'serving' : canonicalIngredientUnit(word);
  return unit === 'serving' || isIngredientUnit(unit)
    ? { much: known(Number(times) * Number(n)), of: unit, isUnit: true }
    : { much: known(Number(times)), of: one, isUnit: false };
}

/** So much of a food, as its own line. */
function pieceOf(food: ShopFood, much: number): ShopFood {
  const { much: all, of, isUnit } = amountOf(food);
  if (much === all) return food;
  if (food.quantity !== null) return { ...scaled(food, much / all), quantity: much };
  const n = Math.round(much * 100) / 100;
  if (isUnit) return { ...food, words: `${n} ${of}${of === 'serving' && n !== 1 ? 's' : ''}` };
  return { ...food, words: n === 1 ? of : `${n} x ${of}` };
}

/**
 * One planned food on the list: what was bought, ticked, and what is still to buy, each of them only where there is any.
 * Less than was bought stays ticked; of more only the difference is open. What was taken off is not there.
 */
export function shownOf(food: ShopFood, { checked_to, off_to }: Mark) {
  const { much } = amountOf(food);
  return [
    { piece: { from: off_to, to: checked_to }, is_checked: true },
    { piece: { from: Math.max(checked_to, off_to), to: much }, is_checked: false },
  ]
    .filter(({ piece }) => piece.from < Math.min(piece.to, much))
    .map(({ piece, is_checked }) => ({
      piece,
      is_checked,
      food: pieceOf(food, round(Math.min(piece.to, much) - piece.from)),
    }));
}

/**
 * A mark after one more tick, "Take off" or Undo of a piece, as the client saw it: the plan may say another amount by
 * now. Sent twice, it changes nothing more.
 */
export function marked(
  mark: Mark,
  { from, to }: Piece,
  { is_checked, off }: { is_checked?: boolean; off?: boolean },
): Mark {
  // A piece lies on top of what is done. Where that was undone in the meantime, it counts for its own size.
  const top = from <= Math.max(mark.checked_to, mark.off_to) ? to : round(to - from);
  const move = (was: number, on?: boolean) =>
    on === undefined ? was : on ? Math.max(was, top) : Math.min(was, from);
  return { checked_to: move(mark.checked_to, is_checked), off_to: move(mark.off_to, off) };
}

const digest = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

/**
 * What a tick is for: this food of this meal, in whatever amount (the mark keeps that). `nth` tells two equal foods of
 * one meal apart.
 */
export const partOf = (food: ShopFood, nth: number): string =>
  digest('food', food.name.toLowerCase(), amountOf(food).of, food.size, nth);

/** The whole meal: another meal in its place was never taken off. */
export const mealPart = (name: string): string => digest('meal', name.trim().toLowerCase());

/** A food of a planned meal, or the meal. */
export interface PlanPart {
  day: string;
  slot_id: string;
  part: string;
}

const inId = (n: number) => Math.round(n / LEAST).toString(36);
const fromId = (text: string) => round(Number.parseInt(text, 36) * LEAST);

/** The id of a planned meal or of one piece of its foods. No row of ListItem has such an id: theirs are uuids. */
export const planId = (day: string, slot_id: string, part: string, { from, to }: Piece): string =>
  `plan.${day}.${part}.${inId(from)}-${inId(to)}.${slot_id}`;

export function readPlanId(id: string): (PlanPart & Piece) | null {
  const found =
    /^plan\.(\d{4}-\d{2}-\d{2})\.([0-9a-f]{16})\.([0-9a-z]{1,11})-([0-9a-z]{1,11})\.(.+)$/.exec(id);
  if (!found || Number.isNaN(Date.parse(found[1]))) return null;
  const [, day, part, from, to, slot_id] = found;
  return { day, slot_id, part, from: fromId(from), to: fromId(to) };
}
