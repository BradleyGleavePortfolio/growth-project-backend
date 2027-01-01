/**
 * BRAND-FOODS-BE (#ALM-E94 option 3, #ALM-E122 item 34): food search and food logging also read our own brand list
 * (brand_foods), so a brand is found and logged when USDA or Open Food Facts does not answer. No database: the list is
 * a small in-memory table that answers the word search as src/brand-foods/brand-foods.read.ts asks it (every word, the
 * last as the start of a word). The live half is test/rls/brand-foods-search-rls.spec.ts. All foods are made up.
 */
import { Prisma } from '@prisma/client';
import { BRAND_RANKED_ROWS, brandWordSearchStatement } from '../src/brand-foods/brand-foods.read';
import { FoodService, FoodResult, FoodSearchResponse } from '../src/food/food.service';
import { LogService } from '../src/log/log.service';
import { SavedFoodsService } from '../src/log/saved-foods.service';
import type { PrismaService } from '../src/prisma.service';

const stub = <T>(v: unknown): T => v as T;
type Json = Record<string, unknown>;
type Row = FoodResult & { label_serving?: boolean };
const VIEWER = 'viewer-client';
const HUNDRED = '100\u00a0g';

/** One brand_foods row, 200 kcal per 100 g, the loader's 100 g serving unless `over` says otherwise. */
const listRow = (
  source_key: string,
  name: string,
  brand: string | null,
  over: Json = {},
): Json => ({
  source_key,
  barcode: null,
  name,
  brand,
  category: 'Snacks',
  calories: 200,
  protein_g: 20,
  carbs_g: 20,
  fat_g: 4.4,
  saturated_fat_g: null,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  serving_description: HUNDRED,
  serving_size_grams: 100,
  source_file_date: '2026-10-29',
  ...over,
});
/** A stored shared FoodItem row, as searchCatalog reads it. */
const storedRow = (id: string, name: string, brand: string | null, over: Json = {}): Json => ({
  id,
  name,
  brand_or_restaurant: brand,
  category: 'generic',
  serving_description: HUNDRED,
  serving_size_grams: 100,
  calories: 200,
  protein_g: 20,
  carbs_g: 20,
  fat_g: 4.4,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  tags: [],
  search_aliases: [],
  image_url: null,
  barcode: null,
  nutrient_basis: 'PER_100G',
  created_by_user_id: null,
  word_match: 0,
  ...over,
});
/** A live USDA food (search and detail share the shape). */
const usdaFood = (
  fdcId: number,
  description: string,
  brandOwner: string,
  over: Json = {},
): Json => ({
  fdcId,
  description,
  brandOwner,
  dataType: 'Branded',
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: 180 },
    { nutrientName: 'Protein', unitName: 'G', value: 18 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 18 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 4 },
  ],
  ...over,
});
const offProduct = (code: string, product_name: string, brands: string, over: Json = {}): Json => ({
  code,
  product_name,
  brands,
  image_front_small_url: `https://images.example.com/${code}.jpg`,
  nutriments: {
    'energy-kcal_100g': 180,
    proteins_100g: 18,
    carbohydrates_100g: 18,
    fat_100g: 4,
  },
  ...over,
});

interface Setup {
  list?: Json[];
  /** What a read of the brand list does instead of answering. */
  listFails?: () => Promise<never>;
  catalog?: Json[];
  own?: Json[];
  stored?: Json[];
  vocabulary?: Json[];
  /** Live answers: a search's or a detail's body, or 'refused'. Absent: nothing found. */
  usda?: Json[] | 'refused';
  off?: Json[] | 'refused';
  usdaDetail?: Json | 'refused';
  offDetail?: Json | 'refused';
}

const wordsOf = (text: unknown) =>
  (
    String(text ?? '')
      .toLowerCase()
      .match(/[\p{L}\p{Nd}]+/gu) ?? []
  ).map((w) => (w.length > 3 && w.endsWith('s') ? w.slice(0, -1) : w));

/** Some of the small words Postgres' word search drops from what is typed (all of them: the Postgres spec, P6). */
const DROPPED = /^(an?|and|be|it|just|no|of|own|s|so|the|to|up|with)(:\*)?$/;

/** What the brand list answers one statement: by key, or every typed word (a last "word:*" as a start). */
function answerList(list: Json[], sql: Prisma.Sql): Json[] {
  if (/"source_key" = \?/.test(sql.sql))
    return list.filter((r) => sql.values.includes(r.source_key));
  const typed = sql.values.find((v) => typeof v === 'string');
  const pieces = String(typed)
    .split(' & ')
    .filter((p) => !DROPPED.test(p));
  return list.filter((r) => {
    const held = wordsOf(`${r.name} ${r.brand ?? ''}`);
    return pieces.every((p) =>
      p.endsWith(':*')
        ? held.some((w) => w.startsWith(wordsOf(p.slice(0, -2))[0]))
        : held.includes(wordsOf(p)[0]),
    );
  });
}

function setup(o: Setup = {}) {
  const requested: string[] = [];
  const listReads: Prisma.Sql[] = [];
  const stored: Json[] = [...(o.stored ?? [])];
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = Prisma.sql(strings, ...values);
    if (sql.sql.includes('"brand_foods"')) {
      listReads.push(sql);
      return o.listFails ? o.listFails() : answerList(o.list ?? [], sql);
    }
    return (sql.sql.includes('"created_by_user_id" IS NULL') ? o.catalog : o.own) ?? [];
  });
  const byWhere = (where: Json) =>
    stored.find((r) => {
      const tag = (where.tags as { has: string } | undefined)?.has;
      if (tag) return (r.tags as string[]).includes(tag) && r.created_by_user_id === null;
      return where.id !== undefined ? r.id === where.id : r.barcode === where.barcode;
    }) ?? null;
  let n = 0;
  const add = (data: Json) => {
    const row = storedRow(`stored-${++n}`, '', null, data);
    stored.push(row);
    return row;
  };
  const foodItem = {
    findMany: jest.fn(async () => o.vocabulary ?? []),
    findUnique: jest.fn(async ({ where }: { where: Json }) => byWhere(where)),
    findFirst: jest.fn(async ({ where }: { where: Json }) => byWhere(where)),
    // The primary key, as Postgres holds it: a second row with one id is refused (P2002).
    create: jest.fn(async ({ data }: { data: Json }) => {
      if (data.id && stored.some((r) => r.id === data.id))
        throw Object.assign(new Error('unique'), { code: 'P2002' });
      return add(data);
    }),
    upsert: jest.fn(
      async ({ where, create }: { where: Json; create: Json }) => byWhere(where) ?? add(create),
    ),
  };
  const json = (body: unknown, status = 200) =>
    new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input).replace(/&?api_key=[^&]*/, '');
    requested.push(url);
    if (url.includes('/fdc/v1/foods/search'))
      return o.usda === 'refused' ? json({}, 429) : json({ foods: o.usda ?? [] });
    if (url.includes('/cgi/search.pl'))
      return o.off === 'refused' ? json({}, 503) : json({ products: o.off ?? [] });
    const detail = url.includes('/fdc/v1/food/') ? o.usdaDetail : o.offDetail;
    if (detail === 'refused') return json({}, 503);
    if (detail === undefined) return json({}, 404);
    return json(url.includes('/fdc/v1/food/') ? detail : { product: detail });
  });
  /** Statements a transaction ran (the time limit), and the transactions themselves. */
  const executed: string[] = [];
  const limits: unknown[] = [];
  const prisma = stub<PrismaService>({
    $queryRaw,
    foodItem,
    $transaction: async (run: (tx: unknown) => unknown, limit: unknown) => {
      limits.push(limit);
      return run({ $queryRaw, $executeRawUnsafe: async (sql: string) => executed.push(sql) });
    },
  });
  const service = new FoodService(prisma);
  return { service, prisma, requested, listReads, stored, foodItem, executed, limits };
}
const search = async (s: ReturnType<typeof setup>, typed: string, limit = 50) =>
  stub<FoodSearchResponse>(await s.service.search(typed, limit, VIEWER));
const ids = (a: FoodSearchResponse) => a.results.map((r) => r.id);
/** The words each list search asked for ("kirkland & signature & protein & bar:*"). */
const listWords = (s: ReturnType<typeof setup>) =>
  s.listReads.map((q) => q.values.find((v) => typeof v === 'string'));
const cacheKeys = (s: ReturnType<typeof setup>) => [
  ...stub<{ memoryCache: Map<string, unknown> }>(s.service).memoryCache.keys(),
];

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

const BAR = listRow('usda-branded:501', 'PROTEIN BAR, PEANUT', 'Northpeak Foods', {
  barcode: '00012345678905',
  serving_description: '1 bar',
  serving_size_grams: 60,
});
const OFF_BAR = listRow('off:0012345678912', 'Oat Bar', 'Northpeak', { category: 'Bars' });

