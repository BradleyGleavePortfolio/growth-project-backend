/**
 * FOOD-PLAIN-WORDS-BE: an everyday word starts with its own plain food (src/food/plain-foods.ts), with the portion that is
 * meant. The database is stood in for: it holds the shipped catalog, and both services
 * refuse.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { Prisma } from '@prisma/client';
import { chainAnswer } from '../src/food/chain-foods';
import { amountInFront, parseFoodQuery } from '../src/food/food-query-parser';
import { FoodService } from '../src/food/food.service';
import { PLAIN_FOODS, plainFood } from '../src/food/plain-foods';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

type Json = Record<string, unknown>;
interface Row {
  id: string;
  name: string;
  calories: number;
  serving_description: string;
  serving_size_grams: number;
  tags: string[];
}
const DATA = join(__dirname, '..', 'prisma', 'data');
const row = (food: Json, id: string, tags: string[]): Row => ({
  ...{ brand_or_restaurant: null, category: 'generic', sodium_mg: null, search_aliases: [] },
  ...{ image_url: null, nutrient_basis: 'PER_100G', word_match: 0, created_by_user_id: null },
  ...(food as object),
  id,
  name: String(food.name),
  calories: Number(food.calories),
  serving_description: String(food.serving_description ?? '100 g'),
  serving_size_grams: Number(food.serving_size_grams ?? 100),
  tags,
});
const builtIn = (JSON.parse(readFileSync(join(DATA, 'seed-foods.json'), 'utf8')) as Json[]).map(
  (food) => row(food, `seed ${String(food.name)}`, ['seed:common-foods']),
);
const usda = gunzipSync(readFileSync(join(DATA, 'usda-foods.jsonl.gz')))
  .toString('utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Json)
  .filter((food) => food.fdc_id)
  .map((food) => row(food, `usda ${food.fdc_id}`, [`usda:${food.fdc_id}`, 'basic-food']));
const catalog = [...builtIn, ...usda];
const rowOf = (key: number | string) =>
  typeof key === 'number'
    ? usda.find((food) => food.tags.includes(`usda:${key}`))
    : builtIn.find((food) => food.name === key);

/** Every word of the list, one of it and more of it. */
const words = PLAIN_FOODS.flatMap(([line, key]) => line.split(', ').map((w) => [w, key] as const));

interface Setup {
  own?: string[];
  /** Packaged foods beside the catalog. */
  packed?: string[];
  logged?: string[];
  change?: (found: Row) => Row | null;
  /** What both services answer: a refusal, or 200 without a food. */
  status?: number;
}
const lookups = jest.fn();
async function search(typed: string, setup: Setup = {}) {
  const { own = [], packed = [], logged = [], change = (r: Row) => r, status = 503 } = setup;
  const empty = '{"foods":[],"products":[]}';
  jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(empty, { status }));
  const mine = own.map((name) => row({ name, calories: 111 }, `own ${name}`, []));
  const packages = packed.map((name) => ({ ...builtIn[0], name, id: `packed ${name}`, tags: [] }));
  const holds = (food: Row, text: string) =>
    text.split(' ').every((w) => food.name.toLowerCase().includes(w.replace(/s$/, '')));
  const prisma = {
    $queryRaw: async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const bound = Prisma.sql(strings, ...values).values;
      const text = String(bound.find((v) => /^%.*%$/.test(String(v)))).slice(1, -1);
      const foods = bound.includes('member') ? mine : [...packages, ...catalog];
      return foods.filter((food) => holds(food, text.toLowerCase())).slice(0, 40);
    },
    foodItem: {
      findMany: async () => catalog,
      findFirst: async ({ where }: { where: { name?: string; tags: { has: string } } }) => {
        lookups();
        const found = catalog.find(
          (food) => food.tags.includes(where.tags.has) && (!where.name || food.name === where.name),
        );
        return found ? change(found) : null;
      },
    },
    loggedFoodEntry: {
      findFirst: async ({ where }: { where: { food_item_id: string } }) =>
        logged.includes(where.food_item_id) ? { id: 'entry' } : null,
    },
  };
  const service = new FoodService(stub<PrismaService>(prisma));
  const once = service.search.bind(service);
  let rounds = 0;
  jest.spyOn(service, 'search').mockImplementation(async (...asked) => {
    // Read as typed, and at most once more with the amount in front.
    if ((rounds += 1) > 2) throw new Error(`"${typed}" is searched without end`);
    return once(...asked);
  });
  return service.search(typed, 20, 'member');
}
const names = (answer: { results: { name: string }[] }) => answer.results.map((r) => r.name);

beforeEach(() => lookups.mockClear());
afterEach(() => jest.restoreAllMocks());

