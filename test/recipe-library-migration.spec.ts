/**
 * RECIPES-BE points 1 to 4, and 6 in the table: static checks of the migration that makes room for the app's own recipes.
 *
 * The real-Postgres proof is CI: migration-dry-run.yml proves down and up, schema-parity.yml holds the chain
 * against schema.prisma, and rls/recipe-library-rls.spec.ts runs both files over real rows. These checks pin
 * what those cannot see cheaply: one bounded transaction, nothing touched beside what the order names, and
 * the function changed in its one line and put back word for word.
 */
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { ALLERGEN_CODES } from '../src/recipes/allergens';

const ROOT = join(__dirname, '..');
const MIGRATIONS = join(ROOT, 'prisma', 'migrations');
const dirs = readdirSync(MIGRATIONS)
  .filter((d) => /^\d{14}_/.test(d))
  .sort();
const DIR = dirs.find((d) => d.endsWith('_recipe_library')) ?? 'missing_recipe_library';
const read = (dir: string, file: string): string => {
  const path = join(MIGRATIONS, dir, file);
  return existsSync(path) ? readFileSync(path, 'utf8') : '';
};
const SQL = read(DIR, 'migration.sql');
const DOWN = read(DIR, 'down.sql');
const BEFORE = read('20270502011100_plan_swaps_revisions', 'migration.sql');

/** SQL without its `--` lines, so the words of the head comment never satisfy a check. */
const code = (sql: string) =>
  sql
    .split('\n')
    .filter((l) => !/^\s*--/.test(l))
    .join('\n')
    .trim();
/** From CREATE to the closing $$ of the function that guards a meal's links. */
const linksFunction = (sql: string) =>
  /CREATE OR REPLACE FUNCTION app\.meal_template_links_ok[\s\S]*?\n\$\$;/.exec(code(sql))?.[0] ??
  '';
const flat = (sql: string) => sql.replace(/\s+/g, ' ').trim();
const OWN_ONLY = 'WHERE r."id" = p_recipe AND r."created_by_id" = p_coach)';
const OWN_OR_LIBRARY =
  'WHERE r."id" = p_recipe AND (r."created_by_id" = p_coach OR r."library_key" IS NOT NULL))';

describe('points 1 and 4: the table learns a second kind of recipe', () => {
  it('4: the folder has a number of its own, newer than what stood on main', () => {
    expect(DIR > '20270502013900').toBe(true);
    expect(dirs.filter((d) => d.slice(0, 14) === DIR.slice(0, 14))).toEqual([DIR]);
  });

  it.each([
    ['migration.sql', SQL],
    ['down.sql', DOWN],
  ])('1: %s runs in one transaction with short limits', (_file, sql) => {
    const c = code(sql);
    expect(c.startsWith('BEGIN;')).toBe(true);
    expect(c.endsWith('COMMIT;')).toBe(true);
    expect(c.match(/\b(BEGIN|COMMIT);/g)).toHaveLength(2);
    expect(c).toContain("SET LOCAL lock_timeout = '5s';");
    expect(c).toContain("SET LOCAL statement_timeout = '30s';");
    // The function's own search_path is a part of it, not a setting of the session.
    expect(c.replace(linksFunction(sql), '')).not.toMatch(/^SET (?!LOCAL)/m);
  });

  it('1: it adds four columns, frees the creator and lets exactly one of the two keys stand', () => {
    const alters = (code(SQL).match(/ALTER TABLE[^;]*;/g) ?? []).map(flat).join(' ');
    for (const wanted of [
      'ADD COLUMN "library_key" TEXT',
      'ADD COLUMN "fiber" DOUBLE PRECISION',
      'ADD COLUMN "allergens_may_contain" TEXT[]',
      'ADD COLUMN "source_name" TEXT',
      'ALTER COLUMN "allergens_may_contain" SET NOT NULL',
      'ALTER COLUMN "created_by_id" DROP NOT NULL',
      'ADD CONSTRAINT "Recipe_creator_or_library" CHECK (("created_by_id" IS NULL) <> ("library_key" IS NULL))',
    ]) {
      expect(alters).toContain(wanted);
    }
    expect(new Set(alters.match(/ALTER TABLE "\w+"/g))).toEqual(new Set(['ALTER TABLE "Recipe"']));
    expect(code(SQL)).toContain(
      'CREATE UNIQUE INDEX "Recipe_library_key_key" ON "Recipe"("library_key");',
    );
  });

  it('6: a library recipe stands only as the allergen filter can judge it, by the same nine codes as the app', () => {
    const rule = /ADD CONSTRAINT "Recipe_library_allergens" CHECK \([\s\S]*?\)\);/.exec(code(SQL));
    const nine = ALLERGEN_CODES.map((c) => `'${c}'`).join(',');
    expect(flat(rule?.[0] ?? '')).toBe(
      'ADD CONSTRAINT "Recipe_library_allergens" CHECK ("library_key" IS NULL OR ( ' +
        '"allergens" IS NOT NULL AND "allergens_declared" AND "allergens_may_contain" <@ "allergens" ' +
        `AND "allergens" <@ ARRAY[${nine}]::text[]));`,
    );
    expect(ALLERGEN_CODES).toHaveLength(9);
  });

  it('1: it changes no row, no policy and no foreign key, and the head comment says why', () => {
    const c = code(SQL);
    expect(c).not.toMatch(
      /\b(INSERT|UPDATE|DELETE|TRUNCATE)\b|DROP (TABLE|COLUMN|CONSTRAINT)|FOREIGN KEY|POLICY|ROW LEVEL/,
    );
    expect(c).not.toBe('');
    const head = SQL.slice(0, SQL.indexOf('BEGIN;'));
    expect(head).toMatch(/row rules/i);
    expect(head).toMatch(/lock/i);
    expect(head).toContain('ON DELETE RESTRICT');
  });

  it('1: schema.prisma says the same, with onDelete: Restrict, so a deleted person never leaves a recipe behind', () => {
    const schema = readFileSync(join(ROOT, 'prisma', 'schema.prisma'), 'utf8');
    const start = schema.indexOf('\nmodel Recipe {');
    const model = flat(schema.slice(start, schema.indexOf('\n}', start)).replace(/\/\/.*$/gm, ''));
    for (const field of [
      'library_key String? @unique',
      'fiber Float?',
      'allergens_may_contain String[] @default([])',
      'source_name String?',
      'created_by_id String?',
      'created_by User? @relation("RecipeCreator", fields: [created_by_id], references: [id], onDelete: Restrict)',
    ]) {
      expect(model).toContain(field);
    }
  });
});

