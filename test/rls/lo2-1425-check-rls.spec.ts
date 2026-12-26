// @ts-nocheck
/** LO lens, round 2 of RECIPES-BE. Throwaway: the CHECK "Recipe_library_allergens", clause by clause, on a live database. */
import { execFileSync, spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PrismaService } from '../../src/prisma.service';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { ALLERGEN_CODES, RECIPE_ALLERGENS } from '../../src/recipes/allergens';
import type { RecipeViewer } from '../../src/recipes/recipe-access';
import { RecipesService } from '../../src/recipes/recipes.service';

const DB_URL = process.env.TEST_DATABASE_URL ?? '';
const ROOT = join(__dirname, '..', '..');
type List = Array<string | null> | null;
type Row = { a?: List; m?: List; d?: boolean | null };
type Any = Record<string, unknown>;
const say = (what: string, table: unknown) => process.stdout.write(`LO2 ${what}: ${JSON.stringify(table)}\n`);

describe('LO2: the CHECK, live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const recipes = new RecipesService(prisma);
  const prep = new PrepGuideService(prisma);
  let sam: RecipeViewer;
  const lit = (l: List) =>
    l === null ? 'NULL' : `ARRAY[${l.map((x) => (x === null ? 'NULL' : `'${x}'`)).join(',')}]::text[]`;
  const person = async (role: 'student' | 'coach', coach_id: string | null) => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `lo2-${id}@example.com`, name: 'Pat', role, coach_id },
    });
    return { id, role, coach_id } as RecipeViewer;
  };
  const how = (e: unknown) =>
    /constraint \\?"(\w+)\\?"/.exec(String(e))?.[1] ??
    (/null value in column|Null constraint/i.test(String(e)) ? 'NOT NULL' : String(e).slice(-200));
  const run = (sql: string) => prisma.$executeRawUnsafe(sql).then((n) => (n === 1 ? 'taken' : `rows ${n}`), how);
  const put = async (r: Row, key: string | null, by: string | null, id = randomUUID(), tail = '') => {
    const a = r.a === undefined ? [] : r.a;
    const m = r.m === undefined ? [] : r.m;
    const d = r.d === undefined ? true : r.d;
    return {
      id,
      out: await run(
        `INSERT INTO "Recipe" ("id","title","prep_time_min","cook_time_min","servings","calories","protein","carbs","fat",
          "ingredients","instructions","tags","allergens","allergens_declared","allergens_may_contain","created_by_id","library_key","updated_at")
         VALUES ('${id}','Dish',1,1,1,1,1,1,1,ARRAY['1 cup rice'],ARRAY['Cook it.'],ARRAY['meal-prep'],${lit(a)},${d},${lit(m)},
          ${by ? `'${by}'` : 'NULL'},${key ? `'${key}'` : 'NULL'},now()) ${tail}`,
      ),
    };
  };
  const change = (id: string, r: Row) =>
    run(
      `UPDATE "Recipe" SET ${[
        r.a !== undefined && `"allergens" = ${lit(r.a)}`,
        r.m !== undefined && `"allergens_may_contain" = ${lit(r.m)}`,
        r.d !== undefined && `"allergens_declared" = ${r.d}`,
      ]
        .filter(Boolean)
        .join(', ')} WHERE "id" = '${id}'`,
    );
  const drop = (id: string) => prisma.$executeRawUnsafe(`DELETE FROM "Recipe" WHERE "id" = '${id}'`);
  const CHECK = 'Recipe_library_allergens';
  const T = 'taken';

  beforeAll(async () => {
    sam = await person('coach', null);
  });
  afterAll(() => prisma.$disconnect());

  const cases: Array<[string, Row, string]> = [
    ['nuts only in may contain', { a: [], m: ['tree_nuts'] }, CHECK],
    ['one of two may contain is missing', { a: ['soy'], m: ['soy', 'tree_nuts'] }, CHECK],
    ['a code none of the nine', { a: ['nuts'] }, CHECK],
    ['none of the nine in both lists', { a: ['nuts'], m: ['nuts'] }, CHECK],
    ['not declared, with codes', { a: ['soy'], d: false }, CHECK],
    ['not declared, empty', { a: [], d: false }, CHECK],
    ['no list', { a: null }, CHECK],
    ['no list, not declared', { a: null, d: false }, CHECK],
    ['no list, may contain set', { a: null, m: ['soy'] }, CHECK],
    ['declared is NULL', { a: ['soy'], d: null }, 'NOT NULL'],
    ['may contain is NULL', { a: ['soy'], m: null }, 'NOT NULL'],
    ['NULL alone in the list', { a: [null] }, CHECK],
    ['NULL beside a code', { a: ['soy', null] }, CHECK],
    ['NULL in may contain', { a: ['soy'], m: [null] }, CHECK],
    ['NULL in both', { a: ['soy', null], m: [null] }, CHECK],
    ['capitals', { a: ['SOY'] }, CHECK],
    ['first letter capital', { a: ['Soy'] }, CHECK],
    ['capitals in may contain only', { a: ['soy'], m: ['SOY'] }, CHECK],
    ['the label with a space', { a: ['tree nuts'] }, CHECK],
    ['a space behind', { a: ['soy '] }, CHECK],
    ['an empty word', { a: [''] }, CHECK],
    ['two codes in one word', { a: ['soy,dairy'] }, CHECK],
    ['empty and declared', { a: [], m: [] }, T],
    ['a code twice', { a: ['soy', 'soy'] }, T],
    ['a code twice in may contain', { a: ['soy'], m: ['soy', 'soy'] }, T],
    ['all nine, all may contain', { a: [...ALLERGEN_CODES], m: [...ALLERGEN_CODES] }, T],
    ['a right one', { a: ['dairy', 'tree_nuts'], m: ['tree_nuts'] }, T],
  ];

  it('A: columns, state of the constraint, the nine codes', async () => {
    const [c] = await prisma.$queryRawUnsafe<Any[]>(
      `SELECT pg_get_constraintdef(oid) AS def, convalidated AS valid, connoinherit AS noinherit FROM pg_constraint WHERE conname = '${CHECK}'`,
    );
    const cols = await prisma.$queryRawUnsafe<Any[]>(
      `SELECT column_name::text AS c, is_nullable::text AS n FROM information_schema.columns WHERE table_name = 'Recipe'
         AND column_name IN ('allergens','allergens_declared','allergens_may_contain','library_key','created_by_id') ORDER BY 1`,
    );
    say('constraint', c);
    say('columns', cols);
    expect(c.valid).toBe(true);
    const inDb = [...String(c.def).matchAll(/'(\w+)'::text/g)].map((x) => x[1]);
    expect(inDb).toEqual([...ALLERGEN_CODES]);
    expect(RECIPE_ALLERGENS).toHaveLength(9);
    for (const code of ALLERGEN_CODES) {
      const { id, out } = await put({ a: [code], m: [code] }, `lo2/${randomUUID()}`, null);
      expect([code, out]).toEqual([code, T]);
      await drop(id);
    }
  });

  it('B: each row as a new one, as a change, by upsert; and the same rows of a person', async () => {
    const table: string[][] = [];
    for (const [name, row, want] of cases) {
      const key = `lo2/${randomUUID()}`;
      const fresh = await put(row, key, null);
      const right = await put({ a: ['soy', 'gluten'], m: ['soy'] }, `${key}/right`, null);
      expect(right.out).toBe(T);
      const full = { a: row.a ?? (row.a === null ? null : []), m: row.m ?? (row.m === null ? null : []), d: row.d === undefined ? true : row.d };
      const changed = await change(right.id, full);
      const upsert = await put(
        row,
        `${key}/right`,
        null,
        randomUUID(),
        `ON CONFLICT ("library_key") DO UPDATE SET "allergens" = EXCLUDED."allergens",
           "allergens_may_contain" = EXCLUDED."allergens_may_contain", "allergens_declared" = EXCLUDED."allergens_declared"`,
      );
      const own = await put(row, null, sam.id);
      const ownPlain = await put({}, null, sam.id);
      const ownChanged = await change(ownPlain.id, full);
      table.push([name, fresh.out, changed, upsert.out, own.out, ownChanged]);
      for (const r of [fresh, right, own, ownPlain]) await drop(r.id);
      const person = want === 'NOT NULL' ? 'NOT NULL' : T;
      expect([name, fresh.out, changed, upsert.out, own.out, ownChanged]).toEqual([name, want, want, want, person, person]);
    }
    say('rows (new, change, upsert, own new, own change)', table);
  });

  it('B2: a change of one column alone', async () => {
    const r = await put({ a: ['soy', 'tree_nuts'], m: ['tree_nuts'] }, `lo2/${randomUUID()}`, null);
    const outs = {
      'the list loses the may contain code': await change(r.id, { a: ['soy'] }),
      'the list emptied': await change(r.id, { a: [] }),
      'may contain grows alone': await change(r.id, { m: ['tree_nuts', 'dairy'] }),
      'declared taken away': await change(r.id, { d: false }),
      'append with array_append': await run(`UPDATE "Recipe" SET "allergens_may_contain" = array_append("allergens_may_contain", 'fish') WHERE "id" = '${r.id}'`),
      'may contain emptied': await change(r.id, { m: [] }),
      'then the list shorter': await change(r.id, { a: ['soy'] }),
    };
    say('one column', outs);
    expect(Object.values(outs)).toEqual([CHECK, CHECK, CHECK, CHECK, CHECK, T, T]);
    const viaPrisma = await prisma.recipe
      .update({ where: { id: r.id }, data: { allergens_may_contain: { push: 'dairy' } } })
      .then(() => T, how);
    expect(viaPrisma).toBe(CHECK);
    await drop(r.id);
  });

  it('C: the key taken away and given back', async () => {
    const key = `lo2/${randomUUID()}`;
    const r = await put({ a: ['soy'], m: ['soy'] }, key, null);
    const toSam = () => run(`UPDATE "Recipe" SET "library_key" = NULL, "created_by_id" = '${sam.id}' WHERE "id" = '${r.id}'`);
    const back = () => run(`UPDATE "Recipe" SET "library_key" = '${key}', "created_by_id" = NULL WHERE "id" = '${r.id}'`);
    const steps: string[] = [await toSam(), await back(), await toSam()];
    for (const bad of [{ a: [], m: ['tree_nuts'] }, { a: ['nuts'], m: [] }, { a: ['soy'], m: [], d: false }, { a: null, m: [] }] as Row[]) {
      steps.push(await change(r.id, { d: true, ...bad }), await back());
    }
    steps.push(await change(r.id, { a: ['soy'], m: ['soy'], d: true }), await back());
    say('key away and back', steps);
    expect(steps).toEqual([T, T, T, T, CHECK, T, CHECK, T, CHECK, T, CHECK, T, T]);
    await drop(r.id);
  });

  it('D: each clause taken out alone lets in its own bad row and no other', async () => {
    const nine = `ARRAY[${ALLERGEN_CODES.map((c) => `'${c}'`).join(',')}]::text[]`;
    const clauses = [
      '"allergens" IS NOT NULL',
      '"allergens_declared"',
      '"allergens_may_contain" <@ "allergens"',
      `"allergens" <@ ${nine}`,
    ];
    const bad: Array<[string, Row]> = [
      ['no list', { a: null }],
      ['not declared', { a: ['soy'], d: false }],
      ['may contain outside', { a: [], m: ['soy'] }],
      ['unknown code', { a: ['nuts'] }],
    ];
    const table: Record<string, string[]> = {};
    const set = async (keep: string[]) => {
      await prisma.$executeRawUnsafe(`ALTER TABLE "Recipe" DROP CONSTRAINT "${CHECK}"`);
      await prisma.$executeRawUnsafe(`ALTER TABLE "Recipe" ADD CONSTRAINT "${CHECK}" CHECK ("library_key" IS NULL OR (${keep.join(' AND ')}))`);
    };
    for (const out of clauses) {
      await set(clauses.filter((c) => c !== out));
      table[out] = [];
      for (const [name, row] of bad) {
        const r = await put(row, `lo2/${randomUUID()}`, null);
        if (r.out === T) table[out].push(name);
        await drop(r.id);
      }
    }
    await set(clauses);
    say('clause out', table);
    expect(Object.values(table)).toEqual(bad.map(([name]) => [name]));
  });

  it('E: forward, back, forward, back, forward with psql over library rows and odd rows of persons', async () => {
    const DIR = join(ROOT, 'prisma', 'migrations', readdirSync(join(ROOT, 'prisma', 'migrations')).find((d) => d.endsWith('_recipe_library')) ?? '');
    const url = DB_URL.split('?')[0];
    const play = (f: string) => execFileSync('psql', [url, '-Xq', '-v', 'ON_ERROR_STOP=1', '-f', join(DIR, f)], { encoding: 'utf8', timeout: 60000 });
    const rows = (where: string) => prisma.$queryRawUnsafe<Any[]>(`SELECT to_jsonb(r) AS r FROM "Recipe" r WHERE ${where} ORDER BY "id"`).then((x) => x.map((y) => y.r as Any));
    const shape = () => prisma.$queryRawUnsafe<Any[]>(
      `SELECT conname::text AS n, pg_get_constraintdef(oid) AS d FROM pg_constraint WHERE conrelid = '"Recipe"'::regclass
       UNION ALL SELECT indexname::text, indexdef FROM pg_indexes WHERE tablename = 'Recipe'
       UNION ALL SELECT column_name::text, data_type || ' ' || is_nullable || ' ' || coalesce(column_default,'-') FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'Recipe' ORDER BY 1, 2`);
    const ana = await person('student', sam.id);
    const lib = [await put({ a: ['soy'], m: ['soy'] }, 'lo2/a', null), await put({ a: [] }, 'lo2/b', null)];
    expect(lib.map((r) => r.out)).toEqual([T, T]);
    const own: string[] = [];
    for (const [, row] of cases.filter(([, , want]) => want === CHECK)) own.push((await put({ ...row, m: [] }, null, sam.id)).id);
    for (const id of [lib[0].id, own[0]]) await prisma.savedRecipe.create({ data: { user_id: ana.id, recipe_id: id } });
    const food = { calories_kcal: 1, protein_g: 1, carbs_g: 1, fats_g: 1 };
    const meal = await prisma.mealTemplate.create({ data: { coach_id: sam.id, name: 'Chili', recipe_id: lib[0].id, ...food } });
    const mealOwn = await prisma.mealTemplate.create({ data: { coach_id: sam.id, name: 'Own', recipe_id: own[0], ...food } });
    const start = await rows('"created_by_id" IS NOT NULL');
    const up = await shape();
    const GONE = ['library_key', 'fiber', 'allergens_may_contain', 'source_name'];
    const less = (l: Any[]) => l.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !GONE.includes(k))));
    play('down.sql');
    const down = await shape();
    expect(await rows('true')).toEqual(less(start));
    play('migration.sql');
    expect(await shape()).toEqual(up);
    expect(await rows('true')).toEqual(start);
    play('down.sql');
    expect(await shape()).toEqual(down);
    play('migration.sql');
    expect(await shape()).toEqual(up);
    expect(await rows('true')).toEqual(start);
    expect(await prisma.savedRecipe.findMany({ where: { user_id: ana.id }, select: { recipe_id: true } })).toEqual([{ recipe_id: own[0] }]);
    const links = await prisma.mealTemplate.findMany({ where: { id: { in: [meal.id, mealOwn.id] } }, orderBy: { name: 'asc' }, select: { recipe_id: true } });
    expect(links).toEqual([{ recipe_id: null }, { recipe_id: own[0] }]);
    const again = [await put({ a: ['soy'], m: ['soy'] }, 'lo2/a', null), await put({ a: [], m: ['soy'] }, 'lo2/c', null)];
    expect(again.map((r) => r.out)).toEqual([T, CHECK]);
    say('way back', { odd_own_rows_kept: own.length, checks_down: down.filter((d) => /^CHECK/.test(String(d.d))).length, checks_up: up.filter((d) => /^CHECK/.test(String(d.d))).length });
    await prisma.$executeRawUnsafe('DELETE FROM "MealTemplate"');
    await prisma.$executeRawUnsafe('DELETE FROM "SavedRecipe"');
    await prisma.$executeRawUnsafe('DELETE FROM "Recipe"');
  });

  it('F: what the table takes, the filter can judge: nine recipes, each saved word', async () => {
    const byCode: Record<string, string> = {};
    for (const code of ALLERGEN_CODES) byCode[code] = (await put({ a: [code], m: [code] }, `lo2/${code}`, null)).id;
    const twice = (await put({ a: ['soy', 'soy'], m: ['soy', 'soy'] }, 'lo2/twice', null)).id;
    const none = (await put({ a: [] }, 'lo2/none', null)).id;
    const seen: Record<string, string[]> = {};
    const name = (id: string) => (id === twice ? 'soy twice' : id === none ? 'none' : (Object.entries(byCode).find(([, v]) => v === id)?.[0] ?? '?'));
    for (const word of ['', 'Nut Allergy', 'Peanut Allergy', 'nuts', 'nut_free', 'Dairy Allergy', 'Egg Allergy', 'No Fish', 'Shellfish Allergy', 'Soy', 'Sesame', 'Gluten-Free', 'vegan', 'halal']) {
      const who = await person('student', word === 'Soy' ? null : sam.id);
      await prisma.userProfile.create({ data: { user_id: who.id, dietary_restrictions: word ? [word] : [] } });
      const list = (await recipes.list(who)).map((r) => r.id);
      const hidden = [...Object.values(byCode), twice, none].filter((id) => !list.includes(id));
      for (const id of hidden) await expect(recipes.getById(id, who)).rejects.toMatchObject({ response: { code: 'RECIPE_HIDDEN_FOR_ALLERGENS' } });
      for (const day of ['2026-12-21', '2026-12-28', '2027-01-04'])
        for (const r of (await prep.getWeeklyPrepGuide(who, day)).recipes) expect(hidden).not.toContain(r.id);
      seen[word || 'nothing saved'] = hidden.map(name);
    }
    say('hidden for', seen);
    expect(seen['nothing saved']).toEqual([]);
    expect(seen['Nut Allergy']).toEqual(['peanuts', 'tree_nuts']);
    expect(seen.Soy).toEqual(['soy', 'soy twice']);
  });
});