describe('the list', () => {
  it('names each word once', () => {
    const all = words.map(([word]) => word);
    expect(all.filter((word, i) => all.indexOf(word) !== i)).toEqual([]);
  });

  it('each row is a food of the lists that ship here, with calories and a portion', () => {
    const wrong = words.filter(([, key]) => {
      const found = rowOf(key);
      return !found || !(found.calories > 0) || found.serving_description === '100 g';
    });
    expect(wrong).toEqual([]);
    const others = PLAIN_FOODS.flatMap(([, , w]) => [
      ...[w?.weighed, w?.counted, w?.sliced, w?.dry, w?.cooked],
    ]).filter((r) => r);
    expect(others.filter((key) => !(Number(rowOf(key!)?.calories) > 0))).toEqual([]);
  });

  it('each word finds its row, one of it and more of it, and none is a dish of a restaurant', () => {
    const wrong = words.filter(
      ([word, key]) =>
        ![word, `${word}s`, word.replace(/y$/, 'ies')].every((w) => plainFood(w)?.row === key) ||
        chainAnswer(word) !== null,
    );
    expect(wrong).toEqual([]);
  });

  it('small is less than medium, and medium is less than large', () => {
    const wrong = PLAIN_FOODS.filter(([, , weights]) => {
      const { small = 0, medium = small, large = medium } = weights ?? {};
      return (
        small > medium ||
        medium > large ||
        [weights?.one, weights?.slice, weights?.piece, weights?.bare].some(
          (g) => g !== undefined && g <= 0,
        )
      );
    });
    expect(wrong).toEqual([]);
  });
});

describe('an everyday word starts with its plain food', () => {
  it.each([
    ['rice', 'Rice, white, long-grain, cooked', 130],
    ['white rice', 'Rice, white, long-grain, cooked', 130],
    ['brown rice', 'Rice, brown, long-grain, cooked', 123],
    ['oatmeal', 'Cereals, oats, regular and quick and instant, unenriched, cooked with water', 71],
    ['pasta', 'Pasta, cooked, plain', 158],
    ['steak', 'Beef, top sirloin, steak, separable lean and fat', 243],
    ['chicken', 'Chicken breast, cooked, roasted', 165],
    ['ground turkey', 'Turkey, Ground, cooked', 203],
    ['salad', "McDONALD'S, Side Salad", 20],
    ['burger', 'Fast foods, hamburger; single, regular patty; with condiments', 263],
    ['meatballs', 'Meatballs, frozen, Italian style', 286],
    ['fried chicken', 'Fast Foods, Fried Chicken, Breast, meat and skin and breading', 230],
    ['croissant', 'Croissants, butter', 406],
    ['cheese', 'Cheddar cheese', 403],
    ['coffee', 'Beverages, coffee, brewed, breakfast blend', 2],
    ['beer', 'Alcoholic beverage, beer, regular, all', 43],
    ['tater tots', 'Potato puffs, frozen, oven-heated', 192],
    ['cheese sticks', 'Mozzarella cheese, part-skim', 254],
    ['oysters', 'Mollusks, oyster, eastern, wild, raw', 51],
    ['gyoza', 'Potsticker or wonton, pork and vegetable, frozen, unprepared', 136],
    ['granola', 'Cereals ready-to-eat, granola, homemade', 489],
    ['starburst', 'Candies, MARS SNACKFOOD US, STARBURST Fruit Chews, Original fruits', 408],
    ['Eggs', 'Egg, whole, raw', 143],
    ['Hard-Boiled Eggs', 'Egg, whole, cooked, hard-boiled', 155],
  ])('"%s": %s', async (typed, name, kcal) => {
    const answer = await search(typed);
    expect(answer.results[0].name.slice(0, name.length)).toBe(name);
    expect(answer.results[0].calories).toBe(kcal);
    expect(new Set(answer.results.map((r) => r.id)).size).toBe(answer.results.length);
    expect(answer.query).toBe(typed);
  });

  it('a misspelled word that is read as an everyday one does too', async () => {
    const answer = await search('bannana', { status: 200 });
    expect([answer.corrected_query, answer.results[0].name]).toEqual(['banana', 'Banana, raw']);
  });
});

