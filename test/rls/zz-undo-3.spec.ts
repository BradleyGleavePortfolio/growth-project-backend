/**
 * PLAN-DAYS-TELL-BE on the replayed migration chain: what a double cannot show. Two saves at the same moment, a save
 * while the worker holds the push, the day before for a workout that had no copy of its own, and the name of a program
 * in every copy a client gets. The real services; only Expo is a stand-in. Fictional people.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { readFileSync, writeFileSync } from 'fs';
const [FILE, FROM, TO] = ["src/workout-builder/program-library.service.ts", "this.pushProgramAssigned(r.client_id, nameForClient(master.name));", "this.pushProgramAssigned(r.client_id, master.name);"];
const TEXT = readFileSync(FILE, 'utf8');
if (TEXT.split(FROM).length !== 2) throw new Error('not applied');
writeFileSync(FILE, TEXT.replace(FROM, () => TO));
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

(DB_URL ? describe : describe.skip)("UNDO notice name", () => {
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
  afterAll(() => writeFileSync(FILE, TEXT));
  afterAll(() => prisma.$disconnect());

  it('two saves at the same moment, with two keys or with one: one row and one push', async () => {
    for (const [other, answers] of [
      [undefined, 1],
      ['same', 2],
    ] as const) {
      const [client, id] = await one();
      const day = await read(client, id);
      const key = other && randomUUID();
      const both = await Promise.all([4, other ? 4 : 5].map((n) => sets(client, day, n, key)));
      expect(both.filter((out) => out !== 409).length).toBe(answers);
      expect([(await rows(client)).length, (await pushes(client)).length]).toEqual([1, 1]);
      await outbox.drain();
    }
    expect(expo).toHaveBeenCalledTimes(2);
  });

  it('a save while the worker holds the push: the held one keeps its own day, the new change has its own push', async () => {
    const [client, id] = await one();
    await sets(client, await read(client, id), 4);
    const [first] = await pushes(client);
    expo.mockImplementationOnce(async () => {
      const long = { created_at: new Date(Date.now() - 11 * 60_000) };
      await prisma.notification.updateMany({ where: { user_id: client }, data: long });
      await sets(client, await read(client, id), 5);
      return [{ status: 'ok', id: 't' }];
    });
    await outbox.drain();
    const [held, next, ...more] = await pushes(client);
    expect(held).toMatchObject({ id: first.id, status: 'sent', context: first.context });
    expect([next.status, more.length, (await rows(client)).length]).toEqual(['sent', 0, 2]);
    expect(next.context).not.toEqual(held.context);
    expect(expo).toHaveBeenCalledTimes(2);
  });

  it('a day without a copy of its own: put back it is the same day, and nothing is sent', async () => {
    for (const [last, sent] of [
      [3, 'dropped'],
      [5, 'sent'],
    ] as const) {
      const [client, id] = await one();
      await sets(client, await read(client, id), 4);
      const out = await sets(client, await read(client, id), last);
      expect(out.day.exercises.map((e: any) => e.order)).toEqual([7, 8]); // new numbers twice
      await outbox.drain();
      expect((await pushes(client)).map((p) => p.status)).toEqual([sent]);
    }
  });

  it('a duplicated program: every client reads its real name, the library keeps "(copy)"', async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    const tell = { createNotification: jest.fn(async () => null), sendPush: async () => null };
    const delivery = new ProgramDeliveryService(prisma);
    const library = new ProgramLibraryService(prisma, builder, delivery, scope, stub(tell));
    const data = { coach_id: KIM, owner_user_id: KIM, name: 'Strength foundations', weeks: 1 };
    const { id } = await prisma.workoutProgram.create({ data: { ...data, days_per_week: 1 } });
    await planned({ program_id: id, week_index: 0, day_index: 0, is_template: true });
    const copy = await library.duplicateProgram(KIM, id, {}, randomUUID());
    const [ana, bea, cy] = [await person(KIM), await person(KIM), await person(KIM)];

    const start = { client_ids: [ana], start_date: '2026-12-28' };
    await library.bulkAssign(KIM, copy.id, start, randomUUID());
    const pack = { coach_id: KIM, name: 'Coaching', amount_cents: 9900 };
    const { id: packageId } = await prisma.coachPackage.create({ data: pack });
    const owned = stub<any>({ requireOwnedPackage: async () => undefined });
    const contents = new PackageContentsService(prisma, owned, scope, audit);
    const piece = await contents.attach(KIM, KIM, packageId, {
      ...{ asset_type: 'workout_program', asset_id: copy.id, display_title: copy.name },
      ...{ cadence_kind: 'immediate', cadence_payload: {} },
    });
    await delivery.deliver({
      ...{ masterProgramId: copy.id, tenantCoachId: KIM, actingUserId: KIM, authorKind: 'coach' },
      ...{ clientId: bea, startAt: new Date(), deliveryKey: randomUUID(), source: 'package' },
    });
    await builder.cloneProgramToClient(copy.id, cy, KIM);

    const theirs = { where: { client_id: { in: [ana, bea, cy] } } };
    const read = (await prisma.workoutProgram.findMany(theirs)).map((p) => p.name);
    expect([...read, piece.display_title]).toEqual(Array(4).fill('Strength foundations'));
    expect(tell.createNotification).toHaveBeenCalledWith(
      expect.objectContaining({
        body: 'Your coach added the program Strength foundations to your plan.',
      }),
    );
    const kept = await prisma.workoutProgram.findUniqueOrThrow({ where: { id: copy.id } });
    expect([copy.name, kept.name]).toEqual(Array(2).fill('Strength foundations (copy)'));
  });
});
