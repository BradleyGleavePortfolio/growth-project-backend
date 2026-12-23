/**
 * LS round 1 on growth-project-backend#1370, B1: the portion a client logs has the protein and fat of its label.
 *
 * A whole number per 100 g fits every amount of 100 g or more, so off_portion lets the calories alone keep a portion
 * whose protein and fat were typed from the label and never divided. The list then shows more protein than the label.
 */
import { Cells, cells, per100, shown } from './ls-1370-r1.build';

describe('B1: a portion shows the protein, carbohydrate and fat of its label, or no portion', () => {
  // The first two are recorded in this repo. Two more rows of the same maker, 0022655715610 and 0022655715849, hold the
  // label divided right: 112 g has 160 kcal, 22 g of protein and 8 g of fat.
  it.each<[string, Cells, number[]]>([
    [
      'Butterball ground turkey, 4 oz. (112 g): 160 kcal, 22 g, 0 g, 8 g',
      cells('0022655716006', 'Fresh Ground Turkey', 'Butterball', '4 oz. (112 g)', '112', [
        '142.857142857143',
        '22',
        '0',
        '8',
      ]),
      [22, 0, 8],
    ],
    [
      'Kirkwood ground turkey, 1 Serving (112 g): 160 kcal, 22 g, 0 g, 9 g',
      cells('4099100021165', 'Fresh Ground Turkey', 'Kirkwood', '1 Serving (112 g)', '112', [
        '142.857142857143',
        '22',
        '0',
        '9',
      ]),
      [22, 0, 9],
    ],
    [
      'a made one, typed the same way: a yogurt of 170 g, 130 kcal, 14 g, 17 g, 0 g',
      cells('0818290010476', 'Greek Yogurt Vanilla', 'Chobani', '0.75 cup (170 g)', '170', [
        per100(130, 170),
        '14',
        '17',
        '0',
      ]),
      [14, 17, 0],
    ],
  ])('%s', (_name, food, label) => {
    const got = shown(food);
    const off = got ? [got.protein, got.carbs, got.fat].map((g, i) => Math.abs(g - label[i])) : [];
    expect(off.filter((g) => g > 0.5)).toEqual([]);
  });

  // Whole numbers that are right: these keep their portion (they pass at this head, and must after the fix).
  it.each<[string, Cells, number[]]>([
    [
      'Chobani, 1 portion (150 g)',
      cells('0818290012791', 'Greek Yogurt Vanilla', 'Chobani', '1 portion (150 g)', '150', [
        '73.3333333333333',
        '8',
        '10',
        '0',
      ]),
      [12, 15, 0],
    ],
    [
      'turkey breast, 112.0g',
      cells('0042222302043', 'Ground Turkey Breast', 'Jennie-O', '112.0g', '112', [
        '107.142857142857',
        '25',
        '0',
        '0.89300925',
      ]),
      [28, 0, 1],
    ],
  ])('still kept: %s', (_name, food, label) => {
    const got = shown(food);
    expect(got && [got.protein, got.carbs, got.fat].map(Math.round)).toEqual(label);
  });
});
