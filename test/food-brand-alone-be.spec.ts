/**
 * FOOD-BRAND-ALONE-BE: a brand whose words are food words too is still a brand: "old bay" starts with Old Bay, not with a
 * tuna flavored with it, and "frenchs mustard" with French's mustard, not with a pretzel. No database and no network. The rows
 * are real ones of USDA FoodData Central Branded (public domain, 2026-10-29) and of Open Food Facts (Open Database License,
 * 2026-12-28), named by their number; the words of food are the names of the catalog that ships with the server.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { readableName } from '../src/food/food-names';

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

/** One of the three answers with the rows given; the other two are refused or empty, but for the rows of USDA in `usda`. */
async function search(
  typed: string,
  rows: Food[],
  from: From,
  own: object[] = [],
  usda = from === 'usda' ? rows : [],
) {
  jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const asked = new URL(String(input)).hostname === 'api.nal.usda.gov' ? 'usda' : 'off';
    if (from !== asked && !(asked === 'usda' && usda.length))
      return new Response('{}', { status: 429 });
    const body =
      asked === 'usda' ? { foods: usda.map(usdaFood) } : { products: rows.map(offProduct) };
    return new Response(JSON.stringify(body), { status: 200 });
  });
  const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = JSON.stringify([strings, values]);
    if (sql.includes(VIEWER)) return own;
    return from === 'list' && sql.includes('brand_foods') ? rows.map(listRow) : [];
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

const firstOf = async (typed: string, rows: Food[], from: From) => {
  const [first] = await search(typed, rows, from);
  return [first.name, first.brand_or_restaurant];
};

const TUNA: Food = [
  '0048000013804',
  'Old Bay Tuna',
  'Chicken of the Sea',
  '1 packet (35 g)',
  35,
  [114, 20, 5.7, 1.4],
];
const COATING: Food = [
  '0070328010807',
  'Old Bay Season Coating Mix',
  'Old Bay',
  '1 tbsp. mix (8 g)',
  8,
  [312, 12.5, 62.5, 0],
];
const CHIPS: Food = [
  '0196852648023',
  'Old Bay Seasoning Bagel Chips',
  'Old Bay',
  '7 pieces (35 g)',
  35,
  [343, 14.3, 62.9, 4.3],
];
const PRETZEL: Food = [
  '0810163740473',
  'French\u2019s Mustard',
  'Pop Daddy Pretzels',
  '31 sticks (28 g)',
  28,
  [464, 7.1, 67.9, 16.1],
];
const HONEY: Food = [
  '0041500000527',
  'HONEY MUSTARD',
  "French's",
  '1 tsp (6 g)',
  6,
  [167, 0, 33.3, 0],
];
const MUSTARD: Food = ['0041500013978', 'Mustard', "French's", '1 tsp (6 g)', 6, [167, 0, 33.3, 0]];

describe.each(['off', 'list'] as const)('FOOD-BRAND-ALONE-BE, rows of %s', (from) => {
  it('"old bay": what the brand makes comes before a food flavored with it', async () => {
    const rows = [TUNA, COATING, CHIPS];
    expect(await firstOf('old bay', rows, from)).toEqual([COATING[1], 'Old Bay']);
  });

  it.each(['frenchs mustard', "french's mustard", 'french\u2019s mustard'])(
    '"%s": the mustard of the brand comes before a pretzel named for it',
    async (typed) => {
      const rows = [PRETZEL, HONEY, MUSTARD];
      expect(await firstOf(typed, rows, from)).toEqual(['Mustard', "French's"]);
    },
  );
});

describe('FOOD-BRAND-ALONE-BE: the brand as the first part of the name', () => {
  // As USDA writes it: the seasoning itself, whose label says 0 calories for a quarter of a teaspoon.
  const SEASONING: Food = [
    '404289',
    'OLD BAY, SEASONING',
    'Baltimore Spice Co',
    '0.25 tsp',
    0.6,
    [0, 0, 0, 0],
  ];
  it('"old bay": the seasoning comes before foods flavored with it', async () => {
    const seeds: Food = [
      '724514',
      'OLD BAY SEASONED SUNFLOWER SEEDS, OLD BAY SEASONED',
      'CONAGRA BRANDS',
      '1 PACKAGE',
      35,
      [571, 22.9, 20, 45.7],
    ];
    const rows = [seeds, TUNA, COATING, CHIPS, SEASONING];
    expect(await firstOf('old bay', rows, 'usda')).toEqual([
      readableName(SEASONING[1]),
      SEASONING[2],
    ]);
  });
});

