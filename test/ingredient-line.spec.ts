/**
 * RECIPE-LINES-BE points 1 to 4: one line of a recipe, read into its parts. The lines of the first
 * table stand word for word in the recipes that are to come.
 */
import { readIngredientLine } from '../src/common/ingredient-line';
import { canonicalIngredientUnit } from '../src/common/ingredient-unit';

type Row = [
  line: string,
  name: string,
  amount: string | null,
  note: string | null,
  grams: number | null,
  quantity: number | null,
  unit: string,
  // Left out where the line gives none.
  size?: string,
];

const read = (line: string) => {
  const { name, amount, note, grams, quantity, unit, size, ...more } = readIngredientLine(line);
  expect(more).toEqual({});
  return [line, name, amount, note, grams, quantity, unit, ...(size === null ? [] : [size])];
};
/** The line stands as it was written: it is the name, and nothing else is known. */
const whole = (line: string, name = line): Row => [line, name, null, null, null, null, ''];

const FROM_THE_RECIPES: Row[] = [
  ['1 1/2 cups onion (240 g), diced', 'onion', '1 1/2 cups', 'diced', 240, 1.5, 'cup'],
  ['2 eggs (100 g)', 'eggs', '2', null, 100, 2, ''],
  ['1/2 cup rolled oats (40 g)', 'rolled oats', '1/2 cup', null, 40, 0.5, 'cup'],
  ['1/2 cup lowfat milk (122 g), 1%', 'lowfat milk', '1/2 cup', '1%', 122, 0.5, 'cup'],
  ['1/4 tsp ground cinnamon', 'ground cinnamon', '1/4 tsp', null, null, 0.25, 'tsp'],
  ['4 tbsp hemp hearts (40 g)', 'hemp hearts', '4 tbsp', null, 40, 4, 'tbsp'],
  ['1/8 tsp salt', 'salt', '1/8 tsp', null, null, 0.125, 'tsp'],
  ['1 1/2 tsp olive oil (7 g)', 'olive oil', '1 1/2 tsp', null, 7, 1.5, 'tsp'],
  ['1 egg (50 g)', 'egg', '1', null, 50, 1, ''],
  ['1/2 apple (91 g), medium, sliced', 'apple', '1/2', 'medium, sliced', 91, 0.5, ''],
  [
    '12 oz whole grain pasta (340 g), uncooked',
    'whole grain pasta',
    '12 oz',
    'uncooked',
    340,
    12,
    'oz',
  ],
  [
    '2 lb chicken breast (907 g), boneless, skinless, cut into 2-inch pieces',
    'chicken breast',
    '2 lb',
    'boneless, skinless, cut into 2-inch pieces',
    907,
    2,
    'lb',
  ],
  ['3 cloves garlic (9 g), minced', 'garlic', '3 cloves', 'minced', 9, 3, 'clove'],
  ['8 slices whole grain bread (256 g)', 'whole grain bread', '8 slices', null, 256, 8, 'slice'],
  [
    '1 can tuna in water (113 g), 5 oz, drained',
    'tuna in water',
    '1 can',
    '5 oz, drained',
    113,
    1,
    'can',
    '5 oz',
  ],
  [
    '1 bag frozen carrot, onion and celery mix (312 g), 11 oz',
    'frozen carrot, onion and celery mix',
    '1 bag',
    '11 oz',
    312,
    1,
    'bag',
    '11 oz',
  ],
  [
    '2 bags cauliflower rice (624 g), 11 oz each',
    'cauliflower rice',
    '2 bags',
    '11 oz each',
    624,
    2,
    'bag',
    '11 oz',
  ],
  [
    '1 pouch cooked salmon (71 g), 2.5 oz',
    'cooked salmon',
    '1 pouch',
    '2.5 oz',
    71,
    1,
    'pouch',
    '2.5 oz',
  ],
  [
    '1 packet dry onion soup mix (28 g), 1 oz',
    'dry onion soup mix',
    '1 packet',
    '1 oz',
    28,
    1,
    'packet',
    '1 oz',
  ],
  ['1 pinch black pepper', 'black pepper', '1 pinch', null, null, 1, 'pinch'],
  [
    '1 block soft tofu (397 g), 14 oz, drained',
    'soft tofu',
    '1 block',
    '14 oz, drained',
    397,
    1,
    'block',
    '14 oz',
  ],
  [
    '1/2 bunch fresh parsley (30 g), long stems removed',
    'fresh parsley',
    '1/2 bunch',
    'long stems removed',
    30,
    0.5,
    'bunch',
  ],
  [
    '1 container vanilla nonfat Greek yogurt (150 g), 5.3 oz',
    'vanilla nonfat Greek yogurt',
    '1 container',
    '5.3 oz',
    150,
    1,
    'container',
    '5.3 oz',
  ],
  [
    '1 package cooked Italian chicken sausage (340 g), 12 oz, sliced',
    'cooked Italian chicken sausage',
    '1 package',
    '12 oz, sliced',
    340,
    1,
    'package',
    '12 oz',
  ],
  [
    '3 sheets seaweed snack (1 g), small, crumbled',
    'seaweed snack',
    '3 sheets',
    'small, crumbled',
    1,
    3,
    'sheet',
  ],
  [
    '2 links turkey breakfast sausage (56 g), cooked, sliced',
    'turkey breakfast sausage',
    '2 links',
    'cooked, sliced',
    56,
    2,
    'link',
  ],
  ['1/4 tsp dried rosemary, ground', 'dried rosemary', '1/4 tsp', 'ground', null, 0.25, 'tsp'],
  ['1 whole wheat pita (64 g), cut in half', 'whole wheat pita', '1', 'cut in half', 64, 1, ''],
  ['cooking spray, for the mug', 'cooking spray', null, 'for the mug', null, null, ''],
  ['cooking spray (1 g), for the tin', 'cooking spray', null, 'for the tin', 1, null, ''],
];

