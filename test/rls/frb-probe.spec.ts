/* eslint-disable */
// PROBE, never committed to the pull request: first rows before and after, on a cut of the whole list.
import { readFileSync } from 'fs';
import { join } from 'path';
import { brotliDecompressSync, gzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { BATCH_SIZE, batchStatement, checkBrandList } from '../../scripts/load-brand-foods';
import { searchBrandFoods } from '../../src/brand-foods/brand-foods.read';
import { FoodService as New } from '../../src/food/food.service';
import { FoodService as Old } from '../../src/food0/food.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
const ROOT = join(__dirname, '..', '..');
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const lists = json(join(__dirname, 'frb-searches.json'));
const all: string[] = json(join(__dirname, 'frb-all.json'));
const saved: Record<string, [string, any]> = {};
for (const d of ['test/food-score', 'test/food-score/bar']) {
  const idx = json(join(ROOT, d, 'answers', 'index.json'));
  for (const k of Object.keys(idx)) saved[k] = [join(ROOT, d, 'answers'), idx[k]];
}
const u = (x: any) => x as any;
describe('probe', () => {
  let prisma: PrismaClient;
  let state = 'E';
  const missing = new Set<string>();
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: liveTestDatabaseUrl() } } });
    const seeds: any[] = json(join(ROOT, 'prisma', 'data', 'seed-foods.json'));
    await prisma.foodItem.createMany({
      data: seeds.map(({ brand, food_category, tags, ...food }) => ({
        ...food, brand_or_restaurant: brand, category: 'generic',
        tags: [...(tags ?? []), `category:${food_category}`, 'seed:common-foods'], search_aliases: [], nutrient_basis: 'PER_100G',
      })),
    });
    await loadUsdaFoods(prisma, parseUsdaFoods(readFileSync(join(ROOT, 'prisma', 'data', 'usda-foods.jsonl.gz'))));
    process.env.USDA_API_KEY = 'k';
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => {
      const url = String(input).replace(/&api_key=[^&]*/g, '');
      const usda = url.includes('nal.usda.gov');
      if (state === 'R' || (state === 'U' && !usda)) return new Response('{}', { status: 429 });
      const a = saved[url];
      if (a && state !== 'L' && state !== 'U') {
        return new Response(new Uint8Array(brotliDecompressSync(readFileSync(join(a[0], a[1].body_file)))), { status: a[1].status });
      }
      missing.add(url);
      if (state !== 'L' && state !== 'U') return new Response('{}', { status: 200 });
      const q = decodeURIComponent(/(?:query|search_terms)=([^&]*)/.exec(url)![1]);
      const rows = (await searchBrandFoods(prisma, q, 50)).filter((r) => r.source_key.startsWith('usda') === usda).slice(0, 20);
      if (usda)
        return new Response(JSON.stringify({ foods: rows.map((r) => ({
          fdcId: Number(r.source_key.split(':')[1]), description: r.name, brandOwner: r.brand ?? undefined, dataType: 'Branded', gtinUpc: r.barcode, foodCategory: r.category ?? undefined,
          ...(Number(r.serving_size_grams) !== 100 ? { householdServingFullText: r.serving_description, servingSize: Number(r.serving_size_grams), servingSizeUnit: 'g' } : {}),
          foodNutrients: [['Energy', 'KCAL', r.calories], ['Protein', 'G', r.protein_g], ['Carbohydrate, by difference', 'G', r.carbs_g], ['Total lipid (fat)', 'G', r.fat_g]].map(([nutrientName, unitName, value]) => ({ nutrientName, unitName, value: Number(value) })) })) }), { status: 200 });
      return new Response(JSON.stringify({ products: rows.map((r) => ({ code: r.source_key.slice(4), product_name: r.name, brands: r.brand ?? undefined,
        nutriments: { 'energy-kcal_100g': Number(r.calories), proteins_100g: Number(r.protein_g), carbohydrates_100g: Number(r.carbs_g), fat_100g: Number(r.fat_g) } })) }), { status: 200 });
    });
  }, 200_000);
  afterAll(async () => { await prisma.$disconnect(); });
  it('prints', async () => {
    const out: any = {};
    const run = async (st: string) => {
      state = st.replace(/l$/, '');
      for (const [who, S] of [['old', Old], ['new', New], ['var', New]] as const) {
        ((globalThis as any).FRB ??= {}).names = who === 'var';
        const s = new S(u(prisma));
        const res: any = (out[`${who}:${st}`] = {});
        for (const t of all) {
          const a = await s.search(t, 50, '00000000-0000-0000-0000-000000000000');
          res[t] = [a.corrected_query ?? '', a.results.length, ...a.results.slice(0, t.length && lists.order.concat(lists.bar).includes(t) ? 12 : 3).map((r) => [r.name, r.brand_or_restaurant, r.serving_description, Number(r.serving_size_grams), Number(r.calories), r.id.slice(0, 16)])];
        }
      }
    };
    await run('E');
    const rows = checkBrandList(readFileSync(join(__dirname, 'frb-list.jsonl.gz')));
    for (let i = 0; i < rows.length; i += BATCH_SIZE) await prisma.$queryRaw(batchStatement(rows.slice(i, i + BATCH_SIZE)));
    await prisma.$executeRawUnsafe('ANALYZE brand_foods');
    for (const st of ['El', 'Rl', 'Ll']) await run(st);
    out.missing = [...missing].filter((m) => lists.bar.concat(lists.foods).some((t: string) => m.includes(encodeURIComponent(t)))).sort();
    const b = gzipSync(JSON.stringify(out), { level: 9 }).toString('base64');
    const lines = b.match(/.{1,30000}/g)!.map((l, i) => `FRB${String(i).padStart(4, '0')}:${l}`);
    process.stdout.write(`\n${lines.join('\n')}\nFRBEND ${lines.length}\n`);
  }, 1_500_000);
});
