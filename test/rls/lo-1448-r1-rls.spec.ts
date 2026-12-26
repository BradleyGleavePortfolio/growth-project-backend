/**
 * LO lens, round 1 of growth-project-backend#1448, on a real Postgres with every migration in it: a coach with fifty
 * clients picks twelve. Made-up people. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { CoachService } from '../../src/coach/coach.service';
import { MealPlanAssetResolver } from '../../src/packages/asset-resolvers/meal-plan.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { PlannedWorkoutsReadService } from '../../src/workout-builder/planned-workouts-read.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('lo-1448: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Result = { client_id: string; status: string; code?: string; message?: string; replayed?: boolean };
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const iso = (d: Date) => d.toISOString().slice(0, 10);
const DAY = iso(new Date());

(DB_URL ? describe : describe.skip)('LO 1448 round 1', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const told: string[] = [];
  const phone = stub<never>({
    createNotification: async () => undefined,
    sendPush: async (p: { user_id: string }) => void told.push(p.user_id),
  });
  const build = (at: string) => {
    const prisma = new PrismaService({ datasources: { db: { url: at } } });
    const scope = new SubCoachScopeService(prisma);
    const audit = new AuditService(prisma);
    const builder = new WorkoutBuilderService(prisma, undefined, scope, phone);
    const delivery = new ProgramDeliveryService(prisma);
    const library = new ProgramLibraryService(prisma, builder, delivery, scope, phone);
    return {
      ...{ prisma, scope, audit, builder, delivery, library },
      meals: new RealMealPlansService(prisma, phone),
      coach: new CoachService(prisma, audit, undefined, scope),
      days: new PlanDaysService(prisma, builder, audit),
      planned: new PlannedWorkoutsReadService(prisma, builder, library),
    };
  };
  type World = ReturnType<typeof build>;
  const w = build(url);
  const { prisma, coach } = w;
  const [K, Z] = [randomUUID(), randomUUID()];
  const caller = { id: K, role: 'coach' };
  const from = { ip: null, userAgent: null };

  const person = async (coach_id: string | null, id = randomUUID()) => {
    const role = [K, Z].includes(id) ? ('coach' as const) : ('student' as const);
    const data = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id };
    return (await prisma.user.create({ data })).id;
  };
  const people = async (n: number) => {
    const ids: string[] = [];
    for (let i = 0; i < n; i += 1) ids.push(await person(K));
    return ids;
  };
  const archive = (id: string) => coach.archiveClient(K, id, 'coach');
  const back = (id: string) => coach.unarchiveClient(K, id, 'coach');
  const day = async (more: object = {}) => {
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const own = { coach_id: K, name: 'Push day', type: 'strength' as const, ...more };
    return (await prisma.workoutPlan.create({ data: { ...own, exercises: { create: bench } } })).id;
  };
  const mealPlan = async () =>
    (await prisma.dailyMealPlan.create({ data: { coach_id: K, name: 'Lean week' } })).id;
  const program = async () => {
    const data = { coach_id: K, owner_user_id: K, name: 'Base', weeks: 1, days_per_week: 2 };
    const { id: program_id } = await prisma.workoutProgram.create({ data });
    for (const day_index of [0, 2]) await day({ program_id, week_index: 0, day_index, is_template: true });
    return program_id;
  };
  const count = (ids: (string | null)[]) => {
    const n: Record<string, number> = {};
    for (const id of ids) n[id ?? 'none'] = (n[id ?? 'none'] ?? 0) + 1;
    return n;
  };
  const NOTHING = 'This person is not on your client list, so nothing was given.';
  const NOT_ASSIGNED = 'This person is not on your client list, so the program was not assigned.';
  const GONE = 'This client account no longer exists.';
  const kinds = [
    {
      kind: 'a meal plan', make: mealPlan, words: NOTHING, again: 'already_assigned',
      give: async (id: string, client_ids: string[], _key: string, by: World = w): Promise<Result[]> =>
        (await by.meals.assignPlanToSeveral(K, id, { client_ids, starts_on: DAY })).results,
      who: async (id: string) =>
        count((await prisma.dailyMealPlanAssignment.findMany({ where: { daily_meal_plan_id: id } })).map((r) => r.client_id)),
    },
    {
      kind: 'a workout', make: day, words: NOTHING, again: 'already_assigned',
      give: async (id: string, client_ids: string[], _key: string, by: World = w): Promise<Result[]> =>
        (await by.builder.assignPlanToSeveral(K, id, { client_ids, scheduled_for: DAY })).results,
      who: async (id: string) =>
        count((await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id } })).map((r) => r.client_id)),
    },
    {
      kind: 'a program', make: program, words: NOT_ASSIGNED, again: 'assigned',
      give: async (id: string, client_ids: string[], key: string, by: World = w): Promise<Result[]> =>
        (await by.library.bulkAssign(K, id, { client_ids, start_date: DAY }, key)).results,
      who: async (id: string) =>
        count((await prisma.workoutProgram.findMany({ where: { cloned_from_id: id } })).map((r) => r.client_id)),
    },
  ];
  const says = (rs: Result[]) =>
    Object.fromEntries(rs.map((r) => [r.client_id, r.status === 'failed' ? `${r.code}: ${r.message}` : r.status]));

  const flag = process.env.FEATURE_MWB_TEMPLATES;
  beforeAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    await person(null, K);
    await person(null, Z);
  }, 60_000);
  afterAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = flag ?? '';
    await prisma.$disconnect();
  });

  it.each(kinds)('A: twelve of fifty get $kind; each of the others is told true, also sent again and after a return', async (k) => {
    const fifty = await people(50);
    const twelve = fifty.slice(10, 22);
    const [archived, left, moved, deleted, both, has, hadThenArchived, ...rest] = twelve;
    const id = await k.make();
    const [before, key, other] = [randomUUID(), randomUUID(), randomUUID()];
    // Two had it from an earlier press.
    expect(Object.values(says(await k.give(id, [has, hadThenArchived], before)))).toEqual(['assigned', 'assigned']);
    await archive(archived);
    await archive(hadThenArchived);
    await prisma.user.update({ where: { id: left }, data: { coach_id: null } });
    await prisma.user.update({ where: { id: moved }, data: { coach_id: Z } });
    await prisma.user.update({ where: { id: deleted }, data: { deleted_at: new Date() } });
    await prisma.user.update({ where: { id: both }, data: { deleted_at: new Date(), archived_at: new Date() } });
    const fresh = await person(K); // joined a minute ago
    const picked = [...twelve, fresh];
    told.length = 0;
    const out = {
      ...{ [archived]: `not_your_client: ${k.words}`, [left]: `not_your_client: ${k.words}` },
      ...{ [moved]: `not_your_client: ${k.words}`, [hadThenArchived]: `not_your_client: ${k.words}` },
      ...{ [deleted]: `client_not_found: ${GONE}`, [both]: `client_not_found: ${GONE}` },
    };
    const first = await k.give(id, picked, key);
    expect(first.map((r) => r.client_id)).toEqual(picked);
    expect(says(first)).toEqual({
      ...out, [has]: 'already_assigned', ...Object.fromEntries([...rest, fresh].map((c) => [c, 'assigned'])),
    });
    const once = Object.fromEntries([...rest, fresh, has, hadThenArchived].map((c) => [c, 1]));
    expect(await k.who(id)).toEqual(once);
    // The same press again, and a new one.
    expect(says(await k.give(id, picked, key))).toEqual({
      ...out, [has]: 'already_assigned', ...Object.fromEntries([...rest, fresh].map((c) => [c, k.again])),
    });
    expect(says(await k.give(id, picked, other))).toEqual({
      ...out, [has]: 'already_assigned', ...Object.fromEntries([...rest, fresh].map((c) => [c, 'already_assigned'])),
    });
    expect(await k.who(id)).toEqual(once);
    await sleep(400);
    expect(count(told)).toEqual(Object.fromEntries([...rest, fresh].map((c) => [c, 1])));
    // Both come back: one gets it now, the other has it since before; then nobody a second time.
    await back(archived);
    await back(hadThenArchived);
    expect(says(await k.give(id, [archived, hadThenArchived], key))).toEqual({
      [archived]: 'assigned', [hadThenArchived]: 'already_assigned',
    });
    expect(says(await k.give(id, [archived, hadThenArchived], other))).toEqual({
      [archived]: 'already_assigned', [hadThenArchived]: 'already_assigned',
    });
    expect(await k.who(id)).toEqual({ ...once, [archived]: 1 });
    // Nobody of the fifty who was not picked has anything.
    const has2 = await k.who(id);
    expect(fifty.filter((c) => !twelve.includes(c) && has2[c])).toEqual([]);
  }, 120_000);

  it('B: a plan from before stays, day by day; the coach page of that client reads, changes, ends and takes back', async () => {
    const [omar] = await people(1);
    const [lean, push, base] = [await mealPlan(), await day(), await program()];
    await w.meals.assignPlan(K, lean, { client_id: omar, starts_on: DAY });
    await w.builder.assignPlan(K, push, { client_id: omar, scheduled_for: DAY }, randomUUID());
    await w.library.bulkAssign(K, base, { client_ids: [omar], start_date: DAY }, randomUUID());
    const look = async () => ({
      week: await w.days.readWeek(caller, omar, undefined, from),
      planned: await w.planned.read(K, omar),
      assignees: await w.library.listAssignees(K, base, { limit: 10, cursor: null }),
      food: (await w.meals.listAssignmentsForCoach(K, lean)).map((a) => a.client_id),
      mine: ((await w.builder.listMyAssignments(omar)) as { items: { id: string }[] }).items.map((a) => a.id),
      today: JSON.stringify(await w.meals.getTodayForClient(omar, DAY)).includes('Lean week'),
    });
    const before = await look();
    expect(before.mine).toHaveLength(3);
    expect(before.food).toEqual([omar]);
    expect(before.today).toBe(true);
    await archive(omar);
    expect(await look()).toEqual(before);
    // A change of a day.
    const [first] = before.week.days as { id: string; version: string }[];
    const note = { version: first.version, note: 'Slow on the way down' };
    const saved = await w.days.saveDay(caller, omar, first.id, note, randomUUID(), from);
    expect(saved.changed).toEqual([first.id]);
    // Taking back, ending.
    const off = await w.library.unassignClient(K, base, omar);
    expect(off.removed_workouts + off.kept_workouts).toBe(2);
    const [meal] = await w.meals.listAssignmentsForCoach(K, lean);
    const yesterday = iso(new Date(Date.now() - 864e5));
    await w.meals.endAssignment(K, lean, meal.id, { ends_on: yesterday });
    expect(await w.meals.listAssignmentsForCoach(K, lean)).toEqual([]);
  }, 60_000);

  it('C: what is bought still comes through the package pieces while archived, once each, also when the piece is sent again', async () => {
    const [omar] = await people(1);
    const [lean, push, base] = [await mealPlan(), await day(), await program()];
    const seat = new ResolverSubCoachScope(w.scope);
    const workouts = new WorkoutAssetResolver(w.builder, seat, w.delivery);
    const food = new MealPlanAssetResolver(prisma, seat);
    await archive(omar);
    const clientPurchaseId = randomUUID();
    for (let twice = 0; twice < 2; twice += 1) {
      for (const [n, assetId] of [push, base].entries())
        await workouts.materialise({ clientId: omar, coachId: K, assetId, clientPurchaseId, contentId: `c${n}` });
      await food.materialise({ clientId: omar, coachId: K, assetId: lean, clientPurchaseId, contentId: 'c9' });
    }
    expect(await kinds[0].who(lean)).toEqual({ [omar]: 1 });
    expect(await kinds[1].who(push)).toEqual({ [omar]: 1 });
    expect(await kinds[2].who(base)).toEqual({ [omar]: 1 });
  }, 60_000);

  it.each(kinds)('D: $kind and the archive in the same moment, ten times: given and there, or refused and not there', async (k) => {
    const ends: string[] = [];
    for (let round = 0; round < 10; round += 1) {
      const [id, [omar, maya]] = [await k.make(), await people(2)];
      told.length = 0;
      const [results] = await Promise.all([
        k.give(id, [omar, maya], randomUUID()),
        sleep(round * 3).then(() => archive(omar)),
      ]);
      const said = says(results);
      expect(said[maya]).toBe('assigned');
      const there = (await k.who(id))[omar] ?? 0;
      expect([said[omar], there]).toEqual(there ? ['assigned', 1] : [`not_your_client: ${k.words}`, 0]);
      await sleep(250);
      expect(told.filter((c) => c === omar)).toHaveLength(there);
      ends.push(there ? 'given' : 'refused');
    }
    console.log(`LO-MEASURE race ${k.kind}: ${ends.join(' ')}`);
  }, 60_000);

  it.each(kinds)('E: two presses of $kind at one moment, one client archived: once each, never the archived one', async (k) => {
    const [id, [omar, maya, ana]] = [await k.make(), await people(3)];
    await archive(omar);
    const same = randomUUID();
    const answers = await Promise.all([same, same, randomUUID()].map((key) => k.give(id, [maya, omar, ana], key)));
    for (const results of answers) {
      expect(says(results)[omar]).toBe(`not_your_client: ${k.words}`);
      expect(results.filter((r) => r.status === 'failed')).toHaveLength(1);
    }
    expect(await k.who(id)).toEqual({ [maya]: 1, [ana]: 1 });
  }, 60_000);

  it.each(kinds)('F: $kind as the role service_role, which is no superuser: the same answers', async (k) => {
    const at = `${url}${url.includes('?') ? '&' : '?'}options=-c%20role%3Dservice_role`;
    const svc = build(at);
    try {
      const [{ who }] = await svc.prisma.$queryRaw<{ who: string }[]>`SELECT current_user::text AS who`;
      expect(who).toBe('service_role');
      const [id, [omar, maya]] = [await k.make(), await people(2)];
      await archive(omar);
      expect(says(await k.give(id, [omar, maya], randomUUID(), svc))).toEqual({
        [omar]: `not_your_client: ${k.words}`, [maya]: 'assigned',
      });
      expect(await k.who(id)).toEqual({ [maya]: 1 });
    } finally {
      await svc.prisma.$disconnect();
    }
  }, 60_000);

  it('F: under row security an archived client still reads what they have, and nobody else reads it', async () => {
    const [omar, maya] = await people(2);
    const [push, lean] = [await day(), await mealPlan()];
    await w.builder.assignPlan(K, push, { client_id: omar, scheduled_for: DAY }, randomUUID());
    await w.meals.assignPlan(K, lean, { client_id: omar, starts_on: DAY });
    await archive(omar);
    const reads = (id: string, role: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: id, role: 'authenticated' })}, true)`;
        await tx.$executeRaw`SELECT set_config('app.current_user_id', ${id}, true)`;
        await tx.$executeRaw`SELECT set_config('app.current_user_role', ${role}, true)`;
        return [
          await tx.clientWorkoutAssignment.count({ where: { client_id: omar } }),
          await tx.dailyMealPlanAssignment.count({ where: { client_id: omar } }),
        ];
      });
    expect(await reads(omar, 'student')).toEqual([1, 1]);
    expect(await reads(maya, 'student')).toEqual([0, 0]);
  }, 60_000);

  it.each([kinds[0], kinds[2]])('G: measured only: $kind while the account of the first client is held for 36 seconds', async (k) => {
    const [id, [omar, maya]] = [await k.make(), await people(2)];
    const t0 = Date.now();
    let took = 0;
    let answer = Promise.resolve<Result[]>([]);
    await prisma.$transaction(
      async (tx) => {
        await tx.$executeRaw`SELECT 1 FROM "User" WHERE "id" = ${omar} FOR UPDATE`;
        answer = k.give(id, [omar, maya], randomUUID()).then((r) => ((took = Date.now() - t0), r));
        await sleep(36_000);
      },
      { maxWait: 10_000, timeout: 60_000 },
    );
    const results = await answer;
    console.log(`LO-MEASURE held 36 s, ${k.kind}: answered after ${took} ms: ${results.map((r) => r.code ?? r.status).join(', ')}`);
    expect(results.map((r) => r.client_id)).toEqual([omar, maya]);
    expect(results[1].status).toBe('assigned');
    expect(await k.who(id)).toEqual(results[0].status === 'assigned' ? { [omar]: 1, [maya]: 1 } : { [maya]: 1 });
  }, 120_000);
});
