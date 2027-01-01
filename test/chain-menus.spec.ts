/**
 * The menus a client builds a meal from (src/food/chain-menus.ts) and what a built meal adds up to (built-meal.ts):
 * every whole meal here is one a chain publishes the finished numbers of, read from prisma/data/chain-foods.jsonl.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { BuiltMealRefusal, countMeal, type MealPick } from '../src/food/built-meal';
import {
  AMOUNTS,
  type Amount,
  type ChainMenu,
  chainMenuFiles,
  readChainMenu,
} from '../src/food/chain-menus';
import { FoodController } from '../src/food/food.controller';
import { FoodService } from '../src/food/food.service';
import { stub } from './utils/trial-fakes';

const data = (file: string) => readFileSync(join(__dirname, '..', 'prisma', 'data', file), 'utf8');
const menuOf = (key: string): ChainMenu => {
  const menu = chainMenuFiles().get(key);
  if (!menu) throw new Error(`no menu ${key}`);
  return menu;
};
const isAmount = (word: string): word is Amount => word in AMOUNTS;
/** "chicken:double steak" as picks. */
const picksOf = (text: string): MealPick[] =>
  text
    .split(' ')
    .filter(Boolean)
    .map((word) => {
      const [part, amount = 'normal'] = word.split(':');
      if (!isAmount(amount)) throw new Error(word);
      return { part, amount };
    });
const built = (chain: string, start: string, text: string, count?: number) =>
  countMeal(menuOf(chain), { start, count, picks: picksOf(text) });
const refusal = (chain: string, start: string, text: string, count?: number) => {
  try {
    built(chain, start, text, count);
  } catch (err) {
    if (err instanceof BuiltMealRefusal) return err.reason;
    throw err;
  }
  return null;
};

describe('the two addresses', () => {
  const foods = new FoodController(stub<FoodService>({}));

  it('the index names the three chains, each with the version of its menu', () => {
    const { chains } = foods.chains();
    expect(chains.map((c) => c.key)).toEqual(['chick-fil-a', 'chipotle', 'subway']);
    for (const chain of chains) {
      expect(chain.numbers).toBe(true);
      expect(chain.version).toMatch(/^\d{4}-\d{2}-\d{2}-[0-9a-f]{8}$/);
      expect(foods.chain(chain.key)).toMatchObject({ key: chain.key, version: chain.version });
    }
    expect(() => foods.chain('corner-grill')).toThrow(
      expect.objectContaining({
        response: { error: 'not_found', code: 'foods.chains.unknown' },
      }),
    );
  });

  it('a changed number is another version', () => {
    const text = data('chain-menus/chipotle.json');
    expect(readChainMenu(text).version).toBe(menuOf('chipotle').version);
    expect(readChainMenu(text.replace('"kcal": 320', '"kcal": 321')).version).not.toBe(
      menuOf('chipotle').version,
    );
  });
});

describe('a wrong file is refused', () => {
  const text = data('chain-menus/chipotle.json');
  const cases: [string, string | RegExp, string, RegExp][] = [
    ['a doubled key', '"parts": {\n', '"parts": {\n    "steak": {"name": "Steak"},\n', /twice/],
    ['no source', /"url": "[^"]*"/, '"url": ""', /no source/],
    ['a part that is nowhere', '{"part": "carnitas"}', '{"part": "tinga"}', /tinga is not among/],
    ['a part in no step', /\{"part": "romaine"\}/g, '{"part": "cheese", "free": true}', /twice/],
    ['below 0', '"kcal": 180, "protein_g": 32', '"kcal": -180, "protein_g": 32', /below 0/],
    ['a slip in a number', '"kcal": 180, "protein_g": 32', '"kcal": 810, "protein_g": 32', /fit/],
    ['an unknown amount', '["normal", "double"]', '["normal", "extra"]', /amount/],
    ['steps that are not there', '"form": "salad"', '"form": "soup"', /no steps/],
    ['a limit of nothing', '["rice", "beans", "toppings"]', '["rice", "sides"]', /limit/],
  ];
  it.each(cases)('%s', (_what, from, to, says) => {
    const wrong = text.replace(from, to);
    expect(wrong).not.toBe(text);
    expect(() => readChainMenu(wrong)).toThrow(says);
  });
});

