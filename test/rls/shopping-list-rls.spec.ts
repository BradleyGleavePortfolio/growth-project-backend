// SHOP-V1-BE-1, live on the replayed migration chain (20270502016000): the one shopping list. The real routes over the
// real services and SQL. The coach C has the clients K and M, the coach D has X; every case makes its own clients.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { ListsController } from '../../src/lists/lists.controller';
import { ListsService } from '../../src/lists/lists.service';
import { ShoppingListController } from '../../src/lists/shopping-list.controller';
import { ShoppingListService } from '../../src/lists/shopping-list.service';
import type { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('shopping-list-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const DAY = 86_400_000;
/** The server's day, or one so many days from it. */
const day = (plus = 0) => new Date(Date.now() + plus * DAY).toISOString().slice(0, 10);
const NUMBERS = { calories_kcal: 500, protein_g: 40, carbs_g: 50, fats_g: 15 };
const CHILI = [
  '1 1/2 lb ground beef (680 g)',
  '2 cans kidney beans (500 g), 15 oz each',
  'salt',
  '1 cup water',
];

(DB_URL ? describe : describe.skip)('SHOP-V1-BE-1: the one shopping list (live)', () => {
  // Two requests at once need two connections: CI gives the address with one.
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaClient({ datasources: { db: { url } } });
  const db = stub<PrismaService>(prisma);
  const plans = new RealMealPlansService(db);
  const old = new ListsController(new ListsService(db));
  const shop = new ShoppingListController(new ShoppingListService(db));
  const C = randomUUID();
  const D = randomUUID();
  let chili = '';

  const person = async (coach: string | null, role = 'student', id = randomUUID()) => {
    await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
      VALUES (${id}, ${`sub-${id}`}, ${`shop-${id}`}, 'Kim Lund', ${role}::"Role", ${coach})`;
    return id;
  };
  const by = async (id: string) =>
    stub<AuthedRequest>({ user: (await prisma.user.findUniqueOrThrow({ where: { id } })) as User });
  const list = async (id: string, date: unknown = day()) =>
    shop.list(await by(id), stub<string>(date));
  const change = async (id: string, body: { ids: string[]; is_checked?: boolean; off?: boolean }) =>
    shop.change(await by(id), body);
  const recipe = (title: string, more: Partial<Prisma.RecipeUncheckedCreateInput> = {}) =>
    prisma.recipe
      .create({
        data: {
          title,
          created_by_id: C,
          is_public: true,
          prep_time_min: 5,
          cook_time_min: 30,
          servings: 4,
          calories: 500,
          protein: 40,
          carbs: 50,
          fat: 15,
          ingredients: CHILI,
          instructions: ['Cook it.'],
          tags: ['dinner'],
          ...more,
        },
      })
      .then((r) => r.id);
  const meal = (name: string, items?: unknown, recipe_id?: string, coach_id: string = C) =>
    prisma.mealTemplate
      .create({
        data: { coach_id, name, recipe_id, ...NUMBERS, items: stub<Prisma.InputJsonValue>(items) },
      })
      .then((t) => t.id);
  const plan = (slots: [string, string][], coach_id: string = C) =>
    prisma.dailyMealPlan
      .create({
        data: {
          coach_id,
          name: 'Week',
          slots: {
            create: slots.map(([slot_label, meal_template_id], order) => ({
              slot_label,
              meal_template_id,
              order,
            })),
          },
        },
        include: { slots: { orderBy: { order: 'asc' } } },
      })
      .then((p) => ({ id: p.id, slots: p.slots.map((s) => s.id) }));
  const give = (
    plan_id: string,
    client_id: string,
    from: string,
    until?: string,
    coach: string = C,
  ) =>
    prisma.dailyMealPlanAssignment.create({
      data: {
        daily_meal_plan_id: plan_id,
        client_id,
        assigned_by_coach_id: coach,
        starts_on: new Date(from),
        ends_on: until ? new Date(until) : null,
      },
    });
  type List = Awaited<ReturnType<typeof list>>;
  const names = (l: List) => l.items.map((i) => i.name).sort();
  const ids = (l: List, name?: string) =>
    l.items.filter((i) => !name || i.name === name).map((i) => i.id);
  const daysOf = (l: List, name: string) =>
    l.items
      .filter((i) => i.name === name)
      .map((i) => l.meals.find((m) => m.id === i.meal_id)?.day)
      .sort();
  const RICE = [{ name: 'Rice', grams: 80, portion: '80 g' }];
  /** A client of C with rice for lunch on every day of the window. */
  const riceEveryDay = async () => {
    const k = await person(C);
    const p = await plan([['lunch', await meal('Rice bowl', RICE)]]);
    await give(p.id, k, day(-3));
    return { k, p };
  };

  beforeAll(async () => {
    // Only the date is held still: no midnight runs through a case, and the seven days run over a year's end.
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    jest.useFakeTimers({
      now: Date.parse('2026-12-28T12:00:00Z'),
      doNotFake: [...timers, ...ticks, 'performance', 'hrtime'],
    });
    await person(null, 'coach', C);
    await person(null, 'coach', D);
    chili = await recipe('Beef and Bean Chili');
  });
  afterAll(async () => {
    jest.useRealTimers();
    await prisma.$disconnect();
  });

  it("is one read: planned meals in the client's portion, the chosen recipe whole, what was typed on either old list", async () => {
    const k = await person(C);
    const [typed] = [
      await old.addItem(await by(k), 'grocery', { name: 'Paper towels, 2 rolls' }),
      await old.addItem(await by(k), 'shopping', { name: 'Coffee', quantity: 2, unit: 'bags' }),
    ];
    await shop.putRecipe(await by(k), chili);
    const own = [
      { name: 'Beef and Bean Chili', portion: '1.5 servings', quantity: 1.5, unit: 'serving' },
    ];
    const p = await plan([
      [
        'dinner',
        await meal(
          'Chili night',
          own.map((i) => ({ ...i, name: 'Chili night' })),
          chili,
        ),
      ],
      ['lunch', await meal('Rice bowl', RICE)],
      ['snack', await meal('Surprise')],
    ]);
    await give(p.id, k, day(1), day(2));

    const l = await list(k);
    expect(l.date).toBe(day());
    // Three meals a day are planned; the one without a recipe or a food brings nothing and is not named.
    expect(l.meals).toEqual(
      [day(1), day(2)].flatMap((on) => [
        {
          id: expect.any(String),
          day: on,
          slot_label: 'dinner',
          name: 'Chili night',
          recipe_id: chili,
          servings: 1.5,
          off: false,
        },
        {
          id: expect.any(String),
          day: on,
          slot_label: 'lunch',
          name: 'Rice bowl',
          recipe_id: null,
          servings: null,
          off: false,
        },
      ]),
    );
    expect(l.recipes).toEqual([
      { id: chili, title: 'Beef and Bean Chili', servings: 4, foods: 3, open: 3 },
    ]);
    const open = { is_checked: false, words: null };
    expect(l.items).toHaveLength(2 + 3 + 2 * (3 + 1));
    expect(l.items.filter((i) => !i.meal_id && !i.recipe_id)).toEqual([
      {
        ...open,
        id: expect.any(String),
        name: 'Coffee',
        quantity: 2,
        unit: 'bag',
        size: null,
        grams: null,
        meal_id: null,
        recipe_id: null,
        added_at: expect.any(Date),
      },
      {
        ...open,
        id: typed.id,
        name: 'Paper towels, 2 rolls',
        quantity: 1,
        unit: '',
        size: null,
        grams: null,
        meal_id: null,
        recipe_id: null,
        added_at: expect.any(Date),
      },
    ]);
    expect(l.items.filter((i) => i.recipe_id === chili)).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          ...open,
          name: 'ground beef',
          quantity: 1.5,
          unit: 'lb',
          grams: 680,
        }),
        expect.objectContaining({
          ...open,
          name: 'kidney beans',
          quantity: 2,
          unit: 'can',
          size: '15 oz',
        }),
        expect.objectContaining({ ...open, name: 'salt', quantity: null, unit: '' }),
      ]),
    );
    expect(l.items.filter((i) => i.meal_id === l.meals[0].id)).toEqual([
      expect.objectContaining({
        ...open,
        name: 'ground beef',
        quantity: 0.5625,
        unit: 'lb',
        recipe_id: null,
        added_at: null,
      }),
      expect.objectContaining({
        ...open,
        name: 'kidney beans',
        quantity: 0.75,
        unit: 'can',
        size: '15 oz',
      }),
      expect.objectContaining({ ...open, name: 'salt', quantity: null }),
    ]);
    expect(l.items.filter((i) => i.meal_id === l.meals[1].id)).toEqual([
      expect.objectContaining({ ...open, name: 'Rice', quantity: 80, unit: 'g', grams: 80 }),
    ]);
    expect(new Set(l.items.map((i) => i.id)).size).toBe(l.items.length);
  });

  it('names the same meals as GET /me/meal-plan/today on each of the seven days, and none after', async () => {
    const k = await person(C);
    const [a, b, c, gone, theirs] = await Promise.all(
      ['Oats', 'Soup', 'Stew', 'Old', 'Theirs'].map((n) => meal(n, RICE)),
    );
    const day1 = await plan([
      ['breakfast', a],
      ['lunch', b],
    ]);
    const later = await plan([['dinner', c]]);
    const away = await plan([['dinner', gone]]);
    await give(day1.id, k, day(-10), day(3));
    await give(day1.id, k, day(2), day(4)); // the same plan twice over two days: once on the list
    await give(later.id, k, day(4));
    await give(away.id, k, day(-10));
    await prisma.dailyMealPlan.update({
      where: { id: away.id },
      data: { archived_at: new Date() },
    });
    await give((await plan([['dinner', theirs]])).id, await person(C), day(-10));

    const l = await list(k);
    for (let n = 0; n < 7; n++) {
      const read = await plans.getTodayForClient(k, day(n));
      const seen = new Set(
        read.assignments.flatMap((x) => x.daily_meal_plan.slots.map((s) => s.meal_template.name)),
      );
      expect([
        day(n),
        l.meals
          .filter((m) => m.day === day(n))
          .map((m) => m.name)
          .sort(),
      ]).toEqual([day(n), [...seen].sort()]);
    }
    expect(new Set(l.meals.map((m) => m.day))).toEqual(new Set([0, 1, 2, 3, 4, 5, 6].map(day)));
  });

  it('a recipe the client cannot open brings nothing, as on the plan', async () => {
    const k = await person(C);
    await prisma.userProfile.create({ data: { user_id: k, dietary_restrictions: ['peanuts'] } });
    const satay = await recipe('Satay', { allergens: ['peanuts'], allergens_declared: true });
    const p = await plan([
      ['dinner', await meal('Satay night', undefined, satay)],
      ['lunch', await meal('Rice bowl', RICE)],
    ]);
    await give(p.id, k, day());
    expect(new Set(names(await list(k)))).toEqual(new Set(['Rice']));
    await expect(shop.putRecipe(await by(k), satay)).rejects.toMatchObject({
      status: 404,
      response: { code: 'RECIPE_HIDDEN_FOR_ALLERGENS' },
    });
  });

  it('a client who moved gets no recipe on the plan of the earlier coach, as on that plan', async () => {
    const k = await person(C);
    const oats = await recipe('Library oats', {
      ...{ created_by_id: null, library_key: `test/${randomUUID()}`, source_name: 'Test' },
      ...{ allergens: [], allergens_declared: true, ingredients: ['1 cup rolled oats'] },
    });
    for (const [coach, label] of [
      [C, 'breakfast'],
      [D, 'dinner'],
    ]) {
      const p = await plan([[label, await meal('Oats night', undefined, oats, coach)]], coach);
      await give(p.id, k, day(), day(), coach);
    }
    await prisma.user.update({ where: { id: k }, data: { coach_id: D } });
    expect((await list(k)).meals.map((m) => m.slot_label)).toEqual(['dinner']);
  });

  it('a tick stays for the day it was bought for; tomorrow only the new seventh day is open', async () => {
    const { k } = await riceEveryDay();
    await change(k, { ids: ids(await list(k)), is_checked: true });
    expect((await list(k)).items.every((i) => i.is_checked)).toBe(true);
    const next = await list(k, day(1));
    expect(next.items.filter((i) => i.is_checked)).toHaveLength(6);
    expect(daysOf({ ...next, items: next.items.filter((i) => !i.is_checked) }, 'Rice')).toEqual([
      day(7),
    ]);
    // The untick of one day is that day's alone.
    await change(k, { ids: [ids(await list(k))[0]], is_checked: false });
    expect((await list(k)).items.filter((i) => !i.is_checked)).toHaveLength(1);
  });

  it('"Take off" takes one planned meal\'s food off and leaves the plan; its Undo brings it back as it was', async () => {
    const { k, p } = await riceEveryDay();
    const before = await list(k);
    await change(k, { ids: [ids(before)[2]], is_checked: true });
    const [first, ...rest] = before.meals;
    const plan = () =>
      prisma.dailyMealPlan.findUniqueOrThrow({
        where: { id: p.id },
        include: { slots: true, assignments: true },
      });
    const was = await plan();
    await change(k, { ids: [first.id], off: true });
    const l = await list(k);
    expect(l.meals.map((m) => m.off)).toEqual([true, ...rest.map(() => false)]);
    expect(daysOf(l, 'Rice')).toEqual(rest.map((m) => m.day));
    expect(await plan()).toEqual(was);
    expect((await plans.getTodayForClient(k, day())).assignments).toHaveLength(1);
    await change(k, { ids: [first.id], off: false });
    const again = await list(k);
    expect(again.items.map((i) => [i.id, i.is_checked])).toEqual(
      before.items.map((i, n) => [i.id, n === 2]),
    );
  });

  it('a plan that changes changes the list by itself; what was typed, ticked for another meal or taken off stays', async () => {
    const k = await person(C);
    const [rice, soup, oats] = [
      await meal('Rice bowl', RICE),
      await meal('Soup', [{ name: 'Leek', portion: '1 leek' }]),
      await meal('Oats', [{ name: 'Oats', grams: 50 }]),
    ];
    const p = await plan([
      ['breakfast', oats],
      ['lunch', rice],
    ]);
    await give(p.id, k, day(), day());
    await old.addItem(await by(k), 'grocery', { name: 'Coffee' });
    const l = await list(k);
    await change(k, { ids: [...ids(l, 'Oats'), ...ids(l, 'Rice')], is_checked: true });
    await change(k, { ids: [l.meals.find((m) => m.name === 'Rice bowl')?.id ?? ''], off: true });
    const edit = (lunch: string) =>
      plans.updatePlan(C, p.id, {
        slots: [
          { meal_template_id: oats, slot_label: 'breakfast' },
          { meal_template_id: lunch, slot_label: 'lunch' },
        ],
      });
    // The meal in its place was never taken off, so its food is there, and open.
    await edit(soup);
    const now = await list(k);
    expect(now.items.map((i) => [i.name, i.is_checked]).sort()).toEqual([
      ['Coffee', false],
      ['Leek', false],
      ['Oats', true],
    ]);
    // The plan is over: only what the client typed is left.
    await plans.archivePlan(C, p.id);
    expect(names(await list(k))).toEqual(['Coffee']);
  });

  it('"Clear checked" clears planned, recipe and typed food at once, and its Undo brings all of it back ticked', async () => {
    const { k } = await riceEveryDay();
    await old.addItem(await by(k), 'grocery', { name: 'Coffee' });
    await old.addItem(await by(k), 'shopping', { name: 'Tea' });
    await shop.putRecipe(await by(k), chili);
    const bought = ids(await list(k)).filter((_, n) => n !== 1);
    await change(k, { ids: bought, is_checked: true });
    const before = await list(k);
    expect(await change(k, { ids: bought, off: true })).toEqual({ changed: bought.length });
    await change(k, { ids: bought, off: true }); // sent twice from the shop
    const cleared = await list(k);
    expect(cleared.items.map((i) => i.is_checked)).toEqual([false]);
    // The page of an older phone has them off as well.
    const rows = [
      ...(await old.getList(await by(k), 'grocery')),
      ...(await old.getList(await by(k), 'shopping')),
    ];
    expect(rows.filter((r) => r.is_checked)).toEqual([]);
    await change(k, { ids: bought, off: false });
    await change(k, { ids: bought, off: false });
    expect(await list(k)).toEqual(before);
  });

  it('what was taken off goes for good a day later, at the next read or change; what is off for a day to come stays off', async () => {
    const { k, p } = await riceEveryDay();
    const typed = await Promise.all(
      ['Tea', 'Coffee'].map(async (name) => old.addItem(await by(k), 'grocery', { name })),
    );
    const l = await list(k);
    await change(k, { ids: [...typed.map((r) => r.id), l.meals[6].id], off: true });
    const past = {
      user_id: k,
      day: new Date(day(-2)),
      slot_id: p.slots[0],
      part: 'old',
      off_to: 1,
    };
    await prisma.shoppingPlanMark.create({ data: past });
    await prisma.listItem.update({
      where: { id: typed[0].id },
      data: { off_at: new Date(Date.now() - DAY - 60_000) },
    });
    await list(k);
    expect((await prisma.listItem.findMany({ where: { user_id: k } })).map((r) => r.name)).toEqual([
      'Coffee',
    ]);
    expect(await prisma.shoppingPlanMark.findMany({ where: { user_id: k } })).toEqual([
      expect.objectContaining({ day: new Date(day(6)), off_to: 1 }),
    ]);
    await prisma.shoppingPlanMark.create({ data: past });
    await prisma.listItem.update({
      where: { id: typed[1].id },
      data: { off_at: new Date(Date.now() - DAY - 60_000) },
    });
    await change(k, { ids: [l.meals[5].id], off: true });
    expect(await prisma.listItem.count({ where: { user_id: k } })).toBe(0);
    expect((await list(k)).meals.map((m) => m.off)).toEqual([
      false,
      false,
      false,
      false,
      false,
      true,
      true,
    ]);
  });

  it('two clients and a coach: each has their own list, and foreign or unknown ids are left out without an error', async () => {
    const lunch = await meal('Rice bowl', RICE);
    const shared = await plan([['lunch', lunch]]);
    const [k, m, x] = [await person(C), await person(C), await person(D)];
    await give(shared.id, k, day());
    await give(shared.id, m, day(), day(1));
    await old.addItem(await by(k), 'grocery', { name: 'Coffee' });
    await old.addItem(await by(m), 'grocery', { name: 'Tea' });
    const [ofK, ofM] = [await list(k), await list(m)];
    expect(names(ofM)).toEqual(['Rice', 'Rice', 'Tea']);

    // The plan is the same, so are its ids: a tick is of the person who sends it.
    await change(k, { ids: ids(ofK, 'Rice'), is_checked: true });
    expect(await list(m)).toEqual(ofM);
    // M has the plan for two days: of K's seven, M can tick those two, and none of K's own rows.
    expect(
      await change(m, {
        ids: [...ids(ofK), 'nothing', randomUUID(), ids(ofM, 'Tea')[0]],
        is_checked: true,
      }),
    ).toEqual({ changed: 3 });
    expect((await list(m)).items.map((i) => i.is_checked)).toEqual([true, true, true]);
    expect((await list(k)).items.filter((i) => !i.is_checked).map((i) => i.name)).toEqual([
      'Coffee',
    ]);
    expect(await prisma.shoppingPlanMark.count({ where: { user_id: m } })).toBe(2);

    for (const other of [x, C, D]) {
      expect(await list(other)).toEqual({ date: day(), meals: [], recipes: [], items: [] });
      expect(
        await change(other, { ids: [...ids(ofK), ...ofK.meals.map((i) => i.id)], off: true }),
      ).toEqual({ changed: 0 });
    }
    expect(names(await list(k))).toEqual(names(ofK));
    expect(await prisma.shoppingPlanMark.count({ where: { user_id: { in: [x, C, D] } } })).toBe(0);
    // A recipe of a coach the client is not with.
    await expect(shop.putRecipe(await by(x), chili)).rejects.toMatchObject({ status: 404 });
  });

  it('a plan id for a day outside the window, or for food that is not on the plan, writes nothing', async () => {
    const { k } = await riceEveryDay();
    const [id] = ids(await list(k));
    const forged = [
      id.replace(day(), day(40)),
      id.replace(day(), day(-5)),
      id.replace(/\.[0-9a-f]{16}\./, `.${'0'.repeat(16)}.`),
    ];
    expect(await change(k, { ids: forged, off: true })).toEqual({ changed: 0 });
    expect(await prisma.shoppingPlanMark.count({ where: { user_id: k } })).toBe(0);
  });

  it('a tick that meets the coach taking that meal off the plan is left out, not an error', async () => {
    const { k, p } = await riceEveryDay();
    const all = ids(await list(k));
    let answer: Promise<unknown> = Promise.resolve();
    await prisma.$transaction(async (tx) => {
      await tx.dailyMealPlanSlot.delete({ where: { id: p.slots[0] } });
      answer = change(k, { ids: all, is_checked: true });
      // Until the change has read the plan as it was and waits for this one to end.
      const waits = () => tx.$queryRaw<unknown[]>`
        SELECT 1 FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      for (let n = 0; n < 100 && (await waits()).length === 0; n++)
        await new Promise((done) => setTimeout(done, 20));
      expect(await waits()).toHaveLength(1);
    });
    expect(await answer).toEqual({ changed: 0 });
    expect((await list(k)).items).toEqual([]);
  });

  it('a recipe is on the list once, also when two phones ask at the same time, and goes off as one thing', async () => {
    const k = await person(C);
    const me = await by(k);
    const answers = await Promise.all([1, 2, 3, 4].map(() => shop.putRecipe(me, chili)));
    expect(answers.map((a) => a.added).sort()).toEqual([0, 0, 0, 3]);
    await shop.putRecipe(await by(k), chili);
    const l = await list(k);
    expect(names(l)).toEqual(['ground beef', 'kidney beans', 'salt']);
    // An older phone reads the lines as it wrote them itself.
    expect(
      (await old.getList(await by(k), 'grocery')).map((r) => [r.name, r.quantity, r.unit]).sort(),
    ).toEqual([
      ['1 1/2 lb ground beef (680 g)', 1, null],
      ['2 cans kidney beans (500 g), 15 oz each', 1, null],
      ['salt', 1, null],
    ]);
    await change(k, { ids: ids(l), off: true });
    expect((await list(k)).recipes).toEqual([]);
    await shop.putRecipe(await by(k), chili);
    expect(names(await list(k))).toEqual(names(l));
  });

  it('a recipe chosen again adds the foods that no longer stand open, and the read says how many do', async () => {
    const k = await person(C);
    const oil = '1 tbsp olive oil (14 g)';
    const r = await recipe('Weekly chili', { ingredients: [...CHILI.slice(0, 2), oil] });
    const put = async () => shop.putRecipe(await by(k), r);
    const state = async () => {
      const l = await list(k);
      const open = names({ ...l, items: l.items.filter((i) => !i.is_checked) });
      return [l.recipes.map((x) => [x.foods, x.open]), open];
    };
    const all = ['ground beef', 'kidney beans', 'olive oil'];
    await put();
    // Bought and cleared; the oil that is at home was never ticked. The week after:
    const l = await list(k);
    const bought = [...ids(l, 'ground beef'), ...ids(l, 'kidney beans')];
    await change(k, { ids: bought, is_checked: true, off: true });
    await prisma.listItem.updateMany({
      where: { user_id: k, off_at: { not: null } },
      data: { off_at: new Date(Date.now() - 7 * DAY) },
    });
    expect(await state()).toEqual([[[3, 1]], ['olive oil']]);
    expect(await put()).toEqual({ added: 2 });
    expect(await state()).toEqual([[[3, 3]], all]);
    expect(await put()).toEqual({ added: 0 });
    // All of it ticked and nothing cleared: what is ticked stays beside the new rows.
    await change(k, { ids: ids(await list(k)), is_checked: true });
    expect(await state()).toEqual([[[3, 0]], []]);
    expect(await put()).toEqual({ added: 3 });
    expect(await state()).toEqual([[[3, 3]], all]);
    expect((await list(k)).items).toHaveLength(6);
    // The coach no longer shows the recipe: nobody can say how many foods it has.
    await prisma.recipe.update({ where: { id: r }, data: { is_public: false } });
    expect((await list(k)).recipes).toEqual([
      { id: r, title: null, servings: null, foods: null, open: 3 },
    ]);
  });

  it('rows of an older phone are the same foods, and its "onion, 1" keeps the 1 of the line "1 onion"', async () => {
    const k = await person(C);
    const r = await recipe('Soup', { ingredients: ['1 onion', '2 cups rice', 'salt'] });
    const rows = [
      { name: 'onion', quantity: 1 },
      { name: 'rice', quantity: 2, unit: 'cup' },
    ];
    await old.bulkAdd(await by(k), 'grocery', {
      items: [...rows, { name: 'salt' }].map((row) => ({ ...row, source_recipe_id: r })),
    });
    const l = await list(k);
    expect(l.recipes).toEqual([expect.objectContaining({ foods: 3, open: 3 })]);
    const amount = (name: string) => l.items.find((i) => i.name === name)?.quantity;
    expect([amount('onion'), amount('rice'), amount('salt')]).toEqual([1, 2, null]);
    expect(await shop.putRecipe(await by(k), r)).toEqual({ added: 0 });
  });

  describe('the coach changes an amount after the food was bought', () => {
    /** The week's rice at 80 g a day, as a client sees and ticks it; `set` is the coach's change. */
    const week = async () => {
      const k = await person(C);
      const t = await meal('Rice bowl', RICE);
      await give((await plan([['lunch', t]])).id, k, day(-3));
      const set = (grams: number) =>
        plans.updateTemplate(C, t, { items: [{ name: 'Rice', grams, portion: `${grams} g` }] });
      return { k, set };
    };
    const sum = (l: List) => {
      const of = (is: boolean) => l.items.filter((i) => i.is_checked === is);
      return [true, false].map((is) => of(is).reduce((n, i) => n + (i.quantity ?? 0), 0));
    };

    it('the same or less stays ticked, and of more only the difference is open', async () => {
      const { k, set } = await week();
      const first = await list(k);
      await change(k, { ids: ids(first), is_checked: true });
      await set(70);
      expect(sum(await list(k))).toEqual([490, 0]);
      await set(90);
      const more = await list(k);
      expect(sum(more)).toEqual([560, 70]);
      // What was bought keeps its id; the difference has its own.
      expect(ids({ ...more, items: more.items.filter((i) => i.is_checked) })).toEqual(ids(first));
      expect(new Set(ids(more)).size).toBe(14);
      const open = more.items.filter((i) => !i.is_checked);
      expect(open[0]).toMatchObject({ name: 'Rice', quantity: 10, unit: 'g', grams: 10 });
      await change(k, { ids: open.map((i) => i.id), is_checked: true });
      await change(k, { ids: open.map((i) => i.id), is_checked: true }); // sent twice from the shop
      expect(sum(await list(k))).toEqual([630, 0]);
      await change(k, { ids: open.map((i) => i.id), is_checked: false });
      expect(sum(await list(k))).toEqual([560, 70]);
      // One line on the phone is both parts: they come in one call, in any order.
      const both = [...open.map((i) => i.id), ...ids(first)];
      await change(k, { ids: both, is_checked: false });
      expect(sum(await list(k))).toEqual([0, 630]);
      await change(k, { ids: both, is_checked: true });
      expect(sum(await list(k))).toEqual([630, 0]);
    });

    it('what was bought and cleared does not come back either, and its Undo brings back what it cleared', async () => {
      const { k, set } = await week();
      const bought = ids(await list(k));
      await change(k, { ids: bought, is_checked: true });
      await change(k, { ids: bought, off: true });
      await set(70);
      expect(sum(await list(k))).toEqual([0, 0]);
      await set(90);
      expect(sum(await list(k))).toEqual([0, 70]);
      await change(k, { ids: bought, off: false });
      expect(sum(await list(k))).toEqual([560, 70]);
    });

    it('a tick made in the shop without a signal counts for the amount the client saw', async () => {
      const { k, set } = await week();
      const seen = ids(await list(k));
      await set(90);
      expect(await change(k, { ids: seen, is_checked: true })).toEqual({ changed: 7 });
      expect(sum(await list(k))).toEqual([560, 70]);
    });

    it('two phones tick at the same time, one before and one after the change: the larger amount counts', async () => {
      const { k, set } = await week();
      const before = ids(await list(k));
      await set(90);
      const now = ids(await list(k));
      await Promise.all([now, before, before].map((i) => change(k, { ids: i, is_checked: true })));
      expect(sum(await list(k))).toEqual([630, 0]);
    });
  });

  it('a food saved from a meal the plan now brings by itself stands once, and is still saved', async () => {
    const { k, p } = await riceEveryDay();
    const saved = [
      {
        name: 'Rice',
        quantity: 80,
        unit: 'g',
        source_plan_slot_id: p.slots[0],
        source_recipe_id: chili,
      },
    ];
    await old.bulkAdd(await by(k), 'grocery', {
      items: [...saved, { ...saved[0], name: 'Lime', source_recipe_id: undefined }],
    });
    const l = await list(k);
    expect(l.items.filter((i) => i.name === 'Rice')).toHaveLength(7);
    expect(l.items.filter((i) => !i.meal_id).map((i) => i.name)).toEqual(['Lime']);
    expect(l.recipes).toEqual([]);
    await plans.archivePlan(C, p.id);
    expect(names(await list(k))).toEqual(['Lime', 'Rice']);
  });

  it("the phone's own day: today and one day around it, no other", async () => {
    const { k } = await riceEveryDay();
    for (const n of [-1, 0, 1]) {
      const l = await list(k, day(n));
      expect(l.meals.map((m) => m.day)).toEqual([0, 1, 2, 3, 4, 5, 6].map((plus) => day(n + plus)));
      expect(await change(k, { ids: ids(l), is_checked: true })).toEqual({ changed: 7 });
    }
    expect((await shop.list(await by(k))).date).toBe(day());
    for (const bad of [day(2), day(-2), '2030-01-01', 'today', '2027-13-01', '', [day(), day()]])
      await expect(list(k, bad)).rejects.toMatchObject({
        status: 400,
        response: { code: 'SHOPPING_LIST_DAY' },
      });
  });

  it('the two lists of older phones answer as before: the same fields, and an added item never joins a row that is off', async () => {
    const k = await person(C);
    const FIELDS = [
      'added_at',
      'id',
      'is_checked',
      'list_type',
      'name',
      'quantity',
      'source_plan_slot_id',
      'source_recipe_id',
      'unit',
      'user_id',
    ];
    const row = await old.addItem(await by(k), 'grocery', { name: 'Coffee' });
    const joined = await old.addItem(await by(k), 'grocery', { name: 'coffee' });
    const ticked = await old.updateItem(await by(k), row.id, { is_checked: false });
    const [read] = await old.getList(await by(k), 'grocery');
    for (const r of [row, joined, ticked, read]) expect(Object.keys(r).sort()).toEqual(FIELDS);
    expect(read).toMatchObject({ id: row.id, quantity: 2 });
    await change(k, { ids: [row.id], off: true });
    const fresh = await old.addItem(await by(k), 'grocery', { name: 'Coffee' });
    expect(fresh.id).not.toBe(row.id);
    expect((await old.getList(await by(k), 'grocery')).map((r) => r.id)).toEqual([fresh.id]);
    // "Clear checked" of an older phone counts and deletes what it shows.
    await change(k, { ids: [row.id], is_checked: true });
    expect(await old.clearChecked(await by(k), 'grocery')).toEqual({ deleted: 0 });
  });

  it('a client who moved keeps what they ticked when the earlier coach edits the plan', async () => {
    const { k, p } = await riceEveryDay();
    const l = await list(k);
    await change(k, { ids: [ids(l)[1]], is_checked: true });
    await change(k, { ids: [l.meals[0].id], off: true });
    await prisma.user.update({ where: { id: k }, data: { coach_id: D } });
    await plans.updatePlan(C, p.id, {
      slots: [{ meal_template_id: await meal('Soup', RICE), slot_label: 'dinner' }],
    });
    const held = await list(k);
    expect(held.meals.map((m) => [m.name, m.off])).toEqual(
      l.meals.map((m, n) => [m.name, n === 0]),
    );
    expect(held.items.map((i) => i.is_checked)).toEqual([true, false, false, false, false, false]);
  });

  describe('row security', () => {
    const as = <T>(
      id: string,
      dbRole: string,
      query: (tx: Prisma.TransactionClient) => Promise<T>,
    ) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${dbRole}`);
        await tx.$executeRawUnsafe(
          `SELECT set_config('request.jwt.claims', $1, true)`,
          JSON.stringify({ sub: `sub-${id}`, role: dbRole }),
        );
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id);
        return query(tx);
      });
    const failed = (work: Promise<unknown>) =>
      work.then(
        () => 'no error',
        (e: { code?: string; meta?: { code?: string } }) =>
          e.code === 'P2010' ? e.meta?.code : e.code,
      );

    it('a client reads only their own marks, the coach none, and nobody writes past the server', async () => {
      const { k, p } = await riceEveryDay();
      const m = await person(C);
      await give(p.id, m, day());
      for (const id of [k, m])
        await change(id, { ids: [ids(await list(id))[0]], is_checked: true });
      const read = (id: string, role = 'authenticated') =>
        as(
          id,
          role,
          (tx) =>
            tx.$queryRaw<
              { user_id: string }[]
            >`SELECT "user_id" FROM "ShoppingPlanMark" WHERE "slot_id" = ${p.slots[0]}`,
        );
      expect(await read(k)).toEqual([{ user_id: k }]);
      expect(await read(m)).toEqual([{ user_id: m }]);
      expect(await read(C)).toEqual([]);
      expect(await failed(read(k, 'anon'))).toBe('42501');
      expect(
        await failed(
          as(
            k,
            'authenticated',
            (tx) =>
              tx.$executeRaw`INSERT INTO "ShoppingPlanMark" ("user_id", "day", "slot_id", "part") VALUES (${k}, CURRENT_DATE, ${p.slots[0]}, 'x')`,
          ),
        ),
      ).toBe('42501');
      const touched = await as(
        k,
        'authenticated',
        (tx) =>
          tx.$executeRaw`UPDATE "ShoppingPlanMark" SET "off_to" = 1 WHERE "slot_id" = ${p.slots[0]}`,
      );
      expect(touched).toBe(0);
      expect(
        await as(
          k,
          'authenticated',
          (tx) => tx.$executeRaw`DELETE FROM "ShoppingPlanMark" WHERE "slot_id" = ${p.slots[0]}`,
        ),
      ).toBe(0);
    });
  });
});
