// @ts-nocheck
/**
 * BRAND-PORTIONS-BE: a food of the brand list keeps the bottle or portion its label states, so that three protein shakes
 * of 26, 42 and 30 g of protein do not look alike per 100 g. Open Food Facts' export has no calories per serving, and
 * the site's own figure for a serving is the one per 100 g times the serving, so comparing the two proves nothing.
 * build.py reads the proof in how the figures are written: 55.5555555555556 kcal per 100 ml is 230 kcal divided by the
 * 414 ml of the bottle. build.py runs here on products this repo recorded (test/fixtures/brand-portions) and on made ones.
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { checkBrandList } from '../scripts/load-brand-foods';

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/frbp_m2/build.py');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const [OFF_NAME] = readdirSync(join(FIXTURE, 'off-us'));
const [offHead] = readFileSync(join(FIXTURE, 'off-us', OFF_NAME), 'utf8').split('\n');
const NBSP = '\u00a0';

type Cells = Record<string, string>;
const recorded = (
  JSON.parse(
    readFileSync(join(ROOT, 'test/fixtures/brand-portions/off-products.json'), 'utf8'),
  ) as { products: Cells[] }
).products;
const product = (code: string): Cells => {
  const found = recorded.find((p) => p.code === code);
  if (!found) throw new Error(`${code} is not recorded`);
  return found;
};

interface Row {
  source_key: string;
  brand: string | null;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  serving_description: string | null;
  serving_size_grams: number | null;
}
interface Built {
  out: string;
  rows: Row[];
  serving: Record<string, number>;
  servings: Record<string, Record<string, number>>;
  lists: string[];
}

const linesOf = (path: string) =>
  gunzipSync(readFileSync(path)).toString('utf8').trimEnd().split('\n');
const rowsOf = (path: string) =>
  linesOf(path)
    .slice(1)
    .map((l) => JSON.parse(l) as Row);
function python(...args: string[]): string {
  const r = spawnSync('python3', [SCRIPT, ...args], { cwd: ROOT, encoding: 'utf8' });
  expect([r.status, r.stderr]).toEqual([0, '']);
  return r.stdout;
}
/** The list built from the repo's USDA cut and these Open Food Facts products, each cell under its export column. */
function build(products: Cells[]): Built {
  const dir = mkdtempSync(join(tmpdir(), 'brand-portions-'));
  mkdirSync(join(dir, 'off'));
  const line = (p: Cells) =>
    offHead
      .split('\t')
      .map((k) => p[k] ?? (k === 'countries_tags' ? 'en:united-states' : ''))
      .join('\t');
  writeFileSync(join(dir, 'off', OFF_NAME), `${[offHead, ...products.map(line)].join('\n')}\n`);
  const out = join(dir, 'list.jsonl.gz');
  const report = JSON.parse(python(join(FIXTURE, 'usda-branded'), join(dir, 'off'), out)) as Pick<
    Built,
    'servings'
  >;
  const { serving } = JSON.parse(linesOf(out)[0]) as Pick<Built, 'serving'>;
  const lists = Object.entries(report).flatMap(([key, v]) => (Array.isArray(v) ? [key] : []));
  return { out, rows: rowsOf(out), serving, servings: report.servings, lists };
}

const NONE = [null, null];
const portion = (r?: Row) => r && [r.serving_description, r.serving_size_grams];
/** The portion the list keeps for one product. */
function portionOf(cells: Cells) {
  const b = build([cells]);
  return portion(b.rows.find((r) => r.source_key === `off:${cells.code}`));
}
/** What the phone works out for one portion of a list row: calories and grams of protein, fat and carbohydrate. */
const eaten = (r: Row) =>
  [r.calories, r.protein_g, r.fat_g, r.carbs_g].map((v) => (v * (r.serving_size_grams ?? 0)) / 100);

