/**
 * RECIPES-BE points 12 and 13: which recipes the Prep guide takes. The first that is not empty: what the
 * viewer saved last, the newest recipes of persons, three library recipes to cook ahead that fit the
 * viewer's allergens and diet, three others each week.
 */
import { PrepGuideController } from '../src/prep-guide/prep-guide.controller';
import { RecipeLibraryDb, Row, titles } from './utils/recipe-library-db';

const WEEK = '2026-12-21';
const letters = (n: number) =>
  Array.from({ length: n }, (_, i) => `r${String(i + 1).padStart(2, '0')}`);

/** Jordan has no coach; `n` library recipes to cook ahead stand ready, r01, r02 and so on. */
function world(n = 0, tags: string[] = []) {
  const db = new RecipeLibraryDb();
  const sam = db.person('sam', 'coach');
  const ana = db.person('ana', 'student', 'sam');
  const jordan = db.person('jordan', 'student');
  // Not one written in the order of its key: the guide must sort.
  for (const slug of letters(n).reverse()) db.library(slug, { tags: ['meal-prep', ...tags] });
  const { prep } = db.services();
  const guide = async (who = jordan, week = WEEK) => {
    const g = await prep.getWeeklyPrepGuide(who, week);
    return {
      source: g.source as string,
      titles: titles(g.recipes),
      recipes: g.recipes as readonly Row[],
    };
  };
  return { db, sam, ana, jordan, prep, guide };
}

