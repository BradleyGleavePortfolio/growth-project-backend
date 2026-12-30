/**
 * ODD-NUMBER-BE: a first row whose calories no other row of the same food says gives way, and a restaurant dish without a
 * pack is not listed; and the search text is checked like the other inputs. No database and no network. The rows are real
 * ones of USDA FoodData Central Branded (public domain, 2026-10-29) and of Open Food Facts (Open Database License,
 * 2026-12-28), named by their number; the words of food are the names of the catalog that ships with the server. The two
 * dishes without a pack, and the packs beside the first rice, the pasta and the cola, are made up from one real row.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { FoodController } from '../src/food/food.controller';
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';

const stub = <T>(v: unknown): T => v as T;
type Numbers = [kcal: number, protein: number, carbs: number, fat: number];
type Food = [id: string, name: string, brand: string, serving: string, grams: number, n: Numbers];
type From = 'usda' | 'off' | 'list';
const VIEWER = 'viewer-client';

const CATALOG = gunzipSync(
  readFileSync(join(__dirname, '..', 'prisma', 'data', 'usda-foods.jsonl.gz')),
)
  .toString()
  .split('\n')
  .slice(1)
  .filter(Boolean)
  .map((line) => ({ name: JSON.parse(line).name as string, brand_or_restaurant: null }));

const usdaFood = ([id, description, brandOwner, text, servingSize, n]: Food) => ({
  fdcId: Number(id),
  description,
  brandOwner,
  dataType: 'Branded',
  householdServingFullText: text,
  servingSize,
  servingSizeUnit: 'g',
  foodNutrients: ['Energy', 'Protein', 'Carbohydrate, by difference', 'Total lipid (fat)'].map(
    (nutrientName, i) => ({ nutrientName, unitName: i ? 'G' : 'KCAL', value: n[i] }),
  ),
});
const offProduct = ([code, product_name, brands, serving_size, serving_quantity, n]: Food) => ({
  code,
  product_name,
  brands,
  serving_size,
  serving_quantity,
  nutriments: {
    'energy-kcal_100g': n[0],
    'energy-kcal_serving': (n[0] * serving_quantity) / 100,
    proteins_100g: n[1],
    carbohydrates_100g: n[2],
    fat_100g: n[3],
  },
});
const listRow = ([id, name, brand, serving_description, serving_size_grams, n]: Food) => ({
  source_key: `${/^\d{12,}$/.test(id) ? 'off' : 'usda-branded'}:${id}`,
  barcode: null,
  name,
  brand,
  category: 'Food',
  serving_description,
  serving_size_grams,
  calories: n[0],
  protein_g: n[1],
  carbs_g: n[2],
  fat_g: n[3],
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  source_file_date: '2026-10-29',
});

/** One of the three answers with the rows given; the other two are refused or empty, or the list has the rows of `listed`. */
async function search(
  typed: string,
  rows: Food[],
  from: From,
  listed: Food[] = [],
  own: object[] = [],
) {
  jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const asked = new URL(String(input)).hostname === 'api.nal.usda.gov' ? 'usda' : 'off';
    if (from !== asked) return new Response('{}', { status: 429 });
    const body =
      asked === 'usda' ? { foods: rows.map(usdaFood) } : { products: rows.map(offProduct) };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = JSON.stringify([strings, values]);
    if (sql.includes('brand_foods')) return (from === 'list' ? rows : listed).map(listRow);
    return sql.includes(VIEWER) ? own : [];
  };
  const service = new FoodService(
    stub<PrismaService>({
      $queryRaw,
      $transaction: async (run: (tx: unknown) => unknown) =>
        run({ $queryRaw, $executeRawUnsafe: async () => 0 }),
      foodItem: { findMany: async () => CATALOG },
    }),
  );
  return stub<FoodSearchResponse>(await service.search(typed, 50, VIEWER)).results;
}

beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.USDA_API_KEY;
});

