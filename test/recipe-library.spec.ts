/**
 * RECIPES-BE (owner #203-E205): the app has recipes of its own beside the ones persons write. Points 5 to 11
 * of the order: who sees a library recipe, the allergen rule on it by every route, the order of the list,
 * what leaves the API, and a coach's meal that links one. The table itself is held by
 * recipe-library-migration.spec.ts and, live, by rls/recipe-library-rls.spec.ts.
 */
import { readLibrary } from '../scripts/recipes/file';
import type { CreateMealTemplateDto } from '../src/real-meal-plans/real-meal-plans.dto';
import { ALLERGEN_CODES, allergensFromRestrictions } from '../src/recipes/allergens';
import {
  linkableRecipesWhere,
  RECIPE_LIST_LIMIT,
  visibleRecipesWhere,
} from '../src/recipes/recipe-access';
import { RecipeLibraryDb, RecipeRow, Row, refusal, titles } from './utils/recipe-library-db';

const HIDDEN = {
  status: 404,
  code: 'RECIPE_HIDDEN_FOR_ALLERGENS',
  message:
    'This recipe is hidden because it lists an allergen saved on your profile. Go back to your recipes to see the ones you can open.',
};
const NOT_LINKED = {
  status: 400,
  code: 'MEAL_RECIPE_INVALID',
  message: 'This recipe cannot be linked. Pick one of your recipes or a TGP recipe and save again.',
};

function world() {
  const db = new RecipeLibraryDb();
  const sam = db.person('sam', 'coach');
  const kim = db.person('kim', 'coach');
  const ana = db.person('ana', 'student', 'sam');
  const jordan = db.person('jordan', 'student');
  const owner = db.person('owner', 'owner');
  const chili = db.library('three-bean-chili', { may: ['gluten'], tags: ['dinner', 'meal-prep'] });
  const pesto = db.library('basil-pesto', {
    contains: ['dairy'],
    may: ['tree_nuts'],
    tags: ['dinner'],
  });
  const oats = db.library('apple-oats', { tags: ['breakfast'] });
  return { db, ...db.services(), sam, kim, ana, jordan, owner, chili, pesto, oats };
}

const ALL = ['apple-oats', 'basil-pesto', 'three-bean-chili'];

/** Every route a client reaches a recipe by; each answers whether this one came through. */
async function routesTo(
  w: ReturnType<typeof world>,
  recipe: RecipeRow,
): Promise<Record<string, unknown>> {
  const { db, recipes, prep, meals, ana } = w;
  db.templates = [{ id: 'meal-1', swap_template_ids: [], recipe_id: recipe.id }];
  const has = (rows: readonly unknown[]) => rows.some((r) => (r as Row).id === recipe.id);
  const day = await meals.getTodayForClient(ana.id);
  const slot = day.assignments[0].daily_meal_plan.slots[0];
  return {
    detail: await refusal(recipes.getById(recipe.id, ana)),
    list: has(await recipes.list(ana)),
    save: await refusal(recipes.saveRecipe(recipe.id, ana)),
    saved: has(await recipes.listSaved(ana)),
    guide: has((await prep.getWeeklyPrepGuide(ana, '2026-12-21')).recipes),
    meal: slot.recipe_id,
  };
}
const open = (id: string) => ({
  detail: 'opened',
  list: true,
  save: 'opened',
  saved: true,
  guide: true,
  meal: id,
});
const shut = { detail: HIDDEN, list: false, save: HIDDEN, saved: false, guide: false, meal: null };

