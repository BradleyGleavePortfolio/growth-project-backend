/**
 * RECIPES-LOAD-BE, live on the replayed migration chain: the loader of the app's recipes, and what a client then reads.
 *
 * The loader runs as it is run by hand, twice and at the same time, over a table that already holds a coach's recipe
 * and a recipe that is no longer in the file. Then the real controller, service and guards answer over HTTP; only the
 * check of the token's signature is replaced. Made-up people: coach Sam, and clients each with other allergies.
 * Gate: TEST_DATABASE_URL; no URL -> skip, except under CI=true (hard failure).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { readLibrary } from '../../scripts/recipes/file';
import { main, rowOf } from '../../scripts/recipes/load';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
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
type Answer = Record<string, unknown> & { id: string; title: string; library_key: string | null };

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
  const counts = (added: number, changed: number, same: number, gone: number) =>
    `92 recipes in the file, ${added} new, ${changed} changed, ${same} the same, ` +
    `${gone} in the table and no longer in the file`;
  /** Every row of the app and of Sam, whole, so that any change shows. */
  const table = () =>
    db.recipe.findMany({
      where: { OR: [{ library_key: { not: null } }, { created_by_id: people.get('Sam') }] },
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
    const { library_key: _key, allergens_may_contain: _may, ...dish } = rowOf(file[0]);
    // Sam's own recipe has the title of one of ours.
    const own = { ...dish, calories: 1, is_public: true, created_by_id: people.get('Sam') };
    await db.recipe.create({ data: own });
    await db.recipe.create({ data: { ...rowOf(file[1]), library_key: OLD_KEY, title: 'Old' } });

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
          cast<JwksVerifierService>({ verify: async (token: string) => ({ sub: token }) }),
          new Reflector(),
          cast<PtmService>({ emit: jest.fn() }),
        ),
      )
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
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

  it('counts first and writes nothing', async () => {
    const before = await table();
    const { code, said } = await load();
    expect([code, said]).toEqual([
      0,
      [`[recipes] dry run, nothing written: ${counts(92, 0, 0, 1)}`],
    ]);
    expect(await table()).toEqual(before);
    expect(await ours()).toBe(0);
  });

  it('without the rule that keeps allergens whole it writes nothing', async () => {
    const [{ rule }] = await db.$queryRaw<{ rule: string }[]>`
      SELECT pg_get_constraintdef(oid) AS rule FROM pg_constraint WHERE conname = 'Recipe_library_allergens'`;
    await db.$executeRawUnsafe('ALTER TABLE "Recipe" DROP CONSTRAINT "Recipe_library_allergens"');
    try {
      const { code, said } = await load('--confirm');
      expect([code, said.length]).toEqual([1, 1]);
      expect(said[0]).toContain('the migration 20270502014000_recipe_library is missing');
      expect(await ours()).toBe(0);
    } finally {
      await db.$executeRawUnsafe(
        `ALTER TABLE "Recipe" ADD CONSTRAINT "Recipe_library_allergens" ${rule}`,
      );
    }
  });

  it('two runs at once load every recipe once, and a third changes nothing', async () => {
    const before = await table();
    const both = await Promise.all([load('--confirm'), load('--confirm')]);
    const left = `[recipes] no longer in the file, left as it is: ${OLD_KEY}`;
    expect(both.map(({ code }) => code)).toEqual([0, 0]);
    expect(both.map(({ said }) => said).sort()).toEqual([
      [`[recipes] loaded: ${counts(0, 0, 92, 1)}`, left],
      [`[recipes] loaded: ${counts(92, 0, 0, 1)}`, left],
    ]);
    expect(await ours()).toBe(92);

    const loaded = await table();
    expect(loaded).toHaveLength(before.length + 92);
    expect(await load('--confirm')).toEqual({
      code: 0,
      said: [`[recipes] loaded: ${counts(0, 0, 92, 1)}`, left],
    });
    // The same rows with the same ids and the same updated_at; Sam's and the old one are among them.
    expect(await table()).toEqual(loaded);
    expect(loaded).toEqual(expect.arrayContaining(before));
  });

  it('mends the one row that differs and leaves bookmarks and all other rows alone', async () => {
    const [first, second] = keys;
    const where = { library_key: first };
    const right = await db.recipe.findUniqueOrThrow({ where });
    const data = { user_id: people.get('Ana') ?? '', recipe_id: right.id };
    const saved = await db.savedRecipe.create({ data });
    await db.recipe.update({
      where,
      data: { calories: 9, allergens: [], allergens_may_contain: [] },
    });
    await db.recipe.delete({ where: { library_key: second } });
    const others = (rows: Awaited<ReturnType<typeof table>>) =>
      rows.filter((r) => r.library_key !== first && r.library_key !== second);
    const before = others(await table());

    const { code, said } = await load('--confirm');
    expect([code, said[0]]).toEqual([0, `[recipes] loaded: ${counts(1, 1, 90, 1)}`]);
    const mended = await db.recipe.findUniqueOrThrow({ where });
    expect(mended).toEqual({ ...right, updated_at: mended.updated_at });
    expect(others(await table())).toEqual(before);
    expect(await db.savedRecipe.findUnique({ where: { id: saved.id } })).toEqual(saved);
  });

  it('a client without an allergy reads all of them, with the numbers and the steps', async () => {
    const list = await get<Answer[]>('Ana', '/recipes');
    expect(list.status).toBe(200);
    const read = new Map(list.body.map((r) => [r.library_key, r]));
    expect(keys.filter((key) => !read.has(key))).toEqual([]);

    for (const r of [file[0], file[91]]) {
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

  it.each(ALLERGEN_CODES)(
    'a client allergic to %s reads none that holds it or may',
    async (code) => {
      const safe = file.filter((r) => ![...r.contains, ...r.may_contain].includes(code));
      const { status, body } = await get<Answer[]>(code, '/recipes');
      expect(status).toBe(200);
      const read = body.flatMap((r) => (keys.includes(r.library_key ?? '') ? [r.library_key] : []));
      expect(read.sort()).toEqual(safe.map((r) => r.library_key).sort());
      expect(safe.length).toBeLessThan(92);
      expect(safe.length).toBeGreaterThan(0);

      const hidden = file.find((r) => !safe.includes(r));
      const row = await db.recipe.findUniqueOrThrow({
        where: { library_key: hidden?.library_key },
      });
      const one = await get<{ code?: string }>(code, `/recipes/${row.id}`);
      expect([one.status, JSON.stringify(one.body)]).toEqual([
        404,
        expect.stringContaining('RECIPE_HIDDEN_FOR_ALLERGENS'),
      ]);
    },
  );
});
