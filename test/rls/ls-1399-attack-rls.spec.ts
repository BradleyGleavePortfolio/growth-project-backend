import { randomUUID } from 'crypto';
import { CoachService } from '../../src/coach/coach.service';
import { CoachService as MainService } from '../../src/coach/ls-main.coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
type Said = { id: string; post_rpe?: unknown; post_notes?: unknown };
type Answer = { error?: string; recent_workouts: Said[]; recent_assignments: unknown[] };
const NOT_FOUND = { error: 'Client not found' };
jest.setTimeout(60000);

describe('LS attack, live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const audit = { write: async () => undefined };
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, stub(audit), scope);
  const head = new CoachService(prisma, stub(audit), consent, scope);
  const main = new MainService(prisma, stub(audit), consent, scope);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const quiet = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, stub(quiet), stub(quiet));
  const person = async (coach_id: string | null, role: 'coach' | 'student' = 'student') => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
    return id;
  };
  const plan = async (coach_id: string, client_id: string, days: number) => {
    const row = { exercise_external_id: 'squat', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const { id } = await prisma.workoutPlan.create({ data: { coach_id, name: 'Lower A', type: 'strength', exercises: { create: row } } });
    const ids: string[] = [];
    for (let i = 0; i < days; i += 1)
      ids.push((await builder.assignPlan(coach_id, id, { client_id, scheduled_for: new Date(Date.UTC(2026, 11, 21 + i)).toISOString() })).id);
    return ids;
  };
  const set = (plan_assignment_id?: string) => ({
    exercise_name: 'Squat', muscle_group: 'legs', sets_completed: 3, reps_per_set: [8, 8, 8], weight_per_set: [185, 185, 185],
    ...(plan_assignment_id ? { plan_assignment_id, plan_order: 0 } : {}),
  });
  const log = async (client: string, days: Array<string | undefined>) =>
    (await workouts.createWorkout(client, stub({ date: '2026-12-21', workout_name: 'Lower A', workout_type: 'strength', exercises: days.map(set) }))).id;
  const finish = (client: string, id: string, post_rpe?: number, post_notes?: string, key = id) =>
    builder.completeAssignment(client, id, { idempotency_key: key, post_rpe, post_notes });
  const read = async (who: string, client: string, service = head) =>
    stub<Answer>(await service.getClientSummary(who, client, undefined, 'coach'));
  const said = async (who: string, client: string) => (await read(who, client)).recent_workouts.map((w) => [w.id, w.post_rpe, w.post_notes]);
  afterAll(() => prisma.$disconnect());

  it('two workouts of one calendar day: each its own words, whatever the order of the finishes', async () => {
    const K = await person(null, 'coach');
    const A = await person(K);
    const [d1, d2] = await plan(K, A, 2);
    const w1 = await log(A, [d1, undefined]);
    const w2 = await log(A, [d2]);
    await finish(A, d2, 4, 'Easy.');
    expect(await said(K, A)).toEqual([[w2, 4, 'Easy.'], [w1, null, null]]);
    await finish(A, d1, 9, 'Knee.');
    expect(await said(K, A)).toEqual([[w2, 4, 'Easy.'], [w1, 9, 'Knee.']]);
    const both = await log(A, [d1, d2]);
    expect((await said(K, A))[0]).toEqual([both, null, null]);
  });

  it('PROBE a day done twice: the second finish and what both workouts say', async () => {
    const K = await person(null, 'coach');
    const A = await person(K);
    const [d1] = await plan(K, A, 1);
    const w1 = await log(A, [d1]);
    await finish(A, d1, 9, 'Knee hurt, stopped early.', 'first-key');
    const w2 = await log(A, [d1]);
    const second = await finish(A, d1, 2, 'Felt great today.', 'second-key').then(() => 'taken', (e: Error) => e.message);
    const names = new Map([[w1, 'first'], [w2, 'second']]);
    console.info('PROBE twice', second, JSON.stringify((await said(K, A)).map(([id, ...r]) => [names.get(String(id)), ...r])));
  });

  it('an assistant: with the client, with the assignment ended, taken off the team, and with the client moved away', async () => {
    const K = await person(null, 'coach');
    const O = await person(null, 'coach');
    const S = await person(K, 'coach');
    const A = await person(K);
    const seat = await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
    const given = await prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id: A } });
    const [d1] = await plan(K, A, 1);
    const w1 = await log(A, [d1]);
    await finish(A, d1, 9, 'Knee.');
    const mine = [[w1, 9, 'Knee.']];
    expect(await said(S, A)).toEqual(mine);
    await prisma.subCoachAssignment.update({ where: { id: given.id }, data: { unassigned_at: new Date() } });
    expect(await read(S, A)).toEqual(NOT_FOUND);
    expect(await said(K, A)).toEqual(mine);
    await prisma.subCoachAssignment.update({ where: { id: given.id }, data: { unassigned_at: null } });
    expect(await said(S, A)).toEqual(mine);
    await prisma.teamSubCoachAssignment.update({ where: { id: seat.id }, data: { archived_at: new Date() } });
    expect(await read(S, A)).toEqual(NOT_FOUND);
    await prisma.teamSubCoachAssignment.update({ where: { id: seat.id }, data: { archived_at: null } });
    await prisma.user.update({ where: { id: A }, data: { coach_id: O } });
    for (const who of [S, K]) expect(await read(who, A)).toEqual(NOT_FOUND);
    expect(await said(O, A)).toEqual(mine);
    await prisma.user.update({ where: { id: A }, data: { coach_id: null } });
    for (const who of [S, K, O]) expect(await read(who, A)).toEqual(NOT_FOUND);
  });

  it('the client corrects a workout: the words stay with the plan row sent back', async () => {
    const K = await person(null, 'coach');
    const A = await person(K);
    const [d1] = await plan(K, A, 1);
    const w1 = await log(A, [d1]);
    await finish(A, d1, 9, 'Knee.');
    await workouts.updateWorkout(A, w1, stub({ notes: 'x', exercises: [{ ...set(d1), weight_per_set: [180, 180, 180] }] }));
    expect(await said(K, A)).toEqual([[w1, 9, 'Knee.']]);
  });

  it("a set logged with another client's day: the server keeps no id, and nothing of that client comes", async () => {
    const K = await person(null, 'coach');
    const [A, B] = [await person(K), await person(K)];
    const [theirs] = await plan(K, B, 1);
    const [own] = await plan(K, A, 1);
    await finish(B, theirs, 10, 'SECRET of B');
    await finish(A, own, 5, 'Mine.');
    const w1 = await log(A, [theirs]);
    const w2 = await log(A, [own, theirs]);
    expect(await said(K, A)).toEqual([[w2, 5, 'Mine.'], [w1, null, null]]);
    expect(JSON.stringify(await read(K, A))).not.toContain('SECRET');
  });

  it("everything else is main's answer to the byte, for a coach with days, own workouts and notes", async () => {
    const K = await person(null, 'coach');
    const A = await person(K);
    const days = await plan(K, A, 25);
    for (const [i, d] of days.slice(0, 3).entries()) {
      const id = await log(A, [d, undefined]);
      await finish(A, d, 7 + i, `Said ${i}`);
      await prisma.workoutComment.create({ data: { workout_id: id, coach_id: K, body: 'Good.' } });
    }
    for (let i = 0; i < 9; i += 1) await log(A, [undefined]);
    const [before, after] = [await read(K, A, stub<CoachService>(main)), await read(K, A)];
    expect(after.recent_workouts).toHaveLength(10);
    expect(after.recent_workouts.every((w) => 'post_rpe' in w && 'post_notes' in w)).toBe(true);
    const bare = { ...after, recent_workouts: after.recent_workouts.map(({ post_rpe: _r, post_notes: _n, ...w }) => w) };
    expect(JSON.stringify(bare)).toBe(JSON.stringify(before));
    expect(JSON.stringify(after.recent_assignments)).toBe(JSON.stringify(before.recent_assignments));
  });
});
