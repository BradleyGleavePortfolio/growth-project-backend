/**
 * LS round 1 on growth-project-backend#1370 (BRAND-PORTIONS-BE): the portion a client logs is the one on the label.
 * build.py runs on Open Food Facts cells as this repo recorded them (test/food-score/answers) and on made ones.
 *
 * B1: a whole number per 100 g fits every amount of 100 g or more, so the calories alone keep a portion whose protein
 *     and fat were typed from the label and never divided. The list then shows more protein than the label has.
 * C1: a text with two amounts is read at its first one, though the row's own serving_quantity names the other.
 * C2: a weight in ounces, or in g beside fluid ounces, is written with "ml" behind the same number.
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';

const ROOT = join(__dirname, '..');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const [OFF_NAME] = readdirSync(join(FIXTURE, 'off-us'));
const [offHead] = readFileSync(join(FIXTURE, 'off-us', OFF_NAME), 'utf8').split('\n');

type Cells = Record<string, string>;
interface Row {
  source_key: string;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  serving_description: string | null;
  serving_size_grams: number | null;
}
interface Shown {
  words: string | null;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

/** What the phone shows and logs for one portion of this food, or null when the list keeps no portion. */
function shown(cells: Cells): Shown | null {
  const dir = mkdtempSync(join(tmpdir(), 'ls-1370-'));
  mkdirSync(join(dir, 'off'));
  const line = offHead
    .split('\t')
    .map((k) => cells[k] ?? (k === 'countries_tags' ? 'en:united-states' : ''))
    .join('\t');
  writeFileSync(join(dir, 'off', OFF_NAME), `${offHead}\n${line}\n`);
  const out = join(dir, 'list.jsonl.gz');
  const args = [join(FIXTURE, 'usda-branded'), join(dir, 'off'), out];
  const r = spawnSync('python3', [join(ROOT, 'scripts/brand-foods/build.py'), ...args], {
    encoding: 'utf8',
  });
  expect([r.status, r.stderr]).toEqual([0, '']);
  const row = gunzipSync(readFileSync(out))
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((l) => JSON.parse(l) as Row)
    .find((x) => x.source_key === `off:${cells.code}`);
  if (!row) throw new Error(`${cells.code} is not in the list`);
  const grams = row.serving_size_grams;
  if (grams === null) return null;
  const of = (v: number) => Math.round(v * grams) / 100;
  return {
    words: row.serving_description,
    kcal: of(row.calories),
    protein: of(row.protein_g),
    carbs: of(row.carbs_g),
    fat: of(row.fat_g),
  };
}

const cells = (
  code: string,
  product_name: string,
  brands: string,
  serving_size: string,
  serving_quantity: string,
  [kcal, protein, carbs, fat]: string[],
): Cells => ({
  code,
  product_name,
  brands,
  serving_size,
  serving_quantity,
  'energy-kcal_100g': kcal,
  proteins_100g: protein,
  carbohydrates_100g: carbs,
  fat_100g: fat,
});
const per100 = (label: number, divisor: number) =>
  String(Number(((label * 100) / divisor).toPrecision(15)));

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