describe('what a built meal adds up to', () => {
  // Worked out by a second program, apart from this one; the app's tests use the same rows.
  const rows: [string, string, string, number | undefined, string, number[]][] = [
    [
      "the owner's bowl",
      'chipotle',
      'supergreens',
      undefined,
      'chicken steak fajita-veggies tomato-salsa corn-salsa green-salsa red-salsa cheese sour-cream guacamole queso-blanco',
      [910, 46, 50, 56],
    ],
    [
      'plain bowl',
      'chipotle',
      'bowl',
      undefined,
      'chicken white-rice black-beans fajita-veggies tomato-salsa cheese guacamole',
      [905, 53, 80, 43],
    ],
    [
      'two proteins, Double',
      'chipotle',
      'bowl',
      undefined,
      'chicken:double steak:double white-rice brown-rice black-beans:half',
      [605, 61, 50, 19],
    ],
    [
      'burrito, one protein Double',
      'chipotle',
      'burrito',
      undefined,
      'carnitas:double pinto-beans sour-cream:double',
      [1090, 66, 75, 53],
    ],
    [
      'three soft tacos',
      'chipotle',
      'soft-tacos',
      3,
      'steak tomato-salsa cheese guacamole',
      [765, 36, 54, 44],
    ],
    [
      'one crispy taco',
      'chipotle',
      'crispy-tacos',
      1,
      'barbacoa white-rice:half red-salsa sour-cream',
      [205, 10, 19, 9],
    ],
    [
      'quesadilla',
      'chipotle',
      'quesadilla',
      undefined,
      'chicken fajita-veggies tomato-salsa sour-cream honey-vinaigrette queso-blanco-side',
      [1445, 72, 90, 83],
    ],
    [
      "the sheet's footlong",
      'subway',
      'footlong',
      undefined,
      'multigrain grilled-chicken provolone lettuce spinach tomatoes onions green-peppers sweet-onion-teriyaki',
      [810, 62, 94, 24],
    ],
    [
      '6 inch',
      'subway',
      '6-inch',
      undefined,
      'flatbread tuna american pickles:double mayonnaise:half',
      [600, 22, 40, 40],
    ],
    [
      'wrap: meat twice, the rest once',
      'subway',
      'wrap',
      undefined,
      'turkey bacon pepperjack lettuce avocado-sliced peppercorn-ranch',
      [785, 46, 58, 40],
    ],
    [
      'deluxe without bun and cheese',
      'chick-fil-a',
      'deluxe',
      undefined,
      'bun-none deluxe-no-cheese bacon honey-mustard:double',
      [400, 27, 35, 14],
    ],
    [
      'market salad, no chicken, no dressing',
      'chick-fil-a',
      'market',
      undefined,
      'market-no-chicken no-apple-cider no-granola',
      [140, 6, 14, 8],
    ],
  ];
  it.each(rows)('%s', (_what, chain, start, count, text, shown) => {
    const { totals } = built(chain, start, text, count);
    expect(
      [totals.kcal, totals.protein_g, totals.carbs_g, totals.fat_g].map((n) => Math.round(n)),
    ).toEqual(shown);
  });

  it('says what is in it, and keeps each part with its own numbers', () => {
    const meal = built('chipotle', 'supergreens', 'steak cheese:double chicken guacamole');
    expect(meal.words).toBe('Supergreens, half chicken, half steak, double cheese, guacamole');
    expect(meal.picks.map((p) => p.part)).toEqual(['chicken', 'steak', 'cheese', 'guacamole']);
    expect(meal.parts[1]).toMatchObject({ part: 'chicken', factor: 0.5, kcal: 90, fat_g: 3.5 });
    expect(built('chipotle', 'soft-tacos', 'steak', 1).words).toBe('1 soft taco, steak');
    expect(built('subway', '6-inch', 'italian:normal american:half').words).toBe(
      '6 inch, Italian, half American',
    );
  });

  it('a number the chain does not give stays empty and is named, never 0', () => {
    const menu = structuredClone(menuOf('chipotle'));
    delete menu.parts.steak.protein_g;
    delete menu.parts.cheese.sodium_mg;
    const meal = countMeal(menu, { start: 'bowl', picks: picksOf('steak cheese') });
    expect(meal.without).toEqual(['Steak']);
    expect(meal.totals).toMatchObject({ kcal: 260, protein_g: 6, sodium_mg: null, grams: null });
  });

  it('everything taken off a salad is never less than nothing', () => {
    const off = 'market-no-chicken no-apple-cider no-granola no-nuts no-blue-cheese';
    expect(built('chick-fil-a', 'market', off).totals.fat_g).toBe(0);
  });
});