describe('BRAND-FOODS-BE: search reads our own brand list', () => {
  it('both outside sources refusing: the brand is found first, in the shape the phone knows, and is not cached', async () => {
    const s = setup({
      list: [BAR, OFF_BAR],
      usda: 'refused',
      off: 'refused',
      vocabulary: [{ name: 'Bar, granola, plain', brand_or_restaurant: null }],
      catalog: [storedRow('plain', 'Bar, granola, plain', null, { tags: ['basic-food'] })],
    });
    const a = await search(s, 'northpeak bar');
    expect(ids(a).slice(0, 2).sort()).toEqual(['off_0012345678912', 'usda_501']);
    expect(a.results.find((r) => r.id === 'usda_501')).toEqual({
      id: 'usda_501',
      name: 'Protein Bar, Peanut',
      brand_or_restaurant: 'Northpeak Foods',
      category: 'Snacks',
      serving_description: '1 bar',
      serving_size_grams: 60,
      calories: 200,
      protein_g: 20,
      carbs_g: 20,
      fat_g: 4.4,
      fiber_g: null,
      sugar_g: null,
      sodium_mg: null,
      tags: [],
      search_aliases: [],
      image_url: null,
      nutrient_basis: 'PER_100G',
      supports_volume_units: false,
      basic_food: false,
      label_serving: true,
    });
    const off = stub<Row>(a.results.find((r) => r.id === 'off_0012345678912'));
    // An Open Food Facts row carries no category, and the loader's 100 g is not a label serving.
    expect([off.category, off.serving_size_grams, 'label_serving' in off]).toEqual([
      'generic',
      100,
      false,
    ]);
    expect(cacheKeys(s)).toEqual([]);
  });

  it('a household measure on a USDA list row gives its cup weight', async () => {
    const s = setup({
      list: [
        listRow('usda-branded:7', 'GRANOLA', 'Northpeak', {
          serving_description: '1/2 cup',
          serving_size_grams: 50,
        }),
      ],
    });
    expect((await search(s, 'northpeak granola')).results[0]).toMatchObject({
      supports_volume_units: true,
      cup_grams: 100,
      label_serving: true,
    });
  });

  it('a row with another key, or numbers that cannot be true (a wine: the list holds no alcohol), is left out', async () => {
    const s = setup({
      list: [
        listRow('store:1', 'Northpeak bar', 'Northpeak'),
        listRow('usda-branded:2', 'Northpeak bar red wine', 'Northpeak', {
          calories: 85,
          protein_g: 0.1,
          carbs_g: 2.6,
          fat_g: 0,
        }),
        listRow('usda-branded:3', 'Northpeak bar honey', 'Northpeak'),
      ],
    });
    expect(ids(await search(s, 'northpeak bar'))).toEqual(['usda_3']);
  });

  it.each([
    ['costco protein bar', 'kirkland & signature & protein & bar:*'],
    ['costco peanut butter', 'kirkland & signature & peanut & butter:*'],
  ])('"%s": the list is also asked for the store brand', async (typed, words) => {
    const s = setup({
      list: [
        listRow('usda-branded:9', 'PROTEIN BAR AND PEANUT BUTTER', 'Kirkland Signature'),
        listRow('usda-branded:10', 'PROTEIN BAR AND PEANUT BUTTER', 'Northpeak'),
      ],
    });
    expect(ids(await search(s, typed))[0]).toBe('usda_9');
    expect(listWords(s)).toContain(words);
  });

  it('"kirkland peanut butter": the brand row comes first with both sources refusing', async () => {
    const s = setup({
      list: [
        listRow('usda-branded:11', 'ORGANIC PEANUT BUTTER', 'Kirkland Signature'),
        listRow('usda-branded:12', 'KIRKLAND STYLE PEANUT BUTTER', 'Northpeak'),
      ],
      usda: 'refused',
      off: 'refused',
      vocabulary: [{ name: 'Peanut butter, smooth', brand_or_restaurant: null }],
    });
    expect(ids(await search(s, 'kirkland peanut butter'))).toEqual(['usda_11', 'usda_12']);
  });

  const plain = (id: string, name: string, over: Json = {}) =>
    storedRow(id, name, null, { tags: ['usda:7', 'basic-food'], word_match: 2, ...over });

  it.each([
    ['no brand and no capitals', 'plums', plain('plain', 'Plums, raw'), 'Plums', null],
    [
      'the typed numbers without the percent sign',
      'ground beef 90/10',
      plain('plain', 'Beef, ground, 90% lean meat / 10% fat, raw'),
      '90 10 Ground Beef',
      'Ground Beef',
    ],
    [
      'a dish a chain sells too',
      'hash browns',
      plain('plain', 'Potatoes, hash browns, home-prepared'),
      'Hash browns',
      'Northpeak',
    ],
  ])(
    'a list row (%s) never takes first place from a plain food',
    async (_n, typed, row, name, brand) => {
      const s = setup({
        catalog: [
          row,
          storedRow('chain', "MCDONALD'S, hash browns", null, { tags: ['usda:8', 'basic-food'] }),
        ],
        list: [listRow('usda-branded:21', name, brand), listRow('off:22', name, brand)],
      });
      const found = ids(await search(s, typed));
      expect(found[0]).toBe('plain');
      expect(found).toContain('usda_21');
    },
  );

  it("USDA's own record of a brand's food comes before the public's rows of it", async () => {
    const s = setup({
      catalog: [
        storedRow('usda-whopper', 'BURGER KING, WHOPPER, no cheese', null, {
          tags: ['usda:9', 'basic-food'],
        }),
      ],
      list: [listRow('off:31', 'Whopper', 'Burger King'), listRow('off:32', 'Whopper', 'Whopper')],
    });
    // PROTEIN-SEARCH-BE: the two rows of the public are one product, with one name and the same numbers.
    expect(ids(await search(s, 'whopper'))).toEqual(['usda-whopper', 'off_31']);
  });

  it('"market pantry": the rows of the brand typed come before a name that holds both words', async () => {
    const s = setup({
      list: [
        listRow('off:41', 'Market pantry spice', 'Northpeak'),
        listRow('off:42', 'Ham steak', 'Market Pantry'),
        // No brand and no capitals: still a packaged food, not a plain one.
        listRow('usda-branded:43', 'Market pantry stew', null),
      ],
      vocabulary: [{ name: 'Market pantry stew', brand_or_restaurant: null }],
    });
    expect(ids(await search(s, 'market pantry'))).toEqual(['off_42', 'usda_43', 'off_41']);
  });

  it('one food shows once, and the row already listed stays: same id, a stored usda: or off: tag, one barcode', async () => {
    const s = setup({
      list: [
        listRow('usda-branded:601', 'Northpeak bar one', 'Northpeak'), // live USDA has it, other numbers
        listRow('usda-branded:602', 'Northpeak bar two', 'Northpeak'), // stored, by tag
        listRow('off:0000000000603', 'Northpeak bar three', 'Northpeak'), // stored, by tag, other zeros
        listRow('usda-branded:604', 'Northpeak bar four', 'Northpeak', {
          barcode: '00000000000604',
        }),
        listRow('usda-branded:605', 'Northpeak bar five', 'Northpeak', {
          barcode: '00000000000605',
        }),
      ],
      usda: [usdaFood(601, 'NORTHPEAK BAR ONE', 'Northpeak Foods')],
      off: [offProduct('0000000000604', 'Northpeak Bar 4', 'Northpeak')],
      catalog: [
        storedRow('kept-2', 'Northpeak bar II', 'Northpeak', {
          tags: ['usda:602', 'truth:checked'],
        }),
        storedRow('kept-3', 'Northpeak bar III', 'Northpeak', {
          tags: ['off:603', 'truth:checked'],
        }),
      ],
    });
    const a = await search(s, 'northpeak bar');
    expect(ids(a).sort()).toEqual([
      'kept-2',
      'kept-3',
      'off_0000000000604',
      'usda_601',
      'usda_605',
    ]);
    expect(a.results.find((r) => r.id === 'usda_601')?.calories).toBe(180);
    expect(a.results.find((r) => r.id === 'off_0000000000604')?.image_url).toMatch(/604\.jpg$/);
  });

  it('an empty list asks what was asked before, answers what was answered, and the answer is kept', async () => {
    const s = setup({ usda: [usdaFood(1, 'NORTHPEAK BAR', 'Northpeak')] });
    expect(ids(await search(s, 'northpeak bar'))).toEqual(['usda_1']);
    expect(s.requested).toHaveLength(2);
    expect(cacheKeys(s)).toHaveLength(1);
    await search(s, 'northpeak bar');
    expect(s.requested).toHaveLength(2);
  });

  it.each([
    ['g', null],
    ['g h', null],
    ['ch', 'ch'],
    ['chicken ch', 'chicken & ch'],
    ['chicken che', 'chicken & che:*'],
  ])('the read for "%s" asks for %s, and ranks a bounded number of rows', (typed, words) => {
    const statement = brandWordSearchStatement(typed, 50);
    expect(statement?.values.find((v) => typeof v === 'string') ?? null).toBe(words);
    if (statement) {
      // The bound holds for each source apart, so USDA's rows are always read.
      expect(statement.values.filter((v) => v === BRAND_RANKED_ROWS)).toHaveLength(2);
      expect(statement.values).toEqual(expect.arrayContaining(['off:%', 'usda-branded:%']));
    }
  });

  it('the list adds no outside request, and is not read when the catalog answers alone', async () => {
    const s = setup({ list: [BAR] });
    await search(s, 'northpeak bar');
    expect(s.requested).toHaveLength(2);
    const alone = setup({
      list: [listRow('usda-branded:1', 'Egg', 'Northpeak')],
      catalog: Array.from({ length: 5 }, (_, i) =>
        storedRow(`egg-${i}`, `Egg, whole, raw ${i}`, null),
      ),
    });
    await search(alone, 'eggs');
    expect([alone.requested.length, alone.listReads.length]).toEqual([0, 0]);
  });

  it('a failed list read gives no rows, keeps the live ones, and is not cached', async () => {
    const s = setup({
      listFails: () => Promise.reject(new Error('refused')),
      usda: [usdaFood(1, 'NORTHPEAK BAR', 'Northpeak')],
    });
    expect(ids(await search(s, 'northpeak bar'))).toEqual(['usda_1']);
    expect(s.listReads.length).toBe(1);
    expect(cacheKeys(s)).toEqual([]);
  });

  it('a slow list read is given up on, and is not cached', async () => {
    jest.useFakeTimers();
    const s = setup({
      listFails: () => new Promise<never>(() => undefined),
      usda: [usdaFood(1, 'NORTHPEAK BAR', 'Northpeak')],
    });
    const run = search(s, 'northpeak bar');
    await jest.advanceTimersByTimeAsync(10_000);
    expect(ids(await run)).toEqual(['usda_1']);
    expect(s.listReads.length).toBe(1);
    expect(cacheKeys(s)).toEqual([]);
  });

  it('a 20-row search does not leave a 50-row one with 20 rows', async () => {
    const s = setup({
      list: Array.from({ length: 45 }, (_, i) =>
        listRow(`usda-branded:${i + 1}`, `Northpeak bar ${i + 1}`, 'Northpeak'),
      ),
    });
    expect((await search(s, 'northpeak bar', 20)).results).toHaveLength(20);
    expect((await search(s, 'northpeak bar', 50)).results).toHaveLength(45);
    expect(s.requested).toHaveLength(2); // the second search was answered from the cache
    expect(cacheKeys(s)).toEqual(['food:search:v10:northpeak bar']);
  });

  it("the member's own food shows to its owner only; a list row never replaces it", async () => {
    const own = storedRow('mine', 'Northpeak bar', 'Northpeak', { created_by_user_id: VIEWER });
    const s = setup({ list: [BAR], own: [own] });
    expect(ids(await search(s, 'northpeak bar')).sort()).toEqual(['mine', 'usda_501']);
    const kept = [...stub<{ memoryCache: Map<string, unknown> }>(s.service).memoryCache.values()];
    expect(JSON.stringify(kept)).not.toContain('"mine"');
  });
});

describe('BRAND-FOODS-BE: the list and spelling', () => {
  // The catalog knows "chobina" (twice), one letter from the typed "chobena".
  const vocabulary = [
    { name: 'Yogurt, plain', brand_or_restaurant: null },
    { name: 'Yogurt', brand_or_restaurant: 'Chobina' },
    { name: 'Yogurt drink', brand_or_restaurant: 'Chobina' },
  ];

  it('a USDA list row holding the typed word keeps it as typed', async () => {
    const s = setup({ vocabulary, list: [listRow('usda-branded:1', 'YOGURT', 'Chobena')] });
    const a = await search(s, 'chobena yogurt');
    expect([a.corrected_query, ids(a)]).toEqual([undefined, ['usda_1']]);
  });

  it('one Open Food Facts list row does not (the public types those names); two brands do', async () => {
    const one = setup({ vocabulary, list: [listRow('off:1', 'Yogurt', 'Chobena')] });
    expect((await search(one, 'chobena yogurt')).corrected_query).toBe('chobina yogurt');
    const two = setup({
      vocabulary,
      list: [listRow('off:1', 'Yogurt', 'Chobena'), listRow('off:2', 'Yogurt cup', 'Chobena')],
    });
    const a = await search(two, 'chobena yogurt');
    expect([a.corrected_query, ids(a)]).toEqual([undefined, ['off_1', 'off_2']]);
  });

  it('a product Open Food Facts and the list both hold counts once', async () => {
    const s = setup({
      vocabulary,
      off: [offProduct('0000000000001', 'Yogurt', 'Chobena')],
      list: [listRow('off:0000000000001', 'Yogurt', 'Chobena')],
    });
    expect((await search(s, 'chobena yogurt')).corrected_query).toBe('chobina yogurt');
  });

  it('while USDA refuses the typed words the search answers as typed, with the list rows', async () => {
    const s = setup({
      vocabulary,
      usda: 'refused',
      list: [listRow('off:1', 'Yogurt', 'Chobena'), listRow('usda-branded:2', 'YOGURT', 'Chobina')],
    });
    const a = await search(s, 'chobena yogurt');
    expect([a.corrected_query, ids(a)]).toEqual([undefined, ['off_1']]);
  });

  it('the corrected words are read in the list too', async () => {
    const s = setup({ vocabulary, list: [listRow('usda-branded:2', 'YOGURT', 'Chobina')] });
    const a = await search(s, 'chobena yogurt');
    expect([a.corrected_query, ids(a)]).toEqual(['chobina yogurt', ['usda_2']]);
  });

  it('a list that fails on the corrected words is answered by the rows it gave the typed words', async () => {
    let reads = 0;
    const s = setup({ vocabulary });
    stub<{ $queryRaw: jest.Mock }>(s.prisma).$queryRaw.mockImplementation(
      async (strings: TemplateStringsArray, ...values: unknown[]) => {
        if (!Prisma.sql(strings, ...values).sql.includes('"brand_foods"')) return [];
        reads += 1;
        if (reads > 1) throw new Error('refused');
        return [listRow('off:1', 'Yogurt', 'Chobena')];
      },
    );
    const a = await search(s, 'chobena yogurt');
    expect([a.corrected_query, ids(a), cacheKeys(s)]).toEqual(['chobina yogurt', ['off_1'], []]);
  });
});

