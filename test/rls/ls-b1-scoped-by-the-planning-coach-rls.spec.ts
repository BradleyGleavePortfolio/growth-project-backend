/**
 * COACH-SEES-NOTE-BE: how hard a workout was and what the client wrote reach the coach with that
 * workout (GET /coach/clients/:id/summary, recent_workouts), on the replayed migration chain with the
 * real services: the client logs and finishes as the phone does, the coach reads.
 * Fictional people: head coaches K, F (the former coach) and O, S (an assistant on K's team), and a
 * new client for every case.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { CoachService } from '../../src/coach/ls-b1-scoped-by-the-planning-coach';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-sees-note: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Said = { post_rpe: number | null; post_notes: string | null };
type Summary = {
  recent_workouts: Array<Said & { id: string }>;
  recent_assignments: Array<{ completed_at: Date | null }>;
};
const NOTES = ['Moved well.', 'Left knee felt tight on the last set.', 'Short on time.'];
const NOT_FOUND = { error: 'Client not found' };

(DB_URL ? describe : describe.skip)('COACH-SEES-NOTE: the coach reads it on the workout', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = { write: async () => undefined };
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, stub(audit), scope);
  const coach = new CoachService(prisma, stub(audit), consent, scope);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const quiet = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, stub(quiet), stub(quiet));
  const [K, F, O, S]: string[] = Array.from({ length: 4 }, () => randomUUID());

  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = [K, F, O, S].includes(id) ? ('coach' as const) : ('student' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    return id;
  };
  /** One workout of the coach on every Monday, Wednesday and Friday of `weeks` weeks. */
  const plan = async (coach_id: string, client_id: string, weeks: number) => {
    const squat = { exercise_external_id: 'squat', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const exercises = { create: squat };
    const { id } = await prisma.workoutPlan.create({
      data: { coach_id, name: 'Lower A', type: 'strength', exercises },
    });
    const ids: string[] = [];
    for (let day = 0; day < weeks * 7; day += 1) {
      if (![0, 2, 4].includes(day % 7)) continue;
      const scheduled_for = new Date(Date.UTC(2026, 11, 21 + day)).toISOString();
      ids.push((await builder.assignPlan(coach_id, id, { client_id, scheduled_for })).id);
    }
    return ids;
  };
  /** The client's sets as the phone sends them, then the finish with the two answers. */
  const log = async (client: string, plan_assignment_id: string) => {
    const set = { exercise_name: 'Squat', muscle_group: 'legs', sets_completed: 3 };
    const done = { reps_per_set: [8, 8, 8], weight_per_set: [185, 185, 185] };
    const exercises = [{ ...set, ...done, plan_assignment_id, plan_order: 0 }];
    const own = { date: '2026-12-21', workout_name: 'Lower A', workout_type: 'strength' };
    return (await workouts.createWorkout(client, stub({ ...own, exercises }))).id;
  };
  const finish = (client: string, day: string, post_rpe: number, post_notes: string) =>
    builder.completeAssignment(client, day, { idempotency_key: day, post_rpe, post_notes });
  const summary = async (who: string, client: string) =>
    stub<Summary>(await coach.getClientSummary(who, client, undefined, 'coach'));
  /** What the reader finds on each workout, the newest first. */
  const said = async (who: string, client: string) =>
    (await summary(who, client)).recent_workouts.map((w) => [w.id, w.post_rpe, w.post_notes]);

  beforeAll(async () => {
    for (const id of [K, F, O]) await person(null, id);
    await person(K, S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  });
  afterAll(() => prisma.$disconnect());

  it('eight weeks are planned and three workouts done: each has its own words; only who coaches the client reads them', async () => {
    const A = await person(F);
    const days = await plan(F, A, 8);
    const told: unknown[] = [];
    for (const [i, note] of NOTES.entries()) {
      const workout = await log(A, days[i]);
      await finish(A, days[i], 7 + i, note);
      told.unshift([workout, 7 + i, note]);
    }
    expect(await said(F, A)).toEqual(told);
    // The 20 latest days hold no finished one: without the words on the workout the coach has none.
    const latest = (await summary(F, A)).recent_assignments;
    expect([latest.length, latest.some((day) => day.completed_at)]).toEqual([20, false]);
    for (const who of [K, O, S]) expect(await summary(who, A)).toEqual(NOT_FOUND);

    // The client moves to K: the former coach finds nobody, S only with the client.
    await prisma.user.update({ where: { id: A }, data: { coach_id: K } });
    expect(await said(K, A)).toEqual(told);
    for (const who of [F, O, S]) expect(await summary(who, A)).toEqual(NOT_FOUND);
    const given = { head_coach_id: K, sub_coach_id: S, client_id: A };
    await prisma.subCoachAssignment.create({ data: given });
    expect(await said(S, A)).toEqual(told);
  });

  it("another client's day on a set gives nothing", async () => {
    const [A, B] = [await person(K), await person(O)];
    const [theirs] = await plan(O, B, 1);
    await finish(B, theirs, 10, 'For O alone.');
    const workout = await log(A, theirs);
    // The server never writes such an id; put there by hand it still leads nowhere.
    const by = { where: { workout_id: workout }, data: { plan_assignment_id: theirs } };
    expect((await prisma.exerciseSet.updateMany(by)).count).toBe(1);
    expect(await said(K, A)).toEqual([[workout, null, null]]);
  });

  it('a day taken off while the client trained it: nothing until the finish brings the day back, then both', async () => {
    const A = await person(K);
    const [day] = await plan(K, A, 1);
    const who = { actorId: K, tenantId: K, clientId: A };
    await prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [day] }));
    const workout = await log(A, day);
    expect(await said(K, A)).toEqual([[workout, null, null]]);
    await finish(A, day, 9, NOTES[1]);
    expect(await said(K, A)).toEqual([[workout, 9, NOTES[1]]]);
  });
});
