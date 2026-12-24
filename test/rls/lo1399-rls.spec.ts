/** LO seat of #1399, throwaway: never merged. The coach's evening, and the ways a note could land on a wrong workout. */
import { randomUUID } from 'crypto';
import { CoachService } from '../../src/coach/coach.service';
import { CoachService as MainCoachService } from '../../src/coach/coach.service.lomain';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
type Said = { id: string; post_rpe: number | null; post_notes: string | null };
type Summary = { recent_workouts: Said[]; recent_assignments: Array<{ completed_at: Date | null }> };

(DB_URL ? describe : describe.skip)('LO 1399', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const rows: unknown[] = [];
  const audit = { write: async (row: unknown) => void rows.push(row) };
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, stub(audit), scope);
  const coach = new CoachService(prisma, stub(audit), consent, scope);
  const before = new MainCoachService(prisma, stub(audit), consent, scope);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const quiet = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, stub(quiet), stub(quiet));
  const [K, O] = [randomUUID(), randomUUID()];

  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = [K, O].includes(id) ? ('coach' as const) : ('student' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    return id;
  };
  const plan = async (coach_id: string, client_id: string, count: number) => {
    const squat = { exercise_external_id: 'squat', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const { id } = await prisma.workoutPlan.create({
      data: { coach_id, name: 'Lower A', type: 'strength', exercises: { create: squat } },
    });
    const ids: string[] = [];
    for (let day = 0; day < count; day += 1) {
      const scheduled_for = new Date(Date.UTC(2026, 11, 24 + day * 2)).toISOString();
      ids.push((await builder.assignPlan(coach_id, id, { client_id, scheduled_for })).id);
    }
    return ids;
  };
  const sets = (days: Array<string | null>) =>
    days.map((d) => ({
      exercise_name: 'Squat', muscle_group: 'legs', sets_completed: 3,
      reps_per_set: [8, 8, 8], weight_per_set: [185, 185, 185],
      ...(d ? { plan_assignment_id: d, plan_order: 0 } : {}),
    }));
  const log = async (client: string, ...days: Array<string | null>) => {
    const own = { date: '2026-12-24', workout_name: 'Lower A', workout_type: 'strength' };
    return (await workouts.createWorkout(client, stub({ ...own, exercises: sets(days) }))).id;
  };
  const finish = (client: string, day: string, post_rpe?: number, post_notes?: string) =>
    builder.completeAssignment(client, day, { idempotency_key: randomUUID(), post_rpe, post_notes });
  const summary = async (who: string, client: string, s: Pick<CoachService, 'getClientSummary'> = coach) =>
    stub<Summary>(await s.getClientSummary(who, client, undefined, 'coach'));
  const said = async (who: string, client: string) =>
    (await summary(who, client)).recent_workouts.map((w) => [w.id, w.post_rpe, w.post_notes]);

  beforeAll(async () => {
    for (const id of [K, O]) await person(null, id);
  });
  afterAll(() => prisma.$disconnect());

  it('A the evening: five clients, 56 days ahead, each finished today; own words only, all else as on main to the byte', async () => {
    const five: Array<{ id: string; note: string; told: unknown }> = [];
    for (let i = 0; i < 5; i += 1) {
      const id = await person(K);
      const days = await plan(K, id, 28);
      const note = `Client ${i}: my knee hurts ${i}`;
      const w = await log(id, days[0]);
      await finish(id, days[0], 5 + i, note);
      five.push({ id, note, told: [[w, 5 + i, note]] });
    }
    for (const c of five) {
      expect(await said(K, c.id)).toEqual(c.told);
      const now = await summary(K, c.id);
      const old = await summary(K, c.id, before);
      expect(JSON.stringify(old)).not.toContain('knee');
      const text = JSON.stringify(now);
      for (const other of five) if (other !== c) expect(text).not.toContain(other.note);
      const [w] = now.recent_workouts;
      expect(Object.keys(w).slice(-2)).toEqual(['post_rpe', 'post_notes']);
      const stripped = now.recent_workouts.map(({ post_rpe: _r, post_notes: _n, ...rest }) => rest);
      expect(JSON.stringify({ ...now, recent_workouts: stripped })).toBe(JSON.stringify(old));
      expect(await summary(O, c.id)).toEqual({ error: 'Client not found' });
    }
    expect(JSON.stringify(rows)).not.toMatch(/knee|post_/);
  });

  it('B the same day logged on two phones: the second finish is refused; what each workout then shows', async () => {
    const A = await person(K);
    const [day] = await plan(K, A, 1);
    const first = await log(A, day);
    await finish(A, day, 4, 'Easy.');
    const second = await log(A, day);
    await expect(finish(A, day, 10, 'My knee hurts')).rejects.toThrow('Assignment already completed');
    const told = await said(K, A);
    console.log('LO-B', JSON.stringify(told.map(([id, r, n]) => [id === first ? 'first' : id === second ? 'second' : '?', r, n])));
    expect(told).toEqual([[second, 4, 'Easy.'], [first, 4, 'Easy.']]);
  });

  it('C an edit of the workout with its plan rows keeps the words; without them it loses them', async () => {
    const A = await person(K);
    const [day] = await plan(K, A, 1);
    const w = await log(A, day, null);
    await finish(A, day, 9, 'My knee hurts');
    await workouts.updateWorkout(A, w, stub({ notes: 'x', exercises: sets([day, null]) }));
    expect(await said(K, A)).toEqual([[w, 9, 'My knee hurts']]);
    await workouts.updateWorkout(A, w, stub({ exercises: sets([null, null]) }));
    expect(await said(K, A)).toEqual([[w, null, null]]);
  });

  it('D a thousand characters, lines, signs and markup go out as typed; the finish may come before the workout', async () => {
    const A = await person(K);
    const [day] = await plan(K, A, 1);
    const note = `<b>knee</b> \u{1F9B5} "ok" \\ \n\t${'x'.repeat(1000)}`.slice(0, 1000);
    await finish(A, day, 1, note);
    const w = await log(A, null, day);
    expect(await said(K, A)).toEqual([[w, 1, note]]);
  });

  it('E twelve workouts: the ten newest, each its own; a client who left is not found', async () => {
    const A = await person(K);
    const days = await plan(K, A, 12);
    const told: unknown[] = [];
    for (const [i, day] of days.entries()) {
      const w = await log(A, day);
      await finish(A, day, (i % 10) + 1, `n${i}`);
      told.unshift([w, (i % 10) + 1, `n${i}`]);
    }
    expect(await said(K, A)).toEqual(told.slice(0, 10));
    await prisma.user.update({ where: { id: A }, data: { coach_id: null } });
    expect(await summary(K, A)).toEqual({ error: 'Client not found' });
  });

  it('F the coach takes the rest of the plan off: a finished day keeps its words', async () => {
    const A = await person(K);
    const days = await plan(K, A, 3);
    const w = await log(A, days[0]);
    await finish(A, days[0], 9, 'My knee hurts');
    await prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: days }));
    expect(await said(K, A)).toEqual([[w, 9, 'My knee hurts']]);
  });
});
