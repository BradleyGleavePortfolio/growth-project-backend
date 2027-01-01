/**
 * Review seat LS on #1545, third look: "bae" in "Ramen Bae" is the brand's own word and no misspelled "bar".
 *
 * Every row is a TEST ROW in the brand list's own shape, with the numbers of 100 g. No live call, no real key.
 */
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../src/prisma.service';
import type { BrandFood } from '../src/brand-foods/brand-foods.read';
import { FoodService } from '../src/food/food.service';
import { stub } from './utils/trial-fakes';

const MEMBER = '00000000-0000-0000-0000-0000000040a1';

const row = (key: string, name: string, brand: string, grams: number): BrandFood => ({
  source_key: `off:${key}`,
  barcode: null,
  name,
  brand,
  category: 'Food',
  calories: 352,
  protein_g: 30.8,
  carbs_g: 44,
  fat_g: 6,
  saturated_fat_g: null,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  serving_description: `1 pack (${grams} g)`,
  serving_size_grams: grams,
  source_file_date: '2026-10-29',
});

const FOODS: { [words: string]: BrandFood[] } = {
  'ramen bae': [row('1', 'Protein Ramen, Chicken', 'Ramen Bae', 91)],
  'ramen bar': [row('2', 'Ramen Original Flavor', 'Ramen Bar', 88)],
};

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

it.each(['ramen bae', 'ramen bae 28g protein'])(
  '"%s" opens with the food of Ramen Bae and of no other maker',
  async (typed) => {
    const answer = await service().search(typed, 25, MEMBER);
    expect(answer.results[0]?.name).toBe('Protein Ramen, Chicken');
  },
);
