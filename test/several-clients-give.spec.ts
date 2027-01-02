/**
 * SEVERAL-CLIENTS-BE, points 5, 6, 9 to 11, 13 and 14: a meal plan or a workout given to several clients in one
 * press, over HTTP with the real services; the rows are plain objects that record every write. What only Postgres
 * can show (days, locks, two presses at once): test/rls/several-clients-rls.spec.ts. Made-up people: coach Kim;
 * clients Maya, Ben and Ana; Omar has moved to another coach; Gone was deleted. The cases of ALREADY-UNTIL-BE carry
 * its name and the number of its own point.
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
const [KIM, MAYA, BEN, ANA, OMAR, GONE, NOBODY, PLAN, OTHER] = Array.from('123456789', (n) =>
  uid(+n),
);
const KEY = 'a1b2c3d4-0000-4000-8000-000000000001';
const DAY = '2027-01-18';
const PLAN_NAME = 'Lean week';

type Row = Record<string, unknown>;
type Args = { where: Row; data: Row };

async function world() {
  const mine = { role: 'student', coach_id: KIM, archived_at: null };
  const people: Row[] = [MAYA, BEN, ANA].map((id) => ({ id, ...mine }));
  people.push({ id: KIM, role: 'coach', coach_id: null });
  people.push({ id: OMAR, role: 'student', coach_id: OTHER });
  people.push({ id: GONE, role: 'student', coach_id: KIM, deleted_at: new Date() });
  const plan: Row = { id: PLAN, coach_id: KIM, archived_at: null, name: PLAN_NAME, exercises: [] };
  const given: Row[] = [];
  const writes: string[] = [];
  const broken = new Set<unknown>();
  /** What happens elsewhere right after a client was given it. */
  const after = { given: (): unknown => undefined };
  const create =
    (table: string) =>
    async ({ data }: Args) => {
      if (broken.has(data.client_id)) throw new Error(`no room for ${PLAN_NAME}`);
      writes.push(table);
      const row = { id: uid(100 + writes.length), ends_on: null, ...data };
      if (data.client_id) {
        given.push(row);
        after.given();
      }
      return row;
    };
  const theirs = ({ where }: Args) => given.filter((g) => g.client_id === where.client_id);
  const fits = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);
  const planOf = jest.fn(async ({ where }: Args) => (fits(plan, where) ? plan : null));
  const db = {
    user: {
      findUnique: async ({ where }: Args) => people.find((p) => fits(p, where)) ?? null,
      findFirst: async ({ where }: Args) => people.find((p) => fits(p, where)) ?? null,
      findMany: async () => people,
    },
    dailyMealPlan: { findFirst: planOf },
    workoutPlan: { findUnique: planOf, findFirst: planOf },
    dailyMealPlanAssignment: {
      create: create('meal'),
      findMany: async (a: Args) => theirs(a).map((g) => ({ ...g, daily_meal_plan: plan })),
    },
    clientWorkoutAssignment: {
      create: create('workout'),
      findFirst: async (a: Args) => theirs(a)[0] ?? null,
    },
    clientWorkoutAssignmentSnapshot: { create: create('snapshot'), findUnique: async () => null },
    workoutBuilderIdempotencyKey: {
      create: async () => ({ id: KEY }),
      updateMany: async () => ({ count: 1 }),
    },
    notification: { findFirst: async () => null },
    $executeRaw: jest.fn(async (_sql: TemplateStringsArray, ..._values: unknown[]) => 1),
  };
  const prisma = stub<PrismaService>({
    ...db,
    $transaction: async (run: (tx: object) => unknown) => run(db),
  });
  const told: unknown[] = [];
  const notifications = stub<NotificationsService>({
    createNotification: async () => undefined,
    sendPush: async (p: Row) => void told.push(`${p.kind} ${p.user_id}`),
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
  return { ...app, db, people, plan, planOf, given, writes, broken, after, news };
}

describe.each(['meal plan', 'workout'])('SEVERAL-CLIENTS-BE: a %s for several clients', (kind) => {
  const isMeal = kind === 'meal plan';
  const path = `/${isMeal ? 'coach/daily-meal-plans' : 'workout-plans'}/${PLAN}/assignments`;
  const several = `${path}/several`;
  const dayField = isMeal ? 'starts_on' : 'scheduled_for';
  const writes = isMeal ? ['meal'] : ['workout', 'snapshot'];
  const told = (...ids: string[]) =>
    ids.map((id) => `${isMeal ? 'meal_plan' : 'workout'}_assigned ${id}`);
  const refusal = isMeal ? 404 : 403; // what the route for one answers for somebody else's plan or client
  const on = (body: object) => ({ ...body, [dayField]: DAY });
  /** A workout waits for a save of it that is still being written, before it is read (SWAP-ONE-UNDO-BE). */
  const waits = isMeal ? [] : ['SELECT 1 FROM "WorkoutPlan" WHERE "id" = ? FOR KEY SHARE'];
  const sql = () => w.db.$executeRaw.mock.calls.map(([words]) => words.join('?'));
  /** Every line the services log from now on. */
  const logLines = () => {
    const lines: unknown[] = [];
    const keep = (...a: unknown[]) => void lines.push(a);
    for (const level of ['log', 'warn', 'error', 'debug'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(keep);
    return lines;
  };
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
      bodies.push({ client_ids: [MAYA], [dayField]: day });
    for (const body of bodies) expect((await w.post(KIM, several, body)).status).toBe(400);
    expect(w.writes).toEqual([]);
    const { status, data } = await w.post(KIM, several, on({ client_ids: Array(50).fill(MAYA) }));
    const one = { client_id: MAYA, status: 'assigned', assignment_id: w.given[0].id };
    expect([status, data.results]).toMatchObject([201, [one]]);
  });

  it("5: the plan must be this coach's and not archived, checked before the first client and once for each", async () => {
    await w.post(KIM, several, on({ client_ids: [MAYA, BEN, ANA] }));
    // Besides these checks, a workout is read once for each client's frozen copy.
    expect(w.planOf).toHaveBeenCalledTimes(isMeal ? 4 : 7);
    for (const change of [{ archived_at: new Date() }, { archived_at: null, coach_id: OTHER }]) {
      Object.assign(w.plan, change);
      const { status } = await w.post(KIM, several, on({ client_ids: [MAYA] }));
      expect(status).toBe(change.archived_at ? 404 : refusal);
    }
    expect(w.given).toHaveLength(3);
  });

  it('6 and 14: each client on its own, each failure with its code and sentence, no name in a log line', async () => {
    const lines = logLines();
    w.broken.add(BEN);
    const client_ids = [OMAR, MAYA, BEN, GONE, NOBODY, KIM, ANA];
    const { data } = await w.post(KIM, several, on({ client_ids }));
    expect(data.results.map((r) => r.client_id)).toEqual(client_ids);
    const [no, gone] = ['failed:not_your_client', 'failed:client_not_found'];
    const out = [no, 'assigned', 'failed:assign_failed', gone, gone, no, 'assigned'];
    expect(outcomes(data)).toEqual(out);
    expect(data.summary).toEqual({ total: 7, assigned: 2, already_assigned: 0, failed: 5 });
    expect(w.given.map((g) => g.client_id)).toEqual([MAYA, ANA]);
    const [omar, , ben, deleted] = data.results.map((r) => r.message);
    expect(omar).toBe('This person is not on your client list, so nothing was given.');
    expect(deleted).toBe('This client account no longer exists.');
    const reference = /contact support with reference ([0-9a-f-]{36})\.$/.exec(ben ?? '')?.[1];
    expect(reference).toBeDefined();
    expect(JSON.stringify(lines)).toContain(reference);
    expect(JSON.stringify(lines)).not.toContain(PLAN_NAME);
  });

  it('ARCHIVED-NO-GIVE-BE 1, 2 and 4: an archived client is named and gets nothing, also alone; the other has it once', async () => {
    const ben = w.people.find((p) => p.id === BEN);
    Object.assign(ben ?? {}, { archived_at: new Date() });
    const body = on({ client_ids: [BEN, MAYA] });
    const { data } = await w.post(KIM, several, body);
    expect(data.results[0]).toEqual({
      client_id: BEN,
      status: 'failed',
      code: 'not_your_client',
      message: 'This person is not on your client list, so nothing was given.',
    });
    expect(data.summary).toEqual({ total: 2, assigned: 1, already_assigned: 0, failed: 1 });
    const second = (await w.post(KIM, several, body)).data;
    expect(outcomes(second)).toEqual(['failed:not_your_client', 'already_assigned']);
    const alone = await w.post(KIM, path, on({ client_id: BEN }), KEY);
    expect(alone).toEqual(await w.post(KIM, path, on({ client_id: OMAR }), KEY));
    expect(alone.status).toBe(refusal);
    expect(w.given.map((g) => g.client_id)).toEqual([MAYA]);
    expect(await w.news()).toEqual(told(MAYA));
  });

  it('9: the route for one keeps its answer and its behaviour', async () => {
    const first = await w.post(KIM, path, on({ client_id: MAYA }), KEY);
    expect(first).toEqual({ status: 201, data: JSON.parse(JSON.stringify(w.given[0])) });
    const row = { client_id: MAYA, assigned_by_coach_id: KIM, [dayField]: new Date(DAY) };
    expect(w.given[0]).toMatchObject(row);
    // Pressed again it gives again, as today, and it holds no lock on the client.
    expect((await w.post(KIM, path, on({ client_id: MAYA }), KEY)).status).toBe(201);
    expect((await w.post(KIM, path, on({ client_id: OMAR }), KEY)).status).toBe(refusal);
    expect(w.writes).toEqual([...writes, ...writes]);
    expect(sql()).toEqual([...waits, ...waits]);
    expect(await w.news()).toEqual(told(MAYA, MAYA));
  });

  it("10: one notice for a client and a press, today's own; none for 'already_assigned' or a second press", async () => {
    await w.post(KIM, path, on({ client_id: ANA }), KEY);
    expect(await w.news()).toEqual(told(ANA));
    const body = on({ client_ids: [MAYA, ANA, BEN, OMAR] });
    const { data } = await w.post(KIM, several, body);
    const [has, no] = ['already_assigned', 'failed:not_your_client'];
    expect(outcomes(data)).toEqual(['assigned', has, 'assigned', no]);
    expect(data.results[1].assignment_id).toBe(w.given[0].id);
    expect(await w.news()).toEqual(told(MAYA, BEN));
    expect(outcomes((await w.post(KIM, several, body)).data)).toEqual([has, has, has, no]);
    expect(await w.news()).toEqual([]);
  });

  it("ALREADY-UNTIL-BE 1: 'already' on a meal plan has its first and last day; no other result, and no workout, has them", async () => {
    await w.post(KIM, path, on({ client_id: ANA }), KEY);
    const { data } = await w.post(KIM, several, on({ client_ids: [ANA, MAYA, OMAR] }));
    const already = { status: 'already_assigned', assignment_id: w.given[0].id };
    const days = { also_on: null, held: { starts_on: DAY, ends_on: null } };
    expect(data.results[0]).toEqual({ client_id: ANA, ...already, ...(isMeal ? days : {}) });
    expect(outcomes(data).slice(1)).toEqual(['assigned', 'failed:not_your_client']);
    for (const r of data.results.slice(1)) expect(r).not.toHaveProperty('held');
  });

  it('ALREADY-UNTIL-BE 2: the first statement for each client limits its waits to 5 seconds, for that transaction alone', async () => {
    await w.post(KIM, several, on({ client_ids: [MAYA, OMAR] }));
    const limit = "SET LOCAL lock_timeout = '5s'";
    const [lock, row] = [expect.stringContaining('advisory'), expect.stringContaining('FOR SHARE')];
    expect(sql()).toEqual([limit, lock, row, ...waits, limit, lock, row]);
  });

  it('ALREADY-UNTIL-BE 3 and 6: archived in the middle, nobody still to come gets a row or a notice; no name in a log line', async () => {
    const lines = logLines();
    w.after.given = () => Object.assign(w.plan, { archived_at: new Date() });
    const { data } = await w.post(KIM, several, on({ client_ids: [MAYA, BEN, ANA] }));
    const failed = 'failed:assign_failed';
    expect(outcomes(data)).toEqual(['assigned', failed, failed]);
    for (const r of data.results.slice(1)) expect(r.message).toContain('Try again, or contact');
    expect(w.given.map((g) => g.client_id)).toEqual([MAYA]); // served before, and keeps it
    expect(w.writes).toEqual(writes);
    expect(await w.news()).toEqual(told(MAYA));
    // The whole of each line: two ids, the reference and the class of the error.
    const line = (id: string) =>
      `^giveToSeveral: plan=${PLAN} client=${id} reference=[0-9a-f-]{36}`;
    const why = ' failed: error=NotFoundException status=404$';
    const both = [BEN, ANA].map((id) => [expect.stringMatching(line(id) + why)]);
    expect(lines).toEqual(both);
  });

  it('ALREADY-UNTIL-BE 5: the route for one keeps its answer: no days, no limit on a wait, 404 for an archived plan', async () => {
    const { data } = await w.post<Row>(KIM, path, on({ client_id: MAYA }), KEY);
    expect(data).toEqual(JSON.parse(JSON.stringify(w.given[0])));
    expect(data).not.toHaveProperty('held');
    expect(sql()).toEqual(waits);
    Object.assign(w.plan, { archived_at: new Date() });
    const { status } = await w.post(KIM, path, on({ client_id: MAYA }), KEY);
    expect([status, w.given.length]).toEqual([404, 1]);
  });

  it('11 and 13: 10 calls a minute, and the only writes are new assignments', async () => {
    const { prototype } = isMeal ? CoachDailyMealPlansController : WorkoutBuilderController;
    const handler = Reflect.get(prototype, isMeal ? 'assignToSeveral' : 'assignPlanToSeveral');
    const limit = (what: string) => Reflect.getMetadata(`THROTTLER:${what}default`, handler);
    expect([limit('LIMIT'), limit('TTL')]).toEqual([10, 60_000]);
    await w.post(KIM, several, on({ client_ids: [MAYA, ANA] }));
    expect(w.writes).toEqual([...writes, ...writes]);
  });
});
