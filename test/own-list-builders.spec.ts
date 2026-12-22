/**
 * OWN-LIST-BE (#ALM-E170) - what our own exercise list means for the two
 * automatic builders: the one inside a workout (WorkoutBuilderAiService) and
 * the multi-week one (CoachAIService.generateWorkoutProgram).
 *
 * The row is the one source: its injury areas, its level, whether only a coach
 * picks it, and whether it is counted in reps or seconds.
 */
import { Test } from '@nestjs/testing';
import { PrismaService } from '../src/prisma.service';
import { CoachAIService } from '../src/ai/coach/coach-ai.service';
import type { WorkoutContextService } from '../src/ai/context/workout-context.service';
import { AiGatewayConfig } from '../src/ai/gateway/ai-gateway.config';
import { AiGatewayService } from '../src/ai/gateway/ai-gateway.service';
import type { AiProviderResponse } from '../src/ai/gateway/providers/ai-provider.types';
import {
  emptyPlanSnapshot,
  type PlanSnapshot,
} from '../src/ai/gateway/materialisers/__shared/workout-diff.types';
import {
  contraindicatedAreas,
  INJURY_AREAS,
  type InjuryArea,
} from '../src/ai/gateway/workout-builder/training-safety.constants';
import {
  loadedAreas,
  SUBSTITUTIONS,
  substituteFor,
} from '../src/ai/gateway/workout-builder/training-substitutions';
import { sumSetsByMuscle } from '../src/ai/gateway/workout-builder/week-limits';
import {
  LIBRARY,
  WorkoutBuilderAiService,
} from '../src/ai/gateway/workout-builder/workout-builder-ai.service';
import { WorkoutBuilderStatusService } from '../src/ai/gateway/workout-builder/workout-builder-status.service';
import { validateProposedChanges } from '../src/ai/gateway/workout-builder/workout-diff.validator';
import {
  type WorkoutProgramPayload,
  WorkoutProgramPrompt,
} from '../src/ai/prompts/workout-program.prompt';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';
import { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';
import { unitOf } from '../src/workout-builder/plan-exercise-fields';
import { fakeOf, withTx } from './ai-egress/ai-egress.fakes';

interface Row {
  id: string;
  name: string;
  aliases?: string[];
  level?: string;
  unit?: string;
  target: string;
  bodyPart: string;
  injury_areas?: string[];
  coach_only?: boolean;
}
type Area = Exclude<InjuryArea, 'other'>;

/** The list as the server holds it, read as plain data. */
const LIST = JSON.parse(JSON.stringify(SEED_EXERCISES)) as Row[];
const AREAS = INJURY_AREAS.filter((a): a is Area => a !== 'other');
const carriers = (area: Area) => LIST.filter((r) => r.injury_areas?.includes(area));
const rowNamed = (name: string): Row => {
  const row = LIST.find((r) => r.name === name);
  if (!row) throw new Error(`${name} is not in the list`);
  return row;
};
const ONLY_A_COACH = [
  'Bench Dip',
  'Dragon Flag',
  'Good Morning',
  'JM Press',
  'Kipping Pull Up',
  'Neck Isometric Hold',
  'Sissy Squat',
  'Skin The Cat',
  'Upright Row',
  'Zercher Squat',
];

describe('injury areas come from the row', () => {
  it.each(AREAS)('%s: both builders catch every row that carries it', (area) => {
    expect(carriers(area).length).toBeGreaterThan(3);
    const missed = carriers(area).flatMap((r) => {
      const ways = [r.id, r.name, ...(r.aliases ?? [])].map((way) =>
        way === r.id ? { id: way, name: 'x' } : { id: 'x', name: way },
      );
      return ways
        .filter((ex) => !contraindicatedAreas(ex, [area])[0] || !loadedAreas(ex, [area])[0])
        .map((ex) => `${r.name} as ${ex.id === 'x' ? ex.name : ex.id}`);
    });
    expect(missed).toEqual([]);
  });

  it('both builders give the same answer for every row and every area', () => {
    const differs = LIST.filter(
      (r) => contraindicatedAreas(r, AREAS).join() !== loadedAreas(r, AREAS).join(),
    );
    expect(differs.map((r) => r.name)).toEqual([]);
  });

  it('a row that carries nothing is left alone', () => {
    const free = LIST.filter((r) => r.injury_areas?.length === 0);
    expect(free.length).toBeGreaterThan(150);
    expect(free.filter((r) => contraindicatedAreas(r, AREAS).length > 0)).toEqual([]);
  });

  it.each<[string, Area]>([
    ['seated dumbbell overhead press', 'shoulder'],
    ['barbell stiff leg deadlift', 'lower_back'],
    ['smith squat, narrow', 'knee'],
    ['box jump over', 'ankle_foot'],
    ['deep squat to a box', 'hip'],
    ['weighted overhead carry', 'upper_back_neck'],
    ['lying skull crusher', 'elbow_wrist'],
  ])('a name outside the list still meets the name rules: %s, %s', (name, area) => {
    expect(contraindicatedAreas({ id: '0999', name }, [area])).toEqual([area]);
    expect(loadedAreas({ id: '0999', name }, [area])).toEqual([area]);
  });
});

describe('a swap for an injury', () => {
  it('every row has one, never a row that carries the area or that only a coach picks', () => {
    const bad = AREAS.flatMap((area) =>
      carriers(area).flatMap((row) => {
        const to = substituteFor(row, [area]);
        const now = LIST.find((r) => r.id === to?.id);
        const fine =
          now &&
          now.id !== row.id &&
          !now.injury_areas?.includes(area) &&
          !now.coach_only &&
          now.level !== 'advanced';
        return fine ? [] : [`${area}: ${row.name} -> ${to?.name}`];
      }),
    );
    expect(bad).toEqual([]);
  });

  it.each<[string, Area]>([
    ['Barbell Row', 'lower_back'],
    ['Russian Twist', 'lower_back'],
    ['Box Step Up', 'knee'],
    ['Sit Up', 'lower_back'],
  ])('%s, %s: becomes a row for the same muscle without that area', (name, area) => {
    const row = rowNamed(name);
    const to = rowNamed(substituteFor(row, [area])?.name ?? '');
    const same = (r: Row) => (r.target === 'abs' ? 'core' : r.target);
    expect(same(to)).toBe(same(row));
    expect(to.injury_areas).not.toContain(area);
  });

  it.each(AREAS)(
    '%s: every row in the swap table is safe for that area and free to pick',
    (area) => {
      const ids = [...new Set(SUBSTITUTIONS[area].flatMap((rule) => rule.use))];
      const rows = ids.map((id) => LIST.find((r) => r.id === id));
      expect(rows.every((r) => r?.injury_areas && !r.injury_areas.includes(area))).toBe(true);
      expect(rows.some((r) => r?.coach_only || r?.level === 'advanced')).toBe(false);
    },
  );
});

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
  const entries = line.slice(line.indexOf('): ') + 3).split('; ');
  const offered = entries.map((e) => LIST.find((r) => r.id === e.split(' | ')[0]));
  return { ...result, entries, offered: offered.filter((r): r is Row => r !== undefined) };
}
const add = (name: string, over: object = {}) => ({
  op: {
    kind: 'add_exercise',
    client_ref: 'ai-1',
    exercise_external_id: rowNamed(name).id,
    sets: 3,
    reps_or_duration_seconds: 10,
    ...over,
  },
  reason: 'Fits the request.',
});