describe('point 12: the first source that is not empty', () => {
  it('12a: Ana saved four recipes: the guide shows those four, the last saved first', async () => {
    const w = world(6);
    const shared = w.db.personal('sam', 'Shared by Sam', { is_public: true });
    const [a, b, c] = w.db.recipes;
    for (const r of [a, b, shared, c]) w.db.save('ana', r);
    expect(await w.guide(w.ana)).toMatchObject({
      source: 'saved',
      titles: [c.title, 'Shared by Sam', b.title, a.title],
    });
  });

  it('12a: never more than the last six, and one that is hidden now takes no place', async () => {
    const w = world(9);
    const nuts = w.db.library('nut-bar', { may: ['tree_nuts'] });
    for (const r of w.db.recipes) w.db.save('jordan', r);
    expect((await w.guide()).titles).toHaveLength(6);
    expect((await w.guide()).titles[0]).toBe(nuts.title);
    w.db.answers('jordan', ['nuts']);
    expect((await w.guide()).titles).toEqual(['r01', 'r02', 'r03', 'r04', 'r05', 'r06']);
  });

  it('12a: a bookmark of a recipe nobody shows any more does not keep the guide empty', async () => {
    const w = world(3);
    w.db.save('jordan', w.db.personal('sam', 'Of a former coach', { is_public: true }));
    expect(await w.guide()).toMatchObject({ source: 'suggested', titles: ['r01', 'r02', 'r03'] });
  });

  it('12b: nothing saved: the six newest recipes of persons, never one of the library, with the source of today', async () => {
    const w = world(6);
    for (const n of [1, 2, 3, 4, 5, 6, 7]) w.db.personal('sam', `Sam ${n}`, { is_public: true });
    w.db.library('newest-of-all', { tags: ['meal-prep'] });
    expect(await w.guide(w.ana)).toMatchObject({
      source: 'library',
      titles: ['Sam 7', 'Sam 6', 'Sam 5', 'Sam 4', 'Sam 3', 'Sam 2'],
    });
    expect((await w.guide(w.sam)).source).toBe('library');
  });

  it('12c: otherwise three to cook ahead, apart in the alphabet; the same week the same, the next week three others', async () => {
    const w = world(43);
    w.db.library('a-snack-now', { tags: ['snack'] });
    const now = await w.guide();
    expect(now.source).toBe('suggested');
    const places = now.titles.map((t) => letters(43).indexOf(String(t)));
    expect(places.every((p) => p >= 0)).toBe(true);
    // 43 fit, so the places stand floor(43 / 3) = 14 apart, round the end of the list.
    expect([(places[0] + 14) % 43, (places[0] + 28) % 43]).toEqual([places[1], places[2]]);
    // 21 December 2026 lies in week 2972 since 1970.
    expect(places[0]).toBe(2972 % 43);
    expect((await w.guide()).titles).toEqual(now.titles);
    const next = await w.guide(w.jordan, '2026-12-28');
    expect(next.titles.filter((t) => now.titles.includes(t))).toEqual([]);
  });

  it.each([0, 1, 2, 3, 4, 5, 6, 7, 43])(
    '12c: %i that fit: over 60 weeks never one twice, never none where one fits',
    async (n) => {
      const w = world(n);
      const seen = new Set<unknown>();
      let last: unknown[] = [];
      for (let i = 0; i < 60; i++) {
        const week = new Date(Date.UTC(2026, 11, 21 + 7 * i)).toISOString().slice(0, 10);
        const { titles: three, source } = await w.guide(w.jordan, week);
        expect(three).toHaveLength(Math.min(n, 3));
        expect(new Set(three).size).toBe(three.length);
        // An empty guide keeps the word of today, so a phone says what it says today.
        expect(source).toBe(n === 0 ? 'library' : 'suggested');
        if (n >= 6) expect(three.filter((t) => last.includes(t))).toEqual([]);
        last = three;
        three.forEach((t) => seen.add(t));
      }
      // Nobody waits for ever for one of them.
      expect(seen.size).toBe(n);
    },
  );

  it('12c: a week over the turn of the year, one of 2020, one before 1970 and one that is no date', async () => {
    const w = world(43);
    const at = async (week: string) =>
      letters(43).indexOf(String((await w.guide(w.jordan, week)).titles[0]));
    expect(await at('2026-12-28')).toBe(2973 % 43);
    expect(await at('2027-01-04')).toBe(2974 % 43);
    expect(await at('2020-01-06')).toBe(2609 % 43);
    expect(await at('1969-12-22')).toBe(41);
    for (const none of ['abc', '', '2026-13-45']) expect(await at(none)).toBe(0);
  });

  it('12c: without ?week the guide is the one of the Monday it names', async () => {
    const w = world(43);
    type Request = Parameters<PrepGuideController['getWeeklyGuide']>[0];
    const request: unknown = { user: w.jordan };
    const g = await new PrepGuideController(w.prep).getWeeklyGuide(request as Request);
    expect(new Date(g.week_start).getUTCDay()).toBe(1);
    expect(titles(g.recipes)).toEqual((await w.guide(w.jordan, g.week_start)).titles);
    expect(g).toMatchObject({ source: 'suggested', week_filter_applied: false });
  });

  it('12: each recipe says whose it is and what it may contain; what was there stands as it was', async () => {
    const w = world();
    w.db.library('chili', { contains: ['soy'], may: ['gluten'], tags: ['meal-prep'] });
    const { recipes } = await w.guide();
    expect(recipes).toEqual([
      {
        ...{
          id: 'recipe-1',
          title: 'chili',
          image_url: null,
          prep_time_min: 10,
          cook_time_min: 20,
          servings: 4,
        },
        ...{ calories: 313, protein: 17, carbs: 48, fat: 6, tags: ['meal-prep'] },
        ...{ allergens: ['soy', 'gluten'], allergens_declared: true },
        ...{ library_key: 'tgp/chili', allergens_may_contain: ['gluten'] },
      },
    ]);
    w.db.personal('jordan', 'My rice');
    expect((await w.guide()).recipes[0]).toMatchObject({
      library_key: null,
      allergens_may_contain: [],
    });
    expect(await w.prep.getWeeklyPrepGuide(w.jordan, WEEK)).toMatchObject({
      ...{ week_filter_applied: false, week_start: WEEK, prep_day_suggestions: [] },
      aggregated_ingredients: [{ name: 'rice', quantity: 1, unit: 'cup' }],
    });
  });

  it('12c: the three leave out what lists a saved allergen, contained or not sure', async () => {
    const w = world();
    w.db.library('has-soy', { contains: ['soy'], tags: ['meal-prep'] });
    w.db.library('may-soy', { may: ['soy'], tags: ['meal-prep'] });
    w.db.library('no-soy', { tags: ['meal-prep'] });
    w.db.answers('jordan', ['Soy']);
    expect((await w.guide()).titles).toEqual(['no-soy']);
  });
});

