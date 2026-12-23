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
