/**
 * LS round 2 on growth-project-backend#1370: a portion shows the protein, carbohydrate and fat of its label, or none.
 *
 * off_portion reads every whole figure as typed at once. So a right whole number hides a wrong one beside it, and a
 * label whose calories sit a little above 4 x protein + 9 x fat still gets through. Asking each figure by itself, and
 * each pair, with the same comparison closes that.
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/brand-foods/build-fix-calories-too.py');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const [OFF_NAME] = readdirSync(join(FIXTURE, 'off-us'));
const [offHead] = readFileSync(join(FIXTURE, 'off-us', OFF_NAME), 'utf8').split('\n');

interface Row {
  source_key: string;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  serving_size_grams: number | null;
}
const CODE = '0756702132708';
/** kcal, protein, carbohydrate and fat of the portion the list shows, or null when it shows 100 g. */
function shown(size: number, words: string, figures: string[]): number[] | null {
  const dir = mkdtempSync(join(tmpdir(), 'ls-1370-r2-'));
  mkdirSync(join(dir, 'off'));
  const cells: Record<string, string> = {
    code: CODE,
    product_name: 'Food',
    brands: 'Gold',
    countries_tags: 'en:united-states',
    serving_size: words,
    serving_quantity: String(size),
    'energy-kcal_100g': figures[0],
    proteins_100g: figures[1],
    carbohydrates_100g: figures[2],
    fat_100g: figures[3],
  };
  const line = offHead
    .split('\t')
    .map((k) => cells[k] ?? '')
    .join('\t');
  writeFileSync(join(dir, 'off', OFF_NAME), `${offHead}\n${line}\n`);
  const out = join(dir, 'list.jsonl.gz');
  const run = spawnSync('python3', [SCRIPT, join(FIXTURE, 'usda-branded'), join(dir, 'off'), out], {
    encoding: 'utf8',
  });
  expect([run.status, run.stderr]).toEqual([0, '']);
  const row = gunzipSync(readFileSync(out))
    .toString('utf8')
    .trimEnd()
    .split('\n')
    .slice(1)
    .map((l) => JSON.parse(l) as Row)
    .find((r) => r.source_key === `off:${CODE}`);
  if (!row) throw new Error('the food is not in the list');
  const { serving_size_grams: g } = row;
  return g === null
    ? null
    : [row.calories, row.protein_g, row.carbs_g, row.fat_g].map((v) => (v * g) / 100);
}
/** Grams more than half a gram away from the label. */
const off = (got: number[] | null, label: number[]) =>
  (got ?? label).slice(1).filter((g, i) => Math.abs(g - label[i + 1]) > 0.5);

describe('C1: protein, carbohydrate and fat are those of the label, or there is no portion', () => {
  // Every label is of a food recorded in this repo; the typing is that of its two ground turkeys (0022655716006 and
  // 4099100021165): the calories for the portion, one or more of the other numbers straight from the label.
  it.each<[string, number, string, number[], string[]]>([
    [
      'ground turkey 93/7 (0042222302005), all three as typed: 24.6 g of protein for 22 g',
      112,
      '4 oz (112 g)',
      [170, 22, 0, 8],
      ['151.785714285714', '22', '0', '8'],
    ],
    [
      'yogurt (0818290010476), protein as typed beside 17 g of carbohydrate that is right: 23.8 g for 14 g',
      170,
      '0.75 cup (170 g)',
      [130, 14, 17, 0],
      ['76.4705882352941', '14', '10', '0'],
    ],
    [
      'yogurt (0818290012791), the same: 18 g for 12 g',
      150,
      '1 portion (150 g)',
      [110, 12, 15, 0],
      ['73.3333333333333', '12', '10', '0'],
    ],
    [
      'whey with fibre (0643843803416), the same: 11 g for 25 g',
      44,
      '44 g',
      [140, 25, 11, 1.5],
      ['318.181818181818', '25', '25', '3.40909090909091'],
    ],
    [
      'milk shake (0811620020602), fat as typed beside 24 g of protein that is right: 4.8 g for 2 g',
      240,
      '1 bottle (240 ml)',
      [130, 24, 6, 2],
      ['54.1666666666667', '10', '2.5', '2'],
    ],
  ])('%s', (_name, size, words, label, figures) => {
    expect(off(shown(size, words, figures), label)).toEqual([]);
  });

  it.each<[string, number, string, number[], string[]]>([
    [
      'ground turkey 93/7 as it is recorded',
      112,
      '4 ONZ (112 g)',
      [170, 22, 0, 8],
      ['151.785714285714', '19.6428571428571', '0', '7.14285714285715'],
    ],
    [
      'yogurt as it is recorded, 17 g of carbohydrate a whole 10',
      170,
      '0.75 cup (170 g)',
      [130, 14, 17, 0],
      ['76.4705882352941', '8.23529411764706', '10', '0'],
    ],
    [
      'milk shake as it is recorded, 24 g of protein a whole 10',
      240,
      '1 bottle (240 ml)',
      [130, 24, 6, 2],
      ['54.1666666666667', '10', '2.5', '0.833333333333333'],
    ],
  ])('still kept: %s', (_name, size, words, label, figures) => {
    const got = shown(size, words, figures);
    expect(got).not.toBeNull();
    expect(off(got, label)).toEqual([]);
  });
});

describe('C2: the calories of a portion are those of the label, or there is no portion', () => {
  it('Nutrition Plan (0811620022156), calories and protein as typed: 510 kcal and 102 g for a bottle of 150 and 30', () => {
    const figures = ['150', '30', '1.17647058823529', '0.735294117647059'];
    const got = shown(340, '1 bottle (340 ml)', figures);
    expect(got === null || Math.abs(got[0] - 150) <= 5).toBe(true);
  });
});
