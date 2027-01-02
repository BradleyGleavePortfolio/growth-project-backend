import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Prisma } from '@prisma/client';
import { FoodService } from '../../src/food/food.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from './trial-fakes';

/** ROMAN-LOGS: the real food search over the lists that ship here, without a database; both outside services refuse. */
type Json = Record<string, unknown>;
export interface FoodRow extends Json {
  id: string;
  name: string;
  tags: string[];
}
const DATA = join(__dirname, '..', '..', 'prisma', 'data');
export const foodRow = (food: Json, id: string, tags: string[] = []): FoodRow => ({
  ...{ brand_or_restaurant: null, category: 'generic', sodium_mg: null, search_aliases: [] },
  ...{ image_url: null, nutrient_basis: 'PER_100G', word_match: 0, created_by_user_id: null },
  ...{ protein_g: 0, carbs_g: 0, fat_g: 0, fiber_g: null, sugar_g: null },
  ...food,
  id,
  name: String(food.name),
  serving_description: food.serving_description ?? '100 g',
  serving_size_grams: food.serving_size_grams ?? 100,
  tags,
});
const builtIn = (JSON.parse(readFileSync(join(DATA, 'seed-foods.json'), 'utf8')) as Json[]).map(
  (f) =>
    foodRow(f, `seed ${String(f.name)}`, [
      'seed:common-foods',
      `category:${String(f.food_category)}`,
    ]),
);
const usda = gunzipSync(readFileSync(join(DATA, 'usda-foods.jsonl.gz')))
  .toString('utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Json)
  .filter((f) => f.fdc_id)
  .map((f) =>
    foodRow(f, `usda ${String(f.fdc_id)}`, [
      `usda:${String(f.fdc_id)}`,
      'basic-food',
      `category:${String(f.usda_category)}`,
    ]),
  );
export const catalog = [...builtIn, ...usda];
export const builtInFood = (name: string) => builtIn.find((f) => f.name === name) as FoodRow;

/** The food reads the search makes for `viewer`. `mine`: foods that client made. */
export function foodTables(mine: FoodRow[] = [], viewer = 'member') {
  const holds = (food: FoodRow, text: string) =>
    text.split(' ').every((w) => food.name.toLowerCase().includes(w.replace(/s$/, '')));
  return {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const bound = Prisma.sql(strings, ...values).values;
      const text = String(bound.find((v) => /^%.*%$/.test(String(v)))).slice(1, -1);
      const foods = bound.includes(viewer) ? mine : catalog;
      return foods.filter((food) => holds(food, text.toLowerCase())).slice(0, 40);
    },
    foodItem: {
      findMany: async ({ where }: { where?: { created_by_user_id?: string } } = {}) =>
        where?.created_by_user_id ? mine : catalog,
      findFirst: async ({ where }: { where: { name?: string; tags: { has: string } } }) =>
        catalog.find(
          (f) => f.tags.includes(where.tags.has) && (!where.name || f.name === where.name),
        ) ?? null,
    },
  };
}
export const foodSearch = (prisma: object) => new FoodService(stub<PrismaService>(prisma));
/** Both outside food services refuse. */
export const noServices = () =>
  jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}', { status: 503 }));
