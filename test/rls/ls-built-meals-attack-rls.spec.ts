import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import {
  ERASURE_MANIFEST,
  executeErasureManifest,
} from '../../src/account-deletion/account-deletion.manifest';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import { FoodService } from '../../src/food/food.service';
import type { BuiltMealDto, LogBuiltMealDto } from '../../src/log/built-meals.dto';
import { BuiltMealsService } from '../../src/log/built-meals.service';
import { LogService } from '../../src/log/log.service';
import { SavedFoodsService } from '../../src/log/saved-foods.service';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const BOWL: BuiltMealDto = {
  chain: 'chipotle',
  start: 'bowl',
  picks: [{ part: 'chicken' }, { part: 'white-rice' }],
};
const WITH_GUAC: BuiltMealDto = { ...BOWL, picks: [...BOWL.picks, { part: 'guacamole' }] };

(DB_URL ? describe : describe.skip)('LS: built meals under attack', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const food = new FoodService(prisma);
  const ai = stub<ClientAIContextService>({ invalidateForUser: jest.fn() });
  const analytics = stub<AnalyticsService>({ capture: jest.fn() });
  const ptm = stub<PtmService>({ emit: jest.fn() });
  const log = new LogService(prisma, food, analytics, ptm, ai);
  const built = new BuiltMealsService(prisma, log, ai);
  const saved = new SavedFoodsService(prisma, food, analytics, ptm, ai);
  const person = async (role: 'student' | 'coach' = 'student') => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: randomUUID(), email: `${id}@example.test`, name: 'LS person', role },
    });
    return id;
  };
  const body = (meal: BuiltMealDto, more: Partial<LogBuiltMealDto> = {}): LogBuiltMealDto => ({
    ...meal,
    date: '2027-01-04',
    meal_type: 'lunch',
    client_uuid: randomUUID(),
    ...more,
  });
  const counts = async (who: string) => [
    await prisma.loggedFoodEntry.count({ where: { user_id: who } }),
    await prisma.foodItem.count({ where: { created_by_user_id: who } }),
    await prisma.builtMeal.count({ where: { user_id: who } }),
  ];
  const erase = (who: string, manifest = ERASURE_MANIFEST) =>
    prisma.$transaction(
      (tx: Prisma.TransactionClient) =>
        executeErasureManifest(
          tx,
          {
            userId: who,
            email: `${who}@example.test`,
            tombstoneEmail: `${randomUUID()}@example.test`,
            now: new Date(),
          },
          manifest,
        ),
      { timeout: 60_000 },
    );
  afterAll(() => prisma.$disconnect());

  it('A1 the very first meal, one key, six sends at once: one line, one food, one row', async () => {
    const who = await person();
    const same = body(BOWL);
    const all = await Promise.all(Array.from({ length: 6 }, () => built.add(who, same)));
    expect(new Set(all.map((x) => x.entry.id)).size).toBe(1);
    expect(await counts(who)).toEqual([1, 1, 1]);
  });

  it('A2 a private built food of another client cannot be logged, opened, favourited or kept in a meal', async () => {
    const [a, b] = [await person(), await person()];
    const id = (await built.add(a, body(BOWL))).entry.food_item_id;
    expect(await food.getById(id, a)).not.toBeNull();
    expect(await food.getById(id, b)).toBeNull();
    await expect(
      log.logFood(b, { date: '2027-01-04', meal_type: 'lunch', food_item_id: id }),
    ).rejects.toMatchObject({ status: 404 });
    await expect(saved.addFavorite(b, id)).rejects.toMatchObject({ status: 404 });
    await expect(
      saved.createSavedMeal(b, { name: 'x', items: [{ food_item_id: id, quantity_multiplier: 1 }] }),
    ).rejects.toMatchObject({ status: 404 });
    expect(await counts(b)).toEqual([0, 0, 0]);
  });

  it('A3 "Log it" of a usual by the food log of today counts on the same food; half eaten stays half on a change', async () => {
    const who = await person();
    const first = await built.add(who, body(BOWL));
    const again = await log.logFood(who, {
      date: '2027-01-05',
      meal_type: 'dinner',
      food_item_id: first.entry.food_item_id,
      quantity_multiplier: 1,
      client_uuid: randomUUID(),
    });
    expect(again.food_item_id).toBe(first.entry.food_item_id);
    expect((await built.usuals(who)).usuals[0].last).toEqual({
      date: '2027-01-05',
      meal_type: 'dinner',
    });
    await log.updateEntry(who, again.id, { quantity_multiplier: 0.5 });
    const changed = await built.change(who, again.id, WITH_GUAC);
    expect(changed.entry.quantity_multiplier).toBe(0.5);
    const day = await log.getDaily(who, '2027-01-05');
    expect(day.total_calories).toBe(Math.round((changed.built?.kcal ?? 0) / 2));
    expect((await log.getDaily(who, '2027-01-04')).total_calories).toBe(first.built?.kcal);
  });

  it('A4 the first meal put right afterwards: which one is the usual', async () => {
    const who = await person();
    const wrong = await built.add(who, body(BOWL));
    const right = await built.change(who, wrong.entry.id, WITH_GUAC);
    const { usuals } = await built.usuals(who);
    console.log('A4', { wrong: wrong.built?.kcal, right: right.built?.kcal }, JSON.stringify(usuals.map((u) => [u.kcal, u.words, u.last])));
    expect(usuals[0].kcal).toBe(right.built?.kcal);
  });

  it('A5 the whole account deletion, with the built food as a favourite and in a saved meal, by the new server', async () => {
    const [who, other] = [await person(), await person()];
    const id = (await built.add(who, body(BOWL))).entry.food_item_id;
    await built.add(other, body(BOWL));
    await saved.addFavorite(who, id);
    await saved.createSavedMeal(who, { name: 'x', items: [{ food_item_id: id, quantity_multiplier: 1 }] });
    await erase(who);
    expect(await counts(who)).toEqual([0, 0, 0]);
    expect(await counts(other)).toEqual([1, 1, 1]);
  });

  it('A6 the same by the old server, which does not know the table', async () => {
    const who = await person();
    await built.add(who, body(BOWL));
    await erase(who, ERASURE_MANIFEST.filter((e) => e.model !== 'BuiltMeal'));
    expect(await counts(who)).toEqual([0, 0, 0]);
  });

  it('A7 a phone with a menu that is gone: its version is only noted, a part that is gone is refused and keeps the day', async () => {
    const who = await person();
    const old = await built.add(who, body(BOWL, { version: '2020-01-01-00000000' }));
    expect(old.built?.version).not.toBe('2020-01-01-00000000');
    await expect(
      built.change(who, old.entry.id, { ...BOWL, picks: [{ part: 'gone' }] }),
    ).rejects.toMatchObject({ status: 422, response: { code: 'foods.built.part_unknown' } });
    expect((await built.one(who, old.entry.food_item_id)).kcal).toBe(old.built?.kcal);
    expect((await log.getDaily(who, '2027-01-04')).total_calories).toBe(old.built?.kcal);
  });

  it('A8 a change and its twin, and a change beside a delete, leave no second line and no error but 404', async () => {
    const who = await person();
    const one = await built.add(who, body(BOWL));
    await Promise.all([1, 2, 3].map(() => built.change(who, one.entry.id, WITH_GUAC)));
    expect((await counts(who))[0]).toBe(1);
    const both = await Promise.allSettled([
      built.change(who, one.entry.id, BOWL),
      log.deleteEntry(who, one.entry.id),
    ]);
    for (const r of both)
      if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 404 });
    expect((await counts(who))[0]).toBe(0);
  });
});
