/**
 * LO round 1, C1: an amount that goes on after a space is cut in two, though the body of the pull
 * request says that such a line stands whole. On the list a count of 1 is not shown, so
 * "1 1/2-2 lb chicken thighs" reads "1/2-2 lb chicken thighs" there.
 */
import { readIngredientLine } from '../src/common/ingredient-line';

describe('LO C1: a line nobody can read stands whole, never half', () => {
  it.each([
    '1 1/2-2 lb chicken thighs',
    '1 1/2-inch piece ginger, grated',
    '1 \u00BD cups milk',
    '2 \u00BC cups flour, sifted',
    '1 1\u20442 cups milk',
    '1 to 2 cups spinach',
    '2 or 3 cloves garlic, minced',
    '1 - 2 cups oats, dry',
    '1 \u2013 2 cups oats, dry',
    '1 and 1/2 cups flour',
    '1 & 1/2 cups flour',
  ])('%s', (line) => {
    const { name, amount, quantity, note } = readIngredientLine(line);
    // Either the whole amount is read, or nothing is: never the first number alone.
    if (amount === null) expect([name, note]).toEqual([line, null]);
    else expect([line, amount, quantity]).not.toEqual([line, line[0], Number(line[0])]);
  });
});
