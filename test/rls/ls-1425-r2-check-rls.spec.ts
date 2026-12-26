import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Client } from 'pg';
import { PrismaService } from '../../src/prisma.service';
import { ALLERGEN_CODES } from '../../src/recipes/allergens';
import type { RecipeViewer } from '../../src/recipes/recipe-access';
import { RecipesService } from '../../src/recipes/recipes.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const DIR = join(__dirname, '..', '..', 'prisma', 'migrations', '20270502014000_recipe_library');
type List = Array<string | null> | null;
type Shape = { a: List; m: List; d: boolean | null };
const NINE = [...ALLERGEN_CODES];
const RULE = 'Recipe_library_allergens';

/** Every shape the table must refuse on a library recipe, and by which rule. */
const BAD: Array<[string, Shape, string]> = [
  ['nuts only under may contain', { a: [], m: ['peanuts', 'tree_nuts'], d: true }, RULE],
  ['one of two may-contain codes missing', { a: ['soy'], m: ['soy', 'peanuts'], d: true }, RULE],
  ['an unknown code', { a: ['nuts'], m: [], d: true }, RULE],
  ['an unknown code beside a known one', { a: ['gluten', 'Tree Nuts'], m: [], d: true }, RULE],
  ['an unknown code in both lists', { a: ['nuts'], m: ['nuts'], d: true }, RULE],
  ['a code in capitals', { a: ['PEANUTS'], m: [], d: true }, RULE],
  ['a code with one capital', { a: ['Peanuts'], m: [], d: true }, RULE],
  ['may contain in capitals, the list in small', { a: ['peanuts'], m: ['PEANUTS'], d: true }, RULE],
  ['a code with a space before it', { a: [' peanuts'], m: [], d: true }, RULE],
  ['a code with a hyphen', { a: ['tree-nuts'], m: [], d: true }, RULE],
  ['two codes in one word', { a: ['peanuts,soy'], m: [], d: true }, RULE],
  ['an empty word', { a: [''], m: [], d: true }, RULE],
  ['an empty word under may contain', { a: [], m: [''], d: true }, RULE],
  ['not declared, empty', { a: [], m: [], d: false }, RULE],
  ['not declared, rightly filled', { a: ['soy'], m: ['soy'], d: false }, RULE],
  ['no list', { a: null, m: [], d: true }, RULE],
  ['no list, may contain filled', { a: null, m: ['peanuts'], d: true }, RULE],
  ['no list, not declared', { a: null, m: [], d: false }, RULE],
  ['only a NULL in the list', { a: [null], m: [], d: true }, RULE],
  ['a NULL beside a code', { a: ['soy', null], m: [], d: true }, RULE],
  ['a NULL under may contain', { a: ['soy'], m: [null], d: true }, RULE],
  ['a NULL in both lists', { a: ['soy', null], m: ['soy', null], d: true }, RULE],
  ['no may-contain list', { a: ['soy'], m: null, d: true }, 'not-null'],
  ['declared is NULL', { a: ['soy'], m: [], d: null }, 'not-null'],
];
const GOOD: Array<[string, Shape]> = [
  ['an empty list, declared', { a: [], m: [], d: true }],
  ['a code, nothing under may contain', { a: ['soy'], m: [], d: true }],
  ['a code in both lists', { a: ['soy'], m: ['soy'], d: true }],
  ['a code twice', { a: ['soy', 'soy'], m: ['soy'], d: true }],
  ['a may-contain code twice', { a: ['soy'], m: ['soy', 'soy'], d: true }],
  ['all nine in both, other order', { a: NINE, m: [...NINE].reverse(), d: true }],
];

