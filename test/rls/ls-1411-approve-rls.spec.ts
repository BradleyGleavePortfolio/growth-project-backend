/** LS round 1 on AI-LONG-ANSWER-BE: the longest program that goes, from the model's answer to the client's calendar, over a real database. */
import { randomUUID } from 'crypto';
import { connect, createServer, type AddressInfo, type Server } from 'node:net';
import type { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { createAnthropicClient } from '../../src/ai-egress/provider-clients';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../../src/prisma.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');

const program = (weeks: number, perWeek: number, rows: number) =>
  JSON.stringify({
    summary: 'A block that builds strength.',
    weeks,
    days_per_week: perWeek,
    days: Array.from({ length: weeks * perWeek }, (_, i) => ({
      week: Math.floor(i / perWeek) + 1,
      day: (i % perWeek) + 1,
      name: 'Lower A',
      type: 'strength',
      duration_estimate_minutes: 60,
      exercises: Array.from({ length: rows }, (_r, j) => ({
        exercise_external_id: ['barbell-back-squat', 'dumbbell-row', 'lat-pulldown', 'leg-press', 'plank'][j % 5],
        name: ['Barbell Back Squat', 'Dumbbell Row', 'Lat Pulldown', 'Leg Press', 'Plank'][j % 5],
        order: j + 1, sets: 4, reps_or_duration_seconds: 8, unit: 'reps', weight_lbs: null, rest_seconds: 120, superset_group_id: null, notes: 'Stay tall',
      })),
    })),
    coach_notes: 'Add weight when every set is done.',
  });

/** Stands between the services and the database and holds every packet to it for `ms`. */
async function slowRoad(url: string, ms: number): Promise<{ url: string; server: Server }> {
  const to = new URL(url);
  const server = createServer((a) => {
    a.setNoDelay(true);
    const b = connect({ host: to.hostname, port: Number(to.port || 5432) });
    b.setNoDelay(true);
    a.on('data', (d) => (ms ? setTimeout(() => b.write(d), ms) : b.write(d)));
    b.on('data', (d) => a.write(d));
    for (const [x, y] of [[a, b], [b, a]] as const) {
      x.on('error', () => y.destroy());
      x.on('close', () => setTimeout(() => y.destroy(), ms + 5));
    }
  });
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
  to.hostname = '127.0.0.1';
  to.port = String((server.address() as AddressInfo).port);
  return { url: to.toString(), server };
}

(DB_URL ? describe : describe.skip)('the longest program that goes', () => {
  it.each([
    [0, 8, 7],
    [5, 8, 7],
    [10, 8, 7],
    [15, 8, 7],
    [15, 4, 4],
  ])('%i ms to the database, %i weeks of %i days: generated, approved, on the calendar', async (ms, weeks, perWeek) => {
    const road = await slowRoad(DB_URL as string, ms);
    const db = new PrismaClient({ datasources: { db: { url: road.url } }, log: [{ emit: 'event', level: 'query' }] });
    let statements = 0;
    (db as unknown as { $on: (e: string, f: () => void) => void }).$on('query', () => (statements += 1));
    const prisma = cast<PrismaService>(db);
    const answer = program(weeks, perWeek, 5);
    let calls = 0;
    const transport = (async (_u: unknown, init?: { body?: unknown }) => {
      calls += 1;
      const { model } = JSON.parse(String(init?.body)) as { model: string };
      return new Response(
        JSON.stringify({ id: 'm', type: 'message', role: 'assistant', model, content: [{ type: 'text', text: answer }], stop_reason: 'end_turn', stop_sequence: null, usage: { input_tokens: 5_000, output_tokens: Math.ceil(answer.length / 4) } }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      );
    }) as typeof fetch;
    const svc = new CoachAIService(
      prisma,
      cast<CoachAIStateService>({ isReady: () => true }),
      new AnthropicAdapter(cast<ConfigService>({ get: () => undefined }), prisma, grantAllEgress(), createAnthropicClient('test-key', { fetch: transport })),
      cast<ClientContextService>({
        build: async () => ({ identity: {}, profile: { injuries: [], workout_experience: 'intermediate' }, prescribed: { calories: null, protein_g: null }, recent_workout_assignments: [], recent_check_ins: [], weight_trend_90d: [], today: {}, food_log_totals_last_7d: {}, coach: { has_coach: true } }),
      }),
      cast<MealPlansService>({}),
      new WorkoutBuilderService(prisma),
    );
    const [coach, client] = [randomUUID(), randomUUID()];
    for (const [id, role, coach_id] of [[coach, 'coach', null], [client, 'student', coach]] as const)
      await db.user.create({ data: { id, supabase_id: randomUUID(), email: `${id}@example.test`, name: 'Made up', role, coach_id } });

    const out: Record<string, unknown> = { ms, size: `${weeks}x${perWeek}`, answer: answer.length };
    try {
      const { draftId } = await svc.generateWorkoutProgram(coach, { clientId: client, weeks, daysPerWeek: perWeek });
      out.calls = calls;
      const builder = (svc as unknown as { workouts: WorkoutBuilderService }).workouts;
      const real = builder.writePlanAssignmentsInTx.bind(builder);
      builder.writePlanAssignmentsInTx = async (...a: Parameters<typeof real>) => {
        const [t, n] = [Date.now(), statements];
        try {
          return await real(...a);
        } finally {
          out.calendarMs = Date.now() - t;
          out.calendarStatements = statements - n;
        }
      };
      const [t, n] = [Date.now(), statements];
      try {
        const done = await svc.approveDraft(coach, draftId);
        out.assigned = (done as unknown as { assigned_count: number }).assigned_count;
      } catch (e) {
        out.error = String((e as { code?: string }).code ?? '') + ' ' + String((e as Error).message).split('\n').pop()?.slice(0, 200);
      }
      out.approveMs = Date.now() - t;
      out.approveStatements = statements - n;
      out.onCalendar = await db.clientWorkoutAssignment.count({ where: { client_id: client } });
      out.plansInLibrary = await db.workoutPlan.count({ where: { coach_id: coach } });
      out.draftStatus = (await db.aIDraft.findUniqueOrThrow({ where: { id: draftId } })).status;
    } finally {
      process.stdout.write(`LS1411 DB: ${JSON.stringify(out)}\n`);
      await db.$disconnect();
      road.server.close();
    }
    expect(out.onCalendar).toBe(weeks * perWeek);
  }, 180_000);
});
