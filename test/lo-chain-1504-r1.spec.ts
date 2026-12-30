/**
 * AUDIT LO round 1 on #1504, B1: a salad typed with chicken must not be answered by the row "without chicken".
 * The last case is C1 of the same audit (the same root): the exact name of a row must bring that row first.
 */
import { chainAnswer } from '../src/food/chain-foods';

const names = (typed: string) => (chainAnswer(typed)?.foods ?? []).map((f) => f.name);

describe('LO-1504 B1: "with chicken" is not "without chicken"', () => {
  it.each([
    'chick fil a cobb salad with chicken',
    'chick fil a market salad with chicken',
    'chick fil a southwest salad with chicken',
    'chick fil a chicken salad',
    'chick fil a spicy chicken salad',
  ])('%s: the first row holds chicken, or the menu does not answer', (typed) => {
    expect(names(typed)[0] ?? '').not.toMatch(/without chicken/);
  });

  it('a salad typed without chicken keeps its own row first (green today)', () => {
    expect(names('chick fil a cobb salad without chicken')[0]).toBe(
      'Chick-fil-A Cobb Salad without chicken',
    );
  });
});

describe('LO-1504 C1: a row typed by its own name comes first', () => {
  it.each([
    'Chick-fil-A Deluxe Sandwich without cheese',
    'Chick-fil-A Spicy Deluxe Sandwich without cheese',
    'Chick-fil-A Grilled Chicken Club without cheese',
  ])('%s', (name) => {
    expect(names(name)[0]).toBe(name);
  });
});
