/** Seat LO, round 2: the real saveDay of PLAN-DAYS-SAVE against the finish and the removal of PLAN-DAYS-FINISH. */
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { PrismaService } from '../../src/prisma.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo-1380-m-seams: no TEST_DATABASE_URL');
const [SQUAT, FRONT, PUSH] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
const FROM = { ip: null, userAgent: null };

(DB_URL ? describe : describe.skip)('LO 1380 seams', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const builder = new WorkoutBuilderService(prisma);
  const signals = stub<never>({ emit: () => undefined, invalidateForUser: () => undefined });
  const workouts = new WorkoutService(prisma, signals, signals);
  const days = new PlanDaysService(prisma, builder, new AuditService(prisma));
  const K = randomUUID();
  const me = { id: K, role: 'coach' };
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = coach_id ? ('student' as const) : ('coach' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    return (await prisma.user.create({ data: { ...own, role, coach_id } })).id;
  };
  const ROWS = [
    { exercise_external_id: SQUAT, order: 1, sets: 3, reps_or_duration_seconds: 10, weight_lbs: 100 },
    { exercise_external_id: PUSH, order: 2, sets: 3, reps_or_duration_seconds: 12 },
  ];
  const given = async (of: object = {}) => {
    const own = { coach_id: K, name: 'Full body A', type: 'strength' as const, ...of };
    const plan = await prisma.workoutPlan.create({ data: { ...own, exercises: { create: ROWS } } });
    const A = await person(K);
    const day = { client_id: A, scheduled_for: '2026-12-21T00:00:00Z' };
    return { A, plan: plan.id, id: (await builder.assignPlan(K, plan.id, day)).id };
  };
  const read = async (A: string, id: string) =>
    (await days.readWeek(me, A, '2026-12-21', FROM)).days.find((d) => d.id === id)!;
  const save = async (A: string, id: string, body: any, key: string = randomUUID()) => {
    const version = body.version ?? (await read(A, id)).version;
    return days.saveDay(me, A, id, { version, ...body }, key, FROM);
  };
  const off = (A: string, id: string) =>
    prisma.$transaction((tx) =>
      takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [id] }),
    );
  const sets = (plan_assignment_id: string, numbers: number[]) =>
    numbers.map((plan_order) => ({
      ...{ exercise_name: `n${plan_order}`, muscle_group: 'chest' as const, sets_completed: 1 },
      ...{ reps_per_set: [8], weight_per_set: [100], plan_assignment_id, plan_order },
    }));
  const log = async (A: string, id: string, numbers: number[]) => {
    const own = { date: '2026-12-21', workout_name: 'A', workout_type: 'strength' };
    const w = await workouts.createWorkout(A, stub({ ...own, exercises: sets(id, numbers) }));
    return w.exercises.map((e: any) => [e.plan_order, e.asked_sets, e.asked_count, e.asked_weight_lbs]);
  };
  const finish = (A: string, id: string) =>
    builder.completeAssignment(A, id, { idempotency_key: 'key', post_rpe: 7 });
  const stands = async (id: string) => {
    const s = await prisma.clientWorkoutAssignmentSnapshot.findFirstOrThrow({ where: { assignment_id: id } });
    return (s.exercises_json as any[]).map((r) => [r.order, r.exercise_external_id, r.sets, r.weight_lbs]);
  };
  const all = async (A: string) =>
    JSON.stringify([
      await prisma.clientWorkoutAssignment.findMany({ where: { client_id: A }, include: { snapshot: true } }),
      await prisma.auditLog.count({ where: { target_user_id: A, action: 'coach.plan_day_changed' } }),
    ]);
  /** The plan in the library grows: other exercises under the very numbers the saved day has. */
  const grow = (plan: string) =>
    builder.setExercises(
      K,
      plan,
      [1, 2, 3, 4, 5].map((order) => ({
        ...{ exercise_external_id: 'plank', order, sets: 9, reps_or_duration_seconds: 99 },
      })) as any,
    );
  const code = (p: Promise<any>) =>
    p.then(
      () => 'ok',
      (e) => e.getResponse?.().code ?? String(e),
    );

  beforeAll(() => person(null, K));
  afterAll(() => prisma.$disconnect());

  const changed = { exercises: [{ from: 2, sets: 5 }, { from: 1, exercise_external_id: FRONT, weight_lbs: 55 }] };
  const NEW = [
    [3, PUSH, 5, null],
    [4, FRONT, 3, 55],
  ];
  const OLD = [
    [1, SQUAT, 3, 100],
    [2, PUSH, 3, null],
  ];
  describe.each([
    ['grown, then taken off', true],
    ['taken off, then grown', false],
  ])('the plan is %s after a save', (_order, first) => {
    it.each([
      ['exercises', changed, true, false, NEW],
      ['a note alone', { note: 'Easy' }, true, false, OLD],
      ['a note alone on an old day without a copy', { note: 'Easy' }, false, false, OLD],
      ['exercises of an old day without a copy', changed, false, false, NEW],
      ["exercises, a day of the client's own program copy", changed, true, true, NEW],
      ["a note alone, a day of the client's own program copy", { note: 'Easy' }, true, true, OLD],
    ])('%s: asks and the finished day are those of the saved day', async (_what, body, copy, own, want) => {
      let of = {};
      if (own) {
        const program = { coach_id: K, owner_user_id: K, name: 'Copy', is_template: false };
        const { id } = await prisma.workoutProgram.create({ data: { ...program, weeks: 1, days_per_week: 1 } });
        of = { program_id: id, week_index: 0, day_index: 0 };
      }
      const { A, id, plan } = await given(of);
      if (!copy) await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
      expect((await save(A, id, body)).changed).toEqual([id]);
      expect(await stands(id)).toEqual(want);
      if (first) await grow(plan);
      expect(await off(A, id)).toEqual({ removed: 1, kept: 0 });
      if (!first) await grow(plan);
      const numbers = want.map(([n]) => n as number);
      const reps: any = { [PUSH]: 12, [SQUAT]: 10, [FRONT]: 10 };
      const asks = want.map(([n, e, s, w]) => [n, s, reps[e as string], w]);
      expect(await log(A, id, numbers)).toEqual(asks);
      if (want === NEW) expect(await log(A, id, [1])).toEqual([[null, null, null, null]]);
      await finish(A, id);
      expect(await stands(id)).toEqual(want);
      expect((await read(A, id)).state).toBe('done');
      expect(await code(save(A, id, { version: 'x', note: 'Late' }))).toBe('day_done');
    });
  });

  it('two saves, the client trained the first: the day, its keys, what the client is told, a late save', async () => {
    const { A, id } = await given();
    const [one, two] = [randomUUID(), randomUUID()];
    await save(A, id, { ...changed, note: 'Slow' }, one);
    await save(A, id, { exercises: [{ from: 4 }], note: 'SECRET' }, two);
    expect(await log(A, id, [3, 4])).toEqual([
      [3, 5, 12, null],
      [4, 3, 10, 55],
    ]);
    await finish(A, id);
    expect(await stands(id)).toEqual(NEW);
    const now = await read(A, id);
    expect(now).toMatchObject({ state: 'done', kept_earlier: true, note: 'Slow', can_change: false });
    const before = await all(A);
    for (const key of [one, two]) {
      const again = await save(A, id, { version: 'old', note: 'Never' }, key);
      expect(again).toEqual({ change_id: key, day: now, changed: [id], stayed: [] });
    }
    expect(await code(save(A, id, { version: now.version, note: 'x' }))).toBe('day_done');
    expect(await all(A)).toBe(before);
    const mine: any = await builder.getMyAssignment(A, id);
    expect(mine.coach_changes).toMatchObject({ by: K, note_by: K, removed: [] });
    expect(JSON.stringify(mine)).not.toMatch(/coach_edits_json|versions|origins|change_id|SECRET/);
  });

  it('Roman first, then the coach: the asks of the first day are those of Roman, the coach sees the first count', async () => {
    const { A, id } = await given();
    await prisma.$transaction(async (tx) => {
      const day = await builder.readAssignmentPrescription(tx, id);
      const expectedFingerprint = day.ok ? day.fingerprint : '';
      const out = await builder.replaceAssignmentSets(tx, id, { expectedFingerprint, sets: new Map([[1, 2]]) });
      expect(out.ok).toBe(true);
    });
    const applied = { exercises: [{ order: 1, sets_before: 3, sets_after: 2 }] };
    const data: any = {
      ...{ rule_key: 'volume', rule_version: 1, severity: 'moderate', roman_text: 'Less' },
      ...{ status: 'approved', decided_at: new Date(), applied_change: applied },
      ...{ coach_id: K, client_id: A, assignment_id: id, base_fingerprint: 'x' },
      ...{ signals: {}, proposed_change: {} },
    };
    await prisma.workoutAdjustmentProposal.create({ data });
    const out = await save(A, id, { exercises: [{ from: 1, weight_lbs: 90 }, { from: 2 }] });
    expect(out.day.exercises.map((e: any) => [e.order, e.sets, e.was])).toEqual([
      [3, 2, { sets: 3, weight_lbs: 100 }],
      [4, 3, null],
    ]);
    expect(await log(A, id, [1, 2, 3])).toEqual([
      [1, 2, 10, 100],
      [2, 3, 12, null],
      [3, 2, 10, 90],
    ]);
    await finish(A, id);
    expect((await read(A, id)).kept_earlier).toBe(false);
  });

  it('a save with a head start against a finish, and a removal in every second round, 60 rounds', async () => {
    const ends: Record<string, number> = {};
    for (let n = 0; n < 60; n++) {
      const { A, id, plan } = await given();
      const { version } = await read(A, id);
      await grow(plan);
      expect(await log(A, id, [1, 2])).toHaveLength(2);
      const wait = (ms: number) => new Promise((next) => setTimeout(next, ms));
      const key = randomUUID();
      const [s, , o] = await Promise.all([
        code(save(A, id, { ...changed, version }, key)),
        wait(n % 30).then(() => finish(A, id)),
        n % 2 ? wait((n * 7) % 31).then(() => off(A, id)) : null,
      ]);
      const [now, day] = [await stands(id), await read(A, id)];
      expect(day.state).toBe('done');
      expect([JSON.stringify(OLD), JSON.stringify(NEW)]).toContain(JSON.stringify(now));
      if (!o || o.removed === 0) {
        // The day never left the plan: it ends on what was trained, and it says when a save lies behind it.
        expect(now).toEqual(OLD);
        expect(day.kept_earlier).toBe(s === 'ok');
        const before = await all(A);
        const again = await code(save(A, id, { version: 'old', note: 'Never' }, key));
        expect(again).toBe(s === 'ok' ? 'ok' : 'day_done');
        expect(await all(A)).toBe(before);
      }
      const end = `${s.slice(0, 20)} ${o ? `removed ${o.removed}` : 'stays'} ${now[0][0] === 1 ? 'first' : 'saved'}`;
      ends[end] = (ends[end] ?? 0) + 1;
    }
    process.stdout.write(`LO ends ${JSON.stringify(ends)}\n`);
    expect(Object.keys(ends).some((e) => e.startsWith('ok stays'))).toBe(true);
  }, 90_000);

  it('a weight with every digit, saved over and then trained', async () => {
    const { A, id } = await given();
    await save(A, id, { exercises: [{ from: 1, weight_lbs: 0.1 + 0.2 }, { from: 2 }] });
    await save(A, id, { exercises: [{ from: 3, sets: 7 }, { from: 4 }] });
    await log(A, id, [3, 4]);
    await finish(A, id);
    const [[order, , count, weight]] = await stands(id);
    process.stdout.write(`LO weight ${weight}\n`);
    expect([order, count]).toEqual([3, 3]);
    expect(weight).toBeCloseTo(0.3, 10);
  });
});
