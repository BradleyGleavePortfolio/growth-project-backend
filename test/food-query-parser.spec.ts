import { amountInFront, parseFoodQuery, servingsCounted } from '../src/food/food-query-parser';

describe('amountInFront and servingsCounted', () => {
  it.each([
    ['steak 8oz', '8oz steak'],
    ['ground beef 1 1/2 lb.', '1 1/2 lb. ground beef'],
    ['Eggs 2', '2 Eggs'],
    ['Half of an avocado', '1/2 avocado'],
    ['a quarter of a cheesecake', '1/4 cheesecake'],
    ['twelve grapes', '12 grapes'],
    ['steak', null],
    ['2 eggs', null],
    ['v8', null],
    ['2 5', null],
    ['half and half', null],
    ['7up 2', '2 7up'],
    ['93/7 ground beef 4 oz', '4 oz 93/7 ground beef'],
    ['milk 2%', null],
    ['anchovies', null],
    ['', null],
  ])('"%s" with its amount in front is %s', (typed, front) => {
    expect(amountInFront(typed)).toBe(front);
  });

  it.each([
    [2, 'slice', '1 slice', 2],
    [4, 'slice', '2 slices (16g)', 2],
    [2, 'slice', '1 PAN FRIED SLICE', 2],
    [6, 'piece', '3 PCS', 2],
    [2, 'slice', '1 medium slice', 2],
    [6, 'piece', '4 pieces', 1.5],
    [2, 'slice', '1 cup slices', undefined],
    [2, 'slice', '1 piece', undefined],
    [2, 'slice', '56 g', undefined],
  ])('%s x %s of "%s" is %s servings', (count, unit, serving, servings) => {
    expect(servingsCounted(count, unit, serving)).toBe(servings);
  });
});

