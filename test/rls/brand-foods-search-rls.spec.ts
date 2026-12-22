/**
 * BRAND-FOODS-BE, the live half of test/brand-foods-search.spec.ts: the real FoodService on this job's Postgres copy,
 * with the shared catalog production holds and real rows of the brand list (test/fixtures/brand-foods-search).
 *   P1 the 100 plain foods of test/food-score/foods.json: with the list loaded the same requests go out and a plain
 *      food keeps first place; P2 the same with both outside sources refusing;
 *   B1 both sources refusing: a store's and a chain's food is found first; B2 "market pantry" and "fairlife protien
 *      shake"; B3 a plain food typed as a chain sells it too; B4 odd input is only words;
 *   L1 a found list food is stored and read back; L2 saves at once store one row; L3 another member's own food with the
 *      same barcode is not given, shown or changed.
 * Outside calls are served from the answers saved under test/food-score/answers/, refused, or answered empty; nothing
 * reaches the network. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { brotliDecompressSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { FoodService, type FoodResult } from '../../src/food/food.service';
import type { PrismaService } from '../../src/prisma.service';
import { emptyList, loadListRows } from '../fixtures/brand-foods-search/list-rows';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('brand-foods-search-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const ROOT = join(__dirname, '..', '..');
const SCORE = join(ROOT, 'test', 'food-score');
const json = (path: string) => JSON.parse(readFileSync(path, 'utf8'));
const plainFoods: { typed: string; v11: boolean }[] = json(join(SCORE, 'foods.json')).rows;
const answers: Record<string, { status: number; body_file: string }> = json(
  join(SCORE, 'answers', 'index.json'),
);
/** The name of the shared catalog row or live row shown first, with its numbers. */
const shown = (f?: FoodResult) =>
  f && [f.name, f.brand_or_restaurant, f.serving_size_grams, Number(f.calories)];

