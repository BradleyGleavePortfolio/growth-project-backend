/**
 * PLAN-DAYS-FINISH-BE: a finished day shows the version the client trained, and each set has the ask of its own version.
 * The real services on the replayed migration chain (rls-live-tests job); a coach's save is written here with the
 * functions of plan-day-edits.ts under the lock of the day. K and F are coaches, each case has a new client.
 */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../src/prisma.service';
import { WorkoutService } from '../../src/workout/workout.service';
import * as edits from '../../src/workout-builder/plan-day-edits';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import * as builderFile from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('plan-days-finish-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const [squat, front, push] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
const words: Record<string, string> = { [squat]: 'squat', [front]: 'front', [push]: 'push' };
/** A coach's change: every exercise stays, the first one gets `over`. */
const edit =
  (over: object) =>
  (rows: builderFile.AssignmentExerciseRow[]): edits.PlacedRow[] =>
    rows.map(({ order, ...r }, i) => ({ ...r, ...(i ? {} : over), from: order }));

(DB_URL ? describe : describe.skip)('PLAN-DAYS-FINISH', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const builder = new builderFile.WorkoutBuilderService(prisma);
  const signals = stub<never>({ emit: () => undefined, invalidateForUser: () => undefined });
  const workouts = new WorkoutService(prisma, signals, signals);
  const coach = new PlanDaysService(prisma, builder, stub({ write: async () => undefined }));
  const failed = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);

  const [K, F]: string[] = [randomUUID(), randomUUID()];
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = coach_id ? ('student' as const) : ('coach' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    return (await prisma.user.create({ data: { ...own, role, coach_id } })).id;
  };
  /** A client of K with one planned day: exercises 1 and 2, three sets of ten. */
  const planned = async (ids = [squat, push], client?: string) => {
    const own = { coach_id: K, name: 'Full body A', type: 'strength' as const };
    const count = { sets: 3, reps_or_duration_seconds: 10 };
    const create = ids.map((id, i) => ({ exercise_external_id: id, order: i + 1, ...count }));
    const plan = await prisma.workoutPlan.create({ data: { ...own, exercises: { create } } });
    const day = { client_id: client ?? (await person(K)), scheduled_for: '2026-12-21T00:00:00Z' };
    return { A: day.client_id, id: (await builder.assignPlan(K, plan.id, day)).id };
  };
  const dayOf = async (id: string, db: Prisma.TransactionClient = prisma) => {
    const include = { snapshot: true };
    const day = await db.clientWorkoutAssignment.findUniqueOrThrow({ where: { id }, include });
    const rows = builderFile.parseAssignmentRows(day.snapshot!.exercises_json);
    const column = edits.readEdits(day.snapshot!.coach_edits_json, id);
    return { ...day, rows, edits: column, note: day.client_note, roman: [] };
  };
  const held = <T>(id: string, then: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${id} FOR UPDATE`;
      return then(tx);
    });
  /** The new numbers, or null when the client was first. */
  const save = (id: string, change: ReturnType<typeof edit>, note?: string | null, by = K) =>
    held(id, async (tx) => {
      const day = await dayOf(id, tx);
      if (day.completed_at) return null;
      const said = note === undefined ? day.note : note;
      const as = { id: randomUUID(), by, at: '2026-12-20T09:00:00Z', note: said };
      const out = edits.withNewNumbers(day, change(day.rows), as);
      const update = stub<object>({ exercises_json: out!.rows, coach_edits_json: out!.edits });
      const data = { client_note: said, snapshot: { update } };
      await tx.clientWorkoutAssignment.update({ where: { id }, data });
      return out!.rows.map((r) => r.order);
    });
  /** Sets as the phone sends them, with the day and the number each was logged from. */
  const sets = (plan_assignment_id: string, ...numbers: number[]) =>
    numbers.map((plan_order) => ({
      ...{ exercise_name: `n${plan_order}`, muscle_group: 'chest' as const, sets_completed: 1 },
      ...{ reps_per_set: [8], weight_per_set: [100], plan_assignment_id, plan_order },
    }));
  const log = (client: string, exercises: Array<Partial<ReturnType<typeof sets>[number]>>) => {
    const own = { date: '2026-12-21', workout_name: 'Full body A', workout_type: 'strength' };
    return workouts.createWorkout(client, stub({ ...own, exercises }));
  };
  const finish = (client: string, id: string) =>
    builder.completeAssignment(client, id, { idempotency_key: 'key', post_rpe: 7 });
  /** The day as it is stored, in words. */
  const stands = async (id: string) => {
    const { rows, note, edits: column } = await dayOf(id);
    const shown = rows.map((r) => `${r.order} ${words[r.exercise_external_id]} x${r.sets}`);
    const by = column?.note_by === K ? 'K' : column?.note_by;
    return `${shown.join(', ')}; ${note} by ${by}${column?.kept_earlier ? '; earlier' : ''}`;
  };
  const asked = async (workout_id: string) => {
    const where = { where: { workout_id }, orderBy: { exercise_name: 'asc' as const } };
    const rows = await prisma.exerciseSet.findMany(where);
    return rows.map((s) => `${s.plan_order}: ${s.asked_sets}x${s.asked_count}`).join(', ');
  };
  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  /** Both wait for the day, the first one in front unless `turned`. */
  const race = async (id: string, turned: boolean, ...both: Array<() => Promise<unknown>>) => {
    const running: Array<Promise<unknown>> = [];
    await held(id, async () => {
      for (const run of turned ? [...both].reverse() : both) {
        running.push(run());
        await sleep(300);
      }
    });
    const done = await Promise.all(running);
    return turned ? done.reverse() : done;
  };

  beforeAll(() => Promise.all([K, F].map((id) => person(null, id))));
  beforeEach(() => failed.mockClear());
  afterAll(() => prisma.$disconnect());

  it('saved, started, saved again, changed back, finished: the day and each ask are those that were trained', async () => {
    const { A, id } = await planned();
    expect(await save(id, edit({ exercise_external_id: front, sets: 4 }), 'Slow')).toEqual([3, 4]);
    await save(id, edit({ exercise_external_id: push, sets: 5 }), 'Heavy', F);
    expect(await save(id, edit({ exercise_external_id: squat, sets: 3 }), null)).toEqual([7, 8]);
    const w = await log(A, sets(id, 1, 3, 4, 5, 8));
    expect(await asked(w.id)).toBe('1: 3x10, 3: 4x10, 4: 3x10, 5: 5x10, 8: 3x10');
    await workouts.updateWorkout(A, w.id, { exercises: sets(id, 3, 4) });
    expect(await finish(A, id)).toMatchObject({ id, post_rpe: 7, completed_at: expect.any(Date) });
    expect(await stands(id)).toBe('3 front x4, 4 push x3; Slow by K; earlier');
    const was = { exercise_external_id: squat, sets: 3 };
    const { days } = await coach.readWeek({ id: K, role: 'coach' }, A, '2026-12-21', stub({}));
    expect(days).toMatchObject([{ state: 'done', kept_earlier: true, note: 'Slow', removed: [] }]);
    expect(days[0].exercises.map((e) => e.was)).toEqual([was, null]);
    const told = { by: K, note_by: K, rows: [{ order: 3, was }], removed: [] };
    const { items } = await builder.listMyAssignments(A);
    for (const read of [await builder.getMyAssignment(A, id), ...items]) {
      expect(read).toMatchObject({ client_note: 'Slow', coach_changes: told });
      expect(JSON.stringify(read)).not.toMatch(/coach_edits_json|first|versions|change_id|Heavy/);
    }
  });

  it.each<[string, number[], number]>([
    ['the newest version', [5, 6], 5],
    ['the day as first given', [1, 2], 1],
    ['two versions, and a number nobody was shown: the newer one counts', [3, 1, 99], 3],
    ['no number (an older app, a free workout)', [], 5],
  ])('trained: %s', async (_what, numbers, first) => {
    const { A, id } = await planned();
    for (const n of [4, 5]) await save(id, edit({ sets: n }));
    const { snapshot } = await dayOf(id);
    const other = (await planned(undefined, A)).id;
    await save(other, edit({ sets: 4 }));
    await log(A, sets(other, 4));
    const free = sets(id, 1).map((s) => ({ ...s, plan_assignment_id: undefined }));
    await log(A, numbers.length ? sets(id, ...numbers) : free);
    expect((await dayOf(id)).snapshot).toEqual(snapshot);
    await finish(A, id);
    const [squats, earlier] = [`${first} squat x${(first + 5) / 2}`, first < 5 ? '; earlier' : ''];
    const day = `${squats}, ${first + 1} push x3; null by null${earlier}`;
    expect(await stands(id)).toBe(day);
    if (first === 5) expect((await dayOf(id)).snapshot).toEqual(snapshot);
  });

  it('a version that is gone: a set has no ask, or keeps the one it has, and the day stays', async () => {
    const { A, id } = await planned();
    await save(id, edit({ sets: 4 }));
    const early = await log(A, sets(id, 3));
    for (let n = 0; n < 31; n++) await save(id, edit({ sets: 5 }));
    const late = await log(A, sets(id, 4));
    await finish(A, id);
    expect([await asked(early.id), await asked(late.id)]).toEqual(['3: 4x10', 'null: nullxnull']);
    expect(await stands(id)).toBe('65 squat x5, 66 push x3; null by null');
    await log(A, sets(id, 1));
    expect(await stands(id)).toBe('1 squat x3, 2 push x3; null by null; earlier');
  });

  it("another client's day gives no ask and moves nothing; the same exercise twice keeps two asks", async () => {
    const [{ A, id }, B] = [await planned([squat, squat]), await person(K)];
    await save(id, (rows) => edit({ sets: 6 })(rows).reverse());
    await save(id, edit({ sets: 9 }));
    await finish(A, id);
    const theirs = await log(B, sets(id, 1));
    expect(await asked(theirs.id)).toBe('null: nullxnull');
    // Not possible through the app: a set of another person that names this day.
    const data = { plan_assignment_id: id, plan_order: 6 };
    await prisma.exerciseSet.updateMany({ where: { workout_id: theirs.id }, data });
    expect(await asked((await log(A, sets(id, 3, 4))).id)).toBe('3: 3x10, 4: 6x10');
    await workouts.updateWorkout(B, theirs.id, { notes: 'Theirs' });
    expect(await stands(id)).toBe('3 squat x3, 4 squat x6; null by null; earlier');
  });

  it('three workouts and two finishes in all 120 orders: the same day at the end', async () => {
    const orders = (left: number[]): number[][] =>
      left
        .flatMap((n) => orders(left.filter((x) => x !== n)).map((o) => [n, ...o]))
        .concat(left.length ? [] : [[]]);
    const ends: string[] = [];
    for (const order of orders([0, 1, 2, 3, 4])) {
      const { A, id } = await planned();
      for (const n of [4, 5, 6]) await save(id, edit({ sets: n }), `Note ${n}`);
      const logs = [[1, 2], [5, 6], [3]].map((n) => () => log(A, sets(id, ...n)));
      for (const n of order) await (logs[n] ?? (() => finish(A, id)))();
      ends.push(await stands(id));
    }
    const end = '5 squat x5, 6 push x3; Note 5 by K; earlier';
    expect([ends.length, ...new Set(ends)]).toEqual([120, end]);
  }, 90_000);

  it('a workout that arrives after the finish, and one that is corrected', async () => {
    const { A, id } = await planned();
    await save(id, edit({ sets: 4 }), 'Four');
    await finish(A, id);
    const w = await log(A, sets(id, 1, 2));
    expect(await stands(id)).toBe('1 squat x3, 2 push x3; null by null; earlier');
    const stood = { change_id: null, by: null, at: null, note: 'Four', note_by: K };
    expect((await dayOf(id)).edits!.versions[1]).toMatchObject(stood);
    const sent = await workouts.updateWorkout(A, w.id, { exercises: sets(id, 3, 4) });
    expect(sent).toMatchObject({ id: w.id, exercises: [{ plan_order: 3 }, { plan_order: 4 }] });
    expect(await stands(id)).toBe('3 squat x4, 4 push x3; Four by K');
    expect((await dayOf(id)).edits!.versions).toHaveLength(2);
  });

  it('the step fails or waits too long: the answers are as ever, the log names the day only, the next one does it', async () => {
    const [{ A, id }, plain] = [await planned(), await planned()];
    await save(id, edit({ sets: 4, notes: 'Secret' }));
    const broken = jest.spyOn(prisma, '$transaction').mockRejectedValue(new Error('Secret'));
    for (const day of [plain, { A, id }]) await finish(day.A, day.id);
    expect(await log(A, sets(id, 1))).toMatchObject({ exercises: [{ plan_order: 1 }] });
    broken.mockRestore();
    const { completed_at } = await dayOf(id);
    const from = Date.now();
    const again = await held(id, () => finish(A, id));
    expect(Date.now() - from).toBeLessThan(3_500);
    expect(again).toMatchObject({ id, post_rpe: 7, completed_at });
    const line = `the version trained on assignment ${id} was not kept`;
    expect(failed.mock.calls).toEqual([[line], [line], [line]]);
    expect(await stands(id)).toBe('3 squat x4, 4 push x3; null by null');
    await finish(A, id);
    expect(await stands(id)).toBe('1 squat x3, 2 push x3; null by null; earlier');
  }, 20_000);

  describe('the sets of a day that was taken off, sent before its finish', () => {
    const own = { coach_id: K, name: 'Core', type: 'strength' as const };
    const bench = { exercise_external_id: push, order: 1, sets: 3, reps_or_duration_seconds: 8 };
    const hold = { exercise_external_id: front, order: 2, reps_or_duration_seconds: 60 };
    const plank = { ...bench, ...hold, unit: 'seconds' as const };
    const [ASKED, NONE] = ['1: 3x8 reps, 2: 3x60 seconds', 'null: nullxnull null'];
    /** A client with one planned day, bench and plank; `of` puts its plan into a program. */
    const given = async (client?: string, of: object = {}) => {
      const data = { ...own, ...of, exercises: { create: [bench, plank] } };
      const { id: plan } = await prisma.workoutPlan.create({ data });
      const A = client ?? (await person(K));
      const day = { client_id: A, scheduled_for: '2026-12-21T00:00:00Z' };
      return { A, plan, id: (await builder.assignPlan(K, plan, day)).id };
    };
    const off = (clientId: string, id: string) => {
      const who = { actorId: K, tenantId: K, clientId };
      return prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [id] }));
    };
    const change = (plan: string) => builder.setExercises(K, plan, [{ ...bench, sets: 5 }]);
    const asks = async (workout: { id: string }) => {
      const where = { workout_id: workout.id };
      const rows = await prisma.exerciseSet.findMany({ where, orderBy: { exercise_name: 'asc' } });
      const words = rows.map((s) => `${s.asked_sets}x${s.asked_count} ${s.asked_unit}`);
      return words.map((said, i) => `${rows[i].plan_order}: ${said}`).join(', ');
    };

    it('a plank stays in seconds, in a new workout and in a corrected one, and the history says so', async () => {
      const { A, id } = await given();
      const early = await log(A, []);
      await off(A, id);
      expect(await asks(await log(A, sets(id, 1, 2)))).toBe(ASKED);
      await workouts.updateWorkout(A, early.id, { exercises: sets(id, 1, 2) });
      expect(await asks(early)).toBe(ASKED);
      const { sessions } = await workouts.getExerciseHistory(A, { name: 'n2' });
      expect(sessions.map((s) => s.unit)).toEqual(['seconds', 'seconds']);
    });

    it.each([
      ['edited, then taken off', true],
      ['taken off, then edited', false],
    ])('a single workout %s: the asks are those of the day as given', async (_order, first) => {
      const { A, id, plan } = await given();
      if (first) await change(plan);
      await off(A, id);
      if (!first) await change(plan);
      expect(await asks(await log(A, sets(id, 1, 2)))).toBe(ASKED);
    });

    it("a day of the client's own copy: its ask until the copy is edited, then none", async () => {
      const program = { ...{ coach_id: K, owner_user_id: K, name: 'Copy' }, is_template: false };
      const data = { ...program, weeks: 1, days_per_week: 1 };
      const { id: program_id } = await prisma.workoutProgram.create({ data });
      const { A, id, plan } = await given(undefined, { program_id, week_index: 0, day_index: 0 });
      await off(A, id);
      expect(await asks(await log(A, sets(id, 1, 2)))).toBe(ASKED);
      await change(plan);
      expect(await asks(await log(A, sets(id, 1, 2)))).toBe(`${NONE}, ${NONE}`);
    });

    it('a set count of Roman that was applied is the ask, and stands on the finished day', async () => {
      const { A, id } = await given();
      await prisma.$transaction(async (tx) => {
        const read = await builder.readAssignmentPrescription(tx, id);
        const expectedFingerprint = read.ok ? read.fingerprint : '';
        const counts = { expectedFingerprint, sets: new Map([[1, 2]]) };
        expect(await builder.replaceAssignmentSets(tx, id, counts)).toMatchObject({ ok: true });
      });
      const rule = {
        rule_key: 'volume',
        rule_version: 1,
        severity: 'moderate',
        roman_text: 'Less',
      };
      const applied = { exercises: [{ order: 1, sets_before: 3, sets_after: 2 }] };
      const decided = { status: 'approved', decided_at: new Date(), applied_change: applied };
      const about = { coach_id: K, client_id: A, assignment_id: id, base_fingerprint: 'x' };
      const data = { ...rule, ...decided, ...about, signals: {}, proposed_change: {} };
      await prisma.workoutAdjustmentProposal.create({ data });
      await off(A, id);
      expect(await asks(await log(A, sets(id, 1, 2)))).toBe('1: 2x8 reps, 2: 3x60 seconds');
      await finish(A, id);
      expect((await dayOf(id)).rows.map((r) => r.sets)).toEqual([2, 3]);
    });

    it('a day a coach changed, its plan gone: the asks of the version that stood, no ask for an earlier one', async () => {
      const { A, id, plan } = await given();
      await save(id, edit({ sets: 4 }));
      await off(A, id);
      await prisma.workoutPlan.delete({ where: { id: plan } });
      const w = await log(A, sets(id, 1, 3, 4));
      expect(await asks(w)).toBe(`${NONE}, 3: 4x8 reps, 4: 3x60 seconds`);
    });

    it('no ask, and the set is saved: the day of another client, a day nobody took off, a number not on the day', async () => {
      const [{ A, id }, other] = [await given(), await given()];
      for (const day of [{ A, id }, other]) await off(day.A, day.id);
      const w = await log(A, [...sets(other.id, 1), ...sets(randomUUID(), 2), ...sets(id, 3)]);
      expect(await asks(w)).toBe([NONE, NONE, NONE].join(', '));
    });

    it('two removals and 98 unknown days: one read of the removals, one of the plans; none when each day stands', async () => {
      const { A, id } = await given();
      const other = await given(A);
      const reads = [prisma.auditLog, prisma.workoutPlan].map((table) =>
        jest.spyOn(stub<{ findMany(): Promise<unknown> }>(table), 'findMany'),
      );
      const counted = () => reads.map((read) => read.mock.calls.length);
      await log(A, [...sets(id, 1), ...sets(other.id, 2)]);
      expect(counted()).toEqual([0, 0]);
      for (const day of [id, other.id]) await off(A, day);
      const unknown = Array.from({ length: 98 }, () => sets(randomUUID(), 3)[0]);
      const w = await log(A, [...sets(id, 1), ...sets(other.id, 2), ...unknown]);
      expect(counted()).toEqual([1, 1]);
      for (const read of reads) read.mockRestore();
      expect(w.exercises).toHaveLength(100);
      expect(await asks(w)).toBe([ASKED, ...unknown.map(() => NONE)].join(', '));
    });
  });

  describe.each([false, true])('at the same moment, turned round: %s', (turned) => {
    it("a coach's save and a finish", async () => {
      const { A, id } = await planned();
      await save(id, edit({ sets: 4 }));
      await log(A, sets(id, 3, 4));
      const change = () => save(id, edit({ sets: 5 }));
      const [saved] = await race(id, turned, change, () => finish(A, id));
      expect(saved).toEqual(turned ? null : [5, 6]);
      const earlier = turned ? '' : '; earlier';
      expect(await stands(id)).toBe(`3 squat x4, 4 push x3; null by null${earlier}`);
    });

    it('a removal and a finish: a changed day comes back as it stood', async () => {
      const { A, id } = await planned();
      await save(id, edit({ sets: 4 }));
      const who = { actorId: K, tenantId: K, clientId: A };
      const off = () => prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [id] }));
      const [removed] = await race(id, turned, off, () => finish(A, id));
      expect(removed).toEqual(turned ? { removed: 0, kept: 1 } : { removed: 1, kept: 0 });
      expect(await stands(id)).toMatch('3 squat x4, 4 push x3; null by');
    });

    it('two workouts after a finish, and a step that waits: what counts is read when it has the day', async () => {
      const { A, id } = await planned();
      for (const n of [4, 5]) await save(id, edit({ sets: n }));
      await finish(A, id);
      const both = [1, 3].map((n) => () => log(A, sets(id, n)));
      await race(id, turned, ...both);
      expect(await stands(id)).toBe('3 squat x4, 4 push x3; null by null; earlier');
      const later = { where: { plan_assignment_id: id }, data: { plan_order: 5 } };
      const [step] = await held(id, async () => {
        const waits = [finish(A, id)];
        await sleep(300).then(() => prisma.exerciseSet.updateMany(later));
        return waits;
      });
      await step;
      expect(await stands(id)).toBe('5 squat x5, 6 push x3; null by null');
      expect(failed).not.toHaveBeenCalled();
    });
  });
});