/** A food typed from a label as the site stores it: the label's numbers for a serving, divided by its g or ml. */
const typed = (
  [kcal, protein, fat, carbs]: number[],
  divisor: number,
  cells: Cells = {},
): Cells => ({
  code: '0756702132708',
  product_name: 'Shake',
  brands: 'Gold',
  'energy-kcal_100g': String(Number(((kcal * 100) / divisor).toPrecision(15))),
  proteins_100g: String(Number(((protein * 100) / divisor).toPrecision(15))),
  fat_100g: String(Number(((fat * 100) / divisor).toPrecision(15))),
  carbohydrates_100g: String(Number(((carbs * 100) / divisor).toPrecision(15))),
  ...cells,
});
const ELITE = [230, 42, 3.5, 9];

describe('the bottles of the owner, as this repo recorded them', () => {
  it.each<[string, string, string, number, number[]]>([
    ['Core Power 26 g, chocolate', '0811620021951', '1 bottle (414 ml)', 414, [170, 26, 4.5, 8]],
    ['Core Power 26 g, vanilla', '0711620441967', '1 bottle (414 ml)', 414, [170, 26, 4.5, 6]],
    ['Core Power Elite, vanilla', '0811620602037', '1 bottle (414 ml)', 414, [230, 42, 3.5, 8]],
    ['Core Power Elite, chocolate', '0811620020633', '414 ml', 414, [230, 42, 3.5, 9]],
    ['Nutrition Plan, chocolate', '0811620022156', '1 bottle (340 ml)', 340, [150, 30, 2.5, 4]],
    ['the same in a pack of 12', '0811620022187', '1 bottle (340 ml)', 340, [150, 30, 2.5, 4]],
  ])('%s', (_name, code, words, size, label) => {
    const [row] = build([product(code)]).rows.filter((r) => r.source_key === `off:${code}`);
    expect(portion(row)).toEqual([words.replace(/ (ml)/, `${NBSP}$1`), size]);
    const [kcal, ...grams] = eaten(row);
    expect(Math.abs(kcal - label[0])).toBeLessThanOrEqual(0.01 * label[0]);
    expect(grams.map((g) => Math.round(g * 2) / 2)).toEqual(label.slice(1));
  });
});

describe('a portion that its numbers do not show is left out: 100 g, as before', () => {
  it.each<[string, Cells]>([
    // 150 kcal and 30 g per 100 ml: a bottle's numbers saved as if for 100 ml. The site itself says 510 kcal a bottle.
    ['the numbers of a bottle saved as those of 100 ml', product('0811620022750')],
    ['numbers typed per 100 ml; the site worked out the bottle', product('0811620020657')],
    [
      'round numbers per 100 g, a portion of 50 g',
      typed([400, 8, 12, 60], 100, { serving_size: '50 g' }),
    ],
    ['a portion of 100 g', typed([400, 8, 12, 60], 100, { serving_size: '100 g' })],
    [
      'numbers for 240 ml, a bottle of 414 ml',
      typed(ELITE, 240, { serving_size: '1 bottle (414 ml)' }),
    ],
    [
      'protein that is not of this portion',
      typed(ELITE, 414, { serving_size: '414 ml', proteins_100g: '9.45' }),
    ],
    [
      'fat that is not of this portion',
      typed(ELITE, 414, { serving_size: '414 ml', fat_100g: '0.92' }),
    ],
    [
      'only its calories in kJ',
      typed(ELITE, 414, { serving_size: '414 ml', 'energy-kcal_100g': '', energy_100g: '232' }),
    ],
    [
      'zeros, and nearly zeros, prove nothing',
      typed([25, 0.01, 0.01, 6], 25, {
        serving_size: '25 g',
        proteins_100g: '0.01',
        fat_100g: '0.01',
      }),
    ],
  ])('%s', (_name, cells) => {
    const b = build([cells]);
    expect(portion(b.rows.find((r) => r.source_key === `off:${cells.code}`))).toEqual(NONE);
    expect(b.servings.off).toEqual({
      "null: the figures are not a label's numbers for this serving": 1,
    });
  });

  it.each<[string, Cells]>([
    ['an amount of 400 digits', { serving_size: `${'9'.repeat(400)} g` }],
    ['protein of 1 with 307 zeros', { serving_size: '414 ml', proteins_100g: '1e307' }],
  ])('one absurd cell does not stop the build: %s', (_name, cells) => {
    const b = build([typed(ELITE, 414, { code: '0011110088154', ...cells }), recorded[0]]);
    const kept = b.rows.filter((r) => r.source_key.startsWith('off:') && r.serving_size_grams);
    expect(kept.map((r) => r.source_key)).toEqual([`off:${recorded[0].code}`]);
  });

  it('more than 10% off once the calories are whole: 5 kcal a can is 1 kcal per 100 ml in the list, 3.6 a can', () => {
    const b = build([typed([5, 0, 0, 1], 355, { serving_size: '1 can (355 ml)' })]);
    expect(portion(b.rows.find((r) => r.source_key.startsWith('off:')))).toEqual(NONE);
    expect(b.servings.off).toEqual({
      'null: label calories more than 10% off, label under 50 kcal (FDA rounds it to 5 kcal steps)': 1,
    });
  });
});

