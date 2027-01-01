/**
 * FOOD-RANK-BE: the right food first. A typed store starts with its own brand (365), among the rows of a typed brand the
 * plainest product is first, a plant drink is read as a milk, and what started right before still does. No database and
 * no network: the brand list is the rows given here (the words of real rows of USDA's Branded download and of Open Food
 * Facts), USDA and Open Food Facts answer with the rows given or refuse. The Coke and the 0 kcal cases are in
 * test/brand-foods-search.spec.ts.
 */
import { typedStores } from '../src/food/food-stores';
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { readableName } from '../src/food/food-names';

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
  'Cereal, almonds. Tuna. Tortilla chips. Apple. Dressing, dip, dill. Cobb salad, turkey. Lobster. Big mac. Sourdough',
  'Peanut butter. Water, bottled, PERRIER. Oil, PAM cooking spray',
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
    ['365 strawberry greek yogurt', 'Greek Yogurt, Strawberry'],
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

  // PROTEIN-SEARCH-BE: a brand of protein shakes alone gives what is sold under that name.
  it('the brand alone: its 42 g bottle stands before its 100 g row, though a plain food has its words', async () => {
    const catalog: Food[] = [['plain', 'Shake, core power', null]];
    const list: Food[] = [
      ['off:5', 'Core power', null, { ...bottle(41, 6.3), ...bare }],
      ['off:6', 'Core power', 'Fair life', bottle(56, 10.1)],
      ...shakes,
    ];
    const ids = (await search('core power', { catalog, list })).results.map((r) => r.id);
    expect(ids.indexOf('off_6')).toBeLessThan(ids.indexOf('off_5'));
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
    ['silk coconut milk', 'Coconut Beverage', 'Silk'],
    ['silk cashew milk', 'Cashew Non-Dairy Beverage', 'Silk'],
    ['northpeak rice milk', 'Rice Beverage', 'Northpeak'],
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

/** A row of the two sources: its calories in 100 g, and its portion (none: 100 g). */
const real = (
  id: string,
  name: string,
  brand: string | null,
  kcal: number,
  portion?: string,
): Food => [
  id,
  name,
  brand,
  {
    calories: kcal,
    protein_g: 0,
    carbs_g: 0,
    fat_g: kcal / 9,
    ...(portion
      ? {
          serving_description: portion,
          serving_size_grams: parseFloat(/[\d.]+(?= ?(g|ml))/.exec(portion)![0]),
        }
      : bare),
  },
];

/** Fix round 1. The rows are real ones of Open Food Facts US (2026-12-24) and of USDA's Branded download (2026-10-29). */
describe('FOOD-RANK-BE: a food that has 0 kcal for real is no version without calories', () => {
  it.each<[string, Food[]]>([
    [
      'tabasco',
      [
        real('0011210001473', 'Tabasco Sauce', 'Tabasco', 0),
        real('2651633', 'SWEET & SPICY SAUCE', 'TABASCO, McIlhenny Company', 300, '1 tsp (5 ml)'),
      ],
    ],
    [
      'old bay',
      [
        real('0070328820505', 'Old Bay Seasoning', 'Old Bay', 0, '1/4 tsp (0.6 g)'),
        real('0048000013804', 'Old Bay Tuna', 'Chicken of the Sea', 114, '1 packet (35 g)'),
      ],
    ],
    [
      'cholula hot sauce',
      [
        real('0049733000109', 'Chipotle Hot Sauce', 'Cholula', 0, '1 tsp (5 ml)'),
        real(
          '0858488007666',
          'Cholula Hot Sauce Tortilla Chips',
          'Xochitl',
          494,
          '18 chips (28 g)',
        ),
      ],
    ],
    [
      'topo chico',
      [
        real('420402', 'TOPO CHICO, MINERAL WATER', 'Cia. Topo Chico, S.A.', 0, '8 OZA (240 ml)'),
        real(
          '0021136011579',
          'Topo Chico, Carbonated Beverage, Apple',
          'Cia. Topo Chico S.A.',
          49,
          '237 ml',
        ),
      ],
    ],
    [
      'walden farms ranch',
      [
        real('0072457371064', 'Ranch Dressing', 'Walden Farms', 0),
        real(
          '0681131355070',
          'COBB SALAD WITH TURKEY & BACON with Walden Farms Ranch dressing',
          'MARKETSIDE',
          165,
        ),
      ],
    ],
    [
      '365 pickles',
      [
        real('0099482516758', 'Whole Dill Pickles', '365 Whole Foods', 0),
        real('0099482540128', 'Pickle Dressing & Dip', '365', 267, '2 tbsp (30 ml)'),
      ],
    ],
    // Words of the plain foods' names, so no typed brand.
    [
      'perrier',
      [
        real('0074780377416', 'Perrier, sparkling natural mineral water', 'Perrier', 0),
        real('0074780448444', 'Energize', 'Perrier', 11),
      ],
    ],
    [
      'pam',
      [
        real('0064144048502', 'PAM Olive Oil Cooking Spray', 'PAM', 0),
        real('8004263925430', 'Fusilli', 'PAM', 348),
        real('off:pamonha', 'Pamonha Pura', 'Pamonha Pura', 320),
      ],
    ],
  ])('"%s" starts with it', async (typed, off) => {
    expect((await names(typed, { off }))[0]).toBe(readableName(off[0][1]));
  });

  it('the version without calories lets the foods of its brand pass, and no other', async () => {
    const off = [
      real('1', 'Diet cherry soda', 'Northpeak', 0, '355 ml'),
      real('2', 'Northpeak cherry soda deluxe', null, 380, '100 ml'),
      real('3', 'Cherry soda deluxe elite', 'Northpeak', 42, '355 ml'),
    ];
    expect(await names('northpeak cherry soda', { off })).toEqual([
      off[2][1],
      off[0][1],
      off[1][1],
    ]);
  });

  it('typed by the word that says so, it gives way to the same food only', async () => {
    const off = [
      real('1', 'Max cola', 'Northpeak', 0, '355 ml'),
      real('2', 'Max cola with cherry', 'Northpeak', 42, '355 ml'),
    ];
    expect((await names('northpeak max cola', { off }))[0]).toBe('Max cola');
  });
});

describe('FOOD-RANK-BE: of the foods of a typed brand', () => {
  it.each<[string, string, Food, Food]>([
    [
      'a word that describes names no other food',
      'great value almond milk',
      real(
        '2755521',
        'Great Value Original Unsweetened Almond Milk, Half Gallon, 64 fl oz',
        'Great Value',
        13,
        '240 g',
      ),
      real('0194346528431', 'Milk Chocolate Almonds', 'Great Value', 567, '14 pieces (30 g)'),
    ],
    [
      'a word that describes names no other food',
      'fairlife milk',
      real('0856312002758', 'Ultra-Filtered Milk', 'Fairlife', 33, '1 cup (240 ml)'),
      real('0811620402040', 'Strawberry Milk', 'Fairlife', 60, '1 bottle (414 ml)'),
    ],
    [
      'a word that describes names no other food',
      'kirkland water',
      real('0096619507320', 'Purified Water', 'Kirkland', 0, '237 ml'),
      real('0096619506897', 'Coconut Water', 'Kirkland Signature', 18, '330 g'),
    ],
    [
      'the small one waits',
      'original triscuit',
      real('18335958', 'Triscuit Original', 'Triscuit', 429),
      real('0066721026279', 'Triscuit Minis, Original', 'Triscuit', 400, '30 g'),
    ],
    [
      'the food is read behind a first part that is only the brand',
      '365 pretzels',
      real(
        '2397499',
        '365 EVERYDAY VALUE, SOURDOUGH PRETZELS',
        'Whole Foods Market, Inc.',
        393,
        '28 g',
      ),
      real(
        '0099482540753',
        'Hummus with Pretzels',
        '365 Whole Foods Market',
        266,
        '1 container (128 g)',
      ),
    ],
    [
      '"&" is "and"',
      'whole foods mac and cheese',
      real(
        '2428755',
        'CLASSIC MAC & CHEESE',
        'WHOLE FOODS MARKET, Kettle Cuisine, Inc.',
        196,
        '245 g',
      ),
      real('05726729', 'Lobster Mac And Cheese', 'Whole Foods', 194, '1 portion (113 g)'),
    ],
  ])('%s: "%s"', async (_what, typed, right, other) => {
    for (const rows of [
      [right, other],
      [other, right],
    ])
      for (const given of [
        { off: rows },
        { list: rows.map(([id, ...f]): Food => [`off:${id}`, ...f]) },
      ])
        expect((await search(typed, given)).results[0].calories).toBe(right[3]?.calories);
  });

  it('of two rows of one name and brand the one nearest the other rows of that name is first', async () => {
    const list = [
      real('off:0099482439903', 'Whole milk', '365 Everyday Value', 88, '1 cup (240 ml)'),
      real('off:0099482434878', 'Whole Milk', '365 Everyday Value', 62, '1 cup (240 ml)'),
      real('off:4730015701222', 'Whole Milk', '365 Organic', 63),
      real('usda-branded:1882797', 'WHOLE MILK', '365 WHOLE FOODS MARKET', 62, '1 cup (240 ml)'),
    ];
    for (const typed of ['365 whole milk', '365 milk'])
      expect((await search(typed, { list })).results[0].id).toBe('off_0099482434878');
  });

  it('a portion that is the whole pack is none: "whole foods peanut butter"', async () => {
    const list = [
      real('off:0040080443298', 'Peanut butter', '365 everyday value', 42, '454 g'),
      real(
        'off:0099482548438',
        'Organic Peanut Butter',
        'Whole Foods Market',
        594,
        '2 tbsp (32 g)',
      ),
    ];
    expect((await names('whole foods peanut butter', { list }))[0]).toBe(list[1][1]);
  });

  it.each(['cokes', '2 cokes'])('"%s" starts with a Coke that has its calories', async (typed) => {
    const list = [
      real('usda-branded:2743960', 'Coca-Cola Can, 12 fl oz', 'Coca-Cola', 39, '1 Can (355 ml)'),
      real('usda-branded:1', 'Diet Coke Bottle, 2 Liters', 'Diet Coke', 0, '12 fl oz (355 ml)'),
    ];
    expect((await names(typed, { list }))[0]).toBe(list[0][1]);
  });

  it('a nickname counts from three letters on', () => {
    expect(typedStores('co')).toEqual([]);
    expect(typedStores('cok').map((s) => s.store.brand)).toEqual(['Coca-Cola']);
  });

  it('a word of the trade names no other food, unless it is typed', async () => {
    const trade: Food[] = [
      ['1', 'Garlic hummus', 'Northpeak', cup],
      ['2', 'Everyday Value Market Brand Hummus', 'Northpeak', cup],
    ];
    expect((await names('northpeak hummus', { off: trade }))[0]).toBe(trade[1][1]);
    const plain: Food[] = [
      ['off:1', 'Yogurt Plain', 'Northpeak', cup],
      ['off:2', 'Plain Yogurt', 'Northpeak', { ...bare, calories: 90, fat_g: 3.3 }],
    ];
    expect((await names('northpeak plain yogurt', { list: plain }))[0]).toBe(plain[1][1]);
  });
});
