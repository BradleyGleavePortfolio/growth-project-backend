/**
 * SEVERAL-CLIENTS-BE, points 1 to 3, 5 to 8 and 11 on a real Postgres with every migration in it. Made-up people,
 * new clients for every case: head coaches K (Kim) and Z, and S, a sub-coach seated on Kim's team. The routes go
 * over HTTP. Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { BroadcastDispatcherService } from '../../src/broadcasts/broadcast-dispatcher.service';
import { BroadcastScopeService } from '../../src/broadcasts/broadcast-scope.service';
import { BroadcastsService } from '../../src/broadcasts/broadcasts.service';
import { SegmentResolverService } from '../../src/broadcasts/segment-resolver.service';
import { PrismaService } from '../../src/prisma.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { outcomes, severalClientsApp } from '../utils/several-clients-app';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('several-clients: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const [given, has, no] = ['assigned', 'already_assigned', 'failed:not_your_client'];
const [LAST, MON, TUE, SUN] = ['2027-01-11', '2027-01-18', '2027-01-19', '2027-01-24'];

(DB_URL ? describe : describe.skip)('ATTACK SEVERAL-CLIENTS-BE', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const quiet = async () => undefined;
  const told = { createNotification: quiet, sendPush: quiet };
  const silent = stub<never>({ ...told, write: quiet, pingChat: quiet, emit: quiet });
  const real = new NotificationsService(prisma, undefined, undefined, new PushDeliveryService(prisma, stub({})));
  const meals = new RealMealPlansService(prisma, real);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, real);
  const app = severalClientsApp(meals, builder);
  const [K, Z, S] = Array.from({ length: 3 }, () => randomUUID());

  const person = async (coach_id: string | null, name = 'Live person', id = randomUUID()) => {
    const role = [K, Z, S].includes(id) ? ('coach' as const) : ('student' as const);
    const email = `${id}@example.test`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
    return id;
  };
  const people = (n: number) => Promise.all(Array.from({ length: n }, () => person(K)));
  const move = (id: string, coach_id: string | null) =>
    prisma.user.update({ where: { id }, data: { coach_id } });
  const mealPlan = async (name = 'Lean week', coach_id = K) =>
    (await prisma.dailyMealPlan.create({ data: { coach_id, name } })).id;
  const workout = async (_name?: string, coach_id = K) => {
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const own = { coach_id, name: 'Push day', type: 'strength' as const };
    return (await prisma.workoutPlan.create({ data: { ...own, exercises: { create: bench } } })).id;
  };
  const press = async (path: string, body: object, by: string) =>
    (await (await app).post(by, `${path}/assignments/several`, body)).data;
  const giveMeal = (id: string, client_ids: string[], from = MON, ends_on?: string, by = K) =>
    press(`/coach/daily-meal-plans/${id}`, { client_ids, starts_on: from, ends_on }, by);
  const giveWorkout = (id: string, client_ids: string[], day = MON, _to?: string, by = K) => {
    const when = { scheduled_for: `${day}T12:00:00.000Z`, scheduled_time: '07:30' };
    return press(`/workout-plans/${id}`, { client_ids, ...when }, by);
  };
  const mealRows = (daily_meal_plan_id: string) =>
    prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id } });
  const include = { snapshot: true };
  const workoutRows = (workout_plan_id: string) =>
    prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id }, include });
  /** Both kinds the same way: a new plan of Kim's, the press, and who has it. */
  const each = [
    { kind: 'a meal plan', plan: mealPlan, give: giveMeal, rows: mealRows },
    { kind: 'a workout', plan: workout, give: giveWorkout, rows: workoutRows },
  ];

  beforeAll(async () => {
    await person(null, 'Kim', K);
    await person(null, 'Zoe', Z);
    await person(K, 'Sam', S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  }, 60_000);
  afterAll(async () => {
    await (await app).close();
    await prisma.$disconnect();
  });


  const say = (what: string, v: unknown) => process.stdout.write(`ATTACK ${what}: ${JSON.stringify(v)}\n`);
  const T = randomUUID();
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const gone = async () => {
    const id = await person(K);
    await prisma.user.update({ where: { id }, data: { deleted_at: new Date() } });
    return id;
  };

  it.each(each)('a: ids, $kind', async (k) => {
    const id = await k.plan();
    const [mine] = await people(1);
    const ids = { theirs: await person(Z), coach: Z, sub: S, nobody: randomUUID(), deleted: await gone(), own: K, upper: mine.toUpperCase(), mine };
    const a = await k.give(id, Object.values(ids));
    say(`a ${k.kind}`, Object.keys(ids).map((n, i) => [n, outcomes(a)[i]]));
    const path = k.kind === 'a workout' ? `/workout-plans/${id}` : `/coach/daily-meal-plans/${id}`;
    const when = { starts_on: MON, scheduled_for: MON };
    const only = k.kind === 'a workout' ? { scheduled_for: MON } : { starts_on: MON };
    const status = async (by: string, client_ids: unknown, more: object = only) =>
      (await (await app).post(by, `${path}/assignments/several`, { client_ids, ...more })).status;
    const fifty1 = Array.from({ length: 51 }, () => randomUUID());
    say(`a ${k.kind} statuses`, {
      '51': await status(K, fifty1), empty: await status(K, []), foreignPlan: await status(Z, [mine]),
      student: await status(`${mine} student`, [mine]), extraField: await status(K, [mine], when),
      bodyCoach: await status(K, [mine], { ...only, assigned_by_coach_id: Z }),
    });
    const [fresh] = await people(1);
    const fiftyTimes = await k.give(id, Array(50).fill(fresh));
    say(`a ${k.kind} one id 50 times`, [fiftyTimes.summary, (await k.rows(id)).filter((r) => r.client_id === fresh).length]);
  });

  it.each(each)('b: five presses of the same 50 at once, $kind', async (k) => {
    const [id, fifty, start] = [await k.plan(), await people(50), Date.now()];
    const answers = await Promise.all(Array.from({ length: 5 }, () => k.give(id, fifty)));
    say(`b ${k.kind}`, { ms: Date.now() - start, sums: answers.map((a) => a.summary), rows: (await k.rows(id)).length });
    await sleep(3000);
    const told = await prisma.notification.groupBy({ by: ['user_id'], where: { user_id: { in: fifty } }, _count: { _all: true } });
    const pushes = await prisma.pushOutbox.count({ where: { user_id: { in: fifty } } });
    say(`b ${k.kind} notices`, { clients: told.length, most: Math.max(...told.map((t) => t._count._all)), pushes });
    expect((await k.rows(id)).length).toBe(50);
    expect(told.every((t) => t._count._all === 1)).toBe(true);
  }, 60_000);

  it.each(each)('b: one press for one and one for several at once, $kind', async (k) => {
    const id = await k.plan();
    const [maya] = await people(1);
    const path = k.kind === 'a workout' ? `/workout-plans/${id}/assignments` : `/coach/daily-meal-plans/${id}/assignments`;
    const when = k.kind === 'a workout' ? { scheduled_for: `${MON}T12:00:00.000Z` } : { starts_on: MON };
    const [one, many] = await Promise.all([(await app).post(K, path, { client_id: maya, ...when }, randomUUID()), k.give(id, [maya])]);
    say(`b one beside several, ${k.kind}`, [one.status, outcomes(many), (await k.rows(id)).length]);
  });

  it.each(each)('c: the plan is archived in the middle, $kind', async (k) => {
    const id = await k.plan();
    const three = await people(3);
    let answer = k.give(id, []);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: three[1] }, data: { name: 'Held' } });
      answer = k.give(id, three);
      await sleep(700);
      if (k.kind === 'a workout') await builder.archivePlan(K, id, randomUUID());
      else await meals.archivePlan(K, id);
    });
    say(`c archived in the middle, ${k.kind}`, outcomes(await answer));
    if (k.kind !== 'a workout') {
      const seen = await Promise.all(three.map((c) => meals.getTodayForClient(c, MON)));
      say('c what the clients see of the archived meal plan', seen.map((s) => s.assignments.length));
    }
    say(`c press after the archive, ${k.kind}`, await k.give(id, three));
  });

  it('c: the client is deleted in the middle, and the coach account of a sub-coach is closed in the middle', async () => {
    const id = await mealPlan();
    const three = await people(3);
    let answer = giveMeal(id, []);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: three[1] }, data: { deleted_at: new Date() } });
      answer = giveMeal(id, three);
      await sleep(700);
    });
    say('c deleted in the middle', outcomes(await answer));
  });

  it('d: a sub-coach, clients of another sub-coach, the hand-over taken back, the seat closed', async () => {
    await person(K, 'Tom', T);
    await prisma.user.update({ where: { id: T }, data: { role: 'coach' } });
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: T } });
    const [mine, theirs, heads] = await people(3);
    const own = await person(S);
    const hand = (sub_coach_id: string, client_id: string) =>
      prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id, client_id } });
    await hand(S, mine);
    await hand(T, theirs);
    const list = [mine, theirs, heads, own];
    const [push, lean] = [await workout('', S), await mealPlan('Lean week', S)];
    say('d workout by the sub-coach', outcomes(await giveWorkout(push, list, MON, '', S)));
    say('d meal plan by the sub-coach', outcomes(await giveMeal(lean, list, MON, SUN, S)));
    const segments = new SegmentResolverService(prisma);
    const service = new BroadcastsService(prisma, new BroadcastScopeService(scope, prisma), segments, stub({}), silent);
    const picked = (...values: string[]) => ({ rules: [{ field: 'client', op: 'in', values }] });
    const p = async (by: string) => {
      const { client_ids, blocked_client_ids, not_on_list_ids } = await service.preview(by, picked(...list));
      const n = (ids: string[]) => ids.map((i) => ['mine', 'theirs', 'heads', 'own'][list.indexOf(i)]);
      return { client_ids: n(client_ids), blocked: n(blocked_client_ids), off: n(not_on_list_ids) };
    };
    say('d preview by the sub-coach', await p(S));
    say('d preview by the head coach', await p(K));
    await prisma.subCoachAssignment.updateMany({ where: { client_id: mine }, data: { unassigned_at: new Date() } });
    say('d taken back: preview', await p(S));
    say('d taken back: workout', outcomes(await giveWorkout(push, list, TUE, '', S)));
    await hand(S, heads);
    await prisma.teamSubCoachAssignment.updateMany({ where: { sub_coach_id: S }, data: { archived_at: new Date() } });
    say('d seat closed: preview', await p(S));
    say('d seat closed: workout', outcomes(await giveWorkout(push, list, SUN, '', S)));
    await prisma.teamSubCoachAssignment.updateMany({ where: { sub_coach_id: S }, data: { archived_at: null } });
  });

  it('e: what a coach reads back of a stored broadcast about ids that are not on the list; archived; 201 ids', async () => {
    const segments = new SegmentResolverService(prisma);
    const service = new BroadcastsService(prisma, new BroadcastScopeService(scope, prisma), segments, stub({}), silent);
    const picked = (...values: string[]) => ({ rules: [{ field: 'client', op: 'in', values }] });
    const [maya, left, archived] = await people(3);
    await move(left, Z);
    await prisma.user.update({ where: { id: archived }, data: { archived_at: new Date() } });
    const ids = { maya, left, archived, foreign: await person(Z), nobody: randomUUID(), deleted: await gone(), coach: Z, own: K };
    const name = (id: string) => Object.entries(ids).find(([, v]) => v === id)?.[0];
    const pre = await service.preview(K, picked(...Object.values(ids)));
    say('e preview', { gets: pre.client_ids.map(name), off: pre.not_on_list_ids.map(name), blocked: pre.blocked_client_ids });
    const made = await service.create(K, { body: 'x', segment: picked(...Object.values(ids)), timezone: 'UTC', status: 'draft' }, '');
    const read = JSON.stringify([made.segment, (await service.get(K, made.id)).segment, (await service.list(K, {})).items.find((b) => b.id === made.id)?.segment]);
    say('e read back names', Object.entries(ids).filter(([, v]) => read.includes(v)).map(([n]) => n));
    const many = Array.from({ length: 201 }, () => randomUUID());
    say('e 201 ids', await service.preview(K, picked(...many)).then(() => 'taken', (e) => e.getResponse()));
    say('e 200 ids', (await service.preview(K, picked(...many.slice(1)))).not_on_list_ids.length);
    say('e only off-list ids: send', await service.create(K, { body: 'x', segment: picked(left, many[0]), timezone: 'UTC' }, '').then(() => 'taken', (e) => e.getResponse().code));
  });

  it('f: days of meal plans, and a plan kept from the coach before', async () => {
    const [id, client] = [await mealPlan(), await people(1)];
    await giveMeal(id, client, MON);
    say('f from today without an end, held from next week', outcomes(await giveMeal(id, client, LAST)));
    say('f ends the day before', outcomes(await giveMeal(id, client, LAST, '2027-01-17')));
    say('f one day only, the day before that', outcomes(await giveMeal(id, client, '2027-01-10', '2027-01-10')));
    say('f now held twice: a press over all', (await giveMeal(id, client, '2027-01-01')).results);
    const [omar] = await people(1);
    const old = await mealPlan('Old coach plan');
    await giveMeal(old, [omar], LAST);
    await move(omar, Z);
    say('f new coach gives a plan to a client who kept one', (await giveMeal(await mealPlan('New', Z), [omar], MON, SUN, Z)).results[0].also_on);
    const bad = await (await app).post(K, `/coach/daily-meal-plans/${id}/assignments/several`, { client_ids: client, starts_on: SUN, ends_on: MON });
    say('f ends before it starts', bad);
  });

  it('g: 50 clients with the real notices, three times', async () => {
    for (const k of each) {
      const took: number[] = [];
      for (let i = 0; i < 3; i++) {
        const [id, fifty, start] = [await k.plan(), await people(50), Date.now()];
        await k.give(id, fifty);
        took.push(Date.now() - start);
        await sleep(1500);
      }
      say(`g ${k.kind} ms for 50`, took);
    }
  }, 60_000);
});
