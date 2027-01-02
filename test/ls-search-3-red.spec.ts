import { amountInFront, parseFoodQuery } from '../src/food/food-query-parser';
import { plainFood } from '../src/food/plain-foods';

/** LS round 1 on SEARCH-3: right at e95e487d, wrong at 0c22b681; and an amount that loses its number. */
const parse = (typed: string) => parseFoodQuery(amountInFront(typed) ?? typed);
const read = (typed: string) => {
  const parsed = parse(typed);
  return plainFood(parsed.foodName, parsed);
};

describe('SEARCH-3, LS round 1', () => {
  // The dried food has a row of its own, which the word search finds: none of these is the fresh raw one.
  it.each(['dried beef', '2 oz dried beef', 'dried cod 100 g', 'dried turkey', 'dry sausage'])(
    'B1: "%s" is not the fresh raw food',
    (typed) => expect(read(typed)).toBeNull(),
  );

  it.each([
    ['2 chicken breasts 4 oz each', 8],
    ['2 steaks 8 oz each', 16],
  ])('C1: "%s" is %s oz or not read, and never one of them', (typed, ounces) => {
    const { quantity, unit } = parse(typed);
    if (unit) expect(quantity).toBe(ounces);
  });
});
