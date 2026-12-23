// @ts-nocheck
/** Review seat LO, round 1 of #1381 together with the coach's save (#1380): the real save route's service. */
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { PrismaService } from '../../src/prisma.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import * as builderFile from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no database');
const say = (s) => process.stdout.write(`LO| ${s}\n`);
const [SQUAT, FRONT, PUSH] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
const W = { [SQUAT]: 'squat', [FRONT]: 'front', [PUSH]: 'push' };
const word = (r) => `${r.order} ${W[r.exercise_external_id]} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}@${r.weight_lbs}`;

(DB_URL ? describe : describe.skip)('LO round 1, with the save', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=10');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const builder = new builderFile.WorkoutBuilderService(prisma);
  const none = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, none, none);
  const coach = new PlanDaysService(prisma, builder, new AuditService(prisma));
  const K = randomUUID();
  const me = { id: K, role: 'coach' };
  const web = { ip: null, userAgent: null };
  const person = async (coach_id, id = randomUUID()) =>
    (await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: coach_id ? 'student' : 'coach', coach_id } })).id;
  const HEAVY = 100.5;
  const ROWS = [
    { exercise_external_id: SQUAT, order: 0, sets: 3, reps_or_duration_seconds: 10, weight_lbs: HEAVY, unit: 'reps', notes: 'Slow' },
    { exercise_external_id: PUSH, order: 1, sets: 3, reps_or_duration_seconds: 60, weight_lbs: null, unit: 'seconds' },
  ];
  const given = async () => {
    const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Full body A', type: 'strength', exercises: { create: ROWS } } });
    const A = await person(K);
    return { A, plan: plan.id, id: (await builder.assignPlan(K, plan.id, { client_id: A, scheduled_for: '2026-12-21T00:00:00Z' })).id };
  };
  const week = async (A) => (await coach.readWeek(me, A, '2026-12-21', web)).days[0];
  const save = async (A, id, sent, key = randomUUID()) => coach.saveDay(me, A, id, { version: (await week(A)).version, ...sent }, key, web);
  const swap = [{ from: 0, exercise_external_id: FRONT, sets: 4 }, { from: 1 }];
  const sets = (day, ...numbers) => numbers.map((n) => ({ exercise_name: `n${n}`, muscle_group: 'chest', sets_completed: 1, reps_per_set: [8], weight_per_set: [100], plan_assignment_id: day, plan_order: n }));
  const log = (client, exercises) => workouts.createWorkout(client, { date: '2026-12-21', workout_name: 'Full body A', workout_type: 'strength', exercises });
  const finish = (client, id) => builder.completeAssignment(client, id, { idempotency_key: 'key-0001', post_rpe: 7 });
  const asks = (w) => w.exercises.map((s) => `${s.plan_order} ${s.asked_sets}x${s.asked_count}${s.asked_unit === 'seconds' ? 's' : ''}@${s.asked_weight_lbs}`);
  const shown = async (A, id) => { const read = await builder.getMyAssignment(A, id); return { read, rows: read.exercises.map(word) }; };
  const GIVEN = [`0 squat 3x10@${HEAVY}`, '1 push 3x60s@null'];
  const NEW = ['2 front 4x10@null', '3 push 3x60s@null'];
  const off = (A, id) => prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [id] }));

  beforeAll(() => person(null, K));
  afterAll(() => prisma.$disconnect());

  it('saved twice while the client trains the day as given: the day, the asks, the same tap again, a late save', async () => {
    const { A, id } = await given();
    const key = randomUUID();
    await save(A, id, { exercises: swap, note: 'Front squat today' }, key);
    expect((await shown(A, id)).rows).toEqual(NEW);
    await save(A, id, { note: 'Easy today' });
    const told = (await shown(A, id)).read;
    say(`changed: ${told.client_note} ${JSON.stringify(told.coach_changes).replaceAll(K, 'K')}`);
    const w = await log(A, sets(id, 0, 1));
    expect(asks(w)).toEqual(GIVEN.map((g) => g.replace(/ \w+ /, ' ')));
    const answer = await finish(A, id);
    expect(answer).toMatchObject({ id, client_note: 'Easy today' });
    const after = await shown(A, id);
    expect([after.rows, after.read.client_note, after.read.coach_changes]).toEqual([GIVEN, null, null]);
    expect(after.read.exercises[0].notes).toBe('Slow');
    const day = await week(A);
    expect(day).toMatchObject({ state: 'done', can_change: false, kept_earlier: true, note: null, removed: [] });
    expect(day.exercises.map((e) => [e.was, e.added])).toEqual([[null, false], [null, false]]);
    const again = await save(A, id, { exercises: swap, note: 'Front squat today' }, key);
    expect(again).toMatchObject({ changed: [id], day: { state: 'done', kept_earlier: true } });
    await expect(save(A, id, { note: 'Late' })).rejects.toMatchObject({ status: 409, response: { code: 'day_done' } });
    expect(await shown(A, id)).toEqual(after);
  });

  it('a note alone: the day stays as given, the client reads who wrote it', async () => {
    const { A, id } = await given();
    await save(A, id, { note: 'Easy today' });
    await log(A, sets(id, 0, 1));
    await finish(A, id);
    const { rows, read } = await shown(A, id);
    expect([rows, read.client_note, read.coach_changes]).toEqual([GIVEN, 'Easy today', { by: null, note_by: K, rows: [], removed: [] }]);
    expect(await week(A)).toMatchObject({ kept_earlier: false, note: 'Easy today' });
  });

  it('changed, seen, trained: the day stays as the coach left it; changed, taken off, trained: back as it stood', async () => {
    for (const taken of [false, true]) {
      const { A, id } = await given();
      await save(A, id, { exercises: swap, note: 'Front squat today' });
      if (taken) await off(A, id);
      const w = await log(A, sets(id, 2, 3));
      expect(asks(w)).toEqual(NEW.map((g) => g.replace(/ \w+ /, ' ')));
      await finish(A, id);
      const { rows, read } = await shown(A, id);
      expect(rows).toEqual(NEW);
      say(`taken off ${taken}: note ${read.client_note}, ${JSON.stringify(read.coach_changes)?.replaceAll(K, 'K')}`);
      expect(await week(A)).toMatchObject({ kept_earlier: false, state: 'done' });
    }
  });

  it('the save, a workout and a finish at random moments, 40 times', async () => {
    const ends = {};
    for (let i = 0; i < 40; i++) {
      const { A, id } = await given();
      const wait = () => new Promise((d) => setTimeout(d, Math.random() * 40));
      const phone = async () => { await wait(); const w = await log(A, sets(id, 0, 1)); await wait(); await finish(A, id); return w; };
      const saves = async () => { await wait(); return save(A, id, { exercises: swap, note: 'Front' }).then(() => 'saved', (e) => e.response?.code ?? String(e)); };
      const [w, out] = await Promise.all([phone(), saves()]);
      const { rows, read } = await shown(A, id);
      expect([rows, read.client_note, read.coach_changes]).toEqual([GIVEN, null, null]);
      expect(asks(w)).toEqual(GIVEN.map((g) => g.replace(/ \w+ /, ' ')));
      ends[out] = (ends[out] ?? 0) + 1;
    }
    say(`random save: ${JSON.stringify(ends)}`);
  }, 60_000);

  it('the save and a removal at random moments, then the finish, 25 times: the day is what the client had', async () => {
    const ends = {};
    for (let i = 0; i < 25; i++) {
      const { A, id } = await given();
      const wait = () => new Promise((d) => setTimeout(d, Math.random() * 25));
      const { version } = await week(A);
      const saves = async () => { await wait(); return coach.saveDay(me, A, id, { version, exercises: swap }, randomUUID(), web).then(() => 'saved', (e) => e.response?.code ?? e.status ?? String(e)); };
      const [out] = await Promise.all([saves(), wait().then(wait).then(wait).then(() => off(A, id))]);
      await finish(A, id);
      const { rows } = await shown(A, id);
      expect(rows).toEqual(out === 'saved' ? NEW : GIVEN);
      ends[out] = (ends[out] ?? 0) + 1;
    }
    say(`random save and removal: ${JSON.stringify(ends)}`);
  }, 60_000);
});
