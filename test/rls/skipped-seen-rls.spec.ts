/**
 * SKIPPED-SEEN-BE: what a coach asked for and the client did not do (`not_done`), and what stood in for it
 * (`swapped`), on the workouts of GET /coach/clients/:id/summary and /timeline, on the replayed migration chain with the real services:
 * the coach plans, the client logs and finishes as the phone does, the coach reads.
 * Fictional people: coaches K and O, and a new client for every case.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { readEdits, withNewNumbers } from '../../src/workout-builder/plan-day-edits';
import {
  parseAssignmentRows,
  WorkoutBuilderService,
} from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('skipped-seen: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Told = Array<Record<string, unknown>> | null;
type Workout = { id: string; not_done: Told; swapped: Told };
type Answer = {
  recent_workouts: Workout[];
  workouts: Workout[];
  events: Array<{ ref: Workout }>;
};
/** An exercise at the end of a workout: its number on the day (none: not on the plan), sets done and left, its name. */
type Did = { order?: number; insteadOf?: number; done: number; open?: number; name?: string };
const nameOf = ({ order, name }: Did) => name ?? (order ? `n${order}` : 'Leg Press');
const NAMES = ['squat', 'row', 'press', 'plank'];
const DAY = 86_400_000;

(DB_URL ? describe : describe.skip)('SKIPPED-SEEN: asked for and not done', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = { write: async () => undefined };
  const scope = new SubCoachScopeService(prisma);
  const coach = new CoachService(
    prisma,
    stub(audit),
    new ConsentService(prisma, stub(audit), scope),
    scope,
  );
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const quiet = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, stub(quiet), stub(quiet));
  const [K, O]: string[] = [randomUUID(), randomUUID()];

  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = coach_id ? ('student' as const) : ('coach' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    return id;
  };
  /** The coach plans four exercises of three sets for today and `ahead` days after it. */
  const plan = async (client_id: string, ahead = 0) => {
    const count = { sets: 3, reps_or_duration_seconds: 8 };
    const create = NAMES.map((exercise_external_id, i) => ({
      ...{ exercise_external_id, order: i + 1, ...count },
    }));
    const own = { coach_id: K, name: 'Lower A', type: 'strength' as const };
    const { id } = await prisma.workoutPlan.create({ data: { ...own, exercises: { create } } });
    const days: string[] = [];
    for (let i = 0; i <= ahead; i += 1) {
      const scheduled_for = new Date(Date.now() + i * DAY).toISOString();
      days.push((await builder.assignPlan(K, id, { client_id, scheduled_for })).id);
    }
    return { plan: id, day: days[0] };
  };
  /** The exercises as the phone sends them: those with a set done, and which row of the day each one was. */
  const logged = (plan_assignment_id: string, did: Did[]) =>
    did
      .filter((e) => e.done > 0)
      .map((e) => ({
        ...{ exercise_name: nameOf(e), muscle_group: 'legs', sets_completed: e.done },
        ...{ reps_per_set: Array(e.done).fill(8), weight_per_set: Array(e.done).fill(35) },
        ...(e.order ? { plan_assignment_id, plan_order: e.order } : {}),
      }));
  const log = async (client: string, plan_assignment_id: string, did: Did[]) => {
    const exercises = logged(plan_assignment_id, did);
    const date = new Date().toISOString().slice(0, 10);
    const own = { date, workout_name: 'Lower A', workout_type: 'strength', exercises };
    return (await workouts.createWorkout(client, stub(own))).id;
  };
  /** The save at Finish; an older app names no row. */
  const finish = (client: string, day: string, did: Did[], older = false) => {
    const exercises = did.map(({ order, insteadOf, done, open = 0, name }) => ({
      ...{ exerciseName: nameOf({ order, name, done }), workoutPlanExerciseId: null },
      sets: Array.from({ length: done + open }, (_, i) => ({
        ...{ set_index: i + 1, status: i < done ? 'completed' : 'skipped' },
        ...{ actual_reps: 8, actual_weight_lbs: 35 },
      })),
      ...(older || !order ? {} : { plan_order: order, asked_sets: 3 }),
      ...(older || !insteadOf ? {} : { instead_of: insteadOf }),
    }));
    const completion_payload = { exercises };
    return builder.completeAssignment(client, day, { idempotency_key: day, completion_payload });
  };
  /** What is told of every workout, "number exercise done/asked" and "exercise was the other one"; the summary, the Timeline and its events say the same. */
  const seen = async (client: string, who = K) => {
    const { recent_workouts } = stub<Answer>(
      await coach.getClientSummary(who, client, undefined, 'coach'),
    );
    const timeline = stub<Answer>(await coach.getClientTimeline(who, client, 90, 'coach'));
    const told = ({ not_done, swapped }: Workout) => {
      expect([not_done, swapped]).not.toContain(undefined);
      if (!not_done || !swapped) return not_done ?? swapped;
      return [
        ...not_done.map(
          (e) => `${e.plan_order} ${e.exercise_external_id} ${e.done_sets}/${e.asked_sets}`,
        ),
        ...swapped.map((e) => `${e.exercise_external_id} was ${e.done_exercise_external_id}`),
      ];
    };
    const summary = recent_workouts.map(told);
    expect(timeline.workouts.map(told)).toEqual(summary);
    expect(timeline.events.map((e) => told(e.ref))).toEqual(summary);
    return summary;
  };

  /** ROMAN-COUNTS-BE: what Roman is told of each day for the coach: sets asked for, sets done, exercises skipped. */
  const facts = async (client: string) =>
    (await new ClientContextService(prisma).build(client, K)).recent_workout_assignments.map(
      (a) => [a.sets_assigned, a.sets_done, a.exercises_skipped],
    );

  beforeAll(() => Promise.all([K, O].map((id) => person(null, id))));
  afterAll(() => prisma.$disconnect());

  it('two exercises left out, one of them half: also with 25 days ahead, and after the plan was changed', async () => {
    const A = await person(K);
    const { plan: id, day } = await plan(A, 25);
    const did = [
      { order: 1, done: 3 },
      { order: 2, done: 2, open: 1 },
      { order: 3, done: 3 },
      { order: 4, done: 0, open: 3 },
    ];
    await log(A, day, did);
    const left = [['2 row 2/3', '4 plank 0/3']];
    expect(await seen(A)).toEqual(left);
    await finish(A, day, did);
    expect(await seen(A)).toEqual(left);
    // Roman is told of the finished day first, and of the next ten of the 25 ahead.
    const ahead = Array(10).fill([null, null, null]);
    expect(await facts(A)).toEqual([[12, 8, 1], ...ahead]);
    const gone = { archived_at: new Date(), sets: 9 };
    await prisma.workoutPlanExercise.updateMany({ where: { workout_plan_id: id }, data: gone });
    expect(await seen(A)).toEqual(left);
    // The rest later the same day, in a workout of its own: nothing is left, on neither.
    await log(A, day, [
      { order: 2, done: 1 },
      { order: 4, done: 3 },
    ]);
    expect(await seen(A)).toEqual([[], []]);
  });

  it.each<[string, boolean, string[] | null]>([
    ['a newer app says for which row it stood in', false, ['3 press 0/3', 'row was seed:legs-004']],
    ['an older app does not say it', true, null],
  ])('swapped after one set: %s', async (_name, older, left) => {
    const A = await person(K);
    const { day } = await plan(A);
    const did = [
      { order: 1, done: 3 },
      { order: 2, done: 1 },
      { insteadOf: 2, done: 2 },
      { order: 4, done: 3 },
      ...(older ? [] : [{ order: 3, done: 0, open: 3 }]),
    ];
    await log(A, day, did);
    expect(await seen(A)).toEqual([null]);
    await finish(A, day, did, older);
    expect(await seen(A)).toEqual([left]);
    expect(await facts(A)).toEqual([older ? [null, null, null] : [12, 9, 1]]);
  });

  it.each<[string, Did[]]>([
    [
      'two exercises swapped for each other',
      [
        { insteadOf: 1, done: 3, name: 'Hack Squat' },
        { order: 1, done: 3 },
        ...[2, 4].map((order) => ({ order, done: 3 })),
        { order: 3, done: 0, open: 3, name: 'hack squat' },
      ],
    ],
    [
      'one left open, added again and done there',
      [
        ...[1, 2, 3].map((order) => ({ order, done: 3 })),
        { order: 4, done: 0, open: 3, name: 'Plank' },
        { done: 3, name: 'Plank' },
      ],
    ],
  ])('%s: not known, never "skipped", to the coach and to Roman', async (_name, did) => {
    const A = await person(K);
    const { day } = await plan(A);
    await log(A, day, did);
    await finish(A, day, did);
    expect(await seen(A)).toEqual([null]);
    expect(await facts(A)).toEqual([[null, null, null]]);
  });

  it.each([
    ['a set that was not ticked is added', 2, 3],
    ['a set is taken out', 3, 2],
  ])('a swapped-in exercise, %s in Edit workout: not known', async (_name, was, now) => {
    const A = await person(K);
    const { day } = await plan(A);
    const did = (done: number) => [
      ...[1, 2, 3].map((order) => ({ order, done: 3 })),
      { insteadOf: 4, done, open: 3 - done },
    ];
    const id = await log(A, day, did(was));
    await finish(A, day, did(was));
    const swap = 'plank was seed:legs-004';
    expect(await seen(A)).toEqual([was < 3 ? [`4 plank ${was}/3`, swap] : [swap]]);
    await workouts.updateWorkout(A, id, stub({ notes: '', exercises: logged(day, did(now)) }));
    expect(await seen(A)).toEqual([null]);
    expect(await facts(A)).toEqual([[null, null, null]]);
  });

  it('the coach changed the day while the client trained the one before: told as it was trained', async () => {
    const A = await person(K);
    const { day } = await plan(A);
    const where = { where: { id: day }, include: { snapshot: true } };
    const { snapshot } = await prisma.clientWorkoutAssignment.findUniqueOrThrow(where);
    const rows = parseAssignmentRows(snapshot?.exercises_json);
    const edits = readEdits(snapshot?.coach_edits_json, day);
    const list = rows.map(({ order, ...row }) => ({ ...row, sets: 5, from: order }));
    const by = { id: randomUUID(), by: K, at: new Date().toISOString(), note: null };
    const next = withNewNumbers({ rows, note: null, edits, roman: [] }, list, by);
    const copy = { exercises_json: next?.rows, coach_edits_json: next?.edits };
    const data = { snapshot: { update: stub<object>(copy) } };
    await prisma.clientWorkoutAssignment.update({ where: { id: day }, data });
    const did = [1, 2, 3].map((order) => ({ order, done: 3 }));
    await log(A, day, did);
    // Nobody can say yet which version it was; the finish settles it.
    expect(await seen(A)).toEqual([null]);
    await finish(A, day, did, true);
    expect(await seen(A)).toEqual([['4 plank 0/3']]);
  });

  it("a set count the coach approved is the asked one; another client's sets never count", async () => {
    const [A, B] = [await person(K), await person(K)];
    const { day } = await plan(A);
    const change = { exercises: [{ order: 2, sets_before: 3, sets_after: 2 }] };
    await prisma.workoutAdjustmentProposal.create({
      data: {
        ...{ coach_id: K, client_id: A, assignment_id: day, rule_key: 'rest', rule_version: 1 },
        ...{ status: 'approved', severity: 'moderate', signals: {}, proposed_change: change },
        ...{
          applied_change: change,
          decided_at: new Date(),
          base_fingerprint: 'x',
          roman_text: '',
        },
      },
    });
    // Nobody trained it yet: not known, and not "0 of 11".
    expect(await facts(A)).toEqual([[null, null, null]]);
    await log(A, day, [
      { order: 1, done: 3 },
      { order: 2, done: 2 },
      { order: 3, done: 3 },
    ]);
    const theirs = await log(B, day, [{ order: 4, done: 3 }]);
    // The server never writes such an id; put there by hand it still leads nowhere.
    const own = { plan_assignment_id: day, plan_order: 4 };
    const put = await prisma.exerciseSet.updateMany({ where: { workout_id: theirs }, data: own });
    expect(put.count).toBe(1);
    expect(await seen(A)).toEqual([['4 plank 0/3']]);
    expect(await seen(B)).toEqual([null]);
    expect(await facts(A)).toEqual([[11, 8, 1]]);
    expect(await facts(B)).toEqual([]);
    for (const read of [
      await coach.getClientSummary(O, A, undefined, 'coach'),
      await coach.getClientTimeline(O, A, 90, 'coach'),
    ]) {
      expect(read).toEqual({ error: 'Client not found' });
    }
  });
});
