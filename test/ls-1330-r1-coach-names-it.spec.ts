/**
 * LS-1330-r1 (review test, LS lens) - "A coach who names the exercise gets it."
 *
 * Both automatic builders keep advanced rows and the ten rows only a coach
 * picks for a coach who asks by name. These cases are what a coach types.
 */
import type { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { PrismaService } from '../src/prisma.service';
import { CoachAIService } from '../src/ai/coach/coach-ai.service';
import type { WorkoutContextService } from '../src/ai/context/workout-context.service';
import { AiGatewayConfig } from '../src/ai/gateway/ai-gateway.config';
import { AiGatewayService } from '../src/ai/gateway/ai-gateway.service';
import type { AiProviderResponse } from '../src/ai/gateway/providers/ai-provider.types';
import { WorkoutBuilderAiService } from '../src/ai/gateway/workout-builder/workout-builder-ai.service';
import { WorkoutBuilderStatusService } from '../src/ai/gateway/workout-builder/workout-builder-status.service';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';
import { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';
import { fakeOf, withTx } from './ai-egress/ai-egress.fakes';

const rowNamed = (name: string): { id: string; name: string } => {
  const row = SEED_EXERCISES.find((r) => r.name === name);
  if (!row) throw new Error(`${name} is not in the list`);
  return row;
};

// The builder inside one workout ----------------------------------------------

const PLAN = '11111111-1111-4111-8111-111111111111';
const CLIENT = '22222222-2222-4222-8222-222222222222';
const COACH = 'coach-1';
const planRow = (client_ref: string, exercise_external_id: string, over: object = {}) => ({
  client_ref,
  exercise_external_id,
  order: 0,
  sets: 3,
  reps_or_duration_seconds: 8,
  weight_lbs: null,
  rest_seconds: 90,
  superset_group_id: null,
  notes: null,
  ...over,
});
type Invoke = {
  systemPrompt: string;
  resolveProposedAction?: (
    r: AiProviderResponse,
    m: { providerFailed: boolean },
  ) => Promise<unknown>;
};
interface Client {
  experience?: string | null;
  injuries?: string[];
}

/** Runs the builder once; `changes` is what the model writes back. */
async function propose(client: Client | null, changes: unknown[], instruction = 'Add an exercise') {
  const prompts: string[] = [];
  const invoke = jest.fn(async (req: Invoke) => {
    prompts.push(req.systemPrompt);
    const text = JSON.stringify({ summary: 'Suggested changes.', changes });
    const usage = { promptTokenEstimate: 1, responseTokenEstimate: 1 };
    const response: AiProviderResponse = {
      provider: 'anthropic',
      model: 'm',
      text,
      enabled: true,
      ...usage,
    };
    await req.resolveProposedAction?.(response, { providerFailed: false });
    return { approvalDraftId: 'draft-1' };
  });
  const head = { program_id: null, week_index: null, archived_at: null };
  const prisma = {
    workoutPlan: {
      findUnique: async () => ({
        id: PLAN,
        coach_id: COACH,
        version: 1,
        head_revision_id: 'rev-1',
        ...head,
      }),
    },
    workoutPlanRevision: {
      findUnique: async () => ({
        revision_index: 1,
        exercises_json: [planRow('r1', 'seed:push-001')],
        plan_meta_json: { name: 'Day', type: 'strength' },
      }),
    },
    userProfile: {
      findUnique: async () => ({
        workout_experience: client?.experience ?? null,
        injuries: client?.injuries ?? [],
      }),
    },
    clientOnboardingIntake: { findUnique: async () => null },
  };
  const scope = { getHeadCoachIdForSubCoach: async () => null, canAccessClient: async () => true };
  const moduleRef = await Test.createTestingModule({
    providers: [
      WorkoutBuilderAiService,
      { provide: PrismaService, useValue: prisma },
      { provide: AiGatewayService, useValue: { invoke } },
      { provide: AiGatewayConfig, useValue: { resolve: () => ({ capabilityAllowed: true }) } },
      { provide: SubCoachScopeService, useValue: scope },
      {
        provide: WorkoutBuilderStatusService,
        useValue: { getStatus: async () => ({ credits: { remaining_pct: 50 } }) },
      },
      {
        provide: ExerciseLibraryService,
        useValue: { getExerciseById: jest.fn().mockRejectedValue(new Error('not read')) },
      },
    ],
  }).compile();
  const result = await moduleRef
    .get(WorkoutBuilderAiService)
    .propose(
      { id: COACH, role: 'coach' },
      { mode: 'edit', plan_id: PLAN, instruction, ...(client ? { client_id: CLIENT } : {}) },
    )
    .then(
      (r) => ({ changes: r.changes, dropped: r.dropped.map((d) => d.reason) }),
      (e: { response?: { dropped?: Array<{ reason: string }> } }) => ({
        changes: [],
        dropped: (e.response?.dropped ?? []).map((d) => d.reason),
      }),
    );
  const line = prompts[0].split('\n').find((l) => l.startsWith('LIBRARY')) ?? '';
  return { ...result, library: line };
}
const add = (name: string) => ({
  op: {
    kind: 'add_exercise',
    client_ref: 'ai-1',
    exercise_external_id: rowNamed(name).id,
    sets: 3,
    reps_or_duration_seconds: 10,
  },
  reason: 'Fits the request.',
});

/** Runs the generator once; the model writes one day with the given names. */
async function program(names: string[], client: Client, notes: string) {
  const exercises = names.map((name, order) => ({
    exercise_external_id: name.toLowerCase().replace(/\s/g, '-'),
    name,
    order,
    sets: 3,
    reps_or_duration_seconds: 8,
    weight_lbs: 50,
    rest_seconds: 60,
    notes: null,
  }));
  const day = { week: 1, day: 1, name: 'Day', type: 'strength', exercises };
  const data = { summary: 'Block', weeks: 1, days_per_week: 1, coach_notes: 'Go.', days: [day] };
  const context = {
    identity: { first_name: 'Jane' },
    profile: {
      workout_experience: client.experience ?? null,
      injuries: client.injuries ?? [],
      equipment_access: [],
    },
    recent_workout_assignments: [],
    coach: { has_coach: true },
    prescribed: { calories: null, protein_g: null },
  };
  const answer = { data, tokensIn: 1, tokensOut: 1, modelUsed: 'm', latencyMs: 1 };
  const svc = new CoachAIService(
    fakeOf(withTx({ aIDraft: { create: jest.fn(async () => ({ id: 'draft-1' })) } })),
    fakeOf({ isReady: () => true }),
    fakeOf({ completeStructured: jest.fn(async () => answer) }),
    fakeOf({ build: jest.fn(async () => context) }),
    fakeOf({}),
    fakeOf({ assertCanAccessClient: jest.fn(async () => undefined) }),
    undefined,
    fakeOf<WorkoutContextService>({ build: jest.fn(async () => null) }),
  );
  const input = { clientId: 'client1', weeks: 1, daysPerWeek: 1, notes };
  const { payload } = await svc.generateWorkoutProgram('coach1', input);
  return { names: payload.days[0].exercises.map((r) => r.name), coachNotes: payload.coach_notes };
}

const REFUSED = 'is added only when the coach asks for it by name.';
const MIDDLE = { experience: 'intermediate' };

describe('LS-1330-r1: a coach who names the exercise gets it', () => {
  let env: NodeJS.ProcessEnv;
  beforeAll(() => {
    env = process.env;
    process.env = { ...env, FEATURE_MWB_AI_LIVE_CREATE: 'true', NODE_ENV: 'test' };
  });
  afterAll(() => {
    process.env = env;
  });

  describe('B1: the builder inside a workout', () => {
    it.each([
      ['Swap the push ups for hanging leg raises', 'Hanging Leg Raise'],
      ['Replace the push up with a ring dip', 'Ring Dip'],
      ['Put 3 sets of pistol squats at the end', 'Pistol Squat'],
      ['Finish with bench dips', 'Bench Dip'],
      ['Build a pull day with weighted pull ups and rows', 'Weighted Pull Up'],
      ['Add weighted pullups', 'Weighted Pull Up'],
      ['Add nordic curls', 'Nordic Hamstring Curl'],
    ])('"%s" gets %s', async (instruction, name) => {
      const { changes, dropped, library } = await propose(MIDDLE, [add(name)], instruction);
      expect(dropped).toEqual([]);
      expect(changes.map((c) => c.exercise.name)).toEqual([name]);
      expect(library).toContain(`${rowNamed(name).id} |`);
    });

    // What must stay as it is.
    it.each([
      ['No muscle ups today', 'Muscle Up'],
      ['Add a push up but avoid pistol squats', 'Pistol Squat'],
      ['Make this a harder leg day', 'Pistol Squat'],
    ])('"%s" does not get %s', async (instruction, name) => {
      const { changes, dropped } = await propose(MIDDLE, [add(name)], instruction);
      expect(changes).toEqual([]);
      expect(dropped).toEqual([`${name} ${REFUSED}`]);
    });
  });

  // The four that must be kept pass on the code of main (900cef16).
  describe('B1: the multi-week builder, from the notes field', () => {
    it.each([
      ['Goal: a first muscle up by week 8.', 'Muscle Up'],
      ['3 sets of hanging leg raises every day.', 'Hanging Leg Raise'],
      ['Swap the pull ups for ring dips.', 'Ring Dip'],
      ['Nordic curls twice a week.', 'Nordic Hamstring Curl'],
    ])('"%s" keeps %s', async (notes, name) => {
      const { names, coachNotes } = await program([name], MIDDLE, notes);
      expect(names).toEqual([name]);
      expect(coachNotes).not.toContain('only a coach picks these');
    });

    it('"No muscle ups." still swaps Muscle Up', async () => {
      const { names } = await program(['Muscle Up'], MIDDLE, 'No muscle ups.');
      expect(names).not.toContain('Muscle Up');
    });
  });
});

describe('C1: an id that is not a number is no old outside id', () => {
  const realFetch = global.fetch;
  afterEach(() => {
    global.fetch = realFetch;
  });

  it.each(['push-up', 'barbell-back-squat', 'SEED:push-001', '..'])(
    '"%s" costs no outside call',
    async (id) => {
      const outside = jest.fn(async () => new Response('{}', { status: 404 }));
      global.fetch = outside as unknown as typeof fetch;
      const config = fakeOf<ConfigService>({
        get: (key: string) => (key === 'EXERCISEDB_API_KEY' ? 'test-key' : undefined),
      });
      const service = new ExerciseLibraryService(config);
      await service.getExerciseById(id).catch(() => null);
      expect(outside).not.toHaveBeenCalled();
    },
  );
});
