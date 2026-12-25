// Throwaway, LO lens round 1: parts of the change undone, each alone, on a database copy of its own; and the way down against the chain without it.
import { execFileSync } from 'child_process';
import { readFileSync, renameSync, writeFileSync } from 'fs';
import { join } from 'path';

const ROOT = join(__dirname, '..', '..');
const DIR = 'prisma/migrations/20270502014000_recipe_library';
const ACCESS = 'src/recipes/recipe-access.ts';
const RECIPES = 'src/recipes/recipes.service.ts';
const GUIDE = 'src/prep-guide/prep-guide.service.ts';
const MEALS = 'src/real-meal-plans/real-meal-plans.service.ts';
const DIETS = 'src/recipes/diets.ts';
const PLAIN = ['test/recipe-library.spec.ts', 'test/prep-guide-suggestions.spec.ts', 'test/recipe-library-migration.spec.ts'];
const LIVE = 'test/rls/recipe-library-rls.spec.ts';
const base = new URL(process.env.TEST_DATABASE_URL as string);
const urlOf = (db: string) => { const u = new URL(base); u.pathname = `/${db}`; u.search = ''; return u.toString(); };
const sql = (db: string, ...cs: string[]) => execFileSync('psql', [urlOf(db), '-XAtq', '-v', 'ON_ERROR_STOP=1', ...cs.flatMap((c) => ['-c', c])], { encoding: 'utf8' });
const say = (s: string) => process.stdout.write(`${s}\n`);

function jestRun(specs: string[], db: string | null) {
  const env = { ...process.env, CI: 'true', ...(db ? { TEST_DATABASE_URL: `${urlOf(db)}?connection_limit=1` } : {}) };
  let out = '';
  try {
    out = execFileSync('npx', ['jest', ...(db ? ['--config', 'jest.rls.config.js'] : []), '--ci', '--runInBand', '--json', '--silent', '--testTimeout=60000', ...specs], { cwd: ROOT, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 1e9, env });
  } catch (e) { out = String((e as { stdout: string }).stdout); }
  const res = JSON.parse(out.slice(out.indexOf('{"num')));
  const red: string[] = res.testResults.flatMap((t: any) => t.assertionResults.filter((a: any) => a.status === 'failed').map((a: any) => a.title));
  const broke = res.testResults.filter((t: any) => t.status === 'failed' && t.assertionResults.length === 0).length;
  return { red, total: res.numTotalTests as number, broke };
}
const copy = (n: number) => { const db = `rls_lo_break_${n}`; sql('postgres', `DROP DATABASE IF EXISTS ${db} WITH (FORCE)`, `CREATE DATABASE ${db} TEMPLATE rls_replay`); return db; };

const CODE: Array<[string, string, string, string]> = [
  ['the allergen rule of the library branch', ACCESS, '  if (avoid.length > 0) library.NOT = { allergens: { hasSome: [...avoid] } };\n', ''],
  ['a recipe without a creator read as the own one', ACCESS, 'recipe.created_by_id === viewer.id) return false;', 'recipe.created_by_id === viewer.id || recipe.created_by_id === null) return false;'],
  ['the library branch lets every row through', ACCESS, 'const library: Prisma.RecipeWhereInput = { library_key: { not: null } };', 'const library: Prisma.RecipeWhereInput = {};'],
  ['a coach may link what another coach shares', ACCESS, 'return { OR: [{ created_by_id: coachId }, { library_key: { not: null } }] };', 'return { OR: [{ created_by_id: coachId }, { library_key: { not: null } }, { is_public: true }] };'],
  ['the saved list without the allergens', RECIPES, 'recipe: visibleRecipesWhere(viewer, avoid) },', 'recipe: visibleRecipesWhere(viewer) },'],
  ['the suggestions without the allergens', GUIDE, '          visible,\n          ...dietRecipesWhere(profile),\n', '          ...dietRecipesWhere(profile),\n'],
  ['the bookmarks of the guide without the rule', GUIDE, 'where: { user_id: viewer.id, recipe: visible },', 'where: { user_id: viewer.id },'],
  ['the day without the allergens', MEALS, 'visibleRecipesWhere(viewer, avoid),', 'visibleRecipesWhere(viewer),'],
  ['pork for halal', DIETS, "if (has(NO_PORK)) fits.push({ NOT: { tags: { has: 'has-pork' } } });", ''],
  ['down.sql leaves the creator optional', `${DIR}/down.sql`, 'ALTER TABLE "Recipe" ALTER COLUMN "created_by_id" SET NOT NULL;', ''],
];
const OLD_FN = () => {
  const m = /CREATE OR REPLACE FUNCTION app\.meal_template_links_ok[\s\S]*?\n\$\$;/.exec(readFileSync(join(ROOT, 'prisma/migrations/20270502011100_plan_swaps_revisions/migration.sql'), 'utf8'));
  return (m as RegExpExecArray)[0];
};
const DB: Array<[string, () => string]> = [
  ['the CHECK gone', () => 'ALTER TABLE "Recipe" DROP CONSTRAINT "Recipe_creator_or_library"'],
  ['the function as before', OLD_FN],
  ['the function lets every recipe through', () => OLD_FN().replace('r."created_by_id" = p_coach)', 'true)')],
  ['one key may stand twice', () => 'DROP INDEX "Recipe_library_key_key"'],
];

