/**
 * ARCHIVED-NO-GIVE-BE on a real Postgres with every migration in it: who is archived, or has left the coach, is given no
 * program, meal plan or workout, for several clients and for one, and is named with the reason the route has. The rule is
 * the coach's client list itself (CoachService.getClients). Made-up people, new clients for every case: head coaches K
 * and Z, and S, a sub-coach seated on K's team. Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip,
 * except under CI=true.
 */
import { randomUUID } from 'crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { AuditService } from '../../src/audit/audit.service';
import { CoachService } from '../../src/coach/coach.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/ls1448-b02.real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('archived-no-give: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Result = { client_id: string; status: string; code?: string; message?: string };
const [given, has, no] = ['assigned', 'already_assigned', 'failed:not_your_client'];
const DAY = '2027-01-18';
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

(DB_URL ? describe : describe.skip)('ARCHIVED-NO-GIVE-BE on a live database', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  /** Who was told on the phone, in the order it went out. */
  const told: string[] = [];
  const phone = stub<never>({
    createNotification: async () => undefined,
    sendPush: async (p: { user_id: string }) => void told.push(p.user_id),
  });
  const audit = new AuditService(prisma);
  const coach = new CoachService(prisma, audit, undefined, scope);
  const meals = new RealMealPlansService(prisma, phone);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, phone);
  const delivery = new ProgramDeliveryService(prisma);
  const library = new ProgramLibraryService(prisma, builder, delivery, scope, phone);
  const [K, Z, S] = Array.from({ length: 3 }, () => randomUUID());

  const person = async (coach_id: string | null, id = randomUUID()) => {
    const role = [K, Z, S].includes(id) ? ('coach' as const) : ('student' as const);
    const email = `${id}@example.test`;
    const data = { id, supabase_id: id, email, name: 'Live person', role, coach_id };
    return (await prisma.user.create({ data })).id;
  };
  const people = (n: number) => Promise.all(Array.from({ length: n }, () => person(K)));
  const archive = (id: string) => coach.archiveClient(K, id, 'coach');
  const day = async (coach_id: string, more: object = {}) => {
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const own = { coach_id, name: 'Push day', type: 'strength' as const, ...more };
    return (await prisma.workoutPlan.create({ data: { ...own, exercises: { create: bench } } })).id;
  };
  const mealPlan = async (coach_id = K) =>
    (await prisma.dailyMealPlan.create({ data: { coach_id, name: 'Lean week' } })).id;
  /** A library program in Kim's tenant: two days. */
  const program = async (owner_user_id = K) => {
    const data = { coach_id: K, owner_user_id, name: 'Base', weeks: 1, days_per_week: 2 };
    const { id: program_id } = await prisma.workoutProgram.create({ data });
    for (const day_index of [0, 2])
      await day(K, { program_id, week_index: 0, day_index, is_template: true });
    return program_id;
  };
  const holds = (rows: { client_id: string | null }[]) => rows.map((r) => r.client_id).sort();
  const sentence = 'This person is not on your client list, so nothing was given.';

  /** The three routes the same way: something new of the coach, the press for several, and who has it. */
  const three = [
    {
      kind: 'a meal plan',
      make: mealPlan,
      give: async (id: string, client_ids: string[], _key: string, by = K): Promise<Result[]> =>
        (await meals.assignPlanToSeveral(by, id, { client_ids, starts_on: DAY })).results,
      who: async (daily_meal_plan_id: string) =>
        holds(await prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id } })),
      table: 'DailyMealPlanAssignment',
      again: has,
      sentence,
    },
    {
      kind: 'a workout',
      make: (by = K) => day(by),
      give: async (id: string, client_ids: string[], _key: string, by = K): Promise<Result[]> =>
        (await builder.assignPlanToSeveral(by, id, { client_ids, scheduled_for: DAY })).results,
      who: async (workout_plan_id: string) =>
        holds(await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id } })),
      table: 'ClientWorkoutAssignment',
      again: has,
      sentence,
    },
    {
      kind: 'a program',
      make: program,
      give: async (id: string, client_ids: string[], key: string, by = K): Promise<Result[]> =>
        (await library.bulkAssign(by, id, { client_ids, start_date: DAY }, key)).results,
      who: async (cloned_from_id: string) =>
        holds(await prisma.workoutProgram.findMany({ where: { cloned_from_id } })),
      table: 'ClientWorkoutAssignment',
      again: given, // the same key answers what it made
      sentence: 'This person is not on your client list, so the program was not assigned.',
    },
  ];
  const outcomes = (results: Result[]) =>
    results.map((r) => (r.status === 'failed' ? `failed:${r.code}` : r.status));
  /** Who of these was told, once the sends that nobody waits for are through. */
  const heard = async (...ids: string[]) => {
    await sleep(300);
    return told.filter((id) => ids.includes(id));
  };

  const flag = process.env.FEATURE_MWB_TEMPLATES;
  beforeAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    await person(null, K);
    await person(null, Z);
    await person(K, S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  }, 60_000);
  afterAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = flag ?? '';
    await prisma.$disconnect();
  });

  it.each(three)(
    '1 and 2: $kind for two, one archived: that one is named, the other has it once, also when it is sent again',
    async (k) => {
      const [id, key, [maya, omar]] = [await k.make(), randomUUID(), await people(2)];
      await archive(omar);
      const results = await k.give(id, [omar, maya], key);
      const left = { client_id: omar, status: 'failed', code: 'not_your_client' };
      expect(results[0]).toEqual({ ...left, message: k.sentence });
      expect(results[1]).toMatchObject({ client_id: maya, status: given });
      expect(outcomes(await k.give(id, [omar, maya], key))).toEqual([no, k.again]);
      expect(await k.who(id)).toEqual([maya]);
      expect(await heard(maya, omar)).toEqual([maya]);
      // Back on the list, the same press gives it.
      await coach.unarchiveClient(K, omar, 'coach');
      expect(outcomes(await k.give(id, [omar, maya], key))).toEqual([given, k.again]);
      expect(await k.who(id)).toEqual([maya, omar].sort());
    },
  );

  it.each(three)(
    '1: $kind goes to exactly those the client list shows, for the head coach and for a sub-coach',
    async (k) => {
      const [here, archived, moved, left, handed, handedArchived] = await people(6);
      const move = (id: string, coach_id: string | null) =>
        prisma.user.update({ where: { id }, data: { coach_id } });
      await Promise.all([archive(archived), move(moved, Z), move(left, null)]);
      const delegated = [handed, handedArchived].map((client_id) => ({
        ...{ head_coach_id: K, sub_coach_id: S, client_id },
      }));
      await prisma.subCoachAssignment.createMany({ data: delegated });
      await archive(handedArchived);
      const all = [here, archived, moved, left, handed, handedArchived, S];
      // A sub-coach gives no meal plan to who was handed over, as before.
      for (const by of k.kind === 'a meal plan' ? [K] : [K, S]) {
        const results = await k.give(await k.make(by), all, randomUUID(), by);
        const list = await coach.getClients(by, 'active', 'coach', undefined, 500);
        const shown = new Set(list.map((c) => c.id));
        expect(outcomes(results)).toEqual(all.map((id) => (shown.has(id) ? given : no)));
        expect(results.filter((r) => r.status === given)).toHaveLength(by === K ? 2 : 1);
      }
      // A deleted account is still answered as one that no longer exists.
      await prisma.user.update({ where: { id: here }, data: { deleted_at: new Date() } });
      const [gone] = await k.give(await k.make(), [here], randomUUID());
      expect(gone.code).toBe('client_not_found');
    },
  );

  const ways = [
    { way: 'an archive', change: { archived_at: new Date() } },
    { way: 'a move to another coach', change: { coach_id: Z } },
  ];
  it.each(three.flatMap((k) => ways.map((w) => ({ ...k, ...w }))))(
    '3: $kind: $way that began first is waited for; nothing is given, the others have it',
    async (k) => {
      const [id, key, [maya, omar, ana]] = [await k.make(), randomUUID(), await people(3)];
      let answer = Promise.resolve<Result[]>([]);
      await prisma.$transaction(async (tx) => {
        await tx.user.update({ where: { id: omar }, data: k.change });
        answer = k.give(id, [maya, omar, ana], key);
        await sleep(1000);
        expect(await k.who(id)).toEqual([maya]);
      });
      expect(outcomes(await answer)).toEqual([given, no, given]);
      expect(await k.who(id)).toEqual([maya, ana].sort());
      expect(await heard(omar)).toEqual([]);
    },
  );

  it.each(three)(
    '3: $kind that is being given while the coach archives: the archive waits, and the client keeps it',
    async (k) => {
      const [id, [omar]] = [await k.make(), await people(1)];
      let answer = Promise.resolve<Result[]>([]);
      let archived: Promise<unknown> = Promise.resolve();
      let through = false;
      await prisma.$transaction(async (tx) => {
        // The client has been looked at; the row itself waits for this lock.
        await tx.$executeRawUnsafe(`LOCK TABLE "${k.table}" IN SHARE MODE`);
        answer = k.give(id, [omar], randomUUID());
        await sleep(1000);
        archived = archive(omar).then(() => (through = true));
        await sleep(500);
        expect(through).toBe(false);
      });
      expect(outcomes(await answer)).toEqual([given]);
      await archived;
      expect(await k.who(id)).toEqual([omar]);
    },
  );

  it.each(three)('5: $kind that an archived client has stays, and nothing is added', async (k) => {
    const [id, key, [omar]] = [await k.make(), randomUUID(), await people(1)];
    expect(outcomes(await k.give(id, [omar], key))).toEqual([given]);
    await archive(omar);
    expect(outcomes(await k.give(id, [omar], key))).toEqual([no]);
    expect(await k.who(id)).toEqual([omar]);
    expect(await heard(omar)).toEqual([omar]);
  });

  describe('4: for one client alone', () => {
    const when = { scheduled_for: DAY };

    it('an archived client is refused like the client of another coach, also with the key of before', async () => {
      const [push, lean, base] = [await day(K), await mealPlan(), await program()];
      const [omar] = await people(1);
      const foreign = await person(Z);
      const key = randomUUID();
      await builder.assignPlan(K, push, { client_id: omar, ...when }, key);
      await archive(omar);
      for (const client_id of [omar, foreign]) {
        const meal = meals.assignPlan(K, lean, { client_id, starts_on: DAY });
        await expect(meal).rejects.toThrow(new NotFoundException('Client not found'));
        const start = { client_id, start_date: DAY };
        const refusals = [
          () => builder.assignPlan(K, push, { client_id, ...when }, key),
          () => builder.assignPlan(K, push, { client_id, ...when }, randomUUID()),
          () => builder.assignProgramToClient(K, base, start, randomUUID()),
          () => builder.cloneProgramToClient(base, client_id, K),
        ];
        for (const give of refusals)
          await expect(give()).rejects.toThrow(
            new ForbiddenException('Client does not belong to this coach'),
          );
      }
      const where = { client_id: { in: [omar, foreign] } };
      expect(await prisma.clientWorkoutAssignment.count({ where })).toBe(1); // the one of before
      expect(await prisma.dailyMealPlanAssignment.count({ where })).toBe(0);
      expect(await prisma.workoutProgram.count({ where })).toBe(0);
      expect(await heard(omar, foreign)).toEqual([omar]);
    });

    it('what an archived client has bought is still delivered', async () => {
      const [push, base, [omar]] = [await day(K), await program(), await people(1)];
      await archive(omar);
      await builder.assignPlan(K, push, { client_id: omar, ...when }, randomUUID(), true);
      const { program_id } = await delivery.deliver({
        ...{ masterProgramId: base, clientId: omar, source: 'package', startAt: new Date(DAY) },
        ...{ tenantCoachId: K, actingUserId: K, authorKind: 'coach', deliveryKey: randomUUID() },
      });
      const rows = await prisma.clientWorkoutAssignment.findMany({
        where: { client_id: omar },
        select: { workout_plan_id: true, workout_plan: { select: { program_id: true } } },
      });
      expect(rows.filter((r) => r.workout_plan_id === push)).toHaveLength(1);
      expect(rows.filter((r) => r.workout_plan.program_id === program_id)).toHaveLength(2);
    });
  });
});
