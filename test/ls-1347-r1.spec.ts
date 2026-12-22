/**
 * Review tests for growth-project-backend#1347 (LS lens, round 1), run on scripts/brand-foods/build.py as it is.
 * Each case marked C1 to C4 fails at 88d7fb249e2980c12d901a59c0dee27349a5504c; "guard" cases pass there.
 * BRAND-LOAD-3-BE (DECISION 7950299851, point 5): N/A is in NO_BRAND now, so the guard cases find it in the third list
 * or use another name; and a name a person may list one day has the word "test" in it, so no case turns red that day.
 * BRAND-LOAD-4-BE: N.A. has it too now, and "Its foods:" stands on a line of its own on the page.
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { checkBrandList } from '../scripts/load-brand-foods';

const ROOT = join(__dirname, '..');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const SCRIPT = join(ROOT, 'scripts/brand-foods/build.py');
const [USDA_NAME] = readdirSync(join(FIXTURE, 'usda-branded'));
const [OFF_NAME] = readdirSync(join(FIXTURE, 'off-us'));
type Food = Record<string, unknown>;
const base = readFileSync(join(FIXTURE, 'usda-branded', USDA_NAME), 'utf8')
  .split('\n')
  .filter((l) => l.startsWith('{"'))
  .map((l) => JSON.parse(l.replace(/,\s*$/, '')) as Food)
  .find((f) => f.fdcId === 577616);
const [offHead, ...offLines] = readFileSync(join(FIXTURE, 'off-us', OFF_NAME), 'utf8').split('\n');
const offCells = offLines.find((l) => l.startsWith('0860129002152\t'))!.split('\t');

interface Built {
  out: string;
  status: number | null;
  printed: string;
}
/** build.py on these foods, each on the numbers of a kept fixture food; offBrands: the brand cell of one row each. */
function build(foods: Food[], offBrands: string[] = ['Gold'], script = SCRIPT, indent = ''): Built {
  const dir = mkdtempSync(join(tmpdir(), 'ls-1347-'));
  mkdirSync(join(dir, 'usda'));
  mkdirSync(join(dir, 'off'));
  const lines = foods.map(
    (f, i) =>
      indent +
      JSON.stringify({
        ...base,
        gtinUpc: undefined,
        description: 'NUTS',
        fdcId: 9100001 + i,
        ...f,
      }),
  );
  writeFileSync(join(dir, 'usda', USDA_NAME), `${lines.join('\n')}\n`);
  const [code, brands] = ['code', 'brands'].map((k) => offHead.split('\t').indexOf(k));
  const off = offBrands.map((b, i) =>
    offCells.map((c, j) => (j === code ? `${700000000001 + i}` : j === brands ? b : c)).join('\t'),
  );
  writeFileSync(join(dir, 'off', OFF_NAME), `${[offHead, ...off].join('\n')}\n`);
  const out = join(dir, 'list.jsonl.gz');
  const r = spawnSync('python3', [script, join(dir, 'usda'), join(dir, 'off'), out], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  return { out, status: r.status, printed: r.stdout };
}
/** The report without its size, times and paths: what it says about names. */
const names = (b: Built) => b.printed.slice(b.printed.indexOf('"pack_names_look_for"'));
const brandsOf = (b: Built) => checkBrandList(readFileSync(b.out)).map((r) => r.brand);
const listed = (b: Built) =>
  (JSON.parse(b.printed) as { no_brand_names: [string, number, string][] }).no_brand_names;
const readAsNone = (b: Built) =>
  (JSON.parse(b.printed) as { read_as_no_brand: [string, number, string][] }).read_as_no_brand;

describe('LS-1347-r1 C1: a name the build takes out of the list is in the report', () => {
  /** The script after a person has added these names to NO_BRAND, as the report prints them. */
  function withListed(...found: string[]): string {
    const known = "'No Brand Owner supplied for New Zealand Data'";
    const text = readFileSync(SCRIPT, 'utf8');
    expect(text.split(known)).toHaveLength(2);
    const path = join(mkdtempSync(join(tmpdir(), 'ls-1347-script-')), 'build.py');
    writeFileSync(
      path,
      text.replace(known, [known, ...found.map((n) => JSON.stringify(n))].join(', ')),
    );
    return path;
  }
  const foods = [
    { brandOwner: 'N/A', brandName: 'PACIFIC' },
    { brandOwner: 'Acme', brandName: 'TEST N.A.' },
    { brandOwner: 'Dole', brandName: 'NO TEST BRAND' },
  ];

  it('guard: the report lists each spelling and each place on its own line', () => {
    const b = build(foods, ['No Brand']);
    expect(listed(b)).toEqual([
      ['NO TEST BRAND', 1, 'USDA pack name'],
      ['No Brand', 1, 'Open Food Facts brand'],
      ['TEST N.A.', 1, 'USDA pack name'],
    ]);
    expect(readAsNone(b)).toEqual([['N/A', 1, 'USDA maker']]);
  });
  it.each([
    ['N/A listed: the real brand N.A.', 'TEST N/A', 'TEST N.A.', 'TEST N.A., Acme'],
    ['NO BRAND listed: the shop brand No Brand', 'NO BRAND', 'No Brand', 'No Brand'],
  ])('%s is kept, or the report says it went', (_name, filler, real, brand) => {
    const b = build(foods, ['No Brand'], withListed(filler));
    expect(brandsOf(b).includes(brand) || names(b).includes(`"${real}"`)).toBe(true);
  });
  it('makers that are not text: the report is not the one of a list with no makers', () => {
    const report = (brandOwner: unknown) =>
      names(build(Array.from({ length: 50 }, () => ({ brandOwner, brandName: 'GOLD' }))));
    expect(report({ name: 'Costco Companies Inc.' })).not.toBe(report(undefined));
  });
});

describe('LS-1347-r1 C2: the command of step 1 shows the foods of a listed name', () => {
  const [, command = ''] =
    /Its foods:\n *(gzip .*\| head)$/m.exec(readFileSync(SCRIPT, 'utf8')) ?? [];
  it.each<[string, Food, string]>([
    ['guard: a pack name', { brandOwner: 'Acme', brandName: 'NO NAME' }, 'NO NAME'],
    ['guard: a maker', { brandOwner: 'TEST N/A', brandName: 'PACIFIC' }, 'TEST N/A'],
    [
      'a second name behind a real one',
      { brandOwner: 'Acme', brandName: 'KIRKLAND', subbrandName: 'TEST NONE' },
      'TEST NONE',
    ],
    ['a name with marks', { brandOwner: 'Acme', brandName: '(test none)' }, '(test none)'],
    ['a name with stars', { brandOwner: 'Acme', brandName: '*NO TEST BRAND*' }, '*NO TEST BRAND*'],
  ])('%s', (_name, food, name) => {
    const b = build([food]);
    expect(listed(b).map(([n]) => n)).toEqual([name]);
    const line = command.replace('brand-foods.jsonl.gz', b.out).replace('no name', name);
    const shown = spawnSync('bash', ['-c', line], { encoding: 'utf8' }).stdout;
    expect(shown.split('\n').filter((l) => l !== '')).toHaveLength(1);
  });
});

describe('LS-1347-r1 C3: names that say there is no brand, not in the word list', () => {
  it.each([
    'Sans nom test',
    'NaN test',
    'NO TEST INFORMATION',
    'WITHOUT TEST BRAND',
    'NOT STATED TEST',
    'UNKNOWN TEST COMPANY',
  ])('%s is listed for a person', (name) => {
    const b = build([{ brandOwner: name, brandName: 'GOLD' }], [name]);
    expect(listed(b).map(([n, , where]) => [n, where])).toEqual([
      [name, 'Open Food Facts brand'],
      [name, 'USDA maker'],
    ]);
  });
});

describe('LS-1347-r1 C4: a list with none of a source is not a finished list', () => {
  const foods = [{ brandOwner: 'Acme', brandName: 'GOLD' }];
  it('guard: the same USDA file, one food a line, is read', () => {
    const b = build(foods, ['Gold']);
    expect(b.status).toBe(0);
    expect(gunzipSync(readFileSync(b.out)).toString()).toContain('"usda-branded":1');
  });
  it('a USDA file with a space before each food stops the build, not 0 foods and no word', () => {
    expect(build(foods, ['Gold'], SCRIPT, ' ').status).not.toBe(0);
  });
});