describe('BRAND-FOODS-BE: logging a found food', () => {
  const USDA_ID = 'usda_501';
  const OFF_ID = 'off_0012345678912';
  const log = (s: ReturnType<typeof setup>, id: string) => s.service.resolveOrImportId(id, VIEWER);
  const impossible = {
    foodNutrients: [
      { nutrientName: 'Energy', unitName: 'KCAL', value: 900 },
      { nutrientName: 'Protein', unitName: 'G', value: 1 },
      { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 1 },
      { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 1 },
    ],
  };

  it.each<[string, Setup]>([
    ['refuses', { usdaDetail: 'refused' }],
    ['has no such food', {}],
    ['gives numbers that cannot be true', { usdaDetail: usdaFood(501, 'X', 'Y', impossible) }],
  ])(
    'USDA %s: the list row is stored with its source, category and truth mark',
    async (_n, live) => {
      const s = setup({ list: [BAR], ...live });
      const id = await log(s, USDA_ID);
      expect(s.stored).toHaveLength(1);
      expect(s.stored[0]).toMatchObject({
        id,
        name: 'PROTEIN BAR, PEANUT',
        brand_or_restaurant: 'Northpeak Foods',
        serving_description: '1 bar',
        serving_size_grams: 60,
        calories: 200,
        protein_g: 20,
        tags: [
          'usda:501',
          'category:Snacks',
          'truth:checked',
          'truth:brand-list',
          'truth:barcode=12345678905',
        ],
        created_by_user_id: null,
        barcode: null,
      });
      // Logged again: the stored row, with nothing asked.
      const asked = s.requested.length;
      expect(await log(s, USDA_ID)).toBe(id);
      expect(await log(s, id)).toBe(id);
      expect([s.stored.length, s.requested.length]).toEqual([1, asked]);
    },
  );

  it.each<[string, Setup]>([
    ['refuses', { offDetail: 'refused' }],
    ['has no such food', {}],
    [
      'gives numbers that cannot be true',
      {
        offDetail: offProduct('0012345678912', 'X', 'Y', {
          nutriments: {
            'energy-kcal_100g': 900,
            proteins_100g: 1,
            carbohydrates_100g: 1,
            fat_100g: 1,
          },
        }),
      },
    ],
  ])('Open Food Facts %s: the list row is stored under its barcode', async (_n, live) => {
    const s = setup({ list: [OFF_BAR], ...live });
    const id = await log(s, OFF_ID);
    expect(s.stored).toHaveLength(1);
    expect(s.stored[0]).toMatchObject({
      id,
      name: 'Oat Bar',
      calories: 200,
      tags: ['off:0012345678912', 'truth:checked', 'truth:brand-list'],
      barcode: '0012345678912',
    });
  });

  it('a list food with a 0 g macro is stored checked, so it is not refused later', async () => {
    const s = setup({
      list: [
        listRow('usda-branded:501', 'SODA', 'Northpeak', {
          calories: 40,
          protein_g: 0,
          carbs_g: 10,
          fat_g: 0,
        }),
      ],
      usdaDetail: 'refused',
    });
    const id = await log(s, USDA_ID);
    expect(await log(s, id)).toBe(id);
  });

  it('live first: when USDA or Open Food Facts answers, its numbers are stored; the list is asked for that one food only', async () => {
    const s = setup({
      list: [BAR, OFF_BAR],
      usdaDetail: usdaFood(501, 'PROTEIN BAR, PEANUT', 'Northpeak Foods'),
      offDetail: offProduct('0012345678912', 'Oat Bar', 'Northpeak'),
    });
    await log(s, USDA_ID);
    await log(s, OFF_ID);
    expect(s.stored.map((r) => r.calories)).toEqual([180, 180]);
    expect(s.listReads.map((q) => q.values)).toEqual([['usda-branded:501'], ['off:0012345678912']]);
  });

  it.each([
    [USDA_ID, 'refused', 'USDA fetch failed: 503'],
    [USDA_ID, undefined, 'USDA food 501 not found'],
    [OFF_ID, 'refused', 'OpenFoodFacts fetch failed: 503'],
    [OFF_ID, undefined, 'OpenFoodFacts product 0012345678912 not found'],
  ] as const)('neither has %s (live: %s): what is thrown today', async (id, live, message) => {
    const s = setup({ usdaDetail: live, offDetail: live });
    await expect(log(s, id)).rejects.toThrow(message);
    expect([s.listReads.length, s.stored.length]).toEqual([1, 0]);
  });

  it('a list that could not be read turns no "not found" into a final answer', async () => {
    const refusal = Object.assign(new Error('pool timeout'), {
      name: 'PrismaClientKnownRequestError',
    });
    const s = setup({ listFails: () => Promise.reject(refusal) });
    await expect(log(s, USDA_ID)).rejects.toThrow('pool timeout');
    const down = setup({ listFails: () => Promise.reject(refusal), usdaDetail: 'refused' });
    await expect(log(down, USDA_ID)).rejects.toThrow('USDA fetch failed: 503');
  });

  it('POST /log/food: 404 only when both say no; a refusal stays retryable', async () => {
    const answer = async (o: Setup) => {
      const s = setup(o);
      const service = new LogService(
        stub({
          ...stub<Json>(s.prisma),
          loggedFoodEntry: { create: async () => ({ user_id: VIEWER, food_item: {} }) },
        }),
        s.service,
        stub({ capture: jest.fn() }),
        stub({ emit: jest.fn() }),
        stub({ invalidateForUser: jest.fn() }),
      );
      return service
        .logFood(VIEWER, stub({ food_item_id: USDA_ID, date: '2026-12-22', meal_type: 'lunch' }))
        .then(
          () => 'logged',
          (e: Error & { status?: number }) => e.status ?? 'retry',
        );
    };
    expect([
      await answer({ list: [BAR], usdaDetail: 'refused' }),
      await answer({ list: [BAR] }),
      await answer({ usdaDetail: 'refused' }),
      await answer({}),
    ]).toEqual(['logged', 'logged', 'retry', 404]);
  });

  it('a favourite and a saved meal store the list row the same way', async () => {
    const s = setup({ list: [BAR, OFF_BAR], usdaDetail: 'refused', offDetail: 'refused' });
    const food = (id: string) => s.stored.find((r) => r.id === id);
    const prisma = {
      ...stub<Json>(s.prisma),
      foodFavorite: {
        findUnique: async () => null,
        count: async () => 0,
        upsert: async ({ create }: { create: { food_item_id: string } }) => ({
          ...create,
          food_item: food(create.food_item_id),
        }),
      },
      savedMeal: {
        count: async () => 0,
        create: async ({
          data,
        }: {
          data: { items: { createMany: { data: { food_item_id: string }[] } } };
        }) => ({
          items: data.items.createMany.data.map((i) => ({ ...i, food_item: food(i.food_item_id) })),
        }),
      },
    };
    const saved = new SavedFoodsService(stub(prisma), s.service, stub({}), stub({}), stub({}));
    const favourite = await saved.addFavorite(VIEWER, USDA_ID);
    const meal = await saved.createSavedMeal(
      VIEWER,
      stub({ name: 'Snack', items: [{ food_item_id: USDA_ID }, { food_item_id: OFF_ID }] }),
    );
    expect(favourite).toMatchObject({ food_truth: 'ok', food_item: { calories: 200 } });
    expect(meal.items.map((i) => i.food_truth)).toEqual(['ok', 'ok']);
    expect(s.stored).toHaveLength(2);
  });

  it('a stored food waiting for its source (a saved 0 g macro) is confirmed by the list when the source refuses', async () => {
    const zero = { calories: 40, protein_g: 0, carbs_g: 10, fat_g: 0 };
    const held = storedRow('old', 'SODA', 'Northpeak', { ...zero, tags: ['usda:501'] });
    const s = setup({
      stored: [held],
      list: [listRow('usda-branded:501', 'SODA', 'Northpeak', zero)],
      usdaDetail: 'refused',
    });
    expect([await log(s, 'old'), await log(s, USDA_ID)]).toEqual(['old', 'old']);
    // The list naming protein does not confirm the stored 0 g, and stores no second row.
    const other = setup({ stored: [held], list: [BAR], usdaDetail: 'refused' });
    await expect(log(other, 'old')).rejects.toThrow('USDA fetch failed: 503');
    await expect(log(other, USDA_ID)).rejects.toThrow('USDA fetch failed: 503');
    expect(other.stored).toEqual([held]);
  });

  it("another member's own food holding the barcode is never given or replaced", async () => {
    const theirs = storedRow('theirs', 'Their bar', null, {
      barcode: '0012345678912',
      created_by_user_id: 'other-client',
    });
    const s = setup({ stored: [theirs], list: [OFF_BAR], offDetail: 'refused' });
    await expect(log(s, OFF_ID)).rejects.toThrow('not found');
    expect(s.stored).toEqual([theirs]);
  });

  it.each<[string, Setup]>([
    ['live', { usdaDetail: usdaFood(501, 'PROTEIN BAR', 'Northpeak') }],
    ['from the list', { list: [BAR], usdaDetail: 'refused' }],
  ])('two saves of one USDA food at the same time (%s) store one row', async (_n, o) => {
    const s = setup(o);
    const [a, b] = await Promise.all([log(s, USDA_ID), log(s, USDA_ID)]);
    expect(a).toBe(b);
    expect(s.stored).toHaveLength(1);
  });

  it('two saves of one Open Food Facts food at the same time: the refused one reads the stored row', async () => {
    const s = setup({ list: [OFF_BAR], offDetail: 'refused' });
    const save = s.foodItem.upsert.getMockImplementation()!;
    s.foodItem.upsert.mockImplementationOnce(async (args) => {
      await save(args); // the other save won
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    });
    expect(await log(s, OFF_ID)).toBe('stored-1');
    expect(s.stored).toHaveLength(1);
  });

  it('the barcode route does not read the list', async () => {
    const s = setup({ list: [OFF_BAR], offDetail: 'refused' });
    await expect(s.service.lookupByBarcode('0012345678912', VIEWER)).rejects.toThrow(
      'OpenFoodFacts fetch failed: 503',
    );
    expect([s.listReads.length, s.stored.length]).toEqual([0, 0]);
  });
});

/**
 * A list food that was logged once is a stored shared row, for every member. It must not take
 * more than it took as a list row: the live row with the label's own serving, or a plain food's first place.
 */
describe('BRAND-FOODS-BE: a list food after one member logged it', () => {
  it('the live row with its label serving still shows once the live source answers again', async () => {
    const code = '0012345678912';
    const live = offProduct(code, 'Oat Shake', 'Northpeak', {
      serving_size: '1 bottle (340 ml)',
      serving_quantity: 340,
      serving_quantity_unit: 'ml',
      nutriments: {
        'energy-kcal_100g': 44,
        'energy-kcal_serving': 150,
        proteins_100g: 8.8,
        carbohydrates_100g: 1.2,
        fat_100g: 0.7,
      },
    });
    const list = [
      listRow(`off:${code}`, 'Oat Shake', 'Northpeak', {
        calories: 44,
        protein_g: 8.8,
        carbs_g: 1.2,
        fat_g: 0.7,
      }),
    ];
    const portion = (a: FoodSearchResponse) => [
      a.results[0].serving_size_grams,
      a.results[0].serving_description,
    ];
    const before = portion(await search(setup({ list, off: [live] }), 'northpeak oat shake'));
    expect(before).toEqual([340, '1 bottle (340 ml)']);
    // One member logs it while both sources refuse.
    const outage = setup({ list, usda: 'refused', off: 'refused', offDetail: 'refused' });
    await outage.service.resolveOrImportId(`off_${code}`, VIEWER);
    // Later, for any member, with the live sources answering.
    const later = setup({ list, off: [live], catalog: outage.stored });
    expect(portion(await search(later, 'northpeak oat shake'))).toEqual(before);
  });

  it('it does not take first place from a plain food, as it did not before it was logged', async () => {
    const plain = storedRow('plain', 'Beef, ground, 90% lean meat / 10% fat, raw', null, {
      tags: ['usda:7', 'basic-food'],
    });
    const list = [listRow('off:71', '90 10 Ground Beef', 'Northpeak')];
    const typed = 'ground beef 90/10';
    expect(ids(await search(setup({ list, catalog: [plain] }), typed))[0]).toBe('plain');
    const outage = setup({ list, usda: 'refused', off: 'refused', offDetail: 'refused' });
    await outage.service.resolveOrImportId('off_71', VIEWER);
    const later = setup({ list, catalog: [plain, ...outage.stored] });
    expect(ids(await search(later, typed))[0]).toBe('plain');
  });
});

/**
 * A list row of Open Food Facts holds numbers the public typed and no label serving (100 g). It
 * must not go before a live row of the typed brand that holds the label's own portion and numbers.
 */
describe("BRAND-FOODS-BE: the public's list rows and the live rows of the typed brand", () => {
  // The label's numbers for one portion, typed by the public as if they were for 100 g.
  const perPortion = { calories: 190, protein_g: 7, carbs_g: 8, fat_g: 16 };

  it('USDA answers and Open Food Facts refuses: its label row of the food stays first', async () => {
    const usda = [
      usdaFood(900, 'NORTHPEAK CREAMY PEANUT BUTTER', 'Big Foods Company', {
        servingSize: 33,
        servingSizeUnit: 'g',
        householdServingFullText: '2 Tbsp',
        foodNutrients: [
          { nutrientName: 'Energy', unitName: 'KCAL', value: 576 },
          { nutrientName: 'Protein', unitName: 'G', value: 21 },
          { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 24 },
          { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 48 },
        ],
      }),
    ];
    const list = [
      listRow('off:82', 'Natural NORTHPEAK Cream Peanut Butter', 'NORTHPEAK', perPortion),
    ];
    const vocabulary = [{ name: 'Peanut butter bites', brand_or_restaurant: 'Northpeak' }];
    const first = async (o: Setup) =>
      ids(
        await search(setup({ usda, off: 'refused', vocabulary, ...o }), 'northpeak peanut butter'),
      )[0];
    expect(await first({ list: [] })).toBe('usda_900');
    expect(await first({ list })).toBe('usda_900');
  });

  it('both answer: a list row whose brand is a part of the typed words gets no place its live twin does not get', async () => {
    const off = [
      offProduct('0000000000083', "Dale's Better Bread", "Dale's Better Bread", {
        serving_size: '1 slice (45 g)',
        serving_quantity: 45,
        serving_quantity_unit: 'g',
        nutriments: {
          'energy-kcal_100g': 250,
          'energy-kcal_serving': 113,
          proteins_100g: 11,
          carbohydrates_100g: 44,
          fat_100g: 3,
        },
      }),
    ];
    const perSlice = { calories: 70, protein_g: 3, carbs_g: 13, fat_g: 1 };
    const list = [listRow('off:84', "Dale's better bread", "Dale's", perSlice)];
    const first = async (o: Setup) =>
      ids(await search(setup({ off, ...o }), "dale's better bread"))[0];
    expect(await first({ list: [] })).toBe('off_0000000000083');
    expect(await first({ list })).toBe('off_0000000000083');
  });
});

/** What every member finds after one member logged `id` from the list while both sources refused. */
async function afterOneLog(list: Json[], id: string, later: Setup) {
  const outage = setup({ list, usda: 'refused', off: 'refused', offDetail: 'refused' });
  outage.requested.length = 0;
  await outage.service.resolveOrImportId(id, VIEWER);
  expect(outage.stored).toHaveLength(1);
  const catalog = [...(later.catalog ?? []), ...outage.stored];
  return { ...setup({ list, ...later, catalog }), catalog };
}
const kcalOf = (kcal: number) => ({
  calories: kcal,
  protein_g: 0,
  carbs_g: Math.min(100, kcal / 4),
  fat_g: kcal > 400 ? (kcal - 400) / 9 : 0,
});

describe('BRAND-FOODS-BE: one log of a list food changes nothing for the others', () => {
  const kinds = [
    ['1 bottle (340 ml)', 340, 'Oat Shake'],
    ['2 tbsp (32 g)', 32, 'Peanut Spread'],
    ['1 bar (60 g)', 60, 'Protein Bar'],
    ['1 cup (55 g)', 55, 'Honey Rings'],
  ] as const;
  const brands = ['Northpeak', 'Southfork', 'Eastvale', 'Westbrook', 'Midland', 'Highmoor'];
  const labels = kinds.flatMap(([text, grams, food], k) =>
    brands.map((brand, b) => ({ text, grams, food, brand, code: `00000001${k}${b}` })),
  );

  it('24 of 24 live rows with a label portion stay, each once, after their list copy was logged', async () => {
    const kept: string[] = [];
    for (const { text, grams, food, brand, code } of labels) {
      const live = offProduct(code, food, brand, {
        serving_size: text,
        serving_quantity: grams,
        nutriments: {
          'energy-kcal_100g': 180,
          'energy-kcal_serving': (180 * grams) / 100,
          proteins_100g: 18,
          carbohydrates_100g: 18,
          fat_100g: 4,
        },
      });
      const list = [listRow(`off:${code}`, food, brand, { calories: 181 })];
      const s = await afterOneLog(list, `off_${code}`, { off: [live] });
      const a = await search(s, `${brand} ${food}`);
      if (a.results.length === 1 && a.results[0].serving_size_grams === grams) kept.push(code);
    }
    expect(kept).toEqual(labels.map((l) => l.code));
  });

  it.each([
    ['ground beef 90/10', 'Beef, ground, 90% lean meat / 10% fat, raw', '90 10 Ground Beef'],
    ['ground beef 80/20', 'Beef, ground, 80% lean meat / 20% fat, raw', '80 20 Ground Beef'],
  ])('"%s" still starts with the plain row', async (typed, name, listed) => {
    const plain = storedRow('plain', name, null, { tags: ['usda:7', 'basic-food'] });
    const list = [listRow('off:71', listed, 'Ground Beef')];
    const s = await afterOneLog(list, 'off_71', { catalog: [plain] });
    expect(ids(await search(s, typed))).toEqual(['plain', 'stored-1']);
  });

  it('a stored copy with a new USDA id for the same package gives way to the live row', async () => {
    const s = await afterOneLog([BAR], 'usda_501', {
      usda: [usdaFood(777, 'PROTEIN BAR, PEANUT', 'Northpeak Foods', { gtinUpc: '012345678905' })],
    });
    expect(ids(await search(s, 'northpeak protein bar'))).toEqual(['usda_777']);
  });

  it('while no live source lists it, the stored copy shows once, in the place of its list row', async () => {
    const list = [OFF_BAR, listRow('off:9', 'Oat Bar with nuts', 'Northpeak')];
    const s = await afterOneLog(list, 'off_0012345678912', {});
    expect(ids(await search(s, 'northpeak oat bar'))).toEqual(['stored-1', 'off_9']);
  });

  it('it does not make the catalog answer alone, and shows only where the list is read', async () => {
    const egg = (i: number) => storedRow(`egg-${i}`, `Egg, whole, raw ${i}`, null);
    const list = [listRow('usda-branded:1', 'Egg', 'Northpeak')];
    const four = await afterOneLog(list, 'usda_1', { catalog: [1, 2, 3, 4].map(egg) });
    await search(four, 'eggs');
    expect(four.requested).toHaveLength(2);
    const five = await afterOneLog(list, 'usda_1', { catalog: [1, 2, 3, 4, 5].map(egg) });
    const names = (await search(five, 'eggs')).results.map((row) => row.name);
    expect(names).toEqual([1, 2, 3, 4, 5].map((i) => `Egg, whole, raw ${i}`));
    expect(five.requested).toHaveLength(0);
  });

  it('it teaches the spelling nothing: not from its name, not as a known word', async () => {
    const vocabulary = [
      { name: 'Yogurt, plain', brand_or_restaurant: null },
      { name: 'Yogurt', brand_or_restaurant: 'Chobina' },
      { name: 'Yogurt drink', brand_or_restaurant: 'Chobina' },
    ];
    const list = [listRow('off:1', 'Yogurt', 'Chobena')];
    const s = await afterOneLog(list, 'off_1', { vocabulary });
    expect((await search(s, 'chobena yogurt')).corrected_query).toBe('chobina yogurt');
    const stored = { name: 'Yogurt', brand_or_restaurant: 'Chobena', tags: ['truth:brand-list'] };
    const known = setup({ list, vocabulary: [...vocabulary, stored] });
    expect((await search(known, 'chobena yogurt')).corrected_query).toBe('chobina yogurt');
  });

  it('it is not in the list of foods shown before anything is typed', async () => {
    const row = storedRow('copy', 'A bar', 'Northpeak', { tags: ['off:1', 'truth:brand-list'] });
    const s = setup({ vocabulary: [row, storedRow('apple', 'Apple, raw', null)] });
    expect(ids(await search(s, ''))).toEqual(['apple']);
  });
});

