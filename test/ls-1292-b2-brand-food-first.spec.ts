/**
 * LS-FOOD-SEARCH-FIX-BE-1 B2 (b#1292 review round 1, the LS lens): a brand search lists the food itself before the
 * brand's other products whose names only start with the typed food words (bar row s14, OR-1210-21 point 6).
 *
 * rankFoodResults orders the rows of a typed brand by brandScore, the match of the other typed words alone
 * (src/food/food.service.ts: `brandScore = brand && otherWords ? matchOf(item, otherWords).score : 0`, sorted right
 * after `brand`): 80 for a name that starts with those words ("Peanut Butter Cookies"), 60 for one that holds them
 * later ("kirkland organic peanut butter", "Natural Creamy Peanut Butter"). So "kirkland peanut butter" lists the
 * cookies first and the peanut butter sixth to eighth; e7bc67f1 lists "kirkland organic peanut butter" first.
 *
 * The rows are TEST ROWs: the 20 products of the bar's saved Open Food Facts answer for this search (b#1293 at
 * 955eccdf, test/food-score/bar/answers), cut to the fields the service reads (name, brand, label serving, numbers
 * per 100 g and per serving). The saved file itself is b#1293's and is not on this branch. USDA answers with no
 * rows, as in the bar's saved answer; any other request answers with no rows too.
 *
 * The pass rule is the bar's for row s14 (test/food-score/bar/rows.json at 955eccdf): the first row's name and brand
 * hold "kirkland" or "costco" and "peanut butter" and none of cup, chocolate, pretzel, cracker, cookie, bar, powder;
 * and its calories for 32 g are within 10% of 200.
 *
 * Red at dbb9e989 (first row "Peanut Butter Cookies", 169 kcal for 32 g); green at e7bc67f1 (first row
 * "kirkland organic peanut butter", 180.2 kcal for 32 g).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { FoodService } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const VIEWER = '00000000-0000-0000-0000-0000000000f5';

/** Every shared row's name and brand, as the release files load them (the vocabulary the brand words are read from). */
function vocabularyRows(): { name: string; brand_or_restaurant: string | null }[] {
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => usdaFoodRow(f),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f) => seedFoodRow(f),
  );
  return [...seeds, ...usda].map((r) => ({
    name: r.name,
    brand_or_restaurant: r.brand_or_restaurant ?? null,
  }));
}

