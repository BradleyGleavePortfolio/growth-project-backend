/**
 * AI-LONG-ANSWER-BE: a coach says yes to the longest program the model is asked for, over a real database.
 *
 * 8 weeks of 7 days with 5 exercises each, stored as the generator stores it. The real services approve it, and all 56 days are
 * on the client's calendar. The case prints how long that took. All data is made up.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { type Prisma, PrismaClient } from '@prisma/client';
import type { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import {
  PROGRAM_TRAINING_DAYS_MAX,
  WorkoutProgramPrompt,
} from '../../src/ai/prompts/workout-program.prompt';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../../src/prisma.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'ai-long-program-approve-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

const EXERCISES = [
  ['barbell-back-squat', 'Barbell Back Squat'],
  ['dumbbell-row', 'Dumbbell Row'],
  ['lat-pulldown', 'Lat Pulldown'],
  ['leg-press', 'Leg Press'],
  ['plank', 'Plank'],
] as const;
const PROGRAM = WorkoutProgramPrompt.validate({
  summary: 'A block that builds strength.',
  weeks: 8,
  days_per_week: 7,
  coach_notes: 'Add weight when every set is done.',
  days: Array.from({ length: 56 }, (_, i) => ({
    week: Math.floor(i / 7) + 1,
    day: (i % 7) + 1,
    name: `Day ${(i % 7) + 1}`,
    type: 'strength',
    duration_estimate_minutes: 60,
    exercises: EXERCISES.map(([exercise_external_id, name], j) => ({
      exercise_external_id,
      name,
      order: j + 1,
      sets: 4,
      reps_or_duration_seconds: 8,
      unit: 'reps',
      rest_seconds: 120,
      notes: 'Stay tall',
    })),
  })),
});

(DB_URL ? describe : describe.skip)('AI-LONG-ANSWER-BE: the longest program that goes', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  afterAll(() => db.$disconnect());

  it('56 days of 5 exercises are approved and stand on the calendar', async () => {
    expect(PROGRAM.days).toHaveLength(PROGRAM_TRAINING_DAYS_MAX);
    const prisma = cast<PrismaService>(db);
    const workouts = new WorkoutBuilderService(prisma);
    const svc = new CoachAIService(
      prisma,
      cast<CoachAIStateService>({ isReady: () => true }),
      cast<AnthropicAdapter>({}),
      cast<ClientContextService>({}),
      cast<MealPlansService>({}),
      workouts,
    );
    const [coach, client] = [randomUUID(), randomUUID()];
    for (const [id, role, coach_id] of [
      [coach, 'coach', null],
      [client, 'student', coach],
    ] as const) {
      await db.user.create({
        data: {
          id,
          supabase_id: randomUUID(),
          email: `${id}@example.test`,
          name: 'Made up',
          role,
          coach_id,
        },
      });
    }
    const draft = await db.aIDraft.create({
      data: {
        coachId: coach,
        clientId: client,
        type: 'WORKOUT_PROGRAM',
        status: 'DRAFT',
        inputContext: {},
        generatedPayload: cast<Prisma.InputJsonValue>(PROGRAM),
        modelUsed: 'test',
        promptVersion: WorkoutProgramPrompt.version,
        tokensIn: 0,
        tokensOut: 0,
        costCents: 0,
      },
    });

    // The one transaction that writes the calendar has 30 seconds; everything before it has no limit of its own.
    let calendarMs = 0;
    const write = workouts.writePlanAssignmentsInTx.bind(workouts);
    jest.spyOn(workouts, 'writePlanAssignmentsInTx').mockImplementation(async (...args) => {
      const from = Date.now();
      const rows = await write(...args);
      calendarMs = Date.now() - from;
      return rows;
    });
    const from = Date.now();
    const done = await svc.approveDraft(coach, draft.id);
    const approveMs = Date.now() - from;
    process.stdout.write(
      `AI-LONG-ANSWER-BE approve of 56 days: ${approveMs} ms, of them ${calendarMs} ms in the calendar's transaction\n`,
    );

    expect(done).toMatchObject({ status: 'APPROVED', assigned_count: 56 });
    const calendar = await db.clientWorkoutAssignment.findMany({ where: { client_id: client } });
    expect(new Set(calendar.map((a) => String(a.scheduled_for))).size).toBe(56);
    expect(
      await db.workoutPlanExercise.count({ where: { workout_plan: { coach_id: coach } } }),
    ).toBe(280);
    expect(approveMs).toBeLessThan(10_000);
  }, 60_000);
});
