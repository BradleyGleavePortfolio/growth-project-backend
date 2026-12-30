/**
 * FOOD-RANK-2-BE: a store and a food are typed, and the food stands before another dish of that store; a word that only
 * describes a food ("uncured") counts less than one that names another ("rolls"). ODD-NUMBER-BE: a first row whose
 * calories no other row says gives way. No database and no network. The rows are real ones of USDA FoodData Central
 * Branded (public domain, 2026-10-29) and of Open Food Facts (Open Database License, 2026-12-28), named by their number;
 * the words of food are the names of the catalog that ships with the server, not a list made for the test.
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

const SAMS = "Sam's Club West";
const WEGMANS = 'Wegmans Food Markets, Inc.';
const TRADER = "Trader Joe's";
const GRILLOS = "Grillo's Pickles, LLC";
const SARGENTO = 'Sargento Foods Inc';

describe('FOOD-RANK-2-BE: a store or a brand and a food typed: the food stands before another dish', () => {
  // [typed, from, the food, another dish]
  const cases: [string, From, Food, Food][] = [
    [
      'wegmans hot dogs',
      'usda',
      ['1899097', 'SKINLESS UNCURED CHICKEN HOT DOGS', WEGMANS, '2 ONZ', 57, [123, 19.3, 1.8, 4.4]],
      ['2484611', 'HOT DOG ROLLS', WEGMANS, '1 roll', 50, [280, 8, 52, 4]],
    ],
    [
      'wegmans coffee',
      'usda',
      [
        '1960572',
        'COLD BREW UNSWEETENED BLACK COFFEE, UNSWEETENED',
        WEGMANS,
        '12 OZA',
        355,
        [3, 0.3, 0.3, 0],
      ],
      ['2524125', 'LEMON COFFEE CAKE, LEMON', WEGMANS, '1/12 cake', 61, [377, 6.6, 47.5, 18]],
    ],
    [
      'grillos pickles',
      'usda',
      ['2191254', 'CLASSIC DILL PICKLE CHIPS, CLASSIC DILL', GRILLOS, '1 ONZ', 28, [18, 0, 3.6, 0]],
      ['2677502', 'FRESH SWEET & SPICY PICKLE CHIPS', GRILLOS, '1 oz', 28, [54, 0, 10.7, 0]],
    ],
    [
      'sams club bacon',
      'usda',
      [
        '2592451',
        'HICKORY SMOKED CLASSIC CUT BACON, HICKORY SMOKED',
        SAMS,
        '2 pan',
        18,
        [444, 33.3, 5.6, 33.3],
      ],
      ['2506672', 'BEEF MEATLOAF WITH BACON JAM, BEEF', SAMS, '5 oz', 142, [211, 13.4, 14.8, 11.3]],
    ],
    [
      'sams club rice',
      'usda',
      ['2540903', 'THAI HOM MALI JASMINE RICE', SAMS, '1/4 cup', 50, [360, 8, 78, 2]],
      ['2397693', 'RICED CAULIFLOWER', SAMS, '3/4 cup', 85, [24, 2.4, 3.5, 0]],
    ],
    [
      'trader joes ham',
      'list',
      [
        '2017426',
        'UNCURED BLACK FOREST HAM',
        "TRADER JOE'S, Cosmania, Inc.",
        '2 ONZ',
        56,
        [125, 21.4, 3.6, 1.8],
      ],
      [
        '1852323',
        'WHOLE WHEAT HAMBURGER BUNS',
        "TRADER JOE'S, B J Originals",
        '2 ONZ',
        57,
        [281, 10.5, 52.6, 3.5],
      ],
    ],
    [
      'trader joes bacon',
      'off',
      [
        '00767798',
        "Trader Joe's UNCURED APPLEWOOD SMOKED BACON",
        TRADER,
        '1 slice (11 g)',
        11,
        [455, 45.5, 0, 31.8],
      ],
      [
        '0251633305790',
        'Cheddar Cheese with Bacon',
        TRADER,
        '1 portion (28.3 g)',
        28.3,
        [388, 21.2, 3.5, 31.7],
      ],
    ],
    [
      'trader joes broccoli',
      'off',
      ['00687072', 'Roasted Broccoli', TRADER, '100 g', 100, [71, 3.5, 5.9, 4.7]],
      ['0045000448711', 'Beef and broccoli', TRADER, '116 g', 116, [198, 6.9, 26.7, 6.9]],
    ],
    [
      'good and gather coffee',
      'off',
      [
        '0196761497828',
        'Cold Brew Coffee',
        'Good & Gather',
        '1 portion (355 ml)',
        355,
        [4, 0, 0.8, 0],
      ],
      [
        '0198420643218',
        'Pumpkin spice coffee creamer',
        'good And Gather',
        '1 portion (15 ml)',
        15,
        [200, 0, 33.3, 6.7],
      ],
    ],
    [
      'good and gather whole milk',
      'usda',
      [
        '2757739',
        'Whole Milk - 0.5gal - Good &#38; Gather &#8482;',
        'Good & Gather',
        '240 g',
        240,
        [67, 3.3, 5.4, 3.8],
      ],
      [
        '2757581',
        'Greek Honey Vanilla Whole Milk Yogurt - 32oz - Good &#38; Gather &#8482;',
        'Good & Gather',
        '180 g',
        180,
        [100, 7.8, 10.6, 3.3],
      ],
    ],
    [
      'members mark coffee',
      'off',
      ['0078742089546', 'Arabica coffee', "Member's Mark", '100 g', 100, [1, 0.2, 0.3, 0]],
      [
        '0193968556976',
        'Sweet cream coffee creamer',
        "Member's Mark",
        '15 ml',
        15,
        [233, 0, 33.3, 10],
      ],
    ],
    [
      'market pantry bacon',
      'off',
      [
        '0198420643096',
        'Hardwood smoked classic cut bacon',
        'Market Pantry',
        '2 slices (15 g)',
        15,
        [600, 33.3, 0, 46.7],
      ],
      [
        '0198420640453',
        'Chicken Bacon Ranch Bites',
        'Market Pantry',
        '4 pieces (96 g)',
        96,
        [354, 8.3, 15.6, 27.1],
      ],
    ],
    [
      'market pantry olive oil',
      'off',
      ['0085239242759', 'Pure Olive Oil', 'Market Pantry', '100 g', 100, [120, 0, 0, 14]],
      [
        '0085239771372',
        'Mayonnaise with olive oil',
        'Market Pantry',
        '1 tbsp (15 g)',
        15,
        [400, 0, 0, 40],
      ],
    ],
    [
      'great value cheddar cheese',
      'off',
      [
        '07871214',
        'Great value sliced sharp cheddar cheese',
        'Great Value',
        '100 g',
        100,
        [421, 26.3, 0, 31.6],
      ],
      [
        '0078742189437',
        'Cheddar cheese dip',
        'Great value',
        '2 tbsp (31 g)',
        31,
        [129, 3.2, 9.7, 8.1],
      ],
    ],
    [
      'great value pizza',
      'off',
      [
        '0194346064953',
        'Pepperoni Pizza',
        'Great Value',
        '1 pizza (159 g)',
        159,
        [239, 9.4, 32.7, 7.5],
      ],
      ['0194346415861', 'Pizza Sauce', 'Great Value', '0.25 cup (63 g)', 63, [32, 1.6, 6.4, 0]],
    ],
    [
      'sargento cheddar cheese',
      'usda',
      [
        '2633789',
        'AGED WHITE CHEDDAR SLICED NATURAL CHEDDAR CHEESE, AGED WHITE CHEDDAR',
        SARGENTO,
        '1 Slice',
        20,
        [400, 25, 0, 35],
      ],
      [
        '2679321',
        'NATURAL DOUBLE CHEDDAR CHEESE, DRIED CRANBERRIES & SALTED WALNUTS SNACKS, NATURAL DOUBLE CHEDDAR CHEESE, DRIED CRANBERRIES & SALTED WALNUTS',
        SARGENTO,
        '1 TRAY',
        43,
        [442, 14, 30.2, 27.9],
      ],
    ],
    [
      '365 peanut butter',
      'usda',
      [
        '2133887',
        'PEANUT BUTTER CREAMY, PEANUT BUTTER',
        'Whole Foods Market, Inc.',
        '2 Tbsp',
        32,
        [625, 21.9, 21.9, 53.1],
      ],
      [
        '2506437',
        'PEANUT BUTTER & COCOA BALLS SWEETENED ORGANIC CORN & WHOLE GRAIN OAT CEREAL WITH ORGANIC COCOA & THE DELICIOUS GOODNESS OF REAL ORGANIC PEANUT BUTTER, PEANUT BUTTER & COCOA BALLS',
        'Whole Foods Market, Inc.',
        '1/3 cup',
        38,
        [395, 5.3, 81.6, 5.3],
      ],
    ],
  ];
  it.each(cases)('"%s" (%s)', async (typed, from, food, other) => {
    for (const rows of [
      [food, other],
      [other, food],
    ])
      expect((await search(typed, rows, from))[0]?.name).toBe(food[1]);
  });

  it('a food of 0 kcal does not give way to another food of a brand that names it: "frenchs mustard"', async () => {
    const FRENCHS = 'McCormick & Company, Inc.';
    const mustard: Food = [
      '1872893',
      "FRENCH'S, CLASSIC YELLOW MUSTARD",
      FRENCHS,
      '1 tsp',
      5,
      [0, 0, 0, 0],
    ];
    const pretzels: Food = [
      '0810163740473',
      "French's Mustard",
      'Pop Daddy Pretzels',
      '31 sticks (28 g)',
      28,
      [464, 7.1, 67.9, 16.1],
    ];
    expect((await search('frenchs mustard', [mustard], 'usda', [pretzels]))[0].calories).toBe(0);
  });

  it('nor does "old bay", the seasoning, to a cracker with it', async () => {
    const seasoning: Food = [
      '404289',
      'OLD BAY, SEASONING',
      'Baltimore Spice Co',
      '0.25 tsp',
      0.6,
      [0, 0, 0, 0],
    ];
    const cracker: Food = [
      '2773223',
      'Goldfish Old Bay Bag, 6.1 Oz Bag',
      'PEPPERIDGE FARM GOLDFISH, PEPPERIDGE FARM INC',
      '55 Pieces (30g)',
      30,
      [467, 10, 63.3, 20],
    ];
    expect((await search('old bay', [seasoning], 'usda', [cracker]))[0].name).toBe(seasoning[1]);
  });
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

  it('a number five times off is wrong beside the kinds of the food: "365 peanut butter"', async () => {
    const rows: Food[] = [
      ['0040080443298', 'Peanut butter', '365 everyday value', '454 g', 454, [42, 1.8, 1.5, 3.5]],
      [
        '19214276',
        'Organic Peanut Butter',
        '365 Everyday Value',
        '100 g',
        100,
        [563, 21.9, 18.8, 50],
      ],
      ['0099450450312', 'Crunchy Peanut Butter', '365', '2 tbsp (32 g)', 32, [594, 25, 21.9, 50]],
    ];
    const creamy: Food = [
      '2382237',
      'CREAMY PEANUT BUTTER, CREAMY',
      '365 WHOLE FOODS MARKET ORGANIC, Whole Foods Market, Inc.',
      '2 Tbsp',
      32,
      [594, 25, 21.9, 50],
    ];
    expect((await kcals('365 peanut butter', rows, 'off', [creamy]))[0]).toBeGreaterThan(500);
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
      ['200000000000012345', 'Big Mac', "McDonald's", '1 burger (215 g)', 215, [257, 12, 20, 14]],
    ],
    [
      'the brand, a comma and the dish, under no barcode',
      ['1234567890125', 'Subway, Italian BMT Salad', 'Subway', '100 g', 100, [19, 1, 2, 1]],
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
