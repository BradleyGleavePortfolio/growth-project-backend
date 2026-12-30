/**
 * FOOD-PORTION-WORDS-BE: a count typed behind a food ("nuggets 6 piece"), and McDonald's: its foods are USDA's own rows
 * (SR Legacy), in the file of the restaurant menus. The database and both services are stood in for; the catalog's names,
 * calories and portions are the shipped ones.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Prisma } from '@prisma/client';
import { chainAnswer, chainMenus } from '../src/food/chain-foods';
import { parseFoodQuery } from '../src/food/food-query-parser';
import { FoodService, type FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

type Json = Record<string, unknown>;
const DATA = join(__dirname, '..', 'prisma', 'data');
const usda = gunzipSync(readFileSync(join(DATA, 'usda-foods.jsonl.gz')))
  .toString('utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Json)
  .filter((row) => row.fdc_id);
const mcdonalds = [...chainMenus().foods.values()].filter((f) => f.chain === "McDonald's");
const first = (typed: string) => chainAnswer(typed)?.foods[0]?.name;

describe("McDonald's", () => {
  it("every number is USDA's, for the whole portion", () => {
    const notes = new Map(
      readFileSync(join(DATA, 'chain-foods.jsonl'), 'utf8')
        .split('\n')
        .filter((line) => line.startsWith('{"key":"mcdonalds-'))
        .map((line) => JSON.parse(line) as Json)
        .map((row) => [row.key, String(row.note)]),
    );
    // The other portions USDA gives these two foods (food_portion.csv of SR Legacy 2018-04, foods 173297 and 170721).
    const portions: Record<string, number> = {
      'mcdonalds-chicken-mcnuggets-6-piece': 95,
      'mcdonalds-chicken-mcnuggets-10-piece': 159,
      'mcdonalds-french-fries-medium': 117,
      'mcdonalds-french-fries-large': 154,
    };
    expect(mcdonalds.length).toBe(45);
    for (const food of mcdonalds) {
      const row = usda.find((r) => `USDA ${r.fdc_id}` === notes.get(food.key));
      expect([food.key, String(row?.name).slice(0, 10)]).toEqual([food.key, "McDONALD'S"]);
      const grams = portions[food.key] ?? Number(row?.serving_size_grams);
      expect([food.key, food.grams]).toEqual([food.key, grams]);
      const near = (mine: number | undefined, per100: unknown, step: number) =>
        per100 === null || per100 === undefined
          ? mine === undefined
          : Math.abs(Number(mine) - (Number(per100) * grams) / 100) <= step / 2 + 1e-9;
      expect([
        food.key,
        near(food.kcal, row?.calories, 1),
        near(food.sodium_mg, row?.sodium_mg, 1),
        near(food.protein_g, row?.protein_g, 0.1),
        near(food.carbs_g, row?.carbs_g, 0.1),
        near(food.fat_g, row?.fat_g, 0.1),
        near(food.saturated_fat_g, row?.saturated_fat_g, 0.1),
        near(food.fiber_g, row?.fiber_g, 0.1),
        near(food.sugar_g, row?.sugar_g, 0.1),
      ]).toEqual([food.key, ...Array<boolean>(8).fill(true)]);
    }
  });

  it.each([
    ['big mac', 'Big Mac', 563],
    ['2 big macs', 'Big Mac', 563],
    ['mcdonalds small fries', 'French Fries, small', 229],
    ['mcdonalds fries', 'French Fries, small', 229],
    ['mcdonalds medium fries', 'French Fries, medium', 378],
    ['large mcdonalds fries', 'French Fries, large', 497],
    ['mcdonalds 4 piece nuggets', 'Chicken McNuggets, 4 piece', 193],
    ['mcdonalds 6 piece nuggets', 'Chicken McNuggets, 6 piece', 287],
    ['10 piece mcnuggets', 'Chicken McNuggets, 10 piece', 480],
    ['mcnuggets 10 pc', 'Chicken McNuggets, 10 piece', 480],
    ['mcnuggets', 'Chicken McNuggets, 4 piece', 193],
    ['egg mcmuffin', 'Egg McMuffin', 287],
    ['sausage egg and cheese mcgriddle', 'Sausage, Egg & Cheese McGriddles', 563],
    ['quarter pounder with cheese', 'Quarter Pounder with Cheese', 513],
    ['filet-o-fish', 'Filet-O-Fish', 378],
    ['oreo mcflurry', 'McFlurry with Oreo Cookies', 556],
    ['mcdonalds burger', 'Hamburger', 251],
    ['mcdonalds ice cream', 'Vanilla Reduced Fat Ice Cream Cone', 146],
  ])('"%s" finds %s, %d kcal', (typed, name, kcal) => {
    const answer = chainAnswer(typed);
    expect([answer?.foods[0].name, answer?.foods[0].kcal, answer?.corrected]).toEqual([
      `McDonald's ${name}`,
      kcal,
      undefined,
    ]);
  });

  it.each([
    ['big mak', 'big mac', 'Big Mac'],
    ['mcdonlds fries', 'mcdonalds fries', 'French Fries, small'],
  ])('"%s" is read as "%s" and says so', (typed, corrected, name) => {
    const answer = chainAnswer(typed);
    expect([answer?.corrected, answer?.foods[0].name]).toEqual([corrected, `McDonald's ${name}`]);
  });

  it.each([
    'big mac sauce',
    'kraft big mac and cheese',
    'mac and cheese',
    'egg muffin',
    'nuggets',
    'fish sandwich',
    'mcdonalds large coke',
    'mcdonalds mcdouble',
    'mcdonalds crispy chicken sandwich',
    'mcdonalds bacon cheeseburger',
    'mcdonalds strawberry shake',
    'mcdonalds ranch',
    'big mac no cheese',
    'mccain fries',
  ])('"%s" is left to the search', (typed) => expect(chainAnswer(typed)).toBeNull());

  it('a size the menu does not hold keeps the name of the one it does', () => {
    expect(first('mcdonalds 20 piece nuggets')).toBe("McDonald's Chicken McNuggets, 4 piece");
    expect(parseFoodQuery('mcdonalds 20 piece nuggets')).toEqual({
      quantity: 20,
      unit: 'piece',
      foodName: 'mcdonalds nuggets',
    });
  });
});

describe('the menus of #1504, points found by its readers', () => {
  it.each([
    'black beans with chipotle',
    'rice with chipotle',
    'salad with chipotle dressing',
    'chicken in chipotle',
    'side of chipotle',
    'chipotle side',
  ])('"%s" names a flavour, no restaurant', (typed) => expect(chainAnswer(typed)).toBeNull());

  it.each([
    ['chipotle queso side', 'Queso Blanco, side'],
    ['chipotle limeade', 'Tractor Organic Watermelon Limeade, 22 fl oz'],
    ['chipotle apple juice', 'Apple Juice'],
    ['chipotle green tea', 'Honest Honey Green Tea'],
    ['chipotle agua fresca', 'Tractor Organic Mango Pineapple Agua Fresca, 22 fl oz'],
  ])('"%s" finds %s', (typed, name) => expect(first(typed)).toBe(`Chipotle ${name}`));

  it('"w/out" is "without"', () =>
    expect(first('chick fil a cobb salad w/out chicken')).toBe(
      'Chick-fil-A Cobb Salad without chicken',
    ));

  it("a food typed by its own full name comes first, but for two old names and Chipotle's cheese", () => {
    const foods = [...chainMenus().foods.values()];
    expect(foods.length).toBeGreaterThan(600);
    const others = foods.filter((f) => first(f.name) !== f.name).map((f) => f.name);
    expect(others).toEqual([
      'Chipotle Cheese',
      'Chipotle Chips & Queso, regular',
      'Chipotle Chips & Queso, large',
    ]);
  });
});

describe('a typed count of pieces', () => {
  it.each([
    ['chicken nuggets 6 piece', 6, 'chicken nuggets'],
    ['tyson 5-piece chicken nuggets', 5, 'tyson chicken nuggets'],
    ['sushi 8 pcs', 8, 'sushi'],
  ])('"%s" is %d pieces of "%s"', (typed, quantity, foodName) => {
    expect(parseFoodQuery(typed)).toEqual({ quantity, unit: 'piece', foodName });
  });

  it.each(['core power 26g', 'eggs 12 count', 'one piece cereal', '7up', 'piece of cake'])(
    '"%s" holds none',
    (typed) => expect(parseFoodQuery(typed)).toEqual({ foodName: typed }),
  );
});

describe("a typed count and the client's own foods", () => {
  afterEach(() => jest.restoreAllMocks());

  /** The words the services are asked for; the catalog holds the rows whose name has every typed word. */
  async function asked(typed: string, own: string[] = []) {
    const urls: string[] = [];
    jest.spyOn(global, 'fetch').mockImplementation(async (input) => {
      urls.push(decodeURIComponent(String(input)));
      return new Response('{}', { status: 503 });
    });
    const catalog = ['Banana, raw', 'Eggs, Grade A, Large, egg whole', 'Salad dressing, coleslaw'];
    const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const contains = Prisma.sql(strings, ...values).values.find((v) => /^%.*%$/.test(String(v)));
      const words = String(contains).slice(1, -1).toLowerCase().split(' ');
      const foods = Prisma.sql(strings, ...values).values.includes('member') ? own : catalog;
      return foods
        .filter((name) => words.every((w) => name.toLowerCase().includes(w)))
        .map((name) => ({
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
          tags: ['usda:1', 'basic-food'],
          search_aliases: [],
          image_url: null,
          nutrient_basis: 'PER_100G',
          word_match: 0,
        }));
    };
    const foodItem = { findMany: async () => [] };
    const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
    const answer = stub<FoodSearchResponse>(await service.search(typed, 20, 'member'));
    const off = urls.find((url) => url.includes('search_terms='));
    return { terms: off && new URL(off).searchParams.get('search_terms'), answer };
  }

  // A reader of #1515: a client's own food was no longer first when its name was typed in full.
  it.each([
    [
      'banana 10 pcs',
      ['Banana bread', 'Banana 10 pcs'],
      'Banana 10 pcs',
      'banana 10 pcs',
      undefined,
    ],
    ['banana 10 pcs', ['Banana bread'], 'Banana, raw', 'banana', 10],
    ['banana 3 pcs', ['Banana'], 'Banana', 'banana', 3],
  ])('"%s" with %j of their own finds %s', async (typed, own, name, searched, quantity) => {
    const { terms, answer } = await asked(typed, own);
    expect([answer.results[0].name, terms, answer.parsed_quantity]).toEqual([
      name,
      searched,
      quantity,
    ]);
  });

  // FOOD-PLAIN-WORDS-BE reads the size of a food that has a weight for it ("medium banana").
  it.each(['medium pizza', 'large rice', 'small latte'])(
    'a size is no count: "%s" is searched as it is typed',
    async (typed) => expect((await asked(typed)).terms).toBe(typed),
  );
});
