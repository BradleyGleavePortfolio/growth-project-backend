/**
 * AUDIT LO round 1 on growth-project-backend#1391, B1: a food that has 0 kcal for real loses the first place to another
 * food that has its word. Rows, brands, portions and calories are those of USDA's Branded download of 2026-10-29 and of
 * Open Food Facts. Main starts all five with the food that is typed. No database and no network.
 */
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';

const stub = <T>(v: unknown): T => v as T;
type Food = [
  id: string,
  name: string,
  brand: string | null,
  kcal: number,
  portion?: [string, number],
];
interface Given {
  /** Open Food Facts' answer, USDA's Branded answer, and our own brand list; a service without rows refuses. */
  off?: Food[];
  usda?: Food[];
  list?: Food[];
}
const NAMES = [
  'Pickles, dill. Mustard, yellow, honey. Sauce, hot, red. Water. Nuts, almonds. Cheese',
];
const macros = (kcal: number) => ({ protein: 0, carbs: kcal / 4, fat: 0 });

async function first(typed: string, o: Given): Promise<string> {
  const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) =>
    JSON.stringify([strings, values]).includes('brand_foods')
      ? (o.list ?? []).map(([source_key, name, brand, kcal, portion]) => ({
          source_key,
          name,
          brand,
          category: name.includes('WATER') ? 'Liquid Water Enhancer' : 'Food',
          barcode: null,
          calories: kcal,
          protein_g: 0,
          carbs_g: macros(kcal).carbs,
          fat_g: 0,
          fiber_g: null,
          sugar_g: null,
          sodium_mg: null,
          serving_description: portion?.[0] ?? '100\u00a0g',
          serving_size_grams: portion?.[1] ?? 100,
          source_file_date: '2026-10-29',
          word_match: 0,
        }))
      : [];
  jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
    const off = String(input).includes('/cgi/search.pl');
    const rows = off ? o.off : o.usda;
    if (!rows) return new Response('{}', { status: 429 });
    if (off) {
      const products = rows.map(([code, product_name, brands, kcal, portion]) => ({
        code,
        product_name,
        brands: brands ?? undefined,
        nutriments: {
          'energy-kcal_100g': kcal,
          proteins_100g: 0,
          carbohydrates_100g: macros(kcal).carbs,
          fat_100g: 0,
          'energy-kcal_serving': portion && (kcal * portion[1]) / 100,
        },
        serving_size: portion?.[0],
        serving_quantity: portion?.[1],
      }));
      return new Response(JSON.stringify({ products }), { status: 200 });
    }
    const foods = rows.map(([id, description, brandOwner, kcal, portion]) => ({
      fdcId: Number(id),
      description,
      brandOwner,
      dataType: 'Branded',
      householdServingFullText: portion?.[0],
      servingSize: portion?.[1],
      servingSizeUnit: 'g',
      foodNutrients: [
        { nutrientName: 'Energy', unitName: 'KCAL', value: kcal },
        { nutrientName: 'Protein', unitName: 'G', value: 0 },
        { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: macros(kcal).carbs },
        { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 0 },
      ],
    }));
    return new Response(JSON.stringify({ foods }), { status: 200 });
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
  const found = stub<FoodSearchResponse>(await service.search(typed, 50, 'viewer-client'));
  return found.results[0]?.name;
}

beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  delete process.env.USDA_API_KEY;
});

describe('LO-1391 B1: a food that has 0 kcal for real is found first when it is what is typed', () => {
  it.each<[string, Given, string]>([
    [
      'mio',
      {
        list: [
          [
            'usda-branded:413254',
            'MIO, FIT LIQUID WATER ENHANCER, ORANGE',
            'MIO',
            0,
            ['0.5 tsp', 2.5],
          ],
          ['off:2098765968404', 'Mio & Rio Vanilla Curd Dessert', 'Mio&Rio', 357],
          [
            'usda-branded:457175',
            'RAVIOLONI',
            "LES ALIMENTS O'SOLE MIO INC.",
            226,
            ['6 UNITS', 115],
          ],
        ],
      },
      'MIO, FIT LIQUID WATER ENHANCER, ORANGE',
    ],
    [
      'franks red hot',
      {
        off: [
          ['0041500967806', 'franks red hot', "Frank's", 0],
          ['0029796910003', 'Franks Red Hot Almonds', null, 607],
          ['0046100353820', 'Franks Red hot Shredded Cheese', 'Sargento', 393, ['0.25 cup', 28]],
        ],
      },
      'franks red hot',
    ],
    [
      'vlasic pickles',
      {
        off: [
          ['0054100013347', 'Kosher dill pickles', 'Vlasic', 0],
          ['0054100152343', 'Crispy Fried Pickles', 'Vlasic', 200, ['8 pieces', 85]],
        ],
      },
      'Kosher dill pickles',
    ],
    [
      'valentina',
      {
        off: [
          ['0097339000207', 'Valentina Mariscos', 'Valentina', 0],
          ['0098009765198', 'Baked Tapas Toast', 'Valentina Snacks', 500, ['4 pieces', 34]],
        ],
      },
      'Valentina Mariscos',
    ],
    [
      'frenchs mustard',
      {
        usda: [
          [
            '1872893',
            "FRENCH'S, CLASSIC YELLOW MUSTARD",
            'McCormick & Company, Inc.',
            0,
            ['1 tsp', 5],
          ],
          [
            '1860401',
            "FRENCH'S, HONEY MUSTARD DIPPING SAUCE",
            'McCormick & Company, Inc.',
            194,
            ['2 Tbsp', 36],
          ],
        ],
      },
      "FRENCH'S, CLASSIC YELLOW MUSTARD",
    ],
  ])('"%s"', async (typed, given, expected) => {
    expect(await first(typed, given)).toBe(expected);
  });
});
