/**
 * RECIPES-LOAD-BE, live on the replayed migration chain: the loader of the app's recipes, and what a client then reads.
 *
 * The loader runs as it is run by hand, twice and at the same time, over a table that already holds a coach's recipe
 * and a recipe that is no longer in the file: that one is withdrawn, and stays where something points at it. Then the real controller, service and guards answer over HTTP; only the
 * check of the token's signature is replaced. Made-up people: coach Sam, and clients each with other allergies.
 * Gate: TEST_DATABASE_URL; no URL -> skip, except under CI=true (hard failure).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import * as foods from '../../scripts/recipes/check-foods';
import { readLibrary } from '../../scripts/recipes/file';
import { main, rowOf } from '../../scripts/recipes/load';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { ALLERGEN_CODES } from '../../src/recipes/allergens';
import { RecipesController } from '../../src/recipes/recipes.controller';
import { RecipesService } from '../../src/recipes/recipes.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('recipes-load-rls: CI=true but no TEST_DATABASE_URL; not skipping.');
}

const file = readLibrary();
const keys = file.map((r) => r.library_key);
const OLD_KEY = 'tgp/no-longer-in-the-file';
type Answer = Record<string, unknown> & {
  id: string;
  title: string;
  library_key: string | null;
};

(DB_URL ? describe : describe.skip)('RECIPES-LOAD-BE: the loader on a real database', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const prisma = cast<PrismaService>(db);
  const people = new Map<string, string>();
  let app: INestApplication | undefined;
  let url = '';

  const load = async (...more: string[]) => {
    const said: string[] = [];
    const log = (line: string) => void said.push(line);
    const code = await main(['--database-url', DB_URL, ...more], { log });
    return { code, said };
  };
  const counts = (added: number, changed: number, same: number, gone: number, before: number) =>
    `107 recipes in the file, ${added} new, ${changed} changed, ${same} the same, ` +
    `${gone} withdrawn, ${before} withdrawn before`;
  /** The first line of a run, which names the database, and one line for every recipe that is new. */
  const database = (held: number) =>
    `[recipes] database "${new URL(DB_URL ?? '').pathname.slice(1)}", ${held} recipes of the app in it`;
  const allNew = file.map((r) => `[recipes] new: ${r.library_key}, ${r.title}`);
  const withdrawn = `[recipes] withdrawn: ${OLD_KEY}, Old`;
  /** Every row of the app and of Sam, whole, so that any change shows. */
  const table = () =>
    db.recipe.findMany({
      where: {
        OR: [{ library_key: { not: null } }, { created_by_id: people.get('Sam') }],
      },
      orderBy: { id: 'asc' },
    });
  const ours = () => db.recipe.count({ where: { library_key: { in: keys } } });
  const clear = async () => {
    const gone = { library_key: { in: [...keys, OLD_KEY] } };
    await db.savedRecipe.deleteMany({ where: { recipe: gone } });
    await db.recipe.deleteMany({ where: gone });
  };
  const person = async (name: string, restrictions: string[] = []) => {
    const id = randomUUID();
    await db.user.create({
      data: {
        id,
        supabase_id: id,
        email: `rlb-${id}@example.test`,
        name,
        role: name === 'Sam' ? 'coach' : 'student',
        coach_id: people.get('Sam') ?? null,
        // The sign-in guard lets a client in only with an age of 16 or more.
        profile: {
          create: {
            date_of_birth: new Date('1990-01-01T00:00:00.000Z'),
            dietary_restrictions: restrictions,
          },
        },
      },
    });
    people.set(name, id);
  };
  const get = async <T>(who: string, path: string): Promise<{ status: number; body: T }> => {
    const headers = { authorization: `Bearer ${people.get(who)}` };
    const res = await fetch(`${url}${path}`, { headers });
    return { status: res.status, body: cast<T>(await res.json()) };
  };

  beforeAll(async () => {
    await clear();
    await person('Sam');
    await person('Ana');
    for (const code of ALLERGEN_CODES) await person(code, [code]);
    await person('Kosher', ['Kosher only']);
    const { library_key: _key, allergens_may_contain: _may, ...dish } = rowOf(file[0]);
    // Sam's own recipe has the title of one of ours.
    const own = {
      ...dish,
      calories: 1,
      is_public: true,
      created_by_id: people.get('Sam'),
    };
    await db.recipe.create({ data: own });
    await db.recipe.create({
      data: { ...rowOf(file[1]), library_key: OLD_KEY, title: 'Old' },
    });

    const module = await Test.createTestingModule({
      controllers: [RecipesController],
      providers: [
        { provide: RecipesService, useValue: new RecipesService(prisma) },
        { provide: PrismaService, useValue: prisma },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      // The real guard; the token is the subject, in place of the signature check.
      .useValue(
        new JwtAuthGuard(
          prisma,
          cast<JwksVerifierService>({
            verify: async (token: string) => ({ sub: token }),
          }),
          new Reflector(),
          cast<PtmService>({ emit: jest.fn() }),
        ),
      )
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({
        whitelist: true,
        forbidNonWhitelisted: true,
        transform: true,
      }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  });
  afterAll(async () => {
    await app?.close();
    await clear();
    await db.$disconnect();
  });

  it('looks first: names the database and every recipe, and writes nothing', async () => {
    const before = await table();
    const { code, said } = await load();
    expect([code, said]).toEqual([
      0,
      [
        ...[database(1), ...allNew, withdrawn],
        `[recipes] look, nothing written: ${counts(107, 0, 0, 1, 0)}`,
      ],
    ]);
    expect(await table()).toEqual(before);
    expect(await ours()).toBe(0);
  });

  it.each(['missing', 'there, but not checked against the rows'])(
    'with the rule that keeps allergens whole %s, it writes nothing',
    async (how) => {
      const [{ rule }] = await db.$queryRaw<{ rule: string }[]>`
        SELECT pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE conname = 'Recipe_library_allergens'`;
      const drop = 'ALTER TABLE "Recipe" DROP CONSTRAINT IF EXISTS "Recipe_library_allergens"';
      const add = `ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_library_allergens" ${rule}`;
      await db.$executeRawUnsafe(drop);
      try {
        if (how !== 'missing') await db.$executeRawUnsafe(`${add} NOT VALID`);
        const { code, said } = await load('--confirm');
        expect([code, said.length]).toEqual([1, 1]);
        expect(said[0]).toContain('the migration 20270502014000_recipe_library is missing');
        expect(await ours()).toBe(0);
      } finally {
        await db.$executeRawUnsafe(drop);
        await db.$executeRawUnsafe(add);
      }
    },
  );

  it('two runs at once load every recipe once and withdraw the old one, and a third changes nothing', async () => {
    const before = await table();
    const both = await Promise.all([load('--confirm'), load('--confirm')]);
    const again = [database(108), `[recipes] loaded: ${counts(0, 0, 107, 0, 1)}`];
    expect(both.map(({ code }) => code)).toEqual([0, 0]);
    expect(both.map(({ said }) => said).sort((x, y) => x.length - y.length)).toEqual([
      again,
      [database(1), ...allNew, withdrawn, `[recipes] loaded: ${counts(107, 0, 0, 1, 0)}`],
    ]);
    expect(await ours()).toBe(107);

    const loaded = await table();
    expect(loaded).toHaveLength(before.length + 107);
    expect(await load('--confirm')).toEqual({ code: 0, said: again });
    // The same rows with the same ids and the same updated_at. Sam's is untouched, the old one only offered no more.
    expect(await table()).toEqual(loaded);
    const old = loaded.find((r) => r.library_key === OLD_KEY);
    expect(loaded).toEqual(
      expect.arrayContaining(
        before.map((r) =>
          r.library_key === OLD_KEY ? { ...r, is_public: false, updated_at: old?.updated_at } : r,
        ),
      ),
    );
  });

  it('mends the one row that differs and leaves bookmarks and all other rows alone', async () => {
    const [first, second] = file;
    const where = { library_key: first.library_key };
    const right = await db.recipe.findUniqueOrThrow({ where });
    const data = { user_id: people.get('Ana') ?? '', recipe_id: right.id };
    const saved = await db.savedRecipe.create({ data });
    await db.recipe.update({
      where,
      data: { calories: 9, allergens: [], allergens_may_contain: [] },
    });
    await db.recipe.delete({ where: { library_key: second.library_key } });
    const others = (rows: Awaited<ReturnType<typeof table>>) =>
      rows.filter((r) => ![first.library_key, second.library_key].includes(r.library_key ?? ''));
    const before = others(await table());

    const { code, said } = await load('--confirm');
    const what = ['calories', ...(right.allergens.length ? ['allergens'] : [])];
    if (right.allergens_may_contain.length) what.push('allergens_may_contain');
    expect([code, said]).toEqual([
      0,
      [
        database(107),
        `[recipes] new: ${second.library_key}, ${second.title}`,
        `[recipes] changed: ${first.library_key}, ${first.title} (${what.join(', ')})`,
        `[recipes] loaded: ${counts(1, 1, 105, 0, 1)}`,
      ],
    ]);
    const mended = await db.recipe.findUniqueOrThrow({ where });
    expect(mended).toEqual({ ...right, updated_at: mended.updated_at });
    expect(others(await table())).toEqual(before);
    expect(await db.savedRecipe.findUnique({ where: { id: saved.id } })).toEqual(saved);
    await db.savedRecipe.delete({ where: { id: saved.id } });
  });

  describe('a recipe that leaves the file, comes back, or gets a new key', () => {
    const gone = file.find((r) => r.tags.includes('meal-prep')) ?? file[0];
    const rest = file.filter((r) => r !== gone);
    const { recipes: lines, ...table } = foods.readTable();
    /** A load after somebody changed both files: the recipes, and the working table beside them. */
    const loadOf = async (recipes: typeof file) => {
      const known = recipes.map((r) => [r.library_key, lines[r.library_key]]);
      const both = { ...table, recipes: Object.fromEntries(known) };
      jest.spyOn(foods, 'readTable').mockReturnValue(both);
      const said: string[] = [];
      const args = ['--database-url', DB_URL ?? '', '--confirm'];
      const log = (line: string) => void said.push(line);
      const code = await main(args, { log, read: () => recipes });
      expect([code, said[said.length - 1]]).toEqual([0, expect.stringContaining('loaded')]);
      return said.slice(1, -1);
    };
    const prep = new PrepGuideService(prisma);
    const meals = new RealMealPlansService(prisma);
    const viewer = (who: string, role: 'student' | 'coach') => ({
      ...{ id: people.get(who) ?? '', role },
      coach_id: who === 'Sam' ? null : (people.get('Sam') ?? null),
    });
    const food = { calories_kcal: 1, protein_g: 1, carbs_g: 1, fats_g: 1 };
    const link = (recipe_id: string) =>
      meals.createTemplate(people.get('Sam') ?? '', {
        name: 'Night',
        recipe_id,
        ...food,
      });
    /** Where Ana meets the recipe: the two that offer it, and the three that hold it already. */
    const places = async (id: string) => {
      const has = (rows: readonly { id?: unknown }[]) => rows.some((r) => r.id === id);
      const day = await meals.getTodayForClient(people.get('Ana') ?? '');
      return {
        list: has((await get<Answer[]>('Ana', '/recipes')).body),
        link: await link(id).then(
          () => true,
          () => false,
        ),
        saved: has((await get<Answer[]>('Ana', '/recipes/saved')).body),
        page: (await get('Ana', `/recipes/${id}`)).status,
        day: day.assignments[0].daily_meal_plan.slots[0].recipe_id === id,
      };
    };
    afterAll(() => jest.restoreAllMocks());
    const everywhere = {
      list: true,
      link: true,
      saved: true,
      page: 200,
      day: true,
    };
    const row = (key: string) =>
      db.recipe.findUniqueOrThrow({
        where: { library_key: key },
        include: { saved_by: true },
      });

    it('taken out of the file it is offered nowhere, and the bookmark, the page and the day keep it', async () => {
      const { id } = await row(gone.library_key);
      const [ana, sam] = [people.get('Ana') ?? '', people.get('Sam') ?? ''];
      await db.savedRecipe.create({ data: { user_id: ana, recipe_id: id } });
      const meal = await link(id);
      const slots = {
        create: [{ slot_label: 'dinner', order: 0, meal_template_id: meal.id }],
      };
      const plan = await db.dailyMealPlan.create({
        data: { coach_id: sam, name: 'Day', slots },
      });
      await db.dailyMealPlanAssignment.create({
        data: {
          ...{
            client_id: ana,
            daily_meal_plan_id: plan.id,
            assigned_by_coach_id: sam,
          },
          starts_on: new Date('2026-01-01'),
        },
      });
      expect(await places(id)).toEqual(everywhere);

      expect(await loadOf(rest)).toEqual([
        `[recipes] withdrawn: ${gone.library_key}, ${gone.title}`,
      ]);
      expect(await places(id)).toEqual({
        ...everywhere,
        list: false,
        link: false,
      });
      // Twelve weeks of suggestions, and it is in none of them.
      const stranger = {
        ...viewer('Ana', 'student'),
        id: randomUUID(),
        coach_id: null,
      };
      for (let week = 0; week < 12; week += 1) {
        const monday = new Date(Date.UTC(2026, 11, 21 + 7 * week)).toISOString().slice(0, 10);
        const guide = await prep.getWeeklyPrepGuide(stranger, monday);
        expect([guide.source, guide.recipes.length]).toEqual(['suggested', 3]);
        expect(guide.recipes.map((r) => r.id)).not.toContain(id);
      }
    });

    it('back in the file, the same row is offered again', async () => {
      const before = await row(gone.library_key);
      expect(await loadOf(file)).toEqual([
        `[recipes] changed: ${gone.library_key}, ${gone.title} (is_public)`,
      ]);
      const after = await row(gone.library_key);
      expect(after).toEqual({
        ...before,
        is_public: true,
        updated_at: after.updated_at,
      });
      expect(await places(after.id)).toEqual(everywhere);
    });

    it('with a new key the row, the bookmark and the day go on, and the title is there once', async () => {
      const before = await row(gone.library_key);
      const others = { title: gone.title, library_key: { not: null } };
      // The checks know a recipe by its key, so the row is given the old key here, not the file a new one.
      const old = `${gone.library_key}-before`;
      await db.recipe.update({
        where: { id: before.id },
        data: { library_key: old },
      });
      expect(await loadOf(file)).toEqual([
        `[recipes] changed: ${gone.library_key}, ${gone.title}, before ${old} (library_key)`,
      ]);
      const after = await row(gone.library_key);
      expect(after).toEqual({ ...before, updated_at: after.updated_at });
      expect(await db.recipe.count({ where: others })).toBe(1);
      expect(await places(after.id)).toEqual(everywhere);
    });
  });

  it('a client without an allergy reads all of them, with the numbers and the steps', async () => {
    const list = await get<Answer[]>('Ana', '/recipes');
    expect(list.status).toBe(200);
    const read = new Map(list.body.map((r) => [r.library_key, r]));
    expect(keys.filter((key) => !read.has(key))).toEqual([]);

    for (const r of [file[0], file[106]]) {
      const one = await get<Answer>('Ana', `/recipes/${read.get(r.library_key)?.id}`);
      expect(one.status).toBe(200);
      expect(one.body).toMatchObject({
        title: r.title,
        servings: r.servings,
        calories: r.calories,
        protein: r.protein,
        carbs: r.carbs,
        fat: r.fat,
        fiber: r.fiber,
        ingredients: r.ingredients,
        instructions: r.instructions,
        source_name: r.source_name,
        allergens_may_contain: r.may_contain,
      });
    }
  });

  it('Kosher only: over the weeks the guide suggests every other dish, none with pork, shellfish, or meat and dairy', async () => {
    const fits = file.filter(
      (r) =>
        r.tags.includes('meal-prep') &&
        !r.tags.includes('has-pork') &&
        ![...r.contains, ...r.may_contain].includes('shellfish') &&
        (r.tags.includes('pescatarian') || !r.contains.includes('dairy')),
    );
    const prep = new PrepGuideService(prisma);
    const kosher = { id: people.get('Kosher') ?? '', role: 'student' as const, coach_id: null };
    const seen = new Set<string | null>();
    for (let week = 0; week * 3 < fits.length + 3; week += 1) {
      const monday = new Date(Date.UTC(2026, 11, 21 + 7 * week)).toISOString().slice(0, 10);
      const guide = await prep.getWeeklyPrepGuide(kosher, monday);
      expect(guide.source).toBe('suggested');
      guide.recipes.forEach((r) => seen.add(r.library_key));
    }
    expect([...seen].sort()).toEqual(fits.map((r) => r.library_key).sort());
    expect(seen).not.toContain('tgp/beef-lasagna');
    expect(file.find((r) => r.library_key === 'tgp/beef-lasagna')?.tags).toContain('meal-prep');
  });

  it.each(ALLERGEN_CODES)(
    'a client allergic to %s reads none that holds it or may',
    async (code) => {
      const safe = file.filter((r) => ![...r.contains, ...r.may_contain].includes(code));
      const { status, body } = await get<Answer[]>(code, '/recipes');
      expect(status).toBe(200);
      const read = body.flatMap((r) => (keys.includes(r.library_key ?? '') ? [r.library_key] : []));
      expect(read.sort()).toEqual(safe.map((r) => r.library_key).sort());
      expect(safe.length).toBeGreaterThan(0);

      const hidden = file.find((r) => !safe.includes(r));
      // The one dish with shrimp left the library: of shellfish there is nothing to hide.
      expect([code, hidden === undefined]).toEqual([code, code === 'shellfish']);
      if (!hidden) return;
      const row = await db.recipe.findUniqueOrThrow({
        where: { library_key: hidden.library_key },
      });
      const one = await get<{ code?: string }>(code, `/recipes/${row.id}`);
      expect([one.status, JSON.stringify(one.body)]).toEqual([
        404,
        expect.stringContaining('RECIPE_HIDDEN_FOR_ALLERGENS'),
      ]);
    },
  );
});
