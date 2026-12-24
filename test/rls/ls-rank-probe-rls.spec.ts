/**
 * LS lens probe for FOOD-RANK-BE, never merged: the same searches on main's food search (src/food_main) and on this one,
 * with real rows of the brand list, in three states. Prints the first rows; it asserts nothing about them.
 * Rows: USDA FoodData Central (public domain); (c) Open Food Facts contributors, ODbL 1.0.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { BATCH_SIZE, batchStatement, checkBrandList } from '../../scripts/load-brand-foods';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { FoodService as Head } from '../../src/food/food.service';
import { FoodService as Fix } from '../../src/food_fix/food.service';
import { FoodService as Main } from '../../src/food_main/food.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DIR = join(__dirname, '..', 'fixtures', 'ls-rank');
const ROOT = join(__dirname, '..', '..');
const searches = readFileSync(join(DIR, 'searches.txt'), 'utf8').split('\n').filter(Boolean);
type Live = (string | number | null)[];
const wordsOf = (t: unknown) =>
  (String(t ?? '').toLowerCase().normalize('NFD').replace(/\p{M}|'/gu, '').match(/[\p{L}\p{N}]+/gu) ?? []).map((w) =>
    w.length > 3 ? w.replace(/(ies|es|s|y|e)$/, '') : w,
  );
const SMALL = /^(an?|and|of|with|the|in|for|to|on|by|its?|s|t)$/;
const live: { o: { row: Live; w: Set<string> }[]; u: { row: Live; w: Set<string> }[] } = { o: [], u: [] };
for (const line of gunzipSync(readFileSync(join(DIR, 'live.jsonl.gz'))).toString('utf8').split('\n')) {
  if (!line) continue;
  const row = JSON.parse(line) as Live;
  live[row[0] as 'o' | 'u'].push({ row, w: new Set(wordsOf(`${row[2]} ${row[3] ?? ''}`)) });
}
const found = (from: 'o' | 'u', q: string) => {
  const ws = wordsOf(q).filter((w) => !SMALL.test(w));
  return ws.length ? live[from].filter(({ w }) => ws.every((x) => w.has(x))).map((x) => x.row) : [];
};
let services: 'refuse' | 'live' = 'refuse';
let asked = 0;
function answer(url: string): Response {
  asked += 1;
  if (services === 'refuse') return new Response('{}', { status: 429 });
  const u = new URL(url);
  if (u.pathname === '/cgi/search.pl') {
    const rows = found('o', u.searchParams.get('search_terms') ?? '').sort((a, b) => Number(b[10]) - Number(a[10]));
    const products = rows.slice(0, 20).map(([, code, product_name, brands, serving_size, q, kcal, p, c, f]) => ({
      code, product_name, brands, serving_size, serving_quantity: q,
      nutriments: {
        'energy-kcal_100g': kcal, proteins_100g: p, carbohydrates_100g: c, fat_100g: f,
        ...(q ? { 'energy-kcal_serving': (Number(kcal) * Number(q)) / 100 } : {}),
      },
    }));
    return new Response(JSON.stringify({ products }), { status: 200 });
  }
  const rows = found('u', u.searchParams.get('query') ?? '').sort(
    (a, b) => wordsOf(a[2]).length - wordsOf(b[2]).length || Number(b[1]) - Number(a[1]),
  );
  const foods = rows.slice(0, 20).map(([, fdcId, description, brandOwner, gtinUpc, servingSize, servingSizeUnit, householdServingFullText, kcal, p, c, f, foodCategory]) => ({
    fdcId, description, dataType: 'Branded', brandOwner, gtinUpc, servingSize, servingSizeUnit, householdServingFullText, foodCategory,
    foodNutrients: [
      ['Energy', 'KCAL', kcal], ['Protein', 'G', p], ['Carbohydrate, by difference', 'G', c], ['Total lipid (fat)', 'G', f],
    ].map(([nutrientName, unitName, value]) => ({ nutrientName, unitName, value })),
  }));
  return new Response(JSON.stringify({ foods }), { status: 200 });
}

describe('LS probe', () => {
  let prisma: PrismaClient;
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: liveTestDatabaseUrl() } } });
    const seeds: Record<string, unknown>[] = JSON.parse(readFileSync(join(ROOT, 'prisma', 'data', 'seed-foods.json'), 'utf8'));
    await prisma.foodItem.createMany({
      data: seeds.map(({ brand, food_category, tags, ...food }) => ({
        ...stub<{ name: string; calories: number; protein_g: number; carbs_g: number }>(food),
        ...stub<{ fat_g: number; serving_size_grams: number; serving_description: string }>(food),
        brand_or_restaurant: stub<string | null>(brand),
        category: 'generic' as const,
        tags: [...stub<string[]>(tags ?? []), `category:${String(food_category)}`, 'seed:common-foods'],
        search_aliases: [],
        nutrient_basis: 'PER_100G' as const,
      })),
    });
    await loadUsdaFoods(prisma, parseUsdaFoods(readFileSync(join(ROOT, 'prisma', 'data', 'usda-foods.jsonl.gz'))));
    process.env.USDA_API_KEY = 'ls-probe';
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => answer(String(input)));
  }, 300_000);
  afterAll(async () => { await prisma?.$disconnect(); });

  it('prints the first rows', async () => {
    const out: Record<string, unknown> = {};
    const states: ['refuse' | 'live', boolean][] = [['live', false], ['live', true], ['refuse', true]];
    const rows = checkBrandList(readFileSync(join(DIR, 'list.jsonl.gz')));
    for (const [mode, withList] of states) {
      services = mode;
      if (withList && !(await prisma.$queryRaw<{ n: bigint }[]>`SELECT count(*) n FROM brand_foods`)[0].n)
        for (let i = 0; i < rows.length; i += BATCH_SIZE) await prisma.$queryRaw(batchStatement(rows.slice(i, i + BATCH_SIZE)));
      if (withList) await prisma.$executeRawUnsafe('ANALYZE brand_foods');
      const main = new Main(stub<PrismaService>(prisma));
      const head = new Head(stub<PrismaService>(prisma));
      const fix = new Fix(stub<PrismaService>(prisma));
      for (const typed of searches) {
        const pair: unknown[] = [];
        for (const s of [main, head, fix]) {
          asked = 0;
          const viewer = randomUUID();
          const a = await s.search(typed, 50, viewer);
          pair.push([
            a.corrected_query ?? '', asked, a.results.length,
            ...a.results.slice(0, 6).map((r) => [r.id, r.name, r.brand_or_restaurant, r.serving_description, r.serving_size_grams, Number(r.calories), Number(r.protein_g)]),
          ]);
        }
        out[`${mode}${withList ? '+list' : ''}|${typed}`] = pair;
      }
    }
    const text = gzipSync(JSON.stringify(out), { level: 9 }).toString('base64');
    const size = 20000;
    for (let i = 0; i * size < text.length; i++) process.stdout.write(`\nLSP|${i}|${text.slice(i * size, (i + 1) * size)}\n`);
  }, 1_500_000);
});
