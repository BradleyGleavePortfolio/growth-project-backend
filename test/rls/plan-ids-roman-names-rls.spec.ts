/**
 * LO round 1 on growth-project-backend#1351: Roman names the exercises of a plan the automatic builder drafted.
 *
 * The coach says yes to a draft whose words are also the words of the exercise catalog, filled as
 * scripts/seed-exercise-catalog.ts fills it. The client's Roman then reads the day, and the coach opens Roman's
 * suggestion for it. Both find a name by the catalog's id or word only, never by its source_ref, so a day saved with
 * `seed:` ids reads "Exercise", "Exercise", "Exercise" where the drafted words read the names.
 * All data is made up. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import type { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import { SEED_EXERCISES } from '../../src/exercise-library/seed-catalog';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../../src/prisma.service';
import { RomanAdjustService } from '../../src/roman-adjust/roman-adjust.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('plan-ids-roman-names-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const NAMES = ['Barbell Bench Press', 'Lat Pulldown', 'Plank'];
/** The catalog's word for a name, as scripts/seed-exercise-catalog.ts makes it. */
const wordOf = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');

(DB_URL ? describe : describe.skip)('LO-1351: Roman reads a plan the builder drafted', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const prisma = cast<PrismaService>(db);
  const builder = new WorkoutBuilderService(prisma);
  const svc = new CoachAIService(
    prisma,
    cast<CoachAIStateService>({ isReady: () => true }),
    cast<AnthropicAdapter>({}),
    cast<ClientContextService>({}),
    cast<MealPlansService>({}),
    builder,
  );
  const [coach, client] = [randomUUID(), randomUUID()];

  beforeAll(async () => {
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
    for (const row of SEED_EXERCISES.filter((r) => NAMES.includes(r.name))) {
      const meta = {
        name: row.name,
        category: 'x',
        primary_muscle: row.target,
        source_ref: row.id,
      };
      await db.exerciseCatalogItem.upsert({
        where: { slug: wordOf(row.name) },
        update: meta,
        create: { ...meta, slug: wordOf(row.name) },
      });
    }
    const draft = await db.aIDraft.create({
      data: {
        coachId: coach,
        clientId: client,
        type: 'WORKOUT_PROGRAM',
        inputContext: {},
        modelUsed: 'test',
        promptVersion: 'v5',
        generatedPayload: {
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
              exercises: NAMES.map((name, i) => ({
                exercise_external_id: wordOf(name),
                name,
                order: i + 1,
                sets: 3,
                reps_or_duration_seconds: 10,
                unit: 'reps',
              })),
            },
          ],
        },
        tokensIn: 0,
        tokensOut: 0,
        costCents: 0,
      },
    });
    await svc.approveDraft(coach, draft.id);
  });
  afterAll(() => db.$disconnect());

  it("the client's Roman reads each exercise of the day by name", async () => {
    const roman = new RomanClientContextService(
      prisma,
      new RomanConsultationIntakeSource(prisma),
      grantAllEgress(),
    );
    const { context } = await roman.build({ id: client, role: 'student' });
    const day = context.plan?.today_session ?? context.plan?.next_session;
    expect(day?.exercises.map((e) => e.name)).toEqual(NAMES);
  });

  it("Roman's suggestion for the day names each exercise to the coach", async () => {
    const day = await db.clientWorkoutAssignment.findFirstOrThrow({
      where: { client_id: client },
      include: { snapshot: true },
    });
    const rows = cast<Array<{ exercise_external_id: string; order: number; sets: number }>>(
      day.snapshot?.exercises_json,
    );
    await db.workoutAdjustmentProposal.create({
      data: {
        coach_id: coach,
        client_id: client,
        assignment_id: day.id,
        rule_key: 'made_up',
        rule_version: 1,
        severity: 'moderate',
        signals: [],
        proposed_change: {
          volume_pct: 33,
          sets_before: 9,
          sets_after: 6,
          exercises: rows.map((r) => ({
            order: r.order,
            exercise_external_id: r.exercise_external_id,
            sets_before: 3,
            sets_after: 2,
          })),
        },
        base_fingerprint: 'x',
        roman_text: 'Made up',
      },
    });
    const adjust = new RomanAdjustService(prisma, builder, grantAllEgress());
    const { proposals } = await adjust.listForCoach(coach);
    const [view] = proposals;
    expect(
      view.proposed_change.exercises.map((e) => view.exercise_names[e.exercise_external_id]),
    ).toEqual(NAMES);
  });
});
