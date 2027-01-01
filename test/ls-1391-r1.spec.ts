/**
 * LS lens, round 1 on #1391: a packaged food that is right at 0 kcal (pickles, water, a sweetener, a seasoning) was first
 * and is now behind every other product that has the typed words. No database and no network. Every row is a real one:
 * USDA FoodData Central Branded (public domain), 2026-10-29, and Open Food Facts US ((c) Open Food Facts contributors,
 * ODbL 1.0), 2026-12-24.
 */
import { readableName } from '../src/food/food-names';
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';

const stub = <T>(v: unknown): T => v as T;
type Json = Record<string, unknown>;
type Numbers = [kcal: number, protein: number, carbs: number, fat: number];
type Food = [
  key: string,
  name: string,
  brand: string | null,
  category: string | null,
  serving: string,
  grams: number,
  per100: Numbers,
];

const listRow = ([source_key, name, brand, category, serving, grams, n]: Food): Json => ({
  source_key,
  barcode: null,
  name,
  brand,
  category,
  serving_description: serving,
  serving_size_grams: grams,
  calories: n[0],
  protein_g: n[1],
  carbs_g: n[2],
  fat_g: n[3],
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  source_file_date: '2026-10-29',
});
const offProduct = ([
  key,
  product_name,
  brands,
  ,
  serving_size,
  serving_quantity,
  n,
]: Food): Json => ({
  code: key.slice(4),
  product_name,
  brands: brands ?? undefined,
  ...(serving_size ? { serving_size, serving_quantity } : {}),
  nutriments: {
    'energy-kcal_100g': n[0],
    proteins_100g: n[1],
    carbohydrates_100g: n[2],
    fat_100g: n[3],
    ...(serving_size ? { 'energy-kcal_serving': (n[0] * serving_quantity) / 100 } : {}),
  },
});
/** Unbranded shared names: the words of food. The last two are rows of prisma/data/usda-foods.jsonl.gz. */
const NAMES = [
  'Pickles, cucumber, dill. Almonds, flavored. Dressing, dip. Water, bottled, orange. Ice cream. Ravioli. Bear, meat',
  'Syrup, maple. Salt. Honey. Mustard, yellow. Sauce. Dessert, vanilla. Peppers, red, hot. Candies, caramels. Cherry',
  'Beans, baked, canned, with franks',
  'Sweeteners, tabletop, sucralose, SPLENDA packets',
];
async function first(typed: string, o: { list?: Food[]; off?: Food[] }) {
  jest
    .spyOn(global, 'fetch')
    .mockImplementation(async (input) =>
      o.off && String(input).includes('/cgi/search.pl')
        ? new Response(JSON.stringify({ products: o.off.map(offProduct) }), { status: 200 })
        : new Response('{}', { status: 429 }),
    );
  const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) =>
    JSON.stringify([strings, values]).includes('brand_foods') ? (o.list ?? []).map(listRow) : [];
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
  const { results } = stub<FoodSearchResponse>(await service.search(typed, 50, 'viewer-client'));
  return results[0]?.name;
}
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.USDA_API_KEY;
});

const HUNDRED = '100\u00a0g';
const none: Numbers = [0, 0, 0, 0];