/**
 * LS and LO on this change, round 1: some people type the calories for the portion and the other numbers straight from
 * the label. A whole number per 100 g fits every portion of 100 g or more, so there the calories have to decide.
 */
describe('a portion shows the protein, carbohydrate and fat of its label, or no portion', () => {
  const cells = (
    code: string,
    serving_size: string,
    quantity: number,
    figures: string[],
  ): Cells => ({
    code,
    product_name: 'Food',
    brands: 'Gold',
    serving_size,
    serving_quantity: String(quantity),
    'energy-kcal_100g': figures[0],
    proteins_100g: figures[1],
    carbohydrates_100g: figures[2],
    fat_100g: figures[3],
  });

  it.each<[string, Cells]>([
    // Recorded. Two more rows of this maker (0022655715610, 0022655715849) hold the label divided: 160 kcal, 22 g, 8 g.
    [
      'Butterball ground turkey: 24.6 g of protein for the 22 g of its label',
      cells('0022655716006', '4 oz. (112 g)', 112, ['142.857142857143', '22', '0', '8']),
    ],
    [
      'Kirkwood ground turkey: the same, and 10.1 g of fat for 9 g',
      cells('4099100021165', '1 Serving (112 g)', 112, ['142.857142857143', '22', '0', '9']),
    ],
    [
      'a yogurt of 130 kcal, 14 g and 17 g, typed the same way: 23.8 g of protein',
      cells('0818290010476', '0.75 cup (170 g)', 170, ['76.4705882352941', '14', '17', '0']),
    ],
    [
      'a yogurt whose protein alone was typed as it is: 10.2 g of protein for 6 g',
      cells('0818290010476', '0.75 cup (170 g)', 170, [
        '85.2941176470588',
        '6',
        '17.6470588235294',
        '0',
      ]),
    ],
    [
      'a wrap of 82 g, 200 kcal, 20 g and 30 g: 16.4 g of protein',
      cells('0888849000067', '1 wrap (82 g)', 82, ['243.90243902439', '20', '30', '0']),
    ],
    // FOOD-RANK-BE: each whole number is asked by itself. The labels of recorded foods, then two made ones.
    [
      'Jennie-O ground turkey of 170 kcal, 22 g and 8 g: 24.6 g of protein',
      cells('0042222302005', '4 oz (112 g)', 112, ['151.785714285714', '22', '0', '8']),
    ],
    [
      'a yogurt with 17 g of carbohydrate that is right, a whole 10: 23.8 g of protein for 14 g',
      cells('0818290010476', '0.75 cup (170 g)', 170, ['76.4705882352941', '14', '10', '0']),
    ],
    [
      'a yogurt with 15 g of carbohydrate that is right: 18 g of protein for 12 g',
      cells('0818290012791', '1 portion (150 g)', 150, ['73.3333333333333', '12', '10', '0']),
    ],
    [
      'a milk shake with 24 g of protein that is right: 4.8 g of fat for 2 g',
      cells('0811620020602', '1 bottle (240 ml)', 240, ['54.1666666666667', '10', '2.5', '2']),
    ],
    [
      'a slice of cheese: 2 g of protein for 7 g',
      cells('0756702132708', '1 slice (28 g)', 28, [
        '392.857142857143',
        '7',
        '0',
        '32.1428571428571',
      ]),
    ],
    [
      'a plant milk: 4.8 g of protein and of carbohydrate for 2 g',
      cells('0756702132708', '1 cup (240 ml)', 240, ['29.1666666666667', '2', '2', '2.5']),
    ],
  ])('left out: %s', (_name, food) => {
    const b = build([food]);
    expect(portion(b.rows.find((r) => r.source_key === `off:${food.code}`))).toEqual(NONE);
    expect(b.servings.off).toEqual({
      "null: the figures are not a label's numbers for this serving": 1,
    });
  });

  it.each<[string, Cells, number[]]>([
    [
      'Chobani, 150 g',
      cells('0818290012791', '1 portion (150 g)', 150, ['73.3333333333333', '8', '10', '0']),
      [12, 0, 15],
    ],
    [
      'turkey breast, 112 g',
      cells('0042222302043', '112.0g', 112, ['107.142857142857', '25', '0', '0.89300925']),
      [28, 1, 0],
    ],
    [
      'ground turkey as it is recorded, 112 g',
      cells('0042222302005', '4 ONZ (112 g)', 112, [
        '151.785714285714',
        '19.6428571428571',
        '0',
        '7.14285714285715',
      ]),
      [22, 8, 0],
    ],
    [
      'a yogurt as it is recorded, 170 g',
      cells('0818290010476', '0.75 cup (170 g)', 170, [
        '76.4705882352941',
        '8.23529411764706',
        '10',
        '0',
      ]),
      [14, 0, 17],
    ],
    [
      'a milk shake as it is recorded, 240 ml',
      cells('0811620020602', '1 bottle (240 ml)', 240, [
        '54.1666666666667',
        '10',
        '2.5',
        '0.833333333333333',
      ]),
      [24, 2, 6],
    ],
  ])('whole numbers that are right stay: %s', (_name, food, label) => {
    const row = build([food]).rows.find((r) => r.source_key === `off:${food.code}`);
    expect(row && eaten(row).slice(1).map(Math.round)).toEqual(label);
  });

  it.each<[string, number, number[]]>([
    ['1 cup (240 ml) prepared (30 g dry mix)', 30, [100, 3, 1, 20]],
    ['1 packet mixed with 240 ml water (24 g)', 24, [80, 15, 1, 3]],
    ['2 bars (21 g each) 42 g', 42, [200, 4, 10, 24]],
    ['1 scoop (24 g protein) 32 g', 32, [120, 24, 1, 3]],
    ['1 shake (11 fl oz)', 330, [160, 30, 3, 3]],
  ])('the site divided by another amount than the one read first: %s, %s', (text, by, label) => {
    const b = build([typed(label, by, { serving_size: text, serving_quantity: String(by) })]);
    expect(portion(b.rows.find((r) => r.source_key.startsWith('off:')))).toEqual(NONE);
    expect(b.servings.off).toEqual({ 'null: the source counts another amount as the serving': 1 });
  });

  it('the amount of the site may differ by its rounding: 325 ml for 11 fl oz', () => {
    const food = typed(ELITE, 325.3085, { serving_size: '11 fl oz', serving_quantity: '325' });
    expect(portionOf(food)).toEqual([`11 fl oz (325${NBSP}ml)`, 325]);
  });
});

