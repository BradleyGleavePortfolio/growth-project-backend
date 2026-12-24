import 'reflect-metadata';
import { computeMacros, type MacroInputs } from '../src/macros/macro-calculator';
import { MacrosService } from '../src/macros/macros.service';
import { ProfileService } from '../src/profile/profile.service';
import type { PrismaService } from '../src/prisma.service';

// LO lens, round 1 of growth-project-mobile#1228: what a client burns (tdee) beside the number each goal gives.
const W = (over: Partial<MacroInputs>): MacroInputs => ({
  weight_lbs: 150, height_cm: 165, age_years: 36, sex: 'female', activity_level: 'moderate', goal: 'fat_loss', ...over,
});
const off = (i: MacroInputs) => (['fat_loss', 'maintenance', 'muscle_gain'] as const).map((goal) => {
  const m = computeMacros({ ...i, goal });
  return m.calories - m.tdee;
});

describe('the number against what the client burns', () => {
  it.each([
    ['a woman, 150 lb, 165 cm, 36', W({}), [-500, 0, 300]],
    ['a small woman, 100 lb, 150 cm, 45, sedentary: the floor', W({ weight_lbs: 100, height_cm: 150, age_years: 45, activity_level: 'sedentary' }), [-6, 0, 300]],
    ['17 years', W({ age_years: 17 }), [0, 0, 300]],
    ['a yes in the health questions', W({ screening_yes: true }), [0, 0, 0]],
    ['a very small woman, 90 lb, 145 cm, 60, sedentary: burns less than the floor', W({ weight_lbs: 90, height_cm: 145, age_years: 60, activity_level: 'sedentary' }), [176, 176, 300]],
  ])('%s', (_who, inputs, expected) => {
    expect(off(inputs)).toEqual(expected);
  });
});

describe('a goal changed on Edit profile after the consultation', () => {
  const NOW = new Date('2026-12-24T12:00:00Z');
  it('the profile gets the new number; the number the client reads stays the consultation\'s', async () => {
    let row: Record<string, unknown> = { user_id: 'c1', sex: 'female', current_weight_lbs: 150, height_cm: 165, date_of_birth: new Date('1990-01-01'), activity_level: 'moderate', goal_type: 'fat_loss' };
    const burn = computeMacros(W({ goal: 'maintenance' })).calories;
    const live = { id: 'auto-1', client_id: 'c1', coach_id: 'c1', calories_kcal: burn - 500, protein_g: 100, carbs_g: 100, fats_g: 40, fiber_g: null, notes: 'Initial target from the consultation', effective_from: new Date('2026-12-01'), archived_at: null };
    const create = jest.fn();
    const prisma: Record<string, unknown> = {
      userProfile: { findUnique: async () => ({ ...row }), update: async ({ data }: { data: object }) => { row = { ...row, ...data }; return { ...row }; } },
      clientOnboardingIntake: { findUnique: async () => ({ screening_any_yes: false, completion_result: null }) },
      macroTarget: { create, findFirst: async () => live }, $queryRaw: async () => [],
    };
    prisma.$transaction = async (fn: (tx: unknown) => unknown) => fn(prisma);
    const db = prisma as unknown as PrismaService;
    const put = (await new ProfileService(db).updateProfile('c1', { primary_goal: 'gain' } as never, NOW)) as Record<string, unknown>;
    const read = await new MacrosService(db).getCurrentForSelf('c1', NOW);
    expect({ goal: put.goal_type, profile: put.macro_target_calories, read: read?.calories_kcal, rows: create.mock.calls.length })
      .toEqual({ goal: 'muscle_gain', profile: burn + 300, read: burn - 500, rows: 0 });
  });
});