describe('BRAND-FOODS-BE: where a list row stands', () => {
  const usdaPortion = (id: number, name: string, owner: string, text: string, grams: number) =>
    usdaFood(id, name, owner, {
      servingSize: grams,
      servingSizeUnit: 'g',
      householdServingFullText: text,
    });
  const offPortion = (code: string, name: string, brand: string, text: string, grams: number) =>
    offProduct(code, name, brand, {
      serving_size: text,
      serving_quantity: grams,
      nutriments: {
        'energy-kcal_100g': 180,
        'energy-kcal_serving': (180 * grams) / 100,
        proteins_100g: 18,
        carbohydrates_100g: 18,
        fat_100g: 4,
      },
    });
  // The searches of LO B2's table, the live rows in the sources' own shapes.
  const smucker = 'The J.M. Smucker Company';
  const table: [string, string, Setup, Json[], string][] = [
    [
      "dave's killer bread",
      'both answer',
      {
        off: [
          offPortion('91', "Dave's Killer Bread Muffins", "Dave's Killer Bread", '1 muffin', 62),
        ],
      },
      [listRow('off:1', "Dave's killer bread", "Dave's Killer Bread", kcalOf(70))],
      'off_91',
    ],
    [
      "dave's killer bread",
      'Open Food Facts refuses',
      {
        off: 'refused',
        usda: [usdaPortion(92, "DAVE'S KILLER BREAD, WHITE", 'Flowers Foods', '1 SLICE', 40)],
      },
      [listRow('off:1', "Dave's killer bread", "Dave's Killer Bread", kcalOf(70))],
      'usda_92',
    ],
    [
      'jif peanut butter',
      'Open Food Facts refuses',
      {
        off: 'refused',
        usda: [usdaPortion(93, 'JIF, CREAMY PEANUT BUTTER', smucker, '2 Tbsp', 33)],
      },
      [listRow('off:2', 'Peanut Butter', 'Jif', kcalOf(190))],
      'usda_93',
    ],
    [
      'gatorade',
      'Open Food Facts refuses',
      {
        off: 'refused',
        usda: [
          usdaPortion(94, 'GATORADE THIRST QUENCHER', 'The Gatorade Company', '12 fl oz', 355),
        ],
      },
      [listRow('off:3', 'Gatorade', 'Gatorade', kcalOf(1))],
      'usda_94',
    ],
    [
      'skippy peanut butter',
      'Open Food Facts refuses',
      {
        off: 'refused',
        usda: [
          usdaPortion(95, 'SKIPPY, PEANUT BUTTER SPREAD', 'Hormel Foods', '2 Tbsp', 32),
          usdaPortion(96, 'PEANUT BUTTER, CREAMY', 'Skippy Foods, LLC', '2 Tbsp', 32),
        ],
      },
      [listRow('off:4', 'Peanut Butter', 'Skippy', kcalOf(611))],
      'usda_96',
    ],
    [
      'honey nut cheerios',
      'Open Food Facts refuses',
      {
        off: 'refused',
        usda: [usdaPortion(97, 'HONEY NUT CHEERIOS CEREAL', 'General Mills', '3/4 cup', 28)],
      },
      [listRow('off:5', 'Honey Nut Cheerios', 'Cheerios', kcalOf(378))],
      'usda_97',
    ],
    [
      'quest bar',
      'both answer',
      { off: [offPortion('98', 'Quest Protein Bar', 'Quest Nutrition', '1 bar', 60)] },
      [listRow('off:6', 'Bar', 'Quest', kcalOf(300))],
      'off_98',
    ],
  ];
  const vocabulary = [
    { name: 'Peanut butter, smooth', brand_or_restaurant: null },
    { name: 'Bread, white', brand_or_restaurant: null },
    { name: 'Bar, granola, plain', brand_or_restaurant: null },
    { name: 'Cereals, honey nut', brand_or_restaurant: null },
  ];

  it.each(table)(
    '"%s" (%s): the live row with its own portion stays first',
    async (typed, _state, live, list, first) => {
      expect(ids(await search(setup({ ...live, vocabulary }), typed))[0]).toBe(first);
      const a = ids(await search(setup({ ...live, vocabulary, list }), typed));
      expect(a[0]).toBe(first);
      // It gives way; it does not go missing.
      expect(a).toContain(`off_${String(list[0].source_key).slice(4)}`);
    },
  );

  it('the list never changes the order of the other rows', async () => {
    const usda = [
      usdaPortion(1, 'NORTHPEAK, PEANUT BUTTER', 'Big Foods Company', '2 Tbsp', 32),
      usdaFood(2, 'PEANUT BUTTER CUPS', 'Northpeak'),
      usdaFood(3, 'CREAMY PEANUT BUTTER', 'Northpeak'),
    ];
    const catalog = [storedRow('sandwich', 'Peanut butter sandwich', null)];
    const typed = 'northpeak peanut butter';
    const before = ids(await search(setup({ usda, catalog, vocabulary }), typed));
    const list = [
      listRow('usda-branded:8', 'PEANUT BUTTER', 'Northpeak', {
        serving_description: '2 Tbsp',
        serving_size_grams: 32,
      }),
      listRow('off:9', 'Northpeak peanut butter', 'Northpeak'),
    ];
    const after = ids(await search(setup({ usda, catalog, vocabulary, list }), typed));
    // PROTEIN-SEARCH-BE: "Northpeak peanut butter" (off:9) is the "PEANUT BUTTER" of Northpeak: it stands once.
    expect(after).toHaveLength(5);
    expect(after.filter((id) => before.includes(id))).toEqual(before);
  });

  const target = 'Target Stores';
  it.each<[string, Json[], string]>([
    [
      'archer farms trail mix',
      [
        listRow('usda-branded:1', 'CHEWY GRANOLA BARS WITH TRAIL MIX', `ARCHER FARMS, ${target}`),
        listRow('usda-branded:2', 'ARCHER FARMS, TRAIL MIX', target),
      ],
      'usda_2',
    ],
    [
      'market pantry milk',
      [
        listRow('usda-branded:1', 'MILK CHOCOLATE CHIPS', `MARKET PANTRY, ${target}`),
        listRow('usda-branded:2', 'MARKET PANTRY, WHOLE MILK', target),
        listRow('off:3', 'Market milk with pantry spices', 'Northpeak'),
      ],
      'usda_2',
    ],
    [
      'chicken of the sea',
      [
        listRow('off:1', 'Chicken from the sea of green', 'Northpeak'),
        listRow('usda-branded:2', 'CHUNK LIGHT TUNA', 'Chicken of the Sea International'),
      ],
      'usda_2',
    ],
    [
      'kirkland almonds',
      [
        listRow('usda-branded:1', 'CHOCOLATE ALMONDS', 'KIRKLAND SIGNATURE, Costco Companies Inc.'),
        listRow('usda-branded:2', 'KIRKLAND SIGNATURE, ALMONDS', 'Costco Companies Inc.'),
      ],
      'usda_2',
    ],
  ])('"%s" starts with that food, whichever cell holds the brand', async (typed, list, first) => {
    const words = 'Chicken, trail mix, farms, market, pantry, milk, sea, almonds';
    const s = setup({ list, vocabulary: [{ name: words, brand_or_restaurant: null }] });
    expect(ids(await search(s, typed))[0]).toBe(first);
  });

  it.each([
    ['sun', 'Seeds, sun dried', 'Sun'],
    ['mars', 'Snacks, mars almond', 'Mars'],
    ['coke', 'Beverages, coke or cola', 'Coke'],
    ['silk', 'Corn silk, raw', 'Silk'],
    ['hash browns', 'Potatoes, hash browns, home-prepared', 'Hash Browns'],
  ])('"%s" typed alone: the brand never passes the plain food', async (typed, name, brand) => {
    const plain = storedRow('plain', name, null, { tags: ['usda:7', 'basic-food'] });
    const list = [
      listRow('usda-branded:1', `${brand} snack`, brand),
      listRow('off:2', name, brand),
    ];
    const s = setup({
      catalog: [plain],
      list,
      vocabulary: [{ name, brand_or_restaurant: null }],
    });
    expect(ids(await search(s, typed))[0]).toBe('plain');
  });

  it('a list row whose brand is typed goes before a plain food without that brand; on an equal match a list row comes last', async () => {
    const plain = storedRow('plain', 'Bar, granola, plain', null, { tags: ['basic-food'] });
    const holdsAll = { ...plain, name: 'Bar, northpeak, plain' };
    const list = [listRow('usda-branded:501', 'BAR', 'Northpeak')];
    const s = setup({ catalog: [plain], list, vocabulary });
    expect(ids(await search(s, 'northpeak bar'))).toEqual(['usda_501', 'plain']);
    const both = setup({ catalog: [holdsAll], list, vocabulary });
    expect(ids(await search(both, 'northpeak bar'))).toEqual(['plain', 'usda_501']);
    const tie = setup({
      usda: [
        usdaFood(1, 'OAT BAR, HONEY FLAVOUR', 'Westbrook'),
        usdaFood(3, 'OAT BAR, MAPLE FLAVOUR', 'Westbrook'),
      ],
      list: [listRow('off:2', 'Oat bar, nuts', 'Eastvale')],
    });
    expect(ids(await search(tie, 'oat bar'))).toEqual(['usda_1', 'usda_3', 'off_2']);
  });

  it('of one name and brand, the row nearest the middle of its group goes first; two rows keep their order', async () => {
    const cola = (code: string, kcal: number, name = 'Cola Pop') =>
      listRow(`off:${code}`, name, 'Northpeak', kcalOf(kcal));
    const s = setup({
      list: [
        cola('1', 140),
        cola('2', 369),
        cola('3', 42),
        cola('4', 40, 'Cola-pop'),
        cola('5', 44),
      ],
    });
    expect(ids(await search(s, 'northpeak cola pop')).slice(0, 2)).toEqual(['off_5', 'off_3']);
    const two = setup({ list: [cola('1', 140), cola('2', 42)] });
    expect(ids(await search(two, 'northpeak cola pop'))).toEqual(['off_1', 'off_2']);
  });
});

