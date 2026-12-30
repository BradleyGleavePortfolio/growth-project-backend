/**
 * BRAND-LOAD-4-BE: an Open Food Facts food without a usable barcode stays out of the brand list. In the 5,566 real rows
 * recorded by growth-project-backend#1343, 247 of the 248 such foods are restaurant dishes under a number of 15 to 30
 * digits, many with the numbers of one item, or broken ones, as if they were per 100 g. And the report says how many
 * foods have a name in each place, so an emptied column is seen. build.py runs here on the fixture's own foods, each
 * under a code or a brand of the case.
 */
import { spawnSync } from 'child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  symlinkSync,
  writeFileSync,
} from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { checkBrandList, main as load } from '../scripts/load-brand-foods';

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/brand-foods/build.py');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const [USDA_NAME] = readdirSync(join(FIXTURE, 'usda-branded'));
const [OFF_NAME] = readdirSync(join(FIXTURE, 'off-us'));
type Food = Record<string, unknown>;
const usdaBase = readFileSync(join(FIXTURE, 'usda-branded', USDA_NAME), 'utf8')
  .split('\n')
  .filter((l) => l.startsWith('{"'))
  .map((l) => JSON.parse(l.replace(/,\s*$/, '')) as Food)
  .find((f) => f.fdcId === 577616);
const [offHead, ...offLines] = readFileSync(join(FIXTURE, 'off-us', OFF_NAME), 'utf8').split('\n');
const offBase = offLines.find((l) => l.startsWith('0860129002152\t'))!.split('\t');

const NO_BARCODE = 'no barcode';
interface Header {
  rows_per_source: Record<string, number>;
  left_out: Record<string, Record<string, number>>;
  no_brand_names: unknown[];
  read_as_no_brand: unknown[];
}
interface Report {
  rows: Record<string, number>;
  rows_found: Record<string, number>;
  left_out_no_barcode: number;
  foods_with_a: Record<string, number>;
  next: string;
}
type OffFood = [code: string, brand?: string, name?: string];

const usdaText = (foods: Food[]) =>
  foods
    .map((f, i) =>
      JSON.stringify({ ...usdaBase, gtinUpc: undefined, description: 'NUTS', fdcId: 1 + i, ...f }),
    )
    .map((l) => `${l}\n`)
    .join('');
function offText(foods: OffFood[]): string {
  const at = ['code', 'brands', 'product_name'].map((k) => offHead.split('\t').indexOf(k));
  const rows = foods.map(([code, brand = 'Gold', name = 'Nuts']) =>
    offBase.map((c, i) => [code, brand, name][at.indexOf(i)] ?? c).join('\t'),
  );
  return `${[offHead, ...rows].join('\n')}\n`;
}
function run(foods: OffFood[], usda: Food[] = [{}], script = SCRIPT) {
  const dir = mkdtempSync(join(tmpdir(), 'brand-load-4-'));
  for (const [sub, name, text] of [
    ['usda', USDA_NAME, usdaText(usda)],
    ['off', OFF_NAME, offText(foods)],
  ]) {
    mkdirSync(join(dir, sub));
    writeFileSync(join(dir, sub, name), text);
  }
  const out = join(dir, 'list.jsonl.gz');
  const args = [script, join(dir, 'usda'), join(dir, 'off'), out];
  return { out, ...spawnSync('python3', args, { cwd: ROOT, encoding: 'utf8' }) };
}
function build(...args: Parameters<typeof run>) {
  const { out, status, stdout, stderr } = run(...args);
  expect([status, stderr]).toEqual([0, '']);
  const gz = readFileSync(out);
  const lines = gunzipSync(gz).toString('utf8').trimEnd().split('\n');
  return {
    out,
    gz,
    stdout,
    header: JSON.parse(lines[0]) as Header,
    report: JSON.parse(stdout) as Report,
    keys: lines.slice(1).map((l) => (JSON.parse(l) as { source_key: string }).source_key),
  };
}
/** A copy of the script that takes these counts as a whole list. */
function expecting(usda: number, off: number): string {
  const numbers = '{USDA: 414509, OFF: 488556}';
  const text = readFileSync(SCRIPT, 'utf8');
  expect(text.split(numbers)).toHaveLength(2);
  const path = join(mkdtempSync(join(tmpdir(), 'brand-load-4-script-')), 'build.py');
  writeFileSync(path, text.replace(numbers, `{USDA: ${usda}, OFF: ${off}}`));
  return path;
}

