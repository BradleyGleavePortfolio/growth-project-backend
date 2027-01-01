/** LO seat: is every number of the page before the call true for its period? Live chain, real services. */
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import type { AuditService } from '../../src/audit/audit.service';
import { CallPageService } from '../../src/coach/call-page.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { LogService } from '../../src/log/log.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');

(DB_URL ? describe : describe.skip)('LO CALL-PAGE', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = { write: jest.fn(async () => undefined) } as unknown as AuditService;
  const coaches = new CoachService(
    prisma,
    audit,
    new ConsentService(prisma, audit),
    new SubCoachScopeService(prisma),
  );
  const pages = new CallPageService(prisma, audit, coaches);
  const NOW = new Date('2026-10-16T13:00:00Z');
  const K = randomUUID();
  const S = randomUUID();
  const page = (client: string, now = NOW, who = K) =>
    pages.getPage({ id: who, role: 'coach' }, client, now);
  let plan: { id: string };

  const person = async (zone: string | null = 'America/New_York') => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `lo-${id}`, name: 'Live person', role: 'student', coach_id: K },
    });
    if (zone)
      await prisma.notificationPreferences.create({
        data: { user_id: id, timezone: zone, timezone_updated_at: NOW },
      });
    return id;
  };
  const rows = (sets: number[]) =>
    sets.map((n, order) => ({
      exercise_external_id: `ex-${order}`,
      order,
      sets: n,
      reps_or_duration_seconds: 8,
    }));
  const planned = async (
    client: string,
    at: string,
    sets: number[],
    more: Partial<Prisma.ClientWorkoutAssignmentUncheckedCreateInput> = {},
  ) =>
    (
      await prisma.clientWorkoutAssignment.create({
        data: {
          ...{ workout_plan_id: plan.id, client_id: client, assigned_by_coach_id: K },
          scheduled_for: new Date(at),
          snapshot: {
            create: {
              ...{ plan_name: 'Live', plan_type: 'strength', source_plan_id: plan.id, source_version: 1 },
              exercises_json: rows(sets),
            },
          },
          ...more,
        },
      })
    ).id;
  const log = (client: string, date: string, id: string | null, sets: Array<[string, number | null, number]>) =>
    prisma.workoutSession.create({
      data: {
        ...{ user_id: client, date: new Date(date), workout_name: 'Live', workout_type: 'strength' },
        exercises: {
          create: sets.map(([exercise_name, plan_order, sets_completed]) => ({
            ...{ exercise_name, muscle_group: 'chest' as const, sets_completed },
            ...{ reps_per_set: [], weight_per_set: [], plan_order },
            plan_assignment_id: plan_order === null ? null : id,
          })),
        },
      },
    });

  beforeAll(async () => {
    for (const [id, coach_id] of [
      [K, null],
      [S, K],
    ] as const)
      await prisma.user.create({
        data: { id, supabase_id: id, email: `lo-${id}`, name: 'Live person', role: 'coach', coach_id },
      });
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
    plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Live plan', type: 'strength' } });
  });
  afterAll(() => prisma.$disconnect());

  it('movements: a day trained late, over two workouts, skipped, moved, warm-up without sets, more sets than asked', async () => {
    const A = await person();
    const done = { completed_at: new Date('2026-10-15T20:00:00Z') };
    // Monday's workout trained Thursday, over two saves: 2 + 1 of 3 is done; 4 of 2 is done once; order 2 asks no set.
    const late = await planned(A, '2026-10-12T12:00:00Z', [3, 2, 0], done);
    await log(A, '2026-10-15', late, [['ex-0', 0, 2], ['ex-1', 1, 4]]);
    await log(A, '2026-10-15', late, [['ex-0', 0, 1]]);
    // Skipped by the client.
    await planned(A, '2026-10-13T12:00:00Z', [3, 3], { skipped_at: NOW });
    // First and last day of the seven, plain dates.
    const first = await planned(A, '2026-10-09T00:00:00Z', [1], done);
    await log(A, '2026-10-09', first, [['ex-0', 0, 1]]);
    const last = await planned(A, '2026-10-15T00:00:00Z', [1], done);
    await log(A, '2026-10-15', last, [['ex-0', 0, 1]]);
    // Planned next week, trained this week already: of no day of the seven.
    const ahead = await planned(A, '2026-10-19T12:00:00Z', [3], done);
    await log(A, '2026-10-14', ahead, [['ex-0', 0, 3]]);
    // A free workout beside the plan.
    await log(A, '2026-10-14', null, [['Own thing', null, 5]]);
    expect((await page(A)).movements).toEqual({ planned: 6, done: 4, partly: 0, days_not_known: 0 });
  });

  it('the seven days are the client’s: Auckland, Honolulu, and the coach’s zone for a client without one', async () => {
    const at = new Date('2026-10-16T11:30:00Z');
    expect((await page(await person('Pacific/Auckland'), at)).period).toEqual({ from: '2026-10-10', to: '2026-10-16' });
    expect((await page(await person('Pacific/Honolulu'), at)).period).toEqual({ from: '2026-10-09', to: '2026-10-15' });
    // Over the change of the clocks.
    const ny = await person();
    expect((await page(ny, new Date('2026-11-03T04:59:00Z'))).period).toEqual({ from: '2026-10-26', to: '2026-11-01' });
    expect((await page(ny, new Date('2026-11-03T05:01:00Z'))).period).toEqual({ from: '2026-10-27', to: '2026-11-02' });
  });

  it('food: the average of the page is the average of the days as the client reads them', async () => {
    const A = await person();
    const mk = (calories: number, protein_g: number) =>
      prisma.foodItem.create({
        data: {
          ...{ name: 'Live', calories, protein_g, carbs_g: 11, fat_g: 3 },
          ...{ serving_description: '1', serving_size_grams: 100 },
        },
      });
    const [x, y] = [await mk(143, 12.6), await mk(89, 1.1)];
    for (const [date, f, q] of [
      ['2026-10-09', x, 1.7008],
      ['2026-10-09', y, 0.333],
      ['2026-10-11', x, 3],
      ['2026-10-15', y, 2.5],
    ] as const)
      await prisma.loggedFoodEntry.create({
        data: { user_id: A, food_item_id: f.id, date: new Date(date), quantity_multiplier: q, meal_type: 'lunch' },
      });
    const logs = Reflect.construct(LogService, [prisma]) as LogService;
    const days = await Promise.all(['2026-10-09', '2026-10-11', '2026-10-15'].map((d) => logs.getDaily(A, d)));
    const mean = days.reduce((s, d) => s + d.total_calories, 0) / 3;
    const { food } = await page(A);
    expect(food?.logged_days).toBe(3);
    expect(Math.abs((food?.average?.calories ?? 0) - mean)).toBeLessThanOrEqual(1);
  });

  it('a target changed this morning stands beside last week, and the answer does not say so', async () => {
    const A = await person();
    const set = (calories_kcal: number, from: string) =>
      prisma.macroTarget.create({
        data: {
          ...{ client_id: A, coach_id: K, calories_kcal, protein_g: 150, carbs_g: 200, fats_g: 60 },
          effective_from: new Date(from),
        },
      });
    await set(2000, '2026-09-01');
    await set(2500, '2026-10-16T12:30:00Z');
    const out = await page(A);
    expect(Object.keys(out.targets ?? {}).sort()).toEqual(['calories', 'carbs_g', 'fat_g', 'protein_g']);
    expect(out.targets?.calories).toBe(2500);
  });

  it('weights of one day, and a scale that the client’s own weight page counts', async () => {
    const A = await person();
    const weigh = (date: string, weight_lbs: number, logged: string) =>
      prisma.weightLog.create({ data: { user_id: A, date: new Date(date), weight_lbs, logged_at: new Date(logged) } });
    await weigh('2026-10-08', 191, '2026-10-08T10:00:00Z');
    await weigh('2026-10-08', 190, '2026-10-08T18:00:00Z');
    await weigh('2026-10-15', 188, '2026-10-15T10:00:00Z');
    await weigh('2026-10-15', 187, '2026-10-15T18:00:00Z');
    expect((await page(A)).weight).toEqual({
      latest: { date: '2026-10-15', weight_lbs: 187 },
      before: { date: '2026-10-08', weight_lbs: 190 },
    });
    const B = await person();
    const c = await prisma.wearableConnection.create({ data: { user_id: B, provider: 'APPLE_HEALTHKIT' } });
    await prisma.wearableSample.create({
      data: {
        ...{ user_id: B, connection_id: c.id, provider: 'APPLE_HEALTHKIT', metric: 'BODY_WEIGHT_KG' },
        ...{ bucket: 'HEALTH_FITNESS', value: 82, unit: 'kg', dedup_key: randomUUID() },
        ...{ start_at: new Date('2026-10-15T11:00:00Z'), end_at: new Date('2026-10-15T11:00:00Z') },
      },
    });
    // What the page says of a client whose scale alone knows the weight.
    expect((await page(B)).weight).toBeNull();
  });

  it('a second coach of the team reads the same numbers and the own notes only; the week opens the door for both', async () => {
    const A = await person();
    await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id: A } });
    await pages.saveNote({ id: K, role: 'coach' }, A, randomUUID(), { body: 'Head', agreed: true }, NOW);
    await planned(A, '2026-10-12T12:00:00Z', [3, 2]);
    const [k, s] = [await page(A), await page(A, NOW, S)];
    expect(s.movements).toEqual(k.movements);
    expect(s.movements).toEqual({ planned: 2, done: 0, partly: 0, days_not_known: 0 });
    expect(s.shares).toEqual(k.shares);
    expect([k.notes.total, s.notes.total]).toEqual([1, 0]);
    for (const who of [K, S])
      expect(await coaches.getClientWeek(who, A, 'coach', {}, NOW)).toMatchObject({ call_page: true });
  });

  it('the page reads its notes back as the phone counts them: three newest, the newest agreed, all', async () => {
    const A = await person();
    for (let i = 1; i <= 5; i += 1)
      await pages.saveNote(
        { id: K, role: 'coach' }, A, randomUUID(),
        { body: `n${i}`, agreed: i % 2 === 0, written_at: `2026-10-0${i}T10:00:00Z` }, NOW,
      );
    const { notes } = await page(A);
    expect([notes.latest.map((n) => n.body), notes.agreed?.body, notes.total]).toEqual([['n5', 'n3', 'n1'], 'n4', 5]);
  });

  it('a swapped exercise done in full is done; one the client added changes nothing; a check-in of this morning is the last one', async () => {
    const A = await person();
    const id = await planned(A, '2026-10-12T12:00:00Z', [3, 2], {
      completed_at: new Date('2026-10-12T20:00:00Z'),
      completion_payload: {
        exercises: [
          { plan_order: 0, exerciseName: 'ex-0', sets: [{ status: 'completed' }, { status: 'completed' }, { status: 'completed' }] },
          { instead_of: 1, exerciseName: 'My machine', sets: [{ status: 'completed' }, { status: 'completed' }] },
          { exerciseName: 'My extra', sets: [{ status: 'completed' }] },
        ],
      },
    });
    await log(A, '2026-10-12', id, [['ex-0', 0, 3], ['My machine', null, 2], ['My extra', null, 1]]);
    await prisma.checkIn.create({ data: { user_id: A, date: new Date('2026-10-14'), mood: 2, soreness: 0 } });
    await prisma.checkIn.create({ data: { user_id: A, date: new Date('2026-10-16'), mood: 5, soreness: 0 } });
    const out = await page(A);
    expect(out.movements).toEqual({ planned: 2, done: 2, partly: 0, days_not_known: 0 });
    expect(out.check_in).toMatchObject({ date: '2026-10-16', mood: 5 });
  });
});
