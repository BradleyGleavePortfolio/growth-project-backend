/**
 * QUICK-ADD: a food typed by hand needs its name, calories and protein. Carbs or fat that the person does not know are
 * stored and read as null, never as 0, and every sum that leaves them out says for how many foods it does.
 */
import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { CoachService } from '../src/coach/coach.service';
import { CreateFoodDto } from '../src/food/food.dto';
import { FoodService } from '../src/food/food.service';
import { LogService } from '../src/log/log.service';
import type { PrismaService } from '../src/prisma.service';
import { foodDayOf } from '../src/roman/tools/roman-read-tools';

const stub = <T>(v: unknown): T => v as T;
const SHAKE = {
  name: 'Protein shake',
  serving_description: '1 serving',
  serving_size_grams: 0,
  nutrient_basis: 'PER_SERVING',
  calories: 180,
  protein_g: 30,
  carbs_g: null,
  fat_g: null,
};
const OATS = { ...SHAKE, name: 'Oats', calories: 300, protein_g: 10, carbs_g: 50, fat_g: 5 };
const entry = (food_item: object, quantity_multiplier = 1) => ({
  id: 'entry',
  user_id: 'client',
  date: new Date('2027-01-02'),
  logged_at: new Date('2027-01-02T08:00:00Z'),
  meal_type: 'breakfast',
  quantity_multiplier,
  food_item,
});
const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
const read = (body: object) => pipe.transform(body, { type: 'body', metatype: CreateFoodDto });

describe('Quick add: carbs and fat that are not known', () => {
  it('takes null for carbs and fat, and still refuses a food that leaves them or its protein out', async () => {
    await expect(read(SHAKE)).resolves.toMatchObject({ carbs_g: null, fat_g: null });
    const { carbs_g: _carbs, ...unsaid } = SHAKE;
    await expect(read(unsaid)).rejects.toThrow();
    await expect(read({ ...SHAKE, protein_g: null })).rejects.toThrow();
    await expect(read({ ...SHAKE, calories: null })).rejects.toThrow();
    await expect(read({ ...SHAKE, fat_g: -1 })).rejects.toThrow();
  });

  it('gives the food back with null, not with 0', async () => {
    const row = { id: 'shake', ...SHAKE, category: 'generic', created_by_user_id: 'client' };
    const foods = new FoodService(
      stub<PrismaService>({ foodItem: { findUnique: async () => row } }),
    );
    expect(await foods.getById('shake', 'client')).toMatchObject({ carbs_g: null, fat_g: null });
  });

  const dayOf = (rows: object[]) =>
    new LogService(
      stub<PrismaService>({
        loggedFoodEntry: { findMany: async () => rows },
        userProfile: { findUnique: async () => null },
        macroTarget: { findFirst: async () => null },
      }),
      stub({}),
      stub({}),
      stub({}),
      stub({}),
    );

  it('the day adds what is known and says for how many foods the number is missing', async () => {
    const known = await dayOf([entry(OATS)]).getDaily('client', '2027-01-02');
    expect(known.foods_without_number).toEqual({ carbs_g: 0, fat_g: 0 });
    const day = await dayOf([entry(OATS, 2), entry(SHAKE), entry({ ...SHAKE, fat_g: 3 })]).getDaily(
      'client',
      '2027-01-02',
    );
    expect(day).toMatchObject({
      total_calories: 960,
      total_carbs_g: 100,
      total_fat_g: 13,
      foods_without_number: { carbs_g: 2, fat_g: 1 },
    });
    expect(day.entries[1].food_item.carbs_g).toBeNull();
  });

  it('the week says it for the day it is about', async () => {
    const [day] = await dayOf([entry(OATS), entry(SHAKE)]).getWeekly('client', '2027-01-02');
    expect(day).toMatchObject({ carbs_g: 50, foods_without_number: { carbs_g: 1, fat_g: 1 } });
  });

  it("the coach's view of the day says it too", async () => {
    const none = { findMany: async () => [] };
    const coach = new CoachService(
      stub<PrismaService>({
        user: {
          findFirst: async () => ({ id: 'client', coach_id: 'coach', name: 'A', profile: null }),
        },
        loggedFoodEntry: { findMany: async () => [entry(OATS), entry(SHAKE)] },
        workoutSession: none,
        weightLog: none,
      }),
      stub({ write: async () => undefined }),
      stub({
        coachCanAccess: async (_c: string, _u: string, scope: string) => /food/.test(scope),
      }),
    );
    const { today } = await coach.getClientSummary('coach', 'client', undefined, 'coach');
    expect(today).toMatchObject({
      total_carbs_g: 50,
      foods_without_number: { carbs_g: 1, fat_g: 1 },
    });
  });

  it('Roman reads that the number is not known, and a day that is whole reads as before', () => {
    const rows = [entry(OATS), entry(SHAKE)] as Parameters<typeof foodDayOf>[0];
    const day = foodDayOf(rows, 'UTC');
    expect(day.entries[1]).toMatchObject({ protein_g: 30, carbs_g: null, fat_g: null });
    expect(day.totals).toMatchObject({
      carbs_g: 50,
      foods_without_number: { carbs_g: 1, fat_g: 1 },
    });
    expect(foodDayOf(rows.slice(0, 1), 'UTC').totals).not.toHaveProperty('foods_without_number');
  });
});
