/** Throwaway (LS lens, round 1): attacks over the real chain and the real services. Never merge. */
import { execFileSync, spawn } from 'child_process';
import { randomUUID } from 'crypto';
import { join } from 'path';
import type { Prisma } from '@prisma/client';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import type { RecipeViewer } from '../../src/recipes/recipe-access';
import { RecipesService } from '../../src/recipes/recipes.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const URL_ = liveTestDatabaseUrl();
const DIR = join(__dirname, '..', '..', 'prisma', 'migrations', '20270502014000_recipe_library');
const say = (s: string) => process.stdout.write(`\n\u25cf ATTACK ${s}\n`);
type Row = Record<string, unknown>;
type Role = 'student' | 'coach' | 'owner';
function stub<T>(v: unknown): T {
  return v as T;
}

(URL_ ? describe : describe.skip)('LS attack', () => {
  const prisma = new PrismaService({ datasources: { db: { url: URL_ } } });
  const recipes = new RecipesService(prisma);
  const prep = new PrepGuideService(prisma);
  const meals = new RealMealPlansService(prisma);
  const food = { calories_kcal: 313, protein_g: 17, carbs_g: 48, fats_g: 6 };
  const psqlUrl = (() => {
    const u = new URL(URL_ || 'postgresql://localhost/none');
    u.search = '';
    return u.toString();
  })();
  const psql = (...args: string[]) =>
    execFileSync('psql', [psqlUrl, '-XAtq', '-v', 'ON_ERROR_STOP=1', ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();

  const person = async (role: Role, coach_id: string | null = null, gone = false): Promise<RecipeViewer> => {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        ...{ id, supabase_id: id, email: `ls-${id}@example.com`, name: 'Pat', role, coach_id },
        deleted_at: gone ? new Date() : null,
      },
    });
    return { id, role, coach_id };
  };
  const insert = async (row: {
    title: string;
    by?: string | null;
    key?: string | null;
    shared?: boolean;
    allergens?: string[] | null;
    may?: string[];
    declared?: boolean;
    tags?: string[];
  }): Promise<string> => {
    const id = randomUUID();
    await prisma.$executeRaw`
      INSERT INTO "Recipe" ("id", "title", "prep_time_min", "cook_time_min", "servings", "calories", "protein",
        "carbs", "fat", "ingredients", "instructions", "tags", "allergens", "allergens_declared", "is_public",
        "created_by_id", "library_key", "allergens_may_contain", "updated_at")
      VALUES (${id}, ${row.title}, 10, 20, 4, 313, 17, 48, 6, ARRAY['1 cup rice'], ARRAY['Cook it.'],
        ${row.tags ?? ['meal-prep']}::text[], ${row.allergens === undefined ? [] : row.allergens}::text[],
        ${row.declared ?? true}, ${row.shared ?? false}, ${row.by ?? null}::text, ${row.key ?? null}::text,
        ${row.may ?? []}::text[], CURRENT_TIMESTAMP)`;
    return id;
  };
  const answers = async (who: RecipeViewer, words: string[] | null) => {
    await prisma.userProfile.deleteMany({ where: { user_id: who.id } });
    if (words) await prisma.userProfile.create({ data: { user_id: who.id, dietary_restrictions: words } });
  };
  const outcome = async (p: Promise<unknown>) => {
    try {
      await p;
      return 'open';
    } catch (e) {
      const r = (e as { response?: { code?: string } }).response;
      if (!r?.code) throw e;
      return r.code;
    }
  };
  /** A plan of `coach` for `client`, today, with one meal per recipe, linked past the service as a stored row is. */
  const give = async (coach: RecipeViewer, client: RecipeViewer, ids: string[]) => {
    const slots = [];
    for (const [i, recipe_id] of ids.entries()) {
      const t = await prisma.mealTemplate.create({ data: { coach_id: coach.id, name: `M${i}`, recipe_id, ...food } });
      slots.push({ slot_label: 'dinner' as const, order: i, meal_template_id: t.id });
    }
    const plan = await prisma.dailyMealPlan.create({ data: { coach_id: coach.id, name: 'Day', slots: { create: slots } } });
    await prisma.dailyMealPlanAssignment.create({
      data: {
        ...{ client_id: client.id, daily_meal_plan_id: plan.id, assigned_by_coach_id: coach.id },
        starts_on: new Date('2026-01-01'),
      },
    });
  };
  const linked = async (client: RecipeViewer): Promise<unknown[]> =>
    (await meals.getTodayForClient(client.id)).assignments.flatMap((a) =>
      a.daily_meal_plan.slots.map((s) => s.recipe_id),
    );
  const bookmark = (who: RecipeViewer, recipe_id: string) =>
    prisma.savedRecipe.create({ data: { user_id: who.id, recipe_id } });
  /** Every route by which `who` reaches the recipe. */
  const routes = async (who: RecipeViewer, id: string) => {
    const ids = (rows: ReadonlyArray<{ id: string }>) => rows.some((r) => r.id === id);
    const saved = ids(await recipes.listSaved(who));
    const guide = await prep.getWeeklyPrepGuide(who, '2026-12-21');
    return {
      list: ids(await recipes.list(who)),
      saved,
      detail: await outcome(recipes.getById(id, who)),
      save: await outcome(recipes.saveRecipe(id, who)),
      guide: ids(guide.recipes) || guide.aggregated_ingredients.some((i) => i.recipe_ids.includes(id)),
      day: (await linked(who)).includes(id),
    };
  };
  afterAll(() => prisma.$disconnect());

  it('A1 nobody reaches a recipe of a person who may not: seven viewers, ten recipes, every route', async () => {
    const [sam, kim, own] = [await person('coach'), await person('coach'), await person('owner')];
    const dee = await person('coach', null, true);
    const [ana, bob, jordan, eve, oli] = [
      await person('student', sam.id),
      await person('student', kim.id),
      await person('student'),
      await person('student', dee.id),
      await person('student', own.id),
    ];
    const all: Array<{ id: string; by: RecipeViewer | null; shared: boolean }> = [];
    for (const by of [sam, kim, dee, own, ana, bob]) {
      for (const shared of [true, false]) {
        all.push({ id: await insert({ title: 'P', by: by.id, shared }), by, shared });
      }
    }
    all.push({ id: await insert({ title: 'L', key: `ls-a1/${randomUUID()}` }), by: null, shared: false });
    const coaches = new Map([sam, kim, own].map((c) => [c.id, c]));
    const wrong: string[] = [];
    let looks = 0;
    for (const who of [ana, bob, jordan, eve, oli, sam, kim, own]) {
      const coach = who.coach_id ? [sam, kim, own, dee].find((c) => c.id === who.coach_id) : undefined;
      for (const r of all) await bookmark(who, r.id);
      if (coach) await give(coach, who, all.map((r) => r.id));
      const list = new Set((await recipes.list(who)).map((r) => r.id));
      const saved = new Set((await recipes.listSaved(who)).map((r) => r.id));
      const day = new Set(await linked(who));
      const guide = new Set((await prep.getWeeklyPrepGuide(who, '2026-12-21')).recipes.map((r) => r.id));
      for (const r of all) {
        const may =
          !r.by || r.by.id === who.id || (r.shared && r.by.id === who.coach_id && coaches.has(r.by.id));
        const link = !!coach && may && (!r.by || r.by.id === coach.id);
        const got = [list.has(r.id), saved.has(r.id), (await outcome(recipes.getById(r.id, who))) === 'open', (await outcome(recipes.saveRecipe(r.id, who))) === 'open'];
        looks += 6;
        if (got.some((g) => g !== may)) wrong.push(`${who.role}/${r.by?.role ?? 'library'}/${r.shared} ${got.join()} want ${may}`);
        if (day.has(r.id) !== link) wrong.push(`day ${who.role}/${r.by?.role ?? 'library'}/${r.shared} ${day.has(r.id)} want ${link}`);
        if (guide.has(r.id) && !may) wrong.push('guide');
      }
      await prisma.savedRecipe.deleteMany({ where: { user_id: who.id } });
    }
    say(`A1 looks ${looks}, wrong ${wrong.length} ${wrong.slice(0, 5).join(' ; ')}`);
    expect(wrong).toEqual([]);
  });

  it('A2 a saved allergy, spelled oddly, shuts a rightly written library recipe by every route', async () => {
    const sam = await person('coach');
    const id = await insert({
      ...{ title: 'Nut bar', key: `ls-a2/${randomUUID()}`, allergens: ['dairy', 'tree_nuts'], may: ['tree_nuts'] },
    });
    const shut = { list: false, saved: false, detail: 'RECIPE_HIDDEN_FOR_ALLERGENS', save: 'RECIPE_HIDDEN_FOR_ALLERGENS', guide: false, day: false };
    const report: string[] = [];
    for (const word of ['Nut Allergy', '  NUT_ALLERGY ', 'nut-allergy', 'Nut  \t Allergy\n', 'nut\u00a0allergy', 'NUTS', 'tree_nuts', 'Nut-Free', 'x,Nut Allergy'.split(',')[1]]) {
      const ana = await person('student', sam.id);
      await give(sam, ana, [id]);
      await bookmark(ana, id);
      expect(await routes(ana, id)).toMatchObject({ list: true, saved: true, detail: 'open', save: 'open', guide: true, day: true });
      await answers(ana, ['', 'Something else', word, 'None']);
      expect(await routes(ana, id)).toEqual(shut);
    }
    for (const word of ['Nuts allergy', 'peanut', 'Tree Nut Allergy', 'Dairy-free', 'Lactose', 'Celiac', 'Soy Allergy', 'Fish Allergy', 'constructor', '__proto__']) {
      const ana = await person('student', sam.id);
      await answers(ana, [word]);
      report.push(`${word}=${(await recipes.allergenGuide(ana)).your_allergens.join('+') || '-'}`);
    }
    say(`A2 nine spellings shut by six routes each; words no page writes: ${report.join(', ')}`);
  });

  it('A3 a library row the filter cannot judge: does the table take it, and who gets it', async () => {
    const sam = await person('coach');
    const shapes: Array<[string, Parameters<typeof insert>[0]]> = [
      ['only in may_contain', { title: 'x', allergens: [], may: ['peanuts', 'tree_nuts'] }],
      ['spelled another way', { title: 'x', allergens: ['Tree Nuts', 'nuts', 'peanut'], may: [] }],
      ['allergens NULL', { title: 'x', allergens: null, may: ['peanuts'] }],
      ['not declared', { title: 'x', allergens: [], may: [], declared: false }],
    ];
    const taken: string[] = [];
    for (const [name, shape] of shapes) {
      const ana = await person('student', sam.id);
      await answers(ana, ['Nut Allergy']);
      let id: string;
      try {
        id = await insert({ ...shape, key: `ls-a3/${randomUUID()}` });
      } catch (e) {
        say(`A3 ${name}: refused by the table ${String(e).slice(0, 80)}`);
        continue;
      }
      await give(sam, ana, [id]);
      await bookmark(ana, id);
      const first = await routes(ana, id);
      say(`A3 ${name}: the table takes it; a client with Nut Allergy: ${JSON.stringify(first)}`);
      taken.push(name);
      await prisma.savedRecipe.deleteMany({ where: { recipe_id: id } });
      await prisma.mealTemplate.updateMany({ where: { recipe_id: id }, data: { recipe_id: null } });
      await prisma.recipe.delete({ where: { id } });
    }
    say(`A3 taken: ${taken.join(', ')}`);
    // The smallest fix, tried: one more CHECK.
    const codes = ['peanuts', 'tree_nuts', 'dairy', 'eggs', 'fish', 'shellfish', 'soy', 'sesame', 'gluten'];
    await prisma.$executeRawUnsafe(`ALTER TABLE "Recipe" ADD CONSTRAINT "ls_library_allergens" CHECK ("library_key" IS NULL
      OR ("allergens" IS NOT NULL AND "allergens_declared" AND "allergens_may_contain" <@ "allergens"
          AND "allergens" <@ ARRAY[${codes.map((c) => `'${c}'`).join(',')}]::text[]))`);
    const refused: string[] = [];
    for (const [name, shape] of shapes) {
      await insert({ ...shape, key: `ls-a3/${randomUUID()}` }).catch((e) => {
        if (/ls_library_allergens/.test(String(e))) refused.push(name);
      });
    }
    const right = await insert({ title: 'ok', key: `ls-a3/${randomUUID()}`, allergens: ['peanuts', 'dairy'], may: ['peanuts'] });
    const mine = await insert({ title: 'person', by: sam.id, allergens: null, declared: false });
    say(`A3 with the CHECK: refused ${refused.length} of ${shapes.length}; a right library row and a person's row go in`);
    expect(refused).toHaveLength(4);
    await prisma.$executeRawUnsafe('ALTER TABLE "Recipe" DROP CONSTRAINT "ls_library_allergens"');
    await prisma.$executeRaw`DELETE FROM "Recipe" WHERE "id" IN (${right}, ${mine})`;
  });

  it('A4 the week: no date, far past, far future, things that are no text', async () => {
    const jordan = await person('student');
    const keys: string[] = [];
    for (let i = 0; i < 7; i++) keys.push(await insert({ title: `W${i}`, key: `ls-a4/${i}` }));
    const odd: unknown[] = ['2026-12-21', 'abc', '', '+275760-09-13', '-271821-04-20', '9999-12-31', '0000-01-01', '1969-12-31', '1e999', '2026-12-21T23:59:59+14:00', 'x'.repeat(5000), undefined, null, {}, ['2026-12-21'], ['a', 'b'], { toString: 'x' }];
    const out: string[] = [];
    for (const w of odd) {
      try {
        const g = await prep.getWeeklyPrepGuide(jordan, w as string);
        out.push(`${g.source}${g.recipes.length}/${new Set(g.recipes.map((r) => r.id)).size}`);
      } catch (e) {
        out.push(`THROWS ${String(e).slice(0, 60)}`);
      }
    }
    say(`A4 ${out.join(' ')}`);
    expect(out.slice(0, 16).every((o) => o === 'suggested3/3')).toBe(true);
    await prisma.recipe.deleteMany({ where: { id: { in: keys } } });
  });

  it('A5 the table: both owners, none, a second key, and a library row turned into a person row and back', async () => {
    const sam = await person('coach');
    const key = `ls-a5/${randomUUID()}`;
    const id = await insert({ title: 'one', key });
    const tries: Array<[string, () => Promise<unknown>]> = [
      ['insert both', () => insert({ title: 'b', by: sam.id, key: `${key}-b` })],
      ['insert none', () => insert({ title: 'n' })],
      ['insert same key', () => insert({ title: 's', key })],
      ['update to both', () => prisma.$executeRaw`UPDATE "Recipe" SET "created_by_id" = ${sam.id} WHERE "id" = ${id}`],
      ['update to none', () => prisma.$executeRaw`UPDATE "Recipe" SET "library_key" = NULL WHERE "id" = ${id}`],
      ['may contain NULL', () => prisma.$executeRaw`UPDATE "Recipe" SET "allergens_may_contain" = NULL WHERE "id" = ${id}`],
      ['delete while bookmarked', async () => { await bookmark(sam, id); return prisma.$executeRaw`DELETE FROM "Recipe" WHERE "id" = ${id}`; }],
      ['empty key', () => insert({ title: 'e', key: '' })],
      ['key in capitals', () => insert({ title: 'c', key: key.toUpperCase() })],
    ];
    const out: string[] = [];
    for (const [name, t] of tries) out.push(`${name}: ${await t().then(() => 'TAKEN', () => 'refused')}`);
    say(`A5 ${out.join(', ')}`);
    expect(out.slice(0, 7).every((o) => o.endsWith('refused'))).toBe(true);
    await prisma.savedRecipe.deleteMany({ where: { recipe_id: id } });
    await prisma.$executeRaw`DELETE FROM "Recipe" WHERE "title" IN ('one', 'e', 'c') AND "library_key" IS NOT NULL`;
  });

  it('A6 the function asked by another coach, by anon, by a signed-in person, and through a planted search path', async () => {
    const [sam, kim] = [await person('coach'), await person('coach')];
    const ana = await person('student', sam.id);
    const own = await insert({ title: 'private', by: sam.id });
    const lib = await insert({ title: 'lib', key: `ls-a6/${randomUUID()}` });
    const as = async <T>(role: string, who: string, q: (tx: Prisma.TransactionClient) => Promise<T>) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
        await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
        await tx.$executeRaw`SELECT set_config('app.current_user_role', 'coach', true)`;
        await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: who, role })}, true)`;
        return q(tx);
      });
    const ask = (coach: string, recipe: string | null) => (tx: Prisma.TransactionClient) =>
      tx.$queryRaw<Array<{ ok: boolean }>>`SELECT app.meal_template_links_ok('new', ${coach}, ARRAY[]::text[], ${recipe}) AS ok`;
    const word = async (p: Promise<Array<{ ok: boolean }>>) =>
      p.then((r) => String(r[0].ok), (e) => (/permission denied/.test(String(e)) ? 'denied' : String(e).slice(-120)));
    const out = [
      `kim with the own coach id, sam's private: ${await word(as('authenticated', kim.id, ask(kim.id, own)))}`,
      `kim naming sam, sam's private: ${await word(as('authenticated', kim.id, ask(sam.id, own)))}`,
      `kim, library: ${await word(as('authenticated', kim.id, ask(kim.id, lib)))}`,
      `client, library: ${await word(as('authenticated', ana.id, ask(ana.id, lib)))}`,
      `anon, library: ${await word(as('anon', '', ask(kim.id, lib)))}`,
      `made up: ${await word(as('authenticated', kim.id, ask(kim.id, randomUUID())))}`,
      `empty: ${await word(as('authenticated', kim.id, ask(kim.id, '')))}`,
    ];
    const planted = await prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('CREATE TEMP TABLE "Recipe" ("id" text, "created_by_id" text, "library_key" text) ON COMMIT DROP');
      await tx.$executeRawUnsafe(`INSERT INTO pg_temp."Recipe" VALUES ('planted', NULL, 'tgp/planted')`);
      await tx.$executeRawUnsafe('GRANT SELECT ON pg_temp."Recipe" TO authenticated');
      await tx.$executeRawUnsafe('SET LOCAL search_path = pg_temp, public');
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      return ask(kim.id, 'planted')(tx);
    });
    say(`A6 ${out.join('; ')}; planted table: ${planted[0].ok}`);
    expect(planted[0].ok).toBe(false);
    const meal = (who: RecipeViewer, coach_id: string, recipe_id: string) =>
      as('authenticated', who.id, (tx) => tx.mealTemplate.create({ data: { coach_id, name: 'T', recipe_id, ...food } })).then(() => 'TAKEN', () => 'refused');
    say(`A6 meal rows: kim own+library ${await meal(kim, kim.id, lib)}, kim+sam's private ${await meal(kim, kim.id, own)}, kim writing as sam+library ${await meal(kim, sam.id, lib)}`);
    expect(await meal(kim, kim.id, own)).toBe('refused');
    expect(await meal(kim, sam.id, lib)).toBe('refused');
  });

  it('A7 an account deleted with bookmarks on the library, whose own recipe others bookmarked', async () => {
    type Deps = ConstructorParameters<typeof AccountDeletionService>;
    const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => 'not_configured') });
    const deletion = new AccountDeletionService(
      prisma,
      stub<Deps[1]>({ write: async () => undefined }),
      stub<Deps[2]>({ get: () => undefined }),
      stub<Deps[3]>({ getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }) }),
      stub<Deps[4]>(quiet),
      stub<Deps[5]>({ collect: async () => [], withoutRetainedMedia: async () => [], purge: async () => ({ removed: 0, byKind: {} }) }),
      stub<Deps[6]>({ collectSubscriptionIds: async () => [], collectUnboundAttemptSubscriptionIds: async () => [], cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }) }),
      stub<Deps[7]>({ collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) }),
    );
    const [sam, kim] = [await person('coach'), await person('coach')];
    const ana = await person('student', sam.id);
    const lib = await insert({ title: 'lib', key: `ls-a7/${randomUUID()}` });
    const own = await insert({ title: 'own', by: sam.id, shared: true });
    for (const who of [sam, ana, kim]) await bookmark(who, lib);
    await bookmark(ana, own);
    await give(sam, ana, [lib, own]);
    const row = () => prisma.$queryRaw<Row[]>`SELECT * FROM "Recipe" WHERE "id" = ${lib}`;
    const before = await row();
    await deletion.finalizeUserDeletion(sam.id, { mode: 'admin' });
    await deletion.finalizeUserDeletion(ana.id, { mode: 'admin' });
    expect(await row()).toEqual(before);
    expect(await prisma.recipe.count({ where: { id: own } })).toBe(0);
    const left = await prisma.savedRecipe.findMany({ where: { recipe_id: { in: [lib, own] } } });
    expect(left.map((s) => s.user_id)).toEqual([kim.id]);
    say(`A7 the library row stands, bookmarks left: kim's only`);
  });

  it('A8 down, up again and once more with rows; the rights of the function; the locks; a reader in the way', async () => {
    const sam = await person('coach');
    const ana = await person('student', sam.id);
    const lib = await insert({ title: 'lib', key: `ls-a8/${randomUUID()}`, allergens: ['soy'] });
    const own = await insert({ title: 'own', by: sam.id, shared: true });
    for (const id of [lib, own]) await bookmark(ana, id);
    await give(sam, ana, [lib, own]);
    await prisma.$disconnect();
    const fn = () => psql('-c', `SELECT proacl::text, prosecdef, provolatile, proconfig::text, proowner::regrole, obj_description(oid) FROM pg_proc WHERE oid = 'app.meal_template_links_ok(text,text,text[],text)'::regprocedure`);
    const policies = () => psql('-c', `SELECT string_agg(polname || pg_get_expr(polwithcheck, polrelid), '|' ORDER BY polname) FROM pg_policy WHERE polrelid IN ('"MealTemplate"'::regclass, '"Recipe"'::regclass)`);
    const persons = () => psql('-c', `SELECT md5(string_agg(id || title || created_by_id || coalesce(allergens::text,'') || is_public || updated_at, '' ORDER BY id)) || count(*) FROM "Recipe" WHERE created_by_id IS NOT NULL`);
    const marks = () => psql('-c', `SELECT count(*) FROM "SavedRecipe" s JOIN "Recipe" r ON r.id = s.recipe_id WHERE r.created_by_id IS NOT NULL`);
    const [fn0, pol0, per0, mk0] = [fn(), policies(), persons(), marks()];
    const nLib = psql('-c', `SELECT count(*) FROM "Recipe" WHERE library_key IS NOT NULL`);
    psql('-f', join(DIR, 'down.sql'));
    const fnDown = fn();
    expect([persons(), marks(), policies()]).toEqual([per0, mk0, pol0]);
    expect(psql('-c', `SELECT count(*) FROM "MealTemplate" WHERE recipe_id = '${lib}'`)).toBe('0');
    expect(psql('-c', `SELECT count(*) FROM information_schema.columns WHERE table_name = 'Recipe' AND column_name IN ('library_key','fiber','allergens_may_contain','source_name')`)).toBe('0');
    const downAgain = (() => { try { psql('-f', join(DIR, 'down.sql')); return 'ran'; } catch (e) { return String((e as { stderr?: string }).stderr).slice(0, 160); } })();
    psql('-f', join(DIR, 'migration.sql'));
    expect([fn(), persons(), marks(), policies()]).toEqual([fn0, per0, mk0, pol0]);
    say(`A8 library rows before ${nLib}; acl up ${fn0.split('|')[0]}; acl down ${fnDown.split('|')[0]}; down twice: ${downAgain.trim()}`);
    psql('-f', join(DIR, 'down.sql'));
    // The locks the way up holds until its COMMIT.
    const { readFileSync, writeFileSync } = await import('fs');
    const q = `SELECT 'LOCK ' || c.relname || ' ' || l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = pg_backend_pid() AND c.relnamespace = 'public'::regnamespace AND l.mode NOT IN ('AccessShareLock') ORDER BY 1;`;
    for (const file of ['migration.sql', 'down.sql']) {
      writeFileSync('/tmp/ls-locks.sql', readFileSync(join(DIR, file), 'utf8').replace(/\nCOMMIT;/, `\n${q}\n${file === 'migration.sql' ? 'COMMIT' : 'ROLLBACK'};`));
      say(`A8 ${file}: ${psql('-f', '/tmp/ls-locks.sql').split('\n').filter((l) => l.startsWith('LOCK')).join(', ')}`);
    }
    // A long reader of "Recipe" in the way: down (then up) must give up after 5 s and leave all as it was.
    const reader = spawn('psql', [psqlUrl, '-XAtq', '-c', 'BEGIN', '-c', 'SELECT count(*) FROM "Recipe"', '-c', 'SELECT pg_sleep(12)', '-c', 'COMMIT'], { stdio: 'ignore' });
    await new Promise((r) => setTimeout(r, 1000));
    const t0 = Date.now();
    let said = 'WENT THROUGH';
    try { psql('-f', join(DIR, 'down.sql')); } catch (e) { said = String((e as { stderr?: string }).stderr).split('\n')[0].slice(-60); }
    say(`A8 a reader in the way: ${said} after ${Math.round((Date.now() - t0) / 1000)} s; library_key still there: ${psql('-c', `SELECT count(*) FROM information_schema.columns WHERE table_name = 'Recipe' AND column_name = 'library_key'`)}`);
    expect(said).toMatch(/lock timeout/);
    await new Promise((r) => reader.on('exit', r));
    psql('-f', join(DIR, 'down.sql'));
    psql('-f', join(DIR, 'migration.sql'));
    expect(fn()).toBe(fn0);
  }, 60000);
});
