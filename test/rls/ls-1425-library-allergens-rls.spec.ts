/**
 * LS lens, round 1 of RECIPES-BE, finding B1: the allergen filter reads "allergens" alone, and at 329ce964 the
 * table took a library recipe whose "allergens" did not say what the recipe may hold. Such a row reached a client
 * who saved that allergy by all six routes, while the same answer said "allergens_may_contain". The table's CHECK
 * "Recipe_library_allergens" refuses it since.
 *
 * Green when the table refuses such a row, or when no route gives it to the client.
 * Gate: TEST_DATABASE_URL; no URL -> skip, except under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import type { RecipeViewer } from '../../src/recipes/recipe-access';
import { RecipesService } from '../../src/recipes/recipes.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('ls-1425-library-allergens: CI=true but no TEST_DATABASE_URL; not skipping.');
}

(DB_URL ? describe : describe.skip)('B1: a library recipe that may hold a saved allergen', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const recipes = new RecipesService(prisma);
  const prep = new PrepGuideService(prisma);
  const meals = new RealMealPlansService(prisma);
  const food = { calories_kcal: 313, protein_g: 17, carbs_g: 48, fats_g: 6 };
  afterAll(() => prisma.$disconnect());

  const person = async (role: 'student' | 'coach', coach_id: string | null) => {
    const id = randomUUID();
    const email = `ls-${id}@example.com`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name: 'Pat', role, coach_id } });
    return { id, role, coach_id } as RecipeViewer;
  };

  /** The routes that give the recipe to the client; [] when the table refuses the row. */
  async function routesOpen(row: {
    allergens: string[];
    may: string[];
    declared: boolean;
  }): Promise<string[]> {
    const sam = await person('coach', null);
    const ana = await person('student', sam.id);
    await prisma.userProfile.create({
      data: { user_id: ana.id, dietary_restrictions: ['Nut Allergy'] },
    });
    const id = randomUUID();
    try {
      await prisma.recipe.create({
        data: {
          ...{ id, title: 'Oat bar', library_key: `ls-1425/${id}`, tags: ['meal-prep'] },
          is_public: true,
          ...{ prep_time_min: 5, cook_time_min: 0, servings: 1, calories: 313 },
          ...{ protein: 17, carbs: 48, fat: 6, ingredients: ['1 cup oats'], instructions: [] },
          allergens: row.allergens,
          allergens_may_contain: row.may,
          allergens_declared: row.declared,
        },
      });
    } catch (e) {
      if (/violates check constraint/.test(String(e))) return [];
      throw e;
    }
    const template = await prisma.mealTemplate.create({
      data: { coach_id: sam.id, name: 'Snack', recipe_id: id, ...food },
    });
    const slots = { create: [{ slot_label: 'snack', order: 0, meal_template_id: template.id }] };
    const plan = await prisma.dailyMealPlan.create({
      data: { coach_id: sam.id, name: 'Day', slots },
    });
    await prisma.dailyMealPlanAssignment.create({
      data: {
        ...{ client_id: ana.id, daily_meal_plan_id: plan.id, assigned_by_coach_id: sam.id },
        starts_on: new Date('2026-01-01'),
      },
    });
    const opens = (answer: Promise<unknown>) =>
      answer.then(
        () => true,
        () => false,
      );
    const guide = async () =>
      (await prep.getWeeklyPrepGuide(ana, '2026-12-21')).recipes.some((r) => r.id === id);
    const today = await meals.getTodayForClient(ana.id);
    const open: Array<[string, boolean]> = [
      ['list', (await recipes.list(ana)).some((r) => r.id === id)],
      ['guide, suggested', await guide()],
      ['meal of the day', today.assignments[0].daily_meal_plan.slots[0].recipe_id === id],
      ['detail', await opens(recipes.getById(id, ana))],
      ['save', await opens(recipes.saveRecipe(id, ana))],
      ['saved list', (await recipes.listSaved(ana)).some((r) => r.id === id)],
      ['guide, saved', await guide()],
    ];
    return open.filter(([, is]) => is).map(([route]) => route);
  }

  it('B1: nuts only in "may contain": the row is refused, or no route gives it to a client with a nut allergy', async () => {
    const row = { allergens: [], may: ['peanuts', 'tree_nuts'], declared: true };
    expect(await routesOpen(row)).toEqual([]);
  });

  it('B1: a nut under a code the app does not know: the row is refused, or no route gives it', async () => {
    expect(await routesOpen({ allergens: ['nuts'], may: [], declared: true })).toEqual([]);
  });
});
