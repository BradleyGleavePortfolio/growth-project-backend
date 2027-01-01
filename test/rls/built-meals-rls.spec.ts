/**
 * Meals built from a chain's menu (migration 20270502016100_built_meals): one meal is one line in the day and one private
 * food; the same key sent twice makes one line; another client and the coach read none of its rows, and nobody writes them
 * past the server. Row access runs as the API role `authenticated` with each person's claims, and every zero stands beside
 * a control read of the same row. The service cases call the real services on the server's own connection.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { Prisma } from '@prisma/client';
import {
  ERASURE_MANIFEST,
  executeErasureManifest,
} from '../../src/account-deletion/account-deletion.manifest';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { FoodService } from '../../src/food/food.service';
import type { BuiltMealDto, LogBuiltMealDto } from '../../src/log/built-meals.dto';
import { BuiltMealsService } from '../../src/log/built-meals.service';
import { LogService } from '../../src/log/log.service';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('built-meals-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const BOWL: BuiltMealDto = {
  chain: 'chipotle',
  start: 'supergreens',
  picks: [{ part: 'chicken' }, { part: 'steak' }, { part: 'cheese', amount: 'half' }],
};
const SUB: BuiltMealDto = {
  chain: 'subway',
  start: 'footlong',
  picks: [{ part: 'multigrain' }, { part: 'grilled-chicken' }, { part: 'provolone' }],
};

(DB_URL ? describe : describe.skip)('a meal built from a chain menu', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const food = new FoodService(prisma);
  const emit = jest.fn();
  const ai = stub<ClientAIContextService>({ invalidateForUser: jest.fn() });
  const log = new LogService(
    prisma,
    food,
    stub<AnalyticsService>({ capture: jest.fn() }),
    stub<PtmService>({ emit }),
    ai,
  );
  const built = new BuiltMealsService(prisma, log, ai);
  // Fictional people, fresh ids per run. coach: the coach of a, b and c.
  const [coach, a, b, c, d, e] = Array.from({ length: 6 }, () => randomUUID());
  const supa = Object.fromEntries([coach, a, b, c, d, e].map((id) => [id, randomUUID()]));
  const asLog = (meal: BuiltMealDto, more: Partial<LogBuiltMealDto> = {}): LogBuiltMealDto => ({
    ...meal,
    date: '2027-01-04',
    meal_type: 'lunch',
    client_uuid: randomUUID(),
    ...more,
  });
  const asUser = <T>(who: string, fn: (tx: Prisma.TransactionClient) => Promise<T>): Promise<T> =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: supa[who], role: 'authenticated' })}, true)`;
      await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
      return fn(tx);
    });
  const reads = async (who: string, owner: string) => {
    const [{ n }] = await asUser(
      who,
      (tx) =>
        tx.$queryRaw<
          { n: number }[]
        >`SELECT count(*)::int AS n FROM public."built_meals" WHERE "user_id" = ${owner}`,
    );
    return n;
  };
  const counts = async (who: string) => [
    await prisma.loggedFoodEntry.count({ where: { user_id: who } }),
    await prisma.foodItem.count({ where: { created_by_user_id: who } }),
    await prisma.builtMeal.count({ where: { user_id: who } }),
  ];
  const runSql = (file: string) => {
    const at = path.join(__dirname, '../../prisma/migrations/20270502016100_built_meals', file);
    const statements = fs
      .readFileSync(at, 'utf8')
      .split('\n')
      .filter((line) => !line.startsWith('--') && !/^(BEGIN|COMMIT);$/.test(line))
      .join('\n')
      .split(/;\n/)
      .map((st) => st.trim())
      .filter(Boolean);
    return prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      for (const st of statements) await tx.$executeRawUnsafe(st);
    });
  };
  const security = () =>
    prisma.$queryRaw<
      { forced: boolean }[]
    >`SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class WHERE oid = to_regclass('public.built_meals')`;

  beforeAll(async () => {
    await runSql('down.sql');
    expect(await security()).toEqual([]);
    await runSql('migration.sql');
    expect(await security()).toEqual([{ forced: true }]);
    for (const id of [coach, a, b, c, d, e])
      await prisma.user.create({
        data: {
          id,
          supabase_id: supa[id],
          email: `${id}@example.test`,
          name: 'RLS person',
          role: id === coach ? 'coach' : 'student',
          coach_id: id === coach ? null : coach,
        },
      });
  });
  afterAll(() => prisma.$disconnect());

  it('is one line in the day with the sum of the server, and the key sent again makes no second one', async () => {
    const body = asLog(BOWL);
    const first = await built.add(a, body);
    expect(first.built).toMatchObject({
      chain_name: 'Chipotle',
      name: 'Chipotle bowl',
      words: 'Supergreens, half chicken, half steak, half cheese',
      kcal: 225,
      protein_g: 29.5,
      carbs_g: 2,
      fat_g: 10.5,
      without: [],
      usual: true,
    });
    expect(first.entry.food_item).toMatchObject({ calories: 225, created_by_user_id: a });
    const again = jest.fn();
    // The same key with other picks, and with picks no menu knows any more: the stored line.
    expect(await built.add(a, { ...body, picks: [{ part: 'gone' }] }, again)).toEqual(first);
    expect(again).toHaveBeenCalledTimes(1);
    expect(emit).toHaveBeenCalledTimes(1);
    const twin = asLog(BOWL, { date: '2027-01-05' });
    const both = await Promise.all([built.add(a, twin), built.add(a, twin)]);
    expect(both[0].entry.id).toBe(both[1].entry.id);
    expect(both[0].built?.food_item_id).toBe(first.built?.food_item_id);
    expect(await counts(a)).toEqual([2, 1, 1]);
    const day = await log.getDaily(a, '2027-01-04');
    expect(day.entries).toHaveLength(1);
    expect(day.total_calories).toBe(225);
  });

  it('saves at once of one new meal share its food, and of two new ones leave one usual', async () => {
    // Eight different keys: eight lines. One save at a time makes the food, the others find it.
    await Promise.all(Array.from({ length: 8 }, () => built.add(b, asLog(BOWL))));
    expect(await counts(b)).toEqual([8, 1, 1]);
    const other = (part: string) => built.add(b, asLog({ ...SUB, picks: [{ part }] }));
    await Promise.all(['italian', 'multigrain', 'flatbread'].map(other));
    expect(await counts(b)).toEqual([11, 4, 4]);
    expect((await built.usuals(b)).usuals.map((u) => u.chain)).toEqual(['chipotle', 'subway']);
  });

  it('a change rewrites the one line and no other day, and the usual moves only when asked', async () => {
    const day = (date: string) =>
      prisma.loggedFoodEntry.findFirstOrThrow({ where: { user_id: a, date: new Date(date) } });
    const line = await day('2027-01-05');
    const other = await day('2027-01-04');
    const more = { ...BOWL, picks: [...BOWL.picks, { part: 'white-rice' }] };
    const changed = await built.change(a, line.id, more);
    expect(changed.entry).toMatchObject({ id: line.id, client_uuid: line.client_uuid });
    expect(changed.built).toMatchObject({ kcal: 435, usual: false });
    expect((await day('2027-01-04')).food_item_id).toBe(other.food_item_id);
    expect((await built.usuals(a)).usuals).toMatchObject([
      { kcal: 225, last: { date: '2027-01-04', meal_type: 'lunch' } },
    ]);
    await built.change(a, line.id, { ...more, usual: true });
    await built.add(a, asLog(SUB, { meal_type: 'dinner' }));
    expect((await built.usuals(a)).usuals).toMatchObject([
      { chain: 'chipotle', kcal: 435, last: { date: '2027-01-05' } },
      { chain: 'subway', kcal: 740, last: { meal_type: 'dinner' } },
    ]);
  });

  it('a meal turned off is not the usual and does not become it, and no other takes the place', async () => {
    const rice = { ...BOWL, picks: [...BOWL.picks, { part: 'white-rice' }] };
    const usual = async () => {
      const { usuals, no_usual } = await built.usuals(c);
      return [usuals.map((u) => u.kcal), no_usual];
    };
    expect(await usual()).toEqual([[], []]);
    // The first one, and the next one.
    expect((await built.add(c, asLog(BOWL, { usual: false }))).built?.usual).toBe(false);
    const { entry } = await built.add(c, asLog(rice, { usual: false }));
    expect(await usual()).toEqual([[], ['chipotle']]);
    // A phone that says nothing: as it always was.
    await built.change(c, entry.id, rice);
    expect(await usual()).toEqual([[435], []]);
    // Another meal turned off leaves the usual; the usual turned off leaves none.
    await built.add(c, asLog(BOWL, { usual: false }));
    expect(await usual()).toEqual([[435], []]);
    expect((await built.change(c, entry.id, { ...rice, usual: false })).built?.usual).toBe(false);
    expect(await usual()).toEqual([[], ['chipotle']]);
    // The same picks with the numbers of an older menu are another row, and the same meal to the client.
    await built.change(c, entry.id, { ...rice, usual: true });
    await prisma.builtMeal.updateMany({
      where: { user_id: c, usual: true },
      data: { same_as: 'older numbers' },
    });
    await built.add(c, asLog(rice, { usual: false }));
    expect(await usual()).toEqual([[], ['chipotle']]);
  });

  it('LO: the walks of a person with the switch', async () => {
    const two = { ...BOWL, picks: [...BOWL.picks, { part: 'white-rice' }] };
    const state = async (who: string) => {
      const { usuals, no_usual } = await built.usuals(who);
      return [usuals.map((u) => `${u.chain} ${u.kcal}`), no_usual];
    };
    // First meal with the switch on, and the same of another person with it off.
    const body = asLog(BOWL, { usual: true });
    const { entry } = await built.add(d, body);
    await built.add(e, asLog(BOWL, { usual: false }));
    expect([await state(d), await state(e)]).toEqual([[['chipotle 225'], []], [[], ['chipotle']]]);
    // Picks tapped in another order, turned off, by a new line.
    await built.add(d, asLog({ ...BOWL, picks: [...BOWL.picks].reverse() }, { usual: false }));
    expect(await state(d)).toEqual([[], ['chipotle']]);
    await built.change(d, entry.id, { ...BOWL, usual: true });
    // Its line becomes another meal with the switch off: the usual stays the one it was.
    await built.change(d, entry.id, { ...two, usual: false });
    expect(await state(d)).toEqual([['chipotle 225'], []]);
    // Another place is not touched by an off, and an off there is its own.
    await built.add(d, asLog(SUB, { usual: false }));
    expect(await state(d)).toEqual([['chipotle 225'], ['subway']]);
    await built.add(d, asLog(SUB, { usual: true }));
    await built.add(d, asLog(BOWL, { usual: false }));
    expect(await state(d)).toEqual([['subway 740'], ['chipotle']]);
    // The same key again with the other word: the stored line, nothing moves.
    await built.add(d, { ...body, usual: true });
    expect(await state(d)).toEqual([['subway 740'], ['chipotle']]);
    expect(await state(e)).toEqual([[], ['chipotle']]);
    // Off and on at once leave one usual at most.
    await Promise.all([true, false, true, false].map((usual, i) => built.add(e, asLog(i < 2 ? BOWL : two, { usual }))));
    expect((await built.usuals(e)).usuals.length).toBeLessThan(2);
  });

  it('a refused meal writes nothing', async () => {
    const before = await counts(a);
    await expect(
      built.add(a, asLog({ ...BOWL, picks: [{ part: 'tinga' }] })),
    ).rejects.toMatchObject({
      status: 422,
      response: { code: 'foods.built.part_unknown', part: 'tinga' },
    });
    await expect(built.add(a, asLog({ ...BOWL, chain: 'corner-grill' }))).rejects.toMatchObject({
      status: 404,
      response: { code: 'foods.built.chain_unknown' },
    });
    expect(await counts(a)).toEqual(before);
  });

  it('another client sees nothing and changes nothing, by the server or beside it', async () => {
    const mine = await prisma.loggedFoodEntry.findFirstOrThrow({
      where: { user_id: a, date: new Date('2027-01-04'), meal_type: 'lunch' },
    });
    const missing = { status: 404, response: { code: 'foods.built.not_found' } };
    expect((await built.one(a, mine.food_item_id)).kcal).toBe(225);
    await expect(built.one(b, mine.food_item_id)).rejects.toMatchObject(missing);
    await expect(built.change(b, mine.id, SUB)).rejects.toMatchObject(missing);
    await expect(
      built.add(b, asLog(SUB, { client_uuid: mine.client_uuid ?? '' })),
    ).rejects.toMatchObject(missing);
    expect((await built.usuals(b)).usuals).toHaveLength(2);

    const rows = await prisma.builtMeal.count({ where: { user_id: a } });
    expect(rows).toBe(3);
    expect(await reads(a, a)).toBe(rows);
    expect(await reads(b, a)).toBe(0);
    expect(await reads(coach, a)).toBe(0);
    for (const who of [a, b, coach]) {
      const change = (sql: Prisma.Sql) => asUser(who, (tx) => tx.$executeRaw(sql));
      expect(
        await change(
          Prisma.sql`UPDATE public."built_meals" SET "usual" = false WHERE "user_id" = ${a}`,
        ),
      ).toBe(0);
      expect(
        await change(Prisma.sql`DELETE FROM public."built_meals" WHERE "user_id" = ${a}`),
      ).toBe(0);
      await expect(
        change(
          Prisma.sql`INSERT INTO public."built_meals" ("id","user_id","food_item_id","chain","menu_version","same_as","start","picks","parts")
            VALUES (${randomUUID()}, ${who}, ${mine.food_item_id}, 'x', 'x', 'x', 'x', '[]', '[]')`,
        ),
      ).rejects.toThrow(/row-level security/);
    }
    const [{ anon }] = await prisma.$queryRaw<
      { anon: boolean }[]
    >`SELECT has_table_privilege('anon', 'public.built_meals', 'SELECT') AS anon`;
    expect(anon).toBe(false);
  });

  it('a food of one line alone, no built meal, is not changed here; a deleted line leaves the usual', async () => {
    const oats = await food.create(
      {
        name: 'Oats of mine',
        serving_description: '1 bowl',
        serving_size_grams: 300,
        calories: 300,
        protein_g: 10,
        carbs_g: 50,
        fat_g: 6,
      },
      a,
    );
    const entry = await log.logFood(a, {
      date: '2027-01-06',
      meal_type: 'breakfast',
      food_item_id: oats.id,
    });
    await expect(built.change(a, entry.id, SUB)).rejects.toMatchObject({ status: 404 });
    // Neither the list before anything is typed nor the search of a client's own foods holds a built one.
    const names = (await food.search('', 500, a)).results.map((r) => r.name);
    expect(names).toContain('Oats of mine');
    expect(names).not.toContain('Chipotle bowl');
    const typed = async (words: string) =>
      (await food['searchCatalog'](words, 20, a)).rows.map((r) => r.name);
    expect(await typed('oats of mine')).toEqual(['Oats of mine']);
    expect(await typed('chipotle bowl')).toEqual([]);

    const sub = await prisma.loggedFoodEntry.findFirstOrThrow({
      where: { user_id: a, meal_type: 'dinner' },
    });
    await log.deleteEntry(a, sub.id);
    expect((await built.usuals(a)).usuals[1]).toMatchObject({ chain: 'subway', last: null });
    await built.add(a, asLog({ ...SUB, picks: [...SUB.picks, { part: 'bacon' }] }));
    expect((await built.usuals(a)).usuals[1]).toMatchObject({ chain: 'subway', kcal: 900 });
  });

  it('is in the download of its own client, and goes with the account', async () => {
    const download = async (who: string) => {
      const { buffer } = await new DataExportService(prisma)['_buildArchive'](who, randomUUID());
      return JSON.parse(buffer.toString('utf8')) as Record<string, Record<string, unknown>[]>;
    };
    const mine = await download(a);
    expect(mine.built_meals).toHaveLength(4);
    expect(mine.built_meals[0]).toMatchObject({ chain: 'chipotle', start: 'supergreens' });
    expect(mine.built_meals[0]).not.toHaveProperty('user_id');
    expect(mine.custom_foods.map((f) => f.id)).toEqual(
      expect.arrayContaining(mine.built_meals.map((m) => m.food_item_id)),
    );
    expect((await download(b)).built_meals).toHaveLength(4);
    const steps = ERASURE_MANIFEST.filter((e) =>
      ['LoggedFoodEntry', 'BuiltMeal', 'FoodItem'].includes(e.model),
    );
    await prisma.$transaction((tx: Prisma.TransactionClient) =>
      executeErasureManifest(
        tx,
        {
          userId: a,
          email: `${a}@example.test`,
          tombstoneEmail: `${randomUUID()}@example.test`,
          now: new Date(),
        },
        steps,
      ),
    );
    expect(await counts(a)).toEqual([0, 0, 0]);
    expect(await counts(b)).toEqual([11, 4, 4]);
  });
});