describe('the words of a portion', () => {
  it.each<[string, string, number, [string, number] | null]>([
    ['1 bottle (414 ml)', 'a bottle', 414, ['1 bottle (414_ml)', 414]],
    ['1 bottle (414 g)', 'a bottle is in ml, whatever was typed', 414, ['1 bottle (414_ml)', 414]],
    ['2/3 cup (87 g)', 'ice cream in g stays in g', 87, ['2/3 cup (87_g)', 87]],
    ['1 cup (240 mL)', 'a cup with its ml', 240, ['1 cup (240_ml)', 240]],
    ['1 cup', 'a cup alone: no g, no ml', 240, null],
    ['1 bottle', 'a bottle alone', 414, null],
    ['1 shake (11 fl oz)', 'fluid ounces, in ml', 325.3085, ['1 shake (325_ml)', 325]],
    ['11 fl. oz', 'fluid ounces alone', 325.3085, ['11 fl. oz (325_ml)', 325]],
    ['4 oz', 'ounces, in g', 113.3980925, ['4 oz (113_g)', 113]],
    ['1 1/2 oz', 'half ounces are not read as two', 56.69904625, null],
    ['.5 oz', 'half an ounce is not read as five', 141.747615625, null],
    [
      '1 shake (11 fl oz) (330 g)',
      'ounces and an amount',
      330,
      ['1 shake (11 fl oz) (330_ml)', 330],
    ],
    [
      '1 bottle (14 oz)',
      'ounces of weight stay g: no label says 397 ml',
      396.89332375,
      ['1 bottle (397_g)', 397],
    ],
    ['1 fl oz (42 g)', 'honey: 1 fl oz is 30 ml and weighs 42 g', 42, ['1 fl oz (42_g)', 42]],
    [
      '1 cup (8 fl oz) (255 g)',
      'g more than 6% away from the fluid ounces stay g',
      255,
      ['1 cup (8 fl oz) (255_g)', 255],
    ],
    ['approx. 30 g', 'no word left alone', 30, ['30_g', 30]],
    ['1 cup, about 240 ml', 'no word left behind', 240, ['1 cup (240_ml)', 240]],
    ['85 g or 1 3/4 cup', 'no "or" left in front', 85, ['1 3/4 cup (85_g)', 85]],
    ['1 serving (4 oz (112 g))', 'a bracket in a bracket', 112, ['1 serving (4 oz) (112_g)', 112]],
    ['52g', 'an amount alone', 52, ['52_g', 52]],
    ['52,5 g', 'a decimal comma', 52.5, ['52.5_g', 52.5]],
    ['1 (52 g)', 'a number without a word', 52, ['52_g', 52]],
    ['1 3/4 cup or 85 g', 'the amount behind "or"', 85, ['1 3/4 cup (85_g)', 85]],
    ['414 ml / bottle', 'a loose mark', 414, ['bottle (414_ml)', 414]],
    ['25 g (25 g)', 'the same amount twice', 25, ['25_g', 25]],
    ['53 g (1 cookie)', 'the amount first', 53, ['1 cookie (53_g)', 53]],
    ['1 portion (113.398 g)', 'an amount with digits', 113.398, ['1 portion (113.4_g)', 113.4]],
    ['3 mg (414 ml)', 'mg are not g', 414, ['3 mg (414_ml)', 414]],
    ['1 cup (8 fl oz/240 ml)', 'the ml behind a stroke', 240, ['1 cup (240_ml)', 240]],
    ['1 pack/40 g', 'the g behind a stroke', 40, ['1 pack (40_g)', 40]],
    ['1 bar (60 g / 2.1 oz)', 'no scraps of a bracket', 60, ['1 bar (60_g)', 60]],
    ['1 scoop (about 31 g)', 'no word left alone in a bracket', 31, ['1 scoop (31_g)', 31]],
    ['2 cookies [30 g]', 'the other brackets', 30, ['2 cookies (30_g)', 30]],
    ['1 bottle (414 ml', 'a bracket left open', 414, ['1 bottle (414_ml)', 414]],
    ['28 g | 1 oz', 'a loose upright mark', 28, ['1 oz (28_g)', 28]],
    ['12 x 340 ml', 'a pack of 12', 340, null],
    [`1 bar ${'of the best '.repeat(20)}(52 g)`, 'longer than the loader takes', 52, ['52_g', 52]],
  ])('%s: %s', (text, _name, divisor, want) => {
    const got = portionOf(typed([230, 21, 7, 23], divisor, { serving_size: text }));
    expect(got).toEqual(want ? [want[0].replace('_', NBSP), want[1]] : NONE);
  });
});