describe('the builder inside a workout', () => {
  const env = process.env;
  beforeEach(() => {
    process.env = { ...env, FEATURE_MWB_AI_LIVE_CREATE: 'true', NODE_ENV: 'test' };
  });
  afterAll(() => {
    process.env = env;
  });

  it.each(AREAS)('a client who named %s is never offered a row that carries it', async (area) => {
    const { offered } = await propose({ experience: 'advanced', injuries: [area] }, []);
    expect(offered.length).toBeGreaterThan(200);
    expect(offered.filter((r) => r.injury_areas?.includes(area)).map((r) => r.name)).toEqual([]);
  });

  it.each<[Area, string]>([
    ['lower_back', 'Barbell Row'],
    ['knee', 'Wall Sit'],
    ['shoulder', 'Dead Hang'],
    ['elbow_wrist', 'Diamond Push Up'],
    ['hip', 'Sumo Deadlift'],
    ['ankle_foot', 'High Knees'],
    ['upper_back_neck', 'Upper Trap Stretch'],
  ])('%s: %s is refused if the model adds it anyway', async (area, name) => {
    const { changes, dropped } = await propose({ injuries: [area] }, [add(name)]);
    expect(changes).toEqual([]);
    expect(dropped).toEqual([expect.stringMatching(new RegExp(`^${name} loads the `))]);
  });

  it.each([
    ['a beginner', { experience: 'beginner' }],
    ['a client whose level is not saved', { experience: null }],
    ['a template with no client', null],
  ])('%s is offered no advanced row and none that only a coach picks', async (_n, client) => {
    const { offered } = await propose(client, []);
    const free = LIST.filter((r) => r.level !== 'advanced' && !ONLY_A_COACH.includes(r.name));
    expect(offered.map((r) => r.name)).toEqual(free.map((r) => r.name));
    expect(offered.length).toBeGreaterThan(300);
  });

  it('an advanced client is offered advanced rows too, but never the ten', async () => {
    const { offered } = await propose({ experience: 'advanced' }, []);
    expect(offered.map((r) => r.name)).toEqual(expect.arrayContaining(['Muscle Up', 'Snatch']));
    expect(offered).toHaveLength(LIST.length - ONLY_A_COACH.length);
    expect(offered.filter((r) => ONLY_A_COACH.includes(r.name))).toEqual([]);
  });

  it.each([
    ['Muscle Up', 'beginner'],
    ['Good Morning', 'beginner'],
    ['Good Morning', 'advanced'],
    ['Upright Row', null],
  ])('%s added for a client whose level is %s is refused', async (name, experience) => {
    const { changes, dropped } = await propose({ experience }, [add(name)]);
    expect(changes).toEqual([]);
    expect(dropped).toEqual([`${name} is added only when the coach asks for it by name.`]);
  });

  it.each([
    ['Muscle Up', 'Add muscle-ups to this day'],
    ['Good Morning', 'Please add a good morning for the hamstrings'],
  ])('a coach who asks for %s by name gets it', async (name, instruction) => {
    const { changes, offered } = await propose(
      { experience: 'beginner' },
      [add(name)],
      instruction,
    );
    expect(offered.map((r) => r.name)).toContain(name);
    expect(changes.map((c) => c.exercise.name)).toEqual([name]);
  });

  it('a coach who asks to leave it out does not get it', async () => {
    const { changes, offered } = await propose(
      { experience: 'beginner' },
      [add('Muscle Up')],
      'Add a pull but no muscle up',
    );
    expect(offered.map((r) => r.name)).not.toContain('Muscle Up');
    expect(changes).toEqual([]);
  });

  it('the model is told which rows are counted in seconds, and the row does it when it forgets', async () => {
    const { changes, entries } = await propose({}, [
      add('Plank', { reps_or_duration_seconds: 45 }),
    ]);
    expect(entries.filter((e) => / \| (Plank|Push Up) \| /.test(e))).toEqual([
      'seed:push-003 | Push Up | chest | pectorals',
      'seed:core-001 | Plank | core | core | seconds',
    ]);
    expect(changes[0]?.after).toMatchObject({ unit: 'seconds', reps_or_duration_seconds: 45 });
  });
});

