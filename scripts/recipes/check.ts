/**
 * RECIPES-LOAD-BE: are the recipes of the app right? Reads the file, works every recipe out twice (check-foods.ts and
 * check-words.ts) and names each one on which the file and the two checks do not agree. Opens no database.
 *
 *   npx ts-node --transpile-only scripts/recipes/check.ts
 *
 * Exit codes: 0 all agree, 1 something is named. The loader asks the same question first and refuses on any answer.
 */
import { fromFoods, readTable, type WorkingTable } from './check-foods';
import { fromWords, usdaByName } from './check-words';
import { faultsOfFile, NUMBERS, readLibrary, type LibraryRecipe } from './file';

/**
 * How far the second check may be from the file, in calories and grams a serving. The file is rounded, USDA's file of
 * the food search is rounded, and a bag of mixed vegetables is another mix in each check.
 */
export const APART = { calories: 7, protein: 0.5, carbs: 1.5, fat: 0.7, fiber: 0.7 } as const;

/** Every reason why the file is not right, a line each; none when it may be loaded. */
export function faultsOfLibrary(
  recipes: LibraryRecipe[],
  table: WorkingTable = readTable(),
): string[] {
  const faults = faultsOfFile(recipes);
  if (faults.length > 0) return faults;
  const usda = usdaByName();
  for (const r of recipes) {
    const checks = [
      { check: 1, found: fromFoods(r, table), apart: (): number => 0 },
      { check: 2, found: fromWords(r, usda), apart: (k: keyof typeof APART): number => APART[k] },
    ];
    for (const { check, found, apart } of checks) {
      const no = (why: string) => void faults.push(`${r.library_key}: check ${check}, ${why}`);
      if (typeof found === 'string') {
        no(found);
        continue;
      }
      for (const k of NUMBERS) {
        if (Math.abs(found[k] - r[k]) > apart(k)) no(`${k} ${r[k]} or ${found[k].toFixed(1)}`);
      }
      for (const k of ['contains', 'may_contain'] as const) {
        if (found[k].join() !== r[k].join())
          no(`${k} ${r[k].join(' ') || 'nothing'} or ${found[k].join(' ') || 'nothing'}`);
      }
    }
  }
  const known = new Set(recipes.map((r) => r.library_key));
  for (const key of Object.keys(table.recipes)) {
    if (!known.has(key)) faults.push(`${key}: in the working table and not in the file`);
  }
  return faults;
}

if (require.main === module) {
  const recipes = readLibrary();
  const faults = faultsOfLibrary(recipes);
  for (const fault of faults) process.stdout.write(`[recipes] ${fault}\n`);
  process.stdout.write(`[recipes] ${recipes.length} recipes, ${faults.length} not agreed\n`);
  process.exitCode = faults.length === 0 ? 0 : 1;
}
