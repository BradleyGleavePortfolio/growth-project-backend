/**
 * FOOD-SEARCH-FIX-BE (#ALM-E94, #ALM-D90 op 1, the server half): brand, store and misspelled food searches find the
 * right food, and a packaged row carries its label serving while every logged amount keeps its calories.
 *
 * Class-first: one table covers every place a typed word, a brand or a serving enters the shared search:
 * search and searchShared (the cache key, the correction riding on a cached answer), searchCatalog (the words it is
 * asked for), the USDA and Open Food Facts URLs (the one Branded request), matchOf, rankFoodResults and namesTheFood
 * (the order), mapUSDAFood and mapOpenFoodFactsProduct (the serving fields and the label mark) and the upserts storing
 * their rows. W1 to W5 are red at e7bc67f1 and green at the fix; U1 to U5 are green at both (U6: the score spec).
 *
 * Sources. The vocabulary rows are the release catalog files (prisma/data: the 65 built-in foods and the 7,980 USDA
 * foods), as release steps 5 and 6 load them. Open Food Facts rows are its own records, recorded 2026-12-10
 * (test/fixtures/food-search-fix-be/off-records.json; its search URL refused this sandbox that day). USDA's service
 * refused this sandbox on 2026-12-10 (HTTP 429), so the USDA rows of the brand and store cases are test rows written
 * in FoodData Central's search answer shape (marked TEST ROW below, never presented as recorded): a Branded row names
 * its brand in brandOwner, as FDC's real records do (test/fixtures/ls-1198r2/everyday.json: "EGGS", brandOwner
 * "Costco Companies Inc.", brandName "KIRKLAND"); the plain rows are real catalog foods in that shape.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import {
  FoodService,
  FoodResult,
  FoodSearchResponse,
  HUNDRED_GRAMS,
} from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';
import { withTransaction } from './support/transaction-double';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const VIEWER = '00000000-0000-0000-0000-0000000000f5';

/** The answer and row fields this job adds (optional, so the base compiles these cases too). */
type Answer = FoodSearchResponse & { corrected_query?: string };
type Row = FoodResult & { label_serving?: boolean };
type Json = Record<string, unknown>;

// ---- The release catalog (prisma/data), as the shared catalog holds it after release steps 5 and 6. ----
interface CatalogRow extends Json {
  id: string;
  name: string;
  brand_or_restaurant: string | null;
  tags: string[];
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
}
let releaseRows: CatalogRow[] | null = null;
function releaseCatalog(): CatalogRow[] {
  if (releaseRows) return releaseRows;
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => ({
      id: `usda-row-${f.fdc_id}`,
      ...usdaFoodRow(f),
    }),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f, i) => ({
      id: `built-in-${i}`,
      ...seedFoodRow(f),
      sodium_mg: null,
      image_url: null,
    }),
  );
  releaseRows = [...seeds, ...usda];
  return releaseRows;
}

/** What the shared catalog holds for the vocabulary: every shared row's name and brand (release files, plus `more`). */
const vocabularyRows = (more: Json[] = []) => [
  ...releaseCatalog().map((r) => ({ name: r.name, brand_or_restaurant: r.brand_or_restaurant })),
  ...more.map((r) => ({ name: r.name, brand_or_restaurant: r.brand_or_restaurant ?? null })),
];

// ---- Upstream answers. ----
const enc = encodeURIComponent;
const usdaUrl = (q: string) =>
  `https://api.nal.usda.gov/fdc/v1/foods/search?query=${enc(q)}&pageSize=20`;
const brandedUrl = (q: string) => `${usdaUrl(q)}&dataType=Branded`;
const offUrl = (q: string) =>
  `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${enc(q)}&search_simple=1&action=process&json=1&page_size=20`;
/** The request URL with any api_key removed (test/rls/food-score.spec.ts's answerKey). */
const answerKey = (url: string) =>
  url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');

interface OffRecord {
  code: string;
  product_name?: string;
  brands?: string;
  serving_size?: string;
  serving_quantity?: number;
  nutriments: Record<string, number>;
}
const offRecords: {
  searches: Record<string, { codes: string[] }>;
  products: Record<string, OffRecord>;
} = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'food-search-fix-be', 'off-records.json'), 'utf8'),
);
/** Open Food Facts' recorded answer for `words`: its own product records, in its search service's order. */
const offAnswer = (words: string) => ({
  products: offRecords.searches[words].codes.map((code) => offRecords.products[code]),
});
const REFUSED = {
  status: 503,
  body: '<!DOCTYPE html><title>Page accessible to users with an Open Food Facts account</title>',
};

