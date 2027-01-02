// LS attack on GET /log/daily?days=7, real Postgres: range edges on a date column, owner only, plain answer unchanged.
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { LogService } from '../../src/log/log.service';
import { LogController } from '../../src/log/log.controller';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const stub = <T>(v: unknown): T => v as T;
(DB_URL ? describe : describe.skip)('LS food days', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const [a, b, food] = [randomUUID(), randomUUID(), randomUUID()];
  const log = new LogController(new LogService(prisma, stub({}), stub({}), stub({}), stub({})));
  const read = (user: string, date: string, days?: unknown) => log.getDaily(stub({ user: { id: user } }), date, stub(days));
  const DAYS = ['2027-02-22', '2027-02-23', '2027-02-24', '2027-02-25', '2027-02-26', '2027-02-27', '2027-02-28', '2027-03-01', '2027-03-02'];
  beforeAll(async () => {
    for (const id of [a, b]) await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name") VALUES (${id}, ${id}, ${`${id}@example.test`}, 'P')`;
    await prisma.$executeRaw`INSERT INTO "FoodItem" ("id", "name", "serving_description", "serving_size_grams", "calories", "protein_g", "carbs_g", "fat_g") VALUES (${food}, 'Oats', '1 bowl', 80, 300, 10, 50, 5)`;
    for (const u of [a, b]) for (const d of DAYS) await prisma.$executeRaw`INSERT INTO "LoggedFoodEntry" ("id", "user_id", "date", "meal_type", "food_item_id") VALUES (${`${u}:${d}`}, ${u}, ${d}::date, 'breakfast'::"MealType", ${food})`;
  }, 60_000);
  afterAll(() => prisma.$disconnect());

  it('each earlier day is the same as that day asked alone, across a month end; nobody else, no day before or after', async () => {
    const r = await read(a, '2027-03-01', '7');
    expect(r.entries.map((e) => e.id)).toEqual([`${a}:2027-03-01`]);
    expect(r.before?.map((d) => d.date)).toEqual(['2027-02-28', '2027-02-27', '2027-02-26', '2027-02-25', '2027-02-24', '2027-02-23']);
    for (const d of r.before ?? []) expect(d.entries).toEqual((await read(a, d.date)).entries);
    expect(JSON.stringify(r)).not.toContain(b);
  });
  it('odd values of days never open more, never fail', async () => {
    const plain = await read(a, '2027-03-01');
    for (const d of ['NaN', '-7', '0', '1', '1.9', '-Infinity', ['7', '7'], { $gt: 1 }]) expect(await read(a, '2027-03-01', d)).toEqual(plain);
    for (const d of ['Infinity', '1e9', '7.9', ['7']]) expect((await read(a, '2027-03-01', d)).before).toHaveLength(6);
  });
});