describe('a number and a size', () => {
  it.each([
    // typed, the food, so many of its portions, or an amount for every food
    ['2 eggs', 'Egg, whole, raw', 2, undefined, undefined],
    ['1 large egg', 'Egg, whole, raw', 1, undefined, undefined],
    ['small egg', 'Egg, whole, raw', undefined, 38, 'g'],
    ['2 bananas', 'Banana, raw', 2, undefined, undefined],
    ['1 medium banana', 'Banana, raw', 1, undefined, undefined],
    ['2 large bananas', 'Banana, raw', undefined, 272, 'g'],
    ['1/2 avocado', 'Avocado, raw', 0.5, undefined, undefined],
    ['6 grapes', 'Grapes, raw', undefined, 29.4, 'g'],
    ['2 croissants', 'Croissants, butter', 4, undefined, undefined],
    ['oysters 6 pieces', 'Mollusks, oyster, eastern, wild, raw', 1, undefined, undefined],
    // A whole one is no slice of it.
    ['1 pizza', 'Fast Food, Pizza Chain, 14" pizza, cheese', 8, undefined, undefined],
    ['1/2 pizza', 'Fast Food, Pizza Chain, 14" pizza, cheese', 4, undefined, undefined],
    ['2 pizzas', 'Fast Food, Pizza Chain, 14" pizza, cheese', 16, undefined, undefined],
    ['1 pepperoni pizza', 'Fast Food, Pizza Chain, 14" pizza, pepperoni', 8, undefined, undefined],
    ['pizza 2 pieces', 'Fast Food, Pizza Chain, 14" pizza, cheese', 2, undefined, undefined],
    ['2 pieces of cheese pizza', 'Fast Food, Pizza Chain, 14" pizza', 2, undefined, undefined],
    ['2 slices of pizza', 'Fast Food, Pizza Chain, 14" pizza, cheese', undefined, 2, 'slice'],
    // One cake or pie is a slice of it, unless a part of it or the whole one is typed.
    ['1 cheesecake', 'Cake, cheesecake', undefined, 125, 'g'],
    ['2 cheesecakes', 'Cake, cheesecake', 8.75, undefined, undefined],
    ['1 1/2 bananas', 'Banana, raw', 1.5, undefined, undefined],
    ['1 whole avocado', 'Avocado, raw', 1, undefined, undefined],
    [
      '1 whole chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      7,
      undefined,
      undefined,
    ],
    // Half a rotisserie chicken is 299 g of a whole roasted one, and one piece of it a thigh.
    [
      'half a rotisserie chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      3.5,
      undefined,
      undefined,
    ],
    [
      '1/2 rotisserie chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      3.5,
      undefined,
      undefined,
    ],
    [
      '1 rotisserie chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      7,
      undefined,
      undefined,
    ],
    [
      'whole rotisserie chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      7,
      undefined,
      undefined,
    ],
    [
      '2 pieces of rotisserie chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      undefined,
      178,
      'g',
    ],
    [
      'rotisserie chicken',
      'Chicken, broilers or fryers, rotisserie, original seasoning, breast, meat and skin',
      undefined,
      undefined,
      undefined,
    ],
    ['1/2 cheesecake', 'Cake, cheesecake', 8.5, undefined, undefined],
    ['whole cheesecake', 'Cake, cheesecake', 17, undefined, undefined],
    ['1 apple pie', 'Pie, apple', undefined, 125, 'g'],
    ['pie', 'Pie, apple', 4.4, undefined, undefined],
    ['pumpkin pie', 'Pie, pumpkin', 4.68, undefined, undefined],
    ['pecan pie', 'Pie, pecan', 4.68, undefined, undefined],
    ['1 cherry pie', 'Pie, cherry', undefined, 125, 'g'],
    ['1 pound cake', 'Cake, pound', 1, undefined, undefined],
    ['a pound cake', 'Cake, pound', 1, undefined, undefined],
    ['2 pound cakes', 'Cake, pound', 2, undefined, undefined],
    ['1 lb pound cake', 'Cake, pound', undefined, 16, 'oz'],
    ['whole pumpkin pie', 'Pie, pumpkin', 35, undefined, undefined],
    ['1 whole apple pie', 'Pie, apple', 35.25, undefined, undefined],
    ['1 cake', 'Cake, yellow', 1, undefined, undefined],
    ['whole cake', 'Cake, yellow', 12, undefined, undefined],
    ['whole pizza', 'Fast Food, Pizza Chain, 14" pizza, cheese', 8, undefined, undefined],
    // A half and a quarter of a chicken are no part of one breast.
    [
      '1/2 chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      3.5,
      undefined,
      undefined,
    ],
    [
      '1/4 chicken',
      'Chicken, broilers or fryers, meat and skin, cooked',
      1.75,
      undefined,
      undefined,
    ],
    ['1/2 chicken breast', 'Chicken breast, cooked', 0.5, undefined, undefined],
    // A one, a plural and a part are counts, also where a number names the kind.
    ['1 milk', 'Milk, whole', 1, undefined, undefined],
    ['2 milks', 'Milk, whole', 2, undefined, undefined],
    ['1 yogurt', 'Yogurt, plain, whole milk', 1, undefined, undefined],
    ['2 greek yogurts', 'Greek yogurt, plain, nonfat', 2, undefined, undefined],
    ['1 chocolate milk', 'Milk, chocolate', 1, undefined, undefined],
    ['1 cheese pizza', 'Fast Food, Pizza Chain, 14" pizza, cheese', 8, undefined, undefined],
    ['2 cheese pizzas', 'Fast Food, Pizza Chain, 14" pizza, cheese', 16, undefined, undefined],
    ['1/2 apple pie', 'Pie, apple', 17.5, undefined, undefined],
    ['1 watermelon', 'Watermelon, raw', 29.25, undefined, undefined],
    ['1 pineapple', 'Pineapple, raw', 5.5, undefined, undefined],
    ['1 orange chicken', 'Restaurant, Chinese, orange chicken', 1, undefined, undefined],
    // A number counts the row's own portion where that is one of it.
    ['2 chicken breasts', 'Chicken breast, cooked', 2, undefined, undefined],
    ['2 steaks', 'Beef, top sirloin, steak', 2, undefined, undefined],
    ['2 coffees', 'Beverages, coffee, brewed', 2, undefined, undefined],
    ['2 hash browns', "McDONALD'S, Hash Brown", 2, undefined, undefined],
    ['hash browns', 'Potatoes, hash brown', undefined, undefined, undefined],
    ['2 potatoes', 'Potatoes, baked, flesh and skin', undefined, 346, 'g'],
    ['85 dark chocolate', 'Dark chocolate, 70-85% cacao', undefined, undefined, undefined],
    ['4 flour tortillas', 'Tortillas, ready-to-bake or -fry, flour', 4, undefined, undefined],
    // Weighed before cooking, as the label counts it.
    ['2 oz pasta', 'Pasta, dry', undefined, 2, 'oz'],
    ['56 g spaghetti', 'Pasta, dry', undefined, 56, 'g'],
    ['2 oz egg noodles', 'Noodles, egg, dry', undefined, 2, 'oz'],
    ['40 g oatmeal', 'Oats, rolled, dry', undefined, 40, 'g'],
    ['100 g porridge', 'Oats, rolled, dry', undefined, 100, 'g'],
    // More than a dry portion is the cooked bowl.
    ['300 g oatmeal', 'Cereals, oats', undefined, 300, 'g'],
    ['200 g porridge', 'Cereals, oats', undefined, 200, 'g'],
    ['8 oz oatmeal', 'Cereals, oats', undefined, 8, 'oz'],
    ['cooked oatmeal', 'Cereals, oats', undefined, undefined, undefined],
    ['50 g cooked oatmeal', 'Cereals, oats', undefined, 50, 'g'],
    // Pounds and kilos.
    ['1/2 lb ground beef', 'Ground beef, 80/20, raw', undefined, 8, 'oz'],
    ['1 pound of ground beef', 'Ground beef, 80/20, raw', undefined, 16, 'oz'],
    ['1 1/2 lbs chicken breast', 'Chicken breast, raw', undefined, 24, 'oz'],
    ['0.5 kg rice', 'Rice, white, long-grain, cooked', undefined, 500, 'g'],
    ['1 cup pasta', 'Pasta, cooked', undefined, 1, 'cup'],
    ['8 oz chicken breast', 'Chicken breast, raw', undefined, 8, 'oz'],
    ['8 oz grilled chicken breast', 'Chicken breast, cooked', undefined, 8, 'oz'],
    ['4 oz ground turkey', 'Turkey, Ground, raw', undefined, 4, 'oz'],
    ['4 oz ground beef', 'Ground beef, 80/20, raw', undefined, 4, 'oz'],
    ['200 g tilapia', 'Fish, tilapia, raw', undefined, 200, 'g'],
    ['200 g rice', 'Rice, white, long-grain, cooked', undefined, 200, 'g'],
    ['2 cups of milk', 'Milk, whole', undefined, 2, 'cup'],
    ['6 pieces of oysters', 'Mollusks, oyster, eastern, wild, raw', 1, undefined, undefined],
    ['meatballs 6 pieces', 'Meatballs, frozen, Italian style', undefined, 112, 'g'],
    ['2 slices of ham', 'Ham, sliced, regular (approximately 11% fat)', 1, undefined, undefined],
    ['2 slices of bread', 'Bread, white', undefined, 2, 'slice'],
    // A slice of turkey is a slice of the sliced breast, 17 kcal, and not three ounces of a roasted one.
    ['slice of turkey', 'Turkey breast, sliced, prepackaged', 1, undefined, undefined],
    ['3 slices of turkey', 'Turkey breast, sliced, prepackaged', 3, undefined, undefined],
    ['2 cups of rice', 'Rice, white, long-grain, cooked', undefined, 2, 'cup'],
    [
      '6oz steak',
      'Beef, top sirloin, steak, separable lean and fat, trimmed to 1/8" fat, all grades, raw',
      undefined,
      6,
      'oz',
    ],
    ['2 rice', 'Rice, white, long-grain, cooked', undefined, undefined, undefined],
    // SEARCH-2
    ['a dozen eggs', 'Egg, whole, raw', 12, undefined, undefined],
    ['dozen eggs', 'Egg, whole, raw', 12, undefined, undefined],
    ['half a dozen eggs', 'Egg, whole, raw', 6, undefined, undefined],
    ['eggs 2 dozen', 'Egg, whole, raw', 24, undefined, undefined],
    ['a couple of eggs', 'Egg, whole, raw', 2, undefined, undefined],
    ['3 egg omelette', 'Egg, whole, cooked, omelet', 12.25, undefined, undefined],
    ['2 sticks of butter', 'Butter, salted', 16.25, undefined, undefined],
    ['a pat of butter', 'Butter, salted', undefined, 5, 'g'],
    [
      '6 piece fried chicken',
      'Fast Foods, Fried Chicken, Thigh, meat and skin',
      6,
      undefined,
      undefined,
    ],
    ['200g beans', 'Black beans, cooked', undefined, 200, 'g'],
    [
      '200g beef',
      'Beef, top sirloin, steak, separable lean and fat, trimmed to 1/8" fat, all grades, raw',
      undefined,
      200,
      'g',
    ],
    ['200g jasmine rice', 'Rice, white, long-grain, cooked', undefined, 200, 'g'],
    // SEARCH-3: on a plate or in a bowl it is cooked, also by weight; the word alone is weighed dry, as before.
    ['plate of spaghetti 250 g', 'Pasta, cooked, plain', undefined, 250, 'g'],
    ['bowl of pasta 200 g', 'Pasta, cooked, plain', undefined, 200, 'g'],
    ['serving of egg noodles 150 g', 'Noodles, egg, enriched, cooked', undefined, 150, 'g'],
    ['plate of couscous 200 g', 'Couscous, cooked', undefined, 200, 'g'],
    ['bowl of oatmeal 250 g', 'Cereals, oats', undefined, 250, 'g'],
    ['bowl of oatmeal 40 g', 'Oats, rolled, dry', undefined, 40, 'g'],
    ['bowl of oats 250 g', 'Cereals, oats', undefined, 250, 'g'],
    ['plate of lentils 200 g', 'Lentils, cooked', undefined, 200, 'g'],
    ['spaghetti 100 g', 'Pasta, dry', undefined, 100, 'g'],
    // Who writes dry, uncooked or raw gets the dry one.
    ['bowl of dry pasta 100 g', 'Pasta, dry', undefined, 100, 'g'],
    ['plate of spaghetti 100 g uncooked', 'Pasta, dry', undefined, 100, 'g'],
    ['100 g raw rice', 'Rice, white, long-grain, regular, raw', undefined, 100, 'g'],
    ['dry lentils 50 g', 'Lentils, raw', undefined, 50, 'g'],
    ['200 g cooked spaghetti', 'Pasta, cooked, plain', undefined, 200, 'g'],
    ['chicken breast 150 g cooked', 'Chicken breast, cooked, roasted', undefined, 150, 'g'],
  ])('"%s": %s, portions %s, amount %s %s', async (typed, name, portions, quantity, unit) => {
    const answer = await search(typed);
    const [first] = answer.results;
    expect(first.name.slice(0, name.length)).toBe(name);
    expect([first.typed_servings, answer.parsed_quantity, answer.parsed_unit]).toEqual([
      portions,
      quantity,
      unit,
    ]);
    const counted = answer.results.slice(1).filter((r) => r.typed_servings !== undefined);
    expect(counted.filter((r) => !/slice|piece/i.test(r.serving_description))).toEqual([]);
  });

  it.each([
    ['steak 8oz', '8 oz steak'],
    ['chicken 200g', '200 g chicken'],
    ['eggs 2', '2 eggs'],
    ['rice 1 cup', '1 cup rice'],
    ['ground beef 1/2 lb', '1/2 lb ground beef'],
    ['peanut butter 2 tbsp', '2 tbsp peanut butter'],
    ['bread 2 slices', '2 slices bread'],
    ['two eggs', '2 eggs'],
    ['one large egg', '1 large egg'],
    ['a banana', '1 banana'],
    ['half a banana', '1/2 banana'],
    ['half an avocado', '1/2 avocado'],
    ['half a cup of rice', '1/2 cup of rice'],
    ['two slices of bread', '2 slices of bread'],
    ['half a pound of ground beef', '1/2 lb of ground beef'],
    ['quarter chicken', '1/4 chicken'],
    ['half cheesecake', '1/2 cheesecake'],
    ['whole chicken', '1 whole chicken'],
    // SEARCH-2: "a couple" in front of a measure is the figure 2.
    ['a couple slices of bread', '2 slices of bread'],
    ['a couple of slices of pizza', '2 slices of pizza'],
    ['a couple pieces of toast', '2 pieces of toast'],
    ['a couple glasses of milk', '2 glasses of milk'],
    ['couple cans of tuna', '2 cans of tuna'],
    ['a couple cups of rice', '2 cups of rice'],
    ['a couple dozen eggs', '2 dozen eggs'],
    // SEARCH-2: a weight or a cup beside a served food is its amount.
    ['bowl of rice 200 g', '200 g rice'],
    ['serving of chicken breast 150g', '150 g chicken breast'],
    ['can of corn 100g', '100 g corn'],
    ['bowl of oatmeal 1 cup', '1 cup oatmeal'],
    ['glass of milk 8 oz', '8 oz milk'],
    // SEARCH-3: and so many packages of that size are both.
    ['2 cans of tuna 5 oz', '10 oz tuna'],
    ['2 cans of tuna 5 oz each', '10 oz tuna'],
    ['2 x 5 oz cans of tuna', '10 oz tuna'],
    ['two 12 oz cans of beer', '24 oz beer'],
    ['3 glasses of milk 8 oz', '24 oz milk'],
    ['2 bottles of beer 12 oz', '24 oz beer'],
    ['1 can of tuna 5 oz', '5 oz tuna'],
    ['slice of pizza', '1 slice of pizza'],
    ['cup of rice', '1 cup of rice'],
    ['1 lb 8 oz ground beef', '24 oz ground beef'],
    ['ground beef 1 lb 8 oz', '24 oz ground beef'],
    ['half and half 2 tbsp', '2 tbsp half and half'],
    ['2% milk 1 cup', '1 cup 2% milk'],
  ])('"%s" answers as "%s"', async (typed, same) => {
    const { query: _typed, ...answer } = await search(typed);
    const { query: _same, ...expected } = await search(same);
    expect(lookups).toHaveBeenCalledTimes(2);
    expect(answer).toEqual(expected);
  });

  it.each([
    // One is an amount too: without it a food logged before opens with its last portion.
    ['a glass of milk', 'Milk, whole', 1],
    ['1 glass of milk', 'Milk, whole', 1],
    ['glass of orange juice', 'Orange juice', 1],
    ['2 glasses of milk', 'Milk, whole', 2],
    ['half a glass of milk', 'Milk, whole', 0.5],
    ['tuna 1 can', 'Tuna, canned in water, drained', 1],
    ['2 cans tuna', 'Tuna, canned in water, drained', 2],
    ['can of black beans', 'Black beans, cooked', 1],
    ['two bowls of oatmeal', 'Cereals, oats', 2],
    // A can of beer is twelve of the ounces USDA lists.
    ['2 cans of beer', 'Alcoholic beverage, beer', 24],
    ['1 can ginger ale', 'Beverages, carbonated, ginger ale', 12],
  ])('SEARCH-2: what a food is served in is no word of its name: "%s"', async (typed, name, n) => {
    const { results, parsed_quantity, parsed_unit } = await search(typed);
    expect(results[0].name.slice(0, name.length)).toBe(name);
    expect([results[0].typed_servings, parsed_quantity, parsed_unit]).toEqual([
      n,
      undefined,
      undefined,
    ]);
    // The next food, when it is picked, is as many portions.
    if (n && results[1]) expect(results[1].typed_servings).toBe(n === 24 ? 2 : n);
  });

  it.each([
    // Five fluid ounces are a glass, and a bottle holds five of them.
    ['chardonnay', 'Alcoholic beverage, wine, table, white, Chardonnay', 84, 5],
    ['glass of chardonnay', 'Alcoholic beverage, wine, table, white, Chardonnay', 84, 5],
    ['merlot', 'Alcoholic Beverage, wine, table, red, Merlot', 83, 5],
    ['pinot noir', 'Alcoholic Beverage, wine, table, red, Pinot Noir', 82, 5],
    ['cabernet', 'Alcoholic Beverage, wine, table, red, Cabernet Sauvignon', 83, 5],
    ['sauvignon blanc', 'Alcoholic beverage, wine, table, white, Sauvignon Blanc', 81, 5],
    ['riesling', 'Alcoholic beverage, wine, table, white, Riesling', 80, 5],
    ['rosé', 'Alcoholic beverages, wine, rose', 83, 5],
    ['2 glasses of red wine', 'Alcoholic beverage, wine, table, red', 85, 10],
    ['glass of wine', 'Alcoholic beverage, wine, table, all', 83, 1],
    ['bottle of wine', 'Alcoholic beverage, wine, table, all', 83, 5],
    // USDA has no row of a sparkling one: the plain white.
    ['glass of prosecco', 'Alcoholic beverage, wine, table, white', 82, 5],
    ['champagne', 'Alcoholic beverage, wine, table, white', 82, 5],
    // Who asks for none gets none.
    ['glass of alcohol free wine', 'Beverages, Wine, non-alcoholic', 6, 5],
    ['alcohol-free prosecco', 'Beverages, Wine, non-alcoholic', 6, 5],
    ['non-alcoholic beer', 'Malt beverage, includes non-alcoholic beer', 37, 12],
  ])('SEARCH-3: wine by its kind is ordinary wine: "%s"', async (typed, name, kcal, portions) => {
    const [first] = (await search(typed)).results;
    expect([first.name.slice(0, name.length), first.calories]).toEqual([name, kcal]);
    expect(first.typed_servings).toBeCloseTo(portions, 1);
  });

  it.each([
    // A dried meat or fish has a row of its own, and is not the fresh raw one.
    'dried beef',
    '2 oz dried beef',
    'dried cod 100 g',
    'dried turkey',
    'dry sausage',
    // Nobody knows what so many raw ones weigh.
    '6 raw chicken wings',
    '3 raw pork chops',
    '6 pieces raw chicken wings',
    // A maker of dips.
    'cava',
  ])('SEARCH-3: "%s" is left to the word search', (typed) => {
    const parsed = parseFoodQuery(amountInFront(typed) ?? typed);
    expect(plainFood(parsed.foodName, parsed)).toBeNull();
  });

  it.each(['oats 1/2 cup cooked', 'oats 50 g cooked', 'oatmeal 50 g cooked'])(
    'SEARCH-3: "%s" is the cooked one',
    async (typed) => {
      expect((await search(typed)).results[0].name).toMatch(/^Cereals, oats/);
    },
  );

  it('SEARCH-3: and with its ounces', async () => {
    const { results, parsed_quantity, parsed_unit } = await search('glass of chardonnay, 5 oz');
    expect([results[0].name, parsed_quantity, parsed_unit]).toEqual([
      'Alcoholic beverage, wine, table, white, Chardonnay',
      5,
      'oz',
    ]);
  });

  it('SEARCH-3: two bottles of a size count both where the package is named like that', async () => {
    const packed = ['Bottle of Powerade, fruit punch'];
    const { results, parsed_quantity } = await search('2 bottles of powerade 20 oz', { packed });
    expect([results[0].name, parsed_quantity]).toEqual([packed[0], 40]);
    // Where the size is in its name it is two of them.
    const named = ['Bottle of Powerade, 20 oz'];
    const sized = await search('2 bottles of powerade 20 oz', { packed: named });
    expect([sized.results[0].typed_servings, sized.parsed_quantity]).toEqual([2, undefined]);
  });

  it("SEARCH-2: a member's own food keeps the name it has", async () => {
    const { results } = await search('bowl of chili', { own: ['Bowl of chili'], status: 200 });
    expect([results[0].name, results[0].typed_servings]).toEqual(['Bowl of chili', undefined]);
  });

  it.each([
    // Without its bowl this is the raw shoot of pokeberry.
    ['bowl of poke', 'Bowl of poke, tofu', 1],
    ['2 bowls of poke', 'Bowl of poke, tofu', 2],
    ['bottle of powerade', 'Bottle of Powerade, fruit punch', 1],
    ['a can of chili beans', 'Can of chili beans', 1],
    // An everyday food is the plain one all the same.
    ['bowl of rice', 'Rice, white, long-grain, cooked', 1],
  ])('SEARCH-2: a package that is named like that comes first: "%s"', async (typed, name, n) => {
    const packed = ['Bowl of poke, tofu', 'Bottle of Powerade, fruit punch', 'Can of chili beans'];
    const { results, query } = await search(typed, { packed: [...packed, 'Rice bowl of beef'] });
    expect([results[0].name, results[0].typed_servings, query]).toEqual([name, n, typed]);
  });

  it('SEARCH-2: and the food alone is searched when there is no such package', async () => {
    const { results } = await search('bowl of poke', { status: 200 });
    expect([results[0].name.slice(0, 9), results[0].typed_servings]).toEqual(['Pokeberry', 1]);
  });

  it('a count of slices holds for each food that is counted by the slice', async () => {
    const { results } = await search('5 slices of toast');
    const slices = results.filter((r) => /^1 slice/i.test(r.serving_description));
    expect(slices.length).toBeGreaterThan(0);
    expect(slices.map((r) => r.typed_servings)).toEqual(slices.map(() => 5));
  });

  it('a text that finds nothing is read once more with its amount in front', async () => {
    const answer = await search('buffalo top round steak 6 oz', { status: 200 });
    expect(answer.results[0].name).toMatch(/^Buffalo/);
    expect([answer.parsed_quantity, answer.parsed_unit, answer.query]).toEqual([
      6,
      'oz',
      'buffalo top round steak 6 oz',
    ]);
    // "seven grain bread" and "one bar": a number without a unit is no amount of any other food.
    expect((await search('seven buffalo top round steak', { status: 200 })).results).toEqual([]);
    // The size of a pack is no amount of it, and neither are the grams of protein of a bar.
    for (const [typed, amount] of [
      ['buffalo top round steak 20g', 20],
      ['buffalo top round steak 44 oz', 44],
      ['buffalo top round steak 3 lb', undefined],
    ] as const) {
      const { results, parsed_quantity } = await search(typed, { status: 200 });
      expect([results[0].name, parsed_quantity]).toEqual([answer.results[0].name, amount]);
    }
    const bar = await search('formulated bar 20g', { status: 200 });
    expect([bar.results.length > 0, bar.parsed_quantity]).toEqual([true, undefined]);
  }, 30_000);

  it.each([
    ['a powder', 'protein powder 45g', [], 'Whey protein powder', 45],
    ['a bar whose row has no serving', 'kind bar 40g', ['Kind bar'], 'Kind bar', 40],
    ['a whey without a serving', 'gold whey 24g', ['Gold whey'], 'Gold whey', 24],
  ])('few grams are the amount of %s: "%s"', async (_what, typed, own, name, grams) => {
    const answer = await search(typed, { status: 200, own });
    expect([answer.results[0].name, answer.parsed_quantity, answer.parsed_unit]).toEqual([
      name,
      grams,
      'g',
    ]);
  });

  it.each([
    ['perfect bar 17g', 'Perfect bar'],
    ['whey protein bar 20g', 'Whey protein bar'],
    ['ensure shake 16g', 'Ensure shake'],
    ['core power shake 42g', 'Core Power shake'],
    ['protein drink 42g', 'Protein drink'],
    ['protein smoothie 32g', 'Protein smoothie'],
  ])('the grams of protein of a bar or a shake are not its weight: "%s"', async (typed, name) => {
    const answer = await search(typed, { status: 200, own: [name] });
    expect([answer.results[0].name, answer.parsed_quantity]).toEqual([name, undefined]);
  });

  it('two amounts and no food come to an end', async () => {
    const typed = ['177g 223g', '3 oz 85g', '4 oz 113g', '1 cup 240 g', '391 g 214 g'];
    for (let i = 0; i < 40; i += 1)
      typed.push(`${60 + ((i * 137) % 540)}g ${60 + ((i * 211) % 540)}g`);
    for (const text of typed) expect((await search(text, { status: 200 })).query).toBe(text);
  }, 30_000);

  it('a word alone opens with one of it where the row is listed by another measure', async () => {
    const answer = await search('croissant');
    expect([answer.results[0].serving_description, answer.results[0].typed_servings]).toEqual([
      '1 oz',
      2,
    ]);
    expect((await search('kiwi')).results[0].typed_servings).toBe(0.38);
    expect((await search('banana')).results[0].typed_servings).toBeUndefined();
  });

  it('and with the last portion when the member logged it before', async () => {
    const logged = ['usda 174987'];
    expect((await search('croissant', { logged })).results[0].typed_servings).toBeUndefined();
    expect((await search('3 croissants', { logged })).results[0].typed_servings).toBe(6);
  });
});

