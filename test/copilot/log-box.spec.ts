import { NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../src/prisma.service';
import {
  LOG_SAY,
  splitLogReply,
  type LogBoxView,
  type LogLine,
  type StoredLogBox,
} from '../../src/copilot/log-box';
import { LogBoxService } from '../../src/copilot/log-box.service';
import {
  builtInFood,
  foodRow,
  foodSearch,
  foodTables,
  noServices,
  type FoodRow,
} from '../utils/food-lists';
import { stub } from '../utils/trial-fakes';

// ROMAN-LOGS: what box comes from a sentence and the line Roman writes for it. The food list and its search are the real ones.
const TODAY = '2026-12-28';
const CLOCK = {
  timezone: 'America/Los_Angeles',
  local_date: TODAY,
  local_time: '08:10',
  local_weekday: 'Monday',
};
type Asked = { name: string; amount?: number; unit?: string; instead_of?: string };
interface Setup {
  logged?: FoodRow[];
  mine?: FoodRow[];
  earlier?: string;
  day?: string;
  time?: string;
}
const row = (client_uuid: string, food: FoodRow, more: object = {}) => ({
  ...{ id: `entry ${client_uuid}`, client_uuid, user_id: 'member', meal_type: 'breakfast' },
  ...{
    date: new Date(`${TODAY}T00:00:00Z`),
    quantity_multiplier: 1,
    original_quantity: null,
    original_unit: null,
  },
  ...more,
  food_item: food,
});
interface Message {
  id: string;
  user_id: string;
  session_id?: string;
  copilot: { box: StoredLogBox };
}
function service({ logged = [], mine = [] }: Setup = {}, saved: ReturnType<typeof row>[] = []) {
  const messages: Message[] = [];
  const prisma = {
    ...foodTables(mine),
    loggedFoodEntry: {
      findFirst: async () => null,
      findMany: async ({
        where,
      }: {
        where: { user_id: string; client_uuid?: { in: string[] } };
      }) =>
        where.client_uuid
          ? saved.filter(
              (e) => e.user_id === where.user_id && where.client_uuid?.in.includes(e.client_uuid),
            )
          : logged.map((food, i) => row(`old ${i}`, food)),
    },
    romanMessage: {
      findFirst: async ({ where }: { where: { id: string; user_id: string } }) =>
        messages.find((m) => m.id === where.id && m.user_id === where.user_id) ?? null,
      // Newest first, as the service asks for it.
      findMany: async ({ where }: { where: { session_id: string; user_id: string } }) =>
        messages
          .filter((m) => m.session_id === where.session_id && m.user_id === where.user_id)
          .reverse(),
      update: async ({ where, data }: { where: { id: string }; data: Pick<Message, 'copilot'> }) =>
        Object.assign(messages.find((m) => m.id === where.id) ?? {}, data),
    },
  };
  return { box: new LogBoxService(stub<PrismaService>(prisma), foodSearch(prisma)), messages };
}
const make = (message: string, foods: Asked[], setup: Setup = {}) => {
  const line = splitLogReply(`<log>${JSON.stringify({ foods, day: setup.day })}</log>`).asked;
  const words = { message, earlier: setup.earlier ?? '', chatId: 'chat' };
  return service(setup).box.make('member', line, words, {
    ...CLOCK,
    local_time: setup.time ?? '08:10',
  });
};
/** "ready? 2 large, 143 kcal: Egg, whole, raw"; the question mark: Roman asks whether the amount is right. */
const told = (l: LogLine): string => {
  const mark = l.status === 'ready' && !l.amount_said ? '?' : '';
  const foods = l.food ? [l.food] : l.options;
  const said = foods.map((f) => `${f.label}, ${f.kcal} kcal: ${f.name}`).join(' | ');
  return `${l.status}${mark}${said && ` ${said}`}`;
};

beforeEach(() => noServices());
afterEach(() => jest.restoreAllMocks());

const YOGURT = builtInFood('Greek yogurt, plain, nonfat');
const PLUM = foodRow(
  {
    name: 'Plum cake',
    calories: 300,
    serving_description: '1 slice (80g)',
    serving_size_grams: 80,
    created_by_user_id: 'member',
  },
  'own plum',
);

describe('the foods and their amounts', () => {
  const cases: [string, Asked[], string[], Setup?][] = [
    [
      'Two eggs and toast with butter',
      [{ name: 'eggs', amount: 2 }, { name: 'toast' }, { name: 'butter' }],
      [
        'ready 2 large, 143 kcal: Egg, whole, raw',
        'ready? 1 slice, 78 kcal: Bread, white, commercially prepared, toasted',
        'ready? 1 tablespoon, 100 kcal: Butter, salted',
      ],
    ],
    // The model made these numbers up: what the client did not say is asked, never taken.
    [
      'Two eggs and toast with butter',
      [
        { name: 'eggs', amount: 2 },
        { name: 'toast', amount: 3, unit: 'slice' },
        { name: 'butter', amount: 4, unit: 'tbsp' },
      ],
      [
        'ready 2 large, 143 kcal: Egg, whole, raw',
        'ready? 1 slice, 78 kcal: Bread, white, commercially prepared, toasted',
        'ready? 1 tablespoon, 100 kcal: Butter, salted',
      ],
    ],
    ['I had a banana', [{ name: 'banana', amount: 3 }], ['ready? 1 medium, 105 kcal: Banana, raw']],
    ['I had a banana', [{ name: 'banana', amount: 1 }], ['ready 1 medium, 105 kcal: Banana, raw']],
    [
      'half an avocado',
      [{ name: 'avocado', amount: 0.5 }],
      ['ready ½ medium, 120 kcal: Avocado, raw'],
    ],
    [
      '2 slices of whole wheat bread',
      [{ name: 'whole wheat bread', amount: 2, unit: 'slice' }],
      ['ready 2 slices, 138 kcal: Bread, whole wheat'],
    ],
    [
      '3 slices of bacon',
      [{ name: 'bacon', amount: 3, unit: 'slice' }],
      ['ready 3 slices, 112 kcal: Bacon, pan-fried'],
    ],
    [
      'a cup of white rice',
      [{ name: 'white rice', amount: 1, unit: 'cup' }],
      ['ready 1 cup, 205 kcal: Rice, white, long-grain, cooked'],
    ],
    [
      'one and a half cups of rice',
      [{ name: 'rice', amount: 1.5, unit: 'cups' }],
      ['ready 1½ cups, 308 kcal: Rice, white, long-grain, cooked'],
    ],
    [
      '1/2 cup of oats',
      [{ name: 'oats', amount: 0.5, unit: 'cup' }],
      ['ready ½ cup, 152 kcal: Oats, rolled, dry'],
    ],
    [
      'PB, two tablespoons',
      [{ name: 'peanut butter', amount: 2, unit: 'tablespoon' }],
      ['ready 2 tablespoons, 188 kcal: Peanut butter, smooth'],
    ],
    [
      'a teaspoon of butter',
      [{ name: 'butter', amount: 1, unit: 'tsp' }],
      ['ready 1 teaspoon, 34 kcal: Butter, salted'],
    ],
    [
      'a quarter pound of shrimp',
      [{ name: 'shrimp', amount: 0.25, unit: 'lb' }],
      ['ready 4 ounces, 112 kcal: Shrimp, cooked'],
    ],
    [
      '6oz of almonds',
      [{ name: 'almonds', amount: 6, unit: 'oz' }],
      ['ready 6 ounces, 985 kcal: Almonds, raw'],
    ],
    [
      'two croissants',
      [{ name: 'croissants', amount: 2 }],
      ['ready 2, 461 kcal: Croissants, butter'],
    ],
    [
      'a cup of tea',
      [{ name: 'tea', amount: 1, unit: 'cup' }],
      ['ready 1 cup, 2 kcal: Beverages, tea, black, brewed, prepared with tap water'],
    ],
    [
      '12 oz of beer',
      [{ name: 'beer', amount: 12, unit: 'oz' }],
      ['ready 12 fluid ounces, 153 kcal: Alcoholic beverage, beer, regular, all'],
    ],
    [
      '5 chicken nuggets',
      [{ name: 'chicken nuggets', amount: 5 }],
      ['ready 5, 261 kcal: Chicken, nuggets, white meat, precooked, frozen, not reheated'],
    ],
    // The word stands only in the small print of other foods.
    ['I had added', [{ name: 'added' }], ['not_found']],
    [
      '2 tacos and a side salad',
      [
        { name: 'tacos', amount: 2 },
        { name: 'side salad', amount: 1 },
      ],
      [
        'ready 2 tacos, 312 kcal: Fast foods, taco with beef, cheese and lettuce, hard shell',
        "ready 1 item, 17 kcal: McDONALD'S, Side Salad",
      ],
    ],
    // A number before "inch" is a size: one sandwich is the whole one, and Roman asks.
    [
      'a tuna sandwich',
      [{ name: 'tuna sandwich', amount: 1 }],
      [
        'choose 6 inch sub, 517 kcal: Fast foods, submarine sandwich, tuna on white bread with lettuce and tomato',
      ],
    ],
    // Only some of the food's name: never taken by itself.
    [
      'a glass of red wine',
      [{ name: 'red wine', amount: 1, unit: 'glass' }],
      ['choose 1 tablespoon, 3 kcal: Vinegar, red wine'],
    ],
    [
      'a grilled cheese sandwich',
      [{ name: 'grilled cheese sandwich', amount: 1 }],
      [
        'choose 1 sandwich, 590 kcal: Fast foods, grilled chicken, bacon and tomato club sandwich, with cheese, lettuce, and mayonnaise',
      ],
    ],
    [
      'a Big Mac and a granola bar',
      [
        { name: 'Big Mac', amount: 1 },
        { name: 'granola bar', amount: 1 },
      ],
      [
        "ready 1 sandwich, 563 kcal: McDonald's Big Mac",
        'ready 1 bar, 99 kcal: Snacks, granola bars, hard, plain',
      ],
    ],
    // A small word about something else is no amount.
    [
      'Just finished my workout, feeling a bit tired. I had a banana',
      [{ name: 'banana', amount: 1 }],
      ['ready 1 medium, 105 kcal: Banana, raw'],
    ],
    [
      'I had a banana after a little walk',
      [{ name: 'banana', amount: 1 }],
      ['ready 1 medium, 105 kcal: Banana, raw'],
    ],
    // The client's own log first.
    [
      'I had a greek yogurt',
      [{ name: 'greek yogurt', amount: 1, unit: 'container' }],
      ['ready 1 container, 100 kcal: Greek yogurt, plain, nonfat'],
      { logged: [YOGURT, YOGURT] },
    ],
    [
      'a slice of plum cake',
      [{ name: 'plum cake', amount: 1, unit: 'slice' }],
      ['ready 1 slice, 240 kcal: Plum cake'],
      { mine: [PLUM] },
    ],
    [
      'bread and butter',
      [{ name: 'butter' }],
      ['ready? 1 tablespoon, 100 kcal: Butter, salted'],
      { logged: [builtInFood('Peanut butter, smooth')] },
    ],
    // Several fit, and they are not the same.
    [
      'two scoops of whey protein',
      [{ name: 'whey protein', amount: 2, unit: 'scoop' }],
      [
        'choose 2 scoops, 232 kcal: Whey protein powder | 2 scoops, 206 kcal: Beverages, Whey protein powder isolate',
      ],
    ],
    [
      'two scoops of whey protein',
      [{ name: 'whey protein', amount: 2, unit: 'scoop' }],
      ['ready 2 scoops, 232 kcal: Whey protein powder'],
      { logged: [builtInFood('Whey protein powder')] },
    ],
    // A food that is not there has no number and never stops the others.
    [
      'Two eggs and a slice of Grandma’s plum cake',
      [
        { name: 'eggs', amount: 2 },
        { name: 'Grandma’s plum cake', amount: 1, unit: 'slice' },
      ],
      ['ready 2 large, 143 kcal: Egg, whole, raw', 'not_found'],
    ],
    ['I had durian ice cream', [{ name: 'durian ice cream' }], ['not_found']],
    // A correction: the amount stands in this message, the food in an earlier one.
    [
      'make it 200 g',
      [{ name: 'salmon', amount: 200, unit: 'g' }],
      ['ready 200 grams, 412 kcal: Salmon, Atlantic, cooked'],
      { earlier: 'I had salmon for lunch' },
    ],
    [
      'a banana',
      [{ name: 'banana', amount: 2 }],
      ['ready? 1 medium, 105 kcal: Banana, raw'],
      { earlier: 'I had 2 eggs' },
    ],
  ];
  it.each(cases)('%s %j', async (...[message, foods, want, setup]) => {
    const { box } = await make(message, foods, setup);
    expect(box?.lines.map(told)).toEqual(want);
  });

  it('a bowl, a handful and "some" have no weight: Roman asks with the food’s own measures', async () => {
    const ask = async (message: string, food: Asked) => {
      const line = (await make(message, [food])).box?.lines[0];
      return [
        line?.status,
        line?.vague,
        ...(line?.measures ?? []).map((m) => `${m.label} ${m.kcal}`),
      ];
    };
    expect(await ask('A bowl of oatmeal', { name: 'oatmeal', amount: 1, unit: 'bowl' })).toEqual([
      'ask_amount',
      'bowl',
      '1 cup 166',
      '1½ cups 249',
      '2 cups 332',
    ]);
    expect(await ask('a handful of almonds', { name: 'almonds' })).toEqual([
      'ask_amount',
      'handful',
      '1 ounce 162',
      '2 ounces 324',
      '3 ounces 486',
    ]);
    expect((await ask('a few slices of bread', { name: 'bread', unit: 'slice' }))[1]).toBe('few');
    expect((await ask('a little bit of rice', { name: 'rice' }))[1]).toBe('little');
    expect(await ask('some olive oil', { name: 'olive oil' })).toEqual([
      'ask_amount',
      'some',
      '1 teaspoon 42',
      '1 tablespoon 124',
      '2 tablespoons 248',
    ]);
  });

  it('each food says where its numbers come from, and is saved as the phone counts it', async () => {
    const { box } = await make(
      'two eggs and a slice of plum cake',
      [
        { name: 'eggs', amount: 2 },
        { name: 'plum cake', amount: 1, unit: 'slice' },
      ],
      { mine: [PLUM] },
    );
    expect(box?.lines.map((l) => l.food?.source)).toEqual(['usda', 'own']);
    expect(box?.lines[0].food?.save).toEqual({
      food_item_id: 'seed Egg, whole, raw',
      quantity_multiplier: 1,
      original_quantity: 2,
      original_unit: 'serving',
    });
  });
});

describe('when no box comes', () => {
  const egg = [{ name: 'eggs', amount: 2 }];
  it.each([
    'I did not eat the eggs today',
    'I skipped the eggs',
    'Can I eat two eggs before bed?',
    'How many calories are in two eggs?',
    'I want to eat two eggs later',
  ])('%s', async (message) => {
    expect(await make(message, egg)).toEqual({ box: null, say: LOG_SAY.none, replaces: [] });
  });

  it('only the food they had is in the box', async () => {
    const { box } = await make('I skipped the bread, just had 2 eggs', [{ name: 'bread' }, ...egg]);
    expect(box?.lines.map((l) => l.asked)).toEqual(['eggs']);
    expect((await make('Can I log two eggs?', egg)).box).not.toBeNull();
    // "No" in front of a correction is not "no eggs".
    expect((await make('no it was 2 eggs', egg)).box?.lines.map(told)).toEqual([
      'ready 2 large, 143 kcal: Egg, whole, raw',
    ]);
    expect((await make('toast, no eggs', egg)).box).toBeNull();
    const water = [{ name: 'water', amount: 1, unit: 'glass' }];
    expect(
      (await make('two eggs and a glass of water', [...egg, ...water])).box?.lines,
    ).toHaveLength(1);
  });

  it.each([
    ['Instead of rice I had 200 g of potatoes', { name: 'potatoes', amount: 200, unit: 'g' }],
    ["I didn't have time to cook so I had a banana", { name: 'banana', amount: 1 }],
    ["I didn't have time to cook so just grabbed a banana", { name: 'banana', amount: 1 }],
    ['I skipped lunch because I had two bananas on the way', { name: 'bananas', amount: 2 }],
    ['I wanted to eat light so I ate a banana', { name: 'banana', amount: 1 }],
    ['After going to the gym we had 2 eggs', { name: 'eggs', amount: 2 }],
  ])('%s: that was eaten', async (message, food) => {
    expect((await make(message, [food])).box?.lines).toHaveLength(1);
  });
  it.each([
    'If I had 2 eggs, how many calories is that?',
    'I had no eggs',
    "I was full so I didn't eat the eggs",
  ])('%s: that was not', async (message) => {
    expect((await make(message, egg)).box).toBeNull();
  });

  it('today unless another day is said, up to 7 days back', async () => {
    const day = async (message: string, asked?: string) =>
      (await make(message, egg, { day: asked })).box?.day;
    expect(await day('two eggs', 'yesterday')).toBe(TODAY);
    expect(await day('yesterday I had two eggs')).toBe('2026-12-27');
    expect(await day('two eggs last Friday', '2026-12-25')).toBe('2026-12-25');
    // Roman's "today" stays: the night was for something else.
    expect(await day('I slept badly last night. Had two eggs this morning.', 'today')).toBe(TODAY);
    expect(await day('I trained hard yesterday, so today I had 2 eggs', 'today')).toBe(TODAY);
    expect(await day('I had two eggs last night', 'yesterday')).toBe('2026-12-27');
    expect(await make('two eggs on December 1', egg, { day: '2026-12-01' })).toEqual({
      box: null,
      say: LOG_SAY.day,
      replaces: [],
    });
    expect(await make('two eggs tomorrow, log it', egg, { day: '2026-12-29' })).toEqual({
      box: null,
      say: LOG_SAY.day,
      replaces: [],
    });
  });

  it('the meal that was said, else that of the hour', async () => {
    expect((await make('two eggs for dinner', egg)).box?.meal).toBe('dinner');
    expect((await make('two eggs', egg)).box?.meal).toBe('breakfast');
    const at = async (message: string, time: string, day = 'today') =>
      (await make(message, egg, { time, day })).box?.meal;
    expect(await at('I slept badly last night. Had two eggs', '08:10')).toBe('breakfast');
    expect(await at('I had two eggs last night', '08:10', 'yesterday')).toBe('dinner');
    // A meal that was skipped is not the meal meant.
    expect(await at('I skipped breakfast, just had 2 eggs', '12:10')).toBe('lunch');
    expect(await at("I didn't have breakfast so I had 2 eggs at lunch", '20:00')).toBe('lunch');
  });

  it('one box is one meal: the first one, and Roman asks for the next', async () => {
    const two = [...egg, { name: 'banana', amount: 1 }];
    const meal = async (message: string, foods: Asked[] = two) => {
      const { box, say } = await make(message, foods, { time: '20:00' });
      return [box?.meal, box?.lines.map((l) => l.asked), box?.replaces_text, say];
    };
    const first = ['breakfast', ['eggs'], false, LOG_SAY.meal];
    expect(await meal('Breakfast was 2 eggs, lunch was a banana')).toEqual(first);
    expect(await meal('2 eggs for breakfast and a banana as a snack')).toEqual(first);
    expect(await meal('For breakfast I had 2 eggs and a banana')).toEqual([
      'breakfast',
      ['eggs', 'banana'],
      true,
      LOG_SAY.box,
    ]);
    const three = [...egg, { name: 'toast' }, { name: 'banana', amount: 1 }];
    expect(await meal('Breakfast was 2 eggs and toast, lunch was a banana', three)).toEqual([
      'breakfast',
      ['eggs', 'toast'],
      false,
      LOG_SAY.meal,
    ]);
    expect(await meal('2 eggs for breakfast, toast and a banana for lunch', three)).toEqual(first);
    const next = { time: '20:00', earlier: 'Breakfast was 2 eggs. Dinner is at 8' };
    expect((await make('ok, now lunch', [two[1]], next)).box?.meal).toBe('lunch');
    // Roman's line held the first meal only, or the next one.
    expect(await meal('Breakfast was 2 eggs, lunch was a banana', [two[1]])).toEqual([
      'lunch',
      ['banana'],
      true,
      LOG_SAY.box,
    ]);
  });

  it('a food list that does not answer is said, and no food is called missing', async () => {
    const { box } = service();
    jest.spyOn(box['food'], 'search').mockRejectedValue(new Error('down'));
    expect(
      await box.make(
        'member',
        { foods: egg },
        { message: 'two eggs', earlier: '', chatId: 'chat' },
        CLOCK,
      ),
    ).toEqual({ box: null, say: LOG_SAY.down, replaces: [] });
  });
});

describe('a correction', () => {
  const NOON = new Date(`${TODAY}T20:00:00Z`);
  const egg = builtInFood('Egg, whole, raw');
  /** "two eggs and toast" has a box in this chat; then `message` with Roman's line. `saved`: what was logged of it. */
  async function after(message: string, foods: Asked[], saved: ReturnType<typeof row>[] = []) {
    const { box: svc, messages } = service({}, saved);
    const send = async (id: string, text: string, line: Asked[], earlier: string) => {
      const made = await svc.make(
        'member',
        { foods: line, day: 'today' },
        { message: text, earlier, chatId: 'chat' },
        id === 'm1' ? CLOCK : { ...CLOCK, local_time: '12:10' },
      );
      if (!made.box) return made;
      messages.push({ id, user_id: 'member', session_id: 'chat', copilot: { box: made.box } });
      await svc.close('member', made.replaces);
      return made;
    };
    await send('m1', 'two eggs and toast', [{ name: 'eggs', amount: 2 }, { name: 'toast' }], '');
    const made = await send('m2', message, foods, 'two eggs and toast. What is for lunch?');
    const views = await svc.views('member', messages, NOON);
    return { made, first: views.get('m1'), next: views.get('m2') };
  }
  const shown = (v?: LogBoxView) => v?.lines.map((l) => `${l.key} ${l.asked} ${l.food?.label}`);
  const three = [{ name: 'eggs', amount: 3 }];

  it.each(['make it 3', 'sorry, 3 eggs', 'No, it was 3 eggs', '3 eggs, not 2'])(
    '%s: the new box takes the place of the one that waits, with its other foods',
    async (message) => {
      const { first, next } = await after(message, three);
      // The keys stay, so an old box that is still on a screen cannot log the eggs beside the new one.
      expect(shown(next)).toEqual(['m1:0 eggs 3 large', 'm1:1 toast 1 slice']);
      expect(next).toMatchObject({ state: 'waiting', meal: 'breakfast', day: TODAY });
      expect(first?.state).toBe('expired');
    },
  );

  it('another food in place of one, as Roman names it', async () => {
    const bagel = [{ name: 'bagel', amount: 1, instead_of: 'toast' }, { name: 'coffee' }];
    const { first, next } = await after('a bagel, not toast. And coffee', bagel);
    expect(shown(next)).toEqual(['m1:0 eggs 2 large', 'm1:1 bagel 1 bagel', 'm2:2 coffee 1 cup']);
    expect(first?.state).toBe('expired');
  });

  it('logged already: no second box, and the way to the entry', async () => {
    const { made, first } = await after('sorry, 3 eggs', three, [row('m1:0', egg)]);
    expect(made).toEqual({
      box: null,
      say: 'That is already logged. You can change it in Food, under Breakfast.',
      replaces: [],
    });
    expect(first).toMatchObject({ state: 'part' });
  });

  it('what was not logged of that box can still be changed', async () => {
    const toast = [{ name: 'toast', amount: 2, unit: 'slice' }];
    const { first, next } = await after('make that 2 slices', toast, [row('m1:0', egg)]);
    expect(shown(next)).toEqual(['m1:1 toast 2 slices']);
    expect(first).toMatchObject({ state: 'done', total: { kcal: 143 } });
  });

  it.each([
    ['I had 2 eggs for lunch', 2],
    ['and another egg', 1],
    ['No bread today, 2 eggs', 2],
    ['the same again for lunch', 2],
  ])('%s: that is more food, with a box of its own', async (message, amount) => {
    const { first, next } = await after(message, [{ name: 'eggs', amount }]);
    expect(next?.lines.map((l) => l.key)).toEqual(['m2:0']);
    expect(next?.meal).toBe('lunch');
    expect(first?.state).toBe('waiting');
  });
});

describe('how a box stands', () => {
  const NOON = new Date(`${TODAY}T20:00:00Z`);
  const two = async () =>
    (
      await make('2 eggs and a banana', [
        { name: 'eggs', amount: 2 },
        { name: 'banana', amount: 1 },
      ])
    ).box as StoredLogBox;
  const egg = builtInFood('Egg, whole, raw');
  const view = async (box: StoredLogBox, saved: ReturnType<typeof row>[], now = NOON) =>
    (
      await service({}, saved).box.views('member', [{ id: 'm1', copilot: { box } as never }], now)
    ).get('m1');

  it('is read from the client’s own rows by the key of each line', async () => {
    const box = await two();
    expect(await view(box, [])).toMatchObject({
      id: 'm1',
      state: 'waiting',
      total: { kcal: 248, protein_g: 14 },
    });
    const first = row('m1:0', egg, {
      quantity_multiplier: 1.5,
      original_quantity: 3,
      original_unit: 'serving',
      meal_type: 'lunch',
    });
    const part = await view(box, [first]);
    expect(part).toMatchObject({ state: 'part', meal: 'lunch', total: { kcal: 320 } });
    expect(part?.lines[0]).toMatchObject({
      entry_id: 'entry m1:0',
      food: { label: '3 large', kcal: 215 },
    });
    expect(part?.lines[1]).toMatchObject({ key: 'm1:1', entry_id: null });
    expect(await view(box, [{ ...first, user_id: 'somebody else' }])).toMatchObject({
      state: 'waiting',
    });
    expect(await view({ ...box, removed: [1] }, [first])).toMatchObject({
      state: 'done',
      total: { kcal: 215 },
    });
    expect(await view(box, [], new Date('2026-12-30T08:00:00Z'))).toMatchObject({
      state: 'expired',
    });
  });

  it('Not now and Remove are kept, for the client’s own box only', async () => {
    const { box: svc, messages } = service();
    messages.push({ id: 'm1', user_id: 'member', copilot: { box: await two() } });
    await expect(svc.dismiss('somebody else', 'm1')).rejects.toBeInstanceOf(NotFoundException);
    expect((await svc.dismiss('member', 'm1', [1])).lines.map((l) => l.removed)).toEqual([
      false,
      true,
    ]);
    expect(await svc.dismiss('member', 'm1')).toMatchObject({
      state: 'dismissed',
      total: { kcal: 143 },
    });
  });
});
