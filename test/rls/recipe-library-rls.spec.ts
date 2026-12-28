/**
 * RECIPES-BE, live on the replayed migration chain: the recipes that belong to the app.
 *
 * The table (one of two keys, never both, never neither; no library recipe the allergen filter cannot judge),
 * its row rules for an API token, the database's own word on a coach's meal that links one, the real services
 * over real rows (the order of the list, the allergen rule, the link of the day, the Prep guide), what an
 * account's export and deletion leave alone, and down.sql and migration.sql over rows that exist.
 * Made-up people: coaches Sam and Kim, clients Ana and Jordan, and three who delete their accounts.
 * Gate: TEST_DATABASE_URL; no URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { Prisma } from '@prisma/client';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import type { RecipeViewer } from '../../src/recipes/recipe-access';
import { RecipesService } from '../../src/recipes/recipes.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { sqlStatements } from '../utils/sql-statements';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('recipe-library-rls: CI=true but no TEST_DATABASE_URL; not skipping.');
}

function stub<T>(value: unknown): T {
  return value as T;
}
const quiet = new Proxy(
  {},
  { get: (_t, p) => (p === 'then' ? undefined : async () => 'not_configured') },
);
type Deps = ConstructorParameters<typeof AccountDeletionService>;
type Row = Record<string, unknown>;

(DB_URL ? describe : describe.skip)('RECIPES-BE: recipes that belong to the app', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const recipes = new RecipesService(prisma);
  const prep = new PrepGuideService(prisma);
  const meals = new RealMealPlansService(prisma);
  const run = randomUUID().slice(0, 8);
  const [chili, pesto, oats] = ['three-bean-chili', 'basil-pesto', 'apple-oats'].map((slug) => ({
    id: randomUUID(),
    key: `tgp-${run}/${slug}`,
  }));
  let sam: RecipeViewer;
  let kim: RecipeViewer;
  let ana: RecipeViewer;
  let jordan: RecipeViewer;
  let samOwn: string;
  let samShared: string;
  let kimShared: string;

  const person = async (name: string, coach_id: string | null, role: 'student' | 'coach') => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `rl-${id}@example.com`, name, role, coach_id },
    });
    return { id, role, coach_id };
  };
  /** A row as it stands in the table; raw, so that a row the rules forbid can be tried too. */
  const insert = async (row: {
    id?: string;
    title?: string;
    by?: string | null;
    key?: string | null;
    shared?: boolean;
    allergens?: string[] | null;
    may?: string[];
    declared?: boolean;
    tags?: string[];
    minutesAgo?: number;
  }): Promise<string> => {
    const allergens = row.allergens === undefined ? [] : row.allergens;
    const id = row.id ?? randomUUID();
    await prisma.$executeRaw`
      INSERT INTO "Recipe" ("id", "title", "prep_time_min", "cook_time_min", "servings", "calories", "protein",
        "carbs", "fat", "ingredients", "instructions", "tags", "allergens", "allergens_declared", "is_public",
        "created_by_id", "library_key", "fiber", "allergens_may_contain", "source_name", "updated_at", "created_at")
      VALUES (${id}, ${row.title ?? 'Dish'}, 10, 20, 4, 313, 17, 48, 6, ARRAY['1 cup rice'], ARRAY['Cook it.'],
        ${row.tags ?? []}::text[], ${allergens}::text[], ${row.declared ?? true}, ${row.shared ?? Boolean(row.key)},
        ${row.by ?? null}::text, ${row.key ?? null}::text, ${row.key ? 11 : null}::float8, ${row.may ?? []}::text[],
        ${row.key ? 'One-Pot Meals, November 2022' : null}::text, CURRENT_TIMESTAMP,
        CURRENT_TIMESTAMP - make_interval(mins => ${row.minutesAgo ?? 0}::int))`;
    return id;
  };
  const stored = async (table: 'Recipe' | 'SavedRecipe', where: string, ...values: string[]) =>
    prisma.$queryRawUnsafe<Row[]>(`SELECT * FROM "${table}" WHERE ${where}`, ...values);
  const library = () =>
    stored('Recipe', `"library_key" LIKE $1 ORDER BY "library_key"`, `tgp-${run}/%`);

  const as = <T>(
    role: 'anon' | 'authenticated',
    who: string,
    query: (tx: Prisma.TransactionClient) => Promise<T>,
  ) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
      await tx.$executeRaw`SELECT set_config('app.current_user_role', 'coach', true)`;
      await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: who, role })}, true)`;
      return query(tx);
    });
  const food = { calories_kcal: 313, protein_g: 17, carbs_g: 48, fats_g: 6 };

  beforeAll(async () => {
    sam = await person('Sam', null, 'coach');
    kim = await person('Kim', null, 'coach');
    ana = await person('Ana', sam.id, 'student');
    jordan = await person('Jordan', null, 'student');
    await insert({ ...oats, title: 'Apple Oats' });
    await insert({
      ...pesto,
      title: 'Basil Pesto',
      allergens: ['dairy', 'tree_nuts'],
      may: ['tree_nuts'],
    });
    await insert({
      ...chili,
      title: 'Three-Bean Chili',
      allergens: ['gluten'],
      may: ['gluten'],
      tags: ['meal-prep'],
    });
    samOwn = await insert({ title: 'Sam private', by: sam.id, minutesAgo: 20 });
    samShared = await insert({ title: 'Sam shared', by: sam.id, shared: true, minutesAgo: 10 });
    kimShared = await insert({ title: 'Kim shared', by: kim.id, shared: true });
  });
  afterAll(() => prisma.$disconnect());

  describe('the table', () => {
    it('1: a recipe has a creator or a library key, never both, never neither, and each key once', async () => {
      const before = await library();
      const rule = /Recipe_creator_or_library/;
      await expect(insert({ by: sam.id, key: `tgp-${run}/both` })).rejects.toThrow(rule);
      await expect(insert({})).rejects.toThrow(rule);
      await expect(insert({ key: chili.key })).rejects.toThrow(/library_key/);
      expect(await library()).toEqual(before);
    });

    // FIX-1425 round 1 (LS B1, LO C1): the filter reads "allergens" alone, so the table holds what it rests on.
    const unjudged: Array<
      [string, { allergens?: string[] | null; may?: string[]; declared?: boolean }]
    > = [
      ['nuts only under "may contain"', { allergens: [], may: ['peanuts', 'tree_nuts'] }],
      ['a code that is none of the nine', { allergens: ['gluten', 'Tree Nuts'] }],
      ['allergens nobody declared', { declared: false }],
      ['no list of allergens', { allergens: null }],
    ];

    it.each(unjudged)(
      '6: the table refuses a library recipe with %s, new or changed, and takes the right one',
      async (_what, bad) => {
        const before = await library();
        const [right, wrong] = [`tgp-${run}/right`, `tgp-${run}/wrong`];
        const id = await insert({ key: right, allergens: ['gluten', 'soy'], may: ['soy'] });
        const row = { allergens: ['gluten'], may: [] as string[], declared: true, ...bad };
        const answers = [
          await insert({ key: wrong, ...row }).then(() => 'taken', String),
          await prisma.$executeRaw`
            UPDATE "Recipe" SET "allergens" = ${row.allergens}::text[], "allergens_declared" = ${row.declared},
              "allergens_may_contain" = ${row.may}::text[] WHERE "id" = ${id}`.then(
            () => 'taken',
            String,
          ),
        ];
        await prisma.$executeRaw`DELETE FROM "Recipe" WHERE "library_key" IN (${right}, ${wrong})`;
        const refused = expect.stringContaining('Recipe_library_allergens');
        expect(answers).toEqual([refused, refused]);
        expect(await library()).toEqual(before);
      },
    );

    it("6: a person's recipe is not touched by that rule: each of the same four is taken as before", async () => {
      for (const [, bad] of unjudged) {
        const id = await insert({ by: sam.id, ...bad });
        expect(await stored('Recipe', '"id" = $1', id)).toHaveLength(1);
        await prisma.$executeRaw`DELETE FROM "Recipe" WHERE "id" = ${id}`;
      }
    });

    it('1: a recipe the server writes for a person reads empty new columns, never an empty "may contain"', async () => {
      const made = await recipes.create(sam, {
        ...{ title: 'Sam bowl', prepTimeMin: 5, cookTimeMin: 5, servings: 1, isPublic: false },
        ...{
          calories: 1,
          protein: 1,
          carbs: 1,
          fat: 1,
          ingredients: [],
          instructions: [],
          tags: [],
        },
      });
      const empty = {
        library_key: null,
        fiber: null,
        allergens_may_contain: [],
        source_name: null,
      };
      expect(made).toMatchObject({ ...empty, created_by_id: sam.id });
      const nulled = prisma.$executeRaw`UPDATE "Recipe" SET "allergens_may_contain" = NULL WHERE "id" = ${made.id}`;
      await expect(nulled).rejects.toThrow();
      await prisma.$executeRaw`DELETE FROM "Recipe" WHERE "id" = ${made.id}`;
    });

    it('1: the key to the creator still refuses: a person with a recipe cannot go and leave it without one', async () => {
      const [fk] = await prisma.$queryRaw<Row[]>`
        SELECT confdeltype::text AS "on_delete", confupdtype::text AS "on_update"
          FROM pg_constraint WHERE conname = 'Recipe_created_by_id_fkey'`;
      expect(fk).toEqual({ on_delete: 'r', on_update: 'c' });
      const gone = await person('Gone', null, 'coach');
      const left = await insert({ by: gone.id });
      await expect(
        prisma.$executeRaw`DELETE FROM "User" WHERE "id" = ${gone.id}`,
      ).rejects.toThrow();
      expect(await stored('Recipe', '"id" = $1', left)).toHaveLength(1);
    });

    it.each(['anon', 'authenticated'] as const)(
      '1: the row rules hold for the new kind: %s reads, writes and deletes none',
      async (role) => {
        const before = await library();
        const tries: Array<(tx: Prisma.TransactionClient) => Promise<unknown>> = [
          (tx) => tx.$queryRaw`SELECT "id" FROM "Recipe" WHERE "library_key" IS NOT NULL`,
          (tx) => tx.$executeRaw`UPDATE "Recipe" SET "title" = 'Mine' WHERE "id" = ${chili.id}`,
          (tx) => tx.$executeRaw`DELETE FROM "Recipe" WHERE "id" = ${chili.id}`,
          (tx) => tx.$executeRaw`
          INSERT INTO "Recipe" ("id", "title", "prep_time_min", "cook_time_min", "servings", "calories", "protein",
            "carbs", "fat", "library_key", "updated_at")
          VALUES (${randomUUID()}, 'Mine', 1, 1, 1, 1, 1, 1, 1, ${`tgp-${run}/mine`}, CURRENT_TIMESTAMP)`,
        ];
        for (const attempt of tries) {
          await expect(as(role, sam.id, attempt)).rejects.toThrow(
            /permission denied|row-level security/,
          );
        }
        expect(await library()).toEqual(before);
        const [flags] = await prisma.$queryRaw<Row[]>`
        SELECT c.relrowsecurity AS "on", c.relforcerowsecurity AS "forced",
               (SELECT count(*)::int FROM pg_policies p WHERE p.tablename = 'Recipe') AS "policies"
          FROM pg_class c WHERE c.oid = '"Recipe"'::regclass`;
        expect(flags).toEqual({ on: true, forced: true, policies: 3 });
      },
    );
  });

  describe("a coach's meal", () => {
    const token = <T>(query: (tx: Prisma.TransactionClient) => Promise<T>) =>
      as('authenticated', sam.id, query);
    const add = (recipe_id: string) =>
      token((tx) =>
        tx.mealTemplate.create({ data: { coach_id: sam.id, name: 'Night', recipe_id, ...food } }),
      );
    const change = (id: string, recipe_id: string) =>
      token(
        (tx) =>
          tx.$executeRaw`UPDATE "MealTemplate" SET "recipe_id" = ${recipe_id} WHERE "id" = ${id}`,
      );

    it("2: with Sam's token the database takes Sam's own and a library recipe, and refuses Kim's and a made-up one", async () => {
      const meal = await prisma.mealTemplate.create({
        data: { coach_id: sam.id, name: 'Kept', ...food },
      });
      for (const ok of [samOwn, chili.id]) {
        expect(await add(ok)).toMatchObject({ recipe_id: ok });
        expect(await change(meal.id, ok)).toBe(1);
      }
      for (const no of [kimShared, randomUUID(), chili.key]) {
        await expect(add(no)).rejects.toThrow(/row-level security/);
        await expect(change(meal.id, no)).rejects.toThrow(/row-level security/);
      }
    });

    it('2: the function keeps its shape: stable, with the rights of its owner, no search path, closed to anon', async () => {
      const [fn] = await prisma.$queryRaw<Row[]>`
        SELECT p.provolatile::text AS "volatile", p.prosecdef AS "definer", p.proconfig AS "config",
               has_function_privilege('anon', p.oid, 'EXECUTE') AS "anon",
               has_function_privilege('authenticated', p.oid, 'EXECUTE') AS "authenticated"
          FROM pg_proc p WHERE p.oid = 'app.meal_template_links_ok(text, text, text[], text)'::regprocedure`;
      expect(fn).toEqual({
        ...{
          volatile: 's',
          definer: true,
          config: ['search_path=""'],
          anon: false,
          authenticated: true,
        },
      });
    });

    it('10 and 11: the server says the same, the client opens it from the day, and an allergy takes the link away', async () => {
      const made = await meals.createTemplate(sam.id, {
        name: 'Chili night',
        recipe_id: chili.id,
        ...food,
      });
      for (const no of [kimShared, chili.key]) {
        await expect(
          meals.createTemplate(sam.id, { name: 'No', recipe_id: no, ...food }),
        ).rejects.toMatchObject({ response: { code: 'MEAL_RECIPE_INVALID' } });
      }
      const plan = await prisma.dailyMealPlan.create({
        data: {
          ...{ coach_id: sam.id, name: 'Day' },
          slots: { create: [{ slot_label: 'dinner', order: 0, meal_template_id: made.id }] },
        },
      });
      await prisma.dailyMealPlanAssignment.create({
        data: {
          ...{ client_id: ana.id, daily_meal_plan_id: plan.id, assigned_by_coach_id: sam.id },
          starts_on: new Date('2026-01-01'),
        },
      });
      const link = async () =>
        (await meals.getTodayForClient(ana.id)).assignments[0].daily_meal_plan.slots[0].recipe_id;
      expect(await link()).toBe(chili.id);
      await prisma.userProfile.create({
        data: { user_id: ana.id, dietary_restrictions: ['Gluten-Free'] },
      });
      expect(await link()).toBeNull();
      await prisma.userProfile.delete({ where: { user_id: ana.id } });
    });
  });

  describe('the services over real rows', () => {
    const titles = (rows: ReadonlyArray<{ title: unknown }>) => rows.map((r) => r.title);

    it('5 and 8: persons first, then the library by its key; without a coach the library alone', async () => {
      const lib = ['Apple Oats', 'Basil Pesto', 'Three-Bean Chili'];
      expect(titles(await recipes.list(ana))).toEqual(['Sam shared', ...lib]);
      expect(titles(await recipes.list(sam))).toEqual(['Sam shared', 'Sam private', ...lib]);
      expect(titles(await recipes.list(jordan))).toEqual(lib);
    });

    // RECIPE-ORDER-BE. A row that is written again stands at another place in the table, so without a last key
    // the order of two of one moment turns with it.
    it('two recipes made, or saved, in the same moment keep their order from read to read', async () => {
      const lee = await person('Lee', null, 'coach');
      const mine = [randomUUID(), randomUUID()].sort();
      const moment = new Date('2026-07-01T10:00:00.000Z');
      for (const id of [...mine].reverse()) {
        await insert({ id, title: id, by: lee.id });
        await recipes.saveRecipe(id, lee);
      }
      const write = async (id: string) => {
        await prisma.recipe.update({ where: { id }, data: { created_at: moment } });
        await prisma.savedRecipe.updateMany({
          where: { recipe_id: id },
          data: { saved_at: moment },
        });
      };
      await write(mine[1]);
      for (let read = 0; read < 10; read++) {
        await write(mine[read % 2]);
        expect([read, ...titles(await recipes.list(lee)).slice(0, 2)]).toEqual([read, ...mine]);
        expect([read, ...titles(await recipes.listSaved(lee))]).toEqual([read, ...mine]);
      }
    });

    it('6: with "Nut Allergy" the recipe that may contain tree nuts is gone from list, saved, address and save', async () => {
      await recipes.saveRecipe(pesto.id, ana);
      expect(titles(await recipes.listSaved(ana))).toEqual(['Basil Pesto']);
      await prisma.userProfile.create({
        data: { user_id: ana.id, dietary_restrictions: ['Nut Allergy'] },
      });
      expect(titles(await recipes.list(ana))).toEqual([
        'Sam shared',
        'Apple Oats',
        'Three-Bean Chili',
      ]);
      expect(await recipes.listSaved(ana)).toEqual([]);
      const hidden = { response: { code: 'RECIPE_HIDDEN_FOR_ALLERGENS' } };
      await expect(recipes.getById(pesto.id, ana)).rejects.toMatchObject(hidden);
      await expect(recipes.saveRecipe(pesto.id, ana)).rejects.toMatchObject(hidden);
      expect(await prep.getWeeklyPrepGuide(ana, '2026-12-21')).toMatchObject({ source: 'library' });
      await prisma.userProfile.delete({ where: { user_id: ana.id } });
    });

    it('9: who else saved a library recipe never leaves the server', async () => {
      await recipes.saveRecipe(chili.id, kim);
      const one = await recipes.getById(chili.id, jordan);
      expect(one).toMatchObject({
        ...{
          library_key: chili.key,
          created_by_id: null,
          fiber: 11,
          allergens_may_contain: ['gluten'],
        },
        ...{ _count: { saved_by: 0 }, isSaved: false, image_url: null, is_public: false },
      });
      await recipes.unsaveRecipe(chili.id, kim);
    });

    it('12 and 13: the guide takes the bookmarks, then the recipes of persons, then what fits to cook ahead', async () => {
      const guide = async (who: RecipeViewer) => {
        const { source, recipes: rows } = await prep.getWeeklyPrepGuide(who, '2026-12-21');
        return [source, titles(rows)];
      };
      expect(await guide(ana)).toEqual(['saved', ['Basil Pesto']]);
      expect(await guide(kim)).toEqual(['library', ['Kim shared']]);
      expect(await guide(jordan)).toEqual(['suggested', ['Three-Bean Chili']]);
      await prisma.userProfile.create({ data: { user_id: jordan.id, dietary_pattern: 'vegan' } });
      expect(await guide(jordan)).toEqual(['library', []]);
      await prisma.userProfile.update({
        where: { user_id: jordan.id },
        data: { dietary_pattern: 'halal' },
      });
      expect(await guide(jordan)).toEqual(['suggested', ['Three-Bean Chili']]);
      await prisma.userProfile.delete({ where: { user_id: jordan.id } });
    });
  });

  describe('an account that goes, and what it takes along', () => {
    const deletion = new AccountDeletionService(
      prisma,
      stub<Deps[1]>({ write: async () => undefined }),
      stub<Deps[2]>({ get: () => undefined }),
      stub<Deps[3]>({
        getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }),
      }),
      stub<Deps[4]>(quiet),
      stub<Deps[5]>({
        collect: async () => [],
        withoutRetainedMedia: async () => [],
        purge: async () => ({ removed: 0, byKind: {} }),
      }),
      stub<Deps[6]>({
        collectSubscriptionIds: async () => [],
        collectUnboundAttemptSubscriptionIds: async () => [],
        cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }),
      }),
      stub<Deps[7]>({
        collect: async () => ({}),
        erase: async () => ({ outcomes: {}, left: null }),
      }),
    );
    const exporter = new DataExportService(prisma);
    const build = Reflect.get(exporter, '_buildArchive') as (
      u: string,
      e: string,
    ) => Promise<{ buffer: Buffer }>;
    const download = async (who: string): Promise<Record<string, Row[]>> =>
      JSON.parse((await build.call(exporter, who, randomUUID())).buffer.toString('utf8'));

    it('14: the export and the deletion of a coach with recipes, of a client with bookmarks and of a coach whose meal links one', async () => {
      const writer = await person('Lee', null, 'coach');
      const linker = await person('Mia', null, 'coach');
      const reader = await person('Max', writer.id, 'student');
      const written = await insert({ title: 'Written by Lee', by: writer.id, shared: true });
      await meals.createTemplate(linker.id, { name: 'Linked', recipe_id: chili.id, ...food });
      for (const id of [written, chili.id, oats.id]) await recipes.saveRecipe(id, reader);
      await recipes.saveRecipe(chili.id, writer);
      await recipes.saveRecipe(oats.id, linker);
      const before = await library();
      const others = await stored('SavedRecipe', '"user_id" = $1', ana.id);

      const [w, l, r] = [
        await download(writer.id),
        await download(linker.id),
        await download(reader.id),
      ];
      expect([w, l, r].map((d) => d.created_recipes.map((x) => x.title))).toEqual([
        ['Written by Lee'],
        [],
        [],
      ]);
      expect(r.saved_recipes.map((s) => s.recipe_id).sort()).toEqual(
        [written, chili.id, oats.id].sort(),
      );

      for (const who of [reader, writer, linker]) {
        await deletion.finalizeUserDeletion(who.id, { mode: 'admin' });
        expect(await stored('SavedRecipe', '"user_id" = $1', who.id)).toEqual([]);
        expect(await library()).toEqual(before);
      }
      expect(await stored('Recipe', '"id" = $1', written)).toEqual([]);
      expect(await stored('SavedRecipe', '"user_id" = $1', ana.id)).toEqual(others);
    });
  });

  describe('the way back', () => {
    const MIGRATIONS = join(__dirname, '..', '..', 'prisma', 'migrations');
    const DIR = readdirSync(MIGRATIONS).find((d) => d.endsWith('_recipe_library')) ?? 'missing';
    const play = (file: string) =>
      prisma.$transaction(async (tx) => {
        const sql = readFileSync(join(MIGRATIONS, DIR, file), 'utf8');
        for (const s of sqlStatements(sql))
          if (!/^(BEGIN|COMMIT)$/i.test(s)) await tx.$executeRawUnsafe(s);
      });

    it("3: down.sql takes the library and its bookmarks and leaves every person's recipe, bookmark and meal; up again it is empty", async () => {
      await prisma.savedRecipe.deleteMany({ where: { user_id: ana.id } });
      for (const id of [chili.id, samShared]) await recipes.saveRecipe(id, ana);
      const linked = await meals.createTemplate(sam.id, {
        name: 'With chili',
        recipe_id: chili.id,
        ...food,
      });
      const own = await meals.createTemplate(sam.id, {
        name: 'With own',
        recipe_id: samOwn,
        ...food,
      });
      const persons = await stored('Recipe', '"created_by_id" IS NOT NULL ORDER BY "id"');
      const allowed = async (recipe: string) =>
        (
          await prisma.$queryRaw<Row[]>`
            SELECT app.meal_template_links_ok('new', ${sam.id}, ARRAY[]::text[], ${recipe}) AS "ok"`
        )[0].ok;
      expect([await allowed(samOwn), await allowed(chili.id), await allowed(kimShared)]).toEqual([
        true,
        true,
        false,
      ]);

      const rules = async () =>
        (
          await prisma.$queryRaw<Row[]>`
            SELECT conname::text AS "name" FROM pg_constraint
             WHERE conrelid = '"Recipe"'::regclass AND contype = 'c' ORDER BY 1`
        ).map((c) => c.name);
      const both = ['Recipe_creator_or_library', 'Recipe_library_allergens'];
      expect(await rules()).toEqual(both);

      await play('down.sql');
      expect(await rules()).toEqual([]);
      const gone = ['library_key', 'fiber', 'allergens_may_contain', 'source_name'];
      const as_before = persons.map((r) =>
        Object.fromEntries(Object.entries(r).filter(([k]) => !gone.includes(k))),
      );
      expect(await stored('Recipe', 'true ORDER BY "id"')).toEqual(as_before);
      expect(
        (await stored('SavedRecipe', '"user_id" = $1', ana.id)).map((s) => s.recipe_id),
      ).toEqual([samShared]);
      const links = await prisma.mealTemplate.findMany({
        where: { id: { in: [linked.id, own.id] } },
        orderBy: { name: 'asc' },
      });
      expect(links.map((m) => [m.name, m.recipe_id])).toEqual([
        ['With chili', null],
        ['With own', samOwn],
      ]);
      await expect(
        prisma.$executeRaw`UPDATE "Recipe" SET "created_by_id" = NULL WHERE "id" = ${samOwn}`,
      ).rejects.toThrow();
      expect([await allowed(samOwn), await allowed(kimShared)]).toEqual([true, false]);

      await play('migration.sql');
      expect(await rules()).toEqual(both);
      expect(await library()).toEqual([]);
      await insert({ ...chili, title: 'Three-Bean Chili' });
      expect([await allowed(samOwn), await allowed(chili.id), await allowed(kimShared)]).toEqual([
        true,
        true,
        false,
      ]);
    });
  });
});
