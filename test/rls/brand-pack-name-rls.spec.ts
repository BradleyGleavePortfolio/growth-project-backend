/**
 * BRAND-PACK-NAME-BE: a list scripts/brand-foods/build.py builds, loaded by scripts/load-brand-foods.ts and read by
 * src/brand-foods/, both unchanged, on the replayed migration chain (rls-live-tests; only this test database is ever
 * loaded). The name on a pack finds its food, and so does its maker.
 * The fixture's KIRKLAND and WHOLE FOODS MARKET rows are left out of the list for their long name and their amounts,
 * so this file gives each a short name and the nutrients of a fixture food that is kept; their brands are USDA's own.
 * BRAND-LOAD-2-BE: a list with odd cells and with names that say there is no brand goes the same way, --dry-run first.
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

/** The loader, as a person runs it on this test's database. */
const load = (list: string, flag: '--dry-run' | '--confirm') =>
  run('node', [
    '-r',
    'ts-node/register/transpile-only',
    'scripts/load-brand-foods.ts',
    list,
    '--database-url',
    DB_URL,
    flag,
  ]);

/** The fixture's list, its KIRKLAND and WHOLE FOODS MARKET foods made ones the list keeps; or a list of these foods
 * in place of the fixture's USDA ones, each on the nutrients of a fixture food that is kept. */
function buildList(own?: Record<string, unknown>[]): string {
  const dir = mkdtempSync(join(tmpdir(), 'brand-pack-name-rls-'));
  const [name] = readdirSync(join(FIXTURE, 'usda-branded'));
  const foods = readFileSync(join(FIXTURE, 'usda-branded', name), 'utf8')
    .split('\n')
    .filter((l) => l.startsWith('{"'))
    .map((l) => JSON.parse(l.replace(/,\s*$/, '')) as UsdaFood);
  const kept = foods.find((f) => f.fdcId === 577616) as UsdaFood & { foodNutrients: unknown };
  const short: Record<number, string> = { 2487074: 'EUROPEAN COOKIES', 2425895: 'CHICKEN DIP' };
  const lines = own
    ? own.map((f) => JSON.stringify({ ...kept, gtinUpc: undefined, ...f }))
    : foods.map((f) =>
        JSON.stringify(
          short[f.fdcId]
            ? { ...f, description: short[f.fdcId], foodNutrients: kept.foodNutrients }
            : f,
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
      loaded = load(buildList(), '--confirm');
    }, STEP_MS);
    afterAll(() => prisma.$disconnect());

    it('the loader takes every row of the built file', () => {
      expect(loaded).toMatch(/file: 20 rows checked \(10 usda-branded, 10 off\)/);
      expect(loaded).toMatch(/loaded: 20 inserted, 0 updated, 0 unchanged/);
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

    it(
      'a list with odd cells and names that say there is no brand: --dry-run writes nothing, then it loads',
      async () => {
        const usda = (n: number, more: object) => ({
          fdcId: 9200000 + n,
          brandOwner: 'Acme',
          ...more,
        });
        const list = buildList([
          usda(1, { description: 'PURE COCOA PROTEIN BAR', brandName: 'PURE PROTEIN' }),
          usda(2, { description: 'ZERO\u0000NUTS', brandName: 'GOLD\u0000LEAF \ud83c' }),
          usda(3, { description: 'PLAIN NUTS', brandName: 365, subbrandName: ['X'] }),
          // Names no person will put into NO_BRAND; then a maker that is in it (BRAND-LOAD-3-BE).
          usda(4, { description: 'LONE NUTS', brandName: 'NO TEST BRAND', brandOwner: 'TEST N/A' }),
          usda(5, { description: 'BARE NUTS', brandName: 'TEST N.A.', brandOwner: 'N/A' }),
        ]);
        const own = () =>
          prisma.brandFood.count({ where: { source_key: { contains: ':920000' } } });
        const dry = load(list, '--dry-run');
        expect(dry).toMatch(/file: 16 rows checked \(5 usda-branded, 11 off\)/);
        expect(dry).toMatch(/dry run: 6 new, 10 already in brand_foods; .*; nothing written/);
        expect(await own()).toBe(0);
        expect(load(list, '--confirm')).toMatch(/loaded: 6 inserted, 0 updated, 10 unchanged/);
        expect(await own()).toBe(5);
        const found = async (typed: string) =>
          (await searchBrandFoods(prisma, typed)).map((r) => [r.source_key, r.name, r.brand]);
        expect(await found('pure protein')).toEqual([
          ['usda-branded:9200001', 'PURE COCOA PROTEIN BAR', 'PURE PROTEIN, Acme'],
        ]);
        expect(await found('goldleaf')).toEqual([
          ['usda-branded:9200002', 'ZERONUTS', 'GOLDLEAF, Acme'],
        ]);
        expect(await found('plain nuts')).toEqual([['usda-branded:9200003', 'PLAIN NUTS', 'Acme']]);
        expect(await found('lone nuts')).toEqual([
          ['usda-branded:9200004', 'LONE NUTS', 'NO TEST BRAND, TEST N/A'],
        ]);
        expect(await found('bare nuts')).toEqual([
          ['usda-branded:9200005', 'BARE NUTS', 'TEST N.A.'],
        ]);
      },
      STEP_MS,
    );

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
