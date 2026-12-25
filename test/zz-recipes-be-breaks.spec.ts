// Throwaway (never committed on the job's branch): each break once, and the named cases that turn red.
import { execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..');
const ACCESS = 'src/recipes/recipe-access.ts';
const GUIDE = 'src/prep-guide/prep-guide.service.ts';
const MEALS = 'src/real-meal-plans/real-meal-plans.service.ts';
const DIETS = 'src/recipes/diets.ts';
const SQL = 'prisma/migrations/20270502014000_recipe_library/migration.sql';
const DOWN = 'prisma/migrations/20270502014000_recipe_library/down.sql';
const LIB = 'test/recipe-library.spec.ts';
const PREP = 'test/prep-guide-suggestions.spec.ts';
const MIG = 'test/recipe-library-migration.spec.ts';

const BREAKS: Array<[name: string, file: string, from: string, to: string, spec: string]> = [
  ['5 branch gone', ACCESS, '  visible.push(library);\n', '', LIB],
  ['5 asked as an empty creator', ACCESS, "const library: Prisma.RecipeWhereInput = { library_key: { not: null } };", 'const library: Prisma.RecipeWhereInput = { created_by_id: null };', LIB],
  ['6 the NOT in the library branch', ACCESS, '  if (avoid.length > 0) library.NOT = { allergens: { hasSome: [...avoid] } };\n', '', LIB],
  ['6 may-contain left out of allergens (data)', 'test/utils/recipe-library-db.ts', 'allergens: [...contains, ...may],', 'allergens: contains,', LIB],
  ['7 the null in hiddenForAllergens', ACCESS, 'recipe.created_by_id === viewer.id) return false;', '(recipe.created_by_id ?? viewer.id) === viewer.id) return false;', LIB],
  ['7 the old sentence', ACCESS, 'because it lists an allergen', 'because its author lists an allergen', LIB],
  ['8 nulls first', 'src/recipes/recipes.service.ts', "[{ library_key: { sort: 'asc', nulls: 'first' } }, { created_at: 'desc' }]", "[{ library_key: 'asc' }, { created_at: 'desc' }]", LIB],
  ['9 saved_by', ACCESS, ', ...(recipe._count && { _count: { saved_by: 0 } })', '', LIB],
  ['9 is_public', ACCESS, '{ ...view, is_public: false, ', '{ ...view, ', LIB],
  ['10 the service refuses a library recipe', MEALS, 'where: { AND: [{ id: dto.recipe_id }, linkableRecipesWhere(coachId)] },', 'where: { id: dto.recipe_id, created_by_id: coachId },', LIB],
  ['10 the service takes any recipe', MEALS, 'where: { AND: [{ id: dto.recipe_id }, linkableRecipesWhere(coachId)] },', 'where: { id: dto.recipe_id },', LIB],
  ['10 the read of today', MEALS, '                linkableRecipesWhere(coachId),\n', '                { created_by_id: coachId },\n', LIB],
  ['11 the client allergy on the link', MEALS, 'visibleRecipesWhere(viewer, avoid),', 'visibleRecipesWhere(viewer),', LIB],
  ['12a bookmarks', GUIDE, 'if (saved.length > 0)', 'if (saved.length < 0)', PREP],
  ['12b persons only', GUIDE, 'AND: [{ library_key: null }, visible]', 'AND: [visible]', PREP],
  ['12c the week', GUIDE, 'const first = ((week % n) + n) % n;', 'const first = 0 * week;', PREP],
  ['12c apart', GUIDE, 'const apart = Math.floor(n / 3);', 'const apart = 1;', PREP],
  ['12c a week before 1970', GUIDE, '((week % n) + n) % n', 'week % n', PREP],
  ['12c no date', GUIDE, ' / WEEK_MS) || 0;', ' / WEEK_MS);', PREP],
  ['13 no diet at all', GUIDE, '          ...dietRecipesWhere(profile),\n', '', PREP],
  ['13 the strictest first', DIETS, "['vegan', 'vegetarian', 'pescatarian']", "['pescatarian', 'vegetarian', 'vegan']", PREP],
  ['13 shellfish for kosher', DIETS, 'if (has(KOSHER))', 'if (has([]))', PREP],
  ['13 the pattern', DIETS, ', profile?.dietary_pattern]', ']', PREP],
  ['13 the fold', DIETS, '[fold(word)]', '[word]', PREP],
  ['1 onDelete', 'prisma/schema.prisma', 'references: [id], onDelete: Restrict)\n  saved_by ', 'references: [id])\n  saved_by ', MIG],
  ['1 the CHECK', SQL, 'CHECK (("created_by_id" IS NULL) <> ("library_key" IS NULL))', 'CHECK (("created_by_id" IS NULL) OR ("library_key" IS NULL))', MIG],
  ['2 the function in the database', SQL, '(r."created_by_id" = p_coach OR r."library_key" IS NOT NULL)', 'r."created_by_id" = p_coach', MIG],
  ['3 the bookmarks in down.sql', DOWN, 'DELETE FROM "SavedRecipe"', 'SELECT 1; -- "SavedRecipe"', MIG],
];

describe('breaks', () => {
  it.each(BREAKS)('%s', (name, file, from, to, spec) => {
    const path = join(ROOT, file);
    const whole = readFileSync(path, 'utf8');
    expect(whole.split(from)).toHaveLength(2);
    writeFileSync(path, whole.replace(from, () => to));
    let out = '';
    try {
      out = execFileSync('npx', ['jest', '--ci', '--runInBand', '--json', '--silent', spec], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1e9 });
    } catch (e) {
      out = String((e as { stdout: string }).stdout);
    } finally {
      writeFileSync(path, whole);
    }
    const res = JSON.parse(out.slice(out.indexOf('{"num')));
    const red = res.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
    process.stdout.write(`BREAK ${name} | red ${res.numFailedTests} of ${res.numTotalTests} | ${red.slice(0, 4).join(' ;; ')}\n`);
    expect(res.numFailedTests).toBeGreaterThan(0);
  }, 120000);
});