/** TEST ROW (not recorded): a USDA Branded food in FDC's search answer shape, numbers per 100 g. */
let fdc = 990000;
function branded(
  description: string,
  brandOwner: string,
  n: { kcal: number; p: number; c: number; f: number },
  extra: Json = {},
) {
  return {
    fdcId: ++fdc,
    description,
    dataType: 'Branded',
    brandOwner,
    foodCategory: 'Test category',
    servingSize: 340,
    servingSizeUnit: 'ml',
    householdServingFullText: '1 bottle',
    foodNutrients: [
      { nutrientName: 'Energy', unitName: 'KCAL', value: n.kcal },
      { nutrientName: 'Protein', unitName: 'G', value: n.p },
      { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: n.c },
      { nutrientName: 'Total lipid (fat)', unitName: 'G', value: n.f },
    ],
    ...extra,
  };
}
/** A real release-catalog food (prisma/data) in FDC's search answer shape, as test/food-score/record.py writes them. */
function catalogFood(name: string) {
  const r = releaseCatalog().find((row) => row.name === name);
  if (!r) throw new Error(`no catalog food ${name}`);
  const fdcId = Number(r.tags.find((t) => t.startsWith('usda:'))?.slice(5));
  return {
    fdcId,
    description: r.name,
    dataType: 'SR Legacy',
    foodCategory: r.tags.find((t) => t.startsWith('category:'))?.slice(9),
    foodNutrients: [
      { nutrientName: 'Energy', unitName: 'KCAL', value: r.calories },
      { nutrientName: 'Protein', unitName: 'G', value: r.protein_g },
      { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: r.carbs_g },
      { nutrientName: 'Total lipid (fat)', unitName: 'G', value: r.fat_g },
    ],
  };
}
/** A stored shared row (a past import), as searchCatalog returns it. */
function storedRow(id: string, name: string, brand: string | null, extra: Json = {}) {
  return {
    id,
    name,
    brand_or_restaurant: brand,
    category: 'generic',
    serving_description: '100g',
    serving_size_grams: 100,
    calories: 44,
    protein_g: 8.8,
    carbs_g: 1.2,
    fat_g: 0.7,
    fiber_g: null,
    sugar_g: null,
    sodium_mg: null,
    tags: [`off:${id}`, 'truth:checked'],
    search_aliases: [],
    image_url: null,
    nutrient_basis: 'PER_100G',
    word_match: 0,
    created_by_user_id: null,
    ...extra,
  };
}