describe('point 5: every viewer sees the library, by key and never by an empty creator', () => {
  const library = { library_key: { not: null } };
  const shared = {
    is_public: true,
    created_by_id: 'sam',
    created_by: { role: { in: ['coach', 'owner'] }, deleted_at: null },
  };

  it('5: the predicate keeps its two branches word for word and gets a third, with the same allergen rule', () => {
    const ana = { id: 'ana', role: 'student' as const, coach_id: 'sam' };
    const NOT = { allergens: { hasSome: ['dairy'] } };
    expect(visibleRecipesWhere(ana)).toEqual({ OR: [{ created_by_id: 'ana' }, shared, library] });
    expect(visibleRecipesWhere(ana, ['dairy'])).toEqual({
      OR: [{ created_by_id: 'ana' }, { ...shared, NOT }, { ...library, NOT }],
    });
    expect(visibleRecipesWhere({ ...ana, coach_id: null }, ['dairy'])).toEqual({
      OR: [{ created_by_id: 'ana' }, { ...library, NOT }],
    });
  });

  it.each(['ana', 'jordan', 'sam', 'owner'] as const)(
    '5: %s lists, opens, saves and keeps each library recipe',
    async (who) => {
      const w = world();
      const viewer = w[who];
      expect(titles(await w.recipes.list(viewer))).toEqual(ALL);
      for (const recipe of [w.oats, w.pesto, w.chili]) {
        await w.recipes.saveRecipe(recipe.id, viewer);
        expect(await w.recipes.getById(recipe.id, viewer)).toMatchObject({
          title: recipe.title,
          isSaved: true,
        });
      }
      expect(titles(await w.recipes.listSaved(viewer))).toEqual([...ALL].reverse());
    },
  );

  it("5: Jordan, without a coach, sees every library recipe and nobody else's", async () => {
    const w = world();
    const shareds = w.db.personal('sam', 'Shared by Sam', { is_public: true });
    const anas = w.db.personal('ana', 'Written by Ana', { is_public: true });
    expect(titles(await w.recipes.list(w.jordan))).toEqual(ALL);
    for (const r of [shareds, anas]) {
      expect(await refusal(w.recipes.getById(r.id, w.jordan))).toMatchObject({
        code: 'RECIPE_NOT_FOUND',
      });
    }
  });
});

describe('points 6 and 7: a saved allergen hides a library recipe that contains it or may contain it, by every route', () => {
  // Every word a profile can hold for an allergy (src/recipes/allergens.ts, SAVED_ANSWER_ALLERGENS), as the app writes them.
  const WORDS = [
    ...[
      'peanuts',
      'tree_nuts',
      'Tree nuts',
      'dairy',
      'eggs',
      'fish',
      'shellfish',
      'Soy',
      'Sesame',
      'gluten',
    ],
    ...[
      'Nut Allergy',
      'Peanut Allergy',
      'Shellfish Allergy',
      'Egg Allergy',
      'Dairy Allergy',
      'Gluten-Free',
    ],
    ...['No Fish', 'nut_free', 'nuts'],
  ];
  const pairs = WORDS.flatMap((word) =>
    allergensFromRestrictions([word]).map((code) => [word, code] as const),
  );

  it('6: the words above reach all nine allergens', () => {
    expect(WORDS.filter((word) => allergensFromRestrictions([word]).length === 0)).toEqual([]);
    expect(new Set(pairs.map(([, code]) => code))).toEqual(new Set(ALLERGEN_CODES));
  });

  it.each(pairs)(
    '6: saved "%s" hides a library recipe with %s, contained or only "may contain"',
    async (word, code) => {
      for (const lists of [{ contains: [code] }, { may: [code] }]) {
        const w = world();
        const other =
          ALLERGEN_CODES.find((c) => !allergensFromRestrictions([word]).includes(c)) ?? '';
        const listed = w.db.library('listed', { ...lists, tags: ['meal-prep'] });
        const fine = w.db.library('fine', { contains: [other], tags: ['meal-prep'] });
        expect(await routesTo(w, listed)).toEqual(open(listed.id));
        // Saved after the bookmark and after the coach's link: the next read of every route is shut.
        w.db.answers('ana', [word]);
        expect(await routesTo(w, listed)).toEqual(shut);
        expect(await routesTo(w, fine)).toEqual(open(fine.id));
      }
    },
  );

  it('6: Ana saved "Nut Allergy": a recipe that only may contain tree nuts is nowhere, and its address answers 404', async () => {
    const w = world();
    w.db.answers('ana', ['Nut Allergy']);
    expect(titles(await w.recipes.list(w.ana))).toEqual(['apple-oats', 'three-bean-chili']);
    expect(await routesTo(w, w.pesto)).toEqual(shut);
  });

  it('6: no coach, no profile, an empty profile and "Something else" hide nothing', async () => {
    for (const saved of [null, [], ['Something else', 'other', 'Vegetarian', 'No Pork']]) {
      const w = world();
      if (saved) w.db.answers('jordan', saved);
      expect(titles(await w.recipes.list(w.jordan))).toEqual(ALL);
      expect(await refusal(w.recipes.getById(w.pesto.id, w.jordan))).toBe('opened');
    }
  });

  it("7: the own recipe of a person is still never hidden, and one without a creator is nobody's own", async () => {
    const w = world();
    w.db.answers('ana', ['Dairy Allergy']);
    const own = w.db.personal('ana', 'My cheese toast', { allergens: ['dairy'] });
    expect(await refusal(w.recipes.getById(own.id, w.ana))).toBe('opened');
    expect(await refusal(w.recipes.getById(w.pesto.id, w.ana))).toEqual(HIDDEN);
  });
});

