/**
 * CHAIN-FOODS-BE, the live half of test/chain-foods.spec.ts: the real FoodService, LogService and SavedFoodsService on
 * Postgres. A restaurant's food is stored when it is logged, once however many log it, and a meal logged earlier keeps its
 * numbers when the file changes. Every outside service refuses. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import {
  CHAIN_ID_PREFIX,
  chainFoodRow,
  chainMenus,
  storeChainFood,
  type ChainFood,
} from '../../src/food/chain-foods';
import { CHAIN_TAG } from '../../src/food/food-truth';
import { FoodService } from '../../src/food/food.service';
import type { LogFoodDto } from '../../src/log/log.dto';
import { LogService } from '../../src/log/log.service';
import { SavedFoodsService } from '../../src/log/saved-foods.service';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('chain-foods-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const NUGGETS = 'chick-fil-a-nuggets-8-count';
const DAY = '2026-12-30';

(DB_URL ? describe : describe.skip)('CHAIN-FOODS-BE on Postgres', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const food = new FoodService(prisma);
  const deps = [{ capture: jest.fn() }, { emit: jest.fn() }, { invalidateForUser: jest.fn() }].map(
    (d) => stub<never>(d),
  );
  const log = new LogService(prisma, food, deps[0], deps[1], deps[2]);
  const saved = new SavedFoodsService(prisma, food, deps[0], deps[1], deps[2]);
  const [amy, ben] = [randomUUID(), randomUUID()]; // fictional members, fresh ids per run
  const outside = jest
    .spyOn(global, 'fetch')
    .mockResolvedValue(new Response('{}', { status: 503 }));
  const logOne = (who: string, food_item_id: string) =>
    log.logFood(
      who,
      stub<LogFoodDto>({ food_item_id, date: DAY, quantity_multiplier: 2, meal_type: 'lunch' }),
    );
  const copies = () => prisma.foodItem.findMany({ where: { tags: { has: `chain:${NUGGETS}` } } });
  const wipe = async () => {
    await prisma.loggedFoodEntry.deleteMany({ where: { user_id: { in: [amy, ben] } } });
    await prisma.foodFavorite.deleteMany({ where: { user_id: { in: [amy, ben] } } });
    await prisma.foodItem.deleteMany({ where: { tags: { has: CHAIN_TAG } } });
  };

  beforeAll(async () => {
    await prisma.user.createMany({
      data: [amy, ben].map((id) => ({
        id,
        supabase_id: randomUUID(),
        email: `${id}@example.test`,
        name: 'Test member',
      })),
    });
  });
  beforeEach(() => outside.mockClear());
  afterEach(wipe);
  afterAll(async () => {
    outside.mockRestore();
    await prisma.user.deleteMany({ where: { id: { in: [amy, ben] } } });
    await prisma.$disconnect();
  });

  it('logs the food a search found, with its own numbers, and asks nobody', async () => {
    const [first] = (await food.search('chick fil a nuggets', 10, amy)).results;
    expect(first.id).toBe(CHAIN_ID_PREFIX + NUGGETS);
    const entry = await logOne(amy, first.id);
    const item = await prisma.foodItem.findUniqueOrThrow({ where: { id: entry.food_item_id } });
    expect(item).toMatchObject({
      name: 'Chick-fil-A Nuggets, 8 count',
      brand_or_restaurant: 'Chick-fil-A',
      serving_description: '8 count (113 g)',
      nutrient_basis: 'PER_SERVING',
      calories: 250,
      created_by_user_id: null,
    });
    expect((await log.getDaily(amy, DAY)).entries).toHaveLength(1);
    const [day] = await log.getWeekly(amy, DAY);
    expect([day.calories, day.protein_g]).toEqual([500, 54]);
    expect(outside).not.toHaveBeenCalled();
  });

  it('stores one row when two people log it at once', async () => {
    const id = CHAIN_ID_PREFIX + NUGGETS;
    const entries = await Promise.all([amy, ben, amy, ben].map((who) => logOne(who, id)));
    expect(new Set(entries.map((e) => e.food_item_id)).size).toBe(1);
    expect(await copies()).toHaveLength(1);
  });

  it('keeps a logged meal as it was when the file changes later', async () => {
    const entry = await logOne(amy, CHAIN_ID_PREFIX + NUGGETS);
    const before = await copies();
    const now = chainMenus();
    const later = stub<ChainFood>({ ...now.foods.get(NUGGETS), kcal: 260, fiber_g: undefined });
    const menus = { ...now, foods: new Map([[NUGGETS, later]]) };
    const next = await storeChainFood(prisma, CHAIN_ID_PREFIX + NUGGETS, menus);
    expect(next).not.toBe(entry.food_item_id);
    expect((await copies()).filter((c) => c.id === entry.food_item_id)).toEqual(before);
    const changed = await prisma.foodItem.findUniqueOrThrow({ where: { id: next } });
    expect([changed.calories, changed.fiber_g]).toEqual([260, null]);
    const [day] = await log.getWeekly(amy, DAY);
    expect(day.calories).toBe(500);
  });

  it('shows a stored food once: the search answers from the file and leaves the copy out', async () => {
    const { food_item_id } = await logOne(amy, CHAIN_ID_PREFIX + NUGGETS);
    const ids = async (typed: string) =>
      (await food.search(typed, 100, ben)).results.map((f) => f.id);
    const chain = await ids('chick fil a nuggets');
    expect(chain.filter((id) => id === CHAIN_ID_PREFIX + NUGGETS)).toHaveLength(1);
    expect(chain).not.toContain(food_item_id);
    expect(await ids('nuggets')).not.toContain(food_item_id); // names no chain: the shared catalog answers
    expect(await ids('')).not.toContain(food_item_id); // the first list, before anything is typed
  });

  it("changes nothing for shared rows that are no chain's: tags NULL are found, 2,100 kcal nobody weighed are not", async () => {
    const [plain, heavy] = [randomUUID(), randomUUID()];
    const row = { category: 'generic' as const, nutrient_basis: 'PER_SERVING' as const };
    const one = {
      ...row,
      serving_description: '1 plate',
      serving_size_grams: 0,
      search_aliases: [],
    };
    await prisma.foodItem.createMany({
      data: [
        {
          ...one,
          id: plain,
          name: 'Zorbel stew',
          calories: 300,
          protein_g: 20,
          carbs_g: 30,
          fat_g: 11,
        },
        {
          ...one,
          id: heavy,
          name: 'Zorbel feast',
          calories: 2100,
          protein_g: 90,
          carbs_g: 210,
          fat_g: 100,
        },
      ],
    });
    try {
      await prisma.$executeRaw`UPDATE "FoodItem" SET "tags" = NULL WHERE "id" = ${plain}`;
      const found = (await food.search('zorbel', 20, ben)).results.map((f) => f.id);
      expect([found.includes(plain), found.includes(heavy)]).toEqual([true, false]);
      await expect(logOne(ben, heavy)).rejects.toThrow();
    } finally {
      await prisma.foodItem.deleteMany({ where: { id: { in: [plain, heavy] } } });
    }
  });

  it('logs and saves a stored food again by its own id, one without a weight too', async () => {
    const chipotle = [...chainMenus().foods.values()].filter((f) => f.chain === 'Chipotle');
    for (const f of [chainMenus().foods.get(NUGGETS), ...chipotle.slice(0, 40)]) {
      const { food_item_id } = await logOne(amy, `${CHAIN_ID_PREFIX}${f?.key}`);
      expect(food_item_id).toBe(chainFoodRow(stub<ChainFood>(f)).id);
      expect((await logOne(ben, food_item_id)).food_item_id).toBe(food_item_id);
    }
    await saved.addFavorite(amy, `${CHAIN_ID_PREFIX}${NUGGETS}`);
    expect(await prisma.foodFavorite.count({ where: { user_id: amy } })).toBe(1);
    expect(outside).not.toHaveBeenCalled();
  });

  it('answers "Food not found" for a key the file does not hold, which the phone keeps as final', async () => {
    await expect(logOne(amy, 'chain_no-such-food')).rejects.toMatchObject({ status: 404 });
  });
});