// prettier-ignore
const BY_A_PERSON: Row[] = [
  ['600g chicken breast, cubed', 'chicken breast', '600g', 'cubed', null, 600, 'g'],
  ['1.5 cups milk', 'milk', '1.5 cups', null, null, 1.5, 'cup'],
  ['2cups jasmine rice (dry)', 'jasmine rice (dry)', '2cups', null, null, 2, 'cup'],
  ['1 Tbsp. olive oil', 'olive oil', '1 Tbsp.', null, null, 1, 'tbsp'],
  ['2 tablespoons olive oil', 'olive oil', '2 tablespoons', null, null, 2, 'tbsp'],
  ['2 teaspoons olive oil', 'olive oil', '2 teaspoons', null, null, 2, 'tsp'],
  ['  1 cup rice (180g) cooked ', 'rice', '1 cup', 'cooked', 180, 1, 'cup'],
  ['1 cup rice (12.5 g)', 'rice', '1 cup', null, 12.5, 1, 'cup'],
  ['1 cup mixed nuts (raw)', 'mixed nuts (raw)', '1 cup', null, null, 1, 'cup'],
  ['2 14 oz cans tomatoes', '14 oz cans tomatoes', '2', null, null, 2, ''],
  ['1 clove garlic,', 'garlic', '1 clove', null, null, 1, 'clove'],
  ['salt to taste', 'salt to taste', null, null, null, null, ''],
  ['a pinch of salt', 'a pinch of salt', null, null, null, null, ''],
];

const NOT_A_UNIT: Row[] = [
  ['2 canned beans', 'canned beans', '2', null, null, 2, ''],
  ['1 linked sausage', 'linked sausage', '1', null, null, 1, ''],
  ['3 bagels', 'bagels', '3', null, null, 3, ''],
  ['1 constructor cake', 'constructor cake', '1', null, null, 1, ''],
];

const NO_AMOUNT: Row[] = [
  whole('1/0 cup milk'),
  whole('1 1/0 cups milk'),
  whole('0 cups milk, cold'),
  whole('-1 cup milk'),
  whole('1-2 cups milk, cold'),
  whole('1234567 g rice, dry'),
  whole('1,5 cups milk'),
  whole('2x eggs'),
  whole('\u00BD cup milk, warm'),
  whole('1 1/2'),
  whole('1 cup'),
  whole('1 cup (240 g)'),
  whole('', ''),
  whole('   ', ''),
];