// ---- Harness: the catalog search, the vocabulary rows and every upstream answer, by URL. ----
interface Setup {
  catalog?: Json[] | ((sql: Prisma.Sql) => Json[]);
  vocabulary?: Json[];
  answers?: Record<string, unknown>;
}
function setup(o: Setup = {}) {
  const requested: string[] = [];
  const sqls: Prisma.Sql[] = [];
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = Prisma.sql(strings, ...values);
    sqls.push(sql);
    if (!sql.sql.includes('"created_by_user_id" IS NULL')) return [];
    return typeof o.catalog === 'function' ? o.catalog(sql) : (o.catalog ?? []);
  });
  const foodItem = {
    findMany: jest.fn(async () => o.vocabulary ?? vocabularyRows()),
    findUnique: jest.fn(async () => null),
    findFirst: jest.fn(async () => null),
    create: jest.fn(async () => ({ id: 'created-food' })),
    upsert: jest.fn(async () => ({ id: 'upserted-food' })),
  };
  const fetchSpy = jest
    .spyOn(global, 'fetch')
    .mockImplementation(async (input: RequestInfo | URL) => {
      const key = answerKey(String(input));
      requested.push(key);
      if (!(key in (o.answers ?? {}))) throw new Error(`no answer for ${key}`);
      const a = (o.answers ?? {})[key];
      if (a && typeof a === 'object' && 'status' in a && 'body' in a) {
        const { status, body } = a as { status: number; body: string };
        return new Response(body, { status, headers: { 'content-type': 'text/html' } });
      }
      return new Response(JSON.stringify(a), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
  const service = new FoodService(stub<PrismaService>(withTransaction({ $queryRaw, foodItem })));
  return { service, requested, sqls, foodItem, $queryRaw, fetchSpy };
}
const search = async (s: ReturnType<typeof setup>, typed: string) =>
  stub<Answer>(await s.service.search(typed, 50, VIEWER));
const rows = (a: Answer) => a.results.map((r) => stub<Row>(r));
const brandOf = (r: FoodResult) => (r.brand_or_restaurant ?? '').toLowerCase();
const isFairlife = (r: FoodResult) => brandOf(r).includes('fairlife') || /fairlife/i.test(r.name);
const isKirkland = (r: FoodResult) => /kirkland|costco/.test(brandOf(r));
/** The words the shared catalog search was asked for (searchCatalog's bound tsquery text). */
const catalogWords = (s: ReturnType<typeof setup>) =>
  s.sqls
    .filter((q) => q.sql.includes('IS NULL'))
    .map((q) => q.values.find((v) => typeof v === 'string' && v.includes(' & ')) ?? q.values[0]);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

// ---- The answers the W cases read. ----
const PLAIN_SHAKES = [
  catalogFood('Milk shakes, thick vanilla'),
  catalogFood('Milk shakes, thick chocolate'),
  catalogFood('Beverages, shake, fast food, strawberry'),
  catalogFood('Beverages, nutritional shake mix, high protein, powder'),
];
// TEST ROWS: fairlife's Branded shakes, its brand only in brandOwner (numbers per 100 ml: the recorded Open Food Facts
// label of 0811620022156, 150 kcal and 30 g protein per 340 ml bottle).
const FAIRLIFE_SHAKES = [
  branded('CORE POWER ELITE HIGH PROTEIN MILK SHAKE, CHOCOLATE', 'fairlife, LLC', {
    kcal: 44,
    p: 8.8,
    c: 1.2,
    f: 0.7,
  }),
  branded('NUTRITION PLAN HIGH PROTEIN SHAKE, SALTED CARAMEL', 'fairlife, LLC', {
    kcal: 44,
    p: 8.8,
    c: 1.2,
    f: 0.7,
  }),
];
const W1_USDA = { foods: [...PLAIN_SHAKES, ...FAIRLIFE_SHAKES] };

// TEST ROWS: USDA's answer for "fairlife": other brands whose ingredients name it (shorter names), and fairlife's own.
const W2_USDA = {
  foods: [
    branded('LATTE', 'Slate Craft Goods, Inc.', { kcal: 40, p: 3.3, c: 2.1, f: 2 }),
    branded('MOCHA', 'Slate Craft Goods, Inc.', { kcal: 45, p: 3.3, c: 3, f: 2.1 }),
    branded('ULTRA-FILTERED REDUCED FAT MILK', 'fairlife, LLC', {
      kcal: 50,
      p: 5.4,
      c: 2.5,
      f: 1.9,
    }),
    ...FAIRLIFE_SHAKES,
  ],
};
const W2_BRANDED = {
  foods: [
    branded('ULTRA-FILTERED WHOLE MILK', 'fairlife, LLC', { kcal: 63, p: 5.4, c: 2.5, f: 3.3 }),
    ...FAIRLIFE_SHAKES,
  ],
};
// A stored shared row: a fairlife bottle a client logged before (an Open Food Facts import), so the catalog knows the brand.
const STORED_FAIRLIFE = storedRow('0811620023047', 'Nutrition Plan', 'fairlife');

// TEST ROWS: USDA's answer for "costco protein bar" (no Kirkland row), and its Branded answer for Costco's own brand.
const W3_USDA = {
  foods: [
    catalogFood('Formulated Bar, SOUTH BEACH protein bar'),
    branded(
      'PROTEIN BAR',
      'Quest Nutrition, LLC',
      { kcal: 333, p: 33, c: 37, f: 13 },
      { servingSize: 60, servingSizeUnit: 'g', householdServingFullText: '1 bar' },
    ),
  ],
};
const KIRKLAND_BARS = [
  branded(
    'PROTEIN BAR, CHOCOLATE CHIP COOKIE DOUGH',
    'Costco Companies Inc.',
    { kcal: 316, p: 35, c: 40, f: 12 },
    {
      brandName: 'KIRKLAND SIGNATURE',
      servingSize: 60,
      servingSizeUnit: 'g',
      householdServingFullText: '1 bar',
    },
  ),
  branded(
    'PROTEIN BARS, CHOCOLATE PEANUT BUTTER CHUNK',
    'Kirkland Signature',
    { kcal: 316, p: 35, c: 40, f: 12 },
    { servingSize: 60, servingSizeUnit: 'g', householdServingFullText: '1 bar' },
  ),
];

describe('FOOD-SEARCH-FIX-BE: W1 to W5 (red at e7bc67f1, green at the fix)', () => {
  it('W1 "fairlife protien shake" (Open Food Facts refusing, as on 2026-12-10): a fairlife shake first, the correction named', async () => {
    const s = setup({
      answers: {
        [usdaUrl('fairlife protein shake')]: W1_USDA,
        [offUrl('fairlife protein shake')]: REFUSED,
        // What e7bc67f1 asks: the misspelled words.
        [usdaUrl('fairlife protien shake')]: W1_USDA,
        [offUrl('fairlife protien shake')]: REFUSED,
      },
    });
    const a = await search(s, 'fairlife protien shake');
    expect(a.corrected_query).toBe('fairlife protein shake');
    expect(a.did_you_mean).toBe(true);
    expect(a.query).toBe('fairlife protien shake');
    const first = rows(a)[0];
    expect(isFairlife(first) && /shake/i.test(first.name)).toBe(true);
    // The catalog and both sources are asked for the corrected words.
    expect(catalogWords(s)).toContain('fairlife & protein & shake');
    expect(s.requested).toEqual(
      expect.arrayContaining([usdaUrl('fairlife protein shake'), offUrl('fairlife protein shake')]),
    );
  });

  it('W1 "fairlife protien shake" (Open Food Facts answering with its recorded records): a fairlife shake first, the correction named', async () => {
    const s = setup({
      answers: {
        [usdaUrl('fairlife protein shake')]: W1_USDA,
        [offUrl('fairlife protein shake')]: offAnswer('fairlife protein shake'),
        [usdaUrl('fairlife protien shake')]: W1_USDA,
        [offUrl('fairlife protien shake')]: offAnswer('fairlife protien shake'),
      },
    });
    const a = await search(s, 'fairlife protien shake');
    expect(a.corrected_query).toBe('fairlife protein shake');
    const first = rows(a)[0];
    expect(isFairlife(first) && /shake/i.test(first.name)).toBe(true);
  });

  it('W1: the correction rides on the cached answer (a second search asks nothing and still names it)', async () => {
    const s = setup({
      answers: {
        [usdaUrl('fairlife protein shake')]: W1_USDA,
        [offUrl('fairlife protein shake')]: offAnswer('fairlife protein shake'),
        [usdaUrl('fairlife protien shake')]: W1_USDA,
        [offUrl('fairlife protien shake')]: offAnswer('fairlife protien shake'),
      },
    });
    const first = await search(s, 'fairlife protien shake');
    const asked = s.requested.length;
    const again = await search(s, 'Fairlife protien shake');
    expect(s.requested.length).toBe(asked);
    expect(again.corrected_query).toBe('fairlife protein shake');
    expect(again.did_you_mean).toBe(true);
    expect(again.results.map((r) => r.id)).toEqual(first.results.map((r) => r.id));
  });

  it('W2 "fairlife": fairlife rows first; a typed brand also asks USDA for Branded foods, one call more', async () => {
    const s = setup({
      vocabulary: vocabularyRows([STORED_FAIRLIFE]),
      catalog: [STORED_FAIRLIFE],
      answers: {
        [usdaUrl('fairlife')]: W2_USDA,
        [brandedUrl('fairlife')]: W2_BRANDED,
        [offUrl('fairlife')]: REFUSED,
      },
    });
    const a = await search(s, 'fairlife');
    expect(s.requested.sort()).toEqual(
      [brandedUrl('fairlife'), usdaUrl('fairlife'), offUrl('fairlife')].sort(),
    );
    const top = rows(a).slice(0, 5);
    expect(top.length).toBe(5);
    expect(top.every(isFairlife)).toBe(true);
    expect(a.corrected_query).toBeUndefined();
  });

  it('W2: a failed Branded request keeps the answer out of the cache (the next search asks again)', async () => {
    const s = setup({
      vocabulary: vocabularyRows([STORED_FAIRLIFE]),
      catalog: [STORED_FAIRLIFE],
      answers: {
        [usdaUrl('fairlife')]: W2_USDA,
        [brandedUrl('fairlife')]: { status: 429, body: '{}' },
        [offUrl('fairlife')]: { products: [] },
      },
    });
    await search(s, 'fairlife');
    expect(s.requested).toContain(brandedUrl('fairlife'));
    const asked = s.requested.length;
    await search(s, 'fairlife');
    expect(s.requested.length).toBe(asked * 2);
  });

  it.each([
    ['costco protein bar', 'kirkland signature protein bar'],
    ['costco', 'kirkland signature'],
  ])(
    'W3 "%s": the store also searches as its brand (USDA Branded "%s"); Kirkland Signature rows first',
    async (typed, brandQuery) => {
      const s = setup({
        answers: {
          [usdaUrl(typed)]: W3_USDA,
          [offUrl(typed)]: REFUSED,
          [brandedUrl(brandQuery)]: { foods: KIRKLAND_BARS },
        },
      });
      const a = await search(s, typed);
      expect(s.requested).toContain(brandedUrl(brandQuery));
      expect(s.requested.length).toBe(3);
      const list = rows(a);
      expect(list.filter(isKirkland).length).toBe(2);
      expect(list.slice(0, 2).every(isKirkland)).toBe(true);
    },
  );

  it('W4: an Open Food Facts row whose label agrees carries "1 bottle (340 ml)", 340 and the mark; its numbers stay per 100 g', async () => {
    const s = setup({
      answers: {
        [usdaUrl('fairlife protein shake')]: { foods: [] },
        [offUrl('fairlife protein shake')]: offAnswer('fairlife protein shake'),
      },
    });
    const a = await search(s, 'fairlife protein shake');
    const bottle = rows(a).find((r) => r.id === 'off_0811620022156');
    expect(bottle).toMatchObject({
      serving_description: '1 bottle (340 ml)',
      serving_size_grams: 340,
      label_serving: true,
      nutrient_basis: 'PER_100G',
      calories: 44,
      protein_g: 8.8,
      carbs_g: 1.2,
      fat_g: 0.7,
      supports_volume_units: false,
    });
    // 1 bottle logs 44 x 340 / 100 = 149.6 kcal; the label says 150.
    expect(
      Math.abs((bottle!.calories * bottle!.serving_size_grams) / 100 - 150),
    ).toBeLessThanOrEqual(15);
  });

  it('W4: the stored import of that row keeps its numbers per 100 g and stores the label serving (a new row only)', async () => {
    const s = setup({ answers: {} });
    s.fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
      s.requested.push(answerKey(String(input)));
      return new Response(JSON.stringify({ product: offRecords.products['0811620022156'] }), {
        status: 200,
      });
    });
    await expect(s.service.resolveOrImportId('off_0811620022156', VIEWER)).resolves.toBe(
      'upserted-food',
    );
    const args = stub<{ create: Json; update: Json }>(
      (s.foodItem.upsert.mock.calls[0] as unknown[])[0],
    );
    expect(args.update).toEqual({});
    expect(args.create).toMatchObject({
      serving_description: '1 bottle (340 ml)',
      serving_size_grams: 340,
      calories: 44,
      protein_g: 8.8,
    });
    expect(args.create).not.toHaveProperty('nutrient_basis');
  });

  it.each([
    ['calories 9% under the label', 182, '1 bar (50 g)', 50],
    ['calories 9% over the label', 218, '1 bar (50 g)', 50],
    ['a serving in ml', 200, '1 can (50 ml)', 50],
  ])(
    'W4 an Open Food Facts row with %s carries its label serving (R1: within 10%%)',
    async (_label, kcal100, text, grams) => {
      const off = labelProduct('9000000000002', {
        kcal100,
        serving_size: text,
        serving_quantity: grams,
      });
      const s = setup({
        answers: {
          [usdaUrl('test bar')]: { foods: [] },
          [offUrl('test bar')]: { products: [off] },
        },
      });
      const row = rows(await search(s, 'test bar'))[0];
      expect(row).toMatchObject({
        serving_description: text,
        serving_size_grams: grams,
        label_serving: true,
        calories: kcal100,
      });
    },
  );

  it('W4 (KT5) a label serving in tablespoons offers the picker its own measure (a bottle offers none, above)', async () => {
    const pb = labelProduct('9000000000003', {
      kcal100: 594,
      serving_size: '2 tbsp (32 g)',
      serving_quantity: 32,
      kcalServing: 190,
    });
    const s = setup({
      answers: { [usdaUrl('test bar')]: { foods: [] }, [offUrl('test bar')]: { products: [pb] } },
    });
    const row = rows(await search(s, 'test bar'))[0];
    expect(row).toMatchObject({
      serving_description: '2 tbsp (32 g)',
      serving_size_grams: 32,
      supports_volume_units: true,
      tbsp_grams: 16,
    });
  });

  it('W5: the shared answer is cached under food:search:v10:', async () => {
    const s = setup({
      answers: { [usdaUrl('fairlife')]: { foods: [] }, [offUrl('fairlife')]: { products: [] } },
    });
    await search(s, 'fairlife');
    const keys = [...stub<{ memoryCache: Map<string, unknown> }>(s.service).memoryCache.keys()];
    expect(keys).toEqual(['food:search:v10:fairlife']);
  });
});