describe('what the change check does with a row of the list', () => {
  const check = (rawChanges: unknown[], rows: object[] = [], over: object = {}) => {
    const baseline: PlanSnapshot = JSON.parse(
      JSON.stringify({ ...emptyPlanSnapshot(), exercises: rows }),
    );
    return validateProposedChanges({
      library: LIBRARY,
      injuries: [],
      screeningFlag: false,
      instruction: 'Adjust my workout.',
      baseline,
      rawChanges,
      ...over,
    });
  };
  const swapTo = (name: string, over: object = {}) => ({
    op: {
      kind: 'update_exercise',
      client_ref: 'r1',
      exercise_external_id: rowNamed(name).id,
      ...over,
    },
    reason: 'Swap.',
  });
  const written = (r: ReturnType<typeof check>) =>
    r.snapshot.exercises.map((e) => [unitOf(e), e.reps_or_duration_seconds]);

  it('an added row takes the unit of the list; a unit the model chose stays', () => {
    expect(written(check([add('Plank', { reps_or_duration_seconds: 45 })]))).toEqual([
      ['seconds', 45],
    ]);
    expect(written(check([add('Push Up')]))).toEqual([['reps', 10]]);
    expect(written(check([add('Plank', { unit: 'reps' })]))).toEqual([['reps', 10]]);
  });

  it('a timed exercise swapped into a row of reps turns the row to seconds, 3 for a rep', () => {
    const burpee = [planRow('r1', rowNamed('Burpee').id, { unit: 'reps' })];
    expect(written(check([swapTo('Stationary Bike')], burpee))).toEqual([['seconds', 24]]);
    const given = check([swapTo('Stationary Bike', { reps_or_duration_seconds: 300 })], burpee);
    expect(written(given)).toEqual([['seconds', 300]]);
    expect(written(check([swapTo('Push Up')], burpee))).toEqual([['reps', 8]]);
  });

  it('a row that already counts seconds keeps them when nothing says otherwise', () => {
    const plank = [
      planRow('r1', rowNamed('Plank').id, { unit: 'seconds', reps_or_duration_seconds: 40 }),
    ];
    expect(written(check([swapTo('Dead Bug')], plank))).toEqual([['seconds', 40]]);
  });

  it('a row the coach added by hand can still be changed', () => {
    const own = [planRow('r1', rowNamed('Kipping Pull Up').id, { unit: 'reps' })];
    const rest = {
      op: { kind: 'update_exercise', client_ref: 'r1', rest_seconds: 120 },
      reason: '',
    };
    expect(check([rest], own).changes).toHaveLength(1);
  });

  it('abs and core are one muscle for the 12 set limit, and a full body lift counts for its main one', () => {
    const core = [
      planRow('r1', rowNamed('Dead Bug').id, { sets: 6 }),
      planRow('r2', rowNamed('Plank').id, { sets: 6 }),
    ];
    const tooMany = [{ reason: 'More than 12 hard sets for one muscle in a workout.' }];
    expect(check([add('Crunch')], core).dropped).toEqual(tooMany);
    const quads = [
      planRow('r1', rowNamed('Leg Press').id, { sets: 6 }),
      planRow('r2', rowNamed('Leg Extension').id, { sets: 6 }),
    ];
    expect(check([add('Thruster')], quads).dropped).toEqual(tooMany);
    expect(check([add('Thruster')], core).dropped).toEqual([]);
  });
});

