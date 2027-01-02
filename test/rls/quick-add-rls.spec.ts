/**
 * QUICK-ADD on a real Postgres with every migration in it: a food typed without its carbs and fat is stored with NULL, the
 * day reads it back as not known, and the way back (down.sql) makes the columns required again.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodService } from '../../src/food/food.service';
import { LogService } from '../../src/log/log.service';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('quick-add-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)('a food typed without its carbs and fat', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const foods = new FoodService(prisma);
  const quiet = { capture: jest.fn(), emit: jest.fn(), invalidateForUser: jest.fn() };
  const log = new LogService(prisma, foods, stub(quiet), stub(quiet), stub(quiet));
  const client = randomUUID();
  const sql = (file: string) =>
    fs
      .readFileSync(
        path.join(
          __dirname,
          '../../prisma/migrations/20270502016700_food_carbs_fat_not_known',
          file,
        ),
        'utf8',
      )
      .split('\n')
      .filter((line) => !line.startsWith('--') && !/^(BEGIN|COMMIT);$/.test(line))
      .join('\n')
      .split(/;\n/)
      .map((statement) => statement.trim())
      .filter(Boolean);
  const stored = (tx: Prisma.TransactionClient) =>
    tx.$queryRaw<{ carbs_g: number | null; fat_g: number | null }[]>`
      SELECT "carbs_g", "fat_g" FROM "FoodItem" WHERE "created_by_user_id" = ${client}`;

  beforeAll(async () => {
    await prisma.user.create({
      data: {
        id: client,
        supabase_id: randomUUID(),
        email: `${client}@example.test`,
        name: 'RLS person',
        role: 'student',
      },
    });
  });
  afterAll(() => prisma.$disconnect());

  it('is NULL in the table and "not known" in the day', async () => {
    const shake = await foods.create(
      {
        name: 'Quickaddshake',
        serving_description: '1 serving',
        serving_size_grams: 0,
        nutrient_basis: 'PER_SERVING',
        calories: 180,
        protein_g: 30,
        carbs_g: null,
        fat_g: null,
      },
      client,
    );
    expect(await stored(prisma)).toEqual([{ carbs_g: null, fat_g: null }]);
    await log.logFood(client, {
      date: '2027-01-02',
      meal_type: 'snack',
      food_item_id: shake.id,
      quantity_multiplier: 1,
      client_uuid: randomUUID(),
    });
    const day = await log.getDaily(client, '2027-01-02');
    expect(day).toMatchObject({
      total_calories: 180,
      total_protein_g: 30,
      foods_without_number: { carbs_g: 1, fat_g: 1 },
    });
    expect(day.entries[0].food_item).toMatchObject({ carbs_g: null, fat_g: null });
  });

  it('down.sql takes the way back with such a food in the table, and the migration stands again after it', async () => {
    const undo = new Error('undo');
    await expect(
      prisma.$transaction(async (tx: Prisma.TransactionClient) => {
        for (const statement of sql('down.sql')) await tx.$executeRawUnsafe(statement);
        expect(await stored(tx)).toEqual([{ carbs_g: 0, fat_g: 0 }]);
        for (const statement of sql('migration.sql')) await tx.$executeRawUnsafe(statement);
        await tx.$executeRaw`UPDATE "FoodItem" SET "carbs_g" = NULL WHERE "created_by_user_id" = ${client}`;
        expect(await stored(tx)).toEqual([{ carbs_g: null, fat_g: 0 }]);
        throw undo;
      }),
    ).rejects.toBe(undo);
    expect(await stored(prisma)).toEqual([{ carbs_g: null, fat_g: null }]);
  });
});
