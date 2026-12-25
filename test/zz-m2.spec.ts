/**
 * RECIPE-LINES-BE points 6 and 7: what the Prep guide sends a person to the shop for. Each list of
 * lines is one recipe that Ana saved, r1 first.
 */
jest.mock('../src/prep-guide/prep-guide.service', () => jest.requireActual('../src/prep-guide/zzm2-prep-guide.service'));
import { RecipeLibraryDb } from './utils/recipe-library-db';

async function toBuy(...recipes: string[][]) {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  const rows = recipes.map((ingredients, i) =>
    db.library(`r${i + 1}`, { id: `r${i + 1}`, ingredients }),
  );
  // The guide shows the last saved first.
  for (const row of [...rows].reverse()) db.save('ana', row);
  return (await db.services().prep.getWeeklyPrepGuide(ana, '2026-12-21')).aggregated_ingredients;
}
const row = (name: string, quantity: number, unit = '', recipe_ids = ['r1', 'r2']) => ({
  name,
  quantity,
  unit,
  recipe_ids,
});

describe('BREAK 2 size-not-in-the-key: the shopping list of the Prep guide', () => {
  it('point 6: reads "1 1/2 cups", grams and a note, and adds one name in one unit', async () => {
    expect(
      await toBuy(
        ['1 1/2 cups onion (240 g), diced', '600g chicken breast, cubed'],
        ['1/2 cup Onion (80 g), chopped', '1 lb chicken breast'],
      ),
    ).toEqual([
      row('onion', 2, 'cup'),
      row('chicken breast', 600, 'g', ['r1']),
      row('chicken breast', 1, 'lb', ['r2']),
    ]);
  });

  it('point 6: a cup and a tablespoon of the same thing stay two rows', async () => {
    expect(await toBuy(['1 cup honey', '1 tbsp honey', '1 tsp honey'])).toEqual([
      row('honey', 1, 'cup', ['r1']),
      row('honey', 1, 'tbsp', ['r1']),
      row('honey', 1, 'tsp', ['r1']),
    ]);
  });

  it.each([
    ['1 egg (50 g)', '2 eggs (100 g)', 'eggs'],
    ['2 eggs', '1 egg', 'eggs'],
    ['1 Banana, ripe', '2 bananas', 'bananas'],
    ['1 potato', '2 potatoes', 'potatoes'],
    ['2 potatoes', '1 potato', 'potatoes'],
    ['1 glass', '2 glasses', 'glasses'],
  ])('point 6: %s and %s are one row, %s', async (first, second, name) => {
    expect(await toBuy([first], [second])).toEqual([row(name, 3)]);
  });

  it('point 6: one, many and one again stay one row, where the first one stood', async () => {
    expect(await toBuy(['1 egg', '1 cup rice'], ['2 eggs', '1 egg', '3 eggs'])).toEqual([
      row('eggs', 7),
      row('rice', 1, 'cup', ['r1']),
    ]);
  });

  it('point 6: no other guess: with a unit, or with another ending, two names stay two', async () => {
    expect(await toBuy(['1 cup onion', '1 cherry'], ['1 cup onions', '2 cherries'])).toEqual([
      row('onion', 1, 'cup', ['r1']),
      row('cherry', 1, '', ['r1']),
      row('onions', 1, 'cup', ['r2']),
      row('cherries', 2, '', ['r2']),
    ]);
  });

  it('point 6: a line without an amount counts 1; one nobody can read stands as it was written', async () => {
    expect(await toBuy(['salt to taste', '1/0 cup milk', '1-2 cups oats, dry'])).toEqual([
      row('salt to taste', 1, '', ['r1']),
      row('1/0 cup milk', 1, '', ['r1']),
      row('1-2 cups oats, dry', 1, '', ['r1']),
    ]);
  });

  it('sizes: a 28 oz can and a 14.5 oz can are two rows, and each says which it is', async () => {
    expect(
      await toBuy(
        ['1 can diced tomatoes (794 g), 28 oz'],
        ['1 can diced tomatoes (411 g), 14.5 oz, no salt added'],
      ),
    ).toEqual([
      row('diced tomatoes, 28 oz', 1, 'can', ['r1']),
      row('diced tomatoes, 14.5 oz', 1, 'can', ['r2']),
    ]);
  });

  it('sizes: "15 oz each" and "15 OZ" are one size, and equal sizes are added', async () => {
    expect(
      await toBuy(
        ['2 cans chickpeas (506 g), 15 oz each, drained and rinsed'],
        ['1 can chickpeas (253 g), 15 OZ, drained, liquid kept'],
      ),
    ).toEqual([row('chickpeas, 15 oz', 3, 'can')]);
  });

  it('sizes: tortillas of 8 and of 10 inches are two rows; one and many of a size are one', async () => {
    expect(
      await toBuy(
        ['1 whole wheat tortilla (45 g), 8-inch', '3 whole wheat tortillas (210 g), 10-inch'],
        ['4 whole wheat tortillas (180 g), 8-inch'],
      ),
    ).toEqual([
      row('whole wheat tortillas, 8-inch', 5),
      row('whole wheat tortillas, 10-inch', 3, '', ['r1']),
    ]);
  });

  it('sizes: a can that says none is not added to one that does', async () => {
    expect(await toBuy(['1 can corn', '1 can corn, 15 oz'])).toEqual([
      row('corn', 1, 'can', ['r1']),
      row('corn, 15 oz', 1, 'can', ['r1']),
    ]);
  });

  it('point 7: nobody is sent to the shop for water, ice cubes or cooking spray', async () => {
    expect(
      await toBuy([
        ...['2 cups water (480 g)', '1 tbsp Water', '1/2 cup ice cubes (120 g)', 'Ice cubes'],
        ...['cooking spray', 'Cooking Spray (1 g), for the tin'],
        ...['1 can tuna in water (113 g), 5 oz, drained', '1 cup water chestnuts'],
      ]),
    ).toEqual([
      row('tuna in water, 5 oz', 1, 'can', ['r1']),
      row('water chestnuts', 1, 'cup', ['r1']),
    ]);
  });
});
