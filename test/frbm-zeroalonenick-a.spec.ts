// @ts-nocheck
/**
 * FOOD-RANK-BE: the right food first. A typed store starts with its own brand (365), among the rows of a typed brand the
 * plainest product is first, a plant drink is read as a milk, and what started right before still does. No database and
 * no network: the brand list is the rows given here (the words of real rows of USDA's Branded download and of Open Food
 * Facts), USDA and Open Food Facts answer with the rows given or refuse. The Coke and the 0 kcal cases are in
 * test/brand-foods-search.spec.ts.
 */
import { FoodService, FoodSearchResponse } from '../src/frbm_zeroalonenick/food.service';
import type { PrismaService } from '../src/prisma.service';

const stub = <T>(v: unknown): T => v as T;
type Json = Record<string, unknown>;
type Food = [id: string, name: string, brand: string | null, over?: Json];
const VIEWER = 'viewer-client';

const row = ([, name, brand, over]: Food): Json => ({
  name,
  brand_or_restaurant: brand,
  serving_description: '1 cup',
  serving_size_grams: 240,
  calories: 60,
  protein_g: 3,
  carbs_g: 9,
  fat_g: 1.3,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  tags: [],
  search_aliases: [],
  image_url: null,
  barcode: null,
  nutrient_basis: 'PER_100G',
  created_by_user_id: null,
  category: 'generic',
  word_match: 0,
  ...over,
});
const listRow = (food: Food): Json => {
  const { brand_or_restaurant: brand, ...rest } = row(food);
  return { ...rest, brand, source_key: food[0], category: 'Food', source_file_date: '2026-10-29' };
};
const wordsOf = (text: unknown) =>
  (
    String(text ?? '')
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu) ?? []
  ).map((w) => (w.length > 3 ? w.replace(/s$/, '') : w));
const SMALL = /^(an?|and|of|s|the|with)$/;

interface Given {
  list?: Food[];
  catalog?: Food[];
  own?: Food[];
  /** Open Food Facts' answer; without it both services refuse. */
  off?: Food[];
}
/** Unbranded shared names: the words of food. */
const NAMES = [
  'Milk, almond, chocolate, vanilla, high protein shake, drink, unsweetened, whole, oat, coconut',
  'Yogurt, greek, plain, strawberry, honey. Hummus, original, roasted red pepper, garlic. Pretzels',
  'Water, sparkling. Tea, green. Market pantry foods. Beverages, soda, cola. Latte, love, powder',
  'Pie, cherry. Cake, rice. Candies, almond joy. Pickles. Sauce, hot. Mustard. Root beer. Day, core',
];
async function search(typed: string, o: Given): Promise<FoodSearchResponse> {
  const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = JSON.stringify([strings, values]);
    if (sql.includes('brand_foods')) {
      const text = values
        .flatMap((v) => (typeof v === 'object' ? ((v as { values?: unknown[] })?.values ?? []) : v))
        .find((v): v is string => typeof v === 'string');
      const pieces = (text ?? '').split(' & ').filter((p) => !SMALL.test(p.replace(':*', '')));
      return (o.list ?? []).map(listRow).filter((r) => {
        const held = wordsOf(`${r.name} ${r.brand ?? ''}`);
        return pieces.every((p) => {
          const [word] = wordsOf(p);
          return held.some((w) => (p.endsWith(':*') ? w.startsWith(word) : w === word));
        });
      });
    }
    const stored = sql.includes('IS NULL') ? o.catalog : o.own;
    return (stored ?? []).map((f) => ({ id: f[0], ...row(f) }));
  };
  jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    if (!o.off || !String(input).includes('/cgi/search.pl'))
      return new Response('{}', { status: 429 });
    const products = o.off.map(([code, product_name, brands, over]) => ({
      code,
      product_name,
      brands: brands ?? undefined,
      nutriments: {
        'energy-kcal_100g': over?.calories ?? 60,
        proteins_100g: over?.protein_g ?? 3,
        carbohydrates_100g: over?.carbs_g ?? 9,
        fat_100g: over?.fat_g ?? 1.3,
        'energy-kcal_serving':
          (Number(over?.calories ?? 60) * Number(over?.serving_size_grams ?? 0)) / 100,
      },
      serving_size: over?.serving_description,
      serving_quantity: over?.serving_size_grams,
    }));
    return new Response(JSON.stringify({ products }), { status: 200 });
  });
  const service = new FoodService(
    stub<PrismaService>({
      $queryRaw,
      $transaction: async (run: (tx: unknown) => unknown) =>
        run({ $queryRaw, $executeRawUnsafe: async () => 0 }),
      foodItem: {
        findMany: async () => NAMES.map((name) => ({ name, brand_or_restaurant: null })),
      },
    }),
  );
  return stub<FoodSearchResponse>(await service.search(typed, 50, VIEWER));
}
const names = async (typed: string, o: Given) =>
  (await search(typed, o)).results.map((r) => r.name);
