/**
 * Review tests for growth-project-backend#1361 (LS lens, round 1), as its AUDIT 7960007961 gives them: a report that
 * must stop, and the seven recorded dishes; both fail at 1482df5f6317f7df3b467885566b35e76872b32d. Only the names of
 * the cases, this comment and the layout are new.
 */
import { spawnSync } from 'child_process';
import { mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';

const SCRIPT = 'scripts/brand-foods/build.py';
const FIXTURE = 'test/fixtures/brand-foods';
const [NAME] = readdirSync(join(FIXTURE, 'off-us'));
const [head, ...lines] = readFileSync(join(FIXTURE, 'off-us', NAME), 'utf8').split('\n');
const base = (lines.find((l) => l.startsWith('0860129002152\t')) ?? '').split('\t');
const at = ['code', 'product_name', 'brands'].map((k) => head.split('\t').indexOf(k));

/** The report's last line and the names in the list, for these foods; their number is taken as a whole list. */
function build(foods: string[][]) {
  const dir = mkdtempSync(join(tmpdir(), 'ls-1361-'));
  const rows = foods.map((f) => base.map((c, i) => f[at.indexOf(i)] ?? c).join('\t'));
  writeFileSync(join(dir, NAME), [head, ...rows, ''].join('\n'));
  const text = readFileSync(SCRIPT, 'utf8');
  const sizes = `{USDA: 8, OFF: ${foods.length}}`;
  writeFileSync(join(dir, 'b.py'), text.replace('{USDA: 414509, OFF: 488556}', sizes));
  const args = [
    join(dir, 'b.py'),
    join(FIXTURE, 'usda-branded'),
    join(dir, NAME),
    join(dir, 'l.gz'),
  ];
  const run = spawnSync('python3', args, { encoding: 'utf8' });
  const list = gunzipSync(readFileSync(join(dir, 'l.gz')))
    .toString('utf8')
    .trimEnd()
    .split('\n');
  const off = list.slice(1).filter((l) => l.startsWith('{"source_key":"off:'));
  return {
    next: (JSON.parse(run.stdout) as { next: string }).next,
    names: off.map((l) => (JSON.parse(l) as { name: string }).name),
  };
}

it.each([
  ['1 food of 20 has no barcode: go on', 1, false],
  ['half of the codes are not written as digits: STOP', 10, true],
])('the last line of the report, when %s', (_name, bad, stop) => {
  const code = (i: number) => (i < bad ? `8.6012900215${i}E+11` : String(4000000000000 + i));
  const { next } = build(Array.from({ length: 20 }, (_, i) => [code(i), `Nuts ${i}`, 'Gold']));
  expect(next.startsWith('STOP')).toBe(stop);
});

it('the seven recorded dishes under a made-up number of 13 or 14 digits stay out; packs stay', () => {
  const packs = [
    ['0664541000020', 'Old Mill Bread Co., Honey White Bread', 'Old Mill Bread Co.'],
    ['00096619', 'Kirkland Signature Protein Bar, Chocolate Brownie', 'Kirkland Signature'],
    ['0850046806094', 'Italian BMT', 'Subway'],
  ];
  const dishes = [
    ['13661459838450', 'Panera Bread, Steak & White Cheddar Panini', 'Panera Bread'],
    ['19534009676047', 'Taco Bell, Double Tostada', 'Taco Bell'],
    ['29745384313614', "McDonald's, French Fries, Medium", "McDonald's"],
    ['59175246815148', 'Pizza Hut, Ultimate Cheese Lovers Pizza, Large, Slice', 'Pizza Hut'],
    ['67358649321597', 'Wawa, Hash Brown', 'Wawa'],
    ['8107749906215', 'Pizza Hut, Cheese Pizza, Large, Slice', 'Pizza Hut'],
    ['9403943557413', 'Chick-Fil-A, Chick Fil A Deluxe Sandwich', 'Chick-Fil-A'],
  ];
  expect(build([...packs, ...dishes]).names.sort()).toEqual(packs.map(([, name]) => name).sort());
});