// ---- U1 to U5: green at e7bc67f1 and at the fix. ----
const eggsUsda: Json[] = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'lo-food-usda-eggs.json'), 'utf8'),
);
const has = (word: string) => new RegExp(`\\b${word}s?\\b`, 'i');
/** The shared catalog's answer for one typed word, in searchCatalog's order (as test/lo-1212-b2-brand-first.spec.ts). */
function catalogRowsFor(word: string) {
  const lead = new RegExp(`\\b${word}`, 'i');
  return releaseCatalog()
    .filter((r) => has(word).test(r.name))
    .map((r) => ({
      r,
      lead: lead.test(r.name.split(',')[0]) ? 0 : 1,
      seed: r.tags.includes('seed:common-foods') ? 0 : 1,
    }))
    .sort(
      (a, b) =>
        a.lead - b.lead ||
        a.seed - b.seed ||
        a.r.name.length - b.r.name.length ||
        a.r.name.localeCompare(b.r.name),
    )
    .slice(0, 40)
    .map(({ r }) => ({ ...r, word_match: 0, created_by_user_id: null }));
}
// TEST ROWS: brands whose own words are a typed food word ("Oakdell Egg Farms" is in the recorded eggs answer).
const WORD_BRANDS = [
  branded('YOGURT', 'Yogurt Land Brands', { kcal: 61, p: 3.5, c: 4.7, f: 3.3 }),
  branded('BANANA YOGURT', 'Banana Republic Foods', { kcal: 61, p: 3.5, c: 4.7, f: 3.3 }),
];

