/** Throwaway count for MAIN-1386, never committed: what a press to 50 clients asks the database. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
describe('count', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] });
  const builder = new WorkoutBuilderService(prisma, undefined, new SubCoachScopeService(prisma));
  const seen: string[] = [];
  const K = randomUUID();
  const person = async (id: string, coach_id: string | null) => {
    const role = coach_id ? ('student' as const) : ('coach' as const);
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live', role, coach_id } });
    return id;
  };
  beforeAll(async () => {
    await person(K, null);
    stub<{ $on: (e: string, f: (q: { query: string }) => void) => void }>(prisma).$on('query', (q) => void seen.push(q.query));
  });
  afterAll(() => prisma.$disconnect());
  it.each([1, 3, 50])('a press to %s clients', async (n) => {
    const row = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const { id } = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Push', type: 'strength', exercises: { create: row } } });
    await prisma.$executeRawUnsafe(`UPDATE "WorkoutPlan" SET "day_note" = 'Text.' WHERE "id" = '${id}'`);
    const client_ids = await Promise.all(Array.from({ length: n }, () => person(randomUUID(), K)));
    const settled = () => new Promise((done) => setTimeout(done, 200));
    await settled();
    seen.length = 0;
    const answer = await builder.assignPlanToSeveral(K, id, { client_ids, scheduled_for: '2027-01-18' });
    await settled();
    const from = (table: string) => seen.filter((q) => /^SELECT/.test(q) && q.includes(`FROM "public"."${table}"`)).length;
    const rows = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id } });
    process.stdout.write(`READS ${n} clients: all ${seen.length}, workout ${from('WorkoutPlan')}, exercises ${from('WorkoutPlanExercise')}, given ${answer.summary.assigned}, with note ${rows.filter((r) => r.client_note).length}\n`);
    expect(answer.summary.assigned).toBe(n);
  });
});
