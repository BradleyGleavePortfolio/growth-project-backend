/**
 * SHOP-V1-BE-1: what one planned meal and one chosen recipe bring to the shopping list. The server reads each line into
 * its parts and scales it to the client's portion; it never adds two foods up (the phone does) and never makes up an
 * amount. The reads and writes themselves are live: test/rls/shopping-list-rls.spec.ts.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { ValidationPipe } from '@nestjs/common';
import { ShoppingListChangeDto } from '../src/lists/shopping-list.dto';
import {
  linesNotOpen,
  marked,
  mealFoods,
  partOf,
  planId,
  readPlanId,
  rowFood,
  type ShopFood,
  shownOf,
  UNTOUCHED,
  WHOLE,
  windowFrom,
} from '../src/lists/shopping-list';

const library: { title: string; servings: number; ingredients: string[] }[] = JSON.parse(
  readFileSync(join(__dirname, '..', 'prisma', 'data', 'library-recipes.json'), 'utf8'),
);
const CHILI = {
  title: 'Beef and Bean Chili',
  servings: 4,
  ingredients: [
    '1 1/2 lb lean ground beef (680 g), 93% lean',
    '2 cans kidney beans (500 g), 15 oz each, drained and rinsed',
    'salt',
    '1 cup water',
    '1 to 2 cups spinach',
  ],
};
const none = { quantity: null, unit: '', size: null, grams: null, words: null };

describe('the food of one planned meal', () => {
  it('a meal that is its recipe brings the servings the meal says, over those the recipe makes', () => {
    const { servings, foods } = mealFoods(
      {
        name: 'Chili night',
        items: [
          { name: 'Beef and Bean Chili', portion: '1.5 servings', quantity: 1.5, unit: 'serving' },
        ],
      },
      CHILI,
    );
    expect(servings).toBe(1.5);
    expect(foods).toEqual([
      {
        name: 'lean ground beef',
        quantity: 0.5625,
        unit: 'lb',
        size: null,
        grams: 255,
        words: null,
      },
      {
        name: 'kidney beans',
        quantity: 0.75,
        unit: 'can',
        size: '15 oz',
        grams: 187.5,
        words: null,
      },
      { name: 'salt', ...none },
      { name: '1 to 2 cups spinach', ...none },
    ]);
  });

  it.each([
    ['no foods of its own', null],
    ['an empty list of foods', []],
    ['the dish itself, weighed', [{ name: 'chili NIGHT ', grams: 350, portion: '350 g' }]],
    ['the dish itself, no servings said', [{ name: 'Beef and Bean Chili', portion: 'a bowl' }]],
    ['zero servings', [{ name: 'Chili night', quantity: 0, unit: 'serving' }]],
  ])('a planned meal is one serving: %s', (_, items) => {
    const { servings, foods } = mealFoods({ name: 'Chili night', items }, CHILI);
    expect(servings).toBe(1);
    expect(foods[0]).toMatchObject({ quantity: 0.375, unit: 'lb' });
  });

  it('foods the coach wrote for this meal are the portion, also beside a recipe', () => {
    const items = [
      { name: ' Chicken breast ', grams: 150, portion: '150 g' },
      { name: 'Egg, whole', portion: '2 x 1 large (50g)', quantity: 2, unit: 'serving' },
      { name: 'Hot sauce' },
    ];
    const own = [
      { name: 'Chicken breast', quantity: 150, unit: 'g', size: null, grams: 150, words: null },
      { name: 'Egg, whole', ...none, words: '2 x 1 large (50g)' },
      { name: 'Hot sauce', ...none },
    ];
    expect(mealFoods({ name: 'Lunch', items }, CHILI)).toEqual({ servings: null, foods: own });
    expect(mealFoods({ name: 'Lunch', items }, null)).toEqual({ servings: null, foods: own });
  });

  it('the dish itself beside a side: the dish brings its recipe, the side stays a food', () => {
    const bread = { name: 'Bread', grams: 50, portion: '50 g' };
    const dish = { name: CHILI.title, portion: '2 servings', quantity: 2, unit: 'serving' };
    const { servings, foods } = mealFoods({ name: 'Chili night', items: [bread, dish] }, CHILI);
    expect(servings).toBe(2);
    expect(foods[0]).toMatchObject({ name: 'lean ground beef', quantity: 0.75 });
    expect(foods.slice(1).map((f) => f.name)).toEqual([
      ...['kidney beans', 'salt', '1 to 2 cups spinach', 'Bread'],
    ]);
    // Beside other foods, one that only shares the meal's name is a food.
    const items = [{ name: 'Oats', grams: 50 }, bread];
    expect(mealFoods({ name: 'Oats', items }, CHILI)).toMatchObject({
      servings: null,
      foods: [{ name: 'Oats' }, { name: 'Bread' }],
    });
  });

  it('a meal with neither brings nothing, and broken foods bring nothing', () => {
    expect(mealFoods({ name: 'Lunch', items: null }, null).foods).toEqual([]);
    const items = [
      null,
      'rice',
      { portion: '1 cup' },
      { name: '  ' },
      { name: 7 },
      { name: 'Water' },
    ];
    expect(mealFoods({ name: 'Lunch', items }, null).foods).toEqual([]);
    expect(mealFoods({ name: 'Lunch', items: 'rice' }, null).foods).toEqual([]);
  });

  it('each recipe of the library, at one serving: every food has a name, and an amount only where its line has one', () => {
    expect(library.length).toBeGreaterThan(91);
    for (const recipe of library) {
      const { foods } = mealFoods({ name: recipe.title, items: null }, recipe);
      expect(foods.length).toBeGreaterThan(0);
      for (const food of foods) {
        expect(food.name).toMatch(/^[A-Za-z]/);
        if (food.quantity !== null) expect(food.quantity).toBeGreaterThan(0);
      }
      const said = recipe.ingredients.filter(
        (line) => /^\d/.test(line) && !/^\S+ \S+ water\b/.test(line),
      );
      expect(foods.filter((f) => f.quantity !== null).length).toBeLessThanOrEqual(said.length);
    }
  });
});

describe('a saved row of a recipe', () => {
  it.each([
    [
      '1 can black beans, drained, 15 oz',
      1,
      null,
      { name: 'black beans', quantity: 1, unit: 'can', size: '15 oz' },
    ],
    [
      '1 can tomatoes (400 g)',
      1,
      null,
      { name: 'tomatoes', quantity: 1, unit: 'can', size: '400 g' },
    ],
    ['Olive oil', 1, null, { name: 'Olive oil', quantity: null, unit: '', size: null }],
    // What the prep guide wrote: the sum, the unit, and the size behind the name.
    [
      'diced tomatoes, 28 oz',
      2,
      'can',
      { name: 'diced tomatoes', quantity: 2, unit: 'can', size: '28 oz' },
    ],
    ['onion', 1.5, 'cups', { name: 'onion', quantity: 1.5, unit: 'cup', size: null }],
    [
      'rice, long grain',
      2,
      'cup',
      { name: 'rice, long grain', quantity: 2, unit: 'cup', size: null },
    ],
    ['onion', 0, 'cup', { name: 'onion', quantity: null, unit: '', size: null }],
    // An amount in words an earlier phone sent along: the words as they are.
    ['onion', 1, '1 1/2 cups', { name: 'onion', quantity: null, unit: '', words: '1 1/2 cups' }],
  ])('"%s", %s %s', (name, quantity, unit, food) => {
    expect(rowFood({ name, quantity, unit })).toMatchObject(food);
  });

  it("a phone of today saves a counted one as its name alone: the recipe's line says whether it is one", () => {
    const row = { name: 'onion', quantity: 1, unit: null };
    expect(rowFood(row, ['1 onion, diced'])).toMatchObject({
      name: 'onion',
      quantity: 1,
      unit: '',
    });
    for (const line of ['onion', '2 onion', '1 cup onion', '1 red onion'])
      expect(rowFood(row, [line])).toMatchObject({ name: 'onion', quantity: null });
  });

  it('of the lines of a recipe, those no open row stands for: each row for one line, its own line first', () => {
    const lines = ['1 tbsp olive oil', '2 tbsp olive oil, for frying', '1 onion', 'salt'];
    const rows = (...names: string[]) =>
      names.map((name) => ({ name, quantity: 1, unit: name === 'Olive oil' ? 'tbsp' : null }));
    expect(linesNotOpen(lines, [])).toEqual(lines);
    expect(linesNotOpen(lines, rows(...lines))).toEqual([]);
    expect(linesNotOpen(lines, rows(lines[1], 'onion'))).toEqual([lines[0], 'salt']);
    expect(linesNotOpen(lines, rows('Olive oil', 'Salt', 'pepper'))).toEqual([lines[1], lines[2]]);
  });
});

describe('what a client did with a planned food', () => {
  const rice: ShopFood = { ...none, name: 'Rice', quantity: 80, unit: 'g', grams: 80 };
  const of = (quantity: number): ShopFood => ({ ...rice, quantity, grams: quantity });
  const said = (words: string): ShopFood => ({ ...none, name: 'Egg, whole', words });
  const see = (food: ShopFood, mark = UNTOUCHED) =>
    shownOf(food, mark).map(({ food: f, is_checked }) => [f.words ?? f.quantity, is_checked]);
  const ticked = (food: ShopFood, mark = UNTOUCHED) =>
    shownOf(food, mark)
      .filter((one) => !one.is_checked)
      .reduce((m, { piece }) => marked(m, piece, { is_checked: true }), mark);

  it('the amount is no part of the food: another size, unit or food is', () => {
    const beans = { ...rice, name: 'Kidney beans', quantity: 0.75, unit: 'can', size: '15 oz' };
    const id = partOf(beans, 0);
    expect(partOf({ ...beans, name: 'kidney BEANS', quantity: 2, grams: null }, 0)).toBe(id);
    const others = [
      partOf({ ...beans, unit: '' }, 0),
      partOf({ ...beans, size: '28 oz' }, 0),
      partOf({ ...beans, name: 'black beans' }, 0),
      partOf({ ...beans, quantity: null }, 0),
      partOf({ ...beans, quantity: null, words: 'a can' }, 0),
      partOf(beans, 1),
    ];
    expect(new Set([id, ...others]).size).toBe(7);
  });

  it.each([
    [
      '1 large (50g)',
      '2 x 1 large (50g)',
      '1 large (50g)',
      '3 x 1 large (50g)',
      '2 x 1 large (50g)',
    ],
    ['1 cup', '1.5 cup', '0.5 cup', '2 x 1 cup', '1 cup'],
    ['1 serving', '3 servings', '2 servings', '2 servings', '1 serving'],
  ])('an amount in words: %s is bought; of %s, %s is open, of %s %s', (bought, ...more) => {
    const mark = ticked(said(bought));
    expect(see(said(bought), mark)).toEqual([[bought, true]]);
    for (const [now, open] of [more.slice(0, 2), more.slice(2)])
      expect(see(said(now), mark)).toEqual([
        [bought, true],
        [open, false],
      ]);
    expect(see(said(bought), ticked(said(more[0])))).toEqual([[bought, true]]);
  });

  it('a food without an amount is ticked whole', () => {
    const salt = { ...none, name: 'salt' };
    expect(see(salt)).toEqual([[null, false]]);
    expect(see(salt, ticked(salt))).toEqual([[null, true]]);
  });

  it('weights go with the part, and parts of thirds leave no crumb', () => {
    const beef = { ...rice, name: 'beef', quantity: 1.5, unit: 'lb', grams: 680 };
    const [was, open] = shownOf(beef, { checked_to: 0.5, off_to: 0 });
    expect([was.food.grams, open.food.grams]).toEqual([226.666667, 453.333333]);
    expect([was.food.quantity, open.food.quantity]).toEqual([0.5, 1]);
    const third = of(0.333333);
    expect(see(third, ticked(third))).toEqual([[0.333333, true]]);
  });

  it('a tick, an untick, off and on again, each sent twice, and a late tick of a part after an untick', () => {
    const [A, B] = [
      { from: 0, to: 80 },
      { from: 80, to: 90 },
    ];
    const twice = (mark: typeof UNTOUCHED, piece: typeof A, what: Parameters<typeof marked>[2]) => {
      const once = marked(mark, piece, what);
      expect(marked(once, piece, what)).toEqual(once);
      return once;
    };
    const a = twice(UNTOUCHED, A, { is_checked: true });
    const ab = twice(a, B, { is_checked: true });
    expect(see(of(90), ab)).toEqual([[90, true]]);
    expect(see(of(90), twice(ab, B, { is_checked: false }))).toEqual(see(of(90), a));
    // "Clear checked" of the first, and the rest bought after it.
    const cleared = twice(a, A, { off: true });
    expect(see(of(90), cleared)).toEqual([[10, false]]);
    const rest = twice(cleared, B, { is_checked: true });
    expect(see(of(90), rest)).toEqual([[10, true]]);
    expect(see(of(70), rest)).toEqual([]);
    expect(see(of(90), twice(rest, A, { off: false }))).toEqual([[90, true]]);
    // Taken off without being bought, and then the coach adds some.
    const away = twice(UNTOUCHED, A, { off: true });
    expect(see(of(90), away)).toEqual([[10, false]]);
    expect(see(of(90), twice(away, B, { is_checked: true }))).toEqual([[10, true]]);
    // The phone unticked the 80 and ticked the 10 without a signal.
    const late = twice(twice(a, A, { is_checked: false }), B, { is_checked: true });
    expect(see(of(90), late)).toEqual([
      [10, true],
      [80, false],
    ]);
  });
});

describe('the id of a planned food', () => {
  const part = partOf({ ...none, name: 'Rice', quantity: 80, unit: 'g' }, 0);

  it('is read back with its amount, and nothing else is taken for one', () => {
    for (const piece of [WHOLE, { from: 0, to: 0.333333 }, { from: 562.5, to: 1e9 }])
      expect(readPlanId(planId('2027-01-28', 'a-slot', part, piece))).toEqual({
        day: '2027-01-28',
        slot_id: 'a-slot',
        part,
        ...piece,
      });
    for (const other of [
      '0b9c5b0e-6f0c-4f0e-9d0a-0b9c5b0e6f0c',
      'plan.',
      'plan.2027-13-45.0123456789abcdef.0-1.x',
      'plan.2027-01-28.0123456789abcdef.x',
      '',
    ])
      expect(readPlanId(other)).toBeNull();
  });
});

it('the coming seven days, over the end of a month and of a year', () => {
  expect(windowFrom('2026-12-28')).toEqual([
    '2026-12-28',
    '2026-12-29',
    '2026-12-30',
    '2026-12-31',
    '2027-01-01',
    '2027-01-02',
    '2027-01-03',
  ]);
});

describe('what a phone may send', () => {
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const send = (body: unknown) =>
    pipe.transform(body, { type: 'body', metatype: ShoppingListChangeDto }).then(
      () => 'taken',
      (e: { getStatus: () => number }) => e.getStatus(),
    );

  it.each([
    [{ ids: ['a'], is_checked: true }, 'taken'],
    [{ ids: ['a'], off: false }, 'taken'],
    [{ ids: ['a', 'b'], is_checked: false, off: true }, 'taken'],
    [{ ids: Array.from({ length: 1000 }, (_, i) => `${i}`), off: true }, 'taken'],
    [{ ids: Array.from({ length: 1001 }, (_, i) => `${i}`), off: true }, 400],
    [{ ids: [], off: true }, 400],
    [{ ids: ['a'] }, 400],
    [{ ids: 'a', off: true }, 400],
    [{ ids: [1], off: true }, 400],
    [{ ids: ['x'.repeat(201)], off: true }, 400],
    [{ ids: ['a'], off: 'yes' }, 400],
    [{ ids: ['a'], is_checked: null }, 400],
    [{ ids: ['a'], off: true, user_id: 'b' }, 400],
  ])('%j: %s', async (body, answer) => {
    expect(await send(body)).toBe(answer);
  });
});