describe('FOOD-SEARCH-FIX-BE: U1 to U5 (green at e7bc67f1 and at the fix)', () => {
  it.each([['yogurt'], ['banana'], ['eggs']])(
    'U1 "%s" (no brand word): the base order and the two base calls, never a Branded request',
    async (typed) => {
      const word = typed === 'eggs' ? 'egg' : typed;
      const found = catalogRowsFor(word);
      // Three catalog rows, so USDA and Open Food Facts are asked; USDA's answer: real catalog foods in its shape and
      // brands whose own words are the typed food word (the recorded eggs answer holds "Oakdell Egg Farms, Inc.").
      const more = found.filter((r) => r.tags.some((t) => t.startsWith('usda:'))).slice(3, 6);
      const usda =
        typed === 'eggs' ? eggsUsda : [...more.map((r) => catalogFood(r.name)), ...WORD_BRANDS];
      const s = setup({
        catalog: found.slice(0, 3),
        answers: { [usdaUrl(typed)]: { foods: usda }, [offUrl(typed)]: { products: [] } },
      });
      const a = await search(s, typed);
      expect(s.requested.sort()).toEqual([usdaUrl(typed), offUrl(typed)].sort());
      expect(a.corrected_query).toBeUndefined();
      // No branded row above an unbranded row holding the typed word: the brand counts only for a typed brand word.
      const brandedRow = (r: FoodResult) => !!r.brand_or_restaurant || /[A-Z]{3,}/.test(r.name);
      const plain = a.results
        .map((r, i) => (!brandedRow(r) && has(word).test(r.name) ? i : -1))
        .filter((i) => i >= 0);
      const firstBrand = a.results.findIndex(brandedRow);
      expect(plain.length).toBeGreaterThan(0);
      expect(firstBrand === -1 || Math.max(...plain) < firstBrand).toBe(true);
      expect(a.results.map((r) => `${r.name} | ${r.brand_or_restaurant ?? ''}`)).toEqual(
        U1_ORDER[typed],
      );
    },
  );

  it.each([
    ['no serving on the label', { serving_size: undefined, serving_quantity: undefined }],
    ['no per-serving calories', { kcalServing: undefined }],
    ['a serving of 0', { serving_quantity: 0 }],
    ['calories 11% under the label', { kcal100: 178 }],
    ['calories 11% over the label', { kcal100: 222 }],
  ])('U2 an Open Food Facts row with %s keeps "100g", 100 and no mark', async (_label, o) => {
    const off = labelProduct('9000000000001', o);
    const s = setup({
      answers: { [usdaUrl('test bar')]: { foods: [] }, [offUrl('test bar')]: { products: [off] } },
    });
    const row = rows(await search(s, 'test bar'))[0];
    expect(row).toMatchObject({
      serving_description: '100g',
      serving_size_grams: 100,
      supports_volume_units: false,
    });
    expect(row.label_serving).toBeUndefined();
  });

  it.each([
    [
      'a household measure',
      { householdServingFullText: '1 bottle', servingSize: 340, servingSizeUnit: 'ml' },
      '1 bottle (340 ml)',
      340,
      true,
    ],
    [
      'a package serving',
      { householdServingFullText: undefined, servingSize: 28, servingSizeUnit: 'g' },
      '28 g',
      28,
      true,
    ],
    [
      'no servingSize',
      { householdServingFullText: undefined, servingSize: undefined, servingSizeUnit: undefined },
      HUNDRED_GRAMS,
      100,
      undefined,
    ],
  ])(
    // PROTEIN-SEARCH-BE: the phone shows one serving of a row only when it is marked as the label's. USDA's is: its numbers
    // for 100 g are counted out of it.
    'U2 a USDA row with %s says the serving of its label, marked when there is one',
    async (_label, extra, text, grams, isLabel) => {
      const food = branded('TEST BAR', 'Acme', { kcal: 400, p: 20, c: 40, f: 17.8 }, extra);
      const s = setup({
        answers: {
          [usdaUrl('test bar')]: { foods: [food] },
          [offUrl('test bar')]: { products: [] },
        },
      });
      const row = rows(await search(s, 'test bar'))[0];
      expect(row).toMatchObject({ serving_description: text, serving_size_grams: grams });
      expect(row.label_serving).toBe(isLabel);
    },
  );

  it('U3 a stored row comes back as stored ("100g", 100, no mark), and a held import is never updated', async () => {
    const stored = storedRow('0811620022156', 'Fairlife Protein Shake - Chocolate', 'fairlife');
    const s = setup({
      catalog: [stored],
      answers: {
        [usdaUrl('fairlife protein shake')]: { foods: [] },
        [offUrl('fairlife protein shake')]: offAnswer('fairlife protein shake'),
      },
    });
    const list = rows(await search(s, 'fairlife protein shake'));
    const kept = list.find((r) => r.id === '0811620022156');
    expect(kept).toMatchObject({
      serving_description: '100g',
      serving_size_grams: 100,
      calories: 44,
      nutrient_basis: 'PER_100G',
    });
    expect(kept!.label_serving).toBeUndefined();
    // The same food from Open Food Facts shows once: the stored row (FOOD-TRUE-BE T5).
    expect(list.filter((r) => /0811620022156/.test(r.id))).toHaveLength(1);
    // A held barcode row answers as it is: no upsert, no update.
    s.foodItem.findUnique.mockResolvedValueOnce(
      stub<null>({
        ...stored,
        barcode: '0811620022156',
        tags: ['off:0811620022156', 'truth:checked'],
      }),
    );
    await expect(s.service.resolveOrImportId('off_0811620022156', VIEWER)).resolves.toBe(
      '0811620022156',
    );
    expect(s.foodItem.upsert).not.toHaveBeenCalled();
  });

  it('U4 every row of every answer stays PER_100G with its calories and macros per 100 g', async () => {
    const s = setup({
      vocabulary: vocabularyRows([STORED_FAIRLIFE]),
      catalog: [STORED_FAIRLIFE],
      answers: {
        [usdaUrl('fairlife protein shake')]: W1_USDA,
        [brandedUrl('fairlife protein shake')]: W2_BRANDED,
        [offUrl('fairlife protein shake')]: offAnswer('fairlife protein shake'),
      },
    });
    const list = rows(await search(s, 'fairlife protein shake'));
    expect(list.length).toBeGreaterThan(5);
    for (const r of list) {
      expect(r.nutrient_basis).toBe('PER_100G');
      const off = r.id.startsWith('off_') ? offRecords.products[r.id.slice(4)] : null;
      if (off) {
        expect(r.calories).toBe(Math.round(off.nutriments['energy-kcal_100g']));
        expect(r.protein_g).toBe(Math.round(off.nutriments.proteins_100g * 10) / 10);
        expect(r.fat_g).toBe(Math.round(off.nutriments.fat_100g * 10) / 10);
      }
    }
  });

  it.each([
    ['chicken breast'],
    ['chobani'],
    ['fairlife'],
    ['quest protein bar'],
    ['great value milk'],
    ['kirkland'],
    ['6oz chicken breast'],
    ['2% milk'],
    ['burger king fries'],
    ['wendys daves single'],
  ])(
    'U5 "%s" (known words, a brand typed right, an amount): searched as typed, no correction',
    async (typed) => {
      const s = setup({ answers: {} });
      s.fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
        s.requested.push(answerKey(String(input)));
        return new Response(JSON.stringify({ foods: [], products: [] }), { status: 200 });
      });
      const a = await search(s, typed);
      expect(a.corrected_query).toBeUndefined();
      expect(a.did_you_mean).toBe(false);
      const name = typed.replace(/^6oz /, '');
      expect(s.requested).toContain(usdaUrl(name));
      expect(s.requested).toContain(offUrl(name));
    },
  );
});