describe('points 8 and 9: the list and what leaves the API', () => {
  it('8: one read: the recipes of persons first, newest first, then the library by its key', async () => {
    const w = world();
    w.db.personal('sam', 'Sam older', { is_public: true });
    w.db.personal('ana', 'Ana newer');
    expect(titles(await w.recipes.list(w.ana))).toEqual(['Ana newer', 'Sam older', ...ALL]);
    expect(w.db.recipeReads).toHaveLength(1);
    expect(w.db.recipeReads[0]).toMatchObject({
      orderBy: [
        { library_key: { sort: 'asc', nulls: 'first' } },
        { created_at: 'desc' },
        { id: 'asc' },
      ],
      take: RECIPE_LIST_LIMIT,
    });
  });

  it('9: a library recipe leaves with the fields of any other and its four; who else saved it stays here', async () => {
    const w = world();
    for (const who of ['jordan', 'sam', 'ana']) w.db.save(who, w.pesto);
    // Whatever a row holds: no picture link and no "shared" leaves with a recipe of the app.
    Object.assign(w.pesto, { image_url: 'https://tracker.example.net/a.png' });
    const wanted = {
      ...w.pesto,
      ...{ is_public: false, image_url: null, created_by_id: null, _count: { saved_by: 0 } },
      ...{ library_key: 'tgp/basil-pesto', fiber: 11, allergens: ['dairy', 'tree_nuts'] },
      ...{ allergens_may_contain: ['tree_nuts'], allergens_declared: true },
      source_name: 'One-Pot Meals, November 2022, US Department of Veterans Affairs',
    };
    expect((await w.recipes.list(w.ana)).find((r) => r.id === w.pesto.id)).toEqual(wanted);
    expect(await w.recipes.listSaved(w.ana)).toEqual([wanted]);
    expect(await w.recipes.getById(w.pesto.id, w.ana)).toEqual({
      ...wanted,
      isSaved: true,
      ingredient_lines: [expect.objectContaining({ name: 'rice', quantity: 1, unit: 'cup' })],
    });
  });

  it('9: a recipe of a person keeps its creator and its count, and answers the new keys empty', async () => {
    const w = world();
    const made = await w.recipes.create(w.sam, {
      ...{ title: 'Sam bowl', prepTimeMin: 5, cookTimeMin: 5, servings: 1, isPublic: true },
      ...{ calories: 1, protein: 1, carbs: 1, fat: 1, ingredients: [], instructions: [], tags: [] },
    });
    const empty = { library_key: null, fiber: null, allergens_may_contain: [], source_name: null };
    expect(made).toMatchObject({ ...empty, created_by_id: 'sam', is_public: true });
    await w.recipes.saveRecipe(made.id, w.ana);
    expect(await w.recipes.getById(made.id, w.ana)).toMatchObject({
      ...empty,
      _count: { saved_by: 1 },
    });
  });
});

