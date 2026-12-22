/**
 * BRAND-PACK-NAME-BE: a list scripts/brand-foods/build.py builds, loaded by scripts/load-brand-foods.ts and read by
 * src/brand-foods/, both unchanged, on the replayed migration chain (rls-live-tests; only this test database is ever
 * loaded). The name on a pack finds its food, and so does its maker.
 * The fixture's KIRKLAND and WHOLE FOODS MARKET rows are left out of the list for their long name and their amounts,
 * so this file gives each a short name and the nutrients of a fixture food that is kept; their brands are USDA's own.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { searchBrandFoods } from '../../src/brand-foods/brand-foods.read';
import { storeBrandQuery } from '../../src/food/food-stores';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('brand-pack-name-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const ROOT = join(__dirname, '..', '..');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const STEP_MS = 120_000;

interface UsdaFood {
  fdcId: number;
  description: string;
}

function run(command: string, args: string[]): string {
  const r = spawnSync(command, args, {
    cwd: ROOT,
    encoding: 'utf8',
    env: { ...process.env, DATABASE_URL: '', DIRECT_URL: '' },
  });
  if (r.status !== 0)
    throw new Error(`${command} exited ${String(r.status)}: ${r.stdout}${r.stderr}`);
  return r.stdout;
}

/** The fixture's list, its KIRKLAND and WHOLE FOODS MARKET foods made ones the list keeps. */
function buildList(): string {
  const dir = mkdtempSync(join(tmpdir(), 'brand-pack-name-rls-'));
  const [name] = readdirSync(join(FIXTURE, 'usda-branded'));
  const foods = readFileSync(join(FIXTURE, 'usda-branded', name), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('{"'))
    .map((l) => JSON.parse(l.replace(/,\s*$/, '')) as UsdaFood);
  const kept = foods.find((f) => f.fdcId === 577616) as UsdaFood & { foodNutrients: unknown };
  const short: Record<number, string> = { 2487074: 'EUROPEAN COOKIES', 2425895: 'CHICKEN DIP' };
  const lines = foods.map((f) =>
    JSON.stringify(
      short[f.fdcId] ? { ...f, description: short[f.fdcId], foodNutrients: kept.foodNutrients } : f,
    ),
  );
  mkdirSync(join(dir, 'usda'));
  writeFileSync(join(dir, 'usda', name), `${lines.join('\n')}\n`);
  const out = join(dir, 'list.jsonl.gz');
  run('python3', ['scripts/brand-foods/build.py', join(dir, 'usda'), join(FIXTURE, 'off-us'), out]);
  return out;
}

(DB_URL ? describe : describe.skip)(
  'BRAND-PACK-NAME-BE: a built list loads, and the pack name finds the food',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    let loaded = '';
    beforeAll(() => {
      const args = [buildList(), '--database-url', DB_URL, '--confirm'];
      loaded = run('node', [
        '-r',
        'ts-node/register/transpile-only',
        'scripts/load-brand-foods.ts',
        ...args,
      ]);
    }, STEP_MS);
    afterAll(() => prisma.$disconnect());

    it('the loader takes every row of the built file', () => {
      expect(loaded).toMatch(/file: 21 rows checked \(10 usda-branded, 11 off\)/);
      expect(loaded).toMatch(/loaded: 21 inserted, 0 updated, 0 unchanged/);
    });

    it.each([
      ['kirkland', 'usda-branded:2487074'],
      ['kirkland cookies', 'usda-branded:2487074'],
      ['costco', 'usda-branded:2487074'],
      ['whole foods', 'usda-branded:2425895'],
      ['wells select dip', 'usda-branded:2425895'],
      ['splenda', 'usda-branded:2316052'],
      ['pacific', 'usda-branded:2757459'],
    ])('"%s" finds %s', async (typed, key) => {
      expect((await searchBrandFoods(prisma, typed)).map((r) => r.source_key)).toEqual([key]);
    });

    it('a pack name split in two (KIRKLAND, SIGNATURE): "costco" and "kirkland signature" both find its row', async () => {
      const keys = async (typed: string) =>
        (await searchBrandFoods(prisma, typed)).map((r) => r.source_key);
      const split = ['usda-branded:2487074'];
      // Food search also asks for the store's own brand: "costco cookies" as "kirkland signature cookies".
      const asked = storeBrandQuery('costco cookies');
      expect(asked).toBe('kirkland signature cookies');
      expect([await keys('costco'), await keys('kirkland signature'), await keys(asked!)]).toEqual([
        split,
        split,
        split,
      ]);
    });
  },
);