describe('LO breaks', () => {
  it('nothing undone: all green', () => {
    const a = jestRun(PLAIN, null); const b = jestRun([LIVE], copy(0));
    say(`LOBREAK none | plain ${a.red.length} red of ${a.total} | live ${b.red.length} red of ${b.total}`);
    expect([a.red, b.red, a.broke + b.broke]).toEqual([[], [], 0]);
  }, 240000);

  it.each(CODE.map((c, i) => [c[0], i] as const))('code: %s', (_n, i) => {
    const [name, file, from, to] = CODE[i];
    const path = join(ROOT, file); const whole = readFileSync(path, 'utf8');
    expect(whole.split(from)).toHaveLength(2);
    writeFileSync(path, whole.replace(from, () => to));
    try {
      const a = jestRun(PLAIN, null); const b = jestRun([LIVE], copy(1 + i));
      say(`LOBREAK ${name} | plain ${a.red.length} red of ${a.total} (did not compile ${a.broke}): ${a.red.slice(0, 2).join(' ;; ')} | live ${b.red.length} red of ${b.total} (${b.broke}): ${b.red.slice(0, 3).join(' ;; ')}`);
      expect(a.red.length + b.red.length).toBeGreaterThan(0);
    } finally { writeFileSync(path, whole); }
  }, 240000);

  it.each(DB.map((c, i) => [c[0], i] as const))('database: %s', (_n, i) => {
    const db = copy(50 + i);
    sql(db, DB[i][1]());
    const b = jestRun([LIVE], db);
    say(`LOBREAK database ${DB[i][0]} | live ${b.red.length} red of ${b.total} (${b.broke}): ${b.red.slice(0, 4).join(' ;; ')}`);
    expect(b.red.length).toBeGreaterThan(0);
  }, 240000);

  it('the way down is the schema of the chain without this folder, rights and comments too, with rows in the table', () => {
    const away = join(ROOT, '..', 'lo-folder-away');
    renameSync(join(ROOT, DIR), away);
    try { execFileSync('bash', ['scripts/ci/replay-migrations.sh', 'rls_lo_before'], { cwd: ROOT, encoding: 'utf8', env: { ...process.env, RLS_ADMIN_DATABASE_URL: urlOf('postgres') } }); } finally { renameSync(away, join(ROOT, DIR)); }
    const db = copy(90);
    sql(db, `INSERT INTO "User" ("id","supabase_id","email","name","role") VALUES ('u1','u1','lo-u1@example.com','Sam','coach')`,
      `INSERT INTO "Recipe" ("id","title","prep_time_min","cook_time_min","servings","calories","protein","carbs","fat","created_by_id","updated_at") VALUES ('p1','P',1,1,1,1,1,1,1,'u1',now())`,
      `INSERT INTO "Recipe" ("id","title","prep_time_min","cook_time_min","servings","calories","protein","carbs","fat","library_key","updated_at") VALUES ('l1','L',1,1,1,1,1,1,1,'tgp/l',now())`,
      `INSERT INTO "SavedRecipe" ("id","user_id","recipe_id") VALUES ('s1','u1','p1'),('s2','u1','l1')`);
    execFileSync('psql', [urlOf(db), '-XAtq', '-v', 'ON_ERROR_STOP=1', '-f', join(ROOT, DIR, 'down.sql')], { encoding: 'utf8' });
    const dump = (d: string) => execFileSync('pg_dump', ['--schema-only', '--no-owner', urlOf(d)], { encoding: 'utf8', maxBuffer: 1e9 }).split('\n').filter((l) => !/^\\(un)?restrict /.test(l) && !/^-- Dumped/.test(l));
    const [was, now] = [dump('rls_lo_before'), dump(db)];
    const [A, B] = [new Set(was), new Set(now)];
    say(`LODOWN lines before ${was.length}, after down ${now.length}, same text ${was.join('\n') === now.join('\n')}`);
    was.filter((l) => !B.has(l)).slice(0, 20).forEach((l) => say(`LODOWN only before: ${l}`));
    now.filter((l) => !A.has(l)).slice(0, 20).forEach((l) => say(`LODOWN only after down: ${l}`));
    say(`LODOWN rows left ${sql(db, `SELECT (SELECT string_agg("id", ',') FROM "Recipe") || ' ' || (SELECT string_agg("id", ',') FROM "SavedRecipe")`).trim()}`);
    expect(was.length).toBeGreaterThan(1000);
  }, 600000);
});