describe('point 13: the saved diet cuts the three, and nothing else', () => {
  const FOOD: Record<string, { tags?: string[]; contains?: string[]; may?: string[] }> = {
    beans: { tags: ['vegan', 'vegetarian', 'pescatarian'] },
    cheese: { tags: ['vegetarian', 'pescatarian'], contains: ['dairy'] },
    salmon: { tags: ['pescatarian'], contains: ['fish', 'dairy'] },
    shrimp: { tags: ['pescatarian'], contains: ['shellfish'] },
    broth: { may: ['shellfish'] },
    chicken: {},
    'chicken in cream': { contains: ['dairy'] },
    // A brand may add it; whoever keeps kosher buys one that does not.
    'chicken in stock': { may: ['dairy'] },
    ham: { tags: ['has-pork'] },
    steak: { tags: ['has-beef'] },
  };
  const ALL = Object.keys(FOOD);
  const but = (...out: string[]) => ALL.filter((f) => !out.includes(f));

  /** Every dish the guide gives over the weeks for these answers. */
  async function offered(
    restrictions: unknown[],
    pattern: string | null = null,
  ): Promise<string[]> {
    const w = world();
    for (const [slug, food] of Object.entries(FOOD)) {
      w.db.library(slug, { ...food, tags: ['meal-prep', ...(food.tags ?? [])] });
    }
    w.db.answers('jordan', restrictions, pattern);
    const seen = new Set<unknown>();
    for (let i = 0; i < 9; i++) {
      const week = new Date(Date.UTC(2026, 11, 21 + 7 * i)).toISOString().slice(0, 10);
      (await w.guide(w.jordan, week)).titles.forEach((t) => seen.add(t));
    }
    // GET /recipes is not cut by a diet: the phone does that and can show all.
    expect(await w.db.services().recipes.list(w.jordan)).toHaveLength(ALL.length);
    return ALL.filter((f) => seen.has(f));
  }

  it.each<[string, unknown[], string | null, string[]]>([
    ['vegan as a restriction', ['Vegan'], null, ['beans']],
    ['vegan as the pattern', [], 'vegan', ['beans']],
    ['vegetarian, folded', ['  VEGETARIAN '], null, ['beans', 'cheese']],
    ['pescatarian', [], 'pescatarian', ['beans', 'cheese', 'salmon', 'shrimp']],
    ['the strictest of two wins', ['Vegetarian'], 'vegan', ['beans']],
    ['the strictest of two wins, the other way round', ['vegan'], 'pescatarian', ['beans']],
    ['No Pork', ['No Pork'], null, but('ham')],
    ['pork', ['pork'], null, but('ham')],
    ['Halal only', ['Halal only'], null, but('ham')],
    ['halal', ['halal'], null, but('ham')],
    // No pork, no shellfish, and no meat with dairy; cheese without meat and fish with dairy stay.
    ['Kosher only', ['Kosher only'], null, but('ham', 'shrimp', 'broth', 'chicken in cream')],
    ['kosher', ['kosher'], null, but('ham', 'shrimp', 'broth', 'chicken in cream')],
    ['kosher as an older pattern', [], 'kosher', but('ham', 'shrimp', 'broth', 'chicken in cream')],
    ['No Beef', ['No Beef'], null, but('steak')],
    ['no_beef and no-pork', ['no_beef', 'no-pork'], null, but('steak', 'ham')],
    ['a diet and a word together', ['No Pork', 'Vegetarian'], null, ['beans', 'cheese']],
    ['words that say nothing here', ['No Spicy', 'Something else', 'other', 7, null], 'keto', ALL],
    ['none', [], 'none', ALL],
    ['nothing saved', [], null, ALL],
  ])('13: %s', async (_name, restrictions, pattern, wanted) => {
    expect(await offered(restrictions, pattern)).toEqual(wanted);
  });

  it('13: Jordan saved nothing and is vegetarian: three vegetarian recipes, three others next week', async () => {
    const w = world(9, ['vegetarian']);
    for (const meat of ['a-ham', 'b-ham', 'z-ham'])
      w.db.library(meat, { tags: ['meal-prep', 'has-pork'] });
    w.db.answers('jordan', [], 'vegetarian');
    const [now, next] = [await w.guide(), await w.guide(w.jordan, '2026-12-28')];
    expect(now.source).toBe('suggested');
    const both = [...now.titles, ...next.titles];
    expect(new Set(both).size).toBe(6);
    expect(both.every((t) => letters(9).includes(String(t)))).toBe(true);
  });

  it('13: what a person saved or a coach shares is not cut by a diet: somebody chose it', async () => {
    const w = world();
    w.db.answers('ana', ['Vegan']);
    const roast = w.db.personal('sam', 'Sunday roast', { is_public: true, tags: ['has-beef'] });
    expect(await w.guide(w.ana)).toMatchObject({ source: 'library', titles: ['Sunday roast'] });
    w.db.save('ana', roast);
    expect(await w.guide(w.ana)).toMatchObject({ source: 'saved', titles: ['Sunday roast'] });
  });
});