describe("the chain's own rules", () => {
  const rows: [string, string, string, string, number | undefined, string | null][] = [
    ['three proteins', 'chipotle', 'bowl', 'chicken steak carnitas', undefined, 'too_many'],
    [
      'Double of one and not of the other',
      'chipotle',
      'bowl',
      'chicken:double steak',
      undefined,
      'amount',
    ],
    ['half a protein', 'chipotle', 'bowl', 'chicken:half', undefined, 'amount'],
    [
      'both kinds of rice and extra',
      'chipotle',
      'bowl',
      'white-rice:double brown-rice:double',
      undefined,
      'amount',
    ],
    ['light guacamole', 'chipotle', 'bowl', 'guacamole:half', undefined, 'amount'],
    [
      'vinaigrette in a burrito',
      'chipotle',
      'burrito',
      'honey-vinaigrette',
      undefined,
      'part_unknown',
    ],
    ['two tacos', 'chipotle', 'soft-tacos', 'steak', 2, 'count'],
    ['three bowls', 'chipotle', 'bowl', 'steak', 3, 'count'],
    ['two proteins in tacos', 'chipotle', 'crispy-tacos', 'steak chicken', undefined, 'too_many'],
    [
      'five toppings, guacamole and queso beside them',
      'chipotle',
      'soft-tacos',
      'white-rice black-beans cheese sour-cream romaine guacamole queso-blanco',
      undefined,
      null,
    ],
    [
      'a sixth topping',
      'chipotle',
      'soft-tacos',
      'white-rice black-beans cheese sour-cream romaine red-salsa',
      undefined,
      'limit',
    ],
    [
      'extra cheese is one more',
      'chipotle',
      'soft-tacos',
      'white-rice black-beans cheese:double sour-cream romaine',
      undefined,
      'limit',
    ],
    [
      'a fourth side of a quesadilla',
      'chipotle',
      'quesadilla',
      'white-rice black-beans red-salsa sour-cream',
      undefined,
      'limit',
    ],
    ['an empty bowl', 'chipotle', 'bowl', '', undefined, 'empty'],
    ['a sub without bread', 'subway', 'footlong', 'ham', undefined, 'too_few'],
    ['bread in a wrap', 'subway', 'wrap', 'italian ham', undefined, 'part_unknown'],
    ['one part twice', 'subway', 'wrap', 'ham ham', undefined, 'part_twice'],
    ['a length that is not there', 'subway', 'giant', 'ham', undefined, 'start_unknown'],
    ['a salad as it comes', 'chick-fil-a', 'cobb', '', undefined, null],
  ];
  it.each(rows)('%s', (_what, chain, start, text, count, says) => {
    expect(refusal(chain, start, text, count)).toBe(says);
  });
});

