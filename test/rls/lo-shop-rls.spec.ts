// LO seat, round 1: the B cases only; the helpers are those of shopping-list-rls.spec.ts.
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

(DB_URL ? describe : describe.skip)('LO round 1, backend#1500: a second week (live)', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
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
  const RICE = [{ name: 'Rice', grams: 80, portion: '80 g' }];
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

  const WEEK = [
    '1 1/2 lb ground beef (680 g)',
    '2 cans kidney beans (500 g), 15 oz each',
    '1 tbsp olive oil (14 g)',
  ];
  const open = (l: List) => l.items.filter((i) => !i.is_checked).map((i) => i.name);

  it('B1 a recipe chosen again the week after: bought and cleared, the oil at home never ticked', async () => {
    const k = await person(C);
    const r = await recipe('Weekly chili', { ingredients: WEEK });
    await shop.putRecipe(await by(k), r);
    const l = await list(k);
    const bought = [...ids(l, 'ground beef'), ...ids(l, 'kidney beans')];
    await change(k, { ids: bought, is_checked: true });
    await change(k, { ids: bought, off: true });
    await prisma.listItem.updateMany({
      where: { user_id: k, off_at: { not: null } },
      data: { off_at: new Date(Date.now() - 7 * DAY) },
    });
    await shop.putRecipe(await by(k), r);
    expect(open(await list(k)).sort()).toEqual(['ground beef', 'kidney beans', 'olive oil']);
  });

  it('B1 the same with everything ticked and nothing cleared', async () => {
    const k = await person(C);
    const r = await recipe('Weekly chili', { ingredients: WEEK });
    await shop.putRecipe(await by(k), r);
    await change(k, { ids: ids(await list(k)), is_checked: true });
    await shop.putRecipe(await by(k), r);
    expect(open(await list(k)).sort()).toEqual(['ground beef', 'kidney beans', 'olive oil']);
  });

  it.each([
    [70, 0],
    [90, 70],
  ])(
    'B2 seven days of rice, 80 g each, are bought; the coach sets %i g: %i g still to buy',
    async (grams, toBuy) => {
      const k = await person(C);
      const t = await meal('Rice bowl', RICE);
      await give((await plan([['lunch', t]])).id, k, day(-3));
      await change(k, { ids: ids(await list(k)), is_checked: true });
      await plans.updateTemplate(C, t, { items: [{ name: 'Rice', grams, portion: `${grams} g` }] });
      const left = (await list(k)).items.filter((i) => !i.is_checked);
      expect(left.reduce((sum, i) => sum + (i.quantity ?? 0), 0)).toBe(toBuy);
    },
  );
});