describe('BRAND-FOODS-BE: 0 kcal, one package, limits and guards', () => {
  const zero = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };

  it.each([
    ['Spring water', null, true],
    ['Green Tea', 'Beverages', true],
    ['Cold brew', 'Coffees', true],
    ['Diet Cola', null, true],
    ['Zero sugar', 'Sodas', true],
    ['Diet root beer', 'Sodas', true],
    ['Zero ginger ale', 'en:ginger-ales', true],
    ['Diet Cola', 'Non Alcoholic Beverages - Ready to Drink', true],
    ['Zero sugar non-alcoholic beer', 'Non Alcoholic Beverages - Ready to Drink', false],
    ['Zero sugar non alcoholic wine', null, false],
    ['Stevia packets', 'Sugars & Sweeteners', true],
    ['Sea Salt', null, true],
    ['Blackened rub', 'Herbs & Spices', true],
    ['Chocolate Chip Cookie Dough Protein Bar', 'Protein bars', false],
    ['Watermelon', null, false],
    ['Salted caramels', 'Candy', false],
    ['Coffee cake', null, false],
    ['Olive oil', 'Olive oils', false],
    ['Sancerre', null, false],
    ['White wine', 'Wines', false],
    ['Prosecco', 'Beverages', false],
    ['Light beer', 'Beers', false],
    ['Vodka, zero sugar', 'Spirits', false],
    ['Hard seltzer', null, false],
    ['Coffee with protein', null, false],
    ['Tea latte', null, false],
    ['Zero sugar shake', null, false],
    ['Chunk light tuna in water', null, false],
    ['Chicken in salt water', null, false],
    ['Beef with sea salt', null, false],
    ['Zero sugar jerky', null, false],
    ['Sea salt popcorn', null, false],
    ['Rice with seasoning', null, false],
    ['Sea salt almonds', null, false],
    ['Sea salt pistachios', null, false],
    ['Zero calorie seltzer', 'Alcohol', false],
    ['Zero sugar seltzer', 'Alcoholic Beverages', false],
  ])('a list row of 0 for everything: "%s" (%s) shows: %s', async (name, category, shows) => {
    const s = setup({ list: [listRow('off:1', name, 'Northpeak', { ...zero, category })] });
    expect(ids(await search(s, name))).toEqual(shows ? ['off_1'] : []);
    // What does not show is not logged either.
    const log = setup({ list: [listRow('off:1', name, 'Northpeak', { ...zero, category })] });
    const saved = await log.service.resolveOrImportId('off_1', VIEWER).catch(() => null);
    expect(saved !== null).toBe(shows);
  });

  it('0 kcal with a macro listed is not four zeros, and shows', async () => {
    const list = [listRow('off:1', 'Pickles', 'Northpeak', { ...zero, carbs_g: 1 })];
    expect(ids(await search(setup({ list }), 'pickles'))).toEqual(['off_1']);
  });

  it("USDA's live barcode is read, leading zeros aside, so one package shows once; the phone's row is as before", async () => {
    const s = setup({
      usda: [usdaFood(801, 'NORTHPEAK BAR', 'Northpeak', { gtinUpc: '012345678905' })],
      list: [
        listRow('usda-branded:700', 'NORTHPEAK BAR', 'Northpeak', { barcode: '00012345678905' }),
        listRow('usda-branded:701', 'NORTHPEAK BAR', 'Northpeak', { barcode: '00000000000017' }),
      ],
    });
    const a = await search(s, 'northpeak bar');
    expect(ids(a).sort()).toEqual(['usda_701', 'usda_801']);
    expect(JSON.stringify(a)).not.toContain('12345678905');
  });

  it('two list rows of one package show once: read twice for a store, or listed by both sources', async () => {
    const s = setup({
      list: [
        listRow('usda-branded:1', 'COSTCO PROTEIN BAR', 'Kirkland Signature'),
        listRow('usda-branded:2', 'COSTCO OAT PROTEIN BAR', 'Kirkland Signature', {
          barcode: '00000000000024',
        }),
        listRow('off:0000000000024', 'Costco protein bar with oats', 'Kirkland Signature'),
      ],
    });
    expect(ids(await search(s, 'costco protein bar')).sort()).toEqual(['usda_1', 'usda_2']);
  });

  it('an Open Food Facts list row gets no cup weight from its name or category', async () => {
    const over = { category: 'Beverages' };
    const row = async (key: string) =>
      (await search(setup({ list: [listRow(key, 'Milk, whole', null, over)] }), 'whole milk'))
        .results[0];
    expect((await row('usda-branded:1')).supports_volume_units).toBe(true);
    expect((await row('off:1')).supports_volume_units).toBe(false);
  });

  it.each([Number.NaN, Number.POSITIVE_INFINITY])(
    'a limit of %s reads as 50, and leaves the next member the whole answer',
    async (limit) => {
      const list = Array.from({ length: 60 }, (_, i) =>
        listRow(`usda-branded:${i + 1}`, `Northpeak bar ${i + 1}`, 'Northpeak'),
      );
      const s = setup({ list });
      expect((await search(s, 'northpeak bar', limit)).results).toHaveLength(50);
      expect((await search(s, 'northpeak bar')).results).toHaveLength(50);
      await search(s, '', limit);
      expect(s.foodItem.findMany).toHaveBeenLastCalledWith(expect.objectContaining({ take: 50 }));
    },
  );

  it('each list read tells the database to stop after 3 s, inside its own transaction', async () => {
    const s = setup({ list: [{ ...BAR, brand: 'Kirkland Signature' }] });
    await search(s, 'costco protein bar');
    expect(s.executed).toEqual(Array(2).fill('SET LOCAL statement_timeout = 3000'));
    // Nor does it wait longer for a connection, or hold one after the statement was stopped.
    expect(s.limits).toEqual(Array(2).fill({ maxWait: 3000, timeout: 6000 }));
    await s.service.resolveOrImportId('usda_501', VIEWER);
    expect(s.executed).toHaveLength(3);
  });

  it("two saves at once: when the other one stored a member's own food, it is not given", async () => {
    const code = '0012345678912';
    const s = setup({ list: [OFF_BAR], offDetail: 'refused' });
    s.foodItem.upsert.mockImplementationOnce(async () => {
      s.stored.push(
        storedRow('theirs', 'Their bar', null, { barcode: code, created_by_user_id: 'other' }),
      );
      throw Object.assign(new Error('unique'), { code: 'P2002' });
    });
    // The list's save was refused, so what the live source threw is thrown.
    await expect(s.service.resolveOrImportId(`off_${code}`, VIEWER)).rejects.toThrow(
      'OpenFoodFacts fetch failed: 503',
    );
    expect(s.stored.map((r) => r.id)).toEqual(['theirs']);
  });

  it('a stored food with a barcode and no source tag is confirmed by the list under that barcode', async () => {
    const soda = { calories: 40, protein_g: 0, carbs_g: 10, fat_g: 0 };
    const barcode = '0012345678912';
    const s = setup({
      stored: [storedRow('old', 'SODA', 'Northpeak', { ...soda, barcode })],
      list: [listRow(`off:${barcode}`, 'SODA', 'Northpeak', soda)],
      offDetail: 'refused',
    });
    expect(await s.service.resolveOrImportId('old', VIEWER)).toBe('old');
  });

  it('a stored food whose numbers cannot be true is not looked up in the list', async () => {
    const impossible = { calories: 900, protein_g: 1, carbs_g: 1, fat_g: 1 };
    const s = setup({
      stored: [storedRow('bad', 'BAR', 'Northpeak', { ...impossible, tags: ['usda:501'] })],
      list: [BAR],
      usdaDetail: 'refused',
    });
    await expect(s.service.resolveOrImportId('bad', VIEWER)).rejects.toThrow('not found');
    expect(s.listReads).toHaveLength(0);
  });
});

/**
 * FIX-1343-2: the brand list adds foods; it never makes a search start worse than it does today. The row that is first
 * without the list stays first when its name and brand hold every typed word. Rows as the reviews of round 2 read them
 * in the whole list and in the catalog, numbers per 100 g.
 */
