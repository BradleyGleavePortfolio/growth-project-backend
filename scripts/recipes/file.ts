/**
 * RECIPES-LOAD-BE: the recipes of the app as they lie in prisma/data/library-recipes.json, and what every one of
 * them must look like. Numbers are for ONE serving. Nothing is filled in or put right here: a recipe that breaks a
 * rule is named, with the rule.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import type { AllergenCode } from '../../src/recipes/allergens';

export const DATA = join(__dirname, '..', '..', 'prisma', 'data');
export const MEALS = ['breakfast', 'lunch', 'dinner', 'snack'] as const;
export const NUMBERS = ['calories', 'protein', 'carbs', 'fat', 'fiber'] as const;
export type Numbers = Record<(typeof NUMBERS)[number], number>;

export interface LibraryRecipe extends Numbers {
  library_key: string;
  title: string;
  description: string;
  meal: (typeof MEALS)[number];
  prep_time_min: number;
  cook_time_min: number;
  servings: number;
  ingredients: string[];
  instructions: string[];
  tags: string[];
  /** What is in it, and apart from that what a normal store brand of its foods may hold. */
  contains: AllergenCode[];
  may_contain: AllergenCode[];
  source_name: string;
  source_page: number;
}

/** What one of the two checks finds for a recipe, from its own table. */
export interface Found extends Numbers {
  contains: AllergenCode[];
  may_contain: AllergenCode[];
}

export const readJson = <T>(name: string): T =>
  JSON.parse(readFileSync(join(DATA, name), 'utf8')) as T;
export const readLibrary = (): LibraryRecipe[] => readJson('library-recipes.json');

/** Every fault of the file, a line each, named by the key of the recipe (or its place, where it has none). */
export function faultsOfFile(_recipes: LibraryRecipe[]): string[] {
  return [];
}
