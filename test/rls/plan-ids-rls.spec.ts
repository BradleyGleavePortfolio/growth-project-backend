/**
 * PLAN-IDS-BE: a coach says yes to a drafted plan, over a real database.
 *
 * Three drafted days with a known word, a word with a known name, an unknown word, a list id and a weighted row. The
 * real services approve the draft, then the client reads the plan and logs a workout from it, and the coach opens the
 * plan. Then Roman reads the plan: for the client, on the coach's suggestion card and in the coach's playbook. The
 * catalog table holds four of the exercises, as scripts/seed-exercise-catalog.ts writes them; the others are only in
 * our list. Only the sign-in is left out: it is not what changes. All data is made up.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import type { ConfigService } from '@nestjs/config';
import { PrismaClient } from '@prisma/client';
import type { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import type { CoachAIBudgetService } from '../../src/ai-credits/coach-ai-budget.service';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import { ExerciseLibraryService } from '../../src/exercise-library/exercise-library.service';
import { SEED_EXERCISES } from '../../src/exercise-library/seed-catalog';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import { RomanAdjustService } from '../../src/roman-adjust/roman-adjust.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanConsultationIntakeSource } from '../../src/roman/context/roman-consultation.source';
import { PlaybookSignalsService } from '../../src/roman/playbook/playbook-signals.service';
import { PlaybookSourceCollector } from '../../src/roman/playbook/playbook-sources';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('plan-ids-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const idOf = (name: string): string => SEED_EXERCISES.find((r) => r.name === name)?.id ?? '';
const row = (exercise_external_id: string, name: string, order: number, over: object = {}) => ({
  exercise_external_id,
  name,
  order,
  sets: 3,
  reps_or_duration_seconds: 10,
  unit: 'reps',
  weight_lbs: null,
  rest_seconds: 60,
  superset_group_id: null,
  notes: null,
  ...over,
});
const day = (n: number, exercises: object[]) => ({
  week: 1,
  day: n,
  name: `Day ${n}`,
  type: 'strength',
  exercises,
});
/** Exercises of the catalog table: a drafted word that is also the word of a row there. */
const IN_TABLE = [
  ['barbell-bench-press', 'Barbell Bench Press'],
  ['lat-pulldown', 'Lat Pulldown'],
  ['leg-press', 'Leg Press'],
  ['plank', 'Plank'],
] as const;
const PAYLOAD = {
  summary: 'Made up block',
  weeks: 1,
  days_per_week: 3,
  coach_notes: '',
  days: [
    day(1, [
      row('barbell-back-squat', 'Barbell Back Squat', 1),
      row('dumbbell-bicep-curl', 'Dumbbell Curl', 2),
      ...IN_TABLE.map(([word, name], i) => row(word, name, i + 3)),
    ]),
    day(2, [row('sled-drag-march', 'Sled Drag March', 1), row('seed:pull-002', 'Lat Pulldown', 2)]),
    day(3, [row('dip-with-belt', 'Weighted Dip', 1, { weight_lbs: 45, notes: 'Slow down' })]),
  ],
};
/** What each day must hold: the saved id, and the name the client then reads (null: the words of the id). */
const WANT = [
  [
    [idOf('Back Squat'), 'Back Squat'],
    [idOf('Dumbbell Curl'), 'Dumbbell Curl'],
    ...IN_TABLE.map(([, name]) => [idOf(name), name]),
  ],
  [
    ['sled-drag-march', null],
    ['seed:pull-002', 'Lat Pulldown'],
  ],
  [[idOf('Weighted Dip'), 'Weighted Dip']],
];

