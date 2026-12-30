/**
 * LS round 1 on FOOD-PORTION-WORDS-BE: a client's own food whose name holds a size or a count, typed by its own full
 * name, comes first, as before this change. The database and both services are stood in for.
 */
import { Prisma } from '@prisma/client';
import { FoodService, type FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

const CATALOG = [
  'Beverages, coffee, brewed',
  'Banana, raw',
  'Apple, raw, with skin',
  'Popcorn, microwave',
  'Yogurt, plain, whole milk',
  'Chicken wings, raw',
  'Chicken nuggets, frozen',
  'Shrimp, cooked',
];

const row = (name: string, tags: string[]) => ({
  id: name,
  name,
  brand_or_restaurant: null,
  category: 'generic',
  serving_description: '100 g',
  serving_size_grams: 100,
  calories: 89,
  protein_g: 1,
  carbs_g: 21,
  fat_g: 0,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  tags,
  search_aliases: [],
  image_url: null,
  nutrient_basis: 'PER_100G',
  word_match: 0,
});

/** The names found for a typed text; the client's own foods are `own`. */
async function found(typed: string, own: string[]): Promise<string[]> {
  jest.spyOn(global, 'fetch').mockImplementation(async () => new Response('{}', { status: 429 }));
  const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const asked = Prisma.sql(strings, ...values).values.map(String);
    const contains = asked.find((v) => /^%.*%$/.test(v));
    if (!contains) return [];
    const words = contains.slice(1, -1).toLowerCase().split(' ');
    const holds = (name: string) => words.every((w) => name.toLowerCase().includes(w));
    return asked.includes('member')
      ? own.filter(holds).map((name) => row(name, []))
      : CATALOG.filter(holds).map((name) => row(name, ['usda:1', 'basic-food']));
  };
  const foodItem = { findMany: async () => [] };
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  const answer = stub<FoodSearchResponse>(await service.search(typed, 20, 'member'));
  return answer.results.map((food) => food.name);
}

describe("LS #1515: a client's own food typed by its own full name comes first", () => {
  afterEach(() => jest.restoreAllMocks());

  it.each([
    'Large coffee',
    'Coffee large',
    'Large banana',
    'Small apple',
    'Large popcorn',
    'Small yogurt',
    'Chicken wings 10 pcs',
    'Chicken nuggets 6 piece',
    'Shrimp 12 pieces',
  ])('"%s"', async (name) => {
    expect((await found(name.toLowerCase(), [name]))[0]).toBe(name);
  });

  it('the typed size stands before the other size of the same own food', async () => {
    const own = ['Small coffee', 'Large coffee'];
    expect((await found('large coffee', own))[0]).toBe('Large coffee');
    expect((await found('small coffee', own))[0]).toBe('Small coffee');
  });

  it('without such an own food the size is still left out', async () => {
    expect((await found('medium banana', []))[0]).toBe('Banana, raw');
    expect((await found('medium banana', ['Banana bread']))[0]).toBe('Banana, raw');
  });
});
