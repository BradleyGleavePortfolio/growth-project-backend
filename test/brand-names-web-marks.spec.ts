/**
 * LIST-LOAD-2-BE: some names in the two public files carry the raw marks of a web page (6&quot; Cheese Pizza). The builder
 * of the list writes the letters they stand for, and nothing else of a food changes: two foods stay two.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';

const FIXTURE = 'test/fixtures/brand-foods';
const [NAME] = readdirSync(join(FIXTURE, 'off-us'));
const [head, ...lines] = readFileSync(join(FIXTURE, 'off-us', NAME), 'utf8').split('\n');
const base = (lines.find((l) => l.startsWith('0860129002152\t')) ?? '').split('\t');
const at = ['code', 'product_name', 'brands'].map((k) => head.split('\t').indexOf(k));

/** The list the builder makes of these foods of Open Food Facts, each a copy of one kept food of the cut. */
function build(foods: [name: string, brand: string][]) {
  const dir = mkdtempSync(join(tmpdir(), 'web-marks-'));
  const rows = foods.map((f, n) =>
    base.map((c, i) => [String(4000000000000 + n), ...f][at.indexOf(i)] ?? c).join('\t'),
  );
  writeFileSync(join(dir, NAME), [head, ...rows, ''].join('\n'));
  const out = join(dir, 'list.gz');
  const args = [
    'scripts/brand-foods/build.py',
    join(FIXTURE, 'usda-branded'),
    join(dir, NAME),
    out,
  ];
  const run = spawnSync('python3', args, { encoding: 'utf8' });
  if (run.status !== 0) throw new Error(run.stderr);
  return gunzipSync(readFileSync(out))
    .toString('utf8')
    .split('\n')
    .filter((l) => l.startsWith('{"source_key":"off:'))
    .map((l) => JSON.parse(l) as Record<string, unknown>);
}

const cases: [raw: string, plain: string][] = [
  ['6&quot; Cheese Pizza', '6" Cheese Pizza'],
  ['Cheese - 8oz - Good &#38; Gather &#8482;', 'Cheese - 8oz - Good & Gather \u2122'],
  ['Sea Salt &amp;amp; Black Pepper', 'Sea Salt & Black Pepper'],
  ['K&auml;se&nbsp; Brot', 'K\u00e4se Brot'],
  // No mark of a web page: these stay as they are.
  ['PB&J; Muffin', 'PB&J; Muffin'],
  ['Cookies&Regular Cream', 'Cookies&Regular Cream'],
];

it('a name and a brand with marks of a web page come out in plain letters', () => {
  const list = build([
    ...cases.map(([raw]): [string, string] => [raw, 'Gold']),
    ['Chips', 'Lay&amp;#039;s'],
  ]);
  expect(list.map((r) => r.name)).toEqual([...cases.map(([, plain]) => plain), 'Chips']);
  expect(list.map((r) => r.brand)).toEqual([...cases.map(() => 'Gold'), "Lay's"]);
});

it('two foods whose names are now the same stay two, and nothing but the name differs', () => {
  const [a, b] = build([
    ['6&quot; Pizza', 'Gold'],
    ['6" Pizza', 'Gold'],
  ]);
  expect(a).toEqual({ ...b, source_key: a.source_key, barcode: a.barcode });
  expect(a.source_key).not.toBe(b.source_key);
});
