/**
 * SEVERAL-CLIENTS-BE, points 5, 6, 9 to 11, 13 and 14: a meal plan or a workout given to several clients in one
 * press, over HTTP with the real services; the rows are plain objects that record every write. What only Postgres
 * can show (days, locks, two presses at once): test/rls/several-clients-rls.spec.ts. Made-up people: coach Kim;
 * clients Maya, Ben and Ana; Omar has moved to another coach; Gone was deleted.
 */
import { Logger } from '@nestjs/common';
import type { NotificationsService } from '../src/notifications/notifications.service';
import type { PrismaService } from '../src/prisma.service';
import { CoachDailyMealPlansController } from '../src/real-meal-plans/real-meal-plans.controller';
import { RealMealPlansService } from '../src/real-meal-plans/real-meal-plans.service';
import { WorkoutBuilderController } from '../src/workout-builder/workout-builder.controller';
import { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { outcomes, severalClientsApp } from './utils/several-clients-app';
import { stub } from './utils/trial-fakes';

const uid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [KIM, MAYA, BEN, ANA, OMAR, GONE, NOBODY, PLAN, OTHER] = [1, 2, 3, 4, 5, 6, 7, 50, 99].map(
  uid,
);
const KEY = 'a1b2c3d4-0000-4000-8000-000000000001';
const DAY = '2027-01-18';
const PLAN_NAME = 'Lean week';

const KINDS = [
  {
    kind: 'meal plan',
    path: `/coach/daily-meal-plans/${PLAN}/assignments`,
    day: 'starts_on',
    controller: CoachDailyMealPlansController,
    push: 'meal_plan_assigned',
    writes: ['meal'],
    foreign: 404,
  },
  {
    kind: 'workout',
    path: `/workout-plans/${PLAN}/assignments`,
    day: 'scheduled_for',
    controller: WorkoutBuilderController,
    push: 'workout_assigned',
    writes: ['workout', 'snapshot'],
    foreign: 403,
  },
];

type Row = Record<string, unknown>;
type Args = { where: Row; data: Row };

async function world() {
  const person = (id: string, coach_id: string, deleted_at: Date | null = null) => ({
    id,
    role: id === KIM ? 'coach' : 'student',
    coach_id,
    deleted_at,
  });
  const people = [MAYA, BEN, ANA].map((id) => person(id, KIM));
  people.push(person(KIM, ''), person(OMAR, OTHER), person(GONE, KIM, new Date()));
  const plan: Row = { id: PLAN, coach_id: KIM, archived_at: null, name: PLAN_NAME, exercises: [] };
  const given: Row[] = [];
  const writes: string[] = [];
  const broken = new Set<unknown>();
  const create =
    (table: string) =>
    async ({ data }: Args) => {
      if (broken.has(data.client_id)) throw new Error(`no room for ${PLAN_NAME}`);
      writes.push(table);
      const row = { id: uid(100 + writes.length), ends_on: null, ...data };
      if (data.client_id) given.push(row);
      return row;
    };
  const theirs = ({ where }: Args) => given.filter((g) => g.client_id === where.client_id);
  const planOf = jest.fn(async (a: Args) =>
    Object.entries(a.where).every(([k, v]) => plan[k] === v) ? plan : null,
  );
  const db = {
    user: {
      findUnique: async (a: Args) => people.find((p) => p.id === a.where.id) ?? null,
      findFirst: async ({ where: { id, coach_id } }: Args) =>
        people.find((p) => p.id === id && p.coach_id === coach_id) ?? null,
      findMany: async () => people,
    },
    dailyMealPlan: { findFirst: planOf },
    workoutPlan: { findUnique: planOf },
    dailyMealPlanAssignment: {
      create: create('meal'),
      findMany: async (a: Args) => theirs(a).map((g) => ({ ...g, daily_meal_plan: plan })),
    },
    clientWorkoutAssignment: {
      create: create('workout'),
      findFirst: async (a: Args) => theirs(a)[0] ?? null,
    },
    clientWorkoutAssignmentSnapshot: {
      create: create('snapshot'),
      findUnique: async () => null,
    },
    workoutBuilderIdempotencyKey: { create: async () => ({ id: KEY }), update: async () => null },
    notification: { findFirst: async () => null },
    $executeRaw: jest.fn(async () => 1),
  };
  const prisma = stub<PrismaService>({
    ...db,
    $transaction: async (run: (tx: object) => unknown) => run(db),
  });
  const told: unknown[] = [];
  const notifications = stub<NotificationsService>({
    createNotification: async () => undefined,
    sendPush: async (p: Row) => void told.push([p.user_id, p.kind]),
  });
  const app = await severalClientsApp(
    new RealMealPlansService(prisma, notifications),
    new WorkoutBuilderService(prisma, undefined, undefined, notifications),
  );
  /** Who was told since the last look, once the sends that nobody waits for are through. */
  const news = async () => {
    await new Promise((done) => setTimeout(done, 20));
    return told.splice(0);
  };
  return { ...app, db, plan, planOf, given, writes, broken, news };
}

describe.each(KINDS)('SEVERAL-CLIENTS-BE: a $kind for several clients', (k) => {
  const several = `${k.path}/several`;
  const on = (body: object) => ({ ...body, [k.day]: DAY });
  let w: Awaited<ReturnType<typeof world>>;
  beforeEach(async () => void (w = await world()));
  afterEach(async () => {
    await w.close();
    jest.restoreAllMocks();
  });

  it('5: ids are checked for form, 1 to 50, doubled ones once; a bad body is a 400 and writes nothing', async () => {
    const ids = Array.from({ length: 51 }, (_, i) => uid(1000 + i));
    const lists = [[], ids, ["1' OR 1=1"], [7], [null], 'all', undefined];
    const bodies: object[] = lists.map((client_ids) => on({ client_ids }));
    bodies.push(on({ client_ids: [MAYA], coach_id: KIM }));
    for (const day of ['soon', '2027-02-30', undefined])
      bodies.push({ client_ids: [MAYA], [k.day]: day });
    for (const body of bodies) expect((await w.post(KIM, several, body)).status).toBe(400);
    expect(w.writes).toEqual([]);
    const { status, data } = await w.post(KIM, several, on({ client_ids: Array(50).fill(MAYA) }));
    expect([status, data.summary]).toEqual([
      201,
      { total: 1, assigned: 1, already_assigned: 0, failed: 0 },
    ]);
    expect(data.results).toMatchObject([{ client_id: MAYA, assignment_id: w.given[0].id }]);
  });

  it("5: the plan must be this coach's and not archived, checked once before the first client", async () => {
    await w.post(KIM, several, on({ client_ids: [MAYA, BEN, ANA] }));
    // Besides the check, a workout is read once for each client's frozen copy.
    expect(w.planOf).toHaveBeenCalledTimes(k.writes.length === 1 ? 1 : 4);
    for (const change of [{ archived_at: new Date() }, { archived_at: null, coach_id: OTHER }]) {
      Object.assign(w.plan, change);
      const { status } = await w.post(KIM, several, on({ client_ids: [MAYA] }));
      expect(status).toBe(change.archived_at ? 404 : k.foreign);
    }
    expect(w.given).toHaveLength(3);
  });

  it('6 and 14: each client on its own, each failure with its code and sentence, no name in a log line', async () => {
    const lines: unknown[] = [];
    for (const level of ['log', 'warn', 'error', 'debug'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...a: unknown[]) => void lines.push(a));
    }
    w.broken.add(BEN);
    const client_ids = [OMAR, MAYA, BEN, GONE, NOBODY, KIM, ANA];
    const { data } = await w.post(KIM, several, on({ client_ids }));
    expect(data.results.map((r) => r.client_id)).toEqual(client_ids);
    expect(outcomes(data)).toEqual([
      'failed:not_your_client',
      'assigned',
      'failed:assign_failed',
      'failed:client_not_found',
      'failed:client_not_found',
      'failed:not_your_client',
      'assigned',
    ]);
    expect(data.summary).toEqual({ total: 7, assigned: 2, already_assigned: 0, failed: 5 });
    expect(w.given.map((g) => g.client_id)).toEqual([MAYA, ANA]);
    const [omar, , ben, gone] = data.results.map((r) => r.message);
    expect(omar).toBe('This person is not on your client list, so nothing was given.');
    expect(gone).toBe('This client account no longer exists.');
    const reference = /contact support with reference ([0-9a-f-]{36})\.$/.exec(ben ?? '')?.[1];
    expect(reference).toBeDefined();
    expect(JSON.stringify(lines)).toContain(reference);
    expect(JSON.stringify(lines)).not.toContain(PLAN_NAME);
  });

  it('9: the route for one keeps its answer and its behaviour', async () => {
    const first = await w.post(KIM, k.path, on({ client_id: MAYA }), KEY);
    expect(first).toEqual({ status: 201, data: JSON.parse(JSON.stringify(w.given[0])) });
    expect(w.given[0]).toMatchObject({
      client_id: MAYA,
      assigned_by_coach_id: KIM,
      [k.day]: new Date(DAY),
    });
    // Pressed again it gives again, as today, and it holds no lock.
    expect((await w.post(KIM, k.path, on({ client_id: MAYA }), KEY)).status).toBe(201);
    expect((await w.post(KIM, k.path, on({ client_id: OMAR }), KEY)).status).toBe(k.foreign);
    expect(w.writes).toEqual([...k.writes, ...k.writes]);
    expect(w.db.$executeRaw).not.toHaveBeenCalled();
    expect(await w.news()).toEqual([
      [MAYA, k.push],
      [MAYA, k.push],
    ]);
  });

  it("10: one notice for a client and a press, today's own; none for 'already_assigned' or a second press", async () => {
    await w.post(KIM, k.path, on({ client_id: ANA }), KEY);
    expect(await w.news()).toEqual([[ANA, k.push]]);
    const body = on({ client_ids: [MAYA, ANA, BEN, OMAR] });
    const { data } = await w.post(KIM, several, body);
    const [has, no] = ['already_assigned', 'failed:not_your_client'];
    expect(outcomes(data)).toEqual(['assigned', has, 'assigned', no]);
    expect(data.results[1].assignment_id).toBe(w.given[0].id);
    expect(await w.news()).toEqual([
      [MAYA, k.push],
      [BEN, k.push],
    ]);
    expect(outcomes((await w.post(KIM, several, body)).data)).toEqual([has, has, has, no]);
    expect(await w.news()).toEqual([]);
  });

  it('11 and 13: 10 calls a minute, and the only writes are new assignments', async () => {
    const handler = Object.values(Object.getOwnPropertyDescriptors(k.controller.prototype))
      .map((d): unknown => d.value)
      .find((fn) => /assignments\/several$/.test(Reflect.getMetadata('path', Object(fn))));
    const limit = (what: string) =>
      Reflect.getMetadata(`THROTTLER:${what}default`, Object(handler));
    expect([limit('LIMIT'), limit('TTL')]).toEqual([10, 60_000]);
    await w.post(KIM, several, on({ client_ids: [MAYA, ANA] }));
    expect(w.writes).toEqual([...k.writes, ...k.writes]);
  });
});