(DB_URL ? describe : describe.skip)('PLAN-IDS-BE: from the yes to the logged set', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const prisma = cast<PrismaService>(db);
  const builder = new WorkoutBuilderService(prisma);
  const workouts = new WorkoutService(
    prisma,
    cast<PtmService>({ emit: jest.fn() }),
    cast<ClientAIContextService>({ invalidateForUser: jest.fn() }),
  );
  const list = new ExerciseLibraryService(cast<ConfigService>({ get: () => undefined }));
  const svc = new CoachAIService(
    prisma,
    cast<CoachAIStateService>({ isReady: () => true }),
    cast<AnthropicAdapter>({}),
    cast<ClientContextService>({}),
    cast<MealPlansService>({}),
    builder,
  );
  const [coach, other, client] = [randomUUID(), randomUUID(), randomUUID()];
  type Shown = {
    id: string;
    workout_plan: { id: string };
    exercises: Array<{ exercise_external_id: string; order: number } & Record<string, unknown>>;
  };
  let shown: Shown[] = [];
  const nameOf = (id: string) =>
    list.getExerciseById(id).then(
      (e) => e.name,
      () => null,
    );

  beforeAll(async () => {
    for (const [id, role, coach_id] of [
      [coach, 'coach', null],
      [other, 'coach', null],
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
    for (const [slug, name] of IN_TABLE) {
      const source_ref = idOf(name);
      await db.exerciseCatalogItem.upsert({
        where: { slug },
        update: { name, source_ref },
        create: { slug, name, source_ref, category: 'made up', primary_muscle: 'made up' },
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
        generatedPayload: PAYLOAD,
        tokensIn: 0,
        tokensOut: 0,
        costCents: 0,
      },
    });
    await svc.approveDraft(coach, draft.id);
    shown = cast<Shown[]>((await builder.listMyAssignments(client)).items);
  });
  afterAll(async () => {
    await db.exerciseCatalogItem.deleteMany({ where: { category: 'made up' } });
    await db.$disconnect();
  });

  it('the client reads our row on every exercise the list knows, and the drafted word on the other', async () => {
    const read = await Promise.all(
      shown.map((a) =>
        Promise.all(
          a.exercises.map(async (e) => [
            e.exercise_external_id,
            await nameOf(e.exercise_external_id),
          ]),
        ),
      ),
    );
    expect(read).toEqual(WANT);
    expect(shown[2].exercises[0]).toMatchObject({
      sets: 3,
      reps_or_duration_seconds: 10,
      weight_lbs: 45,
      rest_seconds: 60,
      notes: 'Slow down',
      unit: 'reps',
    });
  });

  it('the coach opens the same rows, the saved revision holds them too, and another coach opens none', async () => {
    for (const [i, a] of shown.entries()) {
      const ids = WANT[i].map(([id]) => id);
      const plan = await builder.getPlan(coach, a.workout_plan.id);
      expect(plan.exercises.map((e) => e.exercise_external_id)).toEqual(ids);
      const head = await db.workoutPlanRevision.findUniqueOrThrow({
        where: { id: plan.head_revision_id ?? '' },
      });
      const frozen = cast<Shown['exercises']>(head.exercises_json);
      expect(frozen.map((e) => e.exercise_external_id)).toEqual(ids);
      await expect(builder.getPlan(other, a.workout_plan.id)).rejects.toThrow('Forbidden');
    }
  });

  it('a workout logged from the plan is in the history of the row the list offers', async () => {
    const [first] = shown;
    const curl = first.exercises[1];
    await workouts.createWorkout(client, {
      date: '2026-12-22',
      workout_name: 'Day 1',
      workout_type: 'strength',
      duration_minutes: 30,
      exercises: [
        {
          exercise_name: (await nameOf(curl.exercise_external_id)) ?? 'Dumbbell Bicep Curl',
          muscle_group: 'arms',
          sets_completed: 1,
          reps_per_set: [10],
          weight_per_set: [25],
          exercise_external_id: curl.exercise_external_id,
          plan_assignment_id: first.id,
          plan_order: curl.order,
        },
      ],
    });
    const history = await workouts.getExerciseHistory(client, {
      exercise_id: idOf('Dumbbell Curl'),
    });
    expect(history.sessions).toHaveLength(1);
    expect(history.best?.top_set).toMatchObject({ weight_lbs: 25, reps: 10, unit: 'reps' });
  });

  it("the client's Roman reads each exercise of the next workout by name", async () => {
    const intake = new RomanConsultationIntakeSource(prisma);
    const roman = new RomanClientContextService(prisma, intake, grantAllEgress());
    const { context } = await roman.buildFresh({ id: client, role: 'student' });
    const day = context.plan?.today_session ?? context.plan?.next_session;
    expect(day?.exercises.map((e) => e.name)).toEqual(WANT[0].map(([, name]) => name));
  });

  it('ROMAN-DAY-BE: a day read from the live plan has its true count, and a workout left out is passed over', async () => {
    const pupil = randomUUID();
    const who = { supabase_id: randomUUID(), email: `${pupil}@example.test`, name: 'Made up' };
    await db.user.create({ data: { id: pupil, ...who, role: 'student', coach_id: coach } });
    const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);
    // No frozen copy. The rows the coach took out stand first in the order of the plan.
    const plan = async (count: number, archived: number, at: Date, skipped_at: Date | null) => {
      const rows = Array.from({ length: archived + count }, (_, order) => ({
        ...{ exercise_external_id: idOf('Back Squat'), order, sets: order },
        ...{ reps_or_duration_seconds: 10, archived_at: order < archived ? new Date() : null },
      }));
      const data = {
        name: `Live ${count}`,
        type: 'strength' as const,
        exercises: { create: rows },
      };
      const { id } = await db.workoutPlan.create({ data: { coach_id: coach, ...data } });
      const day = { workout_plan_id: id, client_id: pupil, assigned_by_coach_id: coach };
      await db.clientWorkoutAssignment.create({ data: { ...day, scheduled_for: at, skipped_at } });
    };
    await plan(5, 0, inDays(2), new Date());
    await plan(30, 3, inDays(4), null);
    const intake = new RomanConsultationIntakeSource(prisma);
    const roman = new RomanClientContextService(prisma, intake, grantAllEgress());
    const { context } = await roman.buildFresh({ id: pupil, role: 'student' });
    expect(context.plan?.next_session).toMatchObject({ name: 'Live 30', exercise_count: 30 });
    const sets = Array.from({ length: 24 }, (_, i) => i + 3);
    expect(context.plan?.next_session?.exercises.map((e) => e.sets)).toEqual(sets);
  });

  it("Roman's suggestion for a day names each exercise to the coach; one our list does not know has no name", async () => {
    for (const [i, a] of shown.entries()) {
      const exercises = a.exercises.map((e) => ({
        order: e.order,
        exercise_external_id: e.exercise_external_id,
        sets_before: 3,
        sets_after: 2,
      }));
      const proposal = await db.workoutAdjustmentProposal.create({
        data: {
          coach_id: coach,
          client_id: client,
          assignment_id: a.id,
          rule_key: 'made_up',
          rule_version: 1,
          severity: 'moderate',
          signals: [],
          proposed_change: { volume_pct: 33, sets_before: 9, sets_after: 6, exercises },
          base_fingerprint: 'x',
          roman_text: 'Made up',
        },
      });
      const cards = await new RomanAdjustService(prisma, builder, grantAllEgress()).listForCoach(
        coach,
      );
      const card = cards.proposals.find((p) => p.id === proposal.id);
      expect(card?.exercise_names).toEqual(Object.fromEntries(WANT[i].filter(([, name]) => name)));
    }
  });

  it("the coach's playbook names each exercise of the plans; one our list does not know is left out", async () => {
    const budget = cast<CoachAIBudgetService>({ resolveHeadCoachId: async (id: string) => id });
    const signals = new PlaybookSignalsService(prisma, budget);
    const sources = new PlaybookSourceCollector(prisma, budget, grantAllEgress(), signals);
    const read = await sources.collect(coach);
    const plans = read.items.filter((i) => i.kind === 'program').map((i) => i.text);
    const names = WANT.map((day) => day.flatMap(([, name]) => name ?? []));
    for (const day of names)
      expect(plans).toContainEqual(expect.stringMatching(`: ${day.join(', ')}$`));
  });
});