/** No portion of its own, as Open Food Facts' rows often are. */
const bare = { serving_description: '100\u00a0g', serving_size_grams: 100 };
const cup = { serving_description: '1 cup (240 ml)', serving_size_grams: 240 };
const none = { calories: 0, protein_g: 0, carbs_g: 0, fat_g: 0 };

beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.USDA_API_KEY;
});

const WHOLE_FOODS = '365 WHOLE FOODS MARKET, Whole Foods Market, Inc.';
/** The words of these hold no "milk", so only Open Food Facts gives them for it. */
const drinks: Food[] = [
  ['1', 'Original Almond Non-Dairy Beverage', '365 Whole Foods Market'],
  ['3', 'Vanilla Almond Non-Dairy Beverage', '365 Whole Foods Market'],
];
const store: Food[] = [
  ['off:2', 'Milk Chocolate Almonds', '365 Whole Foods Market'],
  ['off:4', 'Almond Milk', 'Silk'],
  ['off:5', '365 Original Hummus', null],
  ['usda-branded:6', 'HUMMUS, ROASTED RED PEPPER', '365 by Whole Foods Market Services'],
  ['usda-branded:7', 'GREEK YOGURT, STRAWBERRY', WHOLE_FOODS],
  ['off:8', 'Greek Yogurt Plain', '365'],
  ['off:9', 'Greek Yogurt', 'Chobani'],
  ['off:10', '365 Day Fresh Milk', 'Northpeak'],
  ['off:11', 'Whole Milk', 'Northpeak Foods'],
];

describe('FOOD-RANK-BE: Whole Foods is a store, and 365 its brand', () => {
  it.each([
    ['365', /365/],
    ['whole foods', /365/],
    ['whole foods market', /365/],
  ])('"%s": every row before the last ones is of the store', async (typed, brand) => {
    const { results } = await search(typed, { list: store });
    expect(results.length).toBeGreaterThanOrEqual(5);
    for (const r of results.slice(0, 5))
      expect(`${r.name} ${r.brand_or_restaurant ?? ''}`).toMatch(brand);
  });

  it.each([
    ['365 almond milk', 'Original Almond Non-Dairy Beverage'],
    ['whole foods almond milk', 'Original Almond Non-Dairy Beverage'],
    ['365 whole foods almond milk', 'Original Almond Non-Dairy Beverage'],
    ['365 vanilla almond milk', 'Vanilla Almond Non-Dairy Beverage'],
    ['365 hummus', '365 Original Hummus'],
    ['whole foods hummus', '365 Original Hummus'],
    ['whole foods greek yogurt', 'Greek Yogurt Plain'],
    ['whole foods market greek yogurt', 'Greek Yogurt Plain'],
    ['365 strawberry greek yogurt', 'GREEK YOGURT, STRAWBERRY'],
  ])('"%s" starts with "%s"', async (typed, first) => {
    const off = typed.endsWith('almond milk') ? drinks : [];
    expect((await names(typed, { list: store, off }))[0]).toBe(first);
  });

  it.each(['365 day', '365 days', '365 calories', '365 calorie', '365 kcal'])(
    '"%s" is no store: a row of its brand is not first',
    async (typed) => {
      const list: Food[] = [
        ['off:1', '365 Day Calories Kcal Milk', 'Northpeak'],
        ['off:2', 'Milk for every Day, Calories, Kcal', '365 Whole Foods Market'],
      ];
      expect((await names(typed, { list }))[0]).toBe(list[0][1]);
    },
  );

  it('the brand in the name of a live row is its brand: "365 hummus"', async () => {
    const off: Food[] = [
      ['1', 'Hummus, roasted red pepper', '365 by Whole Foods Market Services', cup],
      ['2', '365 Original Hummus', null, cup],
    ];
    expect((await names('365 hummus', { off }))[0]).toBe('365 Original Hummus');
  });
});