describe('LO2: the joined tree, plain files', () => {
  const child = (switches: boolean, files: string[]) => {
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.TEST_DATABASE_URL;
    delete env.JEST_WORKER_ID;
    if (switches) {
      const d = JSON.parse(readFileSync(join(ROOT, '.github/fly-env-desired-state.json'), 'utf8'));
      for (const s of ['flags', 'gates', 'excluded'])
        for (const k of Object.keys(d[s] || {}))
          if (/^FEATURE_[A-Z0-9_]+$/.test(k) && !/_(ALLOWLIST|IDS)$/.test(k)) env[k] = 'true';
      env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'a'.repeat(64);
    }
    const r = spawnSync('npx', ['jest', '--ci', '--runInBand', ...files], { cwd: ROOT, env, encoding: 'utf8', timeout: 540000, maxBuffer: 1e8 });
    const text = `${r.stdout}\n${r.stderr}`.replace(/\x1b\[[0-9;]*m/g, '');
    return { exit: r.status, lines: [...new Set(text.split('\n').filter((l) => /^(PASS|FAIL|Tests:|Test Suites:)|●/.test(l.trim())))], text };
  };
  const DOUBLE = join(ROOT, 'test/utils/recipe-library-db.ts');
  const LINE = "      dunningState: { findMany: async () => [] },\n";
  const file = ['test/recipe-library.spec.ts'];

  it('G: every switch on, with the line and without it', () => {
    const text = readFileSync(DOUBLE, 'utf8');
    expect(text.split(LINE)).toHaveLength(2);
    const withLine = child(true, file);
    say('switches on, with the line', withLine.lines);
    writeFileSync(DOUBLE, text.replace(LINE, ''));
    const without = child(true, file);
    writeFileSync(DOUBLE, text);
    say('switches on, without the line', without.lines);
    say('its words', without.text.split('\n').filter((l) => /dunningState|Error:/.test(l)).slice(0, 4));
    expect(withLine.exit).toBe(0);
  }, 600000);

  it('H: no switch: the plain files of the change', () => {
    const off = child(false, [
      ...file,
      'test/recipe-library-migration.spec.ts',
      'test/prep-guide-suggestions.spec.ts',
      'test/recipes-declared-allergens.spec.ts',
      'test/recipes-tenant-visibility.spec.ts',
      'test/plan-swaps-be.spec.ts',
      'test/plan-swaps-macros-be.spec.ts',
      'test/product-rules/product-rules.contract.spec.ts',
    ]);
    say('no switch', off.lines);
    expect(off.exit).toBe(0);
  }, 600000);
});
