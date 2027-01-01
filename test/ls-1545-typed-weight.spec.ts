/**
 * Review seat LS on #1545: a weight typed behind an everyday food is what was eaten, and no wish for protein. One packaged
 * food that holds the words and happens to have about so much protein must not take the weight away and open the page.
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

/** The food that is meant, and one with the same words and about the typed grams of protein. */
const FOODS: { [words: string]: BrandFood[] } = {
  'trail mix': [
    row('1', 'Trail Mix', 'Kirkland', '1 oz (28 g)', 28, 140, 4),
    row(
      '2',
      'Protein Pack, Cheese, Egg and Trail Mix',
      'Meijer',
      '1 package (204 g)',
      204,
      530,
      29,
    ),
  ],
  'quaker oats': [
    row('3', 'Oats', 'Quaker Oats', '0.5 cup (40 g)', 40, 150, 5),
    row('4', 'Recovery Protein Powder', 'The Quaker Oats', '2 scoops (60 g)', 60, 230, 50),
  ],
  'chocolate chips': [
    row('5', 'Chocolate Chips', 'Nestle', '1 tbsp (14 g)', 14, 70, 1),
    row('6', 'Protein Powder, Chocolate Chips', 'Athlean', '2 scoops (39 g)', 39, 150, 30),
  ],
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

it.each([
  ['trail mix', 30, 'Trail Mix'],
  ['quaker oats', 50, 'Oats'],
  ['chocolate chips', 30, 'Chocolate Chips'],
])('"%s %ig" opens with the food and the grams that are typed', async (words, grams, name) => {
  const answer = await service().search(`${words} ${grams}g`, 25, MEMBER);
  expect([answer.results[0].name, answer.parsed_quantity, answer.parsed_unit]).toEqual([
    name,
    grams,
    'g',
  ]);
});