describe('hard sets a week', () => {
  const sets = (names: string[]) =>
    Object.fromEntries(
      sumSetsByMuscle(names.map((n) => ({ exercise_external_id: rowNamed(n).id, sets: 3 }))),
    );

  it('abs count with core', () => {
    expect(sets(['Crunch', 'Dead Bug', 'Hanging Leg Raise'])).toEqual({ core: 9 });
  });

  it('a full body lift counts for the muscle that does most of it', () => {
    expect(sets(['Thruster'])).toEqual({ quads: 3 });
    expect(sets(['Power Clean'])).toEqual({ glutes: 3 });
    expect(sets(['Medicine Ball Slam'])).toEqual({ lats: 3 });
  });

  it('no row makes a "full body" or an "abs" group, and cardio and mobility carry no hard sets', () => {
    const groups = Object.keys(sets(LIST.map((r) => r.name)));
    expect(groups).toEqual(expect.arrayContaining(['quads', 'core', 'lats']));
    expect(groups).not.toEqual(expect.arrayContaining(['full body']));
    expect(groups).not.toEqual(expect.arrayContaining(['abs']));
    expect(groups).not.toEqual(expect.arrayContaining(['cardiovascular']));
    expect(sets(['Foam Rolling', 'Stationary Bike'])).toEqual({});
  });

  it('an outside row for the abs counts with core too', () => {
    const outside = { id: '0274', name: 'Crunch floor', category: 'waist', muscle: 'abs' };
    const catalog = new Map([['0274', { ...outside, thumbnail_url: null }]]);
    const rows = [
      { exercise_external_id: '0274', sets: 4 },
      { exercise_external_id: rowNamed('Plank').id, sets: 2 },
    ];
    expect(Object.fromEntries(sumSetsByMuscle(rows, catalog))).toEqual({ core: 6 });
  });
});

