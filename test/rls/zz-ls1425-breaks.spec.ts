/** Throwaway (LS lens, round 1): undo each part of the change alone and read which named case turns red. Never merge. */
import { spawnSync, execFileSync } from 'child_process';
import { readFileSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const LIB = 'test/recipe-library.spec.ts';
const PREP = 'test/prep-guide-suggestions.spec.ts';
const MIG = 'test/recipe-library-migration.spec.ts';
const LIVE = 'test/rls/recipe-library-rls.spec.ts';
const ACCESS = 'src/recipes/recipe-access.ts';
const GUIDE = 'src/prep-guide/prep-guide.service.ts';
const MEALS = 'src/real-meal-plans/real-meal-plans.service.ts';
const UP = 'prisma/migrations/20270502014000_recipe_library/migration.sql';

function jest(config: string, specs: string[], env: NodeJS.ProcessEnv = {}): string[] {
  const out = `/tmp/ls1425-${Math.random().toString(36).slice(2)}.json`;
  spawnSync(
    'npx',
    ['jest', '--config', config, '--ci', '--runInBand', '--testTimeout=60000', '--json', `--outputFile=${out}`, ...specs],
    { cwd: ROOT, env: { ...process.env, ...env }, encoding: 'utf8' },
  );
  const r = JSON.parse(readFileSync(out, 'utf8')) as {
    numTotalTests: number;
    testResults: Array<{ message: string; assertionResults: Array<{ status: string; title: string }> }>;
  };
  const red = r.testResults.flatMap((f) =>
    f.assertionResults.filter((a) => a.status === 'failed').map((a) => a.title.slice(0, 110)),
  );
  if (r.numTotalTests === 0) red.push(`NOTHING RAN: ${r.testResults.map((t) => t.message.slice(0, 200)).join('|')}`);
  return red;
}
const say = (name: string, red: string[]) =>
  process.stdout.write(`\n\u25cf BREAK ${name}: ${red.length} red${red.slice(0, 4).map((t) => ` | ${t}`).join('')}\n`);

const BREAKS: Array<[name: string, file: string, from: string, to: string, specs: string[]]> = [
  ['01 library branch without the allergen NOT', ACCESS, `if (avoid.length > 0) library.NOT = { allergens: { hasSome: [...avoid] } };`, '', [LIB, PREP]],
  ['02 library asked as "no creator"', ACCESS, `const library: Prisma.RecipeWhereInput = { library_key: { not: null } };`, `const library: Prisma.RecipeWhereInput = { created_by_id: null };`, [LIB]],
  ['03 a null creator counts as the own recipe', ACCESS, `recipe.created_by_id === viewer.id) return false;`, `recipe.created_by_id === null || recipe.created_by_id === viewer.id) return false;`, [LIB]],
  ['04 saved_by of a library recipe is told', ACCESS, `...(recipe._count && { _count: { saved_by: 0 } })`, '', [LIB]],
  ['05 a coach may link any recipe', ACCESS, `return { OR: [{ created_by_id: coachId }, { library_key: { not: null } }] };`, `return {};`, [LIB]],
  ['06 the day forgets the allergens', MEALS, `visibleRecipesWhere(viewer, avoid),`, `visibleRecipesWhere(viewer),`, [LIB]],
  ['07 the guide takes a bookmark without asking who may see it', GUIDE, `where: { user_id: viewer.id, recipe: visible },`, `where: { user_id: viewer.id, recipe: {} },`, [PREP]],
  ['08 the guide forgets the viewer allergens', GUIDE, `visibleRecipesWhere(viewer, await loadViewerAllergens(this.prisma, viewer.id));`, `visibleRecipesWhere(viewer);`, [LIB, PREP]],
  ['09 the suggestions forget the diet', GUIDE, `...dietRecipesWhere(profile),`, '', [PREP]],
  ['10 the CHECK is gone from the file', UP, `  ALTER COLUMN "created_by_id" DROP NOT NULL,\n  ADD CONSTRAINT "Recipe_creator_or_library" CHECK (("created_by_id" IS NULL) <> ("library_key" IS NULL));`, `  ALTER COLUMN "created_by_id" DROP NOT NULL;`, [MIG]],
  ['11 the function as on main', UP, `(r."created_by_id" = p_coach OR r."library_key" IS NOT NULL)`, `r."created_by_id" = p_coach`, [MIG]],
  ['12 the schema loses onDelete: Restrict', 'prisma/schema.prisma', `references: [id], onDelete: Restrict)\n  saved_by      SavedRecipe[]`, `references: [id])\n  saved_by      SavedRecipe[]`, [MIG]],
  ['13 the list without nulls first', 'src/recipes/recipes.service.ts', `{ library_key: { sort: 'asc', nulls: 'first' } }`, `{ library_key: 'asc' }`, [LIB]],
];

describe('each part undone alone, plain suites', () => {
  it('0: whole: nothing red', () => {
    const red = jest('jest.config.js', [LIB, PREP, MIG]);
    say('00 none (whole)', red);
    expect(red).toEqual([]);
  }, 240000);
  it.each(BREAKS)('%s', (name, file, from, to, specs) => {
    const path = join(ROOT, file);
    const whole = readFileSync(path, 'utf8');
    expect(whole.split(from)).toHaveLength(2);
    let red: string[] = [];
    try {
      writeFileSync(path, whole.replace(from, () => to));
      red = jest('jest.config.js', specs);
    } finally {
      writeFileSync(path, whole);
    }
    say(name, red);
    expect(red.length).toBeGreaterThan(0);
  }, 240000);
});

describe('the database alone undone, the live suite over a copy of the chain', () => {
  const base = new URL(process.env.TEST_DATABASE_URL ?? 'postgresql://localhost/none');
  const at = (db: string, limit = false) => {
    const u = new URL(base.toString());
    u.pathname = `/${db}`;
    u.search = limit ? 'connection_limit=1' : '';
    return u.toString();
  };
  const psql = (db: string, sql: string) =>
    execFileSync('psql', [at(db), '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', sql], { encoding: 'utf8' });
  const body = (last: string) => {
    const sql = readFileSync(join(ROOT, UP), 'utf8');
    const fn = /CREATE OR REPLACE FUNCTION app\.meal_template_links_ok[\s\S]*?\n\$\$;/.exec(sql)?.[0] ?? '';
    return fn.replace(`(r."created_by_id" = p_coach OR r."library_key" IS NOT NULL)`, last);
  };
  it.each<[string, string]>([
    ['20 live, whole', 'SELECT 1'],
    ['21 live, no CHECK', 'ALTER TABLE "Recipe" DROP CONSTRAINT "Recipe_creator_or_library"'],
    ['22 live, the function as on main', body('r."created_by_id" = p_coach')],
    ['23 live, the function lets every recipe through', body('true')],
    ['24 live, anon may ask the function', 'GRANT EXECUTE ON FUNCTION app.meal_template_links_ok(text, text, text[], text) TO anon'],
    ['25 live, library_key not unique', 'DROP INDEX "Recipe_library_key_key"'],
    ['26 live, a creator that empties on delete', 'ALTER TABLE "Recipe" DROP CONSTRAINT "Recipe_created_by_id_fkey", ADD CONSTRAINT "Recipe_created_by_id_fkey" FOREIGN KEY ("created_by_id") REFERENCES "User"("id") ON DELETE SET NULL ON UPDATE CASCADE'],
  ])('%s', (name, sql) => {
    const db = `ls1425_${name.slice(0, 2)}`;
    psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    psql('postgres', `CREATE DATABASE ${db} TEMPLATE rls_replay`);
    psql(db, sql);
    const red = jest('jest.rls.config.js', [LIVE], { CI: 'true', TEST_DATABASE_URL: at(db, true) });
    say(name, red);
    psql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`);
    if (name.startsWith('20')) expect(red).toEqual([]);
    else expect(red.length).toBeGreaterThan(0);
  }, 240000);
});
