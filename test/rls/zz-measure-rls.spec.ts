import { randomUUID } from 'crypto';
import { CoachService } from '../../src/coach/coach.service';
import { CoachService as Before } from '../../src/coach/zz-before.service';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

it('measures', async () => {
  const prisma = new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl() } } });
  const audit = { write: async () => undefined };
  const scope = new SubCoachScopeService(prisma);
  const make = (C: typeof CoachService) =>
    new C(prisma, stub(audit), new ConsentService(prisma, stub(audit), scope), scope);
  const [now, before] = [make(CoachService), make(stub<typeof CoachService>(Before))];
  const K = randomUUID();
  const person = (id: string, coach_id: string | null) => ({
    ...{ id, supabase_id: id, email: `${id}@example.test`, name: 'P', coach_id },
    role: coach_id ? ('student' as const) : ('coach' as const),
  });
  await prisma.user.create({ data: person(K, null) });
  const clients = Array.from({ length: 60 }, () => randomUUID());
  await prisma.user.createMany({ data: clients.map((id) => person(id, K)) });
  const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'L', type: 'strength' } });
  const at = (i: number) => new Date(Date.now() - (i % 88) * 86_400_000);
  for (const [c, client_id] of clients.entries()) {
    const count = c === 0 ? 20 : 8;
    const rows = Array.from({ length: count }, (_, i) => ({
      ...{ exercise_external_id: `seed:legs-0${10 + i}`, order: i + 1, sets: 3, unit: 'reps' },
      ...{ reps_or_duration_seconds: 8, weight_lbs: 50, rest_seconds: 90, superset_group_id: null },
      ...{ notes: 'Slow on the way down, two seconds at the bottom.', alternative_external_ids: ['seed:legs-001'] },
    }));
    const payload = {
      exercises: rows.map((r) => ({
        ...{ exerciseName: 'Back Squat', workoutPlanExerciseId: randomUUID(), plan_order: r.order, asked_sets: 3 },
        sets: [1, 2, 3].map((set_index) => ({ set_index, status: 'completed', actual_reps: 8, actual_weight_lbs: 50 })),
      })),
    };
    const days = Array.from({ length: 100 }, (_, i) => ({ id: randomUUID(), w: randomUUID(), i }));
    await prisma.clientWorkoutAssignment.createMany({
      data: days.map((d) => ({
        ...{ id: d.id, client_id, workout_plan_id: plan.id, assigned_by_coach_id: K },
        ...{ scheduled_for: at(d.i), completed_at: at(d.i), completion_payload: payload },
      })),
    });
    await prisma.clientWorkoutAssignmentSnapshot.createMany({
      data: days.map((d) => ({
        ...{ assignment_id: d.id, plan_name: 'L', plan_type: 'strength' as const },
        ...{ exercises_json: rows, source_plan_id: plan.id, source_version: 1 },
      })),
    });
    await prisma.workoutSession.createMany({
      data: days.map((d) => ({
        ...{ id: d.w, user_id: client_id, date: at(d.i), workout_name: 'L' },
        workout_type: stub<'strength'>('strength'),
      })),
    });
    await prisma.exerciseSet.createMany({
      data: days.flatMap((d) =>
        rows.slice(0, count - 1).map((r) => ({
          ...{ workout_id: d.w, exercise_name: 'Back Squat', muscle_group: 'legs' as const },
          ...{ sets_completed: 3, reps_per_set: [8, 8, 8], weight_per_set: [50, 50, 50] },
          ...{ plan_assignment_id: d.id, plan_order: r.order, asked_sets: 3 },
        })),
      ),
    });
  }
  await prisma.$executeRawUnsafe('ANALYZE');
  const out: Record<string, unknown> = { sets: await prisma.exerciseSet.count() };
  const ms = async (run: () => Promise<unknown>) => {
    const t = performance.now();
    await run();
    return performance.now() - t;
  };
  for (const [name, A] of [['20 exercises', clients[0]], ['8 exercises', clients[1]]]) {
    const [b, n, sb, sn]: number[][] = [[], [], [], []];
    for (let i = 0; i < 60; i += 1) {
      b.push(await ms(() => before.getClientTimeline(K, A, 90, 'coach')));
      n.push(await ms(() => now.getClientTimeline(K, A, 90, 'coach')));
      sb.push(await ms(() => before.getClientSummary(K, A, undefined, 'coach')));
      sn.push(await ms(() => now.getClientSummary(K, A, undefined, 'coach')));
    }
    const all = [b, n, sb, sn].map((l) => l.slice(10).sort((x, y) => x - y));
    out[name] = {
      order: 'timeline before, now, summary before, now',
      median: all.map((l) => Math.round(l[25])),
      min: all.map((l) => Math.round(l[0])),
      p90: all.map((l) => Math.round(l[45])),
    };
  }
  console.log(`MEASURED ${JSON.stringify(out)}`);
  await prisma.$disconnect();
}, 900000);
