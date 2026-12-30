/**
 * CHAIN-FOODS-BE: a search that names Chick-fil-A, Subway or Chipotle is answered from the chain's own menu
 * (prisma/data/chain-foods.jsonl), and a food of it is stored when somebody logs it. The part that needs a database is
 * test/rls/chain-foods-rls.spec.ts. Nothing here reaches the network: a search that asks an outside service is counted.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import {
  CHAIN_ID_PREFIX,
  chainAnswer,
  chainFoodRow,
  chainMenus,
  readChainFoods,
  storeChainFood,
} from '../src/food/chain-foods';
import { FoodService, type FoodSearchResponse } from '../src/food/food.service';
import { CHAIN_TAG, numbersCanBeTrue, storedFoodTruth } from '../src/food/food-truth';
import type { PrismaService } from '../src/prisma.service';
import { stub } from './utils/trial-fakes';

type Json = Record<string, unknown>;
const FILE = join(__dirname, '..', 'prisma', 'data', 'chain-foods.jsonl');
const lines = readFileSync(FILE, 'utf8')
  .split('\n')
  .filter(Boolean)
  .map((line) => JSON.parse(line) as Json);
const rows = lines.filter((line) => line.key);
const foods = [...chainMenus().foods.values()];
const names = (typed: string, many = 1) =>
  (chainAnswer(typed)?.foods ?? []).slice(0, many).map((f) => f.name);

describe('the file', () => {
  it('names its source and the day it was read for each chain', () => {
    const chains = lines.filter((line) => line.names);
    expect(chains.map((c) => c.chain)).toEqual(['Chick-fil-A', 'Subway', 'Chipotle']);
    for (const c of chains) {
      expect(String(c.source)).toMatch(/^https:\/\//);
      expect(String(c.read_on)).toMatch(/^\d{4}-\d{2}-\d{2}$/);
    }
  });

  it('gives every row one key, and every food of the search a name that starts with its chain', () => {
    const keys = rows.map((r) => String(r.key));
    expect(new Set(keys).size).toBe(keys.length);
    expect(foods.length).toBeGreaterThan(500);
    for (const f of foods) {
      expect(f.key).toMatch(/^[a-z0-9-]+$/);
      expect((CHAIN_ID_PREFIX + f.key).length).toBeLessThanOrEqual(128);
      expect([f.key, f.name.startsWith(f.chain)]).toEqual([f.key, true]);
    }
    expect(new Set(foods.map((f) => f.name)).size).toBe(foods.length);
  });

  it('leaves out a number the chain does not give: no row holds null or an empty text', () => {
    for (const r of rows) {
      expect([r.key, Object.values(r).filter((v) => v === null || v === '')]).toEqual([r.key, []]);
      const given = [r.kcal, r.protein_g, r.carbs_g, r.fat_g];
      if (r.name) expect([r.key, given.every((n) => Number(n) >= 0)]).toEqual([r.key, true]);
    }
    const without = foods.filter((f) => f.fiber_g === undefined);
    expect(without.length).toBeGreaterThan(0);
    for (const f of without) expect([f.key, chainFoodRow(f).fiber_g]).toEqual([f.key, null]);
  });

  it('holds only numbers a food can have, and every food can be read back after it was logged', () => {
    for (const f of foods) {
      const row = { ...chainFoodRow(f), created_by_user_id: null, barcode: null };
      expect([f.key, numbersCanBeTrue(row), storedFoodTruth(row, 'data:basic')]).toEqual([
        f.key,
        true,
        'ok',
      ]);
    }
  });

  it("lets a portion nobody weighed pass 900 kcal only for a chain's food", () => {
    const burrito = foods.filter((f) => !f.grams && f.kcal > 940)[0];
    const row = { ...chainFoodRow(burrito), created_by_user_id: null, barcode: null };
    expect(storedFoodTruth(row, 'data:basic')).toBe('ok');
    expect(storedFoodTruth({ ...row, tags: [] }, 'data:basic')).toBe('held');
  });

  // The portion is part of the id of a stored food, so it says from the start what the numbers are for.
  it.each([
    ['chipotle-fan-favorite-chicken-bowl', '1 bowl with white rice, black beans, tomato salsa'],
    [
      'chipotle-high-protein-taco',
      '1 taco with chicken, flour tortilla, fajita veggies, tomato salsa, cheese, lettuce',
    ],
    ['chipotle-chips-queso-blanco-regular', '8 oz'],
    ['chipotle-chips-queso-blanco-large', '14 oz'],
  ])('%s: the portion is "%s"', (key, portion) => {
    expect(foods.find((f) => f.key === key)?.portion).toBe(portion);
  });

  it('is refused when two rows share a key or a row names no chain', () => {
    const chain = JSON.stringify({ chain: 'Subway', names: ['subway'], same: {} });
    const row = (name: string) => JSON.stringify({ key: 'one', name, dish: 'One' });
    expect(() => readChainFoods([chain, row('Subway One'), row('Subway Two')].join('\n'))).toThrow(
      'line 3: two rows have the key one',
    );
    expect(() => readChainFoods([chain, row('One')].join('\n'))).toThrow('line 2: one names no');
    expect(() => readChainFoods(chain)).toThrow('a chain has no food');
  });

  it.each([
    ['is empty', () => '', 'a chain has no food'],
    ['holds a line "null"', (text: string) => text.replace('\n', '\nnull\n'), 'line 2: '],
    ['starts with a byte-order mark', (text: string) => `\uFEFF${text}`, 'line 1: '],
  ])('never stops a search when it %s: one line in the log, empty menus', (_how, broken, says) => {
    const fs = jest.requireActual<typeof import('node:fs')>('fs');
    const read = jest
      .spyOn(fs, 'readFileSync')
      .mockReturnValue(broken(lines.map((l) => JSON.stringify(l)).join('\n')));
    let answers: unknown[] = [];
    let logged: string[] = [];
    jest.isolateModules(() => {
      const { Logger } = jest.requireActual<typeof import('@nestjs/common')>('@nestjs/common');
      const error = jest.spyOn(Logger.prototype, 'error').mockImplementation();
      const again =
        jest.requireActual<typeof import('../src/food/chain-foods')>('../src/food/chain-foods');
      read.mockClear();
      answers = ['subway tuna', 'chipotle', 'nuggets'].map((typed) => again.chainAnswer(typed));
      logged = error.mock.calls.map((c) => String(c[0]));
    });
    const reads = read.mock.calls.length;
    read.mockRestore();
    expect([answers, reads]).toEqual([[null, null, null], 1]);
    expect(logged).toEqual([expect.stringContaining('prisma/data/chain-foods.jsonl')]);
    expect(logged[0]).toContain(says);
  });
});

describe('the food a typed text means', () => {
  it.each([
    ['chick fil a nuggets', 'Chick-fil-A Nuggets, 8 count', 250],
    ['chick fil a sandwich', 'Chick-fil-A Chicken Sandwich', 420],
    ['chick fil a sauce', 'Chick-fil-A Sauce', 140],
    ['chick fil a waffle fries', 'Chick-fil-A Waffle Potato Fries, medium', 420],
    ['chick fil a hashbrowns', 'Chick-fil-A Hash Browns, small', 270],
    ['subway turkey sub', 'Subway Oven-Roasted Turkey Sub, 6 inch', 470],
    ['subway footlong italian', 'Subway Italian B.M.T. Sub, footlong', 1180],
    ['subway italian bmt', 'Subway Italian B.M.T. Sub, 6 inch', 590],
    ['subway veggie delite', 'Subway Veggie Delite Sub, 6 inch', 310],
    ['turkey sub from subway', 'Subway Oven-Roasted Turkey Sub, 6 inch', 470],
    ['chipotle chicken bowl', 'Chipotle Fan Favorite Chicken Bowl', 550],
    ['chicken bowl chipotle', 'Chipotle Fan Favorite Chicken Bowl', 550],
    ['chipotle chicken', 'Chipotle Chicken, 4 oz', 180],
    ['chipotle chips and guac', 'Chipotle Chips & Guacamole, regular', 770],
  ])('"%s" finds %s, %d kcal, first', (typed, name, kcal) => {
    const first = chainAnswer(typed)?.foods[0];
    expect([first?.name, first?.kcal]).toEqual([name, kcal]);
    expect(chainAnswer(typed)?.corrected).toBeUndefined();
  });

  // "without X" is one word: a food without it answers only a text that says so, and such a text gets nothing else.
  it.each([
    ['chick fil a deluxe without cheese', 'Chick-fil-A Deluxe Sandwich without cheese'],
    ['chick fil a sandwich without cheese', 'Chick-fil-A Deluxe Sandwich without cheese'],
    ['chick fil a deluxe no cheese', 'Chick-fil-A Deluxe Sandwich without cheese'],
    ['chick fil a deluxe w/o cheese', 'Chick-fil-A Deluxe Sandwich without cheese'],
    ['chick fil a deluxe without che', 'Chick-fil-A Deluxe Sandwich without cheese'],
    ['chick fil a cobb salad no chicken', 'Chick-fil-A Cobb Salad without chicken'],
    [
      'chick fil a breakfast burrito with sausage no hashbrowns',
      'Chick-fil-A Hash Brown Scramble Burrito with Sausage, no hash browns',
    ],
    ['chick fil a biscuit without egg', null],
    ['chick fil a nuggets no sauce', null],
    ['subway chicken bacon ranch without bacon', null],
    ['subway without cheese', null],
    ['subway wrap without bread', null],
  ])('"%s" finds %s', (typed, name) => {
    const found = chainAnswer(typed)?.foods.map((f) => f.name) ?? [];
    expect(found[0] ?? null).toBe(name);
    expect(found.filter((n) => !/without|, no /.test(n))).toEqual([]);
  });

  it('shows no food "without" to a text that does not say so', () => {
    for (const typed of ['chick fil a deluxe', 'chick fil a cobb salad with chicken', 'cfa salad'])
      expect([typed, names(typed, 300).filter((n) => /without|, no /.test(n))]).toEqual([
        typed,
        [],
      ]);
  });

  it.each([
    ['chick fil a cobb salad with chicken', 'Chick-fil-A Cobb Salad with Nuggets'],
    ['chick fil a spicy chicken salad', /^Chick-fil-A Spicy Southwest Salad with /],
    ['subway cheesesteak', 'Subway Steak Philly Sub, 6 inch'],
    ['subway footlong cheesesteak', 'Subway Steak Philly Sub, footlong'],
    ['subway ham and cheese', 'Subway Black Forest Ham Sub, 6 inch'],
    // A word typed whole before one half typed (a milkshake), and the dish typed by its name before any other.
    ['chick fil a chocolate milk', 'Chick-fil-A 1% Chocolate Milk'],
    ['subway black forest ham wrap', 'Subway Black Forest Ham Wrap'],
    ['chipotle steak', 'Chipotle Steak, 4 oz'],
    ['chipotle serrano steak bowl', 'Chipotle Smoked Serrano Steak Burrito Bowl'],
    ['chipotle burrito', 'Chipotle Smoked Brisket Burrito'],
    ['chipotle salad', 'Chipotle Fan Favorite Steak Salad'],
    ['chipotle quesadilla', 'Chipotle Smoked Brisket Fajita Quesadilla'],
    ['chipotle guac', 'Chipotle Guacamole, side'],
    ['chipotle honey chicken', 'Chipotle Honey Chicken, 4 oz'],
  ])('"%s" finds %s first', (typed, name) =>
    expect(names(typed)[0]).toEqual(typeof name === 'string' ? name : expect.stringMatching(name)),
  );

  it('keeps the sizes of a dish together, the one the chain sells as normal first', () => {
    expect(names('chick fil a nuggets', 3)).toEqual([
      'Chick-fil-A Nuggets, 8 count',
      'Chick-fil-A Nuggets, 12 count',
      'Chick-fil-A Nuggets, 30 count',
    ]);
    expect(names('subway turkey', 2)).toEqual([
      'Subway Oven-Roasted Turkey Sub, 6 inch',
      'Subway Oven-Roasted Turkey Sub, footlong',
    ]);
    expect(names('chick fil a fries', 3).map((n) => n.split(', ')[1])).toEqual([
      'medium',
      'small',
      'large',
    ]);
  });

  it.each([
    ['chick fil a nuggets 12 count', 'Chick-fil-A Nuggets, 12 count', true],
    ['8 piece chick fil a nuggets', 'Chick-fil-A Nuggets, 8 count', true],
    ['chick fil a large fries', 'Chick-fil-A Waffle Potato Fries, large', false],
    ['subway 12 inch turkey', 'Subway Oven-Roasted Turkey Sub, footlong', false],
    ['subway italian bmt 12', 'Subway Italian B.M.T. Sub, footlong', false],
    ['6" subway tuna', 'Subway Tuna Sub, 6 inch', true],
    ['subway foot long tuna', 'Subway Tuna Sub, footlong', false],
    ['subway 5 meat italian', 'Subway 5 Meat Italian Sub, 6 inch', false],
    ['2 chick fil a chicken biscuit', 'Chick-fil-A Chicken Biscuit', false],
    // A size nobody sells: the normal one, never a wrong one.
    ['chick fil a 4 oz strips', 'Chick-fil-A Chick-n-Strips, 3 count', false],
  ])('"%s" gives the typed size: %s', (typed, name, sized) => {
    const answer = chainAnswer(typed);
    expect([answer?.foods[0].name, answer?.sized]).toEqual([name, sized]);
  });

  it.each([
    ['chik fil a sandwich', 'chick fil a sandwich', 'Chick-fil-A Chicken Sandwich'],
    [
      'chick fil a wafle fries',
      'chick fil a waffle fries',
      'Chick-fil-A Waffle Potato Fries, medium',
    ],
    ['subway turky sub', 'subway turkey sub', 'Subway Oven-Roasted Turkey Sub, 6 inch'],
    ['subway itallian bmt', 'subway italian bmt', 'Subway Italian B.M.T. Sub, 6 inch'],
    ['chipolte chicken bowl', 'chipotle chicken bowl', 'Chipotle Fan Favorite Chicken Bowl'],
  ])('"%s" is read as "%s" and says so', (typed, corrected, name) => {
    const answer = chainAnswer(typed);
    expect([answer?.corrected, answer?.foods[0].name]).toEqual([corrected, name]);
  });

  it.each([
    'chickfila nuggets',
    'chick-fil-a nuggets',
    'Chick Fil A Nugg',
    "chick fil a's nuggets",
    'cfa nuggets',
  ])('"%s" finds the nuggets', (typed) => {
    expect(names(typed)).toEqual(['Chick-fil-A Nuggets, 8 count']);
    expect(chainAnswer(typed)?.corrected).toBeUndefined();
  });

  // FOOD-SECOND-TRY-BE: one word the menu does not know, or two dishes at once, no longer leaves the menu out.
  it.each([
    ['subway turkey sub on wheat', 'subway turkey sub', 'Oven-Roasted Turkey Sub, 6 inch'],
    ['subway turkey on 9 grain wheat', 'subway turkey', 'Oven-Roasted Turkey Sub, 6 inch'],
    ['tuna melt from subway', 'tuna from subway', 'Tuna Sub, 6 inch'],
    ['subway tuna 12 inch on wheat', 'subway tuna 12 inch', 'Tuna Sub, footlong'],
    ['subwya turky sub on wheat', 'subway turkey sub', 'Oven-Roasted Turkey Sub, 6 inch'],
    ['chick fil a nuggets and fries', undefined, 'Nuggets, 8 count'],
    ['chick fil a nuggets with honey mustard', undefined, 'Nuggets, 8 count'],
  ])('"%s" finds its first dish, read as %s', (typed, corrected, name) => {
    const answer = chainAnswer(typed);
    expect([answer?.corrected, answer?.foods[0].name]).toEqual([
      corrected,
      expect.stringContaining(` ${name}`),
    ]);
  });

  it('lists the second dish after the first', () => {
    const found = names('chick fil a nuggets and fries', 50);
    const at = (word: string) => found.map((name) => name.includes(word));
    expect(at('Fries').indexOf(true)).toBeGreaterThan(at('Nuggets').lastIndexOf(true));
  });

  it('answers the name of a chain alone with its best known foods', () => {
    expect(names('chick fil a')).toEqual(['Chick-fil-A Chicken Sandwich']);
    expect(names('subway')).toEqual(['Subway Oven-Roasted Turkey Sub, 6 inch']);
    expect(names('chipotle')).toEqual(['Chipotle Fan Favorite Chicken Bowl']);
  });

  // Chipotle is a pepper and a flavour too, and a dish the menu does not hold is no other dish.
  it.each([
    'big mac',
    'turkey sub',
    'nuggets',
    'chipotle mayo',
    'chipotle ranch',
    'chipotle salsa',
    'chipotle sauce',
    'chipotle lime',
    'chipotle cheddar',
    'chipotle peppers in adobo',
    'chipotle chicken sausage',
    'honey chipotle chicken wings',
    'siete chipotle bbq chips',
    'black bean chipotle burger',
    'chipotle chicken burrito',
    'chipotle barbacoa bowl',
    'chipotle aioli',
    'chipotle seasoning',
    'chipotle cheese',
    'chipotle hummus',
    'chipotle beef',
    'chipotle burito',
    // Not sold on the day the menu was read: only a text that says serrano or smoked means it.
    'chipotle steak bowl',
    'chipotle steak burrito',
    'chipotle steak quesadilla',
    // The menu has no such food; one with the word in its name is another food.
    'subway chips',
    'chick fil a sprite',
    'chick fil a combo 1',
    'copycat chick fil a nuggets',
    'subway tiles',
    'subway turkey sub no mayo',
    'subway turkey sub without cheese or oil',
    'chick fil a pizza',
    '',
    '%_\\ \' " ;',
  ])('"%s" is left to the search', (typed) => expect(chainAnswer(typed)).toBeNull());
});

describe('the search', () => {
  const MEMBER = '00000000-0000-0000-0000-00000000c4a1';
  const own = (name: string): Json => ({
    id: 'own-1',
    name,
    brand_or_restaurant: null,
    category: 'custom',
    serving_description: '1 box',
    serving_size_grams: 0,
    calories: 300,
    protein_g: 30,
    carbs_g: 12,
    fat_g: 14,
    fiber_g: null,
    sugar_g: null,
    sodium_mg: null,
    tags: [],
    search_aliases: [],
    image_url: null,
    nutrient_basis: 'PER_SERVING',
    word_match: 0,
    created_by_user_id: MEMBER,
  });
  let outside: jest.SpyInstance;
  beforeEach(() => {
    outside = jest.spyOn(global, 'fetch').mockResolvedValue(new Response('{}', { status: 503 }));
  });
  afterEach(() => outside.mockRestore());

  function setup(mine: Json[] = []) {
    const sql: Prisma.Sql[] = [];
    const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const query = Prisma.sql(strings, ...values);
      sql.push(query);
      return query.values.includes(MEMBER) ? mine : [];
    });
    const foodItem = { findMany: jest.fn().mockResolvedValue([]), createMany: jest.fn() };
    const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
    const search = async (typed: string, limit = 20) =>
      stub<FoodSearchResponse & Json>(await service.search(typed, limit, MEMBER));
    return { search, service, sql, foodItem };
  }

  it('answers a chain from the menu at once: no outside service, no shared catalog', async () => {
    const { search, sql } = setup();
    const a = await search('chick fil a nuggets');
    expect(outside).not.toHaveBeenCalled();
    expect(sql).toHaveLength(1); // the member's own foods
    expect(a.results[0]).toMatchObject({
      id: 'chain_chick-fil-a-nuggets-8-count',
      name: 'Chick-fil-A Nuggets, 8 count',
      brand_or_restaurant: 'Chick-fil-A',
      serving_description: '8 count (113 g)',
      serving_size_grams: 113,
      nutrient_basis: 'PER_SERVING',
      calories: 250,
      protein_g: 27,
      carbs_g: 11,
      fat_g: 11,
    });
    expect(a).toMatchObject({ query: 'chick fil a nuggets', did_you_mean: false, suggestions: [] });
    expect(a.corrected_query).toBeUndefined();
    expect(a.results.every((f) => f.brand_or_restaurant === 'Chick-fil-A')).toBe(true);
    expect((await search('chick fil a', 5)).results).toHaveLength(5);
  });

  it("keeps the member's own food first", async () => {
    const { search } = setup([own('Chick fil a nuggets, my box')]);
    expect((await search('chick fil a nuggets')).results.slice(0, 2).map((f) => f.name)).toEqual([
      'Chick fil a nuggets, my box',
      'Chick-fil-A Nuggets, 8 count',
    ]);
  });

  it('names a corrected word, and drops a typed number only when it is the size of the food', async () => {
    const { search } = setup();
    expect(await search('subway turky sub')).toMatchObject({
      corrected_query: 'subway turkey sub',
      did_you_mean: true,
    });
    const sized = await search('8 piece chick fil a nuggets');
    expect([sized.parsed_quantity, sized.parsed_unit]).toEqual([undefined, undefined]);
    const amount = await search('200 g chick fil a nuggets');
    expect([amount.parsed_quantity, amount.parsed_unit]).toEqual([200, 'g']);
  });

  it('does not show an unknown fibre as 0', async () => {
    const { search } = setup();
    const missing = foods.find((f) => f.fiber_g === undefined && !f.after);
    const a = await search(String(missing?.name), 50);
    expect(a.results.find((f) => f.id === CHAIN_ID_PREFIX + missing?.key)?.fiber_g).toBeNull();
  });

  it('leaves the stored copy of a chain food out of the shared search', async () => {
    const { search, sql } = setup();
    await search('zucchini');
    const shared = sql.filter((q) => q.sql.includes('"created_by_user_id" IS NULL'));
    expect(shared.length).toBeGreaterThan(0);
    for (const q of shared) {
      expect(q.values).toContain(CHAIN_TAG);
      expect(q.sql).toContain('IS NOT TRUE'); // a row whose tags are NULL stays in
    }
  });
});

describe('a logged chain food', () => {
  const key = 'chick-fil-a-nuggets-8-count';
  const food = () => foods.filter((f) => f.key === key)[0];

  it('is stored once, under an id made of its numbers', async () => {
    const createMany = jest.fn().mockResolvedValue({ count: 1 });
    const db = stub<Parameters<typeof storeChainFood>[0]>({ foodItem: { createMany } });
    const id = await storeChainFood(db, CHAIN_ID_PREFIX + key);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-/);
    expect(createMany).toHaveBeenCalledWith({
      data: [
        expect.objectContaining({ id, calories: 250, tags: expect.arrayContaining([CHAIN_TAG]) }),
      ],
      skipDuplicates: true,
    });
    expect(chainFoodRow(food()).id).toBe(id);
  });

  it('gets another id when any number in the file changes, so a logged meal keeps its own', () => {
    const now = chainFoodRow(food()).id;
    expect(chainFoodRow({ ...food() }).id).toBe(now);
    expect(chainFoodRow({ ...food(), kcal: 260 }).id).not.toBe(now);
    expect(chainFoodRow({ ...food(), sodium_mg: undefined }).id).not.toBe(now);
  });

  it('is not found when the file does not hold the key', async () => {
    const createMany = jest.fn();
    const db = stub<Parameters<typeof storeChainFood>[0]>({ foodItem: { createMany } });
    await expect(storeChainFood(db, 'chain_no-such-food')).rejects.toThrow(
      'FoodItem chain_no-such-food not found',
    );
    expect(createMany).not.toHaveBeenCalled();
  });
});
