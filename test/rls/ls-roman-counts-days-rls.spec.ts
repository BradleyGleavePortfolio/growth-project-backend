/** Seat LS probe: the two reads of days against the rule of plannedDay, on the real database, for clients in five zones; and one text a day after. */
import { randomUUID } from 'crypto';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { daysForProgram, daysForWeek } from '../../src/ai/context/workout-days';
import { clientWeek } from '../../src/coach/client-week';
import { PrismaService } from '../../src/prisma.service';
import { plannedDay } from '../../src/workout/planned-day';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const DAY = 86_400_000;
(DB_URL ? describe : describe.skip)('LS: which days are read, live', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const service = new ClientContextService(prisma);
  const person = async (coach_id: string | null, zone?: string) => {
    const id = randomUUID();
    const role = coach_id ? ('student' as const) : ('coach' as const);
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
    if (zone) await prisma.notificationPreferences.create({ data: { user_id: id, timezone: zone, timezone_updated_at: new Date() } });
    return id;
  };
  afterAll(() => prisma.$disconnect());

  it.each(['America/Los_Angeles', 'Pacific/Auckland', 'Pacific/Kiritimati', 'Pacific/Midway', 'Asia/Kolkata'])('%s', async (zone) => {
    const K = await person(null);
    const [A, B] = [await person(K, zone), await person(K, zone)];
    const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Lower A', type: 'strength' } });
    const w = clientWeek(new Date(), zone);
    const today = Date.parse(w.today);
    const at = [
      ...Array.from({ length: 30 }, (_, i) => new Date(today + (i - 14) * DAY)),
      ...[-1000, 0, 1000].map((ms) => new Date(w.tomorrowFrom.getTime() + ms)),
      ...[-1000, 1000].map((ms) => new Date(w.todayFrom.getTime() + ms)),
    ];
    const give = (client_id: string, scheduled_for: Date, completed_at: Date | null = null) =>
      prisma.clientWorkoutAssignment.create({ data: { workout_plan_id: plan.id, client_id, assigned_by_coach_id: K, scheduled_for, completed_at } });
    for (const one of at) await give(A, one);
    await give(B, new Date(today));
    const ctx = await service.build(A, K);
    expect(ctx.workouts_today).toBe(w.today);
    const all = at.map((d) => plannedDay(d, w.dayOf)).sort();
    const behind = all.filter((d) => d <= w.today).reverse();
    const ahead = all.filter((d) => d > w.today);
    const read = ctx.recent_workout_assignments.map((d) => d.date);
    expect(read.filter((d) => d > w.today).sort()).toEqual(ahead.slice(0, 10));
    expect(read.filter((d) => d <= w.today).sort().reverse()).toEqual(behind.slice(0, 10));
    expect(daysForWeek(ctx).map((d) => d.date)).toEqual([...behind.slice(0, 7), ...ahead.slice(0, 3)]);
    expect(daysForProgram(ctx).map((d) => d.date)).toEqual([...behind.slice(0, 4), ...ahead.slice(0, 4)]);
    expect((await service.build(B, K)).recent_workout_assignments).toHaveLength(1);
  });

  it("a set of another client that names this client's day never counts; two workouts of the day do", async () => {
    const K = await person(null);
    const [A, B] = [await person(K), await person(K)];
    const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Lower A', type: 'strength' } });
    const exercises_json = [1, 2].map((order) => ({ exercise_external_id: `x-${order}`, order, sets: 3, reps_or_duration_seconds: 8 }));
    const day = await prisma.clientWorkoutAssignment.create({
      data: { workout_plan_id: plan.id, client_id: A, assigned_by_coach_id: K, scheduled_for: new Date(Date.now() - DAY), completed_at: new Date(), snapshot: { create: { plan_name: 'Lower A', plan_type: 'strength', exercises_json, source_plan_id: plan.id, source_version: 1 } } },
    });
    const log = (user_id: string, plan_order: number, sets_completed: number) =>
      prisma.workoutSession.create({
        data: { user_id, date: new Date(), workout_name: 'Lower A', workout_type: 'strength', exercises: { create: [{ exercise_name: `n${plan_order}`, muscle_group: 'legs', sets_completed, reps_per_set: [], weight_per_set: [], plan_assignment_id: day.id, plan_order }] } },
      });
    const counts = async () => (await service.build(A, K)).recent_workout_assignments.map((d) => [d.sets_assigned, d.sets_done, d.exercises_skipped]);
    await log(B, 1, 3);
    expect(await counts()).toEqual([[null, null, null]]);
    await log(A, 1, 2);
    expect(await counts()).toEqual([[6, 2, 1]]);
    await log(A, 2, 5);
    expect(await counts()).toEqual([[6, 5, 0]]);
  });
});
