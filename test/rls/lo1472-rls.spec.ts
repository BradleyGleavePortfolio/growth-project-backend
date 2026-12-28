import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { gzipSync } from 'zlib';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { versionText } from '../../src/workout-builder/plan-day-edits';
import { parseAssignmentRows, WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
type Any = any;
const flows: Any[] = JSON.parse(readFileSync(`${__dirname}/lo1472-flows.json`, 'utf8'));
const DAY = 86_400_000;
jest.setTimeout(240_000);
const say = (tag: string, value: unknown) => process.stdout.write(`\nLOOUT ${tag} ${JSON.stringify(value)}\n`);

(DB_URL ? describe : describe.skip)('LO 1472', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit: Any = { write: async () => undefined, writeTx: async () => undefined };
  const scope = new SubCoachScopeService(prisma);
  const coach = new CoachService(prisma, audit, new ConsentService(prisma, audit, scope), scope);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const planDays = new PlanDaysService(prisma, builder, audit);
  const quiet: Any = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, quiet, quiet);
  const [K, O, SUB, EX]: string[] = [0, 1, 2, 3].map(() => randomUUID());
  const person = async (coach_id: string | null, id: string = randomUUID(), role: Any = coach_id ? 'student' : 'coach') => {
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
    return id;
  };
  const plan = async (rows: Any[], coach_id = K) => {
    const create = rows.map(({ ...r }) => r);
    return (await prisma.workoutPlan.create({ data: { coach_id, name: 'Lower A', type: 'strength', exercises: { create } } as Any })).id;
  };
  const give = async (client_id: string, id: string, at = new Date()) => (await builder.assignPlan(K, id, { client_id, scheduled_for: at.toISOString() } as Any)).id;
  const log = async (client: string, day: string, post: Any[], ago = 0) => {
    const exercises = post.map((e) => (e.plan_assignment_id ? { ...e, plan_assignment_id: day } : e));
    const date = new Date(Date.now() - ago * DAY).toISOString().slice(0, 10);
    return workouts.createWorkout(client, { date, workout_name: 'Lower A', workout_type: 'strength', duration_minutes: 43, exercises } as Any);
  };
  const finish = (client: string, day: string, completion_payload: Any) => builder.completeAssignment(client, day, { idempotency_key: randomUUID(), completion_payload } as Any);
  const read = async (client: string, who = K, role = 'coach') => {
    const s: Any = await coach.getClientSummary(who, client, undefined, role);
    const t: Any = await coach.getClientTimeline(who, client, 90, role);
    if (s.error || t.error) return { error: [s.error, t.error] } as Any;
    const of = (w: Any) => [w.id, w.not_done, w.swapped];
    const byId = (a: Any, b: Any) => (a[0] < b[0] ? -1 : 1);
    expect(t.workouts.map(of).sort(byId)).toEqual(s.recent_workouts.map(of).sort(byId));
    expect(t.events.filter((e: Any) => e.type === 'workout').map((e: Any) => of(e.ref))).toEqual(t.workouts.map(of));
    return { s, t };
  };
  const told = (w: Any) => (w.not_done === null || w.swapped === null ? [w.not_done, w.swapped]
    : [w.not_done.map((r: Any) => `${r.plan_order} ${r.exercise_external_id} ${r.done_sets}/${r.asked_sets}`), w.swapped.map((r: Any) => `${r.exercise_external_id} was ${r.done_exercise_external_id}`)]);

  beforeAll(async () => {
    await person(null, K); await person(null, O); await person(K, SUB, 'coach'); await person(K, EX, 'coach');
    for (const sub of [SUB, EX]) await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: sub } });
  });
  afterAll(() => prisma.$disconnect());

  it('the flows of the real phone code', async () => {
    const answers: Any[] = [];
    for (const f of flows) {
      const A = await person(K);
      const day = await give(A, await plan(f.rows));
      const first = await log(A, day, f.post, 2);
      const before = (await read(A)).s.recent_workouts.map(told);
      await finish(A, day, f.finish);
      const atFinish = (await read(A)).s.recent_workouts.map(told);
      if (f.second) await log(A, day, f.second);
      if (f.edit) {
        const exercises = first.exercises.map((e: Any) => {
          const n = e.sets_completed + (e.exercise_name !== f.edit.name ? 0 : f.edit.change === 'more' ? 1 : -1);
          const fit = (l: Any[]) => Array.from({ length: n }, (_, i) => l[i] ?? l[0]);
          return { exercise_name: e.exercise_name, muscle_group: e.muscle_group, sets_completed: n, reps_per_set: fit(e.reps_per_set), weight_per_set: fit(e.weight_per_set), notes: e.notes,
            ...(e.plan_assignment_id ? { plan_assignment_id: e.plan_assignment_id, plan_order: e.plan_order } : {}) };
        });
        await workouts.updateWorkout(A, first.id, { notes: '', exercises } as Any);
      }
      const { s, t } = await read(A);
      say('FLOW', { name: f.name, truth: f.truth, before, atFinish, end: s.recent_workouts.map(told) });
      answers.push({ name: f.name, truth: f.truth, s: { recent_workouts: s.recent_workouts, recent_assignments: s.recent_assignments }, t: { workouts: t.workouts } });
    }
    const packed = gzipSync(JSON.stringify(answers)).toString('base64');
    for (let i = 0; i < packed.length; i += 8000) process.stdout.write(`\nLOPACK ${String(i / 8000).padStart(4, '0')} ${packed.slice(i, i + 8000)}\n`);
    process.stdout.write('\nLOPACKEND\n');
  });

  it.each([['new phone', true], ['old phone', false]])('the coach changes the day with the real service while it is trained (%s)', async (name, newer) => {
    const f = flows.find((x) => x.name === `swap after one set, one of two left [${newer ? 'new' : 'old'} phone]`);
    const plain = flows.find((x) => x.name === `six of eight, squat 2 of 3 [${newer ? 'new' : 'old'} phone]`);
    for (const [what, flow] of [['swap', f], ['no swap', plain]] as const) {
      const A = await person(K);
      const day = await give(A, await plan(flow.rows));
      const snap = await prisma.clientWorkoutAssignmentSnapshot.findUniqueOrThrow({ where: { assignment_id: day } });
      const rows = parseAssignmentRows(snap.exercises_json);
      const exercises: Any[] = [{ from: 1, sets: 5 }, ...rows.slice(1, 6).map((r) => ({ from: r.order })), { exercise_external_id: 'seed:legs-021', sets: 4, reps_or_duration_seconds: 12, unit: 'reps' }];
      let changed: Any;
      try {
        changed = await planDays.saveDay({ id: K, role: 'coach' } as Any, A, day, { version: versionText(rows, null), exercises } as Any, randomUUID(), { ip: null, userAgent: null } as Any);
      } catch (e) { say('CHANGE-ERROR', [name, what, String(e), JSON.stringify((e as Any).response ?? null)]); throw e; }
      await log(A, day, flow.post);
      const open = (await read(A)).s.recent_workouts.map(told);
      await finish(A, day, flow.finish);
      say('CHANGED', { name, what, truth: flow.truth, changed: changed.changed.length, open, end: (await read(A)).s.recent_workouts.map(told) });
    }
  });

  it('who reads it: the coach, a sub-coach with the client, not one whose turn ended, not another coach; after a move the new coach alone', async () => {
    const f = flows.find((x) => x.name === 'swap after one set, one of two left [new phone]');
    const A = await person(K);
    const day = await give(A, await plan(f.rows));
    await log(A, day, f.post); await finish(A, day, f.finish);
    await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: SUB, client_id: A } });
    await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: EX, client_id: A, unassigned_at: new Date() } });
    const all = async () => Object.fromEntries(await Promise.all(Object.entries({ K, SUB, EX, O }).map(async ([n, who]) => { const r = await read(A, who); return [n, r.error ?? r.s.recent_workouts.map(told)]; })));
    say('WHO', await all());
    await prisma.user.update({ where: { id: A }, data: { coach_id: O } });
    await prisma.subCoachAssignment.updateMany({ where: { client_id: A }, data: { unassigned_at: new Date() } });
    say('MOVED', await all());
  });

  it('a week of one client: planned, free, missed, swapped, the plan edited in between', async () => {
    const A = await person(K);
    const by = (n: string) => flows.find((x) => x.name === n);
    const id = await plan(flows[0].rows);
    const days: string[] = [];
    for (let i = 0; i < 28; i += 1) days.push(await give(A, id, new Date(Date.now() + (i - 6) * DAY)));
    const week = ['all done [new phone]', 'six of eight, squat 2 of 3 [new phone]', 'swap after one set [new phone]', 'exercise taken out [old phone]', 'swap before a set [old phone]'];
    for (const [i, n] of week.entries()) { const f = by(n); await log(A, days[i], f.post, 6 - i); await finish(A, days[i], f.finish); }
    await workouts.createWorkout(A, { date: new Date().toISOString().slice(0, 10), workout_name: 'Quick Workout', workout_type: 'strength', exercises: [{ exercise_name: 'Plank', muscle_group: 'core', sets_completed: 3, reps_per_set: [30, 30, 30], weight_per_set: [0, 0, 0] }] } as Any);
    await prisma.workoutPlanExercise.updateMany({ where: { workout_plan_id: id }, data: { sets: 9 } });
    const { t } = await read(A);
    say('WEEK', t.workouts.map((w: Any) => [w.workout_name, told(w)]));
  });

  it('time with 100 workouts', async () => {
    const f = flows[0];
    const A = await person(K);
    const id = await plan(f.rows);
    for (let i = 0; i < 100; i += 1) { const d = await give(A, id, new Date(Date.now() - (i % 85) * DAY)); await log(A, d, f.post, i % 85); await finish(A, d, f.finish); }
    const time = async (run: () => Promise<unknown>) => { const t0 = performance.now(); await run(); return performance.now() - t0; };
    const line = async () => { const t: Any = await coach.getClientTimeline(K, A, 90, 'coach'); expect(t.workouts).toHaveLength(100); return t; };
    const now: number[] = []; const before: number[] = [];
    for (let i = 0; i < 40; i += 1) {
      now.push(await time(line));
      const spy = jest.spyOn(coach as Any, 'plannedDays').mockResolvedValue(() => undefined);
      before.push(await time(line)); spy.mockRestore();
    }
    const mid = (l: number[]) => Math.round([...l.slice(8)].sort((a, b) => a - b)[Math.floor((l.length - 8) / 2)]);
    const t = await line();
    const bytes = JSON.stringify(t).length;
    const bare = JSON.stringify({ ...t, workouts: t.workouts.map(({ not_done: _n, swapped: _s, ...w }: Any) => w), events: t.events.map((e: Any) => { const { not_done: _n, swapped: _s, ...ref } = e.ref; return { ...e, ref }; }) }).length;
    say('TIME', { now: mid(now), before: mid(before), bytes, bare });
  });
});
