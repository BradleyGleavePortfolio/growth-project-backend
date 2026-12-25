/** RECIPE-LINES-BE point 5: the page of one recipe has its lines read; no other answer changes. */
jest.mock('../src/common/ingredient-line', () => jest.requireActual('../src/common/zzm4-ingredient-line'));
import { RecipeLibraryDb } from './utils/recipe-library-db';

const LINES = [
  '1 1/2 cups onion (240 g), diced',
  '1/0 cup milk',
  'salt to taste',
  '1 can diced tomatoes (794 g), 28 oz',
];

function world(ingredients: string[]) {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  const recipe = db.library('chili', { ingredients });
  return { db, ana, recipe, recipes: db.services().recipes };
}

describe('BREAK 4 no-size-read: point 5: the lines of a recipe', () => {
  it('stand on its page, one for each ingredient in the same order, beside the old ones', async () => {
    const { ana, recipe, recipes } = world(LINES);
    const none = { amount: null, note: null, size: null, grams: null, quantity: null, unit: '' };
    const page = await recipes.getById(recipe.id, ana);
    expect(page.ingredients).toEqual(LINES);
    expect(page).toHaveProperty('ingredient_lines', [
      {
        name: 'onion',
        amount: '1 1/2 cups',
        note: 'diced',
        size: null,
        grams: 240,
        quantity: 1.5,
        unit: 'cup',
      },
      { ...none, name: '1/0 cup milk' },
      { ...none, name: 'salt to taste' },
      {
        ...{ name: 'diced tomatoes', amount: '1 can', note: '28 oz', size: '28 oz' },
        ...{ grams: 794, quantity: 1, unit: 'can' },
      },
    ]);
  });

  it('are an empty list for a recipe without ingredients', async () => {
    const { ana, recipe, recipes } = world([]);
    expect(await recipes.getById(recipe.id, ana)).toHaveProperty('ingredient_lines', []);
  });

  it('are not in the list, the saved list, what POST answers, or the row', async () => {
    const { db, ana, recipe, recipes } = world(LINES);
    db.save('ana', recipe);
    await recipes.getById(recipe.id, ana);
    const made = await recipes.create(ana, {
      ...{ title: 'Ana bowl', prepTimeMin: 5, cookTimeMin: 5, servings: 1, ingredients: LINES },
      ...{ calories: 1, protein: 1, carbs: 1, fat: 1, instructions: [], tags: [] },
    });
    const others = [...(await recipes.list(ana)), ...(await recipes.listSaved(ana)), made];
    expect(others).toHaveLength(4);
    for (const r of [...others, ...db.recipes]) expect(r).not.toHaveProperty('ingredient_lines');
  });
});