describe('parseFoodQuery', () => {
  it('SEARCH-2: "a couple slices" of any food is read as "2 slices", with no second search for it', () => {
    const typed = 'a couple slices of ezekiel bread';
    expect(parseFoodQuery(typed)).toEqual(parseFoodQuery('2 slices of ezekiel bread'));
    expect([amountInFront(typed), parseFoodQuery(typed, false).foodName]).toEqual([null, typed]);
  });

  it.each([
    ['a glass of milk', 'milk', 1],
    ['2 Glasses of almond milk', 'almond milk', 2],
    ['a half glass of milk', 'a half glass of milk', undefined],
    ['half a can of tuna', 'tuna', 0.5],
    ['a couple glasses of milk', 'milk', 2],
    ['couple of bottles of beer', 'beer', 2],
    ['1 can progresso soup', 'progresso soup', 1],
    ['bottle of beer', 'beer', 1],
    // The drink is meant and no powder, and a noodle bowl.
    ['premier protein 1 bottle', 'premier protein 1 bottle', undefined],
    ['1 bowl noodle soup', '1 bowl noodle soup', undefined],
    ['glass of red wine', 'red wine', 1],
    ['1 can seltzer', '1 can seltzer', undefined],
    ['canned tuna', 'canned tuna', undefined],
    ['pb&j', 'peanut butter and jelly sandwich', undefined],
  ])('SEARCH-2: "%s" is %s, portions %s', (typed, foodName, portions) => {
    const { vessel: _vessel, ...read } = parseFoodQuery(typed);
    expect(read).toEqual(portions ? { foodName, portions } : { foodName });
    expect(parseFoodQuery(typed, false).foodName).toBe(typed);
  });

  it.each([
    ['2 cans of coke 12 oz', 24, 'oz', 'coke'],
    ['two 12 oz cans of coke', 24, 'oz', 'coke'],
    ['2 x 12oz cans coke', 24, 'oz', 'coke'],
    ['half a can of coke 12 oz', 6, 'oz', 'coke'],
    ['can of coke 12 oz', 12, 'oz', 'coke'],
    // A plate is no package: its weight is the whole amount.
    ['2 bowls of chili 300 g', 300, 'g', 'chili'],
    ['2 bowls of chili 300 g each', 600, 'g', 'chili'],
  ])('SEARCH-3: "%s" is %s %s', (typed, quantity, unit, foodName) => {
    expect(parseFoodQuery(typed)).toMatchObject({ quantity, unit, foodName });
  });

  it.each([
    ['2 chicken breasts 4 oz each', 8, 'oz', 'chicken breasts'],
    ['two steaks 8 oz each', 16, 'oz', 'steaks'],
    ['2 steaks 1 lb 8 oz each', 48, 'oz', 'steaks'],
    ['3 potatoes 1/2 lb each', 24, 'oz', 'potatoes'],
    ['2 slices of bread 30 g each', 60, 'g', 'bread'],
    ['chicken breast 4 oz each', 4, 'oz', 'chicken breast'],
  ])('SEARCH-3: so many of a size each, "%s": %s %s', (typed, quantity, unit, foodName) => {
    const read = parseFoodQuery(amountInFront(typed) ?? typed);
    expect([read.quantity, read.unit, read.foodName]).toEqual([quantity, unit, foodName]);
  });

  it.each(['a dozen eggs 50 g each', 'tuna 2 cans 5 oz each'])(
    'SEARCH-3: a number that is not read leaves "%s" as it was typed',
    (typed) => expect(parseFoodQuery(typed)).toEqual({ foodName: typed }),
  );

  it('parses "6oz chicken breast"', () => {
    expect(parseFoodQuery('6oz chicken breast')).toEqual({
      quantity: 6,
      unit: 'oz',
      foodName: 'chicken breast',
    });
  });

  it('parses "6 oz chicken breast" (space between qty and unit)', () => {
    expect(parseFoodQuery('6 oz chicken breast')).toEqual({
      quantity: 6,
      unit: 'oz',
      foodName: 'chicken breast',
    });
  });

  it('parses fractions: "1/2 cup oats"', () => {
    expect(parseFoodQuery('1/2 cup oats')).toEqual({
      quantity: 0.5,
      unit: 'cup',
      foodName: 'oats',
    });
  });

  it('parses decimals: "1.5 cups rice"', () => {
    expect(parseFoodQuery('1.5 cups rice')).toEqual({
      quantity: 1.5,
      unit: 'cup',
      foodName: 'rice',
    });
  });

  it('normalizes plural units (cups -> cup, tablespoons -> tbsp)', () => {
    expect(parseFoodQuery('2 cups milk').unit).toBe('cup');
    expect(parseFoodQuery('3 tablespoons honey').unit).toBe('tbsp');
    expect(parseFoodQuery('2 teaspoons salt').unit).toBe('tsp');
    expect(parseFoodQuery('1 slice bread').unit).toBe('slice');
    expect(parseFoodQuery('5 pieces sushi').unit).toBe('piece');
  });

  it('normalizes "grams" -> "g"', () => {
    expect(parseFoodQuery('100 grams rice')).toEqual({
      quantity: 100,
      unit: 'g',
      foodName: 'rice',
    });
    expect(parseFoodQuery('100g rice').unit).toBe('g');
  });

  it('reads pounds as ounces and kilos as grams', () => {
    const beef = { foodName: 'ground beef', unit: 'oz' };
    expect(parseFoodQuery('1/2 lb ground beef')).toEqual({ ...beef, quantity: 8 });
    expect(parseFoodQuery('2lbs ground beef')).toEqual({ ...beef, quantity: 32 });
    expect(parseFoodQuery('1 1/2 pounds ground beef')).toEqual({ ...beef, quantity: 24 });
    expect(parseFoodQuery('0.5 kg rice')).toEqual({ quantity: 500, unit: 'g', foodName: 'rice' });
    expect(parseFoodQuery('1.1 kilos rice').quantity).toBe(1100);
    expect(parseFoodQuery('1/4 pounder with cheese').unit).toBeUndefined();
  });

  it('returns just the food name when no quantity is present', () => {
    expect(parseFoodQuery('chicken breast')).toEqual({ foodName: 'chicken breast' });
  });

  it('returns just the food name for "12 almonds" (no recognized unit)', () => {
    // No unit token between the number and the food, so the whole string is
    // treated as a food name (caller still hands it to upstream search).
    expect(parseFoodQuery('12 almonds')).toEqual({ foodName: '12 almonds' });
  });

  it('parses "1 cup whole milk"', () => {
    expect(parseFoodQuery('1 cup whole milk')).toEqual({
      quantity: 1,
      unit: 'cup',
      foodName: 'whole milk',
    });
  });

  it('parses "2 slices bread"', () => {
    expect(parseFoodQuery('2 slices bread')).toEqual({
      quantity: 2,
      unit: 'slice',
      foodName: 'bread',
    });
  });

  it('handles brand strings in the food name', () => {
    expect(parseFoodQuery('1 cup Chobani plain greek yogurt')).toEqual({
      quantity: 1,
      unit: 'cup',
      foodName: 'Chobani plain greek yogurt',
    });
  });

  it('is case-insensitive on units', () => {
    expect(parseFoodQuery('6 OZ chicken').unit).toBe('oz');
    expect(parseFoodQuery('1 CUP rice').unit).toBe('cup');
  });

  it('returns empty foodName for empty input', () => {
    expect(parseFoodQuery('')).toEqual({ foodName: '' });
    expect(parseFoodQuery('   ')).toEqual({ foodName: '' });
  });

  it('rejects malformed fractions (denominator 0)', () => {
    // "1/0 cup oats" — fractions parse but denom 0 short-circuits to "no parse".
    expect(parseFoodQuery('1/0 cup oats').quantity).toBeUndefined();
  });

  it('does not parse when there is no food name after the unit', () => {
    expect(parseFoodQuery('6 oz')).toEqual({ foodName: '6 oz' });
  });

  it('trims whitespace around the food name', () => {
    expect(parseFoodQuery('  6 oz  chicken breast  ').foodName).toBe('chicken breast');
  });
});