describe('what stays as it was', () => {
  it.each([
    'rice pudding',
    'egg sandwich',
    'steak sauce',
    'whole foods bread',
    '365 bread',
    'kirkland eggs',
    'trader joes bananas',
    '80/20 ground beef',
    '100 calorie bread',
    'large rice',
    '0 eggs',
    // The number names the kind.
    ...[
      '96 ground beef',
      '80 ground beef',
      '93 ground turkey',
      '99 ground turkey',
      '98 ground chicken',
    ],
    ...['4 oz 96 ground beef', '4 cheese pizza', '4 cheese', '2 milk', 'milk 2', 'ground beef 93'],
    ...['2 cottage cheese', '2 yogurt', '5 greek yogurt', '2 half and half'],
    ...['12 bread', 'hamburger 80', '97 ham', '99 turkey', '80 hamburger', '98 chicken breast'],
    // Or inches.
    ...[
      '12 pizza',
      '14 pizza',
      '16 inch pizza',
      '14 cheese pizza',
      '14 pepperoni pizza',
      '5 pizza',
    ],
    ...['8 tortilla', '10 flour tortilla'],
    ...['two good yogurt', 'one bar', 'five guys fries', 'milk 2%', 'whole almonds'],
    'big mac',
    'mcdonalds fries',
    'chick fil a nuggets',
    '7up',
  ])('"%s" is no everyday word alone', async (typed) => {
    const answer = await search(typed);
    expect(lookups).not.toHaveBeenCalled();
    expect(answer.results.some((r) => r.typed_servings !== undefined)).toBe(false);
  });

  it("the member's own food keeps place 1 for every word of the list", async () => {
    const lost: string[] = [];
    for (const [word] of words) {
      const own = [word[0].toUpperCase() + word.slice(1)];
      if (names(await search(word, { own }))[0] !== own[0]) lost.push(word);
    }
    expect(lost).toEqual([]);
  }, 120_000);

  it('their own other foods keep the place they had: only one of that very name goes ahead', async () => {
    const answer = await search('rice', { own: ['Rice with my sauce', 'rice'] });
    const old = await search('rice', { own: ['Rice with my sauce', 'rice'], change: () => null });
    expect(names(answer).slice(0, 2)).toEqual(['rice', 'Rice, white, long-grain, cooked']);
    expect(names(old)[0]).not.toBe('Rice with my sauce');
  });

  it.each([
    ['large eggs', 'Large eggs'],
    ['2 eggs', 'My 2 eggs and toast'],
    ['small apple', 'Small apple'],
    ['oysters 6 pieces', 'Oysters 6 pieces'],
  ])(
    '"%s": their own "%s" first, the plain food next, no amount for theirs',
    async (typed, own) => {
      const answer = await search(typed, { own: [own] });
      expect(names(answer)[0]).toBe(own);
      expect(answer.results[1].name).toBe(
        rowOf(plainFood(typed.replace(' 6 pieces', ''))!.row)!.name,
      );
      expect([answer.parsed_quantity, answer.results[0].typed_servings]).toEqual([
        undefined,
        undefined,
      ]);
    },
  );

  it.each([
    ['steak 8oz', 'Steak 8oz'],
    ['two eggs', 'Two eggs and toast'],
    ['half chicken', 'Half chicken'],
  ])('"%s": their own "%s" stays first, without an amount', async (typed, own) => {
    const answer = await search(typed, { own: [own] });
    expect([names(answer)[0], answer.results[0].typed_servings, answer.parsed_quantity]).toEqual([
      own,
      undefined,
      undefined,
    ]);
  });

  it('a row without calories never comes first, and without the row the answer is the old one', async () => {
    const old = await search('rice', { change: () => null });
    expect(names(old)[0]).not.toBe('Rice, white, long-grain, cooked');
    const zero = await search('rice', { change: (r) => ({ ...r, calories: 0 }) });
    expect(names(zero)).toEqual(names(old));
    const refused = await search('rice', {
      change: () => {
        throw new Error('refused');
      },
    });
    expect(names(refused)).toEqual(names(old));
  });

  it('the answer is no longer than asked for', async () => {
    const own = Array.from({ length: 9 }, (_, i) => `Rice ${i}`);
    expect((await search('rice', { own })).results.length).toBeLessThanOrEqual(20);
  });
});

// Review case: few grams behind a food that is not in the list are the amount, as they are in front of it.
describe('few grams behind any other food', () => {
  it.each([
    ['trail mix 30g', '30g trail mix'],
    ['macadamia nuts 30g', '30g macadamia nuts'],
    ['heavy cream 30g', '30g heavy cream'],
    ['cornstarch 10g', '10g cornstarch'],
    ['pumpkin seeds 40 g', '40 g pumpkin seeds'],
    ['shredded mozzarella 28g', '28g shredded mozzarella'],
    ['smoked salmon 50g', '50g smoked salmon'],
    ['caesar dressing 30g', '30g caesar dressing'],
  ])('"%s" opens with the amount of "%s"', async (typed, same) => {
    const [answer, expected] = [await search(typed), await search(same)];
    expect(expected.results.length).toBeGreaterThan(0);
    expect([answer.results[0].name, answer.parsed_quantity, answer.parsed_unit]).toEqual([
      expected.results[0].name,
      expected.parsed_quantity,
      expected.parsed_unit,
    ]);
  });
});
