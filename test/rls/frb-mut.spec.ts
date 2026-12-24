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
    const kept = new Map<string, Promise<any>>();
    const once = (k: string, f: () => Promise<any>) => { if (!kept.has(k)) kept.set(k, f()); return kept.get(k)!; };
    const db = new Proxy(prisma as any, {
      get: (t, p) => {
        if (p === '$queryRaw') return (...a: any[]) => once(JSON.stringify(a), () => (t as any).$queryRaw(...a));
        if (p === '$transaction') return (f: any) => f({ $executeRawUnsafe: async () => 0, $queryRaw: (...a: any[]) => once(JSON.stringify(a), () => (t as any).$queryRaw(...a)) });
        const v = (t as any)[p]; return typeof v === 'function' ? v.bind(t) : v;
      },
    });
    const muts = ['headsilent', 'bestmatch', 'wholename', 'count365', 'halftyped', 'brandwords', 'holdsname', 'nameless', 'namelessmore', 'namelessportion', 'bbholds', 'bbnames', 'bbnick', 'blholds', 'blown', 'zeroalone', 'zeroalonenick', 'nokcal', 'zeroown', 'zerotier', 'aheadholds', 'aheadbrand', 'aheadnobrand', 'tb1', 'tb2', 'nottyped', 'overlap', 'twice', 'maker', 'everyname'];
    const part = all.filter((t) => !lists.foods.includes(t) && !lists.everyday.some((e: string) => e.startsWith(t)));
    const first = async (S: any) => {
      const s = new S(db); const res: any = {};
      for (const t of part) {
        const a: any = await s.search(t, 50, '00000000-0000-0000-0000-000000000000');
        res[t] = a.results.slice(0, 2).map((r: any) => [r.name, r.brand_or_restaurant, r.serving_description, Number(r.serving_size_grams), Number(r.calories)].join(' | '));
      }
      return res;
    };
    const show = (o: any) => process.stdout.write('\nFRBP:' + gzipSync(JSON.stringify(o), { level: 9 }).toString('base64') + '\n');
    const rows = checkBrandList(readFileSync(join(__dirname, 'frb-list.jsonl.gz')));
    for (let i = 0; i < rows.length; i += BATCH_SIZE) await prisma.$queryRaw(batchStatement(rows.slice(i, i + BATCH_SIZE)));
    await prisma.$executeRawUnsafe('ANALYZE brand_foods');
    for (const st of ['E', 'R']) {
      state = st; kept.clear();
      const base = await first(New);
      show({ base: st, searches: part.length });
      for (const m of muts) {
        const got = await first(require('../../src/frbm_' + m + '/food.service').FoodService);
        show({ m, st, moved: part.filter((t) => JSON.stringify(got[t]) !== JSON.stringify(base[t])).map((t) => [t, base[t], got[t]]) });
      }
    }
  }, 1_500_000);
});
