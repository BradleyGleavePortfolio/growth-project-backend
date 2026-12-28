/**
 * RECIPES-LOAD-BE, check 1 of 2: a recipe worked out from the working table (prisma/data/library-recipes.foods.json).
 * There each ingredient line has its foods by their FoodData Central id with the grams that are eaten, and each food
 * says what it holds and what a normal store brand of it may hold. check-words.ts is the other check: it shares no
 * table, no figure and no sum with this one.
 */
import { canonicalAllergens } from '../../src/recipes/allergens';
import { NUMBERS, readJson, type Found, type LibraryRecipe, type Numbers } from './file';

export interface Line {
  food: string;
  /** Each food as [FDC id, grams eaten]. */
  usda: [number, number][];
  /** Why the grams eaten are fewer than the grams printed. */
  why?: string;
}
export interface WorkingTable {
  about: string;
  /** Calories, protein, carbs, fat and fiber in 100 g. */
  usda: Record<string, { name: string; per_100g: number[] }>;
  foods: Record<string, { contains: string[]; may_contain: string[] }>;
  recipes: Record<string, Line[]>;
}
export const readTable = (): WorkingTable => readJson('library-recipes.foods.json');

/** What the working table says for a recipe; a text when it cannot be worked out. */
export function fromFoods(r: LibraryRecipe, table: WorkingTable): Found | string {
  const lines = table.recipes[r.library_key];
  if (!lines) return 'not in the working table';
  if (lines.length !== r.ingredients.length) return 'another number of lines in the working table';
  const sum = NUMBERS.map(() => 0);
  const contains = new Set<string>();
  const may = new Set<string>();
  for (const [i, line] of lines.entries()) {
    const holds = table.foods[line.food];
    if (!holds || !r.ingredients[i].includes(line.food)) return `line ${i + 1} is another food`;
    holds.contains.forEach((code) => contains.add(code));
    holds.may_contain.forEach((code) => may.add(code));
    for (const [id, grams] of line.usda) {
      const food = table.usda[id];
      if (!food || !(grams > 0)) return `line ${i + 1} has no figures`;
      food.per_100g.forEach((per, n) => (sum[n] += (per * grams) / 100));
    }
  }
  contains.forEach((code) => may.delete(code));
  const serving = sum.map((n, at) => Number((n / r.servings + 1e-9).toFixed(at === 0 ? 0 : 1)));
  return {
    ...(Object.fromEntries(NUMBERS.map((k, n) => [k, serving[n]])) as Numbers),
    contains: canonicalAllergens([...contains]),
    may_contain: canonicalAllergens([...may]),
  };
}