// TEST ROWs: Open Food Facts' answer for "kirkland peanut butter" as the bar saved it, in its order.
const KIRKLAND_PEANUT_BUTTER: Record<string, unknown>[] = [
  {
    code: '0096619555505',
    product_name: 'Organic Creamy Peanut Butter',
    brands: 'Kirkland Signature',
    serving_size: '1 portion (16 g)',
    serving_quantity: 16,
    nutriments: {
      'energy-kcal_100g': 562.5,
      energy_100g: 1303.28,
      'energy-kcal_serving': 90,
      energy_serving: 209,
      proteins_100g: 12.5,
      carbohydrates_100g: 10.94,
      fat_100g: 23.44,
      fiber_100g: 4.69,
      sugars_100g: 1.56,
      sodium_100g: 0.000203125,
    },
  },
  {
    code: '0096619450008',
    product_name: 'Peanut Butter creamy natural',
    brands: 'Kirkland Signature',
    serving_size: '15 g',
    serving_quantity: 15,
    nutriments: {
      'energy-kcal_100g': 600,
      energy_100g: 2513.33333333333,
      'energy-kcal_serving': 90,
      energy_serving: 377,
      proteins_100g: 26.6666666666667,
      carbohydrates_100g: 26.6666666666667,
      fat_100g: 46.6666666666667,
      fiber_100g: 6.66666666666667,
      sugars_100g: 6.66666666666667,
      sodium_100g: 0,
    },
  },
  {
    code: '0096619336753',
    product_name: 'Peanut Butter Pretzels',
    brands: 'Kirkland Signature',
    serving_size: '8 pretzels (28 g)',
    serving_quantity: 28,
    nutriments: {
      'energy-kcal_100g': 480,
      energy_100g: 1942,
      'energy-kcal_serving': 134,
      energy_serving: 544,
      proteins_100g: 15,
      carbohydrates_100g: 49,
      fat_100g: 22,
      fiber_100g: 5,
      sugars_100g: 4,
      sodium_100g: 0.814,
    },
  },
  {
    code: '0096619555017',
    product_name: 'Organic peanut butter count',
    brands: 'Kirkland Signature',
    serving_size: '1 serving (32 g)',
    serving_quantity: 32,
    nutriments: {
      'energy-kcal_100g': 562.5,
      energy_100g: 2606.25,
      'energy-kcal_serving': 180,
      energy_serving: 834,
      proteins_100g: 25,
      carbohydrates_100g: 21.875,
      fat_100g: 46.875,
      fiber_100g: 9.375,
      sugars_100g: 3.125,
      sodium_100g: 0.203125,
    },
  },
  {
    code: '0096619356089',
    product_name: 'Chocolate Peanut Butter Chunk',
    brands: 'Kirkland Signature',
    serving_size: '1 bar (60g)',
    serving_quantity: 60,
    nutriments: {
      'energy-kcal_100g': 300,
      energy_100g: 1693.33333333333,
      'energy-kcal_serving': 180,
      energy_serving: 1020,
      proteins_100g: 35,
      carbohydrates_100g: 38.3333333333333,
      fat_100g: 10,
      fiber_100g: 16.6666666666667,
      sugars_100g: 3.33333333333333,
      sodium_100g: 0.25,
      polyols_100g: 3.33333333333333,
    },
  },
  {
    code: '0096619450039',
    product_name: 'Natural peanut butter',
    brands: 'Kirkland Signature',
    nutriments: {
      'energy-kcal_100g': 578.125,
      energy_100g: 2721.875,
      proteins_100g: 25,
      carbohydrates_100g: 21.875,
      fat_100g: 50,
      fiber_100g: 9.375,
      sugars_100g: 6.25,
      sodium_100g: 0,
    },
  },
  {
    code: '0096619480562',
    product_name: 'Crema Organica de Cacahuate',
    brands: 'Kirkland Signature',
    serving_size: '100 g',
    serving_quantity: 100,
    nutriments: {
      'energy-kcal_100g': 589,
      energy_100g: 2642,
      'energy-kcal_serving': 589,
      energy_serving: 2640,
      proteins_100g: 24,
      carbohydrates_100g: 21,
      fat_100g: 49,
      fiber_100g: 8,
      sugars_100g: 5,
      sodium_100g: 0.2,
      alcohol_100g: 0,
    },
  },
  {
    code: '0096619356133',
    product_name: 'Protein Bar - Chocolate Peanut Butter',
    brands: 'Kirkland Signature',
    serving_size: '60 g',
    serving_quantity: 60,
    nutriments: {
      'energy-kcal_100g': 300,
      energy_100g: 1750,
      'energy-kcal_serving': 180,
      energy_serving: 1050,
      proteins_100g: 35,
      carbohydrates_100g: 38.3333333333333,
      fat_100g: 10,
      fiber_100g: 16.6666666666667,
      sugars_100g: 3.33333333333333,
      sodium_100g: 0.25,
    },
  },
  {
    code: '0096619107971',
    product_name: 'All Chocolate',
    brands: 'Kirkland Signature',
    nutriments: {},
  },
  {
    code: '0096619896813',
    product_name: 'Natural Creamy Peanut Butter',
    brands: 'Kirkland Signature',
    serving_size: '32g',
    serving_quantity: 32,
    nutriments: {
      'energy-kcal_100g': 625,
      energy_100g: 2606.25,
      'energy-kcal_serving': 200,
      energy_serving: 834,
      proteins_100g: 25,
      carbohydrates_100g: 21.875,
      fat_100g: 46.875,
      fiber_100g: 9.375,
      sugars_100g: 6.25,
      sodium_100g: 0,
    },
  },
  {
    code: '0096619205851',
    product_name: 'Peanut butter pretzel',
    brands: 'Kirkland Signature',
    serving_size: '8 pretzels (28 g)',
    serving_quantity: 28,
    nutriments: {
      'energy-kcal_100g': 475,
      energy_100g: 1987,
      'energy-kcal_serving': 133,
      energy_serving: 556,
      proteins_100g: 15.7,
      carbohydrates_100g: 53.9,
      fat_100g: 22.5,
      sugars_100g: 3.92857142857143,
      sodium_100g: 0.821,
    },
  },
  {
    code: '0041820820867',
    product_name: 'Peanut Butter Pretzels',
    brands: 'Kirkland Signature',
    nutriments: {
      'energy-kcal_100g': 464.28571428571,
      energy_100g: 1942,
      proteins_100g: 14.285714285714,
      carbohydrates_100g: 57.142857142857,
      fat_100g: 21.428571428571,
      fiber_100g: 3.5714285714286,
      sugars_100g: 3.5714285714286,
      sodium_100g: 0.82142857142856,
    },
  },
  {
    code: '0096619211005',
    product_name: 'Chocolatey Peanut Butter Protein Bar',
    brands: 'Kirkland Signature',
    serving_size: '1 bar (60 g)',
    serving_quantity: 60,
    nutriments: {
      'energy-kcal_100g': 350,
      energy_100g: 1786.66666666667,
      'energy-kcal_serving': 210,
      energy_serving: 1070,
      proteins_100g: 36.6666666666667,
      carbohydrates_100g: 38.3333333333333,
      fat_100g: 11.6666666666667,
      fiber_100g: 10,
      sugars_100g: 8.33333333333333,
      sodium_100g: 0.283333333333333,
    },
  },
  {
    code: '0096639555585',
    product_name: 'kirkland organic peanut butter',
    brands: 'Kirkland Signature',
    serving_size: '32g',
    serving_quantity: 32,
    nutriments: {
      'energy-kcal_100g': 562.5,
      energy_100g: 2721.875,
      'energy-kcal_serving': 180,
      energy_serving: 871,
      proteins_100g: 25,
      carbohydrates_100g: 21.875,
      fat_100g: 50,
      fiber_100g: 9.375,
      sugars_100g: 3.125,
      sodium_100g: 0.21875,
      alcohol_100g: 0,
    },
  },
  {
    code: '0196633829788',
    product_name: 'Mixed Nut Butter with Seeds',
    brands: 'Kirkland Signature',
    serving_size: '32g',
    serving_quantity: 32,
    nutriments: {
      'energy-kcal_100g': 625,
      energy_100g: 907,
      'energy-kcal_serving': 200,
      energy_serving: 290,
      proteins_100g: 8,
      carbohydrates_100g: 6,
      fat_100g: 17,
      fiber_100g: 5,
      sugars_100g: 1,
      sodium_100g: 0,
    },
  },
  {
    code: '0096619106578',
    product_name: 'Peanut Butter Cookies',
    brands: 'Kirkland Signature, Costco Companies Inc.',
    serving_size: '53 g (1 COOKIE)',
    serving_quantity: 53,
    nutriments: {
      'energy-kcal_100g': 528,
      energy_100g: 2209,
      'energy-kcal_serving': 280,
      energy_serving: 1170,
      proteins_100g: 9.43,
      carbohydrates_100g: 54.72,
      fat_100g: 30.19,
      fiber_100g: 3.8,
      sugars_100g: 32.08,
      sodium_100g: 0.402336,
    },
  },
  {
    code: '0096619656622',
    product_name: 'HK Anderson Valencia peanut butter filled pretzel nuggets',
    brands: 'Kirkland Signature',
    serving_size: '8 pretzels (28g)',
    serving_quantity: 28,
    nutriments: {
      'energy-kcal_100g': 500,
      energy_100g: 2208.42,
      'energy-kcal_serving': 140,
      energy_serving: 618,
      proteins_100g: 17.9,
      carbohydrates_100g: 46.4,
      fat_100g: 28.6,
      fiber_100g: 7.14,
      sugars_100g: 3.57,
      sodium_100g: 0.82,
    },
  },
  {
    code: '0096619896820',
    product_name: "Beurre d'arachide naturel",
    brands: 'Kirkland Signature',
    nutriments: {
      'energy-kcal_100g': 625,
      energy_100g: 2531.25,
      proteins_100g: 25,
      carbohydrates_100g: 21.875,
      fat_100g: 46.875,
      sugars_100g: 6.25,
      sodium_100g: 0,
    },
  },
  {
    code: '0966196566228',
    product_name: 'Peanut butter pretzels',
    brands: 'Kirkland Signature',
    nutriments: {
      'energy-kcal_100g': 464,
      energy_100g: 1902,
      proteins_100g: 15,
      carbohydrates_100g: 49,
      fat_100g: 22,
      sugars_100g: 4,
      sodium_100g: 0.828,
    },
  },
  {
    code: '12616446',
    product_name: 'Kirkland peanut butter pretzels',
    brands: 'Kirkland Signature',
    nutriments: {},
  },
];

