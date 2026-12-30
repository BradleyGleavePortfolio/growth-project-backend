/**
 * FOOD-WORDS-SMALL-BE, attack seat: an amount is never lost or made up, and every search comes to an end. The database is
 * stood in for with the shipped catalog; both services answer without a food.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Prisma } from '@prisma/client';
import { FoodService } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

type Json = Record<string, unknown>;
const file = join(__dirname, '..', 'prisma', 'data', 'usda-foods.jsonl.gz');
const catalog = gunzipSync(readFileSync(file))
  .toString('utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Json)
  .filter((food) => food.fdc_id)
  .map((food) => ({
    ...{ brand_or_restaurant: null, category: 'generic', sodium_mg: null, search_aliases: [] },
    ...{ image_url: null, nutrient_basis: 'PER_100G', word_match: 0, created_by_user_id: null },
    ...food,
    id: `usda ${String(food.fdc_id)}`,
    name: String(food.name),
    calories: Number(food.calories),
    serving_description: String(food.serving_description ?? '100 g'),
    serving_size_grams: Number(food.serving_size_grams ?? 100),
    tags: [`usda:${String(food.fdc_id)}`, 'basic-food'],
  }));

/** The answer for a typed text; a text that is searched more than ten times over is stopped here. */
async function search(typed: string) {
  jest
    .spyOn(global, 'fetch')
    .mockImplementation(async () => new Response('{"foods":[],"products":[]}', { status: 200 }));
  const prisma = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const bound = Prisma.sql(strings, ...values).values;
      const text = String(bound.find((v) => /^%.*%$/.test(String(v)))).slice(1, -1);
      const words = text.toLowerCase().split(' ');
      const holds = (name: string) => words.every((w) => name.includes(w.replace(/s$/, '')));
      return bound.includes('member')
        ? []
        : catalog.filter((food) => holds(food.name.toLowerCase())).slice(0, 40);
    },
    foodItem: {
      findMany: async () => catalog,
      findFirst: async ({ where }: { where: { tags: { has: string } } }) =>
        catalog.find((food) => food.tags.includes(where.tags.has)) ?? null,
    },
    loggedFoodEntry: { findFirst: async () => null },
  };
  const service = new FoodService(stub<PrismaService>(prisma));
  const once = service.search.bind(service);
  let rounds = 0;
  jest.spyOn(service, 'search').mockImplementation(async (...asked) => {
    rounds += 1;
    if (rounds > 10) throw new Error(`"${typed}" is searched without end`);
    return once(...asked);
  });
  return service.search(typed, 20, 'member');
}

afterEach(() => jest.restoreAllMocks());

it.each(['177g 223g', '134g 156g', '391 g 214 g', '3 oz 85g', '1 cup 240 g'])(
  'a text of two amounts and no food comes to an end: "%s"',
  async (typed) => {
    expect((await search(typed)).query).toBe(typed);
  },
);

it.each([
  ['trail mix 30g', '30g trail mix', 30],
  ['shredded mozzarella 28g', '28g shredded mozzarella', 28],
  ['smoked salmon 50g', '50g smoked salmon', 50],
  ['caesar dressing 30g', '30g caesar dressing', 30],
])('"%s" keeps its grams, as "%s" does', async (behind, inFront, grams) => {
  const [a, b] = [await search(behind), await search(inFront)];
  expect(b.parsed_quantity).toBe(grams);
  expect([a.results[0]?.name, a.parsed_quantity, a.parsed_unit]).toEqual([
    b.results[0]?.name,
    grams,
    'g',
  ]);
});

it.each(['1 pound cake', 'a pound cake', '2 pound cakes'])(
  '"%s" is a pound cake, and no pounds of a frosted cake',
  async (typed) => {
    expect((await search(typed)).parsed_unit).not.toBe('oz');
  },
);
