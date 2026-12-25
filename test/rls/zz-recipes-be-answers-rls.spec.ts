// Throwaway (never on the job's branch): what the services of this tree answer over a database with library rows.
import { randomUUID } from 'crypto';
import { AccountDeletionService } from '../../src/account-deletion/account-deletion.service';
import { DataExportService } from '../../src/data-export/data-export.service';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { RecipesService } from '../../src/recipes/recipes.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const prisma = new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl()! } } });
const say = (name: string, value: unknown) => process.stdout.write(`ANSWER ${name} ${JSON.stringify(value)}\n`);
const quiet: any = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => 'not_configured') });
const food = { calories_kcal: 313, protein_g: 17, carbs_g: 48, fats_g: 6 };

describe('answers', () => {
  afterAll(() => prisma.$disconnect());
  it('says them', async () => {
    const recipes = new RecipesService(prisma);
    const prep = new PrepGuideService(prisma);
    const meals = new RealMealPlansService(prisma);
    const person = async (name: string, role: 'coach' | 'student', coach_id: string | null) => {
      const id = randomUUID();
      await prisma.user.create({ data: { id, supabase_id: id, email: `zz-${id}@example.com`, name, role, coach_id } });
      return { id, role, coach_id };
    };
    const tried = async (name: string, what: () => Promise<unknown>) => {
      try {
        const v = await what();
        say(name, v);
        return v as any;
      } catch (e: any) {
        say(name, { refused: e.getResponse ? e.getResponse() : String(e.message).slice(-300) });
      }
    };
    const library = async (slug: string, title: string, allergens: string[], may: string[], tags: string[]) => {
      const id = randomUUID();
      await prisma.$executeRaw`INSERT INTO "Recipe" ("id","title","description","prep_time_min","cook_time_min","servings","calories","protein","carbs","fat","ingredients","instructions","tags","allergens","allergens_declared","library_key","fiber","allergens_may_contain","source_name","updated_at")
        VALUES (${id}, ${title}, 'A made-up dish for this answer.', 15, 40, 6, 313, 17, 48, 6, ARRAY['2 cans black beans','1 cup corn'], ARRAY['Rinse the beans.','Simmer 40 minutes.'], ${tags}::text[], ${allergens}::text[], true, ${'tgp/' + slug}, 11, ${may}::text[], 'One-Pot Meals, November 2022, US Department of Veterans Affairs', CURRENT_TIMESTAMP)`;
      return id;
    };
    const sam = await person('Sam', 'coach', null);
    const ana = await person('Ana', 'student', sam.id);
    const jordan = await person('Jordan', 'student', null);
    const chili = await library('three-bean-chili', 'Three-Bean Chili', ['gluten'], ['gluten'], ['dinner', 'meal-prep', 'vegetarian']);
    await library('apple-oats', 'Apple Oats', [], [], ['breakfast']);
    const count = async () => (await prisma.$queryRaw<any[]>`SELECT count(*)::int AS n FROM "Recipe" WHERE "library_key" IS NOT NULL`)[0].n;

    await tried('list, Jordan', () => recipes.list(jordan));
    await tried('detail, Jordan', () => recipes.getById(chili, jordan));
    await tried('prep suggested, Jordan', () => prep.getWeeklyPrepGuide(jordan, '2026-12-21'));
    await tried('save, Jordan', () => recipes.saveRecipe(chili, jordan));
    await prisma.savedRecipe.upsert({ where: { user_id_recipe_id: { user_id: jordan.id, recipe_id: chili } }, create: { user_id: jordan.id, recipe_id: chili }, update: {} });
    await tried('saved list, Jordan', () => recipes.listSaved(jordan));
    await tried('prep saved, Jordan', () => prep.getWeeklyPrepGuide(jordan, '2026-12-21'));
    await tried('create, Sam', () => recipes.create(sam, { title: 'Sam bowl', prepTimeMin: 5, cookTimeMin: 5, servings: 1, calories: 400, protein: 30, carbs: 40, fat: 10, ingredients: ['1 cup rice'], instructions: ['Cook it.'], tags: ['dinner'], isPublic: true }));
    await tried('prep library, Ana', () => prep.getWeeklyPrepGuide(ana, '2026-12-21'));
    await tried('list, Ana', async () => (await recipes.list(ana)).map((r: any) => [r.title, r.library_key ?? null]));
    await tried('link, Sam', () => meals.createTemplate(sam.id, { name: 'Chili night', recipe_id: chili, ...food } as any));
    const meal = await prisma.mealTemplate.create({ data: { coach_id: sam.id, name: 'Linked before', recipe_id: chili, ...food } });
    const plan = await prisma.dailyMealPlan.create({ data: { coach_id: sam.id, name: 'Day', slots: { create: [{ slot_label: 'dinner', order: 0, meal_template_id: meal.id }] } } });
    await prisma.dailyMealPlanAssignment.create({ data: { client_id: ana.id, daily_meal_plan_id: plan.id, assigned_by_coach_id: sam.id, starts_on: new Date('2026-01-01') } });
    await tried('today, Ana', async () => (await meals.getTodayForClient(ana.id)).assignments[0].daily_meal_plan.slots.map((s: any) => ({ meal: s.meal_template.name, recipe_id: s.recipe_id })));
    await tried('coach saves the linked meal again', async () => ((await meals.updateTemplate(sam.id, meal.id, { name: 'Linked before 2', recipe_id: chili } as any)) as any).recipe_id === chili);
    const exporter: any = new DataExportService(prisma);
    await tried('export, Jordan', async () => { const d = JSON.parse((await exporter._buildArchive(jordan.id, randomUUID())).buffer.toString('utf8')); return { created: d.created_recipes, saved: d.saved_recipes.length }; });
    const gone = new AccountDeletionService(prisma, { write: async () => undefined } as any, { get: () => undefined } as any, { getClient: () => ({ auth: { admin: { deleteUser: async () => ({ error: null }) } } }) } as any, quiet,
      { collect: async () => [], withoutRetainedMedia: async () => [], purge: async () => ({ removed: 0, byKind: {} }) } as any,
      { collectSubscriptionIds: async () => [], collectUnboundAttemptSubscriptionIds: async () => [], cancelAll: async () => ({ canceled: 0, alreadyInactive: 0 }) } as any,
      { collect: async () => ({}), erase: async () => ({ outcomes: {}, left: null }) } as any);
    for (const [name, who] of [['Jordan', jordan], ['Sam', sam]] as const) {
      await tried(`deletion, ${name}`, async () => { await gone.finalizeUserDeletion(who.id, { mode: 'admin' }); return { library_rows_left: await count(), bookmarks_left: await prisma.savedRecipe.count({ where: { user_id: who.id } }) }; });
    }
  });
});
