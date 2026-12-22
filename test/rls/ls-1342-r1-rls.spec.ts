/**
 * Review test for growth-project-backend#1342 (LS lens, round 1), C1: fails at
 * 396681b8e539560d9acb9d1600e0fd389be4a610. A list built by scripts/brand-foods/build.py, read by src/brand-foods/.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { batchStatement, checkBrandList } from '../../scripts/load-brand-foods';
import { searchBrandFoods } from '../../src/brand-foods/brand-foods.read';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('ls-1342-r1-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const ROOT = join(__dirname, '..', '..');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');

(DB_URL ? describe : describe.skip)('LS-1342-r1 C1: a food named after its pack', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  beforeAll(async () => {
    const [name] = readdirSync(join(FIXTURE, 'usda-branded'));
    const base = readFileSync(join(FIXTURE, 'usda-branded', name), 'utf8')
      .split('\n')
      .filter((l) => l.startsWith('{"'))
      .map((l) => JSON.parse(l.replace(/,\s*$/, '')) as { fdcId: number })
      .find((f) => f.fdcId === 577616);
    const brand = { brandOwner: 'Target Stores', brandName: 'ARCHER FARMS', gtinUpc: undefined };
    const foods = ['ARCHER FARMS, TRAIL MIX', 'CHEWY GRANOLA BARS WITH TRAIL MIX'].map(
      (description, i) => JSON.stringify({ ...base, ...brand, description, fdcId: 9200001 + i }),
    );
    const dir = mkdtempSync(join(tmpdir(), 'ls-1342-rls-'));
    mkdirSync(join(dir, 'usda'));
    writeFileSync(join(dir, 'usda', name), `${foods.join('\n')}\n`);
    const out = join(dir, 'list.jsonl.gz');
    const args = ['scripts/brand-foods/build.py', join(dir, 'usda'), join(FIXTURE, 'off-us'), out];
    expect(spawnSync('python3', args, { cwd: ROOT }).status).toBe(0);
    await prisma.$queryRaw(batchStatement(checkBrandList(readFileSync(out))));
  }, 60_000);
  afterAll(() => prisma.$disconnect());

  it('"archer farms trail mix": the food with that name comes before a granola bar of the brand', async () => {
    const found = await searchBrandFoods(prisma, 'archer farms trail mix');
    expect(found.map((r) => r.name)).toEqual([
      'ARCHER FARMS, TRAIL MIX',
      'CHEWY GRANOLA BARS WITH TRAIL MIX',
    ]);
  });
});