(DB_URL ? describe : describe.skip)('BRAND-FOODS-BE on Postgres', () => {
  let prisma: PrismaClient;
  let sources: 'saved' | 'refuse' | 'empty' = 'saved';
  const asked: string[] = [];
  let fetchSpy: jest.SpyInstance;
  const keyBefore = process.env.USDA_API_KEY;
  /** A fresh service: its in-memory search cache starts empty. */
  const service = () => new FoodService(stub<PrismaService>(prisma));
  const search = async (typed: string, viewer: string = randomUUID()) =>
    service().search(typed, 50, viewer);

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const seeds: Record<string, unknown>[] = json(join(ROOT, 'prisma', 'data', 'seed-foods.json'));
    await prisma.foodItem.createMany({
      // The row prisma/seed-foods.ts creates for one seed food.
      data: seeds.map(({ brand, food_category, tags, ...food }) => ({
        ...stub<{ name: string; calories: number; protein_g: number; carbs_g: number }>(food),
        ...stub<{ fat_g: number; serving_size_grams: number; serving_description: string }>(food),
        brand_or_restaurant: stub<string | null>(brand),
        category: 'generic' as const,
        tags: [
          ...stub<string[]>(tags ?? []),
          `category:${String(food_category)}`,
          'seed:common-foods',
        ],
        search_aliases: [],
        nutrient_basis: 'PER_100G' as const,
      })),
    });
    const usdaFile = join(ROOT, 'prisma', 'data', 'usda-foods.jsonl.gz');
    await loadUsdaFoods(prisma, parseUsdaFoods(readFileSync(usdaFile)));
    process.env.USDA_API_KEY = 'brand-foods-search-saved-answers';
    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => {
      const url = String(input).replace(/&api_key=[^&]*/g, '');
      asked.push(url);
      if (sources === 'refuse') return new Response('{}', { status: 429 });
      if (sources === 'empty') return new Response('{}', { status: 200 });
      const a = answers[url];
      if (!a) throw new Error(`no saved answer for ${url}`);
      const body = brotliDecompressSync(readFileSync(join(SCORE, 'answers', a.body_file)));
      return new Response(new Uint8Array(body), { status: a.status });
    });
  }, 120_000);

  beforeEach(() => {
    sources = 'saved';
    asked.length = 0;
  });

  afterAll(async () => {
    fetchSpy?.mockRestore();
    if (keyBefore === undefined) delete process.env.USDA_API_KEY;
    else process.env.USDA_API_KEY = keyBefore;
    await prisma?.$disconnect();
  });

  /** The first row and the outside requests of each of the 100 searches. */
  async function hundred() {
    const first: [string, ReturnType<typeof shown>][] = [];
    asked.length = 0;
    for (const { typed } of plainFoods)
      first.push([typed, shown((await search(typed)).results[0])]);
    return { first, asked: [...asked].sort() };
  }

  const rest: ['saved' | 'refuse', string][] = [
    [
      'saved',
      'P1 the 100 plain foods: the same first food and the same requests with the list loaded',
    ],
    ['refuse', 'P2 the 100 plain foods with both sources refusing: the same first food'],
  ];
  it.each(rest)(
    '%s: %s',
    async (mode) => {
      sources = mode;
      await emptyList(prisma);
      const before = await hundred();
      expect(await loadListRows(prisma)).toBeGreaterThan(5000);
      const after = await hundred();
      expect(after.asked).toEqual(before.asked);
      const plain = new Set(plainFoods.filter((r) => !r.v11).map((r) => r.typed));
      const found = (o: typeof before) => o.first.filter(([typed, f]) => plain.has(typed) && f);
      const kept = new Set(found(before).map(([typed]) => typed));
      expect(found(after).filter(([typed]) => kept.has(typed))).toEqual(found(before));
    },
    240_000,
  );

  const firstOf = async (typed: string) => (await search(typed)).results[0];

  it('B1 both sources refusing: a brand, a store and a chain are found first, and are not cached', async () => {
    sources = 'refuse';
    await emptyList(prisma);
    expect(
      (await search('kirkland peanut butter')).results.map((f) => f.brand_or_restaurant),
    ).not.toContain('Kirkland Signature');
    await loadListRows(prisma);
    for (const [typed, brand] of [
      ['costco protein bar', /kirkland/i],
      ['kirkland peanut butter', /kirkland/i],
      ['premier protein chocolate shake', /premier/i],
      ['fairlife protein shake', /fairlife/i],
    ] as const) {
      const f = await firstOf(typed);
      expect([typed, f?.id, f?.brand_or_restaurant]).toEqual([
        typed,
        expect.stringMatching(/^(off|usda)_/),
        expect.stringMatching(brand),
      ]);
      expect([f.basic_food, f.tags, f.image_url, f.nutrient_basis]).toEqual([
        false,
        [],
        null,
        'PER_100G',
      ]);
    }
  }, 60_000);

  it('B2 "market pantry" is its brand; "fairlife protien shake" is corrected, and stays as typed while USDA refuses', async () => {
    await loadListRows(prisma);
    sources = 'empty';
    const market = await search('market pantry');
    expect(market.corrected_query).toBeUndefined();
    expect(market.results.slice(0, 5).map((f) => f.brand_or_restaurant?.toLowerCase())).toEqual(
      Array(5).fill('market pantry'),
    );
    const fairlife = await search('Fairlife protien shake');
    expect(fairlife.corrected_query).toBe('fairlife protein shake');
    expect(fairlife.results[0].brand_or_restaurant).toMatch(/fairlife/i);
    sources = 'refuse';
    expect((await search('Fairlife protien shake')).corrected_query).toBeUndefined();
  }, 60_000);

  it('B3 a plain food typed as a chain or a brand names it too keeps the first place it had', async () => {
    sources = 'refuse';
    for (const typed of ['hash browns', 'cheeseburger', 'ground beef 90/10']) {
      await emptyList(prisma);
      const before = shown(await firstOf(typed));
      await loadListRows(prisma);
      expect([typed, shown(await firstOf(typed))]).toEqual([typed, before]);
    }
  }, 60_000);

  it('B4 one letter, quotes, tsquery signs and SQL are only words', async () => {
    const rows = await loadListRows(prisma);
    sources = 'refuse';
    for (const typed of [
      "'; DROP TABLE brand_foods; --",
      'a & | ! :* (',
      'q',
      '%%',
      "quest\\' bar",
    ]) {
      await expect(search(typed)).resolves.toBeDefined();
    }
    expect(await prisma.brandFood.count()).toBe(rows);
  }, 60_000);

  it('L1 a found list food is stored once, checked and tagged, with the numbers shown', async () => {
    await loadListRows(prisma);
    sources = 'refuse';
    const viewer = randomUUID();
    const listed = (await search('starbucks', viewer)).results.concat(
      (await search('quest bar', viewer)).results,
    );
    const off = listed.find((f) => f.id.startsWith('off_'));
    const usda = (await search('whole foods greek yogurt', viewer)).results.find((f) =>
      f.id.startsWith('usda_'),
    );
    if (!off || !usda) throw new Error('the fixture holds no such food');
    for (const f of [off, usda]) {
      const id = await service().resolveOrImportId(f.id, viewer);
      expect(await service().resolveOrImportId(f.id, viewer)).toBe(id);
      const row = await prisma.foodItem.findUniqueOrThrow({ where: { id } });
      expect(row.tags).toEqual(expect.arrayContaining([f.id.replace('_', ':'), 'truth:checked']));
      expect([
        row.name,
        row.created_by_user_id,
        Number(row.calories),
        Number(row.protein_g),
      ]).toEqual([f.name, null, f.calories, f.protein_g]);
    }
  }, 60_000);

  it('L2 eight saves of one new food at once store one row, for each source', async () => {
    await loadListRows(prisma);
    sources = 'refuse';
    const shownNow = (await search('whole foods orange juice')).results.concat(
      (await search('chobani vanilla greek yogurt')).results,
    );
    for (const source of ['usda', 'off']) {
      const id = String(shownNow.find((f) => f.id.startsWith(`${source}_`))?.id);
      const ids = await Promise.all(
        Array.from({ length: 8 }, () => service().resolveOrImportId(id, randomUUID())),
      );
      expect([source, new Set(ids).size]).toEqual([source, 1]);
      expect(await prisma.foodItem.count({ where: { tags: { has: id.replace('_', ':') } } })).toBe(
        1,
      );
    }
  }, 60_000);

  it("L3 another member's own food with the same barcode is not given, shown or changed", async () => {
    await loadListRows(prisma);
    sources = 'refuse';
    const owner = await prisma.user.create({
      data: {
        id: randomUUID(),
        supabase_id: randomUUID(),
        email: `${randomUUID()}@example.com`,
        name: 'Owner',
      },
    });
    const listed = (await search('kirkland peanut butter')).results.find((f) =>
      f.id.startsWith('off_'),
    );
    if (!listed) throw new Error('the fixture holds no such food');
    const own = await prisma.foodItem.create({
      data: {
        name: 'Zzyva own jar',
        category: 'generic',
        serving_description: '100 g',
        serving_size_grams: 100,
        calories: 600,
        protein_g: 20,
        carbs_g: 20,
        fat_g: 48,
        tags: [],
        search_aliases: [],
        barcode: listed.id.slice(4),
        nutrient_basis: 'PER_100G',
        created_by_user_id: owner.id,
      },
    });
    const other = randomUUID();
    await expect(service().resolveOrImportId(listed.id, other)).rejects.toThrow();
    await expect(service().resolveOrImportId(own.id, other)).rejects.toThrow('not found');
    expect((await search('zzyva own jar', other)).results).toEqual([]);
    expect((await search('zzyva own jar', owner.id)).results.map((f) => f.id)).toEqual([own.id]);
    expect(await prisma.foodItem.findUnique({ where: { id: own.id } })).toEqual(own);
  }, 60_000);
});