describe('point 2: the database asks the same question about a linked recipe', () => {
  it('2: the function is the one of main but for its last line: the own recipe or a library recipe', () => {
    expect(linksFunction(BEFORE)).toContain(OWN_ONLY);
    expect(linksFunction(SQL)).toBe(linksFunction(BEFORE).replace(OWN_ONLY, OWN_OR_LIBRARY));
    expect(linksFunction(SQL)).toContain(OWN_OR_LIBRARY);
  });

  it.each([
    ['migration.sql', SQL],
    ['down.sql', DOWN],
  ])('2: %s writes the comment, the REVOKE and the GRANT again', (_file, sql) => {
    const c = code(sql);
    const signature = 'app.meal_template_links_ok(text, text, text[], text)';
    expect(c).toContain(`COMMENT ON FUNCTION ${signature} IS`);
    expect(c).toContain(`REVOKE ALL ON FUNCTION ${signature} FROM PUBLIC;`);
    expect(c).toContain(`GRANT EXECUTE ON FUNCTION ${signature} TO authenticated, service_role;`);
  });

  it('2: the comment of the function names the library recipe', () => {
    expect(/COMMENT ON FUNCTION app\.meal_template_links_ok[^;]*;/.exec(code(SQL))?.[0]).toMatch(
      /library recipe/,
    );
  });
});

describe('point 3: the way back', () => {
  it('3: bookmarks, then recipes of the library, then the two CHECKs, the columns, NOT NULL and the old function', () => {
    const c = flat(code(DOWN));
    const steps = [
      'DELETE FROM "SavedRecipe"',
      'DELETE FROM "Recipe" WHERE "library_key" IS NOT NULL;',
      'DROP CONSTRAINT IF EXISTS "Recipe_library_allergens"',
      'DROP CONSTRAINT IF EXISTS "Recipe_creator_or_library"',
      'DROP COLUMN IF EXISTS "library_key"',
      'ALTER COLUMN "created_by_id" SET NOT NULL',
      'CREATE OR REPLACE FUNCTION app.meal_template_links_ok',
    ].map((step) => c.indexOf(step));
    expect(steps.every((at) => at > 0)).toBe(true);
    expect([...steps].sort((a, b) => a - b)).toEqual(steps);
    for (const column of ['fiber', 'allergens_may_contain', 'source_name']) {
      expect(c).toContain(`DROP COLUMN IF EXISTS "${column}"`);
    }
    // A person's recipe and its bookmarks are nobody's to delete here.
    expect(c.match(/DELETE FROM/g)).toHaveLength(2);
  });

  it('3: the old function and its comment come back word for word', () => {
    const comment = (sql: string) =>
      /COMMENT ON FUNCTION app\.meal_template_links_ok[^;]*;/.exec(code(sql))?.[0];
    expect(linksFunction(DOWN)).toBe(linksFunction(BEFORE));
    expect(comment(DOWN)).toBe(comment(BEFORE));
    expect(comment(DOWN)).toBeDefined();
  });
});
