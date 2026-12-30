/**
 * LO-FOOD-SEARCH-FIX-BE-1 B2 (growth-project-backend#1292 @ dbb9e989): a store brand search lists the food typed first.
 *
 * The food search bar's store row s14 (growth-project-backend#1293 at 955eccdf, test/food-score/bar/rows.json): a client
 * types "kirkland peanut butter"; the first row must be a Kirkland (or Costco) peanut butter, not a cookie, pretzel,
 * bar, cup, cracker, chocolate or powder, with 200 kcal for 2 tbsp (32 g) within 10% (USDA FoodData Central Branded
 * record 2063383, the brand owner's label). At e7bc67f1 the first row is "kirkland organic peanut butter" (563 kcal per
 * 100 g, 180 kcal for 32 g). At dbb9e989 the brand order (src/food/food.service.ts rankFoodResults :443-454 and the
 * sort :508-509) lifts every Kirkland row, then ranks them by how the name matches "peanut butter" alone (a name that
 * starts with it, 80, before one that holds it later, 60), so "Peanut Butter Cookies" (528 kcal, 169 kcal for 32 g)
 * comes first and the peanut butters sit 6th and 7th.
 *
 * Open Food Facts' answer is the one the bar saved (test/fixtures/lo-food-search-fix-be-1/, its source named there);
 * USDA's plain answer holds no foods, as saved. The Branded request this PR adds had no saved answer in the bar: here it
 * is refused (429), or answers with record 2063383 as a TEST ROW in FDC's search shape (not recorded). The shared
 * catalog holds no Kirkland row (the release catalog has none). No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodService, FoodResult } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const VIEWER = '00000000-0000-0000-0000-0000000000b2';
const TYPED = 'kirkland peanut butter';

const saved: { products: unknown[] } = JSON.parse(
  readFileSync(
    join(__dirname, 'fixtures', 'lo-food-search-fix-be-1', 's14-off-kirkland-peanut-butter.json'),
    'utf8',
  ),
);

/** The vocabulary the shared catalog gives: the release catalog's names and brands (prisma/data). */
function releaseNames() {
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => usdaFoodRow(f),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f) => seedFoodRow(f),
  );
  return [...seeds, ...usda].map((r) => ({
    name: r.name,
    brand_or_restaurant: r.brand_or_restaurant,
  }));
}

const enc = encodeURIComponent;
const usdaUrl = `https://api.nal.usda.gov/fdc/v1/foods/search?query=${enc(TYPED)}&pageSize=20`;
const brandedUrl = `${usdaUrl}&dataType=Branded`;
const offUrl = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${enc(TYPED)}&search_simple=1&action=process&json=1&page_size=20`;
const answerKey = (url: string) =>
  url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');

/** TEST ROW (not recorded): FDC Branded record 2063383 in the search answer shape, numbers per 100 g. */
const FDC_2063383 = {
  fdcId: 2063383,
  description: 'ORGANIC CREAMY PEANUT BUTTER',
  dataType: 'Branded',
  brandOwner: 'Costco Companies Inc.',
  brandName: 'KIRKLAND SIGNATURE',
  foodCategory: 'Nut & Seed Butters',
  servingSize: 32,
  servingSizeUnit: 'g',
  householdServingFullText: '2 Tbsp',
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: 625 },
    { nutrientName: 'Protein', unitName: 'G', value: 25 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 21.9 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 50 },
  ],
};

/** The bar's s14 rule: name and brand, and kcal for 32 g within 10% of 200 (test/rls/food-bar.spec.ts at 955eccdf). */
function meetsS14(r: FoodResult | undefined): boolean {
  if (!r) return false;
  const text = `${r.name} ${r.brand_or_restaurant ?? ''}`;
  const named =
    /kirkland|costco/i.test(text) &&
    /peanut butter/i.test(text) &&
    !/cup|chocolate|pretzel|cracker|cookie|bar|powder/i.test(text);
  const kcal = Math.round(((Number(r.calories) * 32) / 100) * 10) / 10;
  return named && Math.abs(kcal - 200) <= 0.1 * 200;
}

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('LO-FOOD-SEARCH-FIX-BE-1 B2: "kirkland peanut butter" lists a Kirkland peanut butter first (bar row s14)', () => {
  it.each([
    ['refused (429)', { status: 429, body: '{}' }],
    ['answering with record 2063383', { foods: [FDC_2063383] }],
  ])('with the Branded request %s', async (_label, branded) => {
    const answers: Record<string, unknown> = {
      [usdaUrl]: { foods: [] },
      [offUrl]: saved,
      [brandedUrl]: branded,
    };
    const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      Prisma.sql(strings, ...values);
      return [];
    });
    const foodItem = { findMany: jest.fn(async () => releaseNames()) };
    jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const a = answers[answerKey(String(input))];
      if (a === undefined) throw new Error(`no answer for ${answerKey(String(input))}`);
      if (a && typeof a === 'object' && 'status' in a && 'body' in a) {
        const { status, body } = stub<{ status: number; body: string }>(a);
        return new Response(body, { status });
      }
      return new Response(JSON.stringify(a), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));

    const { results } = await service.search(TYPED, 50, VIEWER);

    expect(results.length).toBeGreaterThan(0);
    expect({ first: results[0]?.name, meetsS14: meetsS14(results[0]) }).toEqual({
      first: results[0]?.name,
      meetsS14: true,
    });
  });
});