describe('ODD-NUMBER-BE: a number that few or none can stand behind is not the first one', () => {
  const kcals = async (...given: Parameters<typeof search>) =>
    (await search(...given)).map((r) => Number(r.calories));
  const SILK = 'Silk';
  const odd: Food = ['0036632079053', 'Silk oat milk', SILK, '100 g', 100, [160, 1, 18, 9]];
  const usual: Food[] = [
    ['1257170740048', 'Oat milk', SILK, '100 g', 100, [45, 1, 5, 3]],
    ['0036632077608', 'Oat Milk', SILK, '100 g', 100, [50, 0.4, 7.5, 2.1]],
    ['0036632081254', 'Oat Milk', SILK, '1 portion (240 ml)', 240, [42, 0.4, 6.3, 1.9]],
  ];

  it('the first row gives way to the numbers most rows of that food say; none is left out', async () => {
    expect(await kcals('silk oat milk', [odd], 'off')).toEqual([160]);
    const all = await kcals('silk oat milk', [odd, ...usual], 'off');
    expect(all[0]).toBeLessThanOrEqual(50);
    expect(all[1]).toBe(160);
    expect([...all].sort()).toEqual([160, 42, 45, 50]);
  });

  it('two rows are too few to say that a third one is wrong', async () => {
    const [first] = await kcals('silk oat milk', [odd, ...usual.slice(0, 2)], 'off');
    expect(first).toBe(160);
  });

  it('another food of the brand has no say', async () => {
    // Its creamers say 233 and more, and nobody typed one.
    const creamers = [1, 2, 3].map(
      (n): Food => [
        `003663207${n}000`,
        'Oat Milk Creamer',
        SILK,
        '1 tbsp (15 ml)',
        15,
        [233, 0, 27, 13],
      ],
    );
    expect((await kcals('silk oat milk', [usual[0], ...creamers], 'off'))[0]).toBe(45);
  });

  it('a label of 5 kcal says the same as one of 0: "kosher dill whole pickles"', async () => {
    const pickles = (id: string, brand: string, kcal: number): Food => [
      id,
      'KOSHER DILL WHOLE PICKLES',
      brand,
      '1 ONZ',
      28,
      [kcal, 0, 3.6, 0],
    ];
    const rows = [
      pickles('2285892', 'SE GROCERS, Bi-Lo Inc.', 18),
      pickles('1900898', 'Wegmans Food Markets, Inc.', 0),
      pickles('2009580', 'ESSENTIAL EVERYDAY, Supervalu, Inc.', 0),
      pickles('2100519', 'SCHNUCKS, Schnuck Markets, Inc.', 0),
    ];
    expect((await kcals('kosher dill whole pickles', rows, 'usda'))[0]).toBe(18);
  });

  it('another kind of the food has no say: "whole foods peas" are no wasabi peas', async () => {
    const MAKER = 'Whole Foods Market, Inc.';
    const green: Food = [
      '2425142',
      'GREEN PEAS',
      `365 WHOLE FOODS MARKET, ${MAKER}`,
      '1/2 cup',
      85,
      [82, 4.7, 14.1, 0],
    ];
    const others: Food[] = [
      [
        '2094012',
        'WASABI PEAS',
        'WHOLE FOODS MARKET, Rocky Mountain Foods, Inc.',
        '0.333 cup',
        30,
        [433, 13.3, 66.7, 10],
      ],
      [
        '2265386',
        'SPLIT GREEN PEAS',
        `365 EVERYDAY VALUE, ${MAKER}`,
        '0.25 cup g',
        49,
        [347, 24.5, 61.2, 1],
      ],
      [
        '2389284',
        'SPLIT GREEN PEAS',
        `365 WHOLE FOODS MARKET ORGANIC, ${MAKER}`,
        '3 Tbsp',
        35,
        [371, 28.6, 54.3, 2.9],
      ],
    ];
    const [first] = await search('whole foods peas', [green, ...others], 'usda');
    expect(first.name).toBe('GREEN PEAS');
  });

  it('a label is its own: cooked rice of 192 kcal does not give way to dry rice of 378', async () => {
    const WEGMANS = 'Wegmans Food Markets, Inc.';
    const rows: Food[] = [
      [
        '1971338',
        'BROWN RICE',
        `WEGMANS ORGANIC STEAMABLES, ${WEGMANS}`,
        '1 CONTAINER',
        125,
        [192, 3.2, 36.8, 2.8],
      ],
      ...[378, 356, 370].map(
        (n, i): Food => [
          `241034${i}`,
          'BROWN RICE, BROWN',
          `WEGMANS ORGANIC, ${WEGMANS}`,
          '1/4 cup',
          45,
          [n, 8.9, 77.8, 2.2],
        ],
      ),
    ];
    expect((await kcals('wegmans brown rice', rows, 'usda'))[0]).toBe(192);
  });

  it('a food that only starts with the typed word has no say: "rotel" is no "rotelle"', async () => {
    const pasta = (id: string, brand: string): Food => [
      id,
      'Rotelle',
      brand,
      '1 portion (85 g)',
      85,
      [353, 14.1, 70.6, 1.2],
    ];
    const rows: Food[] = [
      ['0064144284436', 'Rotel', '', '100 g', 100, [10, 0.5, 1.8, 0]],
      ...['Delverde', 'Gefen', 'Market Basket'].map((b, i) => pasta(`007790800047${i}`, b)),
    ];
    expect((await kcals('rotel', rows, 'off'))[0]).toBe(10);
  });

  it('one maker with many packs of one number is one that says it: "pepsi cola"', async () => {
    const colas: Food[] = [12, 14, 16, 18, 20].map((n) => [
      `24937${n}`,
      'COLA',
      'Pepsi-Cola North America Inc.',
      '1 CAN (355 ml)',
      355,
      [17, 0, 4.2, 0],
    ]);
    const pepsi: Food = ['0012000140716', 'Pepsi cola', 'Pepsi', '100 g', 100, [44, 0, 11, 0]];
    const listed = [pepsi, ...colas];
    expect((await kcals('pepsi cola', listed, 'list'))[0]).toBe(44);
  });

  it('three spoons of 0 kcal say more than one of 222: "apple cider vinegar"', async () => {
    const spoon = (id: string, brand: string, n: Numbers = [0, 0, 0, 0]): Food => [
      id,
      'APPLE CIDER VINEGAR',
      brand,
      '1 Tbsp (15 ml)',
      15,
      n,
    ];
    const rows = [
      spoon('1857358', 'MONARI FEDERZONI, Tarifold, Inc.', [222, 0, 50, 0]),
      spoon('1893545', 'GIANT, Ahold USA, Inc.'),
      spoon('2091844', 'COUNTY MARKET, Supervalu, Inc.'),
      spoon('2064202', 'FOOD LION, Food Town Stores Inc.'),
    ];
    expect((await kcals('apple cider vinegar', rows, 'usda'))[0]).toBe(0);
    // A bottle of 0 kcal in a whole glass says nothing: that is a public row without its numbers.
    const glass = rows.map(([id, name, brand, , , n]): Food => [id, name, brand, '1 cup', 240, n]);
    expect((await kcals('apple cider vinegar', glass, 'usda'))[0]).toBe(222);
  });

  it("the member's own food stays first, whatever it says", async () => {
    const mine = {
      id: 'mine',
      name: 'Silk oat milk',
      brand_or_restaurant: SILK,
      category: 'generic',
      serving_description: '100 g',
      serving_size_grams: 100,
      calories: 160,
      protein_g: 1,
      carbs_g: 18,
      fat_g: 9,
      tags: [],
      search_aliases: [],
      nutrient_basis: 'PER_100G',
      created_by_user_id: VIEWER,
      word_match: 1,
    };
    expect((await search('silk oat milk', usual, 'off', [], [mine]))[0].id).toBe('mine');
  });

  it.each<[string, Food]>([
    [
      'a number longer than a barcode',
      ['200000000000012345', 'Double Tostada', 'Taco Bell', '100 g', 100, [19, 1, 2, 1]],
    ],
    [
      'the brand, a comma and the dish, under no barcode',
      ['1234567890125', 'Taco Bell, Double Tostada', 'Taco Bell', '100 g', 100, [19, 1, 2, 1]],
    ],
  ])('a restaurant dish without a pack is left out: %s', async (_, dish) => {
    expect(await search(dish[1].replace(',', ''), [dish], 'off')).toEqual([]);
  });

  it.each<[string, string, string]>([
    ['a barcode of 13 digits', '3017620422003', 'Greek Yogurt'],
    ['a barcode of 12 digits', '012000001291', 'Greek Yogurt'],
    ['a barcode of 8 digits, brand and comma in the name', '96385074', 'Oikos, Greek Yogurt'],
    ['no barcode, no comma after the brand', '20000000001', 'Greek Yogurt'],
  ])('a packaged food stays: %s', async (_, code, name) => {
    const food: Food = [code, name, 'Oikos', '100 g', 100, [60, 10, 4, 0]];
    expect((await search('greek yogurt', [food], 'off')).map((r) => r.name)).toEqual([name]);
  });
});

describe('the search text is checked like the other inputs', () => {
  const asked = (q: unknown) => {
    const taken: unknown[] = [];
    const service = {
      search: async (...given: unknown[]) => taken.push(given[0]) && { results: [] },
    };
    const controller = new FoodController(stub<FoodService>(service));
    const answer = controller.search(stub({ user: { id: VIEWER } }), stub<string>(q));
    return answer.then(() => taken);
  };

  it('one text of at most 200 characters is searched as it is typed; none lists the default foods', async () => {
    expect(await asked('greek yogurt')).toEqual(['greek yogurt']);
    expect(await asked('a'.repeat(200))).toEqual(['a'.repeat(200)]);
    expect(await asked('')).toEqual(['']);
    expect(await asked(undefined)).toEqual(['']);
  });

  it.each<[string, unknown]>([
    ['longer', 'a'.repeat(201)],
    ['a list', ['milk', 'egg']],
    ['an object', { a: 'milk' }],
  ])('anything else is a plain 400: %s', async (_, q) => {
    await expect(asked(q)).rejects.toMatchObject({
      status: 400,
      message: 'The search text must be one text of at most 200 characters.',
    });
  });
});