describe('points 10 and 11: a coach links a library recipe to a meal', () => {
  const meal = (recipe_id: string): CreateMealTemplateDto => ({
    ...{ name: 'Chili night', calories_kcal: 313, protein_g: 17, carbs_g: 48, fats_g: 6 },
    recipe_id,
  });

  it("10: Sam links the own recipe or a library recipe; another person's and a made-up one are refused", async () => {
    const w = world();
    const own = w.db.personal('sam', 'Sam private');
    const kims = w.db.personal('kim', 'Kim shared', { is_public: true });
    const anas = w.db.personal('ana', 'Ana private');
    for (const id of [own.id, w.chili.id]) {
      expect(await w.meals.createTemplate('sam', meal(id))).toMatchObject({ recipe_id: id });
    }
    for (const id of [kims.id, anas.id, 'recipe-nobody-wrote', 'tgp/three-bean-chili', '']) {
      expect(await refusal(w.meals.createTemplate('sam', meal(id)))).toEqual(NOT_LINKED);
    }
    expect(w.db.templates).toHaveLength(2);
  });

  it('10: Jordan opens the linked library recipe from the plan of the day; a private one of Sam gives no link', async () => {
    const w = world();
    const privat = w.db.personal('sam', 'Sam private');
    const kims = w.db.personal('kim', 'Kim shared', { is_public: true });
    w.db.person('jordan', 'student', 'sam');
    w.db.templates = [w.chili, privat, kims].map((r, i) => ({
      id: `meal-${i}`,
      swap_template_ids: [],
      recipe_id: r.id,
    }));
    const day = await w.meals.getTodayForClient('jordan');
    expect(day.assignments[0].daily_meal_plan.slots.map((s: Row) => s.recipe_id)).toEqual([
      w.chili.id,
      null,
      null,
    ]);
  });

  it('11: the link goes for a client whose saved allergen the library recipe lists, and for nobody else', async () => {
    const w = world();
    w.db.person('jordan', 'student', 'sam');
    w.db.templates = [{ id: 'meal-1', swap_template_ids: [], recipe_id: w.pesto.id }];
    w.db.answers('ana', ['nuts']);
    const link = async (who: string) =>
      (await w.meals.getTodayForClient(who)).assignments[0].daily_meal_plan.slots[0].recipe_id;
    expect([await link('ana'), await link('jordan')]).toEqual([null, w.pesto.id]);
  });
});

describe('RECIPES-MORE-BE: a library recipe that left the file is withdrawn, and stays where something points at it', () => {
  it('it is offered no more: not in the list, not in the Prep guide, not for a new link', async () => {
    const w = world();
    expect(titles((await w.prep.getWeeklyPrepGuide(w.jordan, '2026-12-21')).recipes)).toEqual([
      'three-bean-chili',
    ]);
    w.chili.is_public = false;
    for (const who of [w.ana, w.jordan, w.sam])
      expect(titles(await w.recipes.list(who))).toEqual(['apple-oats', 'basil-pesto']);
    expect((await w.prep.getWeeklyPrepGuide(w.jordan, '2026-12-21')).recipes).toEqual([]);
    const meal = { name: 'Night', calories_kcal: 1, protein_g: 1, carbs_g: 1, fats_g: 1 };
    const link = w.meals.createTemplate('sam', { ...meal, recipe_id: w.chili.id });
    expect(await refusal(link)).toEqual(NOT_LINKED);
  });

  it('a bookmark, the page behind it and the day of a plan still open it', async () => {
    const w = world();
    w.db.save('ana', w.chili);
    w.chili.is_public = false;
    expect(await routesTo(w, w.chili)).toEqual({ ...open(w.chili.id), list: false });
  });

  it("Roman's picker and a coach's link ask the same, so neither takes a withdrawn one", () => {
    const w = world();
    const linkable = () =>
      titles(w.db.recipes.filter((r) => w.db.matches(r, linkableRecipesWhere('sam'))));
    w.db.personal('sam', 'Sam private');
    w.db.personal('kim', 'Kim shared', { is_public: true });
    expect(linkable()).toEqual(['three-bean-chili', 'basil-pesto', 'apple-oats', 'Sam private']);
    w.pesto.is_public = false;
    expect(linkable()).toEqual(['three-bean-chili', 'apple-oats', 'Sam private']);
  });

  it('the list holds every recipe of the file, and a hundred that persons wrote', () => {
    expect(readLibrary().length + 100).toBeLessThanOrEqual(RECIPE_LIST_LIMIT);
  });
});
