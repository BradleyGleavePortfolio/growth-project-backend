/**
 * THIRTY-DAYS (20270502017000): the first 30 days of a client on a package with the switch on, on the replayed chain.
 * The real services run on the superuser connection, as the API does; the scans are also read as the signed-in API role
 * `authenticated` (no row-security bypass).
 * Fictional people, fresh ids per run: client A with coach K; S is K's sub-coach with A given, T one without; B is
 * another client of K, F another coach. A's phone set Los Angeles. A's package began on 2026-10-05 at 03:30 UTC, still
 * October 4 there, so day 30 is November 2, after the clock change of November 1. "Today" is October 15, day 12.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { BadRequestException, NotFoundException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import {
  ERASURE_MANIFEST,
  executeErasureManifest,
} from '../../src/account-deletion/account-deletion.manifest';
import type { AuditService, AuditWriteInput } from '../../src/audit/audit.service';
import { CoachService } from '../../src/coach/coach.service';
import { FirstDaysScanDto } from '../../src/coach/first-days.dto';
import { FirstDaysService } from '../../src/coach/first-days.service';
import { ConsentService } from '../../src/consent/consent.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('first-days-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const stub = <T>(part: unknown): T => part as T;

describe('THIRTY-DAYS: the numbers of a scan', () => {
  const wrong = async (plain: object) =>
    (await validate(plainToInstance(FirstDaysScanDto, plain))).map((e) => e.property);
  it('a real day and a share of fat; lean mass may be missing', async () => {
    expect(await wrong({ day: '2026-10-05', body_fat_pct: 38.2 })).toEqual([]);
    expect(await wrong({ day: '2026-10-05', body_fat_pct: 38.2, lean_mass_lb: 104 })).toEqual([]);
    expect(await wrong({ day: '2026-02-30', body_fat_pct: 380, lean_mass_lb: 4 })).toEqual([
      'day',
      'body_fat_pct',
      'lean_mass_lb',
    ]);
  });
});

(DB_URL ? describe : describe.skip)('THIRTY-DAYS: the first 30 days of a package', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = { write: jest.fn(async (_entry: AuditWriteInput) => undefined) };
  const consent = new ConsentService(prisma, stub<AuditService>(audit));
  const coaches = new CoachService(
    prisma,
    stub<AuditService>(audit),
    consent,
    new SubCoachScopeService(prisma),
  );
  const days = new FirstDaysService(prisma, stub<AuditService>(audit), coaches);
  const TODAY = new Date('2026-10-15T20:00:00Z');
  const [F, K, S, T, O, A, B] = Array.from({ length: 7 }, () => randomUUID());
  const [pkg, other, purchase] = Array.from({ length: 3 }, () => randomUUID());
  const coach = (id: string, role = 'coach') => ({ id, role });

  const mine = async (now = TODAY) => {
    const { first_days } = await days.mine(A, now);
    if (!first_days) throw new Error('no page');
    return first_days;
  };
  const theirs = async (who = K, now = TODAY) => {
    const { first_days } = await days.client(coach(who), A, now);
    if (!first_days) throw new Error('no page');
    return first_days;
  };
  const buy = (id: string, client: string, package_id: string, at: string, status = 'paid') =>
    prisma.clientPurchase.create({
      data: {
        ...{ id, client_user_id: client, coach_user_id: K, package_id, status },
        ...{ amount_cents: 0, stripe_checkout_session_id: id, idempotency_key: id },
        ...{ entitlement_active: true, created_at: new Date('2026-10-01T00:00:00Z') },
        fanout: { create: { entrypoint: 'in_app_ps', created_at: new Date(at) } },
      },
    });
  /** As the signed-in API role. */
  const as = <R>(who: string, query: (tx: Prisma.TransactionClient) => Promise<R>) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
      await tx.$executeRawUnsafe(
        `SELECT set_config('request.jwt.claims', $1, true)`,
        JSON.stringify({ sub: who }),
      );
      return query(tx);
    });

  beforeAll(async () => {
    for (const [id, role, coach_id, name] of [
      [F, 'coach', null, 'Live person'],
      [K, 'coach', null, 'Live person'],
      [S, 'coach', K, 'Live person'],
      [T, 'coach', K, 'Live person'],
      [O, 'owner', null, 'Live person'],
      [A, 'student', K, 'Ann'],
      [B, 'student', K, 'Bea'],
    ] as const) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `days-${id}`, name, role, coach_id },
      });
    }
    for (const sub_coach_id of [S, T]) {
      await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id } });
    }
    await prisma.subCoachAssignment.create({
      data: { head_coach_id: K, sub_coach_id: S, client_id: A },
    });
    for (const user_id of [A, B]) {
      await prisma.notificationPreferences.create({
        data: { user_id, timezone: 'America/Los_Angeles', timezone_updated_at: TODAY },
      });
    }
    for (const id of [pkg, other]) {
      await prisma.coachPackage.create({
        data: { id, coach_id: K, name: 'Twelve weeks', description: 'My words.', amount_cents: 0 },
      });
    }
    await buy(purchase, A, pkg, '2026-10-05T03:30:00Z');
  });
  afterAll(() => prisma.$disconnect());

  it('no page until the coach switches it on; no scan until that is on, too', async () => {
    expect(await days.mine(A, TODAY)).toEqual({ first_days: null });
    expect((await days.client(coach(K), A, TODAY)).first_days).toBeNull();
    expect(await days.list(coach(K), TODAY)).toEqual({ clients: [] });
    await prisma.coachPackage.update({ where: { id: pkg }, data: { first_days: true } });
    expect((await mine()).scans).toBeNull();
    const scan = { day: '2026-10-05', body_fat_pct: 38.2 };
    await expect(days.saveScan(A, 'first', scan, TODAY)).rejects.toThrow(NotFoundException);
    await prisma.coachPackage.update({ where: { id: pkg }, data: { first_days_scan: true } });
  });

  it("day 1 is the day it began where the client is; day 30 stands over the clock change, and then it's done", async () => {
    expect(await mine()).toMatchObject({
      ...{ day: 12, of: 30, done: false, from: '2026-10-04', to: '2026-11-02' },
      ...{ today: '2026-10-15', package: { name: 'Twelve weeks', description: 'My words.' } },
    });
    expect(await mine(new Date('2026-10-05T06:59:00Z'))).toMatchObject({ day: 1, done: false });
    expect(await mine(new Date('2026-11-03T07:59:00Z'))).toMatchObject({ day: 30, done: false });
    expect(await mine(new Date('2026-11-03T08:00:00Z'))).toMatchObject({ day: 30, done: true });
    // 30 days more for the talk, then the client's page and the list close; the coach can still look it up.
    expect(await days.mine(A, new Date('2026-12-03T20:00:00Z'))).toEqual({ first_days: null });
    expect(await theirs(K, new Date('2026-12-03T20:00:00Z'))).toMatchObject({ done: true });
  });

  it('with nothing planned and nothing logged it says none, never 0 eaten', async () => {
    const page = await mine();
    expect(page).toMatchObject({
      ...{ workouts: { done: 0, due: 0, planned: 0 }, today_workout: null, goal: null },
      food: { days: 0, of: 11 },
      scans: { first: null, second: null, second_from: '2026-11-02' },
    });
    expect(page.weeks.map((w) => [w.from, w.to, w.days, w.food?.average])).toEqual([
      ['2026-10-04', '2026-10-10', 7, null],
      ['2026-10-11', '2026-10-17', 4, null],
    ]);
    // Days 29 and 30 are the last stretch.
    const end = (await mine(new Date('2026-11-04T20:00:00Z'))).weeks;
    expect(end[4]).toMatchObject({ from: '2026-11-01', to: '2026-11-02', days: 2 });
  });

  it('workouts: planned ones of the 30 days; missed ones are due; today counts once it is done', async () => {
    const plan = await prisma.workoutPlan.create({
      data: { coach_id: K, name: 'Session B', type: 'strength' },
    });
    const planned = (at: string, done?: string) =>
      prisma.clientWorkoutAssignment.create({
        data: {
          ...{ workout_plan_id: plan.id, client_id: A, assigned_by_coach_id: K },
          ...{ scheduled_for: new Date(at), completed_at: done ? new Date(done) : null },
        },
      });
    await planned('2026-10-04T06:00:00Z', '2026-10-04T20:00:00Z'); // October 3 there: before day 1
    await planned('2026-10-06T12:00:00Z', '2026-10-08T20:00:00Z'); // done later
    await planned('2026-10-08T12:00:00Z'); // missed
    const today = await planned('2026-10-15T12:00:00Z');
    await planned('2026-11-02T12:00:00Z'); // day 30
    await planned('2026-11-03T12:00:00Z'); // after it
    const open = await mine();
    expect(open.workouts).toEqual({ done: 1, due: 2, planned: 4 });
    expect(open.today_workout).toEqual({ id: today.id, name: 'Session B', done: false });
    await prisma.clientWorkoutAssignment.update({
      where: { id: today.id },
      data: { completed_at: TODAY },
    });
    const done = await mine();
    expect(done.workouts).toEqual({ done: 2, due: 3, planned: 4 });
    expect(done.today_workout).toMatchObject({ done: true });
    expect(done.weeks.map((w) => w.workouts)).toEqual([
      { done: 1, due: 2, planned: 2 },
      { done: 1, due: 1, planned: 1 },
    ]);
  });

  it('food: the average of the days logged, week by week, without today; each week against its own goal', async () => {
    const { id: food_item_id } = await prisma.foodItem.create({
      data: {
        ...{ name: 'Live food', calories: 200, protein_g: 20, carbs_g: 10, fat_g: 5 },
        ...{ serving_description: '1 serving', serving_size_grams: 100 },
      },
    });
    for (const [date, quantity_multiplier] of [
      ['2026-10-03', 50],
      ['2026-10-04', 5],
      ['2026-10-04', 3],
      ['2026-10-10', 10],
      ['2026-10-12', 9],
      ['2026-10-15', 50],
    ] as const) {
      await prisma.loggedFoodEntry.create({
        data: {
          ...{ user_id: A, food_item_id, quantity_multiplier, meal_type: 'lunch' },
          date: new Date(date),
        },
      });
    }
    // QUICK-ADD: a food typed by hand without its carbs. They are not known, and the average says so.
    const byHand = await prisma.foodItem.create({
      data: {
        ...{ name: 'Typed by hand', calories: 0, protein_g: 0, carbs_g: null, fat_g: 0 },
        ...{ serving_description: '1 serving', serving_size_grams: 100 },
      },
    });
    await prisma.loggedFoodEntry.create({
      data: {
        ...{ user_id: A, food_item_id: byHand.id, quantity_multiplier: 1, meal_type: 'lunch' },
        date: new Date('2026-10-12'),
      },
    });
    for (const [at, calories_kcal] of [
      ['2026-10-01T12:00:00Z', 2000],
      ['2026-10-12T12:00:00Z', 1800],
    ] as const) {
      await prisma.macroTarget.create({
        data: {
          ...{ client_id: A, coach_id: K, calories_kcal, protein_g: 170, carbs_g: 200, fats_g: 65 },
          effective_from: new Date(at),
        },
      });
    }
    const { food, goal, weeks } = await mine();
    expect(food).toEqual({ days: 3, of: 11 });
    expect(goal).toEqual({ calories: 1800, protein_g: 170, carbs_g: 200, fat_g: 65 });
    expect(weeks.map((w) => [w.food?.days, w.food?.average?.calories, w.goal?.calories])).toEqual([
      [2, 1800, 2000],
      [1, 1800, 1800],
    ]);
    expect(weeks.map((w) => w.food?.foods_without_number)).toEqual([
      undefined,
      { carbs_g: 1, fat_g: 0 },
    ]);
    expect(weeks[1].food?.empty_days).toEqual(['2026-10-11', '2026-10-13', '2026-10-14']);
  });

  it('scans: the first around the start, the second from day 30; sent twice is one; changed and taken out again', async () => {
    const first = { day: '2026-10-05', body_fat_pct: 38.2, lean_mass_lb: 104 };
    const later = new Date('2026-11-03T20:00:00Z');
    const refused = (which: 'first' | 'second', day: string, now = later) =>
      expect(days.saveScan(A, which, { day, body_fat_pct: 30 }, now)).rejects.toThrow(
        BadRequestException,
      );
    await Promise.all([
      days.saveScan(A, 'first', first, TODAY),
      days.saveScan(A, 'first', first, TODAY),
    ]);
    await refused('second', '2026-11-02', TODAY); // not yet
    await refused('second', '2026-11-01');
    await refused('first', '2026-11-02');
    await refused('first', '2026-09-03');
    expect((await mine()).scans).toMatchObject({ first, second: null });
    const second = { day: '2026-11-02', body_fat_pct: 37.1 };
    const { first_days } = await days.saveScan(A, 'second', second, later);
    expect(first_days?.scans?.second).toEqual({ ...second, lean_mass_lb: null });
    expect((await days.deleteScan(A, 'second', later)).first_days?.scans?.second).toBeNull();
    expect((await days.deleteScan(A, 'second', later)).first_days?.scans?.first).toEqual(first);
  });

  it('their own coach and the sub-coach who has them read the same; everybody else gets 404', async () => {
    const { first_days, client } = await days.client(coach(K), A, TODAY);
    expect(client).toEqual({ id: A, name: 'Ann' });
    expect(first_days).toEqual({ ...(await mine()), goal_at_sign_up: null });
    expect(await theirs(S)).toMatchObject({ day: 12 });
    for (const who of [coach(F), coach(T), coach(O, 'owner'), coach(B)])
      await expect(days.client(who, A, TODAY)).rejects.toThrow(NotFoundException);
    for (const who of [F, T]) expect(await days.list(coach(who), TODAY)).toEqual({ clients: [] });
  });

  it("the list holds the furthest along first; a client's second purchase of the package starts nothing anew", async () => {
    await buy(randomUUID(), B, pkg, '2026-10-01T20:00:00Z');
    await buy(randomUUID(), A, pkg, '2026-10-14T20:00:00Z');
    const { clients } = await days.list(coach(K), TODAY);
    expect(clients.map((c) => [c.client.name, c.day, c.scans])).toEqual([
      ['Bea', 15, { first: false, second: false }],
      ['Ann', 12, { first: true, second: false }],
    ]);
    expect(clients[1]).toMatchObject({ food: { days: 3, of: 11 }, workouts: { done: 2, due: 3 } });
    // A package refunded in full has no first days; another one with the switch has its own.
    await prisma.clientPurchase.updateMany({
      where: { client_user_id: B },
      data: { status: 'refunded' },
    });
    expect((await days.list(coach(K), TODAY)).clients).toHaveLength(1);
    await prisma.coachPackage.update({ where: { id: other }, data: { first_days: true } });
    await buy(randomUUID(), B, other, '2026-10-13T20:00:00Z');
    expect((await days.mine(B, TODAY)).first_days).toMatchObject({
      day: 3,
      package: { id: other },
    });
  });

  it('what the client does not share is said and not shown to the coach; the client keeps it', async () => {
    const shared = jest
      .spyOn(consent, 'grantedScopesByClient')
      .mockResolvedValue(new Map([[A, new Set(['fitness.workouts'])]]));
    const page = await theirs();
    expect(page).toMatchObject({
      shares: { workouts: true, food: false, weight: false },
      ...{ food: null, scans: null, workouts: { done: 2 } },
    });
    expect(page.weeks.map((w) => w.food)).toEqual([null, null]);
    expect((await days.list(coach(K), TODAY)).clients[1]).toMatchObject({
      food: null,
      scans: null,
    });
    // The client's own page keeps every number, and says which of them the coach does not see.
    expect(await mine()).toMatchObject({
      shares: { workouts: true, food: false, weight: false },
      ...{ food: { days: 3, of: 11 }, scans: { second: null } },
    });
    shared.mockRestore();
  });

  it('row rules: the client alone reads the scans, and no API role writes', async () => {
    const seen = (who: string) =>
      as(who, (tx) => tx.firstDaysScan.count({ where: { client_id: A } }));
    expect(
      await prisma.$queryRaw`SELECT relrowsecurity AND relforcerowsecurity AS forced FROM pg_class
        WHERE oid = '"FirstDaysScan"'::regclass`,
    ).toEqual([{ forced: true }]);
    expect(await seen(A)).toBe(1);
    for (const who of [K, S, F, B]) expect(await seen(who)).toBe(0);
    for (const sql of [
      `UPDATE "FirstDaysScan" SET "body_fat_pct" = 10`,
      `DELETE FROM "FirstDaysScan"`,
    ])
      await expect(as(A, (tx) => tx.$executeRawUnsafe(sql))).rejects.toThrow(/42501/);
  });

  it("they are in the client's copy of their data, in nobody else's, and gone with the account", async () => {
    const exporter = new DataExportService(prisma);
    const build = Reflect.get(exporter, '_buildArchive') as (
      who: string,
      id: string,
    ) => Promise<{ buffer: Buffer }>;
    const copy = async (who: string) =>
      JSON.parse((await build.call(exporter, who, randomUUID())).buffer.toString('utf8'))
        .first_days_scans;
    expect(await copy(A)).toMatchObject([
      { which: 'first', body_fat_pct: 38.2, lean_mass_lb: 104 },
    ]);
    expect(await copy(K)).toEqual([]);
    expect(JSON.stringify(audit.write.mock.calls)).not.toContain('38.2');
    await prisma.$transaction((tx) =>
      executeErasureManifest(
        tx,
        { userId: A, email: `days-${A}`, tombstoneEmail: `${randomUUID()}@x.test`, now: TODAY },
        ERASURE_MANIFEST.filter((e) => e.model === 'FirstDaysScan'),
      ),
    );
    expect(await prisma.firstDaysScan.count({ where: { client_id: A } })).toBe(0);
  });
});