describe('FOOD-RANK-BE: among the rows of a typed brand the plainest is first', () => {
  const bottle = (kcal: number, protein_g: number) => ({
    calories: kcal,
    protein_g,
    serving_description: '1 bottle (414 ml)',
    serving_size_grams: 414,
  });
  const shakes: Food[] = [
    ['off:1', 'Elite Chocolate', 'Core Power', bottle(56, 10.1)],
    ['off:2', 'Chocolate High Protein Milk Shake', 'Core Power', bottle(41, 6.3)],
    ['off:3', 'Vanilla High Protein Milk Shake', 'Core Power', bottle(41, 6.3)],
    ['off:4', 'Chocolate Milk', 'Fairlife'],
  ];
  it.each<[string, Given]>([
    ['the list', { list: shakes }],
    ['Open Food Facts', { off: shakes.map(([id, ...f]): Food => [id.slice(4), ...f]) }],
  ])(
    'from %s "core power chocolate" is the 26 g bottle, "core power elite chocolate" the 42 g one',
    async (_from, given) => {
      const grams = async (typed: string) => {
        const [r] = (await search(typed, given)).results;
        return Math.round((Number(r.protein_g) * r.serving_size_grams) / 100);
      };
      expect(await grams('core power chocolate')).toBe(26);
      expect(await grams('core power choc')).toBe(26);
      expect(await grams('core power elite chocolate')).toBe(42);
    },
  );

  it('a row that holds every typed word goes before one that does not; the fewest other words win; then a portion', async () => {
    const list: Food[] = [
      ['off:1', 'Northpeak chocolate vanilla shake', 'Northpeak', bare],
      ['off:2', 'Vanilla strawberry honey shake', 'Northpeak'],
      ['off:3', 'Vanilla shake', 'Northpeak', bare],
      ['off:4', 'Original Vanilla Shake, 12 fl oz Bottle', 'Northpeak'],
    ];
    expect(await names('northpeak vanilla shake', { list })).toEqual([
      'Original Vanilla Shake, 12 fl oz Bottle',
      'Vanilla shake',
      'Northpeak chocolate vanilla shake',
      'Vanilla strawberry honey shake',
    ]);
  });

  it('a row that lacks a typed word waits, though it has no other word', async () => {
    const rows: Food[] = [
      ['off:1', 'Vanilla', 'Northpeak', cup],
      ['off:2', 'Vanilla strawberry honey shake', 'Northpeak', cup],
    ];
    const off = rows.map(([id, ...f]): Food => [id.slice(4), ...f]);
    for (const given of [{ off }, { off: [off[0]], list: [rows[1]] }])
      expect((await names('northpeak vanilla shake', given))[0]).toBe(rows[1][1]);
  });

  it('a word that names no food ("elite") counts before the end of the name', async () => {
    const off: Food[] = [
      ['1', 'Elite Chocolate', 'Northpeak', cup],
      ['2', 'Chocolate High Protein Shake', 'Northpeak', cup],
    ];
    expect((await names('northpeak chocolate', { off }))[0]).toBe(off[1][1]);
  });

  it('the words of its own brand are not counted, and a row of 100 g without a brand is not lifted', async () => {
    const off: Food[] = [
      ['1', 'Northpeak Shake', null],
      ['2', 'Shake, honey', 'Northpeak', cup],
      ['3', 'Northpeak Acres Shake', 'Northpeak Acres', cup],
    ];
    expect(await names('northpeak shake', { off })).toEqual([off[2][1], off[1][1], off[0][1]]);
  });

  it('a half typed word finds the same first food as the whole one', async () => {
    const list: Food[] = [
      ['off:1', 'Silk', 'Oat Milk Drinks'],
      ['off:2', 'Oat Milk', 'Silk'],
    ];
    for (const typed of ['silk oat mil', 'silk oat milk'])
      expect((await names(typed, { list }))[0]).toBe('Oat Milk');
  });

  it('the brand alone: the order is as it was, and a row without a brand is not lifted', async () => {
    const off: Food[] = [
      ['1', 'Matcha', 'Matcha Love'],
      ['2', 'Matcha', null, cup],
      ['3', 'Matcha latte powder', 'Matcha Love'],
    ];
    const { results } = await search('matcha', { off });
    expect(results.map((r) => r.id)).toEqual(['off_1', 'off_3', 'off_2']);
    const list: Food[] = [
      ['off:1', 'Pretzels', 'Market Pantry'],
      ['off:2', 'Market milk with pantry honey', 'Northpeak'],
    ];
    expect((await names('market pantry', { list }))[0]).toBe('Pretzels');
  });

  it('the brand alone: its 100 g row stays before the 42 g bottle, though a plain food has its words', async () => {
    const catalog: Food[] = [['plain', 'Shake, core power', null]];
    const list: Food[] = [
      ['off:5', 'Core power', null, { ...bottle(41, 6.3), ...bare }],
      ['off:6', 'Core power', 'Fair life', bottle(56, 10.1)],
      ...shakes,
    ];
    const ids = (await search('core power', { catalog, list })).results.map((r) => r.id);
    expect(ids.indexOf('off_5')).toBeLessThan(ids.indexOf('off_6'));
  });

  it('a brand named as its food: the row that states a portion is first', async () => {
    const list: Food[] = [
      ['off:1', 'Mug Root Beer', 'Mug Root Beer', bare],
      ['off:2', 'Root Beer', 'Mug'],
    ];
    expect((await names('mug root beer', { list }))[0]).toBe('Root Beer');
  });
});

