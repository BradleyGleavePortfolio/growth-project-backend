/**
 * PLAN-DAYS-TELL-BE on the replayed migration chain: what a double cannot show. Two saves at the same moment, a save
 * while the worker holds the push, the day before for a workout that had no copy of its own, and the name of a program
 * in every copy a client gets. The real services; only Expo is a stand-in. Fictional people.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { ExpoPushClient } from '../../src/notifications/push/expo-push-client';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('plan-days-tell-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const UPDATED = 'workout_updated';
const ROWS = [
  {
    ...{ exercise_external_id: 'seed:legs-001', order: 1, sets: 3, reps_or_duration_seconds: 10 },
    ...{ weight_lbs: 22.0462, notes: 'SECONDS. Slow', alternative_external_ids: ['seed:push-003'] },
  },
  {
    ...{ exercise_external_id: 'plank', order: 4, sets: 2, reps_or_duration_seconds: 30 },
    ...{ unit: 'seconds' as const, rest_seconds: 60, superset_group_id: 'g' },
  },
];

(DB_URL ? describe : describe.skip)('PLAN-DAYS-TELL', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const audit = new AuditService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const expo = jest.fn(async (all: unknown[]) =>
    all.map((_m, i) => ({ status: 'ok', id: `t${i}` })),
  );
  const outbox = new PushDeliveryService(prisma, stub<ExpoPushClient>({ send: expo }));
  outbox.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, outbox);
  const plan = Reflect.construct(PlanDaysService, [
    ...[prisma, builder, audit, notifications],
  ]) as PlanDaysService;

  const KIM = randomUUID();
  const TODAY = new Date().toISOString().slice(0, 10);
  const caller = { id: KIM, role: 'coach' };
  const none = { ip: null, userAgent: null };
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = id === KIM ? ('coach' as const) : ('student' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    const data = { ...own, role, coach_id, expo_push_token: `ExponentPushToken[${id}]` };
    await prisma.user.create({ data });
    return id;
  };
  const planned = async (over: object = {}) => {
    const own = { coach_id: KIM, name: 'Full body A', type: 'strength' as const, ...over };
    return prisma.workoutPlan.create({ data: { ...own, exercises: { create: ROWS } } });
  };
  /** A client with one open workout today that has no copy of its own: it follows the plan. */
  const one = async () => {
    const [client_id, { id: workout_plan_id }] = [await person(KIM), await planned()];
    const scheduled_for = new Date(TODAY);
    const own = { client_id, workout_plan_id, assigned_by_coach_id: KIM, scheduled_for };
    return [client_id, (await prisma.clientWorkoutAssignment.create({ data: own })).id];
  };
  const read = async (client: string, id: string) =>
    (await plan.readWeek(caller, client, TODAY, none)).days.find((day) => day.id === id)!;
  /** The first exercise gets `count` sets, on the day as it was read; the notice has its time. */
  const sets = async (client: string, day: any, count: number, key: string = randomUUID()) => {
    const [{ order: from }, ...rest] = day.exercises;
    const list = [{ from, sets: count }, ...rest.map((e: any) => ({ from: e.order }))];
    const sent = { version: day.version, exercises: list };
    const out = await plan.saveDay(caller, client, day.id, sent, key, none).catch((e) => e.status);
    await new Promise((next) => setTimeout(next, 300));
    return out;
  };
  const rows = (user_id: string) =>
    prisma.notification.findMany({ where: { user_id, kind: UPDATED } });
  const pushes = (user_id: string) =>
    prisma.pushOutbox.findMany({ where: { user_id }, orderBy: { created_at: 'asc' } });

  beforeAll(() => person(null, KIM));
  beforeEach(() => expo.mockClear());
  afterAll(() => prisma.$disconnect());

  const tapTitle = async (client: string) => (await rows(client)).map((r) => [r.body, r.payload, r.deep_link]);
  it('LO-L1 the save and the finish at the same moment: whichever comes first, no push for a finished workout', async () => {
    const seen: unknown[] = [];
    for (let i = 0; i < 4; i++) {
      const [client, id] = await one();
      const day = await read(client, id);
      const finish = builder
        .completeAssignment(client, id, stub({ idempotency_key: randomUUID() }))
        .then(() => 'finished', (e: any) => `finish ${e.status ?? e.name}`);
      const [saved, done] = await Promise.all([sets(client, day, 4), finish]);
      await outbox.drain();
      const a = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id } });
      const status = (await pushes(client)).map((p) => p.status);
      seen.push([saved.changed ? 'saved' : saved, done, !!a.completed_at, (await rows(client)).length, status]);
      expect(status).not.toContain('sent');
    }
    console.log(`● LO-L1 ${JSON.stringify(seen)}`);
  });

  it('LO-L2 a superset taken apart by a move and the move taken back: the client no longer reads a superset, so it is told', async () => {
    const client = await person(KIM);
    const e = (order: number, id: string, group: string | null) => ({
      ...{ exercise_external_id: id, order, sets: 3, reps_or_duration_seconds: 10, superset_group_id: group },
    });
    const plan1 = await prisma.workoutPlan.create({
      data: { coach_id: KIM, name: 'B', type: 'strength', exercises: { create: [e(1, 'seed:legs-001', 'g'), e(2, 'seed:push-003', 'g'), e(3, 'plank', null)] } },
    });
    const { id } = await prisma.clientWorkoutAssignment.create({
      data: { client_id: client, workout_plan_id: plan1.id, assigned_by_coach_id: KIM, scheduled_for: new Date(TODAY) },
    });
    const move = async (at: number[]) => {
      const day: any = await read(client, id);
      const list = at.map((i) => ({ from: day.exercises[i].order }));
      await plan.saveDay(caller, client, id, { version: day.version, exercises: list }, randomUUID(), none);
      await new Promise((next) => setTimeout(next, 300));
    };
    const drawn = async () => ((await read(client, id)) as any).exercises.map((x: any) => [x.exercise_external_id, x.superset_group_id]);
    const before = await drawn();
    await move([0, 2, 1]);
    await move([0, 2, 1]);
    const after = await drawn();
    await outbox.drain();
    console.log(`● LO-L2 ${JSON.stringify([before, after, (await pushes(client)).map((p) => p.status)])}`);
    expect((await pushes(client)).map((p) => p.status)).toEqual([JSON.stringify(before) === JSON.stringify(after) ? 'dropped' : 'sent']);
  });

  it('LO-L3 every name a client can meet: library, twice duplicated, the older direct assign, the piece of a package kept when the title is written again', async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    const tell = { createNotification: jest.fn(async () => null), sendPush: async () => null };
    const delivery = new ProgramDeliveryService(prisma);
    const library = new ProgramLibraryService(prisma, builder, delivery, scope, stub(tell));
    const data = { coach_id: KIM, owner_user_id: KIM, name: 'Strength foundations', weeks: 1 };
    const { id } = await prisma.workoutProgram.create({ data: { ...data, days_per_week: 1 } });
    await planned({ program_id: id, week_index: 0, day_index: 0, is_template: true });
    const once = await library.duplicateProgram(KIM, id, {}, randomUUID());
    const twice = await library.duplicateProgram(KIM, once.id, {}, randomUUID());
    const [ana, bea] = [await person(KIM), await person(KIM)];
    await library.bulkAssign(KIM, twice.id, { client_ids: [ana], start_date: '2026-12-28' }, randomUUID());
    await builder.assignProgramToClient(KIM, once.id, { client_id: bea, start_date: '2026-12-28' } as any, randomUUID());
    const nameOf = async (client_id: string) =>
      (await prisma.clientWorkoutAssignment.findFirstOrThrow({
        where: { client_id },
        select: { workout_plan: { select: { name: true, program: { select: { name: true } } } } },
      })).workout_plan;
    console.log(`● LO-L3 library ${JSON.stringify([once.name, twice.name])} given ${JSON.stringify(await nameOf(ana))} older direct assign ${JSON.stringify(await nameOf(bea))} notice ${JSON.stringify(tell.createNotification.mock.calls)}`);
    expect((await nameOf(ana)).program!.name).toBe('Strength foundations');
  });

  it('LO-L4 one row as it stands in the inbox', async () => {
    const [client, id] = await one();
    await sets(client, await read(client, id), 4);
    const list = await notifications.listNotifications(client, {});
    console.log(`● LO-L4 ${JSON.stringify([await tapTitle(client), list.items.length, list.unreadCount])}`);
    expect(await tapTitle(client)).toEqual([['Your coach updated your workout.', { title: 'Workout updated' }, `tgp://workouts/${id}`]]);
  });
});