/** An Open Food Facts product with a label serving: 50 g, 100 kcal a serving, unless `o` says otherwise. */
function labelProduct(
  code: string,
  o: { kcal100?: number; serving_size?: string; serving_quantity?: number; kcalServing?: number },
) {
  const kcal100 = o.kcal100 ?? 200;
  const product: Json = {
    code,
    product_name: 'Test bar',
    brands: 'Acme',
    serving_size: 'serving_size' in o ? o.serving_size : '1 bar (50 g)',
    serving_quantity: 'serving_quantity' in o ? o.serving_quantity : 50,
    nutriments: {
      'energy-kcal_100g': kcal100,
      proteins_100g: 0,
      carbohydrates_100g: kcal100 / 8,
      fat_100g: kcal100 / 18,
      ...('kcalServing' in o
        ? o.kcalServing === undefined
          ? {}
          : { 'energy-kcal_serving': o.kcalServing }
        : { 'energy-kcal_serving': 100 }),
    },
  };
  return product;
}

// The order e7bc67f1 gives (name | brand, read by running these cases there); U1 holds it.
// PROTEIN-SEARCH-BE: names as they read, and Sun Harvest's second egg with the same numbers is not shown again.
const U1_ORDER: Record<string, string[]> = {
  yogurt: [
    'Yogurt, plain, whole milk | ',
    'Yogurt, plain, nonfat | ',
    'Yogurt, plain, low fat | ',
    'Greek yogurt, plain, nonfat | ',
    'Greek yogurt, plain, whole milk | ',
    'Yogurt | Yogurt Land Brands',
    'Banana Yogurt | Banana Republic Foods',
    'SILK Key Lime soy yogurt | ',
  ],
  banana: [
    'Banana, raw | ',
    'Bananas, overripe, raw | ',
    'Bananas, dehydrated, or banana powder | ',
    'Pepper, banana, raw | ',
    'Snacks, banana chips | ',
    'Banana Yogurt | Banana Republic Foods',
    'SILK Banana-Strawberry soy yogurt | ',
    'Yogurt | Yogurt Land Brands',
  ],
  eggs: [
    'Egg, whole, raw | ',
    'Eggs, Grade A, Large, egg whole | ',
    'Egg, yolk, dried | ',
    'Egg, creamed | ',
    'Egg, deviled | ',
    'Egg, Benedict | ',
    'Eggs, Grade A, Large, egg yolk | ',
    'Eggs, Grade A, Large, egg white | ',
    'Egg white, raw | ',
    'Eggs | Mars Chocolate North America LLC',
    'Eggs | Safeway, Inc.',
    'Eggs | Sun Harvest',
    'Eggs | Mars Chocolate North America LLC',
    'Eggs | Oakdell Egg Farms, Inc.',
    'Eggs | Costco Companies Inc.',
    'Eggs | Kreider Farms',
    "Eggs | Raley's",
    'Eggs | Mr. Beverages Old Time Cocktail Mixes',
    "Eggs | Pete and Gerry's Organics",
    'Eggs | Oakdell Egg Farms, Inc.',
    'Eggs | Lucerne',
    "Eggs | Pete and Gerry's Organics",
  ],
};

