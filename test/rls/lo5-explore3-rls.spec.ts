// @ts-nocheck
// Review scratch (LO round 5): three readings of one search beside each other. Never merge.
import { randomUUID } from 'crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { BATCH_SIZE, batchStatement, checkBrandList } from '../../scripts/load-brand-foods';
import { FoodService as Head } from '../../src/food/food.service';
import { FoodService as Old } from '../../src/food/lo5-old.service';
import { FoodService as Five } from '../../src/food/lo5-p5.service';
import { wordRoot } from '../../src/food/food-word-root';
import { emptyList, loadListRows } from '../fixtures/brand-foods-search/list-rows';

const ROOT = join(__dirname, '..', '..');
const json = (p) => JSON.parse(readFileSync(join(ROOT, p), 'utf8'));
const lines = (p) => gunzipSync(readFileSync(join(ROOT, p))).toString().split('\n').slice(1).filter(Boolean).map((l) => JSON.parse(l));
const typedAll = json('test/fixtures/lo5/typed3.json');
const extra = json('test/fixtures/lo5/extra-rows.json');
const url = new URL(process.env.TEST_DATABASE_URL);
url.search = 'connection_limit=8';

jest.setTimeout(1500_000);
const wordsOf = (t) => t.normalize('NFD').replace(/\p{M}/gu, '').toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
const roots = (t) => new Set(wordsOf(t).map(wordRoot));

const catalog = lines('prisma/data/usda-foods.jsonl.gz');
const fixture = lines('test/fixtures/brand-foods-search/list-rows.jsonl.gz');
const cut = lines('test/fixtures/lo5/usda-cut.jsonl.gz');
const nut = (r) => [
  { nutrientName: 'Energy', unitName: 'KCAL', value: r.calories },
  { nutrientName: 'Protein', unitName: 'G', value: r.protein_g },
  { nutrientName: 'Total lipid (fat)', unitName: 'G', value: r.fat_g },
  { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: r.carbs_g },
  ...(r.fiber_g != null ? [{ nutrientName: 'Fiber, total dietary', unitName: 'G', value: r.fiber_g }] : []),
];
const hash = (s) => [...String(s)].reduce((h, c) => (h * 31 + c.charCodeAt(0)) >>> 0, 7);
const pool = [
  ...catalog.map((r) => ({
    food: { fdcId: r.fdc_id, description: r.name, dataType: r.data_type, foodCategory: r.usda_category, foodNutrients: nut(r) },
    words: roots(r.name),
  })),
  ...[...fixture, ...cut].filter((r) => r.source_key.startsWith('usda-branded:')).map((r) => {
    const b = r.brand ?? '';
    return {
      food: {
        fdcId: Number(r.source_key.slice(13)), description: r.name, dataType: 'Branded',
        brandOwner: b.includes(', ') ? b.slice(b.indexOf(', ') + 2) : b || undefined,
        gtinUpc: r.barcode, foodCategory: r.category ?? undefined, foodNutrients: nut(r),
        servingSize: r.serving_size_grams ?? undefined, servingSizeUnit: 'g', householdServingFullText: r.serving_description ?? undefined,
      },
      words: roots(`${r.name} ${b}`),
    };
  }),
];
const offPool = fixture.filter((r) => r.source_key.startsWith('off:')).map((r) => ({
  p: { code: r.source_key.slice(4), product_name: r.name, brands: r.brand ?? undefined,
    nutriments: { 'energy-kcal_100g': r.calories, proteins_100g: r.protein_g, carbohydrates_100g: r.carbs_g, fat_100g: r.fat_g } },
  words: roots(`${r.name} ${r.brand ?? ''}`),
}));
let order = 'A';
function usdaAnswer(q, branded, size) {
  const asked = [...roots(q)];
  const hits = [];
  for (const p of pool) {
    if (branded && p.food.dataType !== 'Branded') continue;
    const n = asked.filter((w) => p.words.has(w)).length;
    if (n) hits.push({ n, p });
  }
  hits.sort((a, b) => b.n - a.n || (order === 'A' ? a.p.words.size - b.p.words.size : 0) || hash(a.p.food.fdcId) - hash(b.p.food.fdcId));
  return hits.slice(0, size).map((h) => h.p.food);
}
function offAnswer(q) {
  const asked = [...roots(q)];
  return offPool.filter((p) => asked.every((w) => p.words.has(w))).slice(0, 20).map((p) => p.p);
}

const STATES = { 'both A': ['A', 1, 1], 'both B': ['B', 1, 1], 'off refuses A': ['A', 1, 0], 'off refuses B': ['B', 1, 0], 'both refuse': ['A', 0, 0], 'both empty': ['A', 2, 2] };
let state = 'both A';
const shown = (f) => f && [f.name, f.brand_or_restaurant, f.serving_description, Number(f.calories), f.id.slice(0, 5)];

