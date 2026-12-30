import { createHash } from 'crypto';
import { isBought, readIngredientLine, splitSize } from '../common/ingredient-line';
import { canonicalIngredientUnit } from '../common/ingredient-unit';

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
 *  - A meal that is its recipe (no foods, or one that is the dish itself) brings the lines of the recipe, times the
 *    servings the meal says (one when it says none) over those the recipe makes.
 * `recipe` is the meal's recipe as the client can open it, else null.
 */
export function mealFoods(
  meal: { name: string; items: unknown },
  recipe: { title: string; servings: number; ingredients: string[] } | null,
): { servings: number | null; foods: ShopFood[] } {
  const own = itemsOf(meal.items);
  const isDish = (name: string) =>
    recipe !== null && (sameName(name, recipe.title) || sameName(name, meal.name));
  if (recipe === null || own.length > 1 || (own.length === 1 && !isDish(own[0].name))) {
    return { servings: null, foods: own.map(itemFood).filter((food) => isBought(food.name)) };
  }
  const dish: MealItem | undefined = own[0];
  const servings = dish?.unit === 'serving' && above0(dish.quantity) ? dish.quantity : 1;
  const share = servings / Math.max(1, recipe.servings);
  return { servings, foods: recipeLines(recipe).map((line) => scaled(lineFood(line), share)) };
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

/** A saved row that came from a recipe: the line as it stands there, or a sum of the Prep guide. */
export function rowFood(row: { name: string; quantity: number; unit: string | null }): ShopFood {
  const unit = canonicalIngredientUnit(row.unit);
  const { name, size } = splitSize(row.name.trim());
  // One, and no unit, is what a row says when nobody gave an amount: the line itself may.
  if (row.quantity === 1 && unit === '' && (size === null || /^\d/.test(name))) {
    return lineFood(row.name);
  }
  if (!(row.quantity > 0)) return { ...NO_AMOUNT, name: row.name.trim() };
  if (/\d/.test(unit)) {
    const words = row.quantity === 1 ? unit : `${row.quantity} x ${unit}`;
    return { ...NO_AMOUNT, name: row.name.trim(), words };
  }
  return { ...NO_AMOUNT, name, quantity: row.quantity, unit, size };
}

const digest = (...parts: unknown[]) =>
  createHash('sha256').update(JSON.stringify(parts)).digest('hex').slice(0, 16);

/**
 * What a tick is for: this food in this amount. Another amount is another part, so more of a food than was bought is
 * open again. `nth` tells two equal foods of one meal apart.
 */
export const partOf = (food: ShopFood, nth: number): string =>
  digest('food', food.name.toLowerCase(), food.quantity, food.unit, food.size, food.words, nth);

/** The whole meal: another meal in its place was never taken off. */
export const mealPart = (name: string): string => digest('meal', name.trim().toLowerCase());

export interface PlanPart {
  day: string;
  slot_id: string;
  part: string;
}

/** The id of a planned meal or of one of its foods. No row of ListItem has such an id: theirs are uuids. */
export const planId = (day: string, slot_id: string, part: string): string =>
  `plan.${day}.${part}.${slot_id}`;

export function readPlanId(id: string): PlanPart | null {
  const found = /^plan\.(\d{4}-\d{2}-\d{2})\.([0-9a-f]{16})\.(.+)$/.exec(id);
  if (!found || Number.isNaN(Date.parse(found[1]))) return null;
  return { day: found[1], part: found[2], slot_id: found[3] };
}