describe('FOOD-SEARCH-FIX-BE-R: the vocabulary is the shared catalog only (KT-2)', () => {
  it("a member's own food never becomes another member's correction: the vocabulary reads shared rows only", async () => {
    // Another member's custom food (created_by_user_id set). Read with shared rows only, nothing knows "zarkovian", so
    // "zarkovain" (two letters swapped) stays as typed; a vocabulary holding that food would correct it.
    const custom = {
      name: 'Zarkovian protein loaf',
      brand_or_restaurant: null,
      created_by_user_id: 'another-member',
    };
    const s = setup({ answers: {} });
    s.foodItem.findMany.mockImplementation(
      async (args?: { where?: { created_by_user_id?: unknown } }) =>
        args?.where?.created_by_user_id === null
          ? vocabularyRows()
          : [...vocabularyRows(), custom, custom],
    );
    s.fetchSpy.mockImplementation(async (input: RequestInfo | URL) => {
      s.requested.push(answerKey(String(input)));
      return new Response(JSON.stringify({ foods: [], products: [] }), { status: 200 });
    });
    const a = await search(s, 'zarkovain loaf');
    expect(a.corrected_query).toBeUndefined();
    expect(s.requested).toContain(usdaUrl('zarkovain loaf'));
    expect(s.foodItem.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { created_by_user_id: null } }),
    );
  });
});
