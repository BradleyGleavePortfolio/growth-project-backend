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

  const NOTE = 'Move the bar fast.';
  const given = async (n: number) => {
    const clients = await Promise.all(Array.from({ length: n }, () => person(KIM)));
    const { id } = await planned({ day_note: NOTE });
    const at = `${TODAY}T00:00:00Z`;
    if (n === 1) await builder.assignPlan(KIM, id, { client_id: clients[0], scheduled_for: at });
    else await builder.assignPlanToSeveral(KIM, id, { client_ids: clients, scheduled_for: at });
    const days = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id } });
    expect(days.map((d) => d.client_note)).toEqual(clients.map(() => NOTE));
    return { id, days };
  };
  const noteOf = async (id: string) =>
    (await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id } })).client_note;
  const say = async (client: string, id: string, note: string) => {
    const { version } = await read(client, id);
    await plan.saveDay(caller, client, id, { version, note }, randomUUID(), none);
    await new Promise((next) => setTimeout(next, 300));
  };

  it.each([1, 3])('given with a note to %i: told once of a change, the note stays, put back is dropped', async (n) => {
    const { days } = await given(n);
    for (const { client_id } of days) expect(await rows(client_id)).toEqual([]);
    const [{ client_id: client, id }, ...others] = days;
    await sets(client, await read(client, id), 4);
    await sets(client, await read(client, id), 5);
    expect([(await rows(client)).length, (await pushes(client)).length]).toEqual([1, 1]);
    expect(await noteOf(id)).toBe(NOTE);
    await sets(client, await read(client, id), 3);
    await outbox.drain();
    expect((await pushes(client)).map((p) => p.status)).toEqual(['dropped']);
    for (const o of others) {
      expect([await rows(o.client_id), await noteOf(o.id)]).toEqual([[], NOTE]);
    }
  });

  it("the day's text changed by the coach is one notice; the workout's own text back again is none", async () => {
    for (const [last, status] of [
      [NOTE, 'dropped'],
      ['Slow today.', 'sent'],
    ] as const) {
      const { days } = await given(1);
      const [{ client_id: client, id }] = days;
      await say(client, id, 'Only for you.');
      await say(client, id, last);
      expect([(await rows(client)).length, (await pushes(client)).length]).toEqual([1, 1]);
      await outbox.drain();
      expect((await pushes(client)).map((p) => p.status)).toEqual([status]);
    }
  });

  it("a later note of the workout changes no day that stands and tells nobody", async () => {
    const { id, days } = await given(3);
    await prisma.workoutPlan.update({ where: { id }, data: { day_note: 'Later.' } });
    for (const d of days) {
      expect([await rows(d.client_id), await noteOf(d.id)]).toEqual([[], NOTE]);
    }
  });
});
