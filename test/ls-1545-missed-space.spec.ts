/**
 * Review seat LS on #1545, second look: the space between the grams and "protein" is easily missed on a phone. "30gprotein" is
 * 30 g of protein, as it was at c52e2917, and no misspelled "protein" without its grams.
 *
 * Every row is a TEST ROW in the brand list's own shape, with the numbers of 100 g. No live call, no real key.
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../src/prisma.service';
import type { BrandFood } from '../src/brand-foods/brand-foods.read';
import { FoodService } from '../src/food/food.service';
import { stub } from './utils/trial-fakes';

const MEMBER = '00000000-0000-0000-0000-0000000040a1';

const row = (
  key: string,
  name: string,
  brand: string,
  serving: string,
  grams: number,
  kcal: number,
  protein: number,
): BrandFood => ({
  source_key: `off:${key}`,
  barcode: null,
  name,
  brand,
  category: 'Food',
  calories: (kcal * 100) / grams,
  protein_g: (protein * 100) / grams,
  carbs_g: (((kcal - protein * 4) / 2 / 4) * 100) / grams,
  fat_g: (((kcal - protein * 4) / 2 / 9) * 100) / grams,
  saturated_fat_g: null,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  serving_description: serving,
  serving_size_grams: grams,
  source_file_date: '2026-10-29',
});

const SHAKE = row('1', 'Nutrition Plan, Chocolate', 'Fairlife', '1 bottle (340 ml)', 340, 150, 30);
const MILK = row('2', 'Ultra-Filtered Milk', 'Fairlife', '1 cup (240 ml)', 240, 120, 13);
const FOODS: { [words: string]: BrandFood[] } = { fairlife: [MILK, SHAKE] };

function service() {
  jest
    .spyOn(global, 'fetch')
    .mockImplementation(async () => new Response(JSON.stringify({ foods: [], products: [] })));
  const none = { $queryRaw: async () => [], $executeRawUnsafe: async () => 0 };
  const prisma = {
    ...none,
    $transaction: async (run: (tx: object) => unknown) =>
      run({
        ...none,
        $queryRaw: async (_: TemplateStringsArray, sql: Prisma.Sql) =>
          FOODS[String(sql.values[0]).replace(/ & /g, ' ').replace(':*', '')] ?? [],
      }),
    foodItem: { findMany: async () => [], findFirst: async () => null },
  };
  return new FoodService(stub<PrismaService>(prisma));
}

const env = process.env.USDA_API_KEY;
beforeEach(() => (process.env.USDA_API_KEY = 'test-key'));
afterEach(() => {
  jest.restoreAllMocks();
  process.env.USDA_API_KEY = env;
});

it.each(['fairlife 30g protein', 'fairlife 30gprotein', 'fairlife 30 gprotein'])(
  '"%s" opens with the bottle that has 30 g',
  async (typed) => {
    const answer = await service().search(typed, 25, MEMBER);
    expect(answer.results[0]?.name).toBe('Nutrition Plan, Chocolate');
  },
);
