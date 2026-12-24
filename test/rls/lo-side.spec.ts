// @ts-nocheck
/* eslint-disable */
// Review probe, throwaway: main's search and this head's, side by side, on the whole brand list. Never merged.
import { execSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { brotliDecompressSync, gzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { searchBrandFoods } from '../../src/brand-foods/brand-foods.read';
import { FoodService as New } from '../../src/food/food.service';
import { FoodService as Old } from '../../src/food0/food.service';
import { FoodService as Fix } from '../../src/foodfix/food.service';
import { FoodService as Fix2 } from '../../src/foodfix2/food.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
const ROOT = join(__dirname, '..', '..');
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const L = json(join(__dirname, 'lo-searches.json'));
const bar: string[] = json(join(ROOT, 'test/food-score/bar/rows.json')).rows.map((r: any) => r.typed);
const foods: string[] = json(join(ROOT, 'test/food-score/foods.json')).rows.map((r: any) => r.typed);
const saved: Record<string, [string, any]> = {};
for (const d of ['test/food-score', 'test/food-score/bar']) {
  const idx = json(join(ROOT, d, 'answers', 'index.json'));
  for (const k of Object.keys(idx)) saved[k] = [join(ROOT, d, 'answers'), idx[k]];
}
const T0 = Date.now();
const say = (s: string) => process.stdout.write(`\nLOSAY ${Math.round((Date.now() - T0) / 1000)}s ${s}\n`);
describe('side by side', () => {
  let prisma: PrismaClient;
  let db: any;
  let state = 'E';
  let slow = 0;
  let calls: string[] = [];
  const memo = new Map<string, Promise<any>>();
  const url = (liveTestDatabaseUrl() ?? '').replace(/connection_limit=\d+/, 'connection_limit=6');
  const query = (...args: any[]) => {
    const key = JSON.stringify(args);
    let p = memo.get(key);
    if (!p) {
      const t = Date.now();
      p = (prisma.$queryRaw as any)(...args).then((r: any) => { if (Date.now() - t > 2500) slow++; return r; });
      memo.set(key, p!);
    }
    return p;
  };
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url } } });
    db = new Proxy(prisma, { get: (t: any, k) => k === '$queryRaw' ? query
      : k === '$transaction' ? (fn: any) => fn({ $executeRawUnsafe: async () => 0, $queryRaw: query }) : Reflect.get(t, k) });
    const seeds: any[] = json(join(ROOT, 'prisma', 'data', 'seed-foods.json'));
    await prisma.foodItem.createMany({ data: seeds.map(({ brand, food_category, tags, ...food }) => ({ ...food, brand_or_restaurant: brand, category: 'generic',
      tags: [...(tags ?? []), `category:${food_category}`, 'seed:common-foods'], search_aliases: [], nutrient_basis: 'PER_100G' })) });
    await loadUsdaFoods(prisma, parseUsdaFoods(readFileSync(join(ROOT, 'prisma', 'data', 'usda-foods.jsonl.gz'))));
    process.env.USDA_API_KEY = 'k';
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => {
      const u = String(input).replace(/&api_key=[^&]*/g, '');
      const usda = u.includes('nal.usda.gov');
      calls.push(u.replace(/^https:\/\/[^?]*\?/, usda ? 'USDA ' : 'OFF '));
      if (state === 'R' || (state === 'U' && !usda) || (state === 'O' && usda)) return new Response('{}', { status: 429 });
      if (state[0] === 'E') {
        const a = saved[u];
        if (!a) return new Response('{}', { status: 429 });
        return new Response(new Uint8Array(brotliDecompressSync(readFileSync(join(a[0], a[1].body_file)))), { status: a[1].status });
      }
      const q = decodeURIComponent(/(?:query|search_terms)=([^&]*)/.exec(u)![1]);
      const rows = (await searchBrandFoods({ $queryRaw: query } as any, q, 50)).filter((r) => r.source_key.startsWith('usda') === usda).slice(0, 20);
      const label = (r: any) => Number(r.serving_size_grams) !== 100;
      if (usda) return new Response(JSON.stringify({ foods: rows.map((r) => ({
        fdcId: Number(r.source_key.split(':')[1]), description: r.name, brandOwner: r.brand ?? undefined, dataType: 'Branded', gtinUpc: r.barcode, foodCategory: r.category ?? undefined,
        ...(label(r) ? { householdServingFullText: r.serving_description, servingSize: Number(r.serving_size_grams), servingSizeUnit: 'g' } : {}),
        foodNutrients: [['Energy', 'KCAL', r.calories], ['Protein', 'G', r.protein_g], ['Carbohydrate, by difference', 'G', r.carbs_g], ['Total lipid (fat)', 'G', r.fat_g]].map(([nutrientName, unitName, value]) => ({ nutrientName, unitName, value: Number(value) })) })) }), { status: 200 });
      return new Response(JSON.stringify({ products: rows.map((r) => ({ code: r.source_key.slice(4), product_name: r.name, brands: r.brand ?? undefined,
        ...(label(r) ? { serving_size: r.serving_description, serving_quantity: Number(r.serving_size_grams) } : {}),
        nutriments: { 'energy-kcal_100g': Number(r.calories), proteins_100g: Number(r.protein_g), carbohydrates_100g: Number(r.carbs_g), fat_100g: Number(r.fat_g), ...(label(r) ? { 'energy-kcal_serving': (Number(r.calories) * Number(r.serving_size_grams)) / 100 } : {}) } })) }), { status: 200 });
    });
  }, 300_000);
  afterAll(async () => { await prisma.$disconnect(); });
  const one = async (S: any, t: string) => {
    for (let n = 0; ; n++) {
      slow = 0; calls = [];
      const a = await new S(db).search(t, 50, '00000000-0000-0000-0000-000000000000');
      if (slow && n < 3) continue;
      const zeros = a.results.map((r: any, i: number) => (Number(r.calories) === 0 ? i : -1)).filter((i: number) => i >= 0);
      return [a.corrected_query ?? '', a.results.length, zeros.length, zeros[0] ?? -1, calls.slice(),
        ...a.results.slice(0, 6).map((r: any) => [r.name, r.brand_or_restaurant, r.serving_description, Number(r.serving_size_grams), Number(r.calories), r.id.slice(0, 24), Number(r.protein_g)])];
    }
  };
  const run = async (st: string, list: string[]) => {
    state = st;
    const out: any = {};
    const vocab = [new Old(db), new New(db), new Fix(db), new Fix2(db)] as any[];
    for (const v of vocab) await v.search('zzzq', 50, '00000000-0000-0000-0000-000000000000');
    for (const [who, i] of [['old', 0], ['new', 1], ['fix', 2], ['fix2', 3]] as const) {
      const made = vocab[i].vocabulary;
      const S: any = function (d: any) { const s: any = i === 3 ? new Fix2(d) : i === 2 ? new Fix(d) : i ? new New(d) : new Old(d); s.vocabulary = made; return s; };
      out[who] = {};
      for (const t of [...new Set(list)]) out[who][t] = await one(S, t);
    }
    const b = gzipSync(JSON.stringify(out), { level: 9 }).toString('base64');
    process.stdout.write(`\n${b.match(/.{1,30000}/g)!.map((l, n) => `LOX ${st} ${String(n).padStart(4, '0')} ${l}`).join('\n')}\nLOEND ${st}\n`);
    say(`state ${st}: ${list.length} searches`);
  };
  it('runs', async () => {
    await run('E', [...bar, ...foods]);
    const sh = (c: string) => { const o = execSync(c, { cwd: ROOT, encoding: 'utf8', maxBuffer: 1 << 28, shell: '/bin/bash' }); say(c.slice(0, 60)); return o; };
    sh(`mkdir -p /tmp/lo && cd /tmp/lo && (curl -sSfLO https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_branded_food_json_2026-10-29.zip & curl -sSfLO https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz & wait) && ls -l`);
    const rep = sh(`python3 scripts/brand-foods/build.py /tmp/lo/FoodData_Central_branded_food_json_2026-10-29.zip /tmp/lo/en.openfoodfacts.org.products.csv.gz /tmp/lo/brand-foods.jsonl.gz`);
    say(rep.slice(0, 700).replace(/\s+/g, ' '));
    const cols = 'source_key,barcode,name,brand,category,calories,protein_g,carbs_g,fat_g,saturated_fat_g,fiber_g,sugar_g,sodium_mg,serving_description,serving_size_grams,source_file_date';
    const bare = url.split('?')[0];
    say(sh(`python3 test/rls/lo_copy.py /tmp/lo/brand-foods.jsonl.gz | psql '${bare}' -v ON_ERROR_STOP=1 -c "\\copy brand_foods(${cols}) FROM STDIN WITH (FORMAT csv, NULL '\\N')" && psql '${bare}' -c 'VACUUM ANALYZE brand_foods'`));
    memo.clear();
    const all: string[] = [...new Set<string>([...L.more, ...L.whole, ...L.letters])];
    for (let i = 0; i < all.length; i += 4) await Promise.all(all.slice(i, i + 4).map((t) => searchBrandFoods({ $queryRaw: query } as any, t, 50).catch(() => [])));
    say('warm');
    await run('R', all);
    await run('L', all);
    await run('U', all);
    await run('O', all);
    await run('El', [...bar, ...foods]);
  }, 1_700_000);
});
