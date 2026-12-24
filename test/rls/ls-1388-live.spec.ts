import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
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


  const show = (what: string, value: unknown) => process.stdout.write(`LIVE ${what}: ${JSON.stringify(value)}\n`);
  const save = (client: string, day: any, count: number, key: string = randomUUID()) => {
    const [{ order: from }, ...rest] = day.exercises;
    const exercises = [{ from, sets: count }, ...rest.map((e: any) => ({ from: e.order }))];
    return plan.saveDay(caller, client, day.id, { version: day.version, exercises }, key, none);
  };
  const pause = (ms: number) => new Promise((next) => setTimeout(next, ms));

  it('L1 a second save as soon as the first is answered: rows and pushes per client', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 20; i++) {
      const [client, id] = await one();
      const first: any = await save(client, await read(client, id), 4);
      await save(client, first.day, 5);
      await pause(200);
      const k = `${(await rows(client)).length} rows, ${(await pushes(client)).length} pushes`;
      seen[k] = (seen[k] ?? 0) + 1;
    }
    show('L1', seen);
    expect(Object.keys(seen)).toEqual(['1 rows, 1 pushes']);
  }, 60_000);

  it('L2 the same tap five times at once: one row, one push, one answer', async () => {
    const [client, id] = await one();
    const day = await read(client, id);
    const key = randomUUID();
    const all = await Promise.all(Array.from({ length: 5 }, () => save(client, day, 4, key)));
    await pause(300);
    expect(new Set(all.map((a) => JSON.stringify(a))).size).toBe(1);
    expect([(await rows(client)).length, (await pushes(client)).length]).toEqual([1, 1]);
  });

  it('L3 no exercise, note, name or day in any row or line', async () => {
    const lines: string[] = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation((...l: any[]) => void lines.push(l.join(' ')));
    }
    const [client, id] = await one();
    const day = await read(client, id);
    await plan.saveDay(caller, client, id, { version: day.version, note: 'Marigold note' }, randomUUID(), none);
    await pause(200);
    await outbox.drain();
    const text = JSON.stringify([await rows(client), await pushes(client), lines]);
    show('L3', [await rows(client), await pushes(client), lines]);
    expect(text).not.toMatch(/marigold|legs-001|plank|full body|live person/i);
    expect((await pushes(client))[0].status).toBe('sent');
    jest.restoreAllMocks();
  });

  it('L4 an exercise taken off and added again as it was: nothing differs, nobody is told', async () => {
    const own = { coach_id: KIM, name: 'Full body A', type: 'strength' as const };
    const simple = [
      { exercise_external_id: 'seed:legs-001', order: 1, sets: 3, reps_or_duration_seconds: 10, rest_seconds: 60 },
      { exercise_external_id: 'seed:push-003', order: 2, sets: 3, reps_or_duration_seconds: 10, rest_seconds: 60 },
    ];
    const { id: workout_plan_id } = await prisma.workoutPlan.create({ data: { ...own, exercises: { create: simple } } });
    const client_id = await person(KIM);
    const data = { client_id, workout_plan_id, assigned_by_coach_id: KIM, scheduled_for: new Date(TODAY) };
    const { id } = await prisma.clientWorkoutAssignment.create({ data });
    const day = await read(client_id, id);
    const exercises: any[] = [
      { from: 1 },
      { exercise_external_id: 'seed:push-003', sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60 },
    ];
    await plan.saveDay(caller, client_id, id, { version: day.version, exercises }, randomUUID(), none);
    await pause(200);
    await outbox.drain();
    show('L4 rows and pushes', [(await rows(client_id)).length, (await pushes(client_id)).map((p) => p.status)]);
    expect((await rows(client_id)).length).toBe(0);
  });

  it('L5 the older route gives the library program itself: the name behind the client days', async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    const data = { coach_id: KIM, owner_user_id: KIM, name: 'Strength foundations (copy)', weeks: 1 };
    const { id } = await prisma.workoutProgram.create({ data: { ...data, days_per_week: 1 } });
    await planned({ program_id: id, week_index: 0, day_index: 0, is_template: true });
    const client = await person(KIM);
    await builder.assignProgramToClient(KIM, id, { client_id: client, start_date: TODAY } as any, randomUUID());
    const [a] = await prisma.clientWorkoutAssignment.findMany({
      where: { client_id: client }, select: { workout_plan: { select: { program: { select: { name: true } } } } },
    });
    show('L5 program name behind the day', a);
  });
});