describe('an Open Food Facts food without a usable barcode stays out of the list', () => {
  it.each<[string, OffFood, boolean]>([
    ['a restaurant dish, 21 digits', ['201774762093856612345', 'Subway', 'Subway, Tuna'], false],
    ['a restaurant dish, 15 digits', ['594300426226075', "McDonald's", 'French Fries'], false],
    ['a short store code, 7 digits', ['1234567'], false],
    ['a code with letters', ['B00ABCDEFG1'], false],
    ['a barcode behind letters', ['UPC096619508211'], false],
    ['only zeros', ['0000000000000'], false],
    ['no code', [''], false],
    ['a store code of 8 digits', ['00001252'], true],
    ['a UPC of 12 digits', ['756702132708'], true],
    ['an EAN of 13 digits', ['4260688630227'], true],
    ['a case code of 14 digits', ['10860129002159'], true],
    ['a restaurant brand with a barcode', ['0850046806001', 'Subway', 'Turkey 6-Inch'], true],
  ])('%s', (_name, food, stays) => {
    const b = build([['0860129002152', 'Cedar Crest'], food]);
    const off = b.keys.filter((k) => k.startsWith('off:'));
    expect(off.length).toBe(stays ? 2 : 1);
    expect(b.header.left_out.off[NO_BARCODE]).toBe(stays ? 0 : 1);
  });

  // The food's name is its own brand, a comma and a dish: so the 247 recorded dishes are named, and seven more under a
  // number that could be a barcode. Such a food needs one with a right last digit; 14 digits are a case, not a pack.
  it.each<[string, OffFood, boolean]>([
    ['12 digits, right last digit', ['756702132708', 'Subway', 'Subway, Tuna'], true],
    ['12 digits, wrong last digit', ['756702132709', 'Subway', 'Subway, Tuna'], false],
    ['13 digits, right last digit', ['4260688630227', 'Subway', 'Subway, Tuna'], true],
    ['13 digits, wrong last digit', ['4260688630228', 'Subway', 'Subway, Tuna'], false],
    ['14 digits, right last digit', ['10860129002159', 'Subway', 'Subway, Tuna'], false],
    ['14 digits, wrong last digit', ['10860129002150', 'Subway', 'Subway, Tuna'], false],
    ['14 digits behind zeros', ['0010860129002159', 'Subway', 'Subway, Tuna'], false],
    ['an apostrophe', ['4260688630228', "McDonald's", "McDonald's, French Fries, Medium"], false],
    ['an "&"', ['4260688630228', 'A&W', 'A&W, Cheese Curds'], false],
    ['other letter case', ['4260688630228', 'Chick-Fil-A', 'CHICK-FIL-A, Sandwich'], false],
    ['the first brand is a filler', ['4260688630228', 'N/A,Wawa', 'Wawa, Hash Brown'], false],
    [
      'a pack named so, with its barcode',
      ['0664541000020', 'Old Mill Bread Co.', 'Old Mill Bread Co., Honey White Bread'],
      true,
    ],
    ['a mistyped pack without the brand', ['4260688630228', 'Gold', 'Nuts, Salted'], true],
    [
      'a mistyped pack, no comma behind the brand',
      ['4260688630228', 'Gold', 'Gold Nuts, 8 oz'],
      true,
    ],
    ['a mistyped pack, another brand', ['4260688630228', 'Acme', 'Gold, Nuts'], true],
    ['a mistyped pack without a brand', ['4260688630228', '', ', Nuts'], true],
    ['14 digits, not named so', ['10860129002150', 'Gold', 'Nuts'], true],
  ])('a food named "its brand, a dish" counts as one without a barcode: %s', (_n, food, stays) => {
    const b = build([['0860129002152', 'Cedar Crest'], food]);
    expect(b.keys.filter((k) => k.startsWith('off:'))).toHaveLength(stays ? 2 : 1);
    expect(b.report.left_out_no_barcode).toBe(stays ? 0 : 1);
    expect(b.report.rows_found.off).toBe(2);
  });

  it('a USDA food named so stays', () => {
    const wrong = { brandOwner: 'Subway', description: 'Subway, Tuna', gtinUpc: '4260688630228' };
    const b = build(packs, [{ ...wrong, brandName: '', subbrandName: '' }]);
    expect(b.report.rows).toEqual({ 'usda-branded': 1, off: 2 });
  });

  const dishes: OffFood[] = [
    ['201774762093856612345', 'N/A', 'Tuna Salad'],
    ['201774762093856612345', 'N/A', 'Tuna Salad'], // the export lists some codes twice
    ['2017747620938566999', 'NO TEST BRAND', 'Large Slice'],
  ];
  const packs: OffFood[] = [['0860129002152'], ['4260688630227']];

  it('it is counted under its own reason in line 1 and in the report; what the files gave is the sum', () => {
    const b = build([...packs, ...dishes]);
    expect(b.header.left_out.off).toEqual({
      'an older row on the same code or barcode': 1,
      'barcode kept from USDA Branded': 0,
      [NO_BARCODE]: 2,
    });
    expect(b.report.left_out_no_barcode).toBe(2);
    expect(b.report.rows).toEqual({ 'usda-branded': 1, off: 2 });
    expect(b.report.rows).toEqual(b.header.rows_per_source);
    expect(b.report.rows_found).toEqual({ 'usda-branded': 1, off: 4 });
    // Its brand cell is no line of the lists a person reads.
    expect([b.header.no_brand_names, b.header.read_as_no_brand]).toEqual([[], []]);
  });

  it('a USDA food without a barcode stays, and is not counted', () => {
    const b = build(packs, [{}, { gtinUpc: '' }, { gtinUpc: '201774762093856612345' }]);
    expect(b.keys.filter((k) => k.startsWith('usda-branded:'))).toHaveLength(3);
    expect(b.header.left_out['usda-branded']).not.toHaveProperty([NO_BARCODE]);
  });

  it.each<[number, boolean]>([
    [22, false],
    [17, true],
  ])(
    'the size check takes the foods before this rule: %i are right, 20 were found',
    (right, stop) => {
      const more = Array.from({ length: 16 }, (_, i): OffFood => [String(4000000000000 + i)]);
      const { next } = build([...packs, ...more, ...dishes], [{}], expecting(1, right)).report;
      expect(next.startsWith('STOP: OPEN FOOD FACTS HAS 20 FOODS, NOT NEAR')).toBe(stop);
      expect(next.startsWith('Next: step 3.')).toBe(!stop);
    },
  );

  it.each<[number, number, string]>([
    [1, 10, 'Next: step 3. '],
    [
      1,
      9,
      'STOP: 1 OF THE 9 FOODS OF OPEN FOOD FACTS HAVE NO BARCODE, MORE THAN ONE IN TEN. TELL THE OPERATOR. ',
    ],
    [
      3,
      20,
      'STOP: 3 OF THE 20 FOODS OF OPEN FOOD FACTS HAVE NO BARCODE, MORE THAN ONE IN TEN. TELL THE OPERATOR. ',
    ],
  ])('the report does the sum: %i of %i foods without a barcode', (bad, found, says) => {
    const foods = Array.from({ length: found }, (_, i): OffFood => {
      return i < bad ? [`${i}`] : [String(4000000000000 + i)];
    });
    const { next } = build(foods, [{}], expecting(1, found)).report;
    expect(next.slice(0, says.length)).toBe(says);
  });

  it('a file that is too short as well: both are said in one line', () => {
    const { next } = build([...packs, ...dishes], [{}], expecting(1, 9)).report;
    expect(next).toMatch(
      /^STOP: OPEN FOOD FACTS HAS 4 FOODS, NOT NEAR 9; 2 OF THE 4 FOODS OF OPEN FOOD FACTS HAVE NO BARCODE, /,
    );
  });

  it('the report names the 40 most common brands among them, most first, and no other food', () => {
    const brands = [
      ...Array.from({ length: 41 }, (_, i) => `Diner ${10 + i}`),
      ...['Zaxby\u2019s', 'Zaxby\u2019s', 'Zaxby\u2019s'],
      ...['N/A,Taco Bell', 'Taco Bell'],
      ...['', 'N/A'],
    ];
    const long = (i: number) => `2017747620938${10 + i}`;
    const foods = brands.map((b, i): OffFood => [long(i), b, 'Tuna']);
    foods.push([long(0), 'Diner 10', 'Tuna']); // the export lists some codes twice
    foods.push(['4260688630228', 'Taco Bell', 'Taco Bell, Double Tostada']);
    const b = build([...packs, ...foods]);
    const { left_out_brands: shown } = JSON.parse(b.stdout) as { left_out_brands: unknown[] };
    expect(shown).toEqual([
      ['Taco Bell', 3],
      ['Zaxby\u2019s', 3],
      ['(no brand)', 2],
      ...Array.from({ length: 37 }, (_, i) => [`Diner ${10 + i}`, 1]),
    ]);
    const printed = b.stdout.split('\n');
    const line = printed.indexOf('"left_out_brands": [');
    expect(printed[line - 1]).toMatch(/^"left_out_brands_look_for": ".* restaurants.*step 3.*",$/);
    expect(printed[line + 2]).toBe('  ["Zaxby\u2019s", 3],');
    expect(Object.keys(b.header)).not.toContain('left_out_brands');
  });

  it('a file with no barcode at all stops the build, and no list is written', () => {
    const r = run(dishes);
    expect([r.status, r.stderr]).toEqual([
      1,
      expect.stringContaining('STOP: no food from Open Food Facts'),
    ]);
    expect(existsSync(r.out)).toBe(false);
  });

  it('--off-only and the loader take the new file', () => {
    const b = build([...packs, ...dishes, ['B00ABCDEFG1']]);
    const cut = `${b.out}.off.gz`;
    const r = spawnSync('python3', [SCRIPT, '--off-only', b.out, cut], { encoding: 'utf8' });
    expect(r.stdout).toMatch(/^2 Open Food Facts rows /);
    const loaded = (gz: Buffer) => checkBrandList(gz).map((f) => f.source_key);
    expect(loaded(b.gz)).toEqual(b.keys);
    expect(loaded(readFileSync(cut))).toEqual(b.keys.filter((k) => k.startsWith('off:')));
  });
});

