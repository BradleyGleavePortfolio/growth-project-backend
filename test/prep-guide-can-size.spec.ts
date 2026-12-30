/**
 * LS round 1, B1 of growth-project-backend#1428: the shopping list says how big a can is. The lines stand
 * word for word in the recipes to come (beef-and-bean-chili, greens-and-beans-soup, both to cook ahead).
 * How the size is written ("(794 g)" or "28 oz") is left to the fix.
 */
import { RecipeLibraryDb } from './utils/recipe-library-db';

const BIG = '1 can diced tomatoes (794 g), 28 oz';
const SMALL = '1 can diced tomatoes (411 g), 14.5 oz, no salt added';

async function toBuy(...recipes: string[][]) {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  recipes.forEach((ingredients, i) =>
    db.save('ana', db.library(`r${i + 1}`, { id: `r${i + 1}`, ingredients })),
  );
  return (await db.services().prep.getWeeklyPrepGuide(ana, '2026-12-21')).aggregated_ingredients;
}

describe('B1: cans of two sizes on the shopping list', () => {
  it('a 28 oz can and a 14.5 oz can are not two cans of one thing', async () => {
    const rows = await toBuy([BIG], [SMALL]);
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.name).join()).toMatch(/794|28 oz/);
  });

  it('one 28 oz can says that it is the big one', async () => {
    expect((await toBuy([BIG])).map((r) => r.name).join()).toMatch(/794|28 oz/);
  });

  it('cans of one size still add up to one row', async () => {
    const rows = await toBuy(
      ['1 can black beans (250 g), 15 oz, drained and rinsed'],
      ['2 cans black beans (500 g), 15 oz each, drained and rinsed'],
    );
    expect(rows.map((r) => [r.quantity, r.unit])).toEqual([[3, 'can']]);
  });
});
