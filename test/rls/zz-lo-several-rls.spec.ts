/** LO seat: the note through POST /assignments/several, on the merge with #1389 only. Throwaway: never merged. */
import { randomUUID } from 'crypto';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const merged = 'assignPlanToSeveral' in WorkoutBuilderService.prototype;
describe('LO several', () => {
  const prisma = new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl() } } } as any);
  const builder: any = new WorkoutBuilderService(prisma, undefined, new SubCoachScopeService(prisma));
  afterAll(() => prisma.$disconnect());
  it('several clients picked by hand, and one alone, each have the note of that moment', async () => {
    if (!merged) return;
    const K = randomUUID();
    const person = async (coach_id: string | null, id: string = randomUUID()) => {
      const role = id === K ? 'coach' : 'student';
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name: 'P', role, coach_id } as any,
      });
      return id;
    };
    await person(null, K);
    const { id } = await builder.createPlan(K, { name: 'A', type: 'strength' });
    await prisma.workoutPlan.update({ where: { id }, data: { day_note: 'Move the bar fast.' } as any });
    const client_ids = [await person(K), await person(K), await person(K)];
    const { summary } = await builder.assignPlanToSeveral(K, id, {
      client_ids,
      scheduled_for: '2027-01-18T12:00:00.000Z',
    });
    const alone = await person(K);
    await builder.assignPlan(K, id, { client_id: alone, scheduled_for: '2027-01-18T12:00:00.000Z' });
    const rows = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: id } });
    process.stdout.write(`LO-RESULT ${JSON.stringify({ name: 'several', value: [summary, rows.map((r) => r.client_note)] })}\n`);
    expect(rows.map((r) => r.client_note)).toEqual(Array(4).fill('Move the bar fast.'));
  });
});