describe('the report says how many foods have a name in each place', () => {
  const PLACES = ['USDA pack name', 'USDA maker', 'Open Food Facts brand'];
  const gold = { brandOwner: 'Acme', brandName: 'GOLD' };
  it.each<[string, Food[], string[], number[]]>([
    ['every cell has a name', [gold, gold], ['Gold', 'Gold'], [2, 2, 2]],
    ['no Open Food Facts brand', [gold, gold], ['', ''], [2, 2, 0]],
    ['no maker', [{ ...gold, brandOwner: undefined }, gold], ['Gold', ''], [2, 1, 1]],
    ['no pack name', [{ brandOwner: 'Acme', brandName: '' }], ['Gold'], [0, 1, 1]],
    [
      'a name that is read as no brand',
      [{ brandOwner: 'N/A', brandName: '***' }],
      ['N/A'],
      [0, 0, 0],
    ],
    [
      // The brand of the row is the maker alone here, and the pack still has its name.
      'a pack name that the maker holds',
      [{ brandOwner: 'Gold Foods', brandName: 'GOLD' }],
      ['Gold'],
      [1, 1, 1],
    ],
  ])('%s', (_name, usda, brands, counts) => {
    const codes = ['0860129002152', '4260688630227'];
    const { report } = build(
      // A dish without a barcode is not in the list, so its brand does not count.
      [['201774762093856612345', 'Subway'], ...brands.map((b, i): OffFood => [codes[i], b])],
      usda.map((f) => ({ subbrandName: undefined, ...f })),
    );
    expect(report.foods_with_a).toEqual(Object.fromEntries(PLACES.map((p, i) => [p, counts[i]])));
  });
});

