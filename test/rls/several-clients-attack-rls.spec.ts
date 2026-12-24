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

  it.each(each)('h: an archived client, a client in a block, a skipped day, forms of the day, $kind', async (k) => {
    const [arch, blocks, blocked, plain] = await people(4);
    await prisma.user.update({ where: { id: arch }, data: { archived_at: new Date() } });
    await prisma.userBlock.create({ data: { blocker_id: blocks, blocked_id: K } });
    await prisma.userBlock.create({ data: { blocker_id: K, blocked_id: blocked } });
    const id = await k.plan();
    const list = [arch, blocks, blocked, plain];
    say(`h ${k.kind} several`, outcomes(await k.give(id, list)));
    const path = k.kind === 'a workout' ? `/workout-plans/${id}/assignments` : `/coach/daily-meal-plans/${id}/assignments`;
    const when = k.kind === 'a workout' ? { scheduled_for: `${SUN}T12:00:00.000Z` } : { starts_on: SUN };
    const one = await Promise.all(list.map(async (client_id) => (await (await app).post(K, path, { client_id, ...when }, randomUUID())).status));
    say(`h ${k.kind} one`, one);
    if (k.kind === 'a workout') {
      const send = async (scheduled_for: string) => outcomes((await (await app).post(K, `${path}/several`, { client_ids: [plain], scheduled_for })).data ?? { results: [] });
      say('h the same day as a date, at midnight, at noon in LA', [await send(MON), await send(`${MON}T00:00:00.000Z`), await send(`${MON}T12:00:00-08:00`)]);
      await prisma.clientWorkoutAssignment.updateMany({ where: { client_id: plain, workout_plan_id: id }, data: { skipped_at: new Date() } });
      say('h skipped that day', await send(MON));
    }
  });
});
