/** Review probe LS-SKIPPED-SEEN-BE-1 (throwaway): time beside many other people's sets, the longest saves, and who may read. */
import { randomUUID } from 'crypto';
import { performance } from 'perf_hooks';
import { CoachService } from '../../src/coach/coach.service';
import { CoachService as MainService } from '../../src/coach/coach.service.main';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const say = (line: string) => process.stdout.write(`PROBE ${line}\n`);
const DAY = 86_400_000;
jest.setTimeout(600_000);

(DB_URL ? describe : describe.skip)('LS probe', () => {
  const prisma: any = new PrismaService({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] } as any);
  const audit: any = { write: async () => undefined };
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, audit, scope);
  const head = new CoachService(prisma, audit, consent, scope);
  const main = new MainService(prisma, audit, consent, scope);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const quiet: any = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, quiet, quiet);
  const [K, F, S, O] = Array.from({ length: 4 }, () => randomUUID());
  const queries: Array<{ query: string; params: string; duration: number }> = [];
  let listen = false;
  prisma.$on('query', (e: any) => { if (listen) queries.push(e); });

  const person = async (coach_id: string | null, id: string = randomUUID(), role = coach_id ? 'student' : 'coach') => {
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
    return id;
  };
  const IDS = ['seed:legs-001', 'seed:push-003', 'seed:pull-001', 'seed:core-001', 'seed:push-009', 'seed:bw-082', 'seed:bw-035', 'seed:bw-049'];
  const planOf = async (exercises = IDS) => (await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Lower A', type: 'strength', exercises: { create: exercises.map((exercise_external_id, i) => ({ exercise_external_id, order: i + 1, sets: 3, reps_or_duration_seconds: 8 })) } } })).id;
  const give = async (plan: string, client: string, at = 0) => (await builder.assignPlan(K, plan, { client_id: client, scheduled_for: new Date(Date.now() + at * DAY).toISOString() })).id as string;
  const log = async (client: string, day: string | null, did: Array<[number | null, number, string?]>) => (await workouts.createWorkout(client, {
    date: new Date().toISOString().slice(0, 10), workout_name: 'Lower A', workout_type: 'strength',
    exercises: did.map(([order, n, name]) => ({ exercise_name: name ?? `n${order}`, muscle_group: 'legs', sets_completed: n, reps_per_set: Array(n).fill(8), weight_per_set: Array(n).fill(35), ...(order === null || !day ? {} : { plan_assignment_id: day, plan_order: order }) })),
  } as any)).id as string;
  const entry = (name: string, done: number, open: number, keys = {}) => ({ exerciseName: name, workoutPlanExerciseId: null, sets: [...Array(done).fill('completed'), ...Array(open).fill('skipped')].map((status, i) => ({ set_index: i + 1, status, actual_reps: 8, actual_weight_lbs: 35 })), ...keys });
  const finish = (client: string, day: string, exercises: unknown[]) => builder.completeAssignment(client, day, { idempotency_key: randomUUID(), completion_payload: { exercises } } as any);
  const seen = async (who: string, client: string, role = 'coach') => {
    const a: any = await head.getClientSummary(who, client, undefined, role); const b: any = await head.getClientTimeline(who, client, 90, role);
    if (a.error || b.error) return [a, b].map((x) => x.error);
    const of = (w: any) => [w.id, w.not_done && w.not_done.map((e: any) => `${e.plan_order} ${e.done_sets}/${e.asked_sets}`), w.swapped && w.swapped.map((e: any) => `${e.plan_order} by ${e.done_exercise_external_id}`)];
    expect(b.workouts.map(of).sort()).toEqual(a.recent_workouts.map(of).sort());
    expect(b.events.filter((e: any) => e.type === 'workout').map((e: any) => of(e.ref)).sort()).toEqual(b.workouts.map(of).sort());
    return a.recent_workouts.map(of);
  };

  beforeAll(async () => { for (const id of [K, F, O]) await person(null, id); await person(K, S, 'coach'); await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } }); });
  afterAll(() => prisma.$disconnect());

  it('who may read', async () => {
    const A = await person(F); const plan = await planOf(); 
    await prisma.user.update({ where: { id: A }, data: { coach_id: K } });
    const day = await give(plan, A);
    const w = await log(A, day, [[1, 3], [2, 2]]);
    const left = [[w, ['2 2/3', '3 0/3', '4 0/3', '5 0/3', '6 0/3', '7 0/3', '8 0/3'], []]];
    expect(await seen(K, A)).toEqual(left);
    const none = ['Client not found', 'Client not found'];
    for (const who of [F, O, S]) expect(await seen(who, A)).toEqual(none);
    const given = await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id: A } });
    expect(await seen(S, A)).toEqual(left);
    await prisma.subCoachAssignment.delete({ where: { id: given.id } });
    expect(await seen(S, A)).toEqual(none);
    // The client leaves for O: O reads the history, K nothing.
    await prisma.user.update({ where: { id: A }, data: { coach_id: O } });
    expect(await seen(K, A)).toEqual(none);
    expect(await seen(O, A)).toEqual(left);
    say('access: coach of now, sub-coach while given, former coach refused');
  });

  it('a swapped-in exercise with a forgotten tick, corrected in Edit workout', async () => {
    const A = await person(K); const day = await give(await planOf(['seed:legs-001', 'seed:core-001']), A);
    const w = await log(A, day, [[1, 1, 'Back Squat'], [null, 1, 'Leg Press'], [2, 3, 'Plank']]);
    await finish(A, day, [entry('Back Squat', 1, 0, { plan_order: 1, asked_sets: 3 }), entry('Leg Press', 1, 1, { instead_of: 1, asked_sets: 3 }), entry('Plank', 3, 0, { plan_order: 2, asked_sets: 3 })]);
    say(`edit, before: ${JSON.stringify((await seen(K, A))[0].slice(1))}`);
    const set = (name: string, n: number, keys = {}) => ({ exercise_name: name, muscle_group: 'legs', sets_completed: n, reps_per_set: Array(n).fill(8), weight_per_set: Array(n).fill(35), ...keys });
    await workouts.updateWorkout(A, w, { exercises: [set('Back Squat', 1, { plan_assignment_id: day, plan_order: 1 }), set('Leg Press', 2), set('Plank', 3, { plan_assignment_id: day, plan_order: 2 })] } as any);
    say(`edit, after one set was added to Leg Press (1 + 2 of 3 stand in the workout): ${JSON.stringify((await seen(K, A))[0].slice(1))}`);
  });

  it('a day taken off while it was trained, finished later', async () => {
    const A = await person(K); const day = await give(await planOf(['seed:legs-001', 'seed:core-001']), A);
    await prisma.$transaction((tx: any) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [day] }));
    await log(A, day, [[1, 3]]);
    say(`removed day, before the finish: ${JSON.stringify((await seen(K, A))[0].slice(1))}`);
    await finish(A, day, [entry('Back Squat', 3, 0)]);
    say(`removed day, after the finish: ${JSON.stringify((await seen(K, A))[0].slice(1))}`);
  });

  it('time with 600,000 sets of other people, and with the longest saves', async () => {
    const A = await person(K); const plan = await planOf();
    const days: string[] = [];
    const save = (ex: number, sets: number) => ({ exercises: Array.from({ length: ex }, (_, i) => entry('Leg Press', sets, 0, i < 8 ? { plan_order: i + 1, asked_sets: 3 } : { instead_of: 1 + (i % 8) })) });
    const usual = save(8, 3);
    for (let i = 0; i < 100; i += 1) days.push(await give(plan, A, -(i % 88) - 1));
    await prisma.clientWorkoutAssignment.updateMany({ where: { client_id: A }, data: { completed_at: new Date(), completion_payload: usual } });
    // 100 of the last 88 days that name a day, and 700 older free ones.
    for (let i = 0; i < 800; i += 1) {
      const at = new Date(Date.now() - (i < 100 ? i % 88 : 95 + i) * DAY);
      await prisma.workoutSession.create({ data: { user_id: A, date: at, created_at: at, workout_name: 'Lower A', workout_type: 'strength', exercises: { create: IDS.slice(0, 7).map((exercise_external_id, k) => ({ exercise_name: 'n', exercise_external_id, muscle_group: 'legs', sets_completed: 3, reps_per_set: [8, 8, 8], weight_per_set: [35, 35, 35], ...(i < 100 ? { plan_assignment_id: days[i], plan_order: k + 1, asked_sets: 3, asked_count: 8, asked_unit: 'reps' } : {}) })) } } });
    }
    const time = async (service: any, route: 'timeline' | 'summary', runs = 25) => {
      const ms: number[] = [];
      for (let i = 0; i < runs + 5; i += 1) { const t = performance.now(); if (route === 'timeline') await service.getClientTimeline(K, A, 90, 'coach'); else await service.getClientSummary(K, A, undefined, 'coach'); if (i >= 5) ms.push(performance.now() - t); }
      ms.sort((a, b) => a - b); return `${ms[Math.floor(ms.length / 2)].toFixed(0)} (${ms[Math.floor(ms.length * 0.9)].toFixed(0)})`;
    };
    const both = async (name: string) => { for (const r of ['timeline', 'summary'] as const) say(`${name}, ${r}: main ${await time(main, r)}, here ${await time(head, r)} ms`); };
    const plans = async (name: string) => {
      queries.length = 0; listen = true; await head.getClientTimeline(K, A, 90, 'coach'); await new Promise((r) => setTimeout(r, 200)); listen = false;
      const second = queries.filter((q) => /"WorkoutSession"/.test(q.query) && /"plan_assignment_id" IN/.test(q.query));
      say(`${name}: ${queries.length} queries, second read ${second.map((q) => q.duration)} ms`);
      for (const q of second.slice(0, 1)) {
        say(`sql ${q.query.replace(/(\$\d+,)+/g, '$..,').slice(0, 700)}`);
        const params = JSON.parse(q.params); const cut = params.slice(0, (q.query.match(/\$(\d+)/g) ?? []).length);
        const typed = q.query;
        const rows = await prisma.$queryRawUnsafe(`EXPLAIN (ANALYZE, BUFFERS) ${typed}`, ...cut);
        for (const r of rows) say(`  ${String(r['QUERY PLAN']).slice(0, 170)}`);
      }
    };
    await prisma.$executeRawUnsafe('ANALYZE');
    await both('alone in the database'); await plans('alone');
    await prisma.$executeRawUnsafe(`INSERT INTO "User" (id, supabase_id, email, name, role) SELECT 'o'||g, 'o'||g, 'o'||g||'@example.test', 'Other', 'student' FROM generate_series(1, 500) g`);
    await prisma.$executeRawUnsafe(`INSERT INTO "WorkoutSession" (id, user_id, date, workout_name, workout_type) SELECT 's'||g, 'o'||(1 + g % 500), CURRENT_DATE - (g % 400), 'x', 'strength' FROM generate_series(1, 100000) g`);
    await prisma.$executeRawUnsafe(`INSERT INTO "ExerciseSet" (id, workout_id, exercise_name, muscle_group, sets_completed, reps_per_set, weight_per_set, plan_assignment_id, plan_order) SELECT 'e'||g, 's'||(1 + g % 100000), 'x', 'legs', 3, '{8,8,8}', '{35,35,35}', gen_random_uuid()::text, 1 FROM generate_series(1, 600000) g`);
    await both('600,000 sets of others, statistics not yet new'); await plans('stale statistics');
    await prisma.$executeRawUnsafe('ANALYZE');
    await both('600,000 sets of others'); await plans('new statistics');
    const long = save(200, 4); say(`a long save: ${JSON.stringify(long).length} characters`);
    await prisma.clientWorkoutAssignment.updateMany({ where: { client_id: A }, data: { completion_payload: long } });
    await both('every save as long as the server takes');
  });
});