describe('the pack', () => {
  const bottle = { serving_size: '1 bottle (414 ml)' };
  it.each<[string, Cells, string | null]>([
    ['the pack is one bottle', { ...bottle, quantity: '414 ml', product_quantity: '414' }, null],
    ['a pack of 12', { ...bottle, quantity: '12 x 414 ml', product_quantity: '4968' }, null],
    [
      '14 oz for 14 fl oz',
      { ...bottle, quantity: '14 oz', product_quantity: '396.89332375' },
      null,
    ],
    [
      'a pack that holds 7% less than the portion',
      { ...bottle, quantity: '388 ml', product_quantity: '388' },
      'serving larger than the pack',
    ],
    ['a pack of 0 is no pack', { ...bottle, quantity: '414', product_quantity: '0.0' }, null],
    [
      'a portion larger than the pack',
      { ...bottle, quantity: '340 ml', product_quantity: '340' },
      'serving larger than the pack',
    ],
    [
      '12 bottles as one portion',
      { serving_size: '12 bottles (4968 ml)' },
      'serving of 1,500 kcal or more',
    ],
    ['a zero too many', { serving_size: '1 bottle (4140 ml)' }, 'serving of 1,500 kcal or more'],
    ['no portion', { serving_size: '' }, 'the source states no serving'],
    ['only spaces', { serving_size: '  ' }, 'the source states no serving'],
    ['a cup alone', { serving_size: '1 cup' }, 'serving not in g or ml'],
    [
      'nothing in it',
      { serving_size: '0 g' },
      "the figures are not a label's numbers for this serving",
    ],
  ])('%s', (_name, cells, why) => {
    const b = build([typed(ELITE, 414, cells)]);
    const row = b.rows.find((r) => r.source_key.startsWith('off:'));
    expect(portion(row)).toEqual(why ? NONE : [`1 bottle (414${NBSP}ml)`, 414]);
    expect(b.servings.off).toEqual({ [why ? `null: ${why}` : 'kept']: 1 });
  });
});

