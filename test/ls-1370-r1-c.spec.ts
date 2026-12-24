/**
 * LS round 1 on growth-project-backend#1370, the two C findings.
 *
 * C1: a text with two amounts is read at its first one, though the row's own serving_quantity names the other.
 * C2: a weight in ounces, or in g beside fluid ounces, is written with "ml" behind the same number.
 */
import { cells, per100, shown } from './ls-1370-r1.build';

describe('C1: a text with two amounts is read at the one the site divided by, or not at all', () => {
  const twice = (serving_size: string, quantity: number, label: number[]) =>
    cells(
      '0756702132708',
      'Mix',
      'Gold',
      serving_size,
      String(quantity),
      label.map((v) => per100(v, quantity)),
    );
  it.each<[string, number, number[]]>([
    ['1 cup (240 ml) prepared (30 g dry mix)', 30, [100, 3, 20, 1]],
    ['1 packet mixed with 240 ml water (24 g)', 24, [80, 15, 3, 1]],
    ['2 bars (21 g each) 42 g', 42, [200, 4, 24, 10]],
  ])('%s, %s g: the calories of the label', (text, quantity, label) => {
    const got = shown(twice(text, quantity, label));
    expect(got && Math.round(got.kcal / 10) * 10).toEqual(got && label[0]);
  });
});

describe('C2: an amount keeps the unit it was read in', () => {
  it.each<[string, number, RegExp]>([
    // 14 oz of weight are 397 g and 14 fl oz are 414 ml: no reading gives 397 ml.
    ['1 bottle (14 oz)', 396.89332375, /397.ml/],
    // Honey: 1 fl oz is 30 ml and weighs 42 g.
    ['1 fl oz (42 g)', 42, /42.ml/],
  ])('%s', (text, divisor, wrong) => {
    const got = shown(
      cells(
        '0756702132708',
        'Food',
        'Gold',
        text,
        String(divisor),
        [130, 0, 35, 0].map((v) => per100(v, divisor)),
      ),
    );
    expect(got?.words ?? '').not.toMatch(wrong);
  });
});