describe('FOOD-RANK-BE: a food of 0 kcal keeps its place before', () => {
  const kcal = { calories: 200, carbs_g: 50 };
  const water = { ...none, tags: ['usda:1'] };
  it.each<[string, string, Given, string]>([
    [
      'a public row of 5 kcal, and one of 200 that names no brand',
      'dasani',
      {
        catalog: [['a', 'Beverages, DASANI, water, bottled', null, water]],
        list: [
          ['off:1', 'DASANI', null, { ...bare, ...kcal }],
          ['off:2', 'Water', 'Dasani', { ...none, ...bare, calories: 5, carbs_g: 1 }],
        ],
      },
      'Beverages, DASANI, water, bottled',
    ],
    [
      'other foods of its brand, when the brand alone is typed',
      'bubly',
      {
        off: [
          ['1', 'Bubly', 'Bubly', none],
          ['2', 'Bubly burst', 'Bubly', kcal],
        ],
      },
      'Bubly',
    ],
    [
      'a food that lacks a typed word',
      'ginger beer',
      {
        off: [
          ['1', 'Ginger Beer', 'Goslings', none],
          ['2', 'Ginger Ale', 'Northpeak', kcal],
        ],
      },
      'Ginger Beer',
    ],
    [
      'a food of another brand',
      'northpeak soda',
      {
        off: [
          ['1', 'Soda', 'Northpeak', none],
          ['2', 'Soda, Northpeak style', 'Goslings', kcal],
        ],
      },
      'Soda',
    ],
    [
      'packaged ones, when it is a plain food',
      'pickles',
      {
        catalog: [['a', 'Pickles, dill', null, { ...none, tags: ['basic-food'] }]],
        off: [['1', 'Pickles', 'Northpeak', kcal]],
      },
      'Pickles, dill',
    ],
  ])('%s: "%s"', async (_what, typed, given, first) => {
    expect((await names(typed, given))[0]).toBe(first);
  });
});