describe('BRAND-FOODS-BE: the list never makes a search start worse than today', () => {
  type Food = [name: string, brand: string | null, text: string, grams: number, kcal: number];
  const TODAY = 1;
  const usdaRow = ([name, brand, text, grams, kcal]: Food, id = TODAY) => {
    const n = kcalOf(kcal);
    return usdaFood(id, name, brand ?? '', {
      servingSize: grams,
      servingSizeUnit: 'g',
      householdServingFullText: text,
      foodNutrients: [
        { nutrientName: 'Energy', unitName: 'KCAL', value: kcal },
        { nutrientName: 'Protein', unitName: 'G', value: 0 },
        { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: n.carbs_g },
        { nutrientName: 'Total lipid (fat)', unitName: 'G', value: n.fat_g },
      ],
    });
  };
  const catalogRow = ([name, brand, text, grams, kcal]: Food) =>
    storedRow(`usda_${TODAY}`, name, brand, {
      ...kcalOf(kcal),
      serving_description: text,
      serving_size_grams: grams,
      tags: [`usda:${TODAY}`, 'category:Sweets', 'basic-food'],
    });
  const listed = ([name, brand, text, grams, kcal]: Food, i: number) =>
    listRow(`usda-branded:${90 + i}`, name, brand, {
      ...kcalOf(kcal),
      serving_description: text,
      serving_size_grams: grams,
    });
  /** Where today's first row comes from, that row, and the list's rows that went before it. */
  const starts: [string, 'USDA' | 'catalog', Food, Food[]][] = [
    [
      'cinnamon toast crunch',
      'USDA',
      ['Cinnamon Toast Crunch Cereal', 'GENERAL MILLS SALES INC.', '3/4 cup', 31, 390],
      [
        ['CREAMY CINNAMON SPREAD, CINNAMON', 'CINNAMON TOAST CRUNCH, B&G Foods', '2 tbsp', 30, 380],
        ['CINNAMON INSTANT OATMEAL', 'CINNAMON TOAST CRUNCH, General Mills', '1 pouch', 38, 368],
      ],
    ],
    [
      "dave's killer bread",
      'USDA',
      ["DAVE'S KILLER BREAD, WHITE BREAD", 'Avb Corp.', '1 SLICE', 40, 275],
      [['KILLER CLASSIC ENGLISH MUFFINS', "DAVE'S KILLER BREAD, Avb Corp.", '1 MUFFIN', 62, 226]],
    ],
    [
      'nutter butter',
      'USDA',
      ['NUTTER BUTTER, PEANUT BUTTER COOKIES', 'Mondelez Global LLC', '1 pack', 53, 453],
      [['PEANUT BUTTER CEREAL', 'NUTTER BUTTER, Post Consumer Brands', '1 1/4 cup', 43, 419]],
    ],
    [
      'cracker barrel cheddar',
      'USDA',
      ['CRACKER BARREL, MILD CHEDDAR CHEESE', 'Kraft Heinz Foods Company', '1 ONZ', 28, 393],
      [['CHEDDAR MACARONI & CHEESE DINNER', 'CRACKER BARREL, Kraft Heinz', '3 oz', 85, 318]],
    ],
    [
      'birds eye broccoli',
      'USDA',
      ['BIRDS EYE, BROCCOLI FLORETS', 'Conagra Brands', '1 cup', 85, 29],
      [['POTATO TOTS WITH BROCCOLI', 'BIRDS EYE, Conagra Brands', '9 tots', 85, 165]],
    ],
    [
      'oikos pro',
      'USDA',
      ['OIKOS PRO, VANILLA YOGURT', 'Danone US, LLC', '1 container', 150, 93],
      [['VANILLA PROTEIN BAR', 'OIKOS PRO, Danone US, LLC', '1 bar', 60, 400]],
    ],
    [
      "reese's puffs",
      'USDA',
      ["REESE'S PUFFS CEREAL", 'GENERAL MILLS SALES INC.', '3/4 cup', 29, 414],
      [["CHOCOLATE CUP WITH REESE'S PUFFS", "REESE'S, The Hershey Company", '1 cup', 34, 500]],
    ],
    [
      'velveeta',
      'catalog',
      ['KRAFT VELVEETA Pasteurized Process Cheese Spread', null, '1 oz', 28, 303],
      [['VELVEETA, CHEESY MASHED POTATOES', 'Kraft Heinz Foods Company', '1 cup', 140, 120]],
    ],
    [
      'snickers',
      'catalog',
      ['Candies, MARS SNACKFOOD US, SNICKERS Bar', null, '1 bar (2 oz)', 57, 491],
      [['SNICKERS, PUMPKIN', 'Mars Chocolate North America LLC', '1 pumpkin', 31, 516]],
    ],
    [
      'milky way',
      'catalog',
      ['Candies, MARS SNACKFOOD US, MILKY WAY Bar', null, '1 bar', 58, 456],
      [['MILKY WAY, ICE CREAM BARS', 'Mars Chocolate North America LLC', '1 bar', 50, 340]],
    ],
    [
      'land o lakes butter',
      'USDA',
      ['BUTTER', "Land O'Lakes, Inc.", '1 Tbsp', 14, 714],
      [
        ['Land O Lakes Salted Butter Sticks', "Land O'Lakes, Inc.", '1 Tbsp', 15, 21],
        ['LAND O LAKES BUTTER WITH CINNAMON SUGAR', "Land O'Lakes, Inc.", '1 Tbsp', 14, 500],
      ],
    ],
  ];
  const other = offProduct('0000000000055', 'Snack mix', 'Northpeak');
  const first = async (o: Setup, typed: string) => ids(await search(setup(o), typed))[0];

  describe.each<[string, Setup]>([
    ['both services answer', { off: [other] }],
    ['Open Food Facts refuses', { off: 'refused' }],
    ['both services refuse', { off: 'refused', usda: 'refused' }],
  ])('%s', (_state, live) => {
    // While USDA refuses, only a row of our own catalog is there today.
    const here = starts.filter(([, from]) => live.usda !== 'refused' || from === 'catalog');
    it.each(here)(
      '"%s" starts with the %s row, before and after one log of a list row',
      async (typed, from, row, rows) => {
        const today: Setup = {
          ...live,
          ...(from === 'USDA' ? { usda: [usdaRow(row)] } : { catalog: [catalogRow(row)] }),
        };
        const list = rows.map(listed);
        const start = `usda_${TODAY}`;
        expect(await first({ ...today, list: [] }, typed)).toBe(start);
        const a = ids(await search(setup({ ...today, list }), typed));
        expect(a[0]).toBe(start);
        // The list adds its foods behind it.
        expect(a).toEqual(expect.arrayContaining(['usda_90']));
        for (const usdaDetail of ['refused', usdaRow(rows[0], 90)] as const) {
          const log = setup({ list, usdaDetail });
          await log.service.resolveOrImportId('usda_90', VIEWER);
          const catalog = [...(today.catalog ?? []), ...log.stored];
          expect(await first({ ...today, list, catalog }, typed)).toBe(start);
        }
      },
    );
  });

  /**
   * The phone searches while a member types (600 ms after a letter), so the last word is often half typed. The word
   * search reads it as the start of a word, and reads no small word ("of", "with"); the row that is first today is read
   * the same way. The rows are rows of the catalog, of USDA Branded and of the real list, and a few made up.
   */
  const asTyped: [string, string, 'USDA' | 'catalog', Food, Food[]][] = [
    [
      'the last word half typed',
      "dave's killer brea",
      'USDA',
      starts[1][2],
      [["Dave's killer bread", "Dave's", HUNDRED, 100, 70]],
    ],
    ['the last word half typed', 'cracker barrel chedd', 'USDA', starts[3][2], starts[3][3]],
    ['the last word half typed', 'birds eye brocc', 'USDA', starts[4][2], starts[4][3]],
    [
      'the last word half typed',
      'burger king french fri',
      'catalog',
      ['BURGER KING, french fries', null, '1 small serving', 74, 280],
      [['Burger King, Sweet French Fries', 'Burger King', HUNDRED, 100, 451]],
    ],
    [
      'the last word half typed',
      '80 20 ground bee',
      'catalog',
      ['Beef, ground, 80% lean meat / 20% fat, raw', null, HUNDRED, 100, 243],
      [['80 20 Ground Beef Patties', 'Meijer', HUNDRED, 100, 301]],
    ],
    [
      'the last word half typed',
      'ground chic',
      'catalog',
      ['Chicken, ground, raw', null, '4 oz crumbled', 113, 143],
      [['ground chicken', "Nature's Basket", HUNDRED, 100, 140]],
    ],
    [
      'the last word half typed',
      'past',
      'catalog',
      ['Pasta, dry', null, '2 oz dry (56g)', 56, 371],
      [['PAST. FRZN CRABMEAT', 'PACKERS, Beaver Street Fisheries Inc.', '2 oz', 96, 62]],
    ],
    [
      'two letters of the last word',
      'a pl',
      'catalog',
      ['Plums, raw', null, '1 cup, sliced', 165, 46],
      [['PL A PLUM BAR', 'Northpeak', '1 bar', 40, 345]],
    ],
    [
      'a small word',
      'a banana',
      'catalog',
      ['Banana, raw', null, '1 medium (118g)', 118, 89],
      [['Pera banana', 'Frulla', HUNDRED, 100, 69]],
    ],
    [
      'a small word',
      'cup of coffee',
      'USDA',
      ['COFFEE K-CUP PODS', "Eight O'Clock Coffee", '1 K-Cup pod', 9.4, 0],
      [
        [
          'LAYERS OF CRUSHED COOKIE CRUMBLES, COFFEE ICE CREAM AND FUDGE DESSERT CUPS, MISSISSIPPI MUD PIE',
          "FRIENDLY'S",
          '1 dessert cup',
          172,
          256,
        ],
      ],
    ],
    [
      'a small word',
      'stick of butter',
      'USDA',
      ['BUTTER STICKS, SALTED', 'Weis Markets, Inc.', '1 Tbsp', 14, 714],
      [
        [
          'BLEND OF BUTTER TOFFEE PEANUTS, CAJUN SESAME STICKS & ALMONDS TRAIL MIX, CAJUN',
          'GREAT VALUE',
          '0.25 cup',
          30,
          533,
        ],
      ],
    ],
    [
      'a small word on the way to a longer one ("be", "beef")',
      '80 20 ground be',
      'catalog',
      ['Beef, ground, 80% lean meat / 20% fat, raw', null, HUNDRED, 100, 243],
      [
        ['80 20 Ground Beef', 'Signature Select', '4 Serving (112 g)', 112, 250],
        ['80 20 GROUND BEEF PATTIES', 'Be Well Foods', '4 oz', 113, 250],
      ],
    ],
    [
      'a count in front',
      '2 scrambled eggs',
      'USDA',
      ['Egg, whole, cooked, scrambled', '', '1 large', 61, 149],
      [['IHOP, 2 Scrambled Eggs', 'IHOP', HUNDRED, 100, 221]],
    ],
    [
      'a count in front',
      "2 denny's boiled eggs",
      'USDA',
      ["EGGS, BOILED, DENNY'S STYLE", 'Northpeak', '2 eggs', 100, 155],
      [["Denny's, 2 Eggs, Boiled", "Denny's", HUNDRED, 100, 155]],
    ],
    [
      'an ending ("mixed", "mix")',
      'mixed nuts',
      'USDA',
      ['NUT MIX, SALTED', 'Northpeak', '1/4 cup', 28, 600],
      [['Mixed Nuts', 'Mixed Nuts', HUNDRED, 100, 600]],
    ],
    [
      'words after the eighth, which no search reads',
      "dave's killer bread 21 whole grains and seeds thin sliced",
      'USDA',
      ["DAVE'S KILLER BREAD, 21 WHOLE GRAINS AND SEEDS", 'Avb Corp.', '1 SLICE', 45, 267],
      [['21 WHOLE GRAINS AND SEEDS', "DAVE'S KILLER BREAD, Avb Corp.", '1 SLICE', 28, 250]],
    ],
    [
      'an ending ("dried", "dry")',
      'dry quinoa',
      'USDA',
      ['DRIED QUINOA', 'Family Food Distributors, Inc.', '1.58 ONZ', 45, 356],
      [
        [
          'SUNFLOWER CRUNCH SALAD, SWEET ONION VINAIGRETTE, DRY ROASTED EDAMAME, TOASTED QUINOA CHOPPED KIT',
          'Hy-Vee, Inc.',
          '1.5 cup',
          100,
          170,
        ],
      ],
    ],
    [
      'an ending ("dried", "dry")',
      'dried pasta',
      'catalog',
      ['Pasta, dry', null, '2 oz dry (56g)', 56, 371],
      [['FREEZE DRIED PASTA PRIMAVERA', 'Oregon Freeze Dry Foods Inc.', '1 cup', 54, 407]],
    ],
    [
      'an ending ("dried", "dry")',
      'dried oats',
      'catalog',
      ['Oats, rolled, dry', null, '1/2 cup dry (40g)', 40, 379],
      [
        [
          'ORGANIC SUPER OMEGA SQUARES OATS, NUTS, SEEDS & DRIED FRUIT',
          "WELLA ORGANICS, Gladder's Gourmet Cookies, Inc.",
          '2 PIECES',
          38,
          447,
        ],
      ],
    ],
    [
      'an ending ("dried", "dry")',
      'dry basil',
      'catalog',
      ['Spices, basil, dried', null, '1 tsp, leaves', 0.7, 233],
      [
        [
          'ROSEMARY, THYME & BASIL DRY SEASONED HERB PORK LOIN FILET, ROSEMARY, THYME & BASIL',
          'HORMEL ALWAYS TENDER, Hormel Foods Corporation',
          '4 ONZ',
          112,
          107,
        ],
      ],
    ],
    [
      'a small word of one letter, beside its neighbour in the name of a brand that has it',
      'a waffle',
      'catalog',
      ['Waffles, plain, frozen, ready-to-heat', null, '1 waffle', 39, 285],
      [['Chick-Fil-A, Waffle Potato Fries', 'Chick-Fil-A', HUNDRED, 100, 464]],
    ],
  ];
  it.each(asTyped)(
    '%s: "%s" starts with the %s row of today',
    async (_why, typed, from, row, rows) => {
      const today: Setup =
        from === 'USDA'
          ? { usda: [usdaRow(row)], off: 'refused' }
          : { catalog: [catalogRow(row)], off: 'refused' };
      expect(await first(today, typed)).toBe(`usda_${TODAY}`);
      const a = ids(await search(setup({ ...today, list: rows.map(listed) }), typed));
      expect(a).toEqual(expect.arrayContaining(['usda_90']));
      expect(a[0]).toBe(`usda_${TODAY}`);
    },
  );

  // A count in front, and one more live USDA row that only happens to start with that number: a dozen eggs, another cut, a
  // size in inches. It is not the food that is typed, so the number still names nothing. Every row is a real one; that USDA
  // sends these together is modelled, not recorded.
  it.each<[string, Food, Food, Food]>([
    [
      '1 scrambled egg',
      ['SCRAMBLED EGGS', "Eggland's Best, Inc.", '0.5 cup', 124, 113],
      ['1 DOZEN FARM FRESH EGGS', 'SPARTAN', '1 EGG', 50, 143],
      ["Denny's, 1 Egg, Scrambled", "Denny's", HUNDRED, 100, 353],
    ],
    [
      '2 scrambled eggs',
      ['SCRAMBLED EGGS', "Eggland's Best, Inc.", '0.5 cup', 124, 113],
      ['2 HARD COOKED PEELED EGGS', "Eggland's Best, Inc.", '1 egg', 44, 114],
      ['IHOP, 2 Scrambled Eggs', 'IHOP', HUNDRED, 100, 221],
    ],
    [
      '3 chicken tenders',
      ['CHICKEN TENDERS', 'Meijer, Inc.', '5 PIECES', 88, 250],
      ['3 OZ BEEF TENDER MED07', 'Beaver Street Fisheries Inc.', '4 oz', 113, 142],
      [
        'Tyson True Tenderpressed IF Unbreaded Boneless Skinless Chicken Breast Filets, 3 oz.',
        'Tyson Foods Inc.',
        '100 GRAM',
        100,
        97,
      ],
    ],
    [
      '4 corn tortillas',
      ['CORN TORTILLA', 'El Tortillero LLC', '2 TORTILLAS', 51, 216],
      ['4"" TACO SHELLS', 'Moctec Enterprises, Inc.', '4 TACO SHELLS', 31, 419],
      [
        'SANTA FE A BLEND OF ICEBERG & GREEN LEAF LETTUCE, SHREDDED 4-CHEESE BLEND, SEASONED TORTILLA CHIPS, CRISPY CORN',
        'READY PAC FOODS BISTRO, Ready Pac Produce, Inc.',
        '1 cup',
        100,
        150,
      ],
    ],
  ])(
    'a count in front: "%s" starts with the USDA row of today when another live food starts with that number',
    async (typed, row, other, food) => {
      const today: Setup = { usda: [usdaRow(row), usdaRow(other, 2)], off: 'refused' };
      expect(await first(today, typed)).toBe(`usda_${TODAY}`);
      const a = ids(await search(setup({ ...today, list: [listed(food, 0)] }), typed));
      expect(a).toEqual(expect.arrayContaining(['usda_90', 'usda_2']));
      expect(a[0]).toBe(`usda_${TODAY}`);
    },
  );

  it.each([
    ['land o lakes butter', 'BUTTER', "Land O'Lakes, Inc."],
    ["land o'lakes butter", 'BUTTER', 'LAND O LAKES'],
    ['land olakes butter', 'BUTTER', 'Land O\u2019 Lakes'],
    ['daves killer bread', "DAVE'S KILLER BREAD, WHITE", 'Avb Corp.'],
    ["dave's killer bread", 'WHITE BREAD', 'Daves Killer Bread'],
    ['kit kat bar', 'KITKAT, WAFER BAR', 'The Hershey Company'],
    ['cheezits', 'CHEEZ-IT, BAKED SNACK', 'Kellogg Company'],
    ['cheezi', 'CHEEZ-IT, BAKED SNACK', 'Kellogg Company'],
    ['7 up', '7UP, LEMON LIME SODA', 'Keurig Dr Pepper'],
    ['ben and jerrys cherry garcia', 'CHERRY GARCIA ICE CREAM', "Ben & Jerry's"],
    ['haagen dazs creme brulee', 'Cr\u00e8me br\u00fbl\u00e9e ice cream', 'H\u00e4agen-Dazs'],
    ['oreo cookie', 'OREO, SANDWICH COOKIES', 'Mondelez Global LLC'],
    ['snack sandwiches', 'SNACK, HAM SANDWICH', 'Northpeak'],
    ['iced tea lemon', 'ICE TEA, LEMON', 'Northpeak'],
    ['whipping cream', 'WHIPPED CREAM', 'Northpeak'],
    ['chopped salad kit', 'CHOP SALAD KIT', 'Northpeak'],
    ['costco protein bar', 'CRISPY PROTEIN BAR', 'Kirkland Signature'],
    ["sam's club trail mix", 'SWEET TRAIL MIX', 'Member\u2019s Mark'],
  ])('"%s" is held by "%s" of %s, however it is written', async (typed, name, brand) => {
    const today: Setup = { usda: [usdaRow([name, brand, '1 piece', 40, 200])], off: 'refused' };
    const list = [listed([typed, typed, '1 piece', 40, 200], 0)];
    expect(await first({ ...today, list }, typed)).toBe(`usda_${TODAY}`);
  });

  it('a member finds the own food that was first today first, and the others the row that was', async () => {
    const [typed, , row, rows] = starts[0];
    const own = storedRow('mine', 'Cinnamon toast crunch bowl', null, {
      created_by_user_id: VIEWER,
    });
    const list = rows.map(listed);
    const today: Setup = { usda: [usdaRow(row)], off: 'refused' };
    expect(await first({ ...today, own: [own] }, typed)).toBe('mine');
    expect(await first({ ...today, own: [own], list }, typed)).toBe('mine');
    expect(await first({ ...today, list }, typed)).toBe(`usda_${TODAY}`);
  });

  it.each<[string, Food, Food]>([
    [
      'archer farms trail mix',
      ['TRAIL MIX', 'Northpeak', '1/4 cup', 30, 480],
      ['ARCHER FARMS, TRAIL MIX', 'Target Stores', '1/4 cup', 30, 480],
    ],
    [
      'market pantry milk',
      ['MARKET MILK', 'Northpeak', '1 cup', 240, 60],
      ['MARKET PANTRY, WHOLE MILK', 'Target Stores', '1 cup', 240, 60],
    ],
    [
      'chicken of the sea',
      ['CHICKEN SEA SALT SNACK', 'Northpeak', '1 oz', 28, 200],
      ['CHUNK LIGHT TUNA', 'Chicken of the Sea International', '1 can', 113, 90],
    ],
    [
      'special k',
      ['SPECIAL CEREAL', 'Northpeak', '1 cup', 30, 380],
      ['SPECIAL K, CEREAL', 'Kellogg Company US', '1 cup', 31, 380],
    ],
    // A small word, a count in front or two letters at the end count when a listed row is written with them.
    [
      'just egg',
      ['Egg white, raw', '', '1 large', 33, 52],
      ['Just Egg', 'Eat Just', '3 tbsp', 46, 130],
    ],
    [
      "nature's own bread",
      ['ALL NATURE BREAD', 'Northpeak', '1 slice', 26, 260],
      ['BREAD, HONEY OAT', "NATURE'S OWN, Flowers Foods, Inc.", '1 slice', 26, 269],
    ],
    [
      'alani nu',
      ['PURIFIED WATER', 'Alani Nutrition LLC', '12 fl oz', 355, 1],
      ['Cherry Bomb', 'Alani Nu', '1 can', 355, 3],
    ],
    [
      '7 up',
      ['TURKEY, 93% LEAN, 7% FAT', 'Northpeak', '4 oz', 113, 150],
      ['Lemon Lime Soda', '7 Up', '1 can', 355, 39],
    ],
    [
      '5 gum',
      ['GUM', 'Northpeak', '1 piece', 2, 300],
      ['5 GUM, RAIN', 'Wrigley', '1 stick', 2, 300],
    ],
    [
      '365 almond milk',
      ['ALMOND DRINK WITH MILK', 'Northpeak', '1 cup', 240, 15],
      ['365 ALMOND MILK', 'Whole Foods Market', '1 cup', 240, 15],
    ],
    [
      '365',
      ['ALMOND BUTTER', 'Northpeak', '2 tbsp', 32, 600],
      ['365 ALMOND BUTTER', 'Whole Foods Market', '2 tbsp', 32, 600],
    ],
    // A number at the end or inside a word is what is asked for; only the last word is held by a word it starts.
    [
      'core power 42',
      ['CORE POWER, VANILLA', 'fairlife', '1 bottle', 414, 41],
      ['CORE POWER ELITE, 42 G PROTEIN', 'fairlife', '1 bottle', 414, 56],
    ],
    [
      '5hour energy',
      ['ENERGY DRINK', 'Northpeak', '1 can', 355, 45],
      ['EXTRA STRENGTH 5HOUR ENERGY', 'Living Essentials', '1 bottle', 57, 7],
    ],
    [
      'dr pepper zero',
      ['PEPPER, ZERO', 'Northpeak', '1 can', 355, 1],
      ['ZERO SUGAR SODA', 'Dr Pepper', '1 can', 355, 1],
    ],
    // "Fried" is not "fries", and "red" is not "rings", whatever the ending.
    [
      'northpeak waffle fries',
      ['WAFFLE FRIED CHIPS', 'Northpeak', '1 bag', 43, 512],
      ['NORTHPEAK, WAFFLE POTATO FRIES', 'Northpeak', '1 serving', 125, 330],
    ],
    // A brand people know by one word stays that word, though its root is another food's ("oat", "wonder", "sole").
    [
      'icee orange',
      ['ICE POPS, ORANGE', 'Northpeak', '1 pop', 55, 21],
      ['ICEE, ORANGE SLUSH', 'Icee', '1 cup', 240, 76],
    ],
    [
      'grainful oats',
      ['WHOLE GRAIN OATS', 'Northpeak', '1/2 cup', 40, 389],
      ['GRAINFUL, CHICKEN & OATS', 'Beetnpath, LLC', '1 meal', 283, 95],
    ],
    [
      'solely',
      ['FLOUNDER AND SOLE', 'Northpeak', '1 fillet', 113, 70],
      ['SOLELY, MANGO STRIPS', 'Solely Inc', '4 pieces', 40, 375],
    ],
    [
      'oatly',
      ['OAT BRAN', 'Northpeak', '1 cup', 94, 246],
      ['OATLY, OAT MILK', 'Oatly Inc.', '1 cup', 240, 58],
    ],
    [
      'wonderful',
      ['WONDER HAMBURGER ROLLS', 'Northpeak', '1 roll', 43, 273],
      ['WONDERFUL, SALTED ALMONDS', 'Wonderful Pistachios & Almonds Llc', '1 oz', 28, 600],
    ],
    [
      'onion rings',
      ['ONIONS, RED', 'Northpeak', '1 onion', 100, 40],
      ['ONION RINGS', 'Northpeak', '6 rings', 85, 330],
    ],
    [
      'ham sandwich',
      ['HAMBURGER SANDWICH', 'Northpeak', '1 sandwich', 150, 250],
      ['HAM & CHEESE SANDWICH', 'Northpeak', '1 sandwich', 150, 250],
    ],
    // Only Costco's own rows hold the store typed.
    [
      'costco protein bar',
      ['PROTEIN BAR', 'Northpeak', '1 bar', 60, 380],
      ['CRISPY PROTEIN BAR', 'Kirkland Signature', '1 bar', 60, 380],
    ],
  ])(
    '"%s": no row of today holds all the words, so the list row that does is first',
    async (typed, row, food) => {
      const today: Setup = { usda: [usdaRow(row)], off: 'refused' };
      expect(await first(today, typed)).toBe(`usda_${TODAY}`);
      expect(await first({ ...today, list: [listed(food, 0)] }, typed)).toBe('usda_90');
    },
  );

  it("a list row with no portion stays behind a row that has one, when only that row's brand holds the brand typed", async () => {
    const usda = [
      usdaFood(1, 'NORTHPEAK OAT BAR', 'Big Foods Company'),
      usdaRow(['CHEWY OAT BAR, HONEY', 'Northpeak', '1 bar', 40, 400], 2),
    ];
    const s = setup({ usda, off: 'refused', list: [listRow('off:3', 'Northpeak oat bar', null)] });
    expect(ids(await search(s, 'northpeak oat bar'))).toEqual(['usda_1', 'usda_2', 'off_3']);
  });

  it('a list row with no portion does not wait behind a row that has one and is another food', async () => {
    const usda = [usdaRow(['BARLEY', 'Southfork', '1 cup', 184, 350])];
    const list = [listRow('off:3', 'Northpeak Oats', 'Northpeak')];
    const s = setup({ usda, off: 'refused', list });
    expect(ids(await search(s, 'northpeak oats'))).toEqual(['off_3', 'usda_1']);
  });

  it("two typed words stay a brand when only another brand's packaged food holds them both", async () => {
    const usda = [usdaRow(['PANTRY MIX, MARKET STYLE', 'Southfork Foods', '1 cup', 60, 400])];
    const list = [
      listed(['PANTRY MARKET SPICE', 'Eastvale', '1 tsp', 2, 300], 0),
      listed(['WHOLE MILK', 'MARKET PANTRY, Target Stores', '1 cup', 240, 60], 1),
    ];
    const s = setup({ usda, off: 'refused', list });
    expect(ids(await search(s, 'market pantry'))).toEqual(['usda_1', 'usda_91', 'usda_90']);
  });

  it('a brand of one word is a brand by the vocabulary only, not by standing in the typed words', async () => {
    const usda = [
      usdaRow(['HONEY BAR', 'Northpeak', '1 bar', 40, 400]),
      usdaRow(['BAR WITH HONEY', 'Northpeak', '1 bar', 40, 400], 2),
    ];
    const list = [listed(['OAT SNACK BAR', 'Honey', '1 bar', 40, 400], 0)];
    const s = setup({ usda, off: 'refused', list });
    expect(ids(await search(s, 'honey bar'))).toEqual(['usda_1', 'usda_2', 'usda_90']);
  });

  it("a food's name misspelled in the list keeps no typed word: the search is corrected as it is today", async () => {
    const plain = storedRow('plain', 'Yogurt, Greek, plain', null, { tags: ['basic-food'] });
    const vocabulary = [
      { name: 'Yogurt, Greek, plain', brand_or_restaurant: null },
      { name: 'Yogurt, plain', brand_or_restaurant: null },
    ];
    const list = [listRow('usda-branded:501', 'NORTHPEAK, GREEK YOUGURT', 'Northpeak')];
    for (const rows of [[], list]) {
      const a = await search(setup({ catalog: [plain], vocabulary, list: rows }), 'greek yougurt');
      expect([a.corrected_query, ids(a)[0]]).toEqual(['greek yogurt', 'plain']);
    }
  });

  it('the middle of a name and brand counts the rows of every source', async () => {
    const cola = (code: string, kcal: number) =>
      listRow(`off:${code}`, 'Cola Pop', 'Northpeak', kcalOf(kcal));
    const live = offProduct('3', 'Cola Pop', 'Northpeak', {
      nutriments: {
        'energy-kcal_100g': 44,
        proteins_100g: 0,
        carbohydrates_100g: 11,
        fat_100g: 0,
      },
    });
    const s = setup({ off: [live], list: [cola('1', 140), cola('2', 42)] });
    expect(ids(await search(s, 'northpeak cola pop'))).toEqual(['off_3', 'off_2', 'off_1']);
  });
});