it('step 8 of the page says what the loader prints: lines at once, then nothing, then the line "brand_foods after"', async () => {
  const { out } = build([['0860129002152']]);
  const log: string[] = [];
  let atOnce = -1; // the lines a person sees while the foods are written
  const size = { rows: 0, tableBytes: 0, indexBytes: 0 };
  const session = {
    databaseName: async () => 'none',
    tableSize: async () => size,
    presentKeys: async () => 0,
    inTransaction: <T>(fn: (w: { write: () => Promise<typeof written> }) => Promise<T>) =>
      fn({ write: async () => ((atOnce = log.length), written) }),
    close: async () => undefined,
  };
  const written = { inserted: 2, updated: 0 };
  const argv = ['node', 'load', out, '--database-url', 'postgresql://none/none', '--confirm'];
  expect(
    await load(
      argv,
      () => session,
      (l) => log.push(l),
    ),
  ).toBe(0);
  const page = readFileSync(SCRIPT, 'utf8').replace(/\s+/g, ' ');
  const step = / 8\. The load, .*? 9\. /.exec(page)?.[0] ?? '';
  const [, count, end] =
    /It prints (\w+) lines, then nothing for some minutes; it is done when the line "(.*?)" is there\./.exec(
      step,
    ) ?? [];
  expect(['no', 'one', 'two', 'three', 'four'].indexOf(count)).toBe(atOnce);
  expect(log.slice(0, atOnce).join()).not.toContain(end);
  expect(log[log.length - 1]).toContain(`${end}:`);
});

