// Throwaway, LO lens round 1: persons walk the real services over a table with 80 app recipes (names, tags and allergens only).
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { allergensFromRestrictions } from '../../src/recipes/allergens';
import type { RecipeViewer } from '../../src/recipes/recipe-access';
import { RecipesService } from '../../src/recipes/recipes.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const say = (...a: unknown[]) => process.stdout.write(`LOLOOK ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' | ')}\n`);
const code = async (p: Promise<unknown>) => {
  try { await p; return 'opened'; } catch (e) { return (e as { response?: { code?: string } }).response?.code ?? String(e).slice(0, 160); }
};
type Lib = { id: string; key: string; title: string; tags: string[]; all: string[]; may: string[] };

type Draft = { library_key: string; title: string; tags: string[]; contains: string[]; may_contain: string[] };
const draft: Draft[] = JSON.parse(readFileSync(join(__dirname, 'zz-lo-library.json'), 'utf8'));

describe('LO walk', () => {
  const prisma = new PrismaService({ datasources: { db: { url: liveTestDatabaseUrl({ required: true }) } } });
  const recipes = new RecipesService(prisma);
  const prep = new PrepGuideService(prisma);
  const meals = new RealMealPlansService(prisma);
  const lib: Lib[] = draft.map((r) => ({ id: randomUUID(), key: r.library_key, title: r.title, tags: r.tags, all: [...r.contains, ...r.may_contain], may: r.may_contain }));
  const byTitle = new Map(lib.map((l) => [l.title, l]));
  const P: Record<string, RecipeViewer> = {};
  const food = { calories_kcal: 313, protein_g: 17, carbs_g: 48, fats_g: 6 };
  const WEEKS = ['2026-12-21', '2026-12-28', '2027-01-04'];

  const person = async (name: string, coach_id: string | null, role: 'student' | 'coach' | 'owner', words?: string[], pattern?: string) => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, supabase_id: id, email: `lo-${id}@example.com`, name, role, coach_id } });
    if (words || pattern) await prisma.userProfile.create({ data: { user_id: id, dietary_restrictions: words ?? [], dietary_pattern: pattern ?? null } });
    P[name] = { id, role, coach_id };
    return P[name];
  };
  const own = async (by: string, title: string, is_public: boolean, allergens: string[] = [], tags: string[] = []) =>
    (await prisma.recipe.create({ data: { title, prep_time_min: 1, cook_time_min: 1, servings: 1, calories: 1, protein: 1, carbs: 1, fat: 1, ingredients: ['1 cup rice'], instructions: ['x'], tags, allergens, allergens_declared: true, is_public, created_by_id: by } })).id;
  const put = async (l: Lib, over: Record<string, unknown> = {}) =>
    prisma.recipe.create({ data: { id: l.id, title: l.title, prep_time_min: 5, cook_time_min: 5, servings: 2, calories: 300, protein: 10, carbs: 10, fat: 10, ingredients: ['1 cup rice'], instructions: ['x'], tags: l.tags, allergens: l.all, allergens_declared: true, allergens_may_contain: l.may, library_key: l.key, fiber: 3, source_name: 'Book', ...over } });
  const titles = (rows: ReadonlyArray<{ title: string }>) => rows.map((r) => r.title);

  beforeAll(async () => {
    for (const l of [...lib].sort(() => 0.5 - Math.random())) await put(l);
    await person('sam', null, 'coach'); await person('kim', null, 'coach'); await person('owner', null, 'owner');
    await person('jordan', null, 'student');
    await person('ana', P.sam.id, 'student');
    await person('nia', P.sam.id, 'student', ['Nut Allergy']);
    await person('vee', null, 'student', [], 'vegan');
    await person('hal', null, 'student', ['Halal only']);
    await person('kos', null, 'student', ['kosher']);
    await person('mix', null, 'student', ['Nut Allergy', 'Vegetarian', 'Dairy Allergy']);
  }, 120000);
  afterAll(() => prisma.$disconnect());

  it('each saved word: list, detail, save, meal and 53 weeks of the guide against what the 80 rows hold', async () => {
    const WORDS = ['peanuts', 'Tree nuts', 'tree_nuts', 'dairy', 'eggs', 'fish', 'shellfish', 'Soy', 'Sesame', 'gluten', 'Nut Allergy', 'Peanut Allergy', 'Shellfish Allergy', 'Egg Allergy', 'Dairy Allergy', 'Gluten-Free', 'gluten_free', 'No Fish', 'nut_free', 'nuts'];
    let looks = 0;
    for (const w of WORDS) {
      const who = await person(`w-${w}`, P.sam.id, 'student', [w]);
      const avoid: readonly string[] = allergensFromRestrictions([w]);
      expect(avoid.length).toBeGreaterThan(0);
      const bad = lib.filter((l) => l.all.some((a) => avoid.includes(a)));
      const seen = titles(await recipes.list(who));
      expect(new Set(seen)).toEqual(new Set(lib.filter((l) => !bad.includes(l)).map((l) => l.title)));
      for (const l of bad) {
        expect(await code(recipes.getById(l.id, who))).toBe('RECIPE_HIDDEN_FOR_ALLERGENS');
        expect(await code(recipes.saveRecipe(l.id, who))).toBe('RECIPE_HIDDEN_FOR_ALLERGENS');
        looks += 2;
      }
      const g = new Set<string>();
      for (let i = 0; i < 53; i++) titles((await prep.getWeeklyPrepGuide(who, new Date(Date.UTC(2026, 11, 21 + 7 * i)).toISOString().slice(0, 10))).recipes).forEach((t) => g.add(t));
      expect([...g].filter((t) => bad.some((b) => b.title === t))).toEqual([]);
      const mayOnly = bad.filter((l) => l.all.filter((a) => avoid.includes(a)).every((a) => l.may.includes(a))).length;
      say('word', w, `hidden ${bad.length}`, `of them only "may contain" ${mayOnly}`, `list ${seen.length}`, `guide over a year ${g.size} different`);
    }
    say('refused looks by address', String(looks));
  }, 300000);

  it('eight persons, three weeks: list, order, guide', async () => {
    for (const n of ['jordan', 'ana', 'nia', 'vee', 'hal', 'kos', 'mix', 'sam', 'owner']) {
      const rows = await recipes.list(P[n]);
      expect(rows.every((r) => r._count.saved_by === 0 && r.created_by_id === null)).toBe(true);
      const keys = rows.map((r) => String(r.library_key));
      expect(keys).toEqual((await prisma.$queryRaw<Array<{ k: string }>>`SELECT "library_key" AS k FROM "Recipe" WHERE "library_key" IS NOT NULL ORDER BY "library_key"`).map((r) => r.k).filter((k) => keys.includes(k)));
      if (n === 'jordan') say('order is also the byte order', String(keys.join() === [...keys].sort().join()));
      const three = [];
      for (const w of WEEKS) {
        const g = await prep.getWeeklyPrepGuide(P[n], w);
        expect(new Set(titles(g.recipes)).size).toBe(3);
        three.push(titles(g.recipes));
        for (const t of titles(g.recipes)) expect(byTitle.get(t)?.tags).toContain('meal-prep');
      }
      if (n !== 'mix') expect(new Set(three.flat()).size).toBe(9);
      say(n, `list ${rows.length}`, ...three);
    }
    const tagsOf = async (n: string) => {
      const s = new Set<string>();
      for (let i = 0; i < 53; i++) titles((await prep.getWeeklyPrepGuide(P[n], new Date(Date.UTC(2026, 11, 21 + 7 * i)).toISOString().slice(0, 10))).recipes).forEach((t) => s.add(t));
      return [...s].map((t) => byTitle.get(t) as Lib);
    };
    expect((await tagsOf('vee')).every((l) => l.tags.includes('vegan'))).toBe(true);
    expect((await tagsOf('hal')).every((l) => !l.tags.includes('has-pork'))).toBe(true);
    expect((await tagsOf('kos')).every((l) => !l.tags.includes('has-pork') && !l.all.includes('shellfish'))).toBe(true);
    expect((await tagsOf('mix')).every((l) => l.tags.includes('vegetarian') && !l.all.some((a) => ['peanuts', 'tree_nuts', 'dairy'].includes(a)))).toBe(true);
  }, 120000);

  it("no person's recipe reaches anybody who may not see it: 6 recipes, 6 viewers, list, saved, detail, save, guide, meal", async () => {
    const R: Record<string, { id: string; by: string; pub: boolean }> = {};
    for (const [t, by, pub] of [['Sam private', 'sam', false], ['Sam shared', 'sam', true], ['Kim private', 'kim', false], ['Kim shared', 'kim', true], ['Ana own', 'ana', false], ['Ana own public', 'ana', true]] as const) R[t] = { id: await own(P[by].id, t, pub), by, pub };
    // A bookmark that is there although the recipe may not be seen (a client whose coach changed).
    for (const n of ['jordan', 'ana', 'nia', 'sam', 'kim', 'owner']) for (const t of Object.keys(R)) await prisma.savedRecipe.create({ data: { user_id: P[n].id, recipe_id: R[t].id } });
    const may = (n: string, r: { by: string; pub: boolean }) => r.by === n || (r.pub && r.by === 'sam' && P[n].coach_id === P.sam.id);
    for (const n of ['jordan', 'ana', 'nia', 'sam', 'kim', 'owner']) {
      const [l, s, g] = [titles(await recipes.list(P[n])), titles(await recipes.listSaved(P[n])), await prep.getWeeklyPrepGuide(P[n], WEEKS[0])];
      for (const [t, r] of Object.entries(R)) {
        const ok = may(n, r);
        expect([n, t, l.includes(t), s.includes(t), await code(recipes.getById(r.id, P[n])), await code(recipes.saveRecipe(r.id, P[n]))]).toEqual([n, t, ok, ok, ok ? 'opened' : 'RECIPE_NOT_FOUND', ok ? 'opened' : 'RECIPE_NOT_FOUND']);
        if (!ok) expect(titles(g.recipes)).not.toContain(t);
      }
      // Persons first, then the library.
      const persons = l.filter((t) => t in R).length;
      expect(l.slice(0, persons).every((t) => t in R)).toBe(true);
      say(n, `persons' recipes in the list ${persons}`, `guide ${g.source}`, titles(g.recipes));
    }
    for (const [t, r] of Object.entries(R)) {
      expect([t, await code(meals.createTemplate(P.sam.id, { name: t, recipe_id: r.id, ...food }))]).toEqual([t, r.by === 'sam' ? 'opened' : 'MEAL_RECIPE_INVALID']);
    }
    await prisma.savedRecipe.deleteMany({});
  }, 120000);

  it('a coach links each of the 80; what the client with the nut allergy and the one without open from the day', async () => {
    const slots = [];
    for (const [i, l] of lib.entries()) slots.push({ slot_label: 'dinner', order: i, meal_template_id: (await meals.createTemplate(P.sam.id, { name: l.title, recipe_id: l.id, ...food })).id });
    const plan = await prisma.dailyMealPlan.create({ data: { coach_id: P.sam.id, name: 'Day', slots: { create: slots } } });
    for (const n of ['ana', 'nia']) await prisma.dailyMealPlanAssignment.create({ data: { client_id: P[n].id, daily_meal_plan_id: plan.id, assigned_by_coach_id: P.sam.id, starts_on: new Date('2026-01-01') } });
    const day = async (n: string) => (await meals.getTodayForClient(P[n].id)).assignments[0].daily_meal_plan.slots.map((s) => ({ name: s.meal_template.name, recipe: s.recipe_id, raw: JSON.stringify(s) }));
    const nut = lib.filter((l) => l.all.some((a) => a === 'peanuts' || a === 'tree_nuts'));
    const [a, n] = [await day('ana'), await day('nia')];
    expect(a.filter((s) => s.recipe).length).toBe(80);
    expect(n.filter((s) => !s.recipe).map((s) => s.name).sort()).toEqual(nut.map((l) => l.title).sort());
    for (const s of n) if (!s.recipe) expect(s.raw).not.toContain(byTitle.get(s.name)?.id);
    for (const s of n) if (s.recipe) expect(await code(recipes.getById(s.recipe, P.nia))).toBe('opened');
    say('day', `ana opens ${a.filter((s) => s.recipe).length}`, `nia opens ${n.filter((s) => s.recipe).length}, no link on ${nut.length}`);
  }, 120000);

  it('LOOK: what else the table takes as a library row, and what a client who saved "Nut Allergy" then gets', async () => {
    const extra = (slug: string): Lib => ({ id: randomUUID(), key: `tgp/zz-${slug}`, title: `zz ${slug}`, tags: ['meal-prep'], all: [], may: [] });
    const tries: Array<[string, Record<string, unknown>]> = [
      ['may contain tree nuts, not in allergens', { allergens_may_contain: ['tree_nuts'], allergens: [] }],
      ['not declared', { allergens_declared: false, allergens: [] }],
      ['a code nobody knows', { allergens: ['tree nuts'], allergens_may_contain: [] }],
    ];
    const meal = await meals.createTemplate(P.sam.id, { name: 'look', ...food });
    const plan = await prisma.dailyMealPlan.create({ data: { coach_id: P.sam.id, name: 'Look', slots: { create: [{ slot_label: 'lunch', order: 0, meal_template_id: meal.id }] } } });
    const who = await person('look', P.sam.id, 'student', ['Nut Allergy']);
    await prisma.recipe.updateMany({ where: { library_key: { not: null } }, data: { tags: [] } });
    await prisma.recipe.deleteMany({ where: { created_by_id: { not: null }, title: { in: ['Sam shared'] } } });
    await prisma.dailyMealPlanAssignment.create({ data: { client_id: who.id, daily_meal_plan_id: plan.id, assigned_by_coach_id: P.sam.id, starts_on: new Date('2026-01-01') } });
    for (const [name, over] of tries) {
      const l = extra(name.replace(/\W+/g, '-'));
      const took = await code(put(l, over));
      if (took !== 'opened') { say('LOOK', name, `the table refuses: ${took}`); continue; }
      await meals.updateTemplate(P.sam.id, meal.id, { recipe_id: l.id });
      const has = (rows: ReadonlyArray<{ id: string }>) => rows.some((r) => r.id === l.id);
      const out = {
        list: has(await recipes.list(who)), detail: await code(recipes.getById(l.id, who)), guide: has((await prep.getWeeklyPrepGuide(who, WEEKS[0])).recipes),
        meal: (await meals.getTodayForClient(who.id)).assignments[0].daily_meal_plan.slots[0].recipe_id === l.id,
        save: await code(recipes.saveRecipe(l.id, who)), saved: has(await recipes.listSaved(who)),
      };
      const row = has(await recipes.list(who)) ? (await recipes.list(who)).find((r) => r.id === l.id) : null;
      say('LOOK', name, 'the table takes it', out, row ? { allergens: row.allergens, may: row.allergens_may_contain, declared: row.allergens_declared } : '-');
      await prisma.savedRecipe.deleteMany({ where: { recipe_id: l.id } });
      await prisma.recipe.delete({ where: { id: l.id } });
    }
    const nul = await code(prisma.$executeRaw`UPDATE "Recipe" SET "allergens" = NULL WHERE "library_key" = ${lib[0].key}`);
    say('LOOK', 'allergens set to null on a library row', nul);
    if (nul === 'opened') say('LOOK', 'null allergens', { list: (await recipes.list(who)).some((r) => r.id === lib[0].id), detail: await code(recipes.getById(lib[0].id, who)) });
  }, 120000);
});
