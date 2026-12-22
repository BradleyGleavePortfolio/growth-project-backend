/**
 * A coach who names an exercise gets it, in both automatic builders (DECISION
 * 7943837257 on #1330, from the review tests LO-1330-r1 and LS-1330-r1).
 *
 * The level check reads the coach's words by any name of a row. The check for an
 * injury keeps its own stricter rule, and also reads a longer name ("Dumbbell
 * Arnold Press") by the row that stands inside it.
 */
import { Test } from '@nestjs/testing';
import { PrismaService } from '../src/prisma.service';
import { CoachAIService } from '../src/ai/coach/coach-ai.service';
import type { WorkoutContextService } from '../src/ai/context/workout-context.service';
import { AiGatewayConfig } from '../src/ai/gateway/ai-gateway.config';
import { AiGatewayService } from '../src/ai/gateway/ai-gateway.service';
import type { AiProviderResponse } from '../src/ai/gateway/providers/ai-provider.types';
import { WorkoutProgramPrompt } from '../src/ai/prompts/workout-program.prompt';
import { WorkoutBuilderAiService } from '../src/ai/gateway/workout-builder/workout-builder-ai.service';
import { WorkoutBuilderStatusService } from '../src/ai/gateway/workout-builder/workout-builder-status.service';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';
import { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';
import { fakeOf, withTx } from './ai-egress/ai-egress.fakes';

const rowNamed = (name: string) => {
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
async function program(
  names: string[],
  client: Client,
  input: { focus?: string; notes?: string } = {},
) {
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
  const { payload } = await svc.generateWorkoutProgram('coach1', {
    clientId: 'client1',
    weeks: 1,
    daysPerWeek: 1,
    ...input,
  });
  const rows = payload.days[0].exercises;
  return {
    names: rows.map((r) => r.name),
    rowNotes: rows.map((r) => r.notes),
    coachNotes: payload.coach_notes,
  };
}

const REFUSED = 'is added only when the coach asks for it by name.';
const MIDDLE = { experience: 'intermediate' };

let env: NodeJS.ProcessEnv;
beforeAll(() => {
  env = process.env;
  process.env = { ...env, FEATURE_MWB_AI_LIVE_CREATE: 'true', NODE_ENV: 'test' };
});
afterAll(() => {
  process.env = env;
});

describe('the builder inside a workout', () => {
  it.each([
    ['Swap the push ups for hanging leg raises', 'Hanging Leg Raise'],
    ['Replace the push up with a ring dip', 'Ring Dip'],
    ['Put 3 sets of pistol squats at the end', 'Pistol Squat'],
    ['Finish with bench dips', 'Bench Dip'],
    ['Build a pull day with weighted pull ups and rows', 'Weighted Pull Up'],
    ['Add weighted pullups', 'Weighted Pull Up'],
    ['Add nordic curls', 'Nordic Hamstring Curl'],
    ['Swap pull ups for muscle ups', 'Muscle Up'],
    ['Start with weighted pull ups', 'Weighted Pull Up'],
    ['Give me 4 sets of toes to bar', 'Toes To Bar'],
    ['Build a calisthenics workout with muscle ups and handstand push ups', 'Handstand Push Up'],
    ['add hspu', 'Handstand Push Up'],
    ['Skip the pull ups and add muscle ups', 'Muscle Up'],
    ['Do not remove the muscle ups', 'Muscle Up'],
    ['Why not add muscle ups?', 'Muscle Up'],
    ['No more than 5 muscle ups a set', 'Muscle Up'],
    ['Switch to muscle ups', 'Muscle Up'],
    ['Add drop sets of weighted pull ups', 'Weighted Pull Up'],
    ['Good mornings 3x8, then rows', 'Good Morning'],
    ['Cleans, then front squats', 'Clean'],
  ])('"%s" gets %s', async (instruction, name) => {
    const { changes, dropped, library } = await propose(MIDDLE, [add(name)], instruction);
    expect(dropped).toEqual([]);
    expect(changes.map((c) => c.exercise.name)).toEqual([name]);
    expect(library).toContain(`${rowNamed(name).id} |`);
  });

  it.each([
    ['No muscle ups today', 'Muscle Up'],
    ['Add a push up but avoid pistol squats', 'Pistol Squat'],
    ['Make this a harder leg day', 'Pistol Squat'],
    ['A pull day without any more muscle ups', 'Muscle Up'],
    ['Skip the muscle ups', 'Muscle Up'],
    ['Remove 3 sets of muscle ups', 'Muscle Up'],
    ['Replace the muscle ups with rows', 'Muscle Up'],
    ['Swap out the muscle ups for rows', 'Muscle Up'],
    ['Do not add muscle ups', 'Muscle Up'],
    ['Don\u2019t include any muscle-ups', 'Muscle Up'],
    ['Exercises to avoid: muscle ups', 'Muscle Up'],
    ['No dips or muscle ups', 'Muscle Up'],
    ['No need to add muscle ups', 'Muscle Up'],
    ["Don't let them do muscle ups", 'Muscle Up'],
    ['Not ready for muscle ups', 'Muscle Up'],
    ['Switch from muscle ups to pull ups', 'Muscle Up'],
    // The words are there, the exercise is not.
    ['Clean up this workout and add more core', 'Clean'],
    ['Use clean form on every set', 'Clean'],
    ['Add small sit ups', 'L Sit'],
    ['Good morning, please add a hamstring exercise', 'Good Morning'],
    ['Let them get up to 10 reps', 'Turkish Get Up'],
    // A longer name is another exercise.
    ['Add an assisted pistol squat', 'Pistol Squat'],
    ['Add negative muscle ups', 'Muscle Up'],
  ])('"%s" does not get %s', async (instruction, name) => {
    const { changes, dropped, library } = await propose(MIDDLE, [add(name)], instruction);
    expect(changes).toEqual([]);
    expect(dropped).toEqual([`${name} ${REFUSED}`]);
    expect(library).not.toContain(`${rowNamed(name).id} |`);
  });

  it('a name alone does not lift the check for an injury; a clear request still does', async () => {
    const sore = { ...MIDDLE, injuries: ['shoulder'] };
    const named = await propose(sore, [add('Muscle Up')], 'Swap the pull ups for muscle ups');
    expect(named.changes).toEqual([]);
    expect(named.dropped).toEqual([expect.stringMatching(/^Muscle Up loads the shoulder\./)]);
    const clear = await propose(sore, [add('Muscle Up')], 'Add a muscle up');
    expect(clear.changes.map((c) => c.exercise.name)).toEqual(['Muscle Up']);
    expect(clear.changes[0].warnings).toEqual([expect.stringMatching(/^Loads the shoulder\./)]);
  });
});

describe('the multi-week builder', () => {
  it.each([
    ['Muscle-Up', { notes: 'Include muscle-ups.' }],
    ['Handstand Push-Up', { notes: 'Include handstand push-ups.' }],
    ['Weighted Pull-Up', { notes: 'Include weighted pull-ups on day 1.' }],
    ['Toes-to-Bar', { notes: 'Include toes-to-bar.' }],
    ['Weighted Pull Up', { notes: 'Weighted pull ups and dips first, then rows.' }],
    ['Power Clean', { notes: 'Start day 1 with power cleans.' }],
    ['Muscle Up', { focus: 'muscle up progression' }],
    ['Muscle Up', { notes: 'Goal: a first muscle up by week 8.' }],
    ['Hanging Leg Raise', { notes: '3 sets of hanging leg raises every day.' }],
    ['Ring Dip', { notes: 'Swap the pull ups for ring dips.' }],
    ['Nordic Hamstring Curl', { notes: 'Nordic curls twice a week.' }],
  ])('%s stays when the coach writes %j', async (name, input) => {
    const { names, coachNotes } = await program([name], MIDDLE, input);
    expect(names).toEqual([name]);
    expect(coachNotes).toBe('Go.');
  });

  it('"No muscle ups." still swaps Muscle Up', async () => {
    const { names } = await program(['Muscle Up'], MIDDLE, { notes: 'No muscle ups.' });
    expect(names).toEqual(['Chin Up']);
  });

  it('a name alone does not lift the check for an injury; a clear request still does', async () => {
    const sore = { ...MIDDLE, injuries: ['shoulder'] };
    const named = await program(['Muscle Up'], sore, { notes: 'Start with muscle ups.' });
    expect(named.names).not.toContain('Muscle Up');
    expect(named.rowNotes).toEqual(['Swapped from Muscle Up for the shoulder limitation.']);
    const clear = await program(['Muscle Up'], sore, { notes: 'Include muscle ups.' });
    expect(clear.names).toEqual(['Muscle Up']);
    expect(clear.coachNotes).toContain('Kept at the coach');
  });

  it('the model may take an advanced exercise the coach asks for by name', () => {
    expect(WorkoutProgramPrompt.system.replace(/\s+/g, ' ')).toContain(
      'only when profile.workout_experience is advanced or the coach asks for it by name.',
    );
  });

  it.each([
    ['advanced rows', ['Muscle Up'], 'these need an advanced client: Muscle Up (now Chin Up).'],
    ['the ten coach rows', ['Bench Dip'], 'only a coach picks these: Bench Dip (now '],
    ['a row that is both', ['Kipping Pull Up'], 'only a coach picks these: Kipping Pull Up (now '],
  ])('the note says why, for %s', async (_n, written, why) => {
    const { coachNotes } = await program(written, MIDDLE);
    expect(coachNotes.startsWith(`Go. Swapped, because ${why}`)).toBe(true);
    expect(coachNotes.match(/Swapped, because/g)).toHaveLength(1);
  });

  it('both kinds in one plan give two sentences', async () => {
    const { coachNotes } = await program(['Bench Dip', 'Muscle Up'], MIDDLE);
    expect(coachNotes).toMatch(
      /^Go\. Swapped, because these need an advanced client: Muscle Up \(now Chin Up\)\. Swapped, because only a coach picks these: Bench Dip \(now [^)]+\)\.$/,
    );
  });
});

describe('a longer name is checked for a sore area by the row inside it', () => {
  it.each([
    ['Half-Kneeling Landmine Press', 'shoulder'],
    ['Dumbbell Push Press', 'shoulder'],
    ['Dumbbell Arnold Press', 'shoulder'],
    ['Weighted Russian Twist', 'lower_back'],
    ['Weighted Back Extension', 'lower_back'],
    ['Isometric Wall Sit', 'knee'],
    ['Rope Skipping', 'ankle_foot'],
    // Two names stand inside: the longer one says it.
    ['Medicine Ball Slam And Push Up', 'shoulder'],
    // Not another name of Power Snatch any more, and still as heavy.
    ['Hang Snatch', 'shoulder'],
    ['Hang Snatch', 'lower_back'],
  ])('%s, %s: swapped, and the row says why', async (name, area) => {
    const client = { experience: 'advanced', injuries: [area] };
    const { names, rowNotes } = await program([name], client);
    expect(names).toHaveLength(1);
    expect(rowNamed(names[0]).injury_areas).not.toContain(area);
    expect(rowNotes).toEqual([
      `Swapped from ${name} for the ${area.replace('_', ' ')} limitation.`,
    ]);
  });

  it('the swap works the same muscle', async () => {
    const client = { experience: 'advanced', injuries: ['lower_back'] };
    const { names } = await program(['Weighted Russian Twist'], client);
    expect(rowNamed(names[0]).target).toBe('obliques');
  });

  it.each([
    ['one word shared: "press"', 'Cable Press Around', 'shoulder'],
    ['one word shared: "twist"', 'Banded Twist', 'lower_back'],
    ['one word that is a name: "snatch"', 'Cable Snatch Hold', 'lower_back'],
    ['the words are there in another order', 'Press Push Combo', 'shoulder'],
    ['the longest name inside carries nothing', 'Tall Side Lying Leg Raise', 'lower_back'],
  ])('%s: %s is not touched', async (_n, name, area) => {
    const client = { experience: 'advanced', injuries: [area] };
    const { names, coachNotes } = await program([name], client);
    expect([names, coachNotes]).toEqual([[name], 'Go.']);
  });

  it('it is for the injury only: the level of the row inside does not count', async () => {
    const { names } = await program(['Strict Handstand Push-Up'], { experience: 'beginner' });
    expect(names).toEqual(['Strict Handstand Push-Up']);
  });
});
