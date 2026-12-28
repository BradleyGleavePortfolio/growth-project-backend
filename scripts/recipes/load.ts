/** RECIPES-LOAD-BE: puts the recipes of the app into the table "Recipe". Nothing is loaded yet. */
import { PrismaClient } from '@prisma/client';
import { canonicalAllergens } from '../../src/recipes/allergens';
import { readLibrary, type LibraryRecipe } from './file';

/** What the loader writes; every other column of a row stays as it is. */
export function rowOf(r: LibraryRecipe) {
  return {
    library_key: r.library_key,
    title: r.title,
    description: r.description,
    prep_time_min: r.prep_time_min,
    cook_time_min: r.cook_time_min,
    servings: r.servings,
    calories: r.calories,
    protein: r.protein,
    carbs: r.carbs,
    fat: r.fat,
    fiber: r.fiber,
    ingredients: r.ingredients,
    instructions: r.instructions,
    tags: r.tags,
    // The app hides a recipe by this one list, so it holds what a store brand may hold too.
    allergens: canonicalAllergens([...r.contains, ...r.may_contain]) as string[],
    allergens_declared: true,
    allergens_may_contain: r.may_contain as string[],
    is_public: false,
    source_name: r.source_name,
  };
}

export async function main(
  _args: string[],
  _with: {
    log?: (line: string) => void;
    read?: typeof readLibrary;
    connect?: (url: string) => PrismaClient;
  } = {},
): Promise<0 | 1 | 2> {
  return 0;
}
