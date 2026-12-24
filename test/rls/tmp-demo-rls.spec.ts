import { randomUUID } from 'crypto';
import { CoachService } from '../../src/coach/coach.service';
import { CoachService as MainService } from '../../src/coach/tmp-main';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

it('prints the answer before and after, and the reads', async () => {
  const datasources = { db: { url: liveTestDatabaseUrl() } };
  const prisma = new PrismaService({ datasources, log: [{ emit: 'event', level: 'query' }] });
  const sql: string[] = [];
  stub<{ $on: (e: string, f: (q: { query: string }) => void) => void }>(prisma).$on('query', (q) => sql.push(q.query));
  const audit = { write: async () => undefined };
  const scope = new SubCoachScopeService(prisma);
  const deps = [prisma, stub(audit), new ConsentService(prisma, stub(audit), scope), scope] as const;
  const services = { before: new MainService(...stub<[never, never]>(deps)), after: new CoachService(...stub<[never, never]>(deps)) };
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const quiet = { emit: () => undefined, invalidateForUser: () => undefined };
  const workouts = new WorkoutService(prisma, stub(quiet), stub(quiet));
  const [sam, jordan, riley] = [randomUUID(), randomUUID(), randomUUID()];
  for (const [id, name, role, coach_id] of [[sam, 'Sam', 'coach', null], [jordan, 'Jordan', 'student', sam], [riley, 'Riley', 'student', sam]] as const)
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name, role, coach_id } });
  const squat = { exercise_external_id: 'squat', order: 0, sets: 3, reps_or_duration_seconds: 8 };
  const { id: plan } = await prisma.workoutPlan.create({ data: { coach_id: sam, name: 'Lower A', type: 'strength', exercises: { create: squat } } });
  const days: string[] = [];
  for (let d = 0; d < 56; d += 1)
    if ([0, 2, 4].includes(d % 7)) days.push((await builder.assignPlan(sam, plan, { client_id: jordan, scheduled_for: new Date(Date.UTC(2026, 11, 21 + d)).toISOString() })).id);
  const log = (who: string, date: string, more: object) =>
    workouts.createWorkout(who, stub({ date, workout_name: 'Lower A', workout_type: 'strength', exercises: [{ exercise_name: 'Squat', muscle_group: 'legs', sets_completed: 3, reps_per_set: [8, 8, 8], weight_per_set: [185, 185, 185], ...more }] }));
  for (const [i, [rpe, note]] of ([[6, 'Moved well.'], [9, 'Left knee felt tight on the last set.'], [7, 'Short on time.']] as const).entries()) {
    await log(jordan, `2026-12-2${1 + 2 * i}`, { plan_assignment_id: days[i], plan_order: 0 });
    await builder.completeAssignment(jordan, days[i], { idempotency_key: days[i], post_rpe: rpe, post_notes: note });
  }
  await log(riley, '2026-12-21', {});
  const out: string[] = [`DEMO planned days ${days.length}`];
  for (const [client, name] of [[jordan, 'jordan'], [riley, 'riley']] as const)
    for (const when of ['before', 'after'] as const) {
      sql.length = 0;
      const t = Date.now();
      const a = stub<{ recent_workouts: Array<Record<string, unknown>>; recent_assignments: Array<Record<string, unknown>> }>(await services[when].getClientSummary(sam, client, undefined, 'coach'));
      const ms = Date.now() - t;
      out.push(`DEMO ${name} ${when}: ${sql.length} statements, ${sql.filter((q) => q.includes('"ClientWorkoutAssignment"') && /^SELECT/.test(q)).length} on the planned days, ${ms} ms`);
      for (const w of a.recent_workouts) out.push(`DEMO ${name} ${when} ${JSON.stringify(w)}`);
      out.push(`DEMO ${name} ${when} recent_assignments ${a.recent_assignments.length}, finished ${a.recent_assignments.filter((x) => x.completed_at).length}`);
      out.push(`DEMO ${name} ${when} keys ${Object.keys(a).join(',')}`);
      if (when === 'after') out.push(`DEMO last read ${sql.filter((q) => q.includes('"ClientWorkoutAssignment"')).slice(-1)[0]}`);
    }
  process.stdout.write(`\n${out.join('\n')}\n`);
  await prisma.$disconnect();
});