describe('LS-1391 B1: a food that is right at 0 kcal does not give way to another product', () => {
  it.each<[string, string, Food[]]>([
    [
      'whole foods pickles',
      'DILL PICKLES',
      [
        [
          'usda-branded:2131334',
          'DILL PICKLES',
          '365 EVERYDAY VALUE, Whole Foods Market, Inc.',
          'Pickles, Olives, Peppers & Relishes',
          '1 ONZ',
          28,
          [0, 0, 3.6, 0],
        ],
        [
          'off:0099482540128',
          'Pickle Dressing & Dip',
          '365',
          null,
          '2 thsp (30\u00a0ml)',
          30,
          [267, 0, 3.3, 30],
        ],
        [
          'usda-branded:2425489',
          'DILL PICKLE FLAVORED ALMONDS, DILL PICKLE',
          '365 WHOLE FOODS MARKET, Whole Foods Market, Inc.',
          'Popcorn, Peanuts, Seeds & Related Snacks',
          '1/4 cup',
          28,
          [571, 21.4, 21.4, 50],
        ],
      ],
    ],
    [
      'ice mountain',
      'Ice mountain',
      [
        ['off:0083046008537', 'Ice mountain', null, 'Waters', HUNDRED, 100, none],
        [
          'usda-branded:2284815',
          'BEAR MOUNTAIN ICE CREAM',
          'Prairie Farms Dairy, Inc.',
          'Ice Cream & Frozen Yogurt',
          '0.667 cup',
          86,
          [221, 3.5, 25.6, 12.8],
        ],
      ],
    ],
    [
      'mio',
      'MIO, FIT LIQUID WATER ENHANCER, ORANGE',
      [
        [
          'usda-branded:413254',
          'MIO, FIT LIQUID WATER ENHANCER, ORANGE',
          'MIO',
          'Liquid Water Enhancer',
          '0.5 tsp (2.5\u00a0ml)',
          2.5,
          none,
        ],
        [
          'off:2098765968404',
          'Mio & Rio Vanilla Curd Dessert',
          'Mio&Rio',
          null,
          HUNDRED,
          100,
          [357, 10, 23, 25],
        ],
      ],
    ],
    [
      'lacroix',
      'LaCroix LimonCello Sparkling Water',
      [
        [
          'off:0012993441111',
          'LaCroix LimonCello Sparkling Water',
          'LaCroix',
          'Flavored sparkling waters',
          HUNDRED,
          100,
          none,
        ],
        ['off:0827586001005', 'Beurre De Pomme', 'Lacroix', null, HUNDRED, 100, [40, 0.1, 10, 0.1]],
      ],
    ],
    [
      'pyure',
      'STEVIA PACKETS',
      [
        [
          'usda-branded:2158032',
          'STEVIA PACKETS',
          'PYURE, O2Cool, LLC',
          'Granulated, Brown & Powdered Sugar',
          '1 Packet',
          1,
          [0, 0, 100, 0],
        ],
        [
          'usda-branded:719118',
          'ORGANIC MAPLE FLAVORED SYRUP',
          'PYURE',
          'Syrups & Molasses',
          '1/4 cup (60\u00a0ml)',
          60,
          [83, 0, 45, 0],
        ],
      ],
    ],
    [
      'lawrys',
      "LAWRY'S, SEASONED SALT",
      [
        [
          'usda-branded:411064',
          "LAWRY'S, SEASONED SALT",
          "LAWRY'S",
          'Seasoning Mixes, Salts, Marinades & Tenderizers',
          '0.25 tsp',
          1.2,
          none,
        ],
        [
          'usda-branded:2757073',
          "Lawry's Honey Bourbon Marinade",
          "Lawry's",
          'Sauces/Spreads/Dips/Condiments',
          '15\u00a0g',
          15,
          [133, 0, 33.3, 0],
        ],
      ],
    ],
  ])('both services refuse, "%s" starts with "%s"', async (typed, name, list) => {
    expect(await first(typed, { list })).toBe(readableName(name));
  });

  it.each<[string, string, Food[]]>([
    [
      'splenda',
      'splenda',
      [
        ['off:0722776200414', 'splenda', 'Splenda', null, '1 PACKET (1 g)', 1, [0, 0, 100, 0]],
        [
          'usda-branded:2111604',
          'SPLENDA, GOLIGHTLY, SUGAR FREE CHEWS, VANILLA, CARAMELS, VANILLA, CARAMELS',
          'Hillside Candy LLC',
          'Candy',
          '5 Pieces',
          43,
          [349, 2.3, 74.4, 14],
        ],
      ],
    ],
    [
      'franks red hot',
      'franks red hot',
      [
        ['off:0041500967806', 'franks red hot', "Frank's", null, '1 serving (5 ml)', 5, none],
        [
          'off:0029796910003',
          'Franks Red Hot Almonds',
          null,
          null,
          '',
          0,
          [607.143, 21.429, 17.857, 53.571],
        ],
      ],
    ],
  ])('Open Food Facts answers, "%s" starts with "%s"', async (typed, name, off) => {
    expect(await first(typed, { off })).toBe(name);
  });

  it('the rule keeps what it is for: "cherry coke" starts with the one that has calories', async () => {
    const off: Food[] = [
      ['off:0049000022537', 'Cherry coke', 'Coke', null, '360 ml', 360, [0, 0, 11.7, 0]],
      [
        'off:0049000072303',
        'cherry Coca-Cola',
        'Coke',
        null,
        '1 serving (222 g)',
        222,
        [45.045, 0, 11.712, 0],
      ],
    ];
    expect(await first('cherry coke', { off })).toBe('cherry Coca-Cola');
  });
});