it('explore', async () => {
  const prisma = new PrismaClient({ datasources: { db: { url: url.toString() } } });
  const seeds = json('prisma/data/seed-foods.json');
  await prisma.foodItem.createMany({
    data: seeds.map(({ brand, food_category, tags, ...food }) => ({
      ...food, brand_or_restaurant: brand, category: 'generic',
      tags: [...(tags ?? []), `category:${String(food_category)}`, 'seed:common-foods'], search_aliases: [], nutrient_basis: 'PER_100G',
    })),
  });
  await loadUsdaFoods(prisma, parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))));
  await prisma.$executeRawUnsafe('ANALYZE');
  process.env.USDA_API_KEY = 'lo5';
  jest.spyOn(globalThis, 'fetch').mockImplementation(async (input) => {
    const u = new URL(String(input));
    const [, usda, off] = STATES[state];
    const isUsda = u.hostname.includes('nal.usda');
    const mode = isUsda ? usda : off;
    if (!mode) return new Response('{}', { status: 429 });
    if (mode === 2) return new Response('{}', { status: 200 });
    if (isUsda) return new Response(JSON.stringify({ foods: usdaAnswer(u.searchParams.get('query'), u.searchParams.get('dataType') === 'Branded', Number(u.searchParams.get('pageSize'))) }), { status: 200 });
    return new Response(JSON.stringify({ products: offAnswer(u.searchParams.get('search_terms')) }), { status: 200 });
  });
  const viewer = randomUUID();
  const out = {};
  const run = async (tag, Service, jobs) => {
    for (const name of Object.keys(STATES)) {
      state = name;
      order = STATES[name][0];
      const svc = new Service(prisma);
      const todo = jobs.filter((j) => !j.states || j.states.includes(name));
      let at = 0;
      await Promise.all(Array.from({ length: 6 }, async () => {
        while (at < todo.length) {
          const j = todo[at++];
          const r = await svc.search(j.q, 50, viewer).catch((e) => ({ results: [], err: String(e).slice(0, 80) }));
          const top = r.results.slice(0, 3).map(shown);
          ((out[j.q] ??= {})[name] ??= {})[tag] = { top, n: r.results.length, c: r.corrected_query, err: r.err };
        }
      }));
    }
  };
  const t0 = Date.now();
  await run('N', Head, typedAll);
  const t1 = Date.now();
  let rows = await loadListRows(prisma);
  const have = new Set(fixture.map((r) => r.source_key));
  const fromCut = checkBrandList(readFileSync(join(ROOT, 'test/fixtures/lo5/usda-cut.jsonl.gz'))).filter((r) => !have.has(r.source_key));
  for (let i = 0; i < fromCut.length; i += BATCH_SIZE) await prisma.$queryRaw(batchStatement(fromCut.slice(i, i + BATCH_SIZE)));
  rows += fromCut.length;
  for (const [k, n, b, kcal, serving, grams] of extra)
    await prisma.$executeRaw`INSERT INTO "brand_foods" ("source_key", "name", "brand", "calories", "protein_g", "carbs_g", "fat_g", "serving_description", "serving_size_grams", "source_file_date") VALUES (${k}, ${n}, ${b}, ${kcal}, 0, ${kcal / 4}, 0, ${serving}, ${grams}, '2026-10-29'::date)`;
  await prisma.$executeRawUnsafe('ANALYZE');
  await run('B', Old, typedAll);
  await run('H', Head, typedAll);
  await run('P', Five, typedAll.filter((j) => j.g === 'p5'));
  const t2 = Date.now();
  // Whether the row without the list holds every typed word for Postgres, as whole words.
  const checks = [];
  for (const [q, s] of Object.entries(out)) for (const [st, v] of Object.entries(s)) {
    const f = v.N?.top[0];
    if (f && JSON.stringify(f) !== JSON.stringify(v.H?.top[0])) checks.push({ q, st, text: `${f[0]} ${f[1] ?? ''}` });
  }
  for (const c of checks) {
    const [r] = await prisma.$queryRaw`SELECT to_tsvector('english', ${c.text}) @@ plainto_tsquery('english', ${c.q}) AS whole`;
    out[c.q][c.st].holds = r.whole;
    if (/^\d+ /.test(c.q)) { const [z] = await prisma.$queryRaw`SELECT to_tsvector('english', ${c.text}) @@ plainto_tsquery('english', ${c.q.replace(/^\d+ /, '')}) AS whole`; out[c.q][c.st].holds = z.whole; }
  }
  const slim = {};
  let answers = 0;
  for (const [q, s] of Object.entries(out)) for (const [st, v] of Object.entries(s)) {
    answers++;
    (slim[q] ??= {})[st] = v;
  }
  const blob = gzipSync(JSON.stringify({ rows, answers, ms: [t1 - t0, t2 - t1], out: slim })).toString('base64');
  mkdirSync('/tmp/rls-suites', { recursive: true });
  const size = Math.max(20000, Math.ceil(blob.length / 380));
  writeFileSync('/tmp/rls-suites/lo5-blob3.txt', blob.match(new RegExp(`.{1,${size}}`, 'g')).map((l, i) => `LO5BLOB ${i} ${l}`).join('\n') + '\n');
  console.log('LO5', rows, answers, t1 - t0, t2 - t1, blob.length);
  await prisma.$disconnect();
  expect(rows).toBeGreaterThan(10000);
});
