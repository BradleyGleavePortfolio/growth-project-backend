/**
 * RECIPES-LOAD-BE, check 1 of 2: a recipe worked out from the working table (prisma/data/library-recipes.foods.json).
 * There each ingredient line has its foods by their FoodData Central id with the grams that are eaten, and each food
 * says what it holds and what a normal store brand of it may hold. check-words.ts is the other check: it shares no
 * table, no figure and no sum with this one.
 */
import { readJson, type Found, type LibraryRecipe } from './file';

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
export function fromFoods(_r: LibraryRecipe, _table: WorkingTable): Found | string {
  return 'not worked out yet';
}