/**
 * [the chain's finished meal in chain-foods.jsonl, start, picks, why it is more than 5 percent off]. Chipotle publishes
 * eleven finished meals that its calculator offers today, and no more. Subway does not say what is on a finished sub: the
 * Spicy Italian and the B.L.T. are put together as a guest orders them, its other named subs are not compared here.
 */
const WHOLE: Record<string, [string, string, string, string?][]> = {
  chipotle: [
    ['chipotle-fan-favorite-chicken-bowl', 'bowl', 'chicken white-rice black-beans tomato-salsa'],
    [
      'chipotle-fan-favorite-steak-salad',
      'supergreens',
      'steak red-salsa fajita-veggies cheese guacamole',
    ],
    [
      'chipotle-fan-favorite-veggie-burrito',
      'burrito',
      'white-rice pinto-beans cheese romaine corn-salsa tomato-salsa sour-cream guacamole',
    ],
    [
      'chipotle-smoked-brisket-burrito-bowl',
      'bowl',
      'brisket white-rice black-beans fajita-veggies cheese',
    ],
    [
      'chipotle-smoked-brisket-burrito',
      'burrito',
      'brisket white-rice tomato-salsa corn-salsa cheese sour-cream',
    ],
    [
      'chipotle-smoked-brisket-fajita-quesadilla',
      'quesadilla',
      'brisket green-salsa corn-salsa red-salsa',
    ],
    [
      'chipotle-double-high-protein-bowl',
      'bowl',
      'chicken:double white-rice:half black-beans fajita-veggies tomato-salsa cheese romaine:double',
    ],
    [
      'chipotle-high-protein-high-fiber-bowl',
      'bowl',
      'chicken brown-rice:half fajita-veggies corn-salsa tomato-salsa black-beans romaine',
    ],
    [
      'chipotle-high-protein-low-calorie-salad',
      'supergreens',
      'chicken fajita-veggies tomato-salsa guacamole',
    ],
    [
      'chipotle-double-high-protein-burrito',
      'burrito',
      'chicken:double fajita-veggies tomato-salsa cheese romaine',
    ],
    [
      'chipotle-high-protein-taco',
      'soft-tacos*1',
      'chicken fajita-veggies tomato-salsa cheese romaine',
    ],
  ],
  subway: [
    [
      'subway-fresh-fit-veggie-delite-sub-6-inch',
      '6-inch',
      'multigrain lettuce tomatoes cucumbers onions green-peppers spinach',
      'the sheet rounds six vegetables down to 0 kcal',
    ],
    [
      'subway-fresh-fit-oven-roasted-turkey-sub-6-inch',
      '6-inch',
      'multigrain lettuce tomatoes cucumbers onions green-peppers spinach turkey',
      'the sheet rounds six vegetables down to 0 kcal',
    ],
    [
      'subway-fresh-fit-black-forest-ham-sub-6-inch',
      '6-inch',
      'multigrain lettuce tomatoes cucumbers onions green-peppers spinach ham',
    ],
    [
      'subway-fresh-fit-grilled-chicken-sub-6-inch',
      '6-inch',
      'multigrain lettuce tomatoes cucumbers onions green-peppers spinach grilled-chicken',
    ],
    [
      'subway-fresh-fit-roast-beef-sub-6-inch',
      '6-inch',
      'multigrain lettuce tomatoes cucumbers onions green-peppers spinach roast-beef',
    ],
    [
      'subway-fresh-fit-rotisserie-style-chicken-sub-6-inch',
      '6-inch',
      'multigrain lettuce tomatoes cucumbers onions green-peppers spinach rotisserie-chicken',
    ],
    [
      'subway-fresh-fit-veggie-patty-sub-6-inch',
      '6-inch',
      'multigrain lettuce tomatoes cucumbers onions green-peppers spinach veggie-patty',
    ],
    ['subway-egg-cheese-sub-on-artisan-italian-6-inch', '6-inch', 'italian egg american'],
    [
      'subway-bacon-egg-cheese-sub-on-artisan-italian-6-inch',
      '6-inch',
      'italian egg american bacon',
    ],
    [
      'subway-steak-egg-cheese-sub-on-artisan-italian-6-inch',
      '6-inch',
      'italian egg american steak',
      'the finished one weighs 214 g, its parts 250 g',
    ],
    [
      'subway-black-forest-ham-egg-cheese-sub-on-artisan-italian-6-inch',
      '6-inch',
      'italian egg american ham',
      'the finished one weighs 214 g, its parts 236 g',
    ],
    [
      'subway-egg-cheese-sub-on-artisan-flatbread-6-inch',
      '6-inch',
      'flatbread egg american',
      'the finished one weighs 174 g, its parts 186 g',
    ],
    [
      'subway-bacon-egg-cheese-sub-on-artisan-flatbread-6-inch',
      '6-inch',
      'flatbread egg american bacon',
      'the finished one weighs 189 g, its parts 201 g',
    ],
    [
      'subway-steak-egg-cheese-sub-on-artisan-flatbread-6-inch',
      '6-inch',
      'flatbread egg american steak',
      'the finished one weighs 210 g, its parts 257 g',
    ],
    [
      'subway-black-forest-ham-egg-cheese-sub-on-artisan-flatbread-6-inch',
      '6-inch',
      'flatbread egg american ham',
      'the finished one weighs 210 g, its parts 243 g',
    ],
    ['subway-egg-cheese-wrap', 'wrap', 'egg american'],
    ['subway-bacon-egg-cheese-wrap', 'wrap', 'egg american bacon'],
    [
      'subway-steak-egg-cheese-wrap',
      'wrap',
      'egg american steak',
      'the finished one weighs 366 g, its parts 437 g',
    ],
    [
      'subway-black-forest-ham-egg-cheese-wrap',
      'wrap',
      'egg american ham',
      'the finished one weighs 366 g, its parts 409 g',
    ],
    [
      'subway-veggie-delite-sub-6-inch',
      '6-inch',
      'multigrain provolone lettuce tomatoes cucumbers onions green-peppers spinach',
    ],
    [
      'subway-veggie-delite-wrap',
      'wrap',
      'provolone lettuce tomatoes cucumbers onions green-peppers spinach',
    ],
    ['subway-egg-cheese-sub-on-artisan-italian-footlong', 'footlong', 'italian egg american'],
    [
      'subway-spicy-italian-sub-6-inch',
      '6-inch',
      'italian pepperoni salami provolone lettuce tomatoes onions mayonnaise',
      'the finished one weighs 236 g, its parts 209 g: more pepperoni and salami',
    ],
    [
      'subway-spicy-italian-sub-footlong',
      'footlong',
      'italian pepperoni salami provolone lettuce tomatoes onions mayonnaise',
      'the finished one weighs 472 g, its parts 418 g: more pepperoni and salami',
    ],
    [
      'subway-spicy-italian-wrap',
      'wrap',
      'pepperoni salami provolone lettuce tomatoes onions mayonnaise',
      'the finished one weighs 326 g, its parts 276 g: more pepperoni and salami',
    ],
    [
      'subway-b-l-t-sub-6-inch',
      '6-inch',
      'italian bacon lettuce tomatoes mayonnaise',
      'the finished one weighs 171 g, its parts 156 g: twice the bacon',
    ],
    [
      'subway-b-l-t-sub-footlong',
      'footlong',
      'italian bacon lettuce tomatoes mayonnaise',
      'the finished one weighs 342 g, its parts 312 g: twice the bacon',
    ],
    [
      'subway-b-l-t-wrap',
      'wrap',
      'bacon lettuce tomatoes mayonnaise',
      'the finished one weighs 232 g, its parts 202 g: twice the bacon',
    ],
  ],
  'chick-fil-a': [
    ['chick-fil-a-deluxe-sandwich-with-american-cheese', 'deluxe', ''],
    ['chick-fil-a-deluxe-sandwich-with-colby-jack-cheese', 'deluxe', 'deluxe-colby-jack'],
    ['chick-fil-a-deluxe-sandwich-with-pepper-jack-cheese', 'deluxe', 'deluxe-pepper-jack'],
    ['chick-fil-a-deluxe-sandwich-without-cheese', 'deluxe', 'deluxe-no-cheese'],
    [
      'chick-fil-a-spicy-deluxe-sandwich-with-american-cheese',
      'spicy-deluxe',
      'spicy-deluxe-american',
    ],
    [
      'chick-fil-a-spicy-deluxe-sandwich-with-colby-jack-cheese',
      'spicy-deluxe',
      'spicy-deluxe-colby-jack',
    ],
    ['chick-fil-a-spicy-deluxe-sandwich-without-cheese', 'spicy-deluxe', 'spicy-deluxe-no-cheese'],
    ['chick-fil-a-grilled-chicken-club-with-american-cheese', 'grilled-club', 'club-american'],
    [
      'chick-fil-a-grilled-chicken-club-with-pepper-jack-cheese',
      'grilled-club',
      'club-pepper-jack',
    ],
    ['chick-fil-a-grilled-chicken-club-without-cheese', 'grilled-club', 'club-no-cheese'],
    ['chick-fil-a-cobb-salad-with-nuggets', 'cobb', ''],
    ['chick-fil-a-cobb-salad-with-chick-n-strips', 'cobb', 'cobb-strips'],
    ['chick-fil-a-cobb-salad-without-chicken', 'cobb', 'cobb-no-chicken'],
    ['chick-fil-a-spicy-southwest-salad-with-nuggets', 'southwest', 'southwest-nuggets'],
    [
      'chick-fil-a-spicy-southwest-salad-with-grilled-nuggets',
      'southwest',
      'southwest-grilled-nuggets',
    ],
    ['chick-fil-a-spicy-southwest-salad-without-chicken', 'southwest', 'southwest-no-chicken'],
    ['chick-fil-a-market-salad-with-nuggets', 'market', 'market-nuggets'],
    ['chick-fil-a-market-salad-with-chick-n-strips', 'market', 'market-strips'],
    ['chick-fil-a-market-salad-without-chicken', 'market', 'market-no-chicken'],
    [
      'chick-fil-a-deluxe-sandwich-with-american-cheese',
      'chicken-sandwich',
      'lettuce tomato american',
    ],
    ['chick-fil-a-deluxe-sandwich-without-cheese', 'chicken-sandwich', 'lettuce tomato'],
    [
      'chick-fil-a-spicy-deluxe-sandwich-with-pepper-jack-cheese',
      'spicy-sandwich',
      'lettuce tomato pepper-jack',
    ],
  ],
};

describe("whole meals beside the chain's own finished numbers", () => {
  const finished = new Map<string, { kcal: number }>(
    data('chain-foods.jsonl')
      .split('\n')
      .filter((line) => line.includes('"key"'))
      .map((line) => JSON.parse(line) as { key: string; kcal: number })
      .map((row) => [row.key, row]),
  );
  for (const [chain, meals] of Object.entries(WHOLE)) {
    it(`${chain}: ${meals.length} meals are within 5 percent, or the reason stands beside them`, () => {
      for (const [key, asked, text, why] of meals) {
        const [start, count] = asked.split('*');
        const kcal = finished.get(key)?.kcal ?? 0;
        const mine = built(chain, start, text, count ? Number(count) : undefined).totals.kcal;
        const off = Math.abs(mine - kcal) / kcal;
        expect({ key, near: off <= 0.05 }).toEqual({ key, near: !why });
        expect({ key, off: off < 0.25 }).toEqual({ key, off: true });
      }
    });
  }
});