// The multi-week builder ------------------------------------------------------

type ProgramRow = WorkoutProgramPayload['days'][number]['exercises'][number];

/** Runs the generator once; the model writes one day with the given names. */
async function program(names: string[], client: Client, notes?: string) {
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
  const rows: ProgramRow[] = payload.days[0].exercises;
  return { rows, names: rows.map((r) => r.name), coachNotes: payload.coach_notes };
}

describe('the multi-week builder', () => {
  it.each<[Area, string]>([
    ['lower_back', 'Barbell Row'],
    ['knee', 'Box Step Up'],
    ['shoulder', 'Dead Hang'],
    ['elbow_wrist', 'Diamond Push Up'],
    ['hip', 'Hack Squat'],
    ['ankle_foot', 'High Knees'],
  ])('%s: %s, which only the list knows about, is swapped', async (area, name) => {
    const { rows } = await program([name], { experience: 'advanced', injuries: [area] });
    expect(rows).toHaveLength(1);
    const now = rowNamed(rows[0].name);
    expect([now.name === name, now.injury_areas?.includes(area)]).toEqual([false, false]);
    expect(rows[0].notes).toBe(
      `Swapped from ${name} for the ${area.replace(/_/g, ' ')} limitation.`,
    );
  });

  it('an advanced row becomes a row for the same muscle, unless the client is advanced', async () => {
    const asked = ['Muscle Up', 'Push Up'];
    const beginner = await program(asked, { experience: 'beginner' });
    expect(beginner.names).toEqual(['Chin Up', 'Push Up']);
    expect(beginner.rows[0]).toMatchObject({
      exercise_external_id: 'seed:bw-035',
      weight_lbs: null,
    });
    expect(beginner.coachNotes).toBe(
      'Go. Swapped, because these need an advanced client: Muscle Up (now Chin Up).',
    );
    expect((await program(asked, { experience: 'advanced' })).names).toEqual(asked);
  });

  it('a row only a coach picks is swapped at every level, each time for another one', async () => {
    const { names } = await program(['Kipping Pull Up', 'Kipping', 'Bench Dip'], {
      experience: 'advanced',
    });
    expect(names).toHaveLength(3);
    expect(new Set(names).size).toBe(3);
    const now = names.map(rowNamed);
    expect(now.map((r) => r.target)).toEqual(['lats', 'lats', 'triceps']);
    expect(now.some((r) => ONLY_A_COACH.includes(r.name))).toBe(false);
  });

  it('a coach who asks for it by name keeps it', async () => {
    const out = await program(['Muscle Up'], { experience: 'beginner' }, 'Include muscle-ups.');
    expect(out.names).toEqual(['Muscle Up']);
    expect(out.coachNotes).toBe('Go.');
  });

  it('a timed exercise that lands in a row of reps is counted in seconds', async () => {
    const { rows } = await program(['Burpee'], { injuries: ['knee'] });
    expect(rows[0]).toMatchObject({
      name: 'Stationary Bike',
      unit: 'seconds',
      reps_or_duration_seconds: 24,
    });
  });

  it('a row written without a unit takes the unit of the list', () => {
    const read = (row: object) =>
      WorkoutProgramPrompt.validate({
        weeks: 1,
        days_per_week: 1,
        days: [{ week: 1, day: 1, exercises: [{ order: 1, sets: 3, ...row }] }],
      }).days[0].exercises[0].unit;
    const count = { reps_or_duration_seconds: 40 };
    expect(read({ exercise_external_id: 'plank', name: 'Plank', ...count })).toBe('seconds');
    expect(read({ exercise_external_id: 'side-plank', ...count })).toBe('seconds');
    expect(read({ exercise_external_id: 'plank', name: 'Plank', unit: 'reps', ...count })).toBe(
      'reps',
    );
    expect(read({ exercise_external_id: 'push-up', name: 'Push Up', ...count })).toBe('reps');
    expect(read({ exercise_external_id: 'my-move', name: 'My Move', ...count })).toBe('reps');
  });
});