describe('FOOD-RANK-BE: a plant drink is read as a milk, and shown as it is written', () => {
  it.each([
    ['kirkland almond beverage', 'Almond Milk, Unsweetened', 'Kirkland Signature'],
    ['kirkland almond milk', 'Almond Non-Dairy Beverage, Unsweetened', 'Kirkland Signature'],
    ['kirkland almondmilk', 'Almond Non-Dairy Beverage, Unsweetened', 'Kirkland Signature'],
    ['oatly oat milk', 'Oat Beverage', 'Oatly'],
    ['silk soy milk', 'Soymilk', 'Silk'],
  ])('"%s" starts with "%s" of %s', async (typed, name, brand) => {
    const list: Food[] = [
      ['off:1', 'Milk Chocolate Almonds, Oat and Soy', brand],
      ['off:2', name, brand],
    ];
    const { results } = await search(typed, { off: list.map((f) => [f[0].slice(4), f[1], f[2]]) });
    expect(results[0].name).toBe(name);
  });
});

describe('FOOD-RANK-BE: what started right still does', () => {
  const basic = { tags: ['basic-food'] };
  it.each([
    ['Fairlife protien shake', 'Chocolate Milk', 'Fairlife', 'Protein Shake', 'Fairlife'],
    ['almond joy', 'Almond Milk', 'Joy', 'Almond Joy', 'Hershey'],
    ['pepsi', 'Pepsi Cherry', 'Pepsi', 'Pepsi', 'Pepsi'],
    ['sprite', 'Sprite Cherry', 'Sprite', 'Sprite', 'Sprite'],
    ['diet pepsi', 'Pepsi', 'Pepsi', 'Diet Pepsi', 'Pepsi'],
  ])('"%s" does not start with "%s" of %s', async (typed, other, itsBrand, first, brand) => {
    const off: Food[] = [
      ['1', other, itsBrand],
      ['2', first, brand],
    ];
    expect((await names(typed, { off }))[0]).toBe(first);
  });

  it.each([
    ['rice cakes', 'Cake, rice'],
    ['cherry pie', 'Pie, cherry'],
    ['cake', 'Cake, plain'],
    ['coconut milk', 'Milk, coconut'],
    ['root beer', 'Root beer'],
    ['sparkling water', 'Water, sparkling'],
    ['green tea', 'Tea, green'],
    ['pickles', 'Pickles'],
    ['hot sauce', 'Sauce, hot'],
    ['mustard', 'Mustard, yellow'],
  ])('"%s" starts with the plain food', async (typed, name) => {
    const catalog: Food[] = [['plain', name, null, basic]];
    const list: Food[] = [
      ['off:1', name, 'Northpeak', { calories: 0, carbs_g: 1 }],
      ['off:2', name, '365 Whole Foods Market'],
    ];
    expect((await search(typed, { catalog, list })).results[0].id).toBe('plain');
  });

  it.each([
    ["oatly's", 'Oat bran, raw', 'Oat Milk', 'Oatly'],
    ["solely's", 'Fish, sole, raw', 'Fruit Jerky', 'Solely'],
    ['wonderfuls', 'Wonder bread, white', 'Almonds', 'Wonderful'],
  ])('a kept brand typed with an s keeps its place: "%s"', async (typed, plain, name, brand) => {
    const catalog: Food[] = [['plain', plain, null, basic]];
    const { results } = await search(typed, { catalog, list: [['off:1', name, brand]] });
    expect(results.map((r) => r.name)).toEqual([name, plain]);
  });

  it("the member's own food stands first on a tie", async () => {
    const mine: Food = ['mine', 'Almond Milk', '365', { created_by_user_id: VIEWER }];
    const { results } = await search('365 almond milk', {
      own: [mine],
      list: [['off:1', 'Almond Milk', '365']],
    });
    expect(results[0].id).toBe('mine');
  });
});
