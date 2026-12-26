/**
 * LO round 1, B1: the shopping list of the Prep guide names no size of a can, and adds a can of
 * 28 oz to one of 14.5 oz. Every line stands word for word in the recipes that are to come.
 */
import { RecipeLibraryDb } from './utils/recipe-library-db';

async function toBuy(...recipes: string[][]) {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  recipes.forEach((ingredients, i) =>
    db.save('ana', db.library(`r${i + 1}`, { id: `r${i + 1}`, ingredients })),
  );
  return (await db.services().prep.getWeeklyPrepGuide(ana, '2026-12-21')).aggregated_ingredients;
}

const BIG = '1 can diced tomatoes (794 g), 28 oz'; // beef-and-bean-chili
const SMALL = '1 can diced tomatoes (411 g), 14.5 oz, no salt added'; // mexican-meatballs and 7 more

describe('LO B1: a can has a size', () => {
  it('the row of a 28 oz can says so (28 oz or 794 g)', async () => {
    expect(JSON.stringify(await toBuy([BIG]))).toMatch(/28 oz|794 ?g/);
  });

  it('a can of 28 oz and one of 14.5 oz are not "2 cans" of one thing', async () => {
    const rows = await toBuy([BIG], [SMALL]);
    expect(rows.map((r) => [r.name, r.quantity, r.unit])).not.toContainEqual([
      'diced tomatoes',
      2,
      'can',
    ]);
    expect(JSON.stringify(rows)).toMatch(/28 oz|794 ?g/);
  });

  it('two cans of one size are still added', async () => {
    const rows = await toBuy([SMALL], [SMALL]);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ quantity: 2, unit: 'can' });
  });
});