// The size of one piece: only where a line counts packs or things, and only a number with a unit.
const SIZES: Row[] = [
  [
    '2 cans chickpeas (506 g), 15 oz each, drained and rinsed',
    'chickpeas',
    '2 cans',
    '15 oz each, drained and rinsed',
    506,
    2,
    'can',
    '15 oz',
  ],
  [
    '8 corn tortillas (208 g), 6-inch, warmed',
    'corn tortillas',
    '8',
    '6-inch, warmed',
    208,
    8,
    '',
    '6-inch',
  ],
  ['4 salmon fillets (454 g), 4 oz each', 'salmon fillets', '4', '4 oz each', 454, 4, '', '4 oz'],
  ['2 beef roasts, 1 1/2 lb each', 'beef roasts', '2', '1 1/2 lb each', null, 2, '', '1 1/2 lb'],
  ['1 potato (255 g), medium, 9 oz', 'potato', '1', 'medium, 9 oz', 255, 1, ''],
  ['2 potatoes, 2 large', 'potatoes', '2', '2 large', null, 2, ''],
  ['1 can corn, drained', 'corn', '1 can', 'drained', null, 1, 'can'],
  // As a coach writes it (SHOP-V1-BE-1): the weight of one pack in brackets, or the size behind another word.
  ['1 can tomatoes (400 g)', 'tomatoes', '1 can', null, 400, 1, 'can', '400 g'],
  ['1 can tomatoes (400 g), chopped', 'tomatoes', '1 can', 'chopped', 400, 1, 'can', '400 g'],
  ['1 can beans, drained, 15 oz', 'beans', '1 can', 'drained, 15 oz', null, 1, 'can', '15 oz'],
  [
    '2 cans beans, drained, 15 oz each',
    'beans',
    '2 cans',
    'drained, 15 oz each',
    null,
    2,
    'can',
    '15 oz',
  ],
  // The weight of two may be of both or of each: nobody says, so there is no size. A food that is weighed or counted
  // is no pack, and a word with a number in it is no size.
  ['2 cans tomatoes (800 g)', 'tomatoes', '2 cans', null, 800, 2, 'can'],
  ['1 zucchini (196 g)', 'zucchini', '1', null, 196, 1, ''],
  [
    '1 block tofu, drained, 1 inch cubes',
    'tofu',
    '1 block',
    'drained, 1 inch cubes',
    null,
    1,
    'block',
  ],
  ['1 cup rice, 5 oz', 'rice', '1 cup', '5 oz', null, 1, 'cup'],
  ['2 cloves garlic, 5 g', 'garlic', '2 cloves', '5 g', null, 2, 'clove'],
  ['cooking spray, 5 oz', 'cooking spray', null, '5 oz', null, null, ''],
];

const GOES_ON: Row[] = [
  whole('1 \u00BD cups milk, warm'),
  whole('1 1\u20442 cups milk'),
  whole('1 to 2 cups spinach'),
  whole('2 or 3 cloves garlic, minced'),
  whole('1 - 2 cups oats, dry'),
  whole('1 \u2013 2 cups oats, dry'),
  whole('1 and 1/2 cups flour'),
  whole('1 & 1/2 cups flour'),
  whole('1 1/2-2 lb chicken thighs'),
  whole('1 1/2-inch piece ginger, grated'),
  whole('1 000 g flour'),
  whole('2 x 400 g cans tomatoes'),
  whole('1 cup plus 2 tbsp flour, sifted'),
  whole('1 lb - 2 lb beef'),
];

describe('one line of a recipe', () => {
  it.each(FROM_THE_RECIPES)('points 1 and 2, a line of the recipes: %s', (...row) => {
    expect(read(row[0])).toEqual(row);
  });

  it.each(BY_A_PERSON)('points 1 and 3, as a person types it: %s', (...row) => {
    expect(read(row[0])).toEqual(row);
  });

  it.each(NO_AMOUNT)('point 3, no amount, the line stands whole: "%s"', (...row) => {
    expect(read(row[0])).toEqual(row);
  });

  it.each(GOES_ON)('point 3, an amount that goes on, the line stands whole: "%s"', (...row) => {
    expect(read(row[0])).toEqual(row);
  });

  it.each(SIZES)('the size of one piece: %s', (...row) => {
    expect(read(row[0])).toEqual(row);
  });

  it.each([
    ['1 pinch of salt', 'salt', 'pinch'],
    ['1 bunch of parsley, chopped', 'parsley', 'bunch'],
    ['2 cups of rice', 'rice', 'cup'],
    ['1 bag office snacks', 'office snacks', 'bag'],
  ])('point 4, "of" after a unit is not in the name: %s', (line, name, unit) => {
    expect(readIngredientLine(line)).toMatchObject({ name, unit });
  });

  it('point 4, a word every object knows is no unit and stays a text', () => {
    expect(['constructor', 'toString'].map(canonicalIngredientUnit)).toEqual([
      'constructor',
      'tostring',
    ]);
  });

  it.each(NOT_A_UNIT)('point 4, a unit is a whole word: %s', (...row) => {
    expect(read(row[0])).toEqual(row);
  });

  it.each([
    ['bag', 'bags'],
    ['pouch', 'pouches'],
    ['packet', 'packets'],
    ['pinch', 'pinches'],
    ['block', 'blocks'],
    ['bunch', 'bunches'],
    ['container', 'containers'],
    ['package', 'packages'],
    ['sheet', 'sheets'],
    ['link', 'links'],
  ])('point 4, the grocery list knows %s and %s as one unit', (one, many) => {
    expect([one, many, many.toUpperCase()].map(canonicalIngredientUnit)).toEqual([one, one, one]);
    expect(readIngredientLine(`2 ${many} of it`)).toMatchObject({ quantity: 2, unit: one });
  });
});