/** Every rule must read a stored copy as a list row, whichever way it was stored. */
describe('BRAND-FOODS-BE: one log of a list food while its own product page answers', () => {
  // Label numbers of the kind the list holds; the page gives the same numbers as the list.
  const beef = { calories: 170, protein_g: 20, carbs_g: 0, fat_g: 10 };
  const burger = { calories: 228, protein_g: 11, carbs_g: 20, fat_g: 11.5 };
  const spread = { calories: 600, protein_g: 22, carbs_g: 22, fat_g: 48 };
  const page = (code: string, name: string, brand: string, n: typeof beef) =>
    offProduct(code, name, brand, {
      nutriments: {
        'energy-kcal_100g': n.calories,
        proteins_100g: n.protein_g,
        carbohydrates_100g: n.carbs_g,
        fat_100g: n.fat_g,
      },
    });
  const plainBeef = storedRow('plain', 'Beef, ground, 90% lean meat / 10% fat, raw', null, {
    ...beef,
    tags: ['usda:7', 'basic-food'],
  });
  const chainBurger = storedRow('usda-own', 'BURGER KING, WHOPPER, no cheese', null, {
    ...burger,
    serving_description: '1 item',
    serving_size_grams: 291,
    tags: ['usda:8', 'usda-category:Fast Foods', 'basic-food'],
  });
  const jif = usdaFood(93, 'JIF, CREAMY PEANUT BUTTER', 'The J.M. Smucker Company', {
    servingSize: 33,
    servingSizeUnit: 'g',
    householdServingFullText: '2 Tbsp',
  });
  const vocabulary = [{ name: 'Peanut butter, smooth', brand_or_restaurant: null }];
  const cases: [string, string, [string, string, typeof beef], Setup, string][] = [
    ['ground beef 90/10', 'plain', ['90 10 Ground Beef', 'The Kwikery', beef], {}, 'plain'],
    ['whopper', 'chain', ['Whopper', 'Burger King', burger], {}, 'usda-own'],
    ['jif peanut butter', 'USDA', ['Peanut Butter', 'Jif', spread], { vocabulary }, 'usda_93'],
  ];
  const code = '0000000000071';

  describe.each(['refuses', 'answers'] as const)('the page %s', (state) => {
    it.each(cases)('"%s" still starts with the %s row', async (typed, _kind, food, more, first) => {
      const [name, brand, numbers] = food;
      const list = [listRow(`off:${code}`, name, brand, numbers)];
      const live: Setup = {
        ...more,
        list,
        off: 'refused',
        usda: first === 'usda_93' ? [jif] : [],
        offDetail: state === 'answers' ? page(code, name, brand, numbers) : 'refused',
      };
      const catalog = { plain: [plainBeef], 'usda-own': [chainBurger] }[first] ?? [];
      const before = setup({ ...live, catalog });
      expect(ids(await search(before, typed))).toEqual([first, `off_${code}`]);
      // One member taps the second row.
      await before.service.resolveOrImportId(`off_${code}`, VIEWER);
      expect(before.stored).toHaveLength(1);
      // What every member finds from then on.
      const after = setup({ ...live, catalog: [...catalog, ...before.stored] });
      expect(ids(await search(after, typed))).toEqual([first, 'stored-1']);
    });
  });

  it('a USDA food keeps the brand the list gave it, so the next member still finds it by that brand', async () => {
    // The list writes the pack's brand and then the maker; the live page is stored with the maker alone.
    const chili: Setup = {
      list: [
        listRow('usda-branded:501', 'CHUNKY BEEF CHILI', 'HORMEL CHILI, Hormel Foods Corporation', {
          serving_description: '1 cup (236g)',
          serving_size_grams: 236,
        }),
        listRow('off:0000000000072', 'Cilantro Lime Chili with Beans', 'Hormel Chili'),
      ],
      usda: 'refused',
      off: 'refused',
      usdaDetail: usdaFood(501, 'CHUNKY BEEF CHILI', 'Hormel Foods Corporation', {
        brandName: 'HORMEL CHILI',
        servingSize: 236,
        servingSizeUnit: 'g',
        householdServingFullText: '1 cup (236g)',
      }),
    };
    const before = setup(chili);
    expect(ids(await search(before, 'hormel chili'))).toEqual(['usda_501', 'off_0000000000072']);
    const id = await before.service.resolveOrImportId('usda_501', VIEWER);
    const after = setup({ ...chili, catalog: before.stored });
    expect(ids(await search(after, 'hormel chili'))).toEqual([id, 'off_0000000000072']);
  });

  it("the food stored from its own page has the list's brand, and the page's when the list has none", async () => {
    const brands = async (usda: string | null, off: string | null) => {
      const s = setup({
        ...live,
        list: [
          { ...BAR, brand: usda },
          { ...OFF_BAR, brand: off },
        ],
      });
      await s.service.resolveOrImportId('usda_501', VIEWER);
      await s.service.lookupByBarcode('0012345678912', VIEWER);
      return s.stored.map((r) => r.brand_or_restaurant);
    };
    expect(await brands('NORTHPEAK, Big Foods Company', 'Northpeak Bars')).toEqual([
      'NORTHPEAK, Big Foods Company',
      'Northpeak Bars',
    ]);
    expect(await brands(null, null)).toEqual(['Northpeak Foods', 'Northpeak']);
  });

  it('the list is asked for the code that was typed, whatever way the product page writes it', async () => {
    const offDetail = offProduct('12345678912', 'Oat Bar', 'Northpeak');
    const s = setup({ offDetail, list: [OFF_BAR] });
    await s.service.resolveOrImportId('off_0012345678912', VIEWER);
    expect(s.stored.map((r) => r.tags)).toEqual([[...offTags, 'truth:brand-list']]);
  });

  const live: Setup = {
    usdaDetail: usdaFood(501, 'PROTEIN BAR, PEANUT', 'Northpeak Foods', { foodCategory: 'Snacks' }),
    offDetail: offProduct('0012345678912', 'Oat Bar', 'Northpeak'),
  };
  const usdaTags = ['usda:501', 'category:Snacks', 'truth:checked'];
  const offTags = ['off:0012345678912', 'truth:checked'];
  it.each<[string, Setup, string[][]]>([
    [
      'the list holds it: tagged, with its barcode',
      { list: [BAR, OFF_BAR] },
      [
        [...usdaTags, 'truth:brand-list', 'truth:barcode=12345678905'],
        [...offTags, 'truth:brand-list'],
      ],
    ],
    ['the list does not hold it: as before', { list: [] }, [usdaTags, offTags]],
    [
      'the list cannot be read: logged as before',
      { listFails: () => Promise.reject(new Error('refused')) },
      [usdaTags, offTags],
    ],
  ])('the food stored from its own page, %s', async (_n, o, tags) => {
    const s = setup({ ...live, ...o });
    const { logger } = stub<{ logger: { warn: (line: string) => void } }>(s.service);
    const warned = jest.spyOn(logger, 'warn').mockImplementation(() => {});
    await s.service.resolveOrImportId('usda_501', VIEWER);
    await s.service.lookupByBarcode('0012345678912', VIEWER);
    // A list that could not be read leaves a line in the log, one for each food.
    const lines = warned.mock.calls.filter(([line]) => line.includes('food stored untagged'));
    expect(lines).toHaveLength(o.listFails ? 2 : 0);
    expect(s.stored.map((r) => r.tags)).toEqual(tags);
    expect(s.stored.map((r) => r.calories)).toEqual([180, 180]);
  });

  it('a typed word in the category of a stored copy moves it nowhere', async () => {
    const bar = (id: number, name: string) =>
      listRow(`usda-branded:${id}`, name, 'QUEST, Quest Nutrition LLC', {
        category: 'Snack, Energy & Granola Bars',
        serving_description: '1 piece',
        serving_size_grams: 60,
      });
    const list = [bar(1, 'BARK, MINT'), bar(2, 'BARK, COCOA'), bar(3, 'BARK, COOKIE CREAM')];
    const before = ids(await search(setup({ list }), 'quest bar'));
    expect(before).toEqual(['usda_1', 'usda_2', 'usda_3']);
    const s = await afterOneLog(list, 'usda_3', {});
    expect(ids(await search(s, 'quest bar'))).toEqual(['usda_1', 'usda_2', s.catalog[0].id]);
  });

  it.each([
    ['USDA row first', false],
    ['Open Food Facts row first', true],
  ])(
    'a package both sources list shows once after its live USDA row was logged (%s)',
    async (_n, turn) => {
      const both = [BAR, listRow('off:0012345678905', 'Protein bar, peanut', 'Northpeak')];
      const list = turn ? [...both].reverse() : both;
      const down: Setup = { usda: 'refused', off: 'refused' };
      expect((await search(setup({ ...down, list }), 'northpeak bar')).results).toHaveLength(1);
      // Stored before the list was loaded: no barcode, no list tag.
      const catalog = [
        storedRow('kept', 'PROTEIN BAR, PEANUT', 'Northpeak Foods', {
          tags: ['usda:501', 'truth:checked'],
        }),
      ];
      expect(ids(await search(setup({ ...down, list, catalog }), 'northpeak bar'))).toEqual([
        'kept',
      ]);
    },
  );

  it("a stored list copy keeps the label's portion on the phone; the 100 g default and any other stored row carry none", async () => {
    const portion = async (list: Json[], id: string, typed: string) => {
      const s = await afterOneLog(list, id, {});
      const [row] = stub<Row[]>((await search(s, typed)).results);
      expect(row.id).toBe(s.catalog[0].id);
      return [row.serving_description, row.serving_size_grams, row.label_serving];
    };
    expect(await portion([BAR], 'usda_501', 'northpeak protein bar')).toEqual(['1 bar', 60, true]);
    const half = { serving_description: '1/2 cup', serving_size_grams: 100 };
    const salad = listRow('usda-branded:503', 'BEAN SALAD', 'Northpeak', half);
    expect(await portion([salad], 'usda_503', 'northpeak bean salad')).toEqual([
      '1/2 cup',
      100,
      true,
    ]);
    expect(await portion([OFF_BAR], 'off_0012345678912', 'northpeak oat bar')).toEqual([
      HUNDRED,
      100,
      undefined,
    ]);
    const today = storedRow('kept', 'NORTHPEAK OAT BAR', 'Northpeak', {
      serving_description: '1 bar',
      serving_size_grams: 60,
      tags: ['usda:502', 'truth:checked'],
    });
    const a = await search(setup({ catalog: [today] }), 'northpeak oat bar');
    expect('label_serving' in a.results[0]).toBe(false);
  });
});

