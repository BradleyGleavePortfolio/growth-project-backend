import { NotFoundException } from '@nestjs/common';
import type { PrismaService } from '../../src/prisma.service';
import { LOG_SAY, splitLogReply, type LogLine, type StoredLogBox } from '../../src/copilot/log-box';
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
type Asked = { name: string; amount?: number; unit?: string };
interface Setup {
  logged?: FoodRow[];
  mine?: FoodRow[];
  earlier?: string;
  day?: string;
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
function service({ logged = [], mine = [] }: Setup = {}, saved: ReturnType<typeof row>[] = []) {
  const messages: { id: string; user_id: string; copilot: unknown }[] = [];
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
      update: async ({ where, data }: { where: { id: string }; data: { copilot: unknown } }) =>
        Object.assign(messages.find((m) => m.id === where.id) ?? {}, data),
    },
  };
  return { box: new LogBoxService(stub<PrismaService>(prisma), foodSearch(prisma)), messages };
}
const make = (message: string, foods: Asked[], setup: Setup = {}) => {
  const line = splitLogReply(`<log>${JSON.stringify({ foods, day: setup.day })}</log>`).asked;
  return service(setup).box.make('member', line, { message, earlier: setup.earlier ?? '' }, CLOCK);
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
    expect(await make(message, egg)).toEqual({ box: null, say: LOG_SAY.none });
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

  it('today unless another day is said, up to 7 days back', async () => {
    const day = async (message: string, asked?: string) =>
      (await make(message, egg, { day: asked })).box?.day;
    expect(await day('two eggs', 'yesterday')).toBe(TODAY);
    expect(await day('yesterday I had two eggs')).toBe('2026-12-27');
    expect(await day('two eggs last Friday', '2026-12-25')).toBe('2026-12-25');
    expect(await make('two eggs on December 1', egg, { day: '2026-12-01' })).toEqual({
      box: null,
      say: LOG_SAY.day,
    });
    expect(await make('two eggs tomorrow, log it', egg, { day: '2026-12-29' })).toEqual({
      box: null,
      say: LOG_SAY.day,
    });
  });

  it('the meal that was said, else that of the hour', async () => {
    expect((await make('two eggs for dinner', egg)).box?.meal).toBe('dinner');
    expect((await make('two eggs', egg)).box?.meal).toBe('breakfast');
  });

  it('a food list that does not answer is said, and no food is called missing', async () => {
    const { box } = service();
    jest.spyOn(box['food'], 'search').mockRejectedValue(new Error('down'));
    expect(
      await box.make('member', { foods: egg }, { message: 'two eggs', earlier: '' }, CLOCK),
    ).toEqual({ box: null, say: LOG_SAY.down });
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