describe('LS-FOOD-SEARCH-FIX-BE-1 B2: a brand search lists the food before products that only start with its words', () => {
  const env = process.env.USDA_API_KEY;
  afterEach(() => {
    jest.restoreAllMocks();
    if (env === undefined) delete process.env.USDA_API_KEY;
    else process.env.USDA_API_KEY = env;
  });

  it('"kirkland peanut butter" lists a Kirkland peanut butter first (bar row s14)', async () => {
    process.env.USDA_API_KEY = 'test-key';
    jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const url = String(input);
      const typed = url.includes('search_terms=kirkland%20peanut%20butter&');
      const body = url.includes('openfoodfacts')
        ? { products: typed ? KIRKLAND_PEANUT_BUTTER : [] }
        : { foods: [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const service = new FoodService(
      stub<PrismaService>({
        $queryRaw: jest.fn(async () => []),
        foodItem: { findMany: jest.fn(async () => vocabularyRows()) },
      }),
    );
    const { results } = await service.search('kirkland peanut butter', 50, VIEWER);
    const first = results[0];
    const text = `${first?.name ?? ''} ${first?.brand_or_restaurant ?? ''}`.toLowerCase();
    const kcalFor32g = (Number(first?.calories) * 32) / 100;
    expect(text).toMatch(/kirkland|costco/);
    expect(text).toContain('peanut butter');
    expect(text).not.toMatch(/cup|chocolate|pretzel|cracker|cookie|bar|powder/);
    expect(Math.abs(kcalFor32g - 200)).toBeLessThanOrEqual(20);
  });
});
