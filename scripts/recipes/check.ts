/** RECIPES-LOAD-BE: names every recipe on which the file and the two checks do not agree. */
import { readTable, type WorkingTable } from './check-foods';
import type { LibraryRecipe } from './file';

export function faultsOfLibrary(
  _recipes: LibraryRecipe[],
  _table: WorkingTable = readTable(),
): string[] {
  return ['not checked yet'];
}