describe('LS round 2: the CHECK of the table', () => {
  const db = new Client({ connectionString: DB_URL });
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const service = new RecipesService(prisma);
  let sam: RecipeViewer;
  let ana: RecipeViewer;
  const person = async (role: 'coach' | 'student', coach_id: string | null) => {
    const id = randomUUID();
    const email = `ls2-${id}@example.com`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name: 'Pat', role, coach_id } });
    return { id, role, coach_id } as RecipeViewer;
  };
  /** 'taken', the name of the rule that refuses, or 'not-null'. */
  const answer = (q: Promise<unknown>): Promise<string> =>
    q.then(
      () => 'taken',
      (e: { code?: string; constraint?: string }) =>
        e.code === '23514' ? String(e.constraint) : e.code === '23502' ? 'not-null' : `odd ${e}`,
    );
  const add = (by: string | null, key: string | null, s: Shape, id = randomUUID(), more = '') =>
    db.query(
      `INSERT INTO "Recipe" ("id","title","prep_time_min","cook_time_min","servings","calories","protein","carbs",
        "fat","ingredients","instructions","tags","allergens","allergens_declared","allergens_may_contain",
        "created_by_id","library_key","updated_at")
       VALUES ($1,'Dish',1,1,1,1,1,1,1,'{}','{}','{}',$2::text[],$3,$4::text[],$5,$6,now()) ${more}`,
      [id, s.a, s.d, s.m, by, key],
    );
  const right: Shape = { a: ['gluten', 'soy'], m: ['soy'], d: true };
  const key = () => `ls2/${randomUUID()}`;
  const row = async (id: string) =>
    (await db.query('SELECT * FROM "Recipe" WHERE "id" = $1', [id])).rows[0];
  const set = (id: string, s: Shape) =>
    db.query(
      `UPDATE "Recipe" SET "allergens"=$2::text[], "allergens_declared"=$3, "allergens_may_contain"=$4::text[] WHERE "id"=$1`,
      [id, s.a, s.d, s.m],
    );

  beforeAll(async () => {
    await db.connect();
    sam = await person('coach', null);
    ana = await person('student', sam.id);
  });
  afterAll(async () => {
    await db.end();
    await prisma.$disconnect();
  });

  it.each(BAD)('library, refused: %s (new, changed, upserted, key given)', async (_w, s, rule) => {
    const [id, k] = [randomUUID(), key()];
    await add(null, k, right, id);
    const before = await row(id);
    const upsert = `ON CONFLICT ("library_key") DO UPDATE SET "allergens"=EXCLUDED."allergens",
      "allergens_declared"=EXCLUDED."allergens_declared", "allergens_may_contain"=EXCLUDED."allergens_may_contain"`;
    const got = [
      await answer(add(null, key(), s)),
      await answer(set(id, s)),
      await answer(add(null, k, s, randomUUID(), upsert)),
    ];
    expect(got).toEqual([rule, rule, rule]);
    expect(await row(id)).toEqual(before);
    if (rule === RULE) {
      // The way round: a person's row in this shape is taken, and refused as soon as it is given a key.
      const own = randomUUID();
      expect(await answer(add(sam.id, null, s, own))).toBe('taken');
      const give = `UPDATE "Recipe" SET "created_by_id"=NULL, "library_key"=$2 WHERE "id"=$1`;
      expect(await answer(db.query(give, [own, key()]))).toBe(RULE);
      expect((await row(own)).created_by_id).toBe(sam.id);
    }
  });

  it.each(GOOD)('library, taken: %s (new, changed)', async (_w, s) => {
    const id = randomUUID();
    await add(null, key(), right, id);
    expect([await answer(add(null, key(), s)), await answer(set(id, s))]).toEqual(['taken', 'taken']);
  });

  it('the key taken away and given back', async () => {
    const [id, k] = [randomUUID(), key()];
    await add(null, k, right, id);
    const q = (sql: string, ...v: unknown[]) => answer(db.query(sql, [id, ...v]));
    const odd: Shape = { a: ['nuts'], m: ['peanuts'], d: false };
    const got = [
      await q(`UPDATE "Recipe" SET "library_key"=NULL WHERE "id"=$1`),
      await q(`UPDATE "Recipe" SET "library_key"=NULL, "created_by_id"=$2 WHERE "id"=$1`, sam.id),
      await answer(set(id, odd)),
      await q(`UPDATE "Recipe" SET "library_key"=$2, "created_by_id"=NULL WHERE "id"=$1`, k),
      await answer(set(id, right)),
      await q(`UPDATE "Recipe" SET "library_key"=$2, "created_by_id"=NULL WHERE "id"=$1`, k),
      await answer(set(id, odd)),
    ];
    expect(got).toEqual(['Recipe_creator_or_library', 'taken', 'taken', RULE, 'taken', 'taken', RULE]);
  });

  it("a person's recipe: every bad shape taken as before, new and changed, and by the app's own create", async () => {
    for (const [what, s, rule] of BAD) {
      const id = randomUUID();
      await add(sam.id, null, right, id);
      const want = rule === RULE ? 'taken' : 'not-null';
      expect([what, await answer(add(sam.id, null, s)), await answer(set(id, s))]).toEqual([what, want, want]);
    }
    const made = (await service.create(sam, {
      ...{ title: 'Bowl', prepTimeMin: 5, cookTimeMin: 5, servings: 1, isPublic: true },
      ...{ calories: 1, protein: 1, carbs: 1, fat: 1, ingredients: ['rice'], instructions: ['cook'] },
    } as never)) as { id: string };
    const kept = await row(made.id);
    expect([kept.allergens, kept.allergens_declared, kept.allergens_may_contain, kept.library_key]).toEqual([[], false, [], null]);
  });

  it('the CHECK in the database is valid and knows exactly the nine codes of the app', async () => {
    const { rows } = await db.query(
      `SELECT pg_get_constraintdef(oid) AS def, convalidated FROM pg_constraint WHERE conname=$1`, [RULE]);
    expect(rows).toHaveLength(1);
    expect(rows[0].convalidated).toBe(true);
    const codes = [...rows[0].def.matchAll(/'([^']*)'::text/g)].map((m) => m[1]);
    expect(codes.sort()).toEqual([...NINE].sort());
    for (const code of NINE) expect(await answer(add(null, key(), { a: [code], m: [code], d: true }))).toBe('taken');
    console.log(rows[0].def);
  });

  it('each clause undone alone lets in exactly its own bad row', async () => {
    const clause = {
      list: '"allergens" IS NOT NULL',
      declared: '"allergens_declared"',
      may: '"allergens_may_contain" <@ "allergens"',
      codes: `"allergens" <@ ARRAY[${NINE.map((c) => `'${c}'`).join(',')}]::text[]`,
    };
    const only: Record<string, Shape> = {
      list: { a: null, m: [], d: true },
      declared: { a: [], m: [], d: false },
      may: { a: [], m: ['peanuts', 'tree_nuts'], d: true },
      codes: { a: ['gluten', 'Tree Nuts'], m: [], d: true },
    };
    for (const out of [null, ...Object.keys(clause)]) {
      await db.query('BEGIN');
      const rest = Object.entries(clause).filter(([k]) => k !== out).map(([, c]) => c).join(' AND ');
      await db.query(`ALTER TABLE "Recipe" DROP CONSTRAINT "${RULE}"`);
      await db.query(`ALTER TABLE "Recipe" ADD CONSTRAINT "${RULE}" CHECK ("library_key" IS NULL OR (${rest}))`);
      const taken: string[] = [];
      for (const [k, s] of Object.entries(only)) {
        await db.query('SAVEPOINT s');
        if ((await answer(add(null, key(), s))) === 'taken') taken.push(k);
        await db.query('ROLLBACK TO SAVEPOINT s');
      }
      await db.query('ROLLBACK');
      expect([out, taken]).toEqual([out, out ? [out] : []]);
    }
  });

  it('forward, back and forward twice over library rows and odd rows of persons', async () => {
    const play = (f: string) => db.query(readFileSync(join(DIR, f), 'utf8'));
    const all = async (sql: string) => (await db.query(sql)).rows;
    const NEW = ['library_key', 'fiber', 'allergens_may_contain', 'source_name'];
    const persons = async () =>
      (await all('SELECT * FROM "Recipe" WHERE "created_by_id" IS NOT NULL ORDER BY "id"')).map((r) =>
        Object.fromEntries(Object.entries(r).filter(([k]) => !NEW.includes(k))));
    const shape = async () => ({
      rules: await all(`SELECT conname, contype, convalidated, pg_get_constraintdef(oid) AS def FROM pg_constraint
        WHERE conrelid='"Recipe"'::regclass ORDER BY 1`),
      index: await all(`SELECT indexdef FROM pg_indexes WHERE tablename='Recipe' ORDER BY 1`),
      cols: await all(`SELECT column_name, data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema='public' AND table_name='Recipe' ORDER BY 1`),
      fn: await all(`SELECT pg_get_functiondef(p.oid) AS def, p.proacl::text AS acl, obj_description(p.oid) AS c
        FROM pg_proc p WHERE proname='meal_template_links_ok'`),
      policies: await all(`SELECT policyname, permissive, roles::text, cmd, qual, with_check FROM pg_policies
        WHERE tablename IN ('Recipe','MealTemplate','SavedRecipe') ORDER BY tablename, 1`),
    });
    const [lib, own] = [randomUUID(), randomUUID()];
    const libKey = key();
    await add(null, libKey, right, lib);
    await add(sam.id, null, { a: null, m: ['nuts'], d: false }, own);
    for (const r of [lib, own]) await db.query(
      `INSERT INTO "SavedRecipe" ("id","user_id","recipe_id") VALUES ($1,$2,$3)`, [randomUUID(), ana.id, r]);
    const meal = async (r: string) => (await prisma.mealTemplate.create({ data: {
      coach_id: sam.id, name: 'M', recipe_id: r, calories_kcal: 1, protein_g: 1, carbs_g: 1, fats_g: 1 } })).id;
    const [mLib, mOwn] = [await meal(lib), await meal(own)];
    const link = async (m: string) => (await db.query('SELECT "recipe_id" FROM "MealTemplate" WHERE "id"=$1', [m])).rows[0].recipe_id;
    const saved = async () => (await db.query('SELECT "recipe_id" FROM "SavedRecipe" WHERE "user_id"=$1', [ana.id])).rows.map((r) => r.recipe_id).sort();

    const up1 = await shape();
    const rows = await persons();
    expect(rows.length).toBeGreaterThan(20);
    const count = (await all('SELECT count(*)::int AS n FROM "Recipe" WHERE "library_key" IS NOT NULL'))[0].n;
    expect(count).toBeGreaterThan(20);
    expect(await saved()).toEqual([lib, own].sort());

    for (const turn of [1, 2]) {
      await play('down.sql');
      const low = await shape();
      expect(low.rules.filter((r) => r.contype === 'c')).toEqual([]);
      expect(low.cols.filter((c) => NEW.includes(c.column_name))).toEqual([]);
      expect(low.cols.find((c) => c.column_name === 'created_by_id').is_nullable).toBe('NO');
      expect(await persons()).toEqual(rows);
      expect(await all('SELECT count(*)::int AS n FROM "Recipe"')).toEqual([{ n: rows.length }]);
      expect([await link(mLib), await link(mOwn), await saved()]).toEqual([null, own, [own]]);
      await play('migration.sql');
      expect(await shape()).toEqual(up1);
      expect(await persons()).toEqual(rows);
      // The table keeps its word again, with rows of both kinds in it for the next way down.
      expect(await answer(add(null, key(), { a: [], m: ['peanuts'], d: true }))).toBe(RULE);
      expect(await answer(add(null, `${libKey}-${turn}`, right))).toBe('taken');
      expect((await row(own)).allergens).toBeNull();
    }
    // A database that took the file of round 1, without the new CHECK, comes down all the same.
    await db.query(`ALTER TABLE "Recipe" DROP CONSTRAINT "${RULE}"`);
    await add(null, key(), { a: ['nuts'], m: [], d: false });
    await play('down.sql');
    expect(await persons()).toEqual(rows);
    await play('migration.sql');
    expect(await shape()).toEqual(up1);
  });
});
