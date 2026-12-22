/**
 * LS round 1 on growth-project-backend#1351, B1: what Roman and the coach read of a plan after the yes.
 *
 * The exercise catalog table holds our rows with a slug and `source_ref` ("seed:push-001"), as
 * scripts/seed-exercise-catalog.ts writes them. A drafted "barbell-bench-press" is found there by its slug. Once the
 * plan holds "seed:push-001" two readers ask for an id or a slug only, so the name is gone.
 *
 * Green with the drafted words saved (main), red at 08cc97ae. All data is made up.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import type { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import type { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import { PrismaService } from '../../src/prisma.service';
import { RomanAdjustService } from '../../src/roman-adjust/roman-adjust.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('btest-ls-1351-r1: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const LIFTS = [
  ['barbell-bench-press', 'Barbell Bench Press', 'seed:push-001'],
  ['lat-pulldown', 'Lat Pulldown', 'seed:pull-002'],
  ['leg-press', 'Leg Press', 'seed:legs-004'],
] as const;
const NAMES = LIFTS.map(([, name]) => name);

(DB_URL ? describe : describe.skip)(
  'LS-1351 B1: a plan keeps its exercise names after the yes',
  () => {
    const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    const builder = new WorkoutBuilderService(prisma);
    const egress = fakeOf<AiEgressService>({
      consentedCoaches: async (ids: Iterable<string>) => new Set(ids),
      consentedClients: async (ids: Iterable<string>) => new Set(ids),
    });
    const svc = new CoachAIService(
      prisma,
      fakeOf<CoachAIStateService>({ isReady: () => true }),
      fakeOf<AnthropicAdapter>({}),
      fakeOf<ClientContextService>({}),
      fakeOf<MealPlansService>({}),
      builder,
    );
    const [coach, client] = [randomUUID(), randomUUID()];

    beforeAll(async () => {
      for (const [slug, name, source_ref] of LIFTS) {
        await prisma.exerciseCatalogItem.upsert({
          where: { slug },
          update: { name, source_ref },
          create: { slug, name, source_ref, category: 'push', primary_muscle: 'chest' },
        });
      }
      for (const [id, role, coach_id] of [
        [coach, 'coach', null],
        [client, 'student', coach],
      ] as const) {
        await prisma.user.create({
          data: {
            id,
            supabase_id: id,
            email: `${id}@example.test`,
            name: 'Made up',
            role,
            coach_id,
          },
        });
      }
      const generatedPayload: Prisma.InputJsonValue = {
        summary: 'Made up block',
        weeks: 1,
        days_per_week: 1,
        coach_notes: '',
        days: [
          {
            week: 1,
            day: 1,
            name: 'Day 1',
            type: 'strength',
            exercises: LIFTS.map(([exercise_external_id, name], i) => ({
              exercise_external_id,
              name,
              order: i + 1,
              sets: 3,
              reps_or_duration_seconds: 10,
              unit: 'reps',
            })),
          },
        ],
      };
      const draft = await prisma.aIDraft.create({
        data: {
          coachId: coach,
          clientId: client,
          type: 'WORKOUT_PROGRAM',
          inputContext: {},
          modelUsed: 'test',
          promptVersion: 'v5',
          generatedPayload,
          tokensIn: 0,
          tokensOut: 0,
          costCents: 0,
        },
      });
      await svc.approveDraft(coach, draft.id);
    });
    afterAll(() => prisma.$disconnect());

    it('Roman knows the exercises of the next workout by name', async () => {
      const roman = new RomanClientContextService(
        prisma,
        new RomanConsultationIntakeSource(prisma),
        egress,
      );
      const { context } = await roman.buildFresh({ id: client, role: 'student' });
      expect(context.plan?.next_session?.exercises.map((e) => e.name)).toEqual(NAMES);
    });

    it("the coach reads the names on Roman's proposed change", async () => {
      const assignment = await prisma.clientWorkoutAssignment.findFirstOrThrow({
        where: { client_id: client },
      });
      const exercises = await prisma.workoutPlanExercise.findMany({
        where: { workout_plan_id: assignment.workout_plan_id },
        orderBy: { order: 'asc' },
        select: { order: true, exercise_external_id: true },
      });
      const change = {
        volume_pct: 20,
        sets_before: 9,
        sets_after: 7,
        exercises: exercises.map((e, i) => ({
          order: e.order,
          exercise_external_id: e.exercise_external_id,
          sets_before: 3,
          sets_after: i === 0 ? 3 : 2,
        })),
      };
      await prisma.workoutAdjustmentProposal.create({
        data: {
          coach_id: coach,
          client_id: client,
          assignment_id: assignment.id,
          rule_key: 'made-up',
          rule_version: 1,
          severity: 'moderate',
          signals: [],
          proposed_change: change,
          base_fingerprint: 'x',
          roman_text: 'Made up',
        },
      });
      const { proposals } = await new RomanAdjustService(prisma, builder, egress).listForCoach(
        coach,
      );
      const [card] = proposals;
      expect(change.exercises.map((e) => card.exercise_names[e.exercise_external_id])).toEqual(
        NAMES,
      );
    });
  },
);
