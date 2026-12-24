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

(DB_URL ? describe : describe.skip)('SEVERAL-CLIENTS-BE on a live database', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const quiet = async () => undefined;
  const told = { createNotification: quiet, sendPush: quiet };
  const silent = stub<never>({ ...told, write: quiet, pingChat: quiet, emit: quiet });
  const meals = new RealMealPlansService(prisma, silent);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, silent);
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

  it.each(each)('7: $kind once for each client, also when presses meet', async (k) => {
    const [id, all] = [await k.plan(), await people(12)];
    const lists = [all.slice(0, 9), all.slice(3), all, [...all].reverse()];
    const answers = await Promise.all(lists.map((list) => k.give(id, list)));
    answers.push(await k.give(id, all)); // the same press again after a lost answer
    const rows = new Map((await k.rows(id)).map((r) => [r.client_id, r.id]));
    expect(await k.rows(id)).toHaveLength(12);
    expect(answers.map((a) => a.summary.failed)).toEqual([0, 0, 0, 0, 0]);
    expect(answers.reduce((n, a) => n + a.summary.assigned, 0)).toBe(12);
    expect(answers[4].summary.already_assigned).toBe(12);
    for (const r of answers.flatMap((a) => a.results)) {
      expect(r.assignment_id).toBe(rows.get(r.client_id));
    }
  });

  it.each([
    ['from today on, held from next week', [MON], [LAST], has],
    ['ends the day before', [MON, SUN], [LAST, '2027-01-17'], given],
    ['ends on its first day', [MON, SUN], [LAST, MON], has],
    ['starts on its last day', [MON, SUN], [SUN], has],
    ['starts the day after', [MON, SUN], ['2027-01-25'], given],
  ])('7: this meal plan again, %s', async (_when, held, asked, status) => {
    const [id, client] = [await mealPlan(), await people(1)];
    const [first] = (await giveMeal(id, client, ...held)).results;
    const [second] = (await giveMeal(id, client, ...asked)).results;
    expect(second.status).toBe(status);
    expect(second.assignment_id === first.assignment_id).toBe(status === has);
  });

  it('7: this workout again: "already" while it is open on that day, not on another day or once finished', async () => {
    const [id, client] = [await workout(), await people(1)];
    const give = async (day: string) => outcomes(await giveWorkout(id, client, day))[0];
    expect([await give(MON), await give(MON), await give(TUE)]).toEqual([given, has, given]);
    const where = { workout_plan_id: id, scheduled_for: new Date(`${MON}T12:00:00Z`) };
    await prisma.clientWorkoutAssignment.updateMany({ where, data: { completed_at: new Date() } });
    expect(await give(MON)).toBe(given);
    const row = { scheduled_time: '07:30', snapshot: { plan_name: 'Push day' } };
    expect(await workoutRows(id)).toMatchObject([row, row, row]);
  });

  it('8: also_on names the other plan on these days that ends last; the plan is given all the same', async () => {
    const names = ['Lean week', 'Short', 'Long', 'Later', 'Gone'];
    const [id, short, long, later, gone] = await Promise.all(names.map((name) => mealPlan(name)));
    const three = await people(3);
    const [maya, ben, ana] = three;
    await giveMeal(short, [maya, ben], LAST, MON);
    await giveMeal(long, [maya], LAST, TUE);
    await giveMeal(later, [ana], '2027-02-01');
    await giveMeal(gone, [ana], LAST);
    await meals.archivePlan(K, gone); // Ana no longer sees it
    const answer = await giveMeal(id, three, MON, SUN);
    expect(outcomes(answer)).toEqual([given, given, given]);
    const other = (name: string, ends_on: string) => ({ name, ends_on });
    const also = answer.results.map((r) => r.also_on);
    expect(also).toEqual([other('Long', TUE), other('Short', MON), null]);
    await giveMeal(later, [maya], SUN);
    const [last] = (await giveMeal(id, [maya], MON, SUN)).results;
    expect(last).toMatchObject({ status: has, also_on: { name: 'Later', ends_on: null } });
  });

  it.each(each)('6: $kind: who moves away in the middle gets nothing, the others do', async (k) => {
    const [id, [maya, omar, ana]] = [await k.plan(), await people(3)];
    const holds = async () => (await k.rows(id)).map((r) => r.client_id).sort();
    let answer = k.give(id, []);
    // The move is not through yet when the press reaches Omar: the server waits for it.
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: omar }, data: { coach_id: Z } });
      answer = k.give(id, [maya, omar, ana]);
      await new Promise((done) => setTimeout(done, 1000));
      expect(await holds()).toEqual([maya]);
    });
    expect(outcomes(await answer)).toEqual([given, no, given]);
    expect(await holds()).toEqual([maya, ana].sort());
  });

  it('5: a sub-coach gives a workout to who was handed over, while that holds; a meal plan to none of them, as today', async () => {
    const [mine, heads] = await people(2);
    const handed = { head_coach_id: K, sub_coach_id: S, client_id: mine };
    await prisma.subCoachAssignment.create({ data: handed });
    const [push, lean] = [await workout('', S), await mealPlan('Lean week', S)];
    const both = [mine, heads];
    expect(outcomes(await giveWorkout(push, both, MON, '', S))).toEqual([given, no]);
    expect(outcomes(await giveMeal(lean, both, MON, SUN, S))).toEqual([no, no]);
    const one = { client_id: mine, starts_on: MON };
    const today = await (await app).post(S, `/coach/daily-meal-plans/${lean}/assignments`, one);
    expect(today.status).toBe(404);
    await prisma.subCoachAssignment.updateMany({
      data: { unassigned_at: new Date() },
      where: handed,
    });
    expect(outcomes(await giveWorkout(push, both, TUE, '', S))).toEqual([no, no]);
  });

  it.each(each)('11: $kind for 50 clients is through in under 5 seconds', async (k) => {
    const [id, fifty, start] = [await k.plan(), await people(50), Date.now()];
    const { summary } = await k.give(id, fifty);
    const took = Date.now() - start;
    process.stdout.write(`several-clients: ${k.kind} for 50 clients took ${took} ms\n`);
    expect([summary.assigned, (await k.rows(id)).length]).toEqual([50, 50]);
    expect(took).toBeLessThan(5000);
  });

  describe('a message to clients picked by hand', () => {
    const scopes = new BroadcastScopeService(scope, prisma);
    const segments = new SegmentResolverService(prisma);
    const service = new BroadcastsService(prisma, scopes, segments, stub({}), silent);
    const runs = new BroadcastDispatcherService(prisma, scopes, segments, silent, silent);
    const picked = (...values: string[]) => ({ rules: [{ field: 'client', op: 'in', values }] });
    const words = { body: 'Hi {first_name}', timezone: 'UTC', urgent: true };
    const send = (segment: object, more: object = {}) =>
      service.create(K, { ...words, segment, ...more }, '');
    /** Runs what is due at `now`: the words that arrived, by the client whose chat they are in. */
    const chats = async (now = new Date()) => {
      await prisma.coachMessage.deleteMany({ where: { coach_id: K } });
      await runs.tick(now);
      const messages = await prisma.coachMessage.findMany({ where: { coach_id: K } });
      return Object.fromEntries(messages.map((m) => [m.client_id, m.body]));
    };
    const flag = process.env.FEATURE_COACH_BROADCASTS;
    beforeAll(() => void (process.env.FEATURE_COACH_BROADCASTS = 'true'));
    afterAll(() => void (process.env.FEATURE_COACH_BROADCASTS = flag ?? ''));

    it('1 and 3: each of the picked gets it in their own chat with their own first name, nobody else does', async () => {
      const names = ['Maya M', 'Ben B', 'Ana A', 'Omar O'];
      const four = await Promise.all(names.map((name) => person(K, name)));
      const [maya, ben, ana, omar] = four;
      const foreign = await person(Z, 'Not Hers');
      await prisma.userBlock.create({ data: { blocker_id: ben, blocked_id: K } });
      const lists = { blocked_client_ids: [ben], not_on_list_ids: [foreign] };
      const seen = await service.preview(K, picked(...four, foreign));
      expect(seen).toMatchObject({ recipient_count: 3, ...lists });
      await send(picked(...four, foreign));
      // A block that comes after the preview holds as well.
      await prisma.userBlock.create({ data: { blocker_id: K, blocked_id: omar } });
      expect(await chats()).toEqual({ [maya]: 'Hi Maya', [ana]: 'Hi Ana' });
    });

    it('2: repeating, it goes to the picked who are on the list that day; when all have left, to nobody', async () => {
      const four = await people(4);
      const [maya, ben, ana, omar] = four;
      const recurrence = { freq: 'daily', local_time: '15:00' };
      const { id } = await send(picked(...four), { recurrence });
      const next = async () => {
        const row = await prisma.coachBroadcast.findUniqueOrThrow({ where: { id } });
        return Object.keys(await chats(row.next_run_at ?? undefined)).sort();
      };
      expect(await next()).toEqual([...four].sort());
      await move(maya, Z);
      await move(ben, null);
      expect(await next()).toEqual([ana, omar].sort());
      await move(maya, K);
      expect(await next()).toEqual([maya, ana, omar].sort());
      for (const client of four) await move(client, Z);
      expect(await next()).toEqual([]);
      expect(await service.get(K, id)).toMatchObject({ segment: picked() });
    });
  });
});
