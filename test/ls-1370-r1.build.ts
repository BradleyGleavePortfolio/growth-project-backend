/**
 * LS round 1 on growth-project-backend#1370: what the phone shows for one portion of one Open Food Facts food, as
 * scripts/brand-foods/build.py lists it. Used by ls-1370-r1.spec.ts and ls-1370-r1-c.spec.ts.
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

export type Cells = Record<string, string>;
interface Row {
  source_key: string;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  serving_description: string | null;
  serving_size_grams: number | null;
}
export interface Shown {
  words: string | null;
  kcal: number;
  protein: number;
  carbs: number;
  fat: number;
}

/** What the phone shows and logs for one portion of this food, or null when the list keeps no portion. */
export function shown(cells: Cells): Shown | null {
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

export const cells = (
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
export const per100 = (label: number, divisor: number) =>
  String(Number(((label * 100) / divisor).toPrecision(15)));
