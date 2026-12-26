/**
 * PLAN-IDS-BE: a plan made by the automatic builder names its exercises by our own list.
 *
 * At approve of a WORKOUT_PROGRAM draft a row our list knows, by its id, by its name, or by an id written as words, is
 * saved with that row's own id. A row the list does not know is saved exactly as drafted. The plan row keeps no name,
 * so what is saved here is all the client's page, the safety checks and the history have to go by.
 */
import { CoachAIService } from '../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../src/ai/coach/coach-ai-state.service';
import type { AnthropicAdapter } from '../src/ai/adapters/anthropic.adapter';
import type { CoachAIBudgetService } from '../src/ai-credits/coach-ai-budget.service';
import type { ClientContextService } from '../src/ai/context/client-context.service';
import type { ClientContext } from '../src/ai/context/client-context.types';
import { coachStyleFromPlans } from '../src/ai/context/workout-context.service';
import {
  builderMayPick,
  contraindicatedAreas,
  INJURY_AREAS,
} from '../src/ai/gateway/workout-builder/training-safety.constants';
import { substituteFor } from '../src/ai/gateway/workout-builder/training-substitutions';
import { sumSetsByMuscle } from '../src/ai/gateway/workout-builder/week-limits';
import { LIBRARY } from '../src/ai/gateway/workout-builder/workout-builder-ai.service';
import { WorkoutProgramPrompt } from '../src/ai/prompts/workout-program.prompt';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';
import type { MealPlansService } from '../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../src/prisma.service';
import { PlaybookSignalsService } from '../src/roman/playbook/playbook-signals.service';
import type { UpsertExerciseRowDto } from '../src/workout-builder/workout-builder.dto';
import type { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { fakeOf } from './ai-egress/ai-egress.fakes';

const idOf = (name: string): string => {
  const row = SEED_EXERCISES.find((r) => r.name === name);
  if (!row) throw new Error(`${name} is not in the list`);
  return row.id;
};
/** The words the phone and the builder make of a name. */
const words = (name: string): string =>
  name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

type Drafted = { exercise_external_id: string; name?: unknown } & Record<string, unknown>;
const drafted = (
  exercise_external_id: string,
  name?: unknown,
  over: Record<string, unknown> = {},
): Drafted => ({
  exercise_external_id,
  ...(name === undefined ? {} : { name }),
  order: 1,
  sets: 3,
  reps_or_duration_seconds: 10,
  ...over,
});

/** Approves a draft of one day per list of rows, and gives back the rows each day's plan was saved with. */
async function approve(...days: Drafted[][]): Promise<UpsertExerciseRowDto[][]> {
  const draft = {
    id: 'd1',
    coachId: 'coach1',
    clientId: 'client1',
    type: 'WORKOUT_PROGRAM',
    status: 'DRAFT',
    approvedAsId: null,
    createdAt: new Date(),
    generatedPayload: {
      summary: 'Block',
      weeks: 1,
      days_per_week: days.length,
      days: days.map((exercises, i) => ({
        week: 1,
        day: i + 1,
        name: `Day ${i + 1}`,
        type: 'strength',
        exercises,
      })),
      coach_notes: '',
    },
  };
  const asDrafted = JSON.stringify(draft.generatedPayload);
  const db = {
    aIDraft: {
      findUnique: async () => draft,
      update: async ({ data }: { data: object }) => Object.assign(draft, data),
      updateMany: async ({ data }: { data: object }) => {
        Object.assign(draft, data);
        return { count: 1 };
      },
    },
    notificationPreferences: { findUnique: async () => null },
    coachProfile: { findUnique: async () => null },
    coachingSession: { findUnique: async () => null },
    user: { findUnique: async () => null },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => fn({ aIDraft: db.aIDraft }),
  };
  const saved: UpsertExerciseRowDto[][] = [];
  let plan = 0;
  const workouts = {
    assertCanAccessClient: async () => undefined,
    createPlan: async () => ({ id: `wp-${++plan}` }),
    setExercises: async (_coach: string, _plan: string, rows: UpsertExerciseRowDto[]) => {
      saved.push(rows);
      return [];
    },
    writePlanAssignmentsInTx: async (_tx: unknown, _c: string, _u: string, plans: object[]) =>
      plans.map((_p, i) => ({ id: `cwa-${i}` })),
    notifyProgramAssigned: () => undefined,
  };
  const svc = new CoachAIService(
    fakeOf<PrismaService>(db),
    fakeOf<CoachAIStateService>({ isReady: () => true }),
    fakeOf<AnthropicAdapter>({}),
    fakeOf<ClientContextService>({}),
    fakeOf<MealPlansService>({}),
    fakeOf<WorkoutBuilderService>(workouts),
  );
  await svc.approveDraft('coach1', 'd1');
  // The draft the coach said yes to stays as it was.
  expect(JSON.stringify(draft.generatedPayload)).toBe(asDrafted);
  return saved;
}
const savedId = async (id: string, name?: unknown) =>
  (await approve([drafted(id, name)]))[0][0].exercise_external_id;

describe('PLAN-IDS-BE: what an approved draft saves as the exercise', () => {
  it.each<[string, string, unknown, string]>([
    ['its id is a row', 'seed:legs-001', 'Back Squat', 'Back Squat'],
    ['its id is a row, whatever the name says', 'seed:legs-001', 'Leg Press', 'Back Squat'],
    ['only its name is known', 'dumbbell-bicep-curl', 'Dumbbell Curl', 'Dumbbell Curl'],
    ['another name of the row', 'cable-seated-row', 'Seated Row', 'Seated Cable Row'],
    ['a name typed by hand', 'machine-leg-press', 'leg  PRESS machine!', 'Leg Press'],
    ["a coach's typed apostrophe", 'child-s-pose', 'Child\u2019s Pose', "Child's Pose"],
    ['a word and a name of two rows: the name', 'barbell-row', 'Dumbbell Row', 'Dumbbell Row'],
    ['only its words are known', 'barbell-back-squat', 'Heavy squat of the day', 'Back Squat'],
    ['its words are known, no name', 'push-up', undefined, 'Push Up'],
    ['its words are known, an empty name', 'push-up', '', 'Push Up'],
    ['its words are known, a null name', 'push-up', null, 'Push Up'],
    ['its words are known, a name that is no text', 'push-up', 42, 'Push Up'],
  ])('%s: %s, %s', async (_why, id, name, row) => {
    expect(await savedId(id, name)).toBe(idOf(row));
  });

  it.each<[string, string, unknown]>([
    ['neither is known', 'sled-drag-march', 'Sled Drag March'],
    ['a name that only holds a row', 'cable-hammer-row-x', 'Cable Hammer Row X'],
    ['a name that only holds a row of two words', 'tempo-goblet-squat', 'Tempo Goblet Squat'],
    ['a name that is no text', 'sled-drag-march', ['Push Up']],
    ['no name', 'sled-drag-march', undefined],
    ['an old outside id', '0025', 'Some Old Exercise'],
    ['a list id that is no row', 'seed:legs-999', 'Unheard Of Lift'],
    ['a library id', '7b0c5d0e-3f55-4c62-9a35-0d5f8f1f0b11', 'Unheard Of Lift'],
  ])('stays as drafted, %s: %s', async (_why, id, name) => {
    expect(await savedId(id, name)).toBe(id);
  });

  it('every name of every row is saved as that row, from the words alone and from the name alone', async () => {
    const all = SEED_EXERCISES.flatMap((r) => [r.name, ...r.aliases].map((n) => [r.id, n]));
    const [byName] = await approve(all.map(([, n], order) => drafted('zz-unknown', n, { order })));
    expect(byName.map((r) => r.exercise_external_id)).toEqual(all.map(([id]) => id));
    // An apostrophe or a slash cuts a word in two, so those need the name.
    const plain = all.filter(([, n]) => !/['/]/.test(n));
    const [byWords] = await approve(
      plain.map(([, n], order) => drafted(words(n), undefined, { order })),
    );
    expect(byWords.map((r) => r.exercise_external_id)).toEqual(plain.map(([id]) => id));
  });

  it('nothing else of a row changes, on every day', async () => {
    const full = {
      order: 4,
      sets: 5,
      reps_or_duration_seconds: 45,
      unit: 'seconds',
      weight_lbs: 45,
      rest_seconds: 75,
      superset_group_id: 'a',
      notes: 'Slow down',
    };
    const [one, two] = await approve(
      [drafted('belt-dip', 'Weighted Dip', full), drafted('mystery-lift', 'Mystery Lift')],
      [drafted('bicep-curl-dumbbell', 'Bicep Curl', full)],
    );
    expect(one[0]).toEqual({ ...full, exercise_external_id: idOf('Weighted Dip') });
    expect(one[1].exercise_external_id).toBe('mystery-lift');
    expect(two).toEqual([{ ...full, exercise_external_id: idOf('Dumbbell Curl') }]);
  });
});

describe('PLAN-IDS-BE: what reads the saved id', () => {
  it('the injury check, the level check and the swap answer for a saved id as for the name in the draft', async () => {
    const [rows] = await approve(
      SEED_EXERCISES.map((r, order) => drafted(`x-${order}`, r.name, { order })),
    );
    const areas = INJURY_AREAS.filter((a) => a !== 'other');
    rows.forEach(({ exercise_external_id: id }, i) => {
      // The builder inside a workout knows a saved row by its id alone.
      const saved = { id, name: LIBRARY.get(id)?.name ?? '' };
      const draft = { id: `x-${i}`, name: SEED_EXERCISES[i].name };
      expect(contraindicatedAreas(saved, areas)).toEqual(contraindicatedAreas(draft, areas));
      for (const level of ['beginner', 'advanced'])
        expect(builderMayPick(saved, level)).toBe(builderMayPick(draft, level));
      expect(substituteFor(saved, ['knee'])).toEqual(substituteFor(draft, ['knee']));
    });
  });

  it('the week total and the coach style now count a row that was a bare word', async () => {
    const draft = [
      drafted('machine-leg-press', 'Leg Press'),
      drafted('dumbbell-bicep-curl', 'Dumbbell Curl', { order: 2 }),
    ];
    const asWords = draft.map((r) => ({ ...r, sets: 3 }));
    expect([...sumSetsByMuscle(asWords)]).toEqual([]);
    const [rows] = await approve(draft);
    expect([...sumSetsByMuscle(rows)].map(([, sets]) => sets)).toEqual([3, 3]);
    const style = coachStyleFromPlans([
      {
        exercises: rows.map((r) => ({
          exercise_external_id: r.exercise_external_id,
          sets: r.sets,
          reps_or_duration_seconds: r.reps_or_duration_seconds,
          unit: 'reps' as const,
          rest_seconds: null,
          superset_group_id: null,
        })),
      },
    ]);
    expect(style?.top_exercise_ids).toEqual([idOf('Leg Press'), idOf('Dumbbell Curl')]);
  });

  it('the next draft is given the favourite lifts by name, each once, and no list id', async () => {
    const [saved] = await approve([
      drafted('barbell-back-squat', 'Barbell Back Squat'),
      drafted('machine-leg-press', 'Leg Press'),
      drafted('sled-drag-march', 'Sled Drag March'),
    ]);
    // A plan from before this change holds the word of the squat.
    const old = { ...saved[0], exercise_external_id: 'barbell-back-squat' };
    const rows = [...saved, old].map(({ exercise_external_id, sets }) => ({
      exercise_external_id,
      sets,
      reps_or_duration_seconds: 10,
      unit: 'reps' as const,
      rest_seconds: null,
      superset_group_id: null,
    }));
    const ctx = fakeOf<ClientContext>({ profile: {}, recent_workout_assignments: [], coach: {} });
    const workoutContext = {
      client: null,
      coach_style: coachStyleFromPlans([{ exercises: rows }]),
    };
    const asked = { weeks: 1, daysPerWeek: 3, workoutContext };
    const prompt = WorkoutProgramPrompt.buildUser(ctx, asked);
    expect(prompt).toContain('"top_exercises":["Back Squat","Leg Press","sled-drag-march"]');
    expect(prompt).not.toContain('seed:');
    // The rest of the style is as it was; a coach with no plans yet has none.
    expect(prompt).toContain('"plans":1');
    const none = { ...asked, workoutContext: { client: null, coach_style: null } };
    expect(WorkoutProgramPrompt.buildUser(ctx, none)).toContain(
      '{"client":null,"coach_style":null}',
    );
  });

  it('the builder is asked for the full name with its tool, the name a draft is saved by', async () => {
    const system = WorkoutProgramPrompt.system.replace(/\s+/g, ' ');
    expect(system).toContain('("Dumbbell Shoulder Press", not "Shoulder Press")');
    expect(await savedId('zz-unknown', 'Dumbbell Shoulder Press')).toBe(
      idOf('Dumbbell Shoulder Press'),
    );
  });

  it("the coach's playbook knows a saved row the catalog table does not hold, by name and kind of day", async () => {
    const [saved] = await approve([
      drafted('bulgarian-split-squat', 'Split Squat'),
      drafted('sled-drag-march', 'Sled Drag March'),
    ]);
    const none = { findMany: async () => [] };
    const day = { workout_plan_id: 'p', workout_plan: { type: 'strength' } };
    const db = {
      teamSubCoachAssignment: none,
      workoutAdjustmentProposal: none,
      macroTarget: none,
      dailyMealPlanAssignment: none,
      exerciseCatalogItem: none,
      workoutPlanExercise: { findMany: async () => saved.map((r) => ({ ...day, ...r })) },
      clientWorkoutAssignment: {
        findMany: async () =>
          ['c1', 'c2', 'c3'].map((client_id) => ({ ...day, client_id, scheduled_for: new Date() })),
      },
    };
    const budget = fakeOf<CoachAIBudgetService>({ resolveHeadCoachId: async (id: string) => id });
    const read = await new PlaybookSignalsService(fakeOf<PrismaService>(db), budget).compute('c');
    expect(read.top_exercises).toEqual([{ name: 'Split Squat', times_programmed: 1 }]);
    expect(read.schedule?.day_type_pct).toEqual({ lower: 100 });
  });
});