/**
 * FOOD-RANK-BE: a Coke with its calories. The rows are the plain and the other Cokes of USDA's Branded download, as the
 * list keeps them (kcal per 100 ml); none of the plain ones holds the word "coke".
 */
describe('FOOD-RANK-BE: a drink with its calories stands before one of 0', () => {
  const zero = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };
  const drink = (id: number, name: string, brand: string, kcal: number, ml = 0, text = '1 Can') =>
    listRow(`usda-branded:${id}`, name, brand, {
      ...kcalOf(kcal),
      category: 'Soda',
      ...(ml ? { serving_description: text, serving_size_grams: ml } : {}),
    });
  const coca = 'Coca-Cola';
  const maker = 'Coca-Cola USA Operations';
  const cokes = [
    drink(2743960, 'Coca-Cola Can, 12 fl oz', coca, 39, 355),
    drink(2742337, 'Coca-Cola Can, 16 fl oz', coca, 40, 473),
    drink(2742328, 'Coca-Cola Can, 7.5 fl oz', coca, 41, 222),
    drink(2743966, 'Coca-Cola Bottle, 20 fl oz', coca, 41, 591, '1 Bottle'),
    drink(2743963, 'Coca-Cola Cherry Can, 12 fl oz', coca, 42, 355),
    drink(1627836, 'COKE WITH LIME FLAVOR, LIME', maker, 42, 240, '8 fl oz'),
    drink(1627838, 'COKE WITH LIME FLAVOR, LIME', maker, 39, 240, '8 fl oz'),
    drink(1, 'Diet Coke Can, 12 fl oz', 'Coca-Cola light/diet Coke', 0, 355),
    drink(2, 'Coca-Cola Zero Sugar Can, 12 fl oz', 'Coca-Cola Zero', 0, 355),
    listRow('usda-branded:3', 'FULLY COKED CHICKEN WINGS', 'Kroger'),
  ];
  const live = {
    usda: [
      usdaFood(1627836, 'COKE WITH LIME FLAVOR, LIME', maker),
      usdaFood(3, 'FULLY COKED CHICKEN WINGS', 'Kroger'),
    ],
    off: ['Cocacola zero sugar', 'Coke'].map((name, i) =>
      offProduct(`0492710${i}`, name, coca, { nutriments: liveZero() }),
    ),
  };
  function liveZero() {
    const [kcal, ...rest] = ['energy-kcal', 'proteins', 'carbohydrates', 'fat'];
    return Object.fromEntries([kcal, ...rest].map((k) => [`${k}_100g`, 0]));
  }
  const vocabulary = [
    { name: 'Beverages, coke or cola', brand_or_restaurant: null },
    ...['Cake, cherry', 'Cake, lime', 'Cake'].map((name) => ({ name, brand_or_restaurant: null })),
  ];
  const states: [string, Setup][] = [
    ['both services answer', live],
    ['USDA alone', { usda: live.usda, off: 'refused' }],
    ['Open Food Facts alone', { usda: 'refused', off: live.off }],
    ['none', { usda: 'refused', off: 'refused' }],
  ];

  describe.each(states)('%s', (_state, answers) => {
    const s = (over: Setup = {}) => setup({ list: cokes, vocabulary, ...answers, ...over });
    it('"coke" is a can of Coca-Cola with 138 kcal; "cherry coke" the cherry one', async () => {
      const [first] = (await search(s(), 'coke')).results;
      expect([first.id, first.serving_description, first.serving_size_grams]).toEqual([
        'usda_2743960',
        '1 Can',
        355,
      ]);
      expect(Math.round((Number(first.calories) * 355) / 100)).toBe(138);
      expect(ids(await search(s(), 'cherry coke'))[0]).toBe('usda_2743963');
    });

    it.each(['diet coke', 'coke zero', 'zero sugar coke'])('"%s" starts with 0', async (typed) => {
      const [first] = (await search(s(), typed)).results;
      expect(Number(first.calories)).toBe(0);
      expect(first.name).toMatch(typed === 'diet coke' ? /diet coke/i : /zero/i);
    });

    it('"coke 20 oz" starts with a Coke that has its calories', async () => {
      const [first] = (await search(s(), 'coke 20 oz')).results;
      expect(first.name).toMatch(/^Coca-Cola/);
      expect(Number(first.calories)).toBeGreaterThan(0);
    });

    it('typed letter by letter it is never corrected, and never starts with 0', async () => {
      for (const whole of ['coke', 'cherry coke'])
        for (let n = whole.indexOf('cok') + 3; n <= whole.length; n++) {
          const a = await search(s(), whole.slice(0, n));
          expect([whole.slice(0, n), a.corrected_query]).toEqual([whole.slice(0, n), undefined]);
          expect(Number(a.results[0].calories)).toBeGreaterThan(0);
        }
    });
  });

  it('a plain food that holds every typed word is not passed by the brand', async () => {
    const plain = storedRow('plain', 'Beverages, coke or cola', null, { tags: ['basic-food'] });
    const s = setup({ list: cokes, vocabulary, catalog: [plain], ...live });
    expect(ids(await search(s, 'coke')).slice(0, 2)).toEqual(['plain', 'usda_2743960']);
  });

  it('of the plain ones, the one that states a portion stands first, though 100 g is nearer the middle', async () => {
    const plain = [
      listRow('off:0067000014390', 'Coca-Cola', coca, {
        ...kcalOf(39),
        serving_description: '355 ml',
        serving_size_grams: 355,
      }),
      ...[42, 42, 44].map((kcal, i) => listRow(`off:${i + 1}`, 'Coca Cola', coca, kcalOf(kcal))),
    ];
    const off = [offProduct('5', 'Coca-Cola', coca), ...live.off];
    expect(ids(await search(setup({ list: plain, vocabulary }), 'coke'))[0]).toBe(
      'off_0067000014390',
    );
    // Nor does it wait for a live row of 100 g.
    expect(ids(await search(setup({ list: cokes, vocabulary, off }), 'coke'))[0]).toBe(
      'usda_2743960',
    );
  });

  it('a nickname is the brand and not its maker, and the match with the brand counts', async () => {
    const diets = [
      drink(4, 'DIET COLA', `DIET COKE PLUS, ${maker}`, 0, 355),
      drink(5, 'DIET COLA', `DIET COKE, ${maker}`, 0, 355),
    ];
    const words = [...vocabulary, { name: 'Drink, diet', brand_or_restaurant: null }];
    expect(ids(await search(setup({ list: diets, vocabulary: words }), 'diet coke'))[0]).toBe(
      'usda_5',
    );
    const list = [drink(3, 'ORANGE', `FANTA, ${maker}`, 42, 355), cokes[5]];
    expect(ids(await search(setup({ list, vocabulary }), 'coke'))).toEqual([
      'usda_1627836',
      'usda_3',
    ]);
    const plain = [
      drink(6, 'Original Coca-Cola', coca, 39, 355),
      drink(7, 'Coca-Cola Can, 12 fl oz', coca, 39, 355),
    ];
    expect(ids(await search(setup({ list: plain, vocabulary }), 'coke'))[0]).toBe('usda_7');
    const off = [
      offProduct('8', 'Coca-Cola Lime', coca),
      offProduct('9', 'Coca-Cola Classic Bottle', coca),
      offProduct('10', 'Coke', coca, { nutriments: liveZero() }),
    ];
    expect(ids(await search(setup({ usda: 'refused', off, vocabulary }), 'coke'))[0]).toBe('off_9');
  });

  it("the member's own food of 0 kcal keeps its place", async () => {
    const mine = storedRow('mine', 'Coca-Cola', coca, {
      ...zero,
      serving_description: '1 can',
      created_by_user_id: VIEWER,
    });
    const s = setup({ list: cokes, vocabulary, own: [mine] });
    expect(ids(await search(s, 'coke'))[0]).toBe('mine');
  });

  it.each([
    [
      'mug root beer',
      [
        drink(4, 'DIET ROOT BEER', 'MUG', 0, 355),
        drink(2614336, 'ROOT BEER SODA', 'MUG', 45, 355, '1 can'),
      ],
      'usda_2614336',
    ],
    [
      'barqs',
      [
        drink(1627609, 'DIET ROOT BEER', "BARQ'S", 0, 360),
        drink(2200150, 'ROOT BEER', "BARQ'S", 47, 360),
      ],
      'usda_2200150',
    ],
    [
      'ginger beer',
      [
        drink(592440, 'GINGER BEER', 'GOSLINGS', 0, 355),
        drink(495065, 'GINGER BEER', 'John Barritt & Son Ltd.', 56, 355),
      ],
      'usda_495065',
    ],
    [
      'pepsi cola',
      [
        drink(5, 'PEPSI COLA, ZERO SUGAR', 'Pepsi', 0, 355),
        drink(6, 'PEPSI SODA, COLA', 'Pepsi', 42, 355),
      ],
      'usda_6',
    ],
  ])('"%s": the one with calories first', async (typed, list, first) => {
    expect(ids(await search(setup({ list, vocabulary }), typed))[0]).toBe(first);
  });

  it('a live row of 0 kcal stands behind too, unless a typed word says it can be 0', async () => {
    const off = [
      offProduct('1', 'Ginger beer', 'Westbrook', { nutriments: liveZero() }),
      offProduct('2', 'Ginger beer with real ginger', 'Eastvale'),
    ];
    expect(ids(await search(setup({ off }), 'ginger beer'))).toEqual(['off_2', 'off_1']);
    const water = [
      offProduct('3', 'Sparkling water', 'Westbrook', { nutriments: liveZero() }),
      offProduct('4', 'Sparkling water with juice', 'Eastvale'),
    ];
    expect(ids(await search(setup({ off: water }), 'sparkling water'))).toEqual(['off_3', 'off_4']);
  });

  const packs = [
    drink(7, 'FLAVORED WATER, GUAVA, 6 Pack', 'PROPEL', 0, 500),
    drink(8, 'PROPEL WATER, KIWI PAPAYA, 6-16.9 Fl Oz', 'PROPEL', 0, 500),
    drink(9, 'LYCHEES SELTZER, 1 L BOTTLE', 'Westbrook', 0, 355),
    drink(10, 'Diet Coke Fridge Pack Churros Edition, 12 Pack', 'Diet Coke', 0, 355),
    drink(11, 'ZERO 7 GUAVAS WATER', 'Westbrook', 0, 355),
  ];
  it.each([
    ['6 guavas', 'usda_7'],
    ['6 papayas', 'usda_8'],
    ['1 lychees', 'usda_9'],
    ['12 churros', 'usda_10'],
  ])('"%s": a drink of 0 whose pack alone holds the count is not shown', async (typed, id) => {
    const found = ids(await search(setup({ list: packs }), typed));
    expect(found).not.toContain(id);
  });
  it('without the count, with a word that says 0, or with the count in its name it shows', async () => {
    const found = async (typed: string) => ids(await search(setup({ list: packs }), typed));
    expect(await found('guavas')).toContain('usda_7');
    expect(await found('6 guava water')).toContain('usda_7');
    expect(await found('7 guavas')).toContain('usda_11');
  });
});
