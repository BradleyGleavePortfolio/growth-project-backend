/**
 * Review tests for growth-project-backend#1342 (LS lens, round 1), run on scripts/brand-foods/build.py as it is.
 * C2, C3 and C4 fail at 396681b8e539560d9acb9d1600e0fd389be4a610. C5's two cases pass there: they guard a rule no case of
 * the PR's own suite holds.
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { checkBrandList } from '../scripts/load-brand-foods';

const ROOT = join(__dirname, '..');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const [USDA_NAME] = readdirSync(join(FIXTURE, 'usda-branded'));
type Food = Record<string, unknown>;
const base = readFileSync(join(FIXTURE, 'usda-branded', USDA_NAME), 'utf8')
  .split('\n')
  .filter((l) => l.startsWith('{"'))
  .map((l) => JSON.parse(l.replace(/,\s*$/, '')) as Food)
  .find((f) => f.fdcId === 577616);

/** build.py on these foods, each a copy of one kept fixture food with no code. */
function build(foods: Food[]) {
  const dir = mkdtempSync(join(tmpdir(), 'ls-1342-'));
  mkdirSync(join(dir, 'usda'));
  const lines = foods.map((f, i) =>
    JSON.stringify({ ...base, gtinUpc: undefined, description: 'NUTS', fdcId: 9100001 + i, ...f }),
  );
  writeFileSync(join(dir, 'usda', USDA_NAME), `${lines.join('\n')}\n`);
  const out = join(dir, 'list.jsonl.gz');
  const args = ['scripts/brand-foods/build.py', join(dir, 'usda'), join(FIXTURE, 'off-us'), out];
  const r = spawnSync('python3', args, { cwd: ROOT, encoding: 'utf8' });
  const why = r.stderr.trim().split('\n').pop() ?? '';
  return { out, status: r.status, why };
}
/** The brands the unchanged loader takes from the built file. */
function brandsOf(foods: Food[]): (string | null)[] {
  const { out, status, why } = build(foods);
  expect({ status, why }).toEqual({ status: 0, why: '' });
  return checkBrandList(readFileSync(out))
    .filter((r) => r.source_key.startsWith('usda-branded:91'))
    .map((r) => r.brand);
}

describe('LS-1342-r1 C2: the report shows a name that says there is no brand', () => {
  const header = (foods: Food[]) =>
    gunzipSync(readFileSync(build(foods).out))
      .toString()
      .split('\n')[0];
  const many = Array.from({ length: 40 }, (_, i) =>
    Array.from({ length: 3 }, () => ({ brandOwner: 'Acme', brandName: `STORE ${10 + i}` })),
  ).flat();
  it('a pack name with fewer foods than the 40 most common ones', () => {
    expect(header([...many, { brandOwner: 'Acme', brandName: 'NO BRAND' }])).toContain('NO BRAND');
  });
  it('a maker', () => {
    const makers = Array.from({ length: 50 }, () => ({ brandOwner: 'N/A', brandName: 'PACIFIC' }));
    expect(header(makers)).toContain('N/A');
  });
});

describe('LS-1342-r1 C3: one odd pack name does not stop the build or the load', () => {
  it.each<[string, Food]>([
    ['a number', { brandName: 365 }],
    ['a list', { brandName: ['GOLD'] }],
    ['a number as the second name', { brandName: '', subbrandName: 365 }],
    ['half of an emoji', { brandName: 'GOLD \ud83c' }],
    ['a zero character', { brandName: 'GO\u0000LD' }],
  ])('%s: the food keeps its maker and loads', (_name, odd) => {
    expect(brandsOf([{ brandOwner: 'Acme', ...odd }])[0]).toMatch(/Acme$/);
  });
});

describe('LS-1342-r1 C4: only a pack name standing in the food name is left out of the brand', () => {
  it('its words spread over the food name are not the pack name', () => {
    const food = { description: 'CHOCOLATE PROTEIN BAR, PURE COCOA', brandOwner: 'Acme' };
    expect(brandsOf([{ ...food, brandName: 'PURE PROTEIN' }])).toEqual(['PURE PROTEIN, Acme']);
  });
});

describe('LS-1342-r1 C5: a maker is dropped only when the pack name holds its words in a row, whole', () => {
  it.each([
    ['its words apart', 'Red Mill', 'RED STONE MILL', 'RED STONE MILL, Red Mill'],
    ['inside a longer word', 'Quest', 'QUESTBAR', 'QUESTBAR, Quest'],
  ])('%s', (_name, brandOwner, brandName, brand) => {
    expect(brandsOf([{ brandOwner, brandName }])).toEqual([brand]);
  });
});
