import { readIngredientLine } from '../src/common/ingredient-line';
import { RecipeLibraryDb } from './utils/recipe-library-db';

async function toBuy(...ingredients: string[]) {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  db.save('ana', db.library('r1', { id: 'r1', ingredients }));
  const { aggregated_ingredients } = await db.services().prep.getWeeklyPrepGuide(ana, '2026-12-21');
  for (const r of aggregated_ingredients)
    expect(Object.keys(r).sort()).toEqual(['name', 'quantity', 'recipe_ids', 'unit']);
  return aggregated_ingredients.map((r) => [r.name, r.quantity, r.unit]);
}

describe('HOLDS', () => {
  it.each([
    '1 400g tin chopped tomatoes',
    '2 x 400g tins chopped tomatoes',
    '2 tbsp + 1 tsp olive oil',
    '1 to 2 tbsp olive oil',
    '200g/7oz chicken breast',
    '1 lb (450 g) ground beef',
    '1/3 - 1/2 cup water',
    '1 cup or 1 can corn',
    '3 100 g fish fillets',
    '1 cup, plus 2 tbsp flour',
  ])('whole: %s', (line) => {
    const { name, amount, quantity, size } = readIngredientLine(line);
    expect({ name, amount, quantity, size }).toEqual({ name: line, amount: null, quantity: null, size: null });
  });
  it.each([
    ['1 can (15 oz) black beans, drained', '(15 oz) black beans', 1, 'can', null, 'drained'],
    ['2 cans of tuna, 5 oz each, drained', 'tuna', 2, 'can', '5 oz', '5 oz each, drained'],
    ['1 whole chicken, 3 1/2 lb', 'whole chicken', 1, '', '3 1/2 lb', '3 1/2 lb'],
    ['1 box pasta, 16 oz', 'box pasta', 1, '', '16 oz', '16 oz'],
    ['1 lb. ground turkey, 93/7', 'ground turkey', 1, 'lb', null, '93/7'],
    ['2 cups of off-season berries', 'off-season berries', 2, 'cup', null, null],
  ])('read: %s', (line, name, quantity, unit, size, note) => {
    expect(readIngredientLine(line)).toMatchObject({ name, quantity, unit, size, note });
  });
  it('sized and unsized, one and many', async () => {
    expect(
      await toBuy('1 can corn, 15 oz', '1 can corn', '2 cans Corn, 15 OZ each', '1 egg', '2 eggs', '1 wrap, 8-inch', '2 wraps, 8-inch', '3 wraps, 10-inch'),
    ).toEqual([
      ['corn, 15 oz', 3, 'can'],
      ['corn', 1, 'can'],
      ['eggs', 3, ''],
      ['wraps, 8-inch', 3, ''],
      ['wraps, 10-inch', 3, ''],
    ]);
  });
});

describe('PROBE two sizes in other words are not added', () => {
  it.each([
    ['1 can diced tomatoes, 28 ounces', '1 can diced tomatoes, 14.5 ounces'],
    ['1 bag potatoes, 5 lbs', '1 bag potatoes, 10 lbs'],
    ['1 can coconut milk, 13.5 fl oz', '1 can coconut milk, 5.5 fl oz'],
    ['1 can diced tomatoes, drained, 28 oz', '1 can diced tomatoes, drained, 14.5 oz'],
  ])('%s | %s', async (a, b) => {
    expect(await toBuy(a, b)).toHaveLength(2);
  });
  it('1 lb 13 oz is not 1 lb', () =>
    expect(readIngredientLine('1 can baked beans, 1 lb 13 oz').size).not.toBe('1 lb'));
  it('a cut is no size', () =>
    expect(readIngredientLine('2 onions, 1/2 inch dice').size).toBeNull());
});