it('the lines under "Run", copied from the file as they stand, build the list from the two downloads', () => {
  const dir = mkdtempSync(join(tmpdir(), 'brand-load-4-run-'));
  symlinkSync(join(ROOT, 'scripts'), join(dir, 'scripts'));
  const zipped = 'FoodData_Central_branded_food_json_2026-10-29';
  writeFileSync(join(dir, 'foods.json'), `{"BrandedFoods": [\n${usdaText([{}])}]}\n`);
  const zip = `import zipfile; zipfile.ZipFile('${zipped}.zip', 'w').write('foods.json')`;
  expect(spawnSync('python3', ['-c', zip], { cwd: dir }).status).toBe(0);
  const off = gzipSync(offText([['0860129002152']]));
  off.writeUInt32LE(Date.UTC(2026, 11, 8) / 1000, 4); // the download's day, as its gzip header has it
  writeFileSync(join(dir, 'en.openfoodfacts.org.products.csv.gz'), off);
  const [, lines] = /\nRun:\n((?: +.*\\\n)* +.*)\n/.exec(readFileSync(SCRIPT, 'utf8')) ?? [];
  const shell = spawnSync('bash', ['-c', lines], { cwd: dir, encoding: 'utf8' });
  expect([shell.status, shell.stderr]).toEqual([0, '']);
  expect(checkBrandList(readFileSync(join(dir, 'brand-foods.jsonl.gz')))).toHaveLength(2);
});
