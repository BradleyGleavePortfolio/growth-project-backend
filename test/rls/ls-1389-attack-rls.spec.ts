/** LS-1389 round 1: attacks on SEVERAL-CLIENTS-BE. Made-up people. Throwaway branch only. */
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
const [given, has, no, broke] = ['assigned', 'already_assigned', 'failed:not_your_client', 'failed:assign_failed'];
const [MON, SUN] = ['2027-01-18', '2027-01-24'];
const say = (line: string) => void process.stdout.write(`LS1389 ${line}\n`);

(DB_URL ? describe : describe.skip)('LS-1389 attacks', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({
    datasources: { db: { url } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const seen: string[] = [];
  (prisma as unknown as { $on(e: 'query', f: (q: { query: string }) => void): void }).$on('query', (q) => void seen.push(q.query));
  const scope = new SubCoachScopeService(prisma);
  const quiet = async () => undefined;
  const told: string[] = [];
  const silent = stub<never>({
    createNotification: quiet,
    sendPush: async (p: { kind: string; user_id: string; deep_link: string }) =>
      void told.push(`${p.user_id} ${p.kind} ${p.deep_link.split('/')[2]}`),
    write: quiet, pingChat: quiet, emit: quiet,
  });
  const meals = new RealMealPlansService(prisma, silent);
  const builder = new WorkoutBuilderService(prisma, undefined, scope, silent);
  const app = severalClientsApp(meals, builder);
  const [K, Z, S] = Array.from({ length: 3 }, () => randomUUID());
  const person = async (coach_id: string | null, name = 'Live person', id = randomUUID(), more: object = {}) => {
    const role = [K, Z, S].includes(id) ? ('coach' as const) : ('student' as const);
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name, role, coach_id, ...more } });
    return id;
  };
  const people = (n: number, by = K) => Promise.all(Array.from({ length: n }, () => person(by)));
  const mealPlan = async (name = 'Lean week', coach_id = K) =>
    (await prisma.dailyMealPlan.create({ data: { coach_id, name } })).id;
  const workout = async (_n?: string, coach_id = K) => {
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    return (await prisma.workoutPlan.create({ data: { coach_id, name: 'Push day', type: 'strength' as const, exercises: { create: bench } } })).id;
  };
  const press = async (path: string, body: object, by: string) =>
    (await (await app).post(by, `${path}/assignments/several`, body)).data;
  const giveMeal = (id: string, client_ids: string[], by = K, from = MON, to: string | undefined = SUN) =>
    press(`/coach/daily-meal-plans/${id}`, { client_ids, starts_on: from, ends_on: to }, by);
  const giveWorkout = (id: string, client_ids: string[], by = K, at = MON) =>
    press(`/workout-plans/${id}`, { client_ids, scheduled_for: at }, by);
  const mealRows = (daily_meal_plan_id: string) => prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id } });
  const workoutRows = (workout_plan_id: string) =>
    prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id }, include: { snapshot: true } });
  const each = [
    { kind: 'meal', plan: mealPlan, give: giveMeal, rows: mealRows, table: 'DailyMealPlanAssignment' },
    { kind: 'workout', plan: workout, give: giveWorkout, rows: workoutRows, table: 'ClientWorkoutAssignmentSnapshot' },
  ];
  const settle = () => new Promise((done) => setTimeout(done, 400));

  const scopes = new BroadcastScopeService(scope, prisma);
  const segments = new SegmentResolverService(prisma);
  const service = new BroadcastsService(prisma, scopes, segments, stub({}), silent);
  const runs = new BroadcastDispatcherService(prisma, scopes, segments, silent, silent);
  const picked = (...values: string[]) => ({ match: 'all', rules: [{ field: 'client', op: 'in', values }] });
  const flag = process.env.FEATURE_COACH_BROADCASTS;

  beforeAll(async () => {
    process.env.FEATURE_COACH_BROADCASTS = 'true';
    await person(null, 'Kim', K);
    await person(null, 'Zoe', Z);
    await person(K, 'Sam', S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  }, 60_000);
  afterAll(async () => {
    process.env.FEATURE_COACH_BROADCASTS = flag ?? '';
    await (await app).close();
    await prisma.$disconnect();
  });

  it('A1 the preview says and asks the same for every id that is not on the list', async () => {
    const [mine] = await people(1);
    const [foreign, blockedForeign] = await people(2, Z);
    await prisma.userBlock.create({ data: { blocker_id: blockedForeign, blocked_id: K } });
    const gone = await person(K, 'Gone', randomUUID(), { deleted_at: new Date() });
    const archived = await person(K, 'Away', randomUUID(), { archived_at: new Date() });
    const ids = { nobody: randomUUID(), foreign, blockedForeign, gone, archived, Z, K, S };
    const answers: string[] = [];
    for (const [what, id] of Object.entries(ids)) {
      seen.length = 0;
      const took: number[] = [];
      let answer = '';
      for (let i = 0; i < 15; i++) {
        const start = process.hrtime.bigint();
        answer = JSON.stringify(await service.preview(K, picked(mine, id))).split(id).join('ID');
        took.push(Number(process.hrtime.bigint() - start) / 1e6);
      }
      const asked = [...new Set(seen)].length + '/' + seen.length;
      took.sort((a, b) => a - b);
      say(`A1 ${what} sql=${asked} median=${took[7].toFixed(2)}ms`);
      answers.push(`${asked} ${answer}`);
    }
    expect(new Set(answers).size).toBe(1);
  });

  it('A2 how many statements 50 clients take, for the head coach and for a sub-coach', async () => {
    const fifty = await people(50);
    await prisma.subCoachAssignment.createMany({ data: fifty.map((client_id) => ({ head_coach_id: K, sub_coach_id: S, client_id })) });
    for (const k of each) {
      const id = await k.plan();
      seen.length = 0;
      const start = Date.now();
      const { summary } = await k.give(id, fifty);
      say(`A2 ${k.kind} head 50 took ${Date.now() - start}ms, statements=${seen.length}`);
      expect(summary.assigned).toBe(50);
      await settle();
    }
    const push = await workout('', S);
    seen.length = 0;
    const start = Date.now();
    const { summary } = await giveWorkout(push, fifty, S);
    const took = Date.now() - start;
    say(`A2 workout sub-coach 50 took ${took}ms, statements=${seen.length}`);
    expect(summary.assigned).toBe(50);
    expect(took).toBeLessThan(5000);
    await settle();
    await prisma.subCoachAssignment.updateMany({ where: { sub_coach_id: S }, data: { unassigned_at: new Date() } });
  });

  it('A3 a sub-coach picks a client who is the sub-coach own: the preview and the send say the same', async () => {
    const [own] = await people(1, S);
    const { client_ids } = await service.preview(S, picked(own));
    let sent = 0;
    if (client_ids.includes(own)) {
      await service.create(S, { body: 'Hi', timezone: 'UTC', urgent: true, segment: picked(own) }, '');
      await runs.tick(new Date());
      sent = await prisma.coachMessage.count({ where: { client_id: own } });
      const [d] = await prisma.coachBroadcastDelivery.findMany({ where: { recipient_id: own } });
      say(`A3 own client: in client_ids, messages=${sent}, delivery=${d?.status} ${d?.failure_code}`);
    }
    expect(sent).toBe(client_ids.length);
  });

  it.each(each)('A4 $kind: the plan is archived in the middle of a press', async (k) => {
    const [id, [a, b, c]] = [await k.plan(), await people(3)];
    told.length = 0;
    let answer = k.give(id, []);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: b }, data: { name: 'Slow' } });
      answer = k.give(id, [a, b, c]);
      await new Promise((done) => setTimeout(done, 700));
      if (k.kind === 'meal') await meals.archivePlan(K, id);
      else await builder.archivePlan(K, id);
    }, { timeout: 10_000 });
    const out = outcomes(await answer);
    await settle();
    const today = k.kind === 'meal' ? (await meals.getTodayForClient(c, MON)).assignments.length : -1;
    say(`A4 ${k.kind} archived in the middle: ${out.join()} | told c: ${told.filter((t) => t.startsWith(c)).join() || 'nothing'} | c sees ${today}`);
    expect((await k.give(id, [a])).summary).toBeUndefined();
  });

  it.each(each)('A6 $kind: the database refuses one client; the next ones get it, nothing half is left', async (k) => {
    const [id, [a, b, c]] = [await k.plan(), await people(3)];
    const bad = k.kind === 'meal'
      ? `NEW."client_id" = '${b}'`
      : `EXISTS (SELECT 1 FROM "ClientWorkoutAssignment" x WHERE x."id" = NEW."assignment_id" AND x."client_id" = '${b}')`;
    await prisma.$executeRawUnsafe(`CREATE OR REPLACE FUNCTION ls1389_no() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN IF ${bad} THEN RAISE EXCEPTION 'no room'; END IF; RETURN NEW; END $f$`);
    await prisma.$executeRawUnsafe(`CREATE TRIGGER ls1389_t BEFORE INSERT ON "${k.table}" FOR EACH ROW EXECUTE FUNCTION ls1389_no()`);
    told.length = 0;
    const answer = await k.give(id, [a, b, c]);
    await prisma.$executeRawUnsafe(`DROP TRIGGER ls1389_t ON "${k.table}"`);
    await settle();
    expect(outcomes(answer)).toEqual([given, broke, given]);
    expect((await k.rows(id)).map((r) => r.client_id).sort()).toEqual([a, c].sort());
    expect(told.some((t) => t.startsWith(b))).toBe(false);
    expect(outcomes(await k.give(id, [a, b, c]))).toEqual([has, given, has]);
    say(`A6 ${k.kind} sentence: ${answer.results[1].message?.replace(/[0-9a-f-]{36}/, 'REF')}`);
  });

  it.each(each)('A5 $kind: one client whose row is held for 40 s does not hold the others for ever', async (k) => {
    const [id, [a, b, c]] = [await k.plan(), await people(3)];
    let answer = k.give(id, []);
    let release = () => undefined as void;
    const held = new Promise<void>((done) => (release = done));
    const holder = prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: b }, data: { name: 'Held' } });
      await held;
    }, { timeout: 60_000 });
    const start = Date.now();
    answer = k.give(id, [a, b, c]);
    const first = await Promise.race([answer.then(() => 'answered'), new Promise((done) => setTimeout(() => done('waiting'), 40_000))]);
    const at = Date.now() - start;
    release();
    await holder;
    const out = outcomes(await answer);
    say(`A5 ${k.kind}: after ${at}ms ${String(first)}; then ${out.join()} rows=${(await k.rows(id)).length} total=${Date.now() - start}ms`);
    expect(out[2]).toBe(given);
  }, 90_000);

  it('A7 two other plans for one client in the same moment, with a move', async () => {
    const [one, two, [a]] = [await mealPlan('One'), await mealPlan('Two'), await people(1)];
    const push = await workout();
    const [x, y, z] = await Promise.all([giveMeal(one, [a]), giveMeal(two, [a]), giveWorkout(push, [a])]);
    expect([x, y, z].flatMap(outcomes)).toEqual([given, given, given]);
  });

  it('A8 this workout again after the client moved it, or skipped it', async () => {
    const [id, [a, b]] = [await workout(), await people(2)];
    const { results } = await giveWorkout(id, [a, b]);
    await prisma.clientWorkoutAssignment.update({ where: { id: results[0].assignment_id }, data: { scheduled_for: new Date('2027-01-19') } });
    await prisma.clientWorkoutAssignment.update({ where: { id: results[1].assignment_id }, data: { skipped_at: new Date() } });
    say(`A8 moved to Tuesday, skipped: ${outcomes(await giveWorkout(id, [a, b])).join()}`);
  });

  it('A9 a zone in scheduled_for: the day of the row and the day of the check are the same UTC day', async () => {
    const [id, [a]] = [await workout(), await people(1)];
    const all = ['2027-01-18', '2027-01-18T23:59:59.999Z', '2027-01-18T00:00:00-05:00', '2027-01-18T07:00:00+14:00', '2027-01-17T12:00:00Z'];
    const out: string[] = [];
    for (const at of all) out.push(...outcomes(await giveWorkout(id, [a], K, at)));
    expect(out).toEqual([given, has, has, given, has]);
  });

  it('A10 a pick in one stored message and the exclusion of an archived client in another', async () => {
    const [a, b] = await people(2);
    const base = { body: 'Hi', timezone: 'UTC', send_at: new Date(Date.now() + 86_400_000).toISOString() };
    const all = { match: 'all', rules: [], exclude_client_ids: [b] };
    const { id } = await service.create(K, { ...base, segment: all }, '');
    await service.create(K, { ...base, segment: picked(a, b) }, '');
    await prisma.user.update({ where: { id: b }, data: { archived_at: new Date() } });
    const one = JSON.stringify((await service.get(K, id)).segment);
    const list = JSON.stringify((await service.list(K, {})).items.find((r) => r.id === id)?.segment);
    say(`A10 get: ${one.includes(b) ? 'keeps' : 'drops'} the exclusion; list: ${list.includes(b) ? 'keeps' : 'drops'} it`);
    expect(list).toBe(one);
  });

  it('A11 a change of the words with what was read: who was picked and is away for now comes back', async () => {
    const [a, b] = await people(2);
    const base = { body: 'Hi', timezone: 'UTC', urgent: true, recurrence: { freq: 'daily', interval: 1, local_time: '15:00' } };
    const { id } = await service.create(K, { ...base, segment: picked(a, b) }, '');
    await prisma.user.update({ where: { id: b }, data: { archived_at: new Date() } });
    const read = await service.get(K, id);
    await service.update(K, id, { ...base, body: 'Hello', segment: read.segment });
    await prisma.user.update({ where: { id: b }, data: { archived_at: null } });
    const row = await prisma.coachBroadcast.findUniqueOrThrow({ where: { id } });
    say(`A11 after the change the stored rule ${JSON.stringify(row.segment).includes(b) ? 'keeps' : 'has lost'} the client who came back`);
    await service.transition(K, id, 'cancel');
  });

  it('A12 a hand-over that is taken back while the press runs', async () => {
    const [a, b] = await people(2);
    await prisma.subCoachAssignment.createMany({ data: [a, b].map((client_id) => ({ head_coach_id: K, sub_coach_id: S, client_id })) });
    const push = await workout('', S);
    let answer = giveWorkout(push, [], S);
    await prisma.$transaction(async (tx) => {
      await tx.user.update({ where: { id: a }, data: { name: 'Slow' } });
      answer = giveWorkout(push, [a, b], S);
      await new Promise((done) => setTimeout(done, 500));
      await prisma.subCoachAssignment.updateMany({ where: { client_id: { in: [a, b] } }, data: { unassigned_at: new Date() } });
    });
    expect(outcomes(await answer)).toEqual([no, no]);
  });
});