describe('the whole list', () => {
  let b: Built;
  beforeAll(() => {
    b = build(recorded);
  });
  const off = () => b.rows.filter((r) => r.source_key.startsWith('off:'));

  it('the report counts the foods of the list by their serving, each source alone', () => {
    const kept = (rows: Row[]) => rows.filter((r) => r.serving_size_grams !== null).length;
    const sum = (c: Record<string, number>) => Object.values(c).reduce((x, y) => x + y, 0);
    const usda = b.rows.filter((r) => r.source_key.startsWith('usda-branded:'));
    expect([b.servings.off.kept, b.servings['usda-branded'].kept]).toEqual([
      kept(off()),
      kept(usda),
    ]);
    expect([sum(b.servings.off), sum(b.servings['usda-branded'])]).toEqual([
      off().length,
      usda.length,
    ]);
    expect(b.servings.off).toEqual({
      kept: 9,
      "null: the figures are not a label's numbers for this serving": 2,
      'null: serving not in g or ml': 1,
    });
    // Line 1 of the file counts both sources together, as before.
    expect(b.serving.kept).toBe(kept(b.rows));
  });

  it('a food that is left out is not in the count: an older line on the same barcode, a food without a barcode', () => {
    const twice = [product('0811620022156'), { ...product('0811620022156'), last_modified_t: '9' }];
    const again = build([...twice, typed(ELITE, 414, { code: '123', serving_size: '414 ml' })]);
    expect(again.servings.off).toEqual({ kept: 1 });
  });

  it('the loader takes the list, and stores 100 g for a food without a portion', () => {
    const stored = checkBrandList(readFileSync(b.out)).filter((r) =>
      r.source_key.startsWith('off:'),
    );
    expect(stored.map((r) => [r.serving_description, r.serving_size_grams])).toEqual(
      off().map((r) => [r.serving_description ?? `100${NBSP}g`, r.serving_size_grams ?? 100]),
    );
  });

  it('--off-only: the part to share holds the same portions, and a second build the same bytes', () => {
    const cut = join(mkdtempSync(join(tmpdir(), 'brand-portions-cut-')), 'off.jsonl.gz');
    python('--off-only', b.out, cut);
    expect(rowsOf(cut)).toEqual(off());
    expect(rowsOf(cut).filter((r) => r.serving_size_grams !== null)).toHaveLength(9);
    expect(readFileSync(build(recorded).out).equals(readFileSync(b.out))).toBe(true);
  });

  it('only the portion is new: the per 100 g numbers are those of the same foods with no portion stated', () => {
    const without = build(recorded.map((p) => ({ ...p, serving_size: '' })));
    const bare = (rows: Row[]) =>
      rows.map((r) => ({ ...r, serving_description: null, serving_size_grams: null }));
    expect(bare(b.rows)).toEqual(bare(without.rows));
  });
});

