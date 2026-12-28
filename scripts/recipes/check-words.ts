/** RECIPES-LOAD-BE, check 2 of 2: the same recipe worked out once more from the lines a person reads. */
import type { Found, LibraryRecipe } from './file';

/** USDA's figures by the name of the food, as the food search has them. */
export function usdaByName(): Map<string, number[]> {
  return new Map();
}

/** What the printed lines say for a recipe; a text when a line cannot be read. */
export function fromWords(_r: LibraryRecipe, _usda: Map<string, number[]>): Found | string {
  return 'not worked out yet';
}
