/**
 * RECIPES-LOAD-BE: the recipes of the app as they lie in prisma/data/library-recipes.json, and what every one of
 * them must look like. Numbers are for ONE serving. Nothing is filled in or put right here: a recipe that breaks a
 * rule is named, with the rule.
 */
import { existsSync, readFileSync } from 'fs';
import { join } from 'path';
import { canonicalAllergens, type AllergenCode } from '../../src/recipes/allergens';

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
  /** The book and its page; both null on a recipe of our own (library-recipes.sources.md lists those). */
  source_name: string | null;
  source_page: number | null;
}

/** What one of the two checks finds for a recipe, from its own table. */
export interface Found extends Numbers {
  contains: AllergenCode[];
  may_contain: AllergenCode[];
}

/** A data file that is missing or cut off. Its words are ours and may be printed. */
export class BrokenFile extends Error {}

/** What `parse` makes of a data file. One that cannot be read is named: the database is not to blame for it. */
export function readData<T>(name: string, parse: (file: Buffer) => T): T {
  const path = join(DATA, name);
  if (!existsSync(path)) throw new BrokenFile(`the file ${name} is missing`);
  try {
    return parse(readFileSync(path));
  } catch {
    throw new BrokenFile(`the file ${name} is cut off or damaged`);
  }
}
export const readJson = <T>(name: string): T =>
  readData(name, (file) => JSON.parse(file.toString('utf8')) as T);
export const readLibrary = (): LibraryRecipe[] => readJson('library-recipes.json');

const KEY = /^tgp\/[a-z0-9]+(?:-[a-z0-9]+)*$/;
const FIELDS =
  'library_key title description meal prep_time_min cook_time_min servings calories protein carbs fat fiber ' +
  'ingredients instructions tags contains may_contain source_name source_page';

const isText = (v: unknown): boolean => typeof v === 'string' && v !== '' && v === v.trim();
const isTexts = (v: unknown): v is string[] => Array.isArray(v) && v.length > 0 && v.every(isText);
const isWhole = (v: unknown, least: number): boolean => Number.isInteger(v) && Number(v) >= least;

/** Why this entry cannot be taken; none when it is well formed. */
function faultsOf(r: LibraryRecipe): string[] {
  const no: string[] = [];
  const must = (ok: boolean, why: string) => void (ok || no.push(why));
  must(Object.keys(r).sort().join(' ') === FIELDS.split(' ').sort().join(' '), 'its fields');
  must(typeof r.library_key === 'string' && KEY.test(r.library_key), 'library_key');
  for (const k of ['title', 'description'] as const) must(isText(r[k]), k);
  must(MEALS.includes(r.meal), 'meal');
  for (const k of ['prep_time_min', 'cook_time_min'] as const) must(isWhole(r[k], 0), k);
  must(isWhole(r.servings, 1), 'servings');
  const own = r.source_name === null && r.source_page === null;
  must(own || isText(r.source_name), 'source_name');
  must(own || isWhole(r.source_page, 1), 'source_page');
  for (const k of NUMBERS) must(Number.isFinite(r[k]) && r[k] >= 0, k);
  must(r.calories > 0, 'calories');
  must(isTexts(r.ingredients), 'ingredients');
  must(
    isTexts(r.instructions) && r.instructions.length >= 3 && r.instructions.length <= 7,
    'steps',
  );
  must(isTexts(r.tags) && new Set(r.tags).size === r.tags.length, 'tags');
  must(isTexts(r.tags) && MEALS.filter((m) => r.tags.includes(m)).join() === r.meal, 'meal tag');
  // Only the nine codes, each once over both lists, in the one order.
  for (const k of ['contains', 'may_contain'] as const) {
    must(Array.isArray(r[k]) && r[k].join() === canonicalAllergens(r[k]).join(), k);
  }
  const both = [r.contains, r.may_contain].flat();
  must(new Set(both).size === both.length, 'an allergen in both lists');
  return no;
}

/** Every fault of the file, a line each, named by the key of the recipe (or its place, where it has none). */
export function faultsOfFile(recipes: LibraryRecipe[]): string[] {
  if (!Array.isArray(recipes) || recipes.length === 0) return ['the file holds no recipes'];
  const seen = new Set<string>();
  return recipes.flatMap((r, i) => {
    if (typeof r !== 'object' || r === null) return [`recipe ${i + 1}: not a recipe`];
    const name = isText(r.library_key) ? r.library_key : `recipe ${i + 1}`;
    const faults = faultsOf(r).map((why) => `${name}: ${why}`);
    for (const id of [`key ${r.library_key}`, `title ${r.title}`].map((s) => s.toLowerCase())) {
      if (seen.has(id)) faults.push(`${name}: a second ${id.split(' ')[0]}`);
      seen.add(id);
    }
    return faults;
  });
}