describe('the page', () => {
  const lines = readFileSync(SCRIPT, 'utf8').split('"""')[1];
  const page = lines.replace(/\s+/g, ' ');

  it('step 3 reads "servings", says what is good and when to stop', () => {
    expect(page).toMatch(
      / 3\. .*"servings".* Good: "kept" is more than 400,000 for USDA [^:]* and more than 45,000 for Open Food Facts .* Stop: fewer for one of the two\. .* 4\. /,
    );
    expect(page).not.toMatch(/Open Food Facts row is always null and null/);
  });

  // The four points of the DECISION after round 2 on growth-project-backend#1361.
  it.each<[string, RegExp]>([
    [
      'the names taken out are in the last list, by its name',
      /A name is taken out only when .*; the last list, "read_as_no_brand", shows each one\./,
    ],
    [
      'a good number of foods without a barcode',
      / 3\. .*"left_out_no_barcode"[^"]* Good: about 33,000, [^"]*More than one in ten: .* 4\. /,
    ],
    [
      'what "(no brand)" stands for',
      / Read "left_out_brands", [^.]*"\(no brand\)" stands for the foods without one\./,
    ],
    [
      // The loader says "loaded" once the rows are in, and reads the size of the table after that.
      'a load that ends early: every row is written or none, every row behind "loaded"; start again',
      / 8\. .* If it ends before that last line \(FAILED, [^)]*\), either every row is written or none: every row when the line "loaded" is there\. Do step 8 again\. Good is then: every row "inserted"; or 0 inserted, 0 updated and every row "unchanged", when the first run had written them\. Stop: FAILED again, or another number\. 9\. /,
    ],
  ])('%s', (_name, says) => {
    expect(page).toMatch(says);
  });

  it('the last list of the report is that one', () => {
    expect(build([recorded[0]]).lists.slice(-1)).toEqual(['read_as_no_brand']);
  });

  it('git takes neither download', () => {
    const downloads = [...lines.matchAll(/curl -LO \S+\/(\S+)/g)].map((m) => m[1]);
    expect(downloads).toHaveLength(2);
    const git = spawnSync('git', ['check-ignore', '--no-index', ...downloads], { cwd: ROOT });
    expect(git.stdout.toString().trim().split('\n')).toEqual(downloads);
  });
});
