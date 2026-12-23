import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

describe('END-1381 attack', () => {
  const url = liveTestDatabaseUrl().replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const builder = new WorkoutBuilderService(prisma);
  const signals = stub<never>({ emit: () => undefined, invalidateForUser: () => undefined });
  const workouts = new WorkoutService(prisma, signals, signals);
  const K = randomUUID();
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = coach_id ? ('student' as const) : ('coach' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    return (await prisma.user.create({ data: { ...own, role, coach_id } })).id;
  };
  const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8, weight_lbs: 135 };
  const plank = { exercise_external_id: 'plank', order: 1, sets: 3, reps_or_duration_seconds: 60, unit: 'seconds' as const, notes: 'Slow' };
  const given = async (client?: string, own: object = {}) => {
    const A = client ?? (await person(K));
    const data = { coach_id: K, name: 'Core', type: 'strength' as const, ...own, exercises: { create: [bench, plank] } };
    const { id: plan } = await prisma.workoutPlan.create({ data });
    const day = { client_id: A, scheduled_for: '2026-12-21T00:00:00Z' };
    return { A, plan, id: (await builder.assignPlan(K, plan, day)).id };
  };
  const off = (clientId: string, ...ids: string[]) =>
    prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId }, { workoutIds: ids }));
  const edit = (plan: string) => builder.setExercises(K, plan, [{ ...bench, order: 1, exercise_external_id: 'squat', sets: 5, reps_or_duration_seconds: 5 }]);
  const sets = (day: string, ...orders: number[]) =>
    orders.map((plan_order) => ({ exercise_name: `n${plan_order}`, muscle_group: 'chest', sets_completed: 1, reps_per_set: [8], weight_per_set: [100], plan_assignment_id: day, plan_order }));
  const post = (A: string, exercises: object[]) => workouts.createWorkout(A, stub({ date: '2026-12-21', workout_name: 'Core', workout_type: 'strength', exercises }));
  const asks = async (id: string) => {
    const rows = await prisma.exerciseSet.findMany({ where: { workout_id: id }, orderBy: { exercise_name: 'asc' } });
    return rows.map((s) => `${s.plan_order}: ${s.asked_sets}x${s.asked_count} ${s.asked_unit} @${s.asked_weight_lbs}`);
  };
  const finish = (A: string, id: string, key = 'key') => builder.completeAssignment(A, id, { idempotency_key: key, post_rpe: 7 });
  const snap = (id: string) => prisma.clientWorkoutAssignmentSnapshot.findUnique({ where: { assignment_id: id } });
  const shows = async (id: string) => stub<Array<Record<string, unknown>>>((await snap(id))?.exercises_json).map((r) => `${r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds} ${r.unit} ${r.notes}`);
  const GIVEN = ['0: 3x8 reps @135', '1: 3x60 seconds @null'];
  const NONE = 'null: nullxnull null @null';
  beforeAll(() => person(null, K));
  afterAll(() => prisma.$disconnect());

  it('the finish before the sets, plan edited in between, both ways', async () => {
    const { A, id, plan } = await given();
    await off(A, id);
    await edit(plan);
    const [x, y] = await Promise.all([finish(A, id), finish(A, id)]);
    expect(x).toEqual(y);
    expect(await finish(A, id)).toEqual(x);
    expect(await asks((await post(A, sets(id, 0, 1))).id)).toEqual(GIVEN);
    expect(await shows(id)).toEqual(['bench 3x8 reps null', 'plank 3x60 seconds null']);
    expect((await snap(id))?.source_version).toBe(1);
    await expect(finish(A, id, 'other')).rejects.toMatchObject({ status: 409 });
  });

  it('a plan edited twice, back to what it was: the kept rows still count', async () => {
    const { A, id, plan } = await given();
    await off(A, id);
    await edit(plan);
    await builder.setExercises(K, plan, [{ ...plank, order: 1 }]);
    expect(await asks((await post(A, sets(id, 0, 1))).id)).toEqual(GIVEN);
  });

  it('a day a coach changed whose plan is gone: 404 twice, asks stay', async () => {
    const { A, id, plan } = await given();
    await prisma.clientWorkoutAssignmentSnapshot.update({ where: { assignment_id: id }, data: { coach_edits_json: { first: [] } } });
    await off(A, id);
    await prisma.workoutPlan.delete({ where: { id: plan } });
    const w = await post(A, sets(id, 0, 1));
    expect(await asks(w.id)).toEqual(GIVEN);
    for (let i = 0; i < 2; i++) await expect(finish(A, id)).rejects.toMatchObject({ status: 404 });
    expect(await asks(w.id)).toEqual(GIVEN);
  });

  it('a day without a copy of its own: asks and exercises of the plan until it is edited', async () => {
    const { A, id, plan } = await given();
    await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
    await off(A, id);
    expect(await asks((await post(A, sets(id, 0, 1))).id)).toEqual(GIVEN);
    await edit(plan);
    expect(await asks((await post(A, sets(id, 0, 1))).id)).toEqual([NONE, NONE]);
    await finish(A, id);
    expect(await shows(id)).toEqual(['squat 5x5 reps null']);
  });

  it('a count of Roman that was undone, or never decided: as a day nobody changed', async () => {
    for (const status of ['undone', 'pending', 'dismissed']) {
      const { A, id } = await given();
      const rule = { rule_key: 'v', rule_version: 1, severity: 'moderate', roman_text: 'Less', base_fingerprint: 'x' };
      await prisma.workoutAdjustmentProposal.create({ data: { ...rule, status, coach_id: K, client_id: A, assignment_id: id, signals: {}, proposed_change: {}, applied_change: { exercises: [{ order: 0, sets_before: 3, sets_after: 1 }] } } });
      await off(A, id);
      expect(await asks((await post(A, sets(id, 0, 1))).id)).toEqual(GIVEN);
      await finish(A, id);
      expect(await shows(id)).toEqual(['bench 3x8 reps null', 'plank 3x60 seconds Slow']);
    }
  });

  it('100 unknown ids beside 25 removals of 200 days: how long', async () => {
    const { A, id } = await given();
    await off(A, id);
    const [row] = await prisma.auditLog.findMany({ where: { target_user_id: A } });
    const day = stub<{ days: object[] }>(row.metadata).days[0];
    for (let n = 0; n < 25; n++) {
      const days = Array.from({ length: 200 }, () => ({ ...day, id: randomUUID() }));
      await prisma.auditLog.create({ data: { action: row.action, target_user_id: A, metadata: stub({ asked: null, removed: 200, kept: 0, days }) } });
    }
    const unknown = Array.from({ length: 99 }, () => sets(randomUUID(), 3)[0]);
    const from = Date.now();
    const w = await post(A, [...sets(id, 0), ...unknown]);
    const took = Date.now() - from;
    const from2 = Date.now();
    await post(A, []);
    console.log(`TIMES ${took} ms with 100 ids, ${Date.now() - from2} ms empty`);
    expect((await asks(w.id)).filter((a) => a !== NONE)).toEqual([GIVEN[0]]);
    expect(took).toBeLessThan(3000);
  }, 60_000);

  it.each(['post', 'put'])('a removal while the workout is being saved (%s): the ask in every order', async (how) => {
    for (const wait of [0, 1, 2, 4, 8, 16, 32]) {
      const { A, id } = await given();
      const w = how === 'put' ? await post(A, []) : null;
      const save = async () => {
        if (w) return (await workouts.updateWorkout(A, w.id, stub({ exercises: sets(id, 0, 1) })))!.id;
        return (await post(A, sets(id, 0, 1))).id;
      };
      const later = async () => {
        await new Promise((done) => setTimeout(done, wait));
        return off(A, id);
      };
      const [saved, removed] = await Promise.all([save(), later()]);
      expect(removed).toEqual({ removed: 1, kept: 0 });
      expect(await asks(saved)).toEqual(GIVEN);
      const [again] = await Promise.all([save(), finish(A, id)]);
      expect(await asks(again)).toEqual(GIVEN);
      expect(await shows(id)).toEqual(['bench 3x8 reps null', 'plank 3x60 seconds Slow']);
    }
  }, 60_000);

  it('PUT keeps the first ask when the plan is edited after it; the same order twice; a big and a malformed number', async () => {
    const { A, id, plan } = await given();
    await off(A, id);
    const w = await post(A, sets(id, 0, 1));
    await edit(plan);
    await workouts.updateWorkout(A, w.id, stub({ exercises: sets(id, 0, 0, 1) }));
    expect(await asks(w.id)).toEqual([GIVEN[0], GIVEN[0], GIVEN[1]]);
    const odd = [{ ...sets(id, 0)[0], plan_order: -1 }, { ...sets(id, 0)[0], plan_order: 9e15 }, { ...sets(id, 0)[0], plan_assignment_id: "x' OR 1=1" }];
    expect(await asks((await post(A, odd)).id)).toEqual([NONE, NONE, NONE]);
  });

  it('the audit row: no words, and a sub-set of the exercise fields', async () => {
    const { A, id } = await given();
    await off(A, id);
    const [row] = await prisma.auditLog.findMany({ where: { target_user_id: A } });
    const day = stub<{ days: Array<Record<string, unknown>> }>(row.metadata).days[0];
    expect(Object.keys(day).sort()).toEqual(['ai_draft_id', 'assigned_by_coach_id', 'id', 'rows', 'scheduled_for', 'scheduled_time', 'version', 'workout_plan_id']);
    expect(Object.keys(stub<object[]>(day.rows)[0]).sort()).toEqual(['exercise_external_id', 'order', 'reps_or_duration_seconds', 'rest_seconds', 'sets', 'superset_group_id', 'unit', 'weight_lbs']);
    expect(JSON.stringify(row)).not.toContain('Slow');
  });
});
