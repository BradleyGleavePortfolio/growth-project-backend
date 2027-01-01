/**
 * BRAND-FOODS-BE, the live half of test/brand-foods-search.spec.ts: the real FoodService on this job's Postgres copy,
 * with the shared catalog production holds and real rows of the brand list (test/fixtures/brand-foods-search).
 *   P1 the 100 plain foods of test/food-score/foods.json: with the list loaded the same requests go out and a plain
 *      food keeps first place; P2 the same with both outside sources refusing; P3 a brand's food the catalog holds
 *      keeps the first place it has without the list, before and after one log of a list row; P4 a small word and a
 *      count in front, P5 a last word half typed, as the phone asks, P7 "dried" for "dry": today's first food; P6 the
 *      small words the service knows are the ones Postgres drops (each word's root: food-word-root-rls.spec.ts);
 *   B1 both sources refusing: a brand's and a store's food is found first; B2 "market pantry" and "fairlife protien
 *      shake"; B3 a plain food typed as a chain sells it too; B4 odd input is only words;
 *   L1 a found list food is stored and read back; L2 saves at once store one row; L3 another member's own food with the
 *      same barcode is not given, shown or changed; L4 a stored copy of a list row takes no catalog row's place; L5 a
 *      list food logged while its own product page answers stays a list row for everybody;
 *   S1 USDA's rows are read beside thousands of Open Food Facts rows, and a food named with its brand is among them;
 *   S2 a read past its time limit is stopped in the database, so its connection comes back.
 * Outside calls are served from the answers saved under test/food-score/answers/, refused, or answered empty; nothing
 * reaches the network. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { brotliDecompressSync } from 'zlib';
import { Prisma, PrismaClient } from '@prisma/client';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { searchBrandFoods } from '../../src/brand-foods/brand-foods.read';
import { readableName } from '../../src/food/food-names';
import * as food from '../../src/food/food.service';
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
  let page: Record<string, unknown> | null = null; // what Open Food Facts' product page answers, whatever a search does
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
      if (page && url.includes('/api/v2/product/'))
        return new Response(JSON.stringify({ product: page }), { status: 200 });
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
    page = null;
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

  it("B1 both sources refusing: a brand and a store are found first, and of a store's bars one whose portion is known", async () => {
    sources = 'refuse';
    await emptyList(prisma);
    expect(
      (await search('kirkland peanut butter')).results.map((f) => f.brand_or_restaurant),
    ).not.toContain('Kirkland Signature');
    await loadListRows(prisma);
    for (const [typed, brand] of [
      ['costco protein bar', /^Costco Companies Inc\.$/],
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
    // These rows of Kirkland Signature's bars are of 100 g, and the maker's own row is one bar. With its bar stated, as in
    // the whole list, Kirkland's plain "Protein Bar" is first.
    const portion = (f: FoodResult) => [f.name, f.serving_size_grams, f.calories];
    const ofMaker = await firstOf('costco protein bar');
    expect(portion(ofMaker)).toEqual(['Chocolate Peanut Butter Chunk Protein Bar', 60, 317]);
    await prisma.$executeRaw`UPDATE "brand_foods" SET "serving_description" = '1 bar (60 g)', "serving_size_grams" = 60
      WHERE "brand" = 'Kirkland Signature' AND "name" = 'Protein Bar'`;
    const ofStore = await firstOf('costco protein bar');
    expect(ofStore.brand_or_restaurant).toBe('Kirkland Signature');
    expect(portion(ofStore)).toEqual(['Protein Bar', 60, 317]);
  }, 60_000);

  it('B2 "market pantry" is its brand; "fairlife protien shake" is corrected, also while USDA refuses', async () => {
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
    const refused = await search('Fairlife protien shake');
    expect(refused.corrected_query).toBe('fairlife protein shake');
    expect(refused.results[0].brand_or_restaurant).toMatch(/fairlife/i);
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

  it('L1 a found list food is stored once, checked and tagged, with the numbers shown and the name of its source, which is shown as a name reads', async () => {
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
    const names: string[][] = [];
    for (const f of [off, usda]) {
      const id = await service().resolveOrImportId(f.id, viewer);
      expect(await service().resolveOrImportId(f.id, viewer)).toBe(id);
      const row = await prisma.foodItem.findUniqueOrThrow({ where: { id } });
      expect(row.tags).toEqual(expect.arrayContaining([f.id.replace('_', ':'), 'truth:checked']));
      expect([
        readableName(row.name),
        row.created_by_user_id,
        Number(row.calories),
        Number(row.protein_g),
      ]).toEqual([f.name, null, f.calories, f.protein_g]);
      names.push([row.name, f.name]);
    }
    expect(names[1]).toEqual([
      'WHOLE FOODS MARKET, GREEK YOGURT, STRAWBERRY, STRAWBERRY',
      'Whole Foods Market, Greek Yogurt, Strawberry',
    ]);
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

  it("L4 stored copies of list rows take no catalog row's place, and never make the catalog answer alone", async () => {
    await emptyList(prisma);
    sources = 'empty';
    const before = await search('banana');
    const copy = (i: number) => ({
      name: 'Banana',
      brand_or_restaurant: `Brand ${i}`,
      category: 'generic' as const,
      serving_description: '100 g',
      serving_size_grams: 100,
      calories: 89,
      protein_g: 1.1,
      carbs_g: 22.8,
      fat_g: 0.3,
      tags: [`off:99000${i}`, 'truth:checked', 'truth:brand-list'],
      search_aliases: [],
      nutrient_basis: 'PER_100G' as const,
    });
    await prisma.foodItem.createMany({ data: Array.from({ length: 45 }, (_, i) => copy(i)) });
    asked.length = 0;
    const after = await search('banana');
    const catalog = after.results.filter((f) => !f.tags.includes('truth:brand-list'));
    expect(catalog).toEqual(before.results);
    expect(after.results[0]).toEqual(before.results[0]);
    await prisma.foodItem.deleteMany({ where: { tags: { has: 'truth:brand-list' } } });
  }, 60_000);

  const addRow = (key: string, name: string, brand: string, kcal: number) => prisma.$executeRaw`
    INSERT INTO "brand_foods" ("source_key", "name", "brand", "calories", "protein_g", "carbs_g", "fat_g",
      "serving_description", "serving_size_grams", "source_file_date")
    VALUES (${key}, ${name}, ${brand}, ${kcal}, 0, ${kcal / 4}, 0, ${'1 cup'}, 50, '2026-10-29'::date)`;

  it.each(['empty', 'refuse'] as const)(
    "P3 a brand's food the catalog holds keeps its first place, before and after one log, and the list's food is named as a name reads (sources: %s)",
    async (mode) => {
      sources = mode;
      await emptyList(prisma);
      for (const [typed, name, brand, read] of [
        [
          'velveeta',
          'VELVEETA, CHEESY MASHED POTATOES',
          'Kraft Heinz Foods Company',
          'Velveeta, Cheesy Mashed Potatoes',
        ],
        ['snickers', 'SNICKERS, PUMPKIN', 'Mars Chocolate North America LLC', 'Snickers, Pumpkin'],
        [
          'milky way',
          'MILKY WAY, ICE CREAM BARS',
          'Mars Chocolate North America LLC',
          'Milky Way, Ice Cream Bars',
        ],
        [
          'cracker barrel coleslaw',
          'CREAMY COLESLAW',
          'CRACKER BARREL, Kraft Heinz Foods',
          'Creamy Coleslaw',
        ],
      ]) {
        const before = shown(await firstOf(typed));
        await addRow('usda-branded:7700001', name, brand, 340);
        const listed = await search(typed);
        await service().resolveOrImportId('usda_7700001', randomUUID());
        const logged = await search(typed);
        await prisma.foodItem.deleteMany({ where: { tags: { has: 'usda:7700001' } } });
        await emptyList(prisma);
        expect(listed.results.map((f) => f.name)).toContain(read);
        expect([typed, shown(listed.results[0])]).toEqual([typed, before]);
        expect([typed, shown(logged.results[0])]).toEqual([typed, before]);
      }
    },
    60_000,
  );

  const asTyped: [string, string[]][] = [
    [
      'P4 a small word and a count in front name no food',
      ['1 cup of cottage cheese', 'a banana', 'an avocado', 'a bagel'],
    ],
    [
      'P5 the last word half typed, as the phone asks',
      [
        'burger king french fri',
        '80 20 ground bee',
        'ground chic',
        'tuna in wat',
        'chobani vanilla greek yog',
      ],
    ],
    ['P7 "dried" and "dry" are one word, as in the word search', ['dried pasta', 'dried soup']],
  ];
  it.each(
    asTyped.flatMap(([name, typed]) =>
      (['empty', 'refuse'] as const).map((mode) => [name, mode, typed] as const),
    ),
  )(
    '%s: the same first food with the list loaded (sources: %s)',
    async (_name, mode, typed) => {
      sources = mode;
      const firsts = async () => {
        const rows: [string, ReturnType<typeof shown>][] = [];
        for (const q of typed) rows.push([q, shown(await firstOf(q))]);
        return rows;
      };
      await emptyList(prisma);
      const today = await firsts();
      expect(today.every(([, f]) => f)).toBe(true);
      await loadListRows(prisma);
      expect(await firsts()).toEqual(today);
    },
    60_000,
  );

  it('P6 the small words the service knows are the ones the word search drops', async () => {
    await loadListRows(prisma);
    const known = [...(stub<{ SMALL_WORDS?: ReadonlySet<string> }>(food).SMALL_WORDS ?? [])].sort();
    const dropped = async (words: Prisma.Sql) =>
      (
        await prisma.$queryRaw<{ w: string }[]>`
          SELECT w FROM (${words}) t(w) WHERE to_tsquery('english', w || ':*')::text = '' ORDER BY w COLLATE "C"`
      ).map((r) => r.w);
    expect(await dropped(Prisma.sql`SELECT unnest(${known}::text[])`)).toEqual(known);
    // Every word of the catalog and the list, at every letter it is typed with.
    const typed = Prisma.sql`
      SELECT DISTINCT left(w, n) FROM (
        SELECT DISTINCT unnest(regexp_split_to_array(lower(name || ' ' || coalesce(brand, '')), '[^[:alnum:]]+')) w
        FROM (SELECT name, brand FROM brand_foods
              UNION ALL SELECT name, brand_or_restaurant FROM "FoodItem") f
      ) x, generate_series(1, length(w)) n`;
    const found = await dropped(typed);
    expect(found.length).toBeGreaterThan(60);
    expect(found.filter((w) => !known.includes(w))).toEqual([]);
  }, 60_000);

  it('L5 a list food logged while its own product page answers stays a list row for everybody', async () => {
    sources = 'refuse';
    const typed = 'ground beef 90/10';
    await emptyList(prisma);
    const before = shown(await firstOf(typed));
    await addRow('off:0000000007701', '90 10 Ground Beef', 'Northpeak', 170);
    page = {
      code: '0000000007701',
      product_name: '90 10 Ground Beef',
      brands: 'Northpeak',
      nutriments: {
        'energy-kcal_100g': 170,
        proteins_100g: 20,
        carbohydrates_100g: 0,
        fat_100g: 10,
      },
    };
    const id = await service().resolveOrImportId('off_0000000007701', randomUUID());
    const found = await search(typed);
    await prisma.foodItem.delete({ where: { id } });
    await emptyList(prisma);
    expect(shown(found.results[0])).toEqual(before);
    expect(found.results.find((f) => f.id === id)?.tags).toContain('truth:brand-list');
  }, 60_000);

  const addRows = (source: string, n: number, name: string, brand: string) => prisma.$executeRaw`
    INSERT INTO "brand_foods" ("source_key", "name", "brand", "calories", "protein_g", "carbs_g", "fat_g",
      "serving_description", "serving_size_grams", "source_file_date")
    SELECT ${source} || lpad(i::text, 7, '0'), replace(${name}, '#', i::text), ${brand}, 100, 5, 10, 4, '1 cup', 240,
      '2026-10-29'::date FROM generate_series(1, ${n}::int) i`;

  it('S1 the cut is taken for each source apart, and a food named with its brand is not cut and reads as a name', async () => {
    await emptyList(prisma);
    await addRows('off:', 3000, 'Natural peanut butter spread number #', 'Northpeak');
    await addRows('usda-branded:1', 500, 'PEANUT BUTTER', 'Southfork Foods');
    const both = await searchBrandFoods(prisma, 'peanut butter', 50);
    const usda = both.filter((r) => r.source_key.startsWith('usda-branded:'));
    expect([both.length, usda.length]).toEqual([50, 25]);
    await addRows(
      'usda-branded:2',
      60,
      'MARKET PANTRY MILK CHOCOLATE #',
      'MARKET PANTRY, Target Stores',
    );
    await addRows('usda-branded:3', 1, 'MARKET PANTRY, WHOLE MILK', 'Target Stores');
    sources = 'refuse';
    expect((await search('market pantry milk')).results[0].name).toBe('Market Pantry, Whole Milk');
  }, 60_000);

  it('S2 with the table locked, the searches come back after 3 s and so do their connections', async () => {
    sources = 'empty';
    await emptyList(prisma);
    const url = new URL(DB_URL);
    url.searchParams.set('connection_limit', '3');
    const pool = new PrismaClient({ datasources: { db: { url: url.toString() } } });
    await pool.$queryRaw`SELECT 1`;
    let unlock = () => {};
    const held = new Promise<void>((resolve) => (unlock = resolve));
    let locked = () => {};
    const isLocked = new Promise<void>((resolve) => (locked = resolve));
    const lock = prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`LOCK TABLE "brand_foods" IN ACCESS EXCLUSIVE MODE`;
        locked();
        await held;
      },
      { timeout: 30_000 },
    );
    try {
      await isLocked;
      const viewer = randomUUID();
      const slow = new FoodService(stub<PrismaService>(pool));
      const words = ['northpeak', 'southfork', 'eastvale'];
      const answers = await Promise.all(words.map((w) => slow.search(w, 50, viewer)));
      expect(answers.map((a) => a.results)).toEqual([[], [], []]);
      const from = Date.now();
      await Promise.all(words.map(() => pool.$queryRaw`SELECT 1`));
      expect(Date.now() - from).toBeLessThan(1500);
    } finally {
      unlock();
      await lock;
      await pool.$disconnect();
    }
  }, 60_000);
});