describe('FOOD-BRAND-ALONE-BE: one word alone', () => {
  it('ends in an s with an apostrophe: "frank\'s"', async () => {
    const pickle: Food = [
      '2601833',
      "FRANK'S REDHOT KOSHER DILL WHOLES, FRANK'S REDHOT",
      'Pinnacle Foods Group LLC',
      '28 g',
      28,
      [18, 0, 3.6, 0],
    ];
    const rows: Food[] = [
      pickle,
      ['0041500967974', 'Franks Red Hot Original', "Frank's", '100 g', 100, [20, 0, 0, 0]],
      ['0034300003003', 'Franks Quality Kraut', "Frank's", '100 g', 100, [17, 0, 3.3, 0]],
    ];
    expect((await search("frank's", rows, 'list'))[0].brand_or_restaurant).toBe("Frank's");
  });

  it('is else a word of food: "prime"', async () => {
    const rows: Food[] = [
      [
        '0221229038227',
        'Prime Rib',
        'Sous Vide Cousins Solutions',
        '1 serving',
        140,
        [157, 20, 1.4, 7.9],
      ],
      ['0819505014821', 'Prime Orange', 'PRIME', '100 g', 100, [3, 0, 1, 0]],
      ['86316033', 'Prime Ice Pop', 'Prime', '100 g', 100, [4, 0, 1.2, 0]],
    ];
    expect((await search('prime', rows, 'off'))[0].name).toBe('Prime Rib');
  });
});

describe.each(['off', 'list'] as const)(
  'FOOD-BRAND-ALONE-BE: a food typed beside a brand without an s, rows of %s',
  (from) => {
    const HUMMUS: Food = [
      '0040822345910',
      'Buffalo Hummus And Tostitos Tortilla Chips',
      'Sabra',
      '1 portion (68 g)',
      68,
      [279, 5.9, 27.9, 17.6],
    ];
    const PLAIN: Food = [
      '0028400517960',
      'Tortilla Chips',
      'Tostitos',
      '1 serving (28 g)',
      28,
      [536, 7.1, 64.3, 25],
    ];
    const BLUE: Food = [
      '0028400782579',
      'Organic Blue Corn Tortilla Chips',
      'Tostitos',
      '1 portion (28 g)',
      28,
      [500, 7.1, 67.9, 25],
    ];
    it('"tostitos tortilla chips": the chips come before a hummus sold with them', async () => {
      const rows = [HUMMUS, BLUE, PLAIN];
      expect(await firstOf('tostitos tortilla chips', rows, from)).toEqual([PLAIN[1], PLAIN[2]]);
    });

    it('one row alone does not make a word a brand', async () => {
      const [first] = await search('tostitos tortilla chips', [HUMMUS, PLAIN], from);
      expect(first.name).toBe(HUMMUS[1]);
    });
  },
);

describe('FOOD-BRAND-ALONE-BE: what stays as it is', () => {
  it.each([
    ["smucker's strawberry", 'its owner'],
    ['smuckers strawberry', 'its owner, typed without the apostrophe'],
  ])('a first row named for the brand by %s (%s)', async (typed) => {
    const jam: Food = [
      '2770116',
      "Smucker's 10 Tin Strawberry Jam",
      'The J.M. Smucker Company',
      '1 Tbsp',
      20,
      [250, 0, 65, 0],
    ];
    const spread: Food = [
      '662526',
      "SMUCKER'S, SIMPLY FRUIT, SPREADABLE FRUIT, STRAWBERRY, STRAWBERRY",
      "SMUCKER'S",
      '1 Tbsp',
      19,
      [211, 0, 52.6, 0],
    ];
    expect((await search(typed, [jam, spread], 'usda'))[0].name).toBe(jam[1]);
  });

  it('a first row of the brand\'s own company: "hormel honey"', async () => {
    const rows: Food[] = [
      ['1958903', 'HONEY DELI HAM', 'Hormel Foods Corporation', '2 ONZ', 56, [125, 17.9, 5.4, 2.7]],
      ['0037600469166', 'SPAM Hot Honey', 'Hormel', '1 portion', 56.7, [300, 12.3, 8.8, 24.7]],
      ['2528963', 'HONEY HAM SNACK TRAY', 'HORMEL', '100 g', 100, [125, 16.1, 5.4, 4.5]],
    ];
    expect((await search('hormel honey', rows, 'list'))[0].name).toBe('Honey Deli Ham');
  });

  it('a word typed beside the brand is not found in the brand: "green giant green beans"', async () => {
    const rows: Food[] = [
      [
        '2058948',
        "GIANT EAGLE, NATURE'S BASKET, ORGANIC CUT GREEN BEANS",
        'Giant Eagle, Inc.',
        '0.67 cup',
        81,
        [37, 1.2, 6.2, 0],
      ],
      ['0810153930693', 'Lima Beans', 'Green GIANT', '0.5 cup (125 g)', 125, [72, 2.4, 13.6, 0.4]],
      ['0810153930464', 'Cut Italian Beans', 'Green Giant', '1 serving', 120, [13, 0.8, 2.5, 0]],
    ];
    const [first] = await search('green giant green beans', rows, 'usda');
    expect(first.name).toMatch(/Green Beans/);
  });

  it('the calories of the same food, where the label of the brand says 0 for a packet', async () => {
    const rows: Food[] = [
      [
        '1779295',
        'CLASSIC YELLOW MUSTARD',
        'McCormick & Company, Inc.',
        '100 GRM',
        100,
        [74, 4.2, 4.3, 3.9],
      ],
      ['1094097', 'CLASSIC YELLOW MUSTARD, CLASSIC', "FRENCH'S", '1 package', 7, [0, 0, 0, 0]],
    ];
    const [first] = await search("french's yellow mustard", rows, 'usda');
    expect(Number(first.calories)).toBe(74);
  });

  it('a food of the member\'s own that stands first: "old bay"', async () => {
    const [id, , , serving_description, serving_size_grams, n] = COATING;
    const mine = {
      ...{ id: `mine-${id}`, name: 'Old Bay mix', brand_or_restaurant: 'My kitchen' },
      ...{ category: null, serving_description, serving_size_grams, tags: [], search_aliases: [] },
      ...{ calories: n[0], protein_g: n[1], carbs_g: n[2], fat_g: n[3], word_match: 0 },
      ...{ image_url: null, nutrient_basis: 'PER_100G', created_by_user_id: VIEWER },
    };
    const [first] = await search('old bay', [TUNA, COATING, CHIPS], 'off', [mine]);
    expect(first.id).toBe(mine.id);
  });

  it('a first row called just what is typed, where the brand\'s own says more: "reeses puffs"', async () => {
    const cereal: Food = [
      '348784',
      'GMILLS REESES PUFFS CORN PUFFS CEREAL GNT SZ',
      'GENERAL MILLS SALES INC.',
      '3/4 cup (29g)',
      29,
      [414, 6.9, 75.9, 10.3],
    ];
    const candy: Food = [
      '2674587',
      "BIG CUP MILK CHOCOLATE & PEANUT BUTTER WITH REESE'S PUFFS",
      "REESE'S",
      '34 g',
      34,
      [500, 11.8, 58.8, 26.5],
    ];
    expect((await search('reeses puffs', [cereal, candy], 'usda'))[0].name).toBe(
      readableName(cereal[1]),
    );
  });

  it('a row of the brand without calories, where another of that name has them: "a&w cream soda"', async () => {
    const without: Food[] = [
      ['07826900', 'Cream Soda', 'A&W', '100 g', 100, [0, 0, 0, 0]],
      ['0078000376623', 'A&W Ice Cream Sundae Zero Sugar Soda', 'A&W', '100 g', 100, [0, 0, 0, 0]],
    ];
    const usda: Food[] = [
      [
        '1932300',
        'THE ORIGINAL GOURMET JELLY BEAN, ORANGE CRUSH, A&W ROOT BEER, DR PEPPER, 7UP, A&W CREAM SODA, GRAPE CRUSH',
        'Jelly Belly Candy Company',
        '35 PIECES',
        40,
        [350, 0, 90, 0],
      ],
      [
        '2571092',
        'CREAM SODA',
        'Dr. Pepper/Seven Up, Inc.',
        '1 Bottle (591 ml)',
        591,
        [49, 0, 13, 0],
      ],
    ];
    const [first] = await search('a&w cream soda', without, 'off', [], usda);
    expect(Number(first.calories)).toBeGreaterThan(0);
  });

  it('a brand is read only at the start: "apple jacks" is no apple juice of Jack\'s', async () => {
    const rows: Food[] = [
      ['0041192100239', 'Apple Jacks', "Kellogg's", '1.33 cup (39 g)', 39, [385, 5.1, 87.2, 3.8]],
      ['5063249306727', 'APPLE Juice', "JACK'S", '100 g', 100, [48, 0.5, 11, 0.2]],
    ];
    expect((await search('apple jacks', rows, 'off'))[0].name).toBe('Apple Jacks');
  });

  it('one row alone does not make what is typed a brand: "old bay"', async () => {
    expect((await search('old bay', [TUNA, COATING], 'off'))[0].name).toBe('Old Bay Tuna');
  });

  it('a first row named just as typed: "sun chips"', async () => {
    const rows: Food[] = [
      ['0028400046046', 'Sun Chips', '', '100 g', 100, [500, 7.1, 66.7, 21.4]],
      ['8078780073257', 'Sun Chips, Original', 'Sun Chips', '42.5 g', 42.5, [494, 7.1, 65.9, 21.2]],
    ];
    expect((await search('sun chips', rows, 'off'))[0].name).toBe('Sun Chips');
  });

  it('a brand named for another food than the one typed: "honey mustard"', async () => {
    expect((await search('honey mustard', [MUSTARD, HONEY], 'off'))[0].name).toBe('Honey Mustard');
  });
});
