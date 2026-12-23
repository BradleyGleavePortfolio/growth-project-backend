import { randomUUID } from 'crypto';
import { readFileSync, writeSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { Prisma, PrismaClient } from '@prisma/client';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { BATCH_SIZE, batchStatement, checkBrandList } from '../../scripts/load-brand-foods';
import { FoodService as Head, foodWordQueries } from '../../src/food/food.service';
import { FoodService as Main } from '../../src/food_main/food.service';
import { FoodService as Before } from '../../src/food_d30/food.service';
import { parseFoodQuery } from '../../src/food/food-query-parser';
import { foldWord } from '../../src/food/food-spelling';
import { wordRoot } from '../../src/food/food-word-root';
import { emptyList } from '../fixtures/brand-foods-search/list-rows';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const say = (s: string) => writeSync(1, `LS5|${s}\n`);
const ROOT = join(__dirname, '..', '..');
const file = (p: string) => readFileSync(join(ROOT, p));
const json = (p: string) => JSON.parse(file(p).toString());
const FX = 'test/fixtures/brand-foods-search/list-rows.jsonl.gz';
const CUT = 'test/fixtures/ls5/usda-cut.jsonl.gz';
type Row = ReturnType<typeof checkBrandList>[number];
type Food = { id: string; name: string; brand_or_restaurant: string | null; calories: number; serving_description: string; serving_size_grams: number };
type Answer = { results: Food[]; corrected_query?: string };
type Service = { search(q: string, n: number, v: string): Promise<Answer> };
const list: Row[] = checkBrandList(file(FX));
const have = new Set(list.map((r) => r.source_key));
list.push(...checkBrandList(file(CUT)).filter((r) => !have.has(r.source_key)));

const words = (t: string) => (t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(foldWord);
const nutrient = (nutrientName: string, unitName: string, value: number) => ({ nutrientName, unitName, value });
interface Stand { words: Set<string>; food: Record<string, unknown>; branded: boolean; len: number; key: string }
const usda: Stand[] = list
  .filter((r) => r.source_key.startsWith('usda-branded:'))
  .map((r) => ({
    words: new Set(words(`${r.name} ${r.brand ?? ''}`)), branded: true, len: r.name.length, key: r.source_key,
    food: {
      fdcId: r.source_key.slice(13), description: r.name, brandOwner: r.brand ?? undefined, dataType: 'Branded', foodCategory: r.category ?? undefined,
      gtinUpc: r.barcode ?? undefined, servingSize: r.serving_size_grams, servingSizeUnit: 'g', householdServingFullText: r.serving_description,
      foodNutrients: [nutrient('Energy', 'KCAL', r.calories), nutrient('Protein', 'G', r.protein_g), nutrient('Carbohydrate, by difference', 'G', r.carbs_g), nutrient('Total lipid (fat)', 'G', r.fat_g)],
    },
  }));
const off: Stand[] = list
  .filter((r) => r.source_key.startsWith('off:'))
  .map((r) => ({
    words: new Set(words(`${r.name} ${r.brand ?? ''}`)), branded: true, len: r.name.length, key: r.source_key,
    food: {
      code: r.source_key.slice(4), product_name: r.name, brands: r.brand ?? undefined,
      nutriments: { 'energy-kcal_100g': r.calories, proteins_100g: r.protein_g, carbohydrates_100g: r.carbs_g, fat_100g: r.fat_g },
    },
  }));
for (const line of gunzipSync(file('prisma/data/usda-foods.jsonl.gz')).toString().split('\n').slice(1).filter(Boolean)) {
  const r = JSON.parse(line);
  usda.push({
    words: new Set(words(r.name)), branded: false, len: r.name.length, key: `sr${r.fdc_id ?? r.id ?? r.name}`,
    food: {
      fdcId: r.fdc_id ?? r.id, description: r.name, dataType: 'SR Legacy', foodCategory: r.category ?? r.food_category,
      foodNutrients: [nutrient('Energy', 'KCAL', r.calories), nutrient('Protein', 'G', r.protein_g), nutrient('Carbohydrate, by difference', 'G', r.carbs_g), nutrient('Total lipid (fat)', 'G', r.fat_g)],
    },
  });
}
/** A stand-in for USDA: rows that hold most of the typed words, most first, some of them holding only a part, as USDA's own do. */
function standUsda(q: string, branded: boolean) {
  const asked = [...new Set(words(q))];
  const need = Math.max(1, Math.ceil(asked.length / 2));
  return usda
    .filter((s) => !branded || s.branded)
    .map((s) => ({ s, n: asked.filter((w) => s.words.has(w)).length }))
    .filter((x) => x.n >= need)
    .sort((a, b) => b.n - a.n || a.s.len - b.s.len || a.s.key.localeCompare(b.s.key))
    .slice(0, 25)
    .map((x) => x.s.food);
}
const standOff = (q: string) => {
  const asked = words(q);
  return off.filter((s) => asked.every((w) => s.words.has(w))).slice(0, 20).map((s) => s.food);
};

type State = 'both' | 'offrefuses' | 'refuse' | 'empty';
const STATES: State[] = ['both', 'offrefuses', 'refuse', 'empty'];

(liveTestDatabaseUrl() ? describe : describe.skip)('LS5 side by side', () => {
  let prisma: PrismaClient;
  let state: State = 'both';
  let asked: string[] = [];
  const viewer = randomUUID();
  const memo = new Map<string, Promise<unknown>>();
  let remember = true;
  const saved = new Map<string, string>();

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: liveTestDatabaseUrl() } }, log: [{ emit: 'event', level: 'query' }] });
    const seeds: Record<string, unknown>[] = json('prisma/data/seed-foods.json');
    await prisma.foodItem.createMany({
      data: seeds.map(({ brand, food_category, tags, ...food }) => ({
        ...(food as { name: string; calories: number; protein_g: number; carbs_g: number; fat_g: number; serving_size_grams: number; serving_description: string }),
        brand_or_restaurant: brand as string | null, category: 'generic' as const,
        tags: [...((tags ?? []) as string[]), `category:${String(food_category)}`, 'seed:common-foods'], search_aliases: [], nutrient_basis: 'PER_100G' as const,
      })),
    });
    await loadUsdaFoods(prisma, parseUsdaFoods(file('prisma/data/usda-foods.jsonl.gz')));
    process.env.USDA_API_KEY = 'saved';
    jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => {
      const url = String(input).replace(/&api_key=[^&]*/g, '');
      asked.push(url);
      const isOff = url.includes('openfoodfacts');
      if (state === 'refuse' || (state === 'offrefuses' && isOff)) return new Response('{}', { status: 429 });
      if (state === 'empty') return new Response('{}', { status: 200 });
      let body = saved.get(url);
      if (body === undefined) {
        const u = new URL(url);
        body = JSON.stringify(isOff ? { products: standOff(u.searchParams.get('search_terms') ?? '') } : { foods: standUsda(u.searchParams.get('query') ?? '', u.searchParams.get('dataType') === 'Branded') });
        saved.set(url, body);
      }
      return new Response(body, { status: 200 });
    });
  }, 240_000);
  afterAll(async () => { await prisma?.$disconnect(); });

  const load = async () => { for (let i = 0; i < list.length; i += BATCH_SIZE) await prisma.$queryRaw(batchStatement(list.slice(i, i + BATCH_SIZE))); };

  /** The database, asked once for one question. */
  const ask = (a: TemplateStringsArray | Prisma.Sql, ...v: unknown[]) => {
    const sql = Array.isArray(a) ? Prisma.sql(a as TemplateStringsArray, ...(v as Prisma.Sql[])) : (a as Prisma.Sql);
    if (!remember) return prisma.$queryRaw(sql);
    const key = JSON.stringify([sql.sql, sql.values]);
    if (!memo.has(key)) memo.set(key, prisma.$queryRaw(sql));
    return memo.get(key);
  };
  const db = () => ({
    foodItem: prisma.foodItem, $queryRaw: ask,
    $transaction: (f: (tx: unknown) => unknown) => (remember ? f({ $queryRaw: ask, $executeRawUnsafe: async () => 0 }) : prisma.$transaction(f as never)),
  });
  const quiet = <T>(s: T): T => { Object.assign(s as object, { logger: { log() {}, warn() {}, error() {}, debug() {} } }); return s; };
  const make = (S: unknown): Service => quiet(new (S as new (p: unknown) => Service)(db()));
  const forget = (s: Service) => (s as unknown as { memoryCache: Map<string, unknown> }).memoryCache.clear();
  const kept = (s: Service) => JSON.stringify([...(s as unknown as { memoryCache: Map<string, { value: { list_ids?: string[] } }> }).memoryCache.entries()].map(([k, v]) => [k.replace(/:v\d+:/, ':'), { ...v.value, list_ids: undefined }]));
  const show = (f?: Food) => (f ? `${f.name.slice(0, 80)} (${(f.brand_or_restaurant ?? '-').slice(0, 40)}) ${f.serving_description}, ${Math.round(Number(f.calories))}` : 'nothing');

  it('own searches, first rows in four states', async () => {
    await emptyList(prisma);
    await load();
    say(`list rows ${await prisma.brandFood.count()}`);
    const texts: [string, string][] = json('test/fixtures/ls5/searches.json');
    // Brands of one word whose root is another word of a food's name: alone and with their foods.
    const vocab = new Map<string, Set<string>>();
    for (const r of [...list.map((x) => x.name)]) for (const w of r.toLowerCase().match(/[a-z]+/g) ?? []) vocab.set(wordRoot(w), (vocab.get(wordRoot(w)) ?? new Set()).add(w));
    const brands = new Map<string, Row[]>();
    for (const r of list) {
      const b = (r.brand ?? '').split(',')[0].toLowerCase().replace(/[^a-z ]/g, '').replace(/ (inc|llc|co|corp|company|foods?|brands?)\b/g, '').trim();
      const first = b.split(' ')[0];
      if (first.length > 2) brands.set(first, [...(brands.get(first) ?? []), r]);
    }
    const touched = [...brands].filter(([b]) => [...(vocab.get(wordRoot(b)) ?? [])].some((w) => w !== b));
    const own = new Set(texts.map((t) => t[1]));
    for (const [b, rows] of touched) {
      const add = (t: string) => { if (!own.has(t) && t.length > 1) { own.add(t); texts.push(['brand root', t]); } };
      add(b);
      for (const r of rows.slice(0, 3)) {
        const food = (r.name.split(',').pop() ?? '').toLowerCase().match(/[a-z]+/g) ?? [];
        add(`${b} ${food.slice(-2).join(' ')}`);
        add(`${b} ${food.slice(0, 1).join(' ')}`);
      }
      for (const w of [...(vocab.get(wordRoot(b)) ?? [])].slice(0, 2)) add(`${b} ${w}`);
    }
    say(`one-word brands whose root is another word of a name: ${touched.length}: ${touched.map(([b]) => b).join(' ').slice(0, 1500)}`);
    const only = process.env.LS5_ONLY;
    const run = texts.filter(([k]) => !only || only.includes(k));
    const [main, before, head] = [make(Main), make(Before), make(Head)];
    const sum = new Map<string, number>();
    const count = (k: string) => sum.set(k, (sum.get(k) ?? 0) + 1);
    const seen: { line: string; q: string; name: string; same: boolean }[] = [];
    const t0 = Date.now();
    for (const [i, [kind, typed]] of run.entries()) {
      for (const st of STATES) {
        state = st;
        [main, before, head].forEach(forget);
        const m = await main.search(typed, 50, viewer);
        const b = await before.search(typed, 50, viewer);
        const h = await head.search(typed, 50, viewer);
        const [M, B, H] = [m, b, h].map((x) => x.results[0]);
        count(`${st}: searches`);
        if (m.results.length) count(`${st}: main has a first row`);
        if ((m.corrected_query ?? '') !== (h.corrected_query ?? '')) { count(`${st}: correction not main's`); say(`COR ${st} "${typed}" main ${m.corrected_query ?? '-'}, before ${b.corrected_query ?? '-'}, now ${h.corrected_query ?? '-'}`); }
        if ((b.corrected_query ?? '') !== (h.corrected_query ?? '')) { count(`${st}: correction not d30's`); say(`COR-D30 ${st} "${typed}"`); }
        if (B?.id !== H?.id) count(`${st}: first row not d30's${H?.id === M?.id ? ', now main\'s' : ''}`);
        if (M && M.id !== H?.id) count(`${st}: first row not main's`);
        if (M && M.id !== B?.id) count(`${st}: at d30, first row not main's`);
        if ((M && M.id !== H?.id) || B?.id !== H?.id)
          seen.push({
            line: `${st} [${kind}] "${typed}" MAIN ${show(M)} | D30 ${B?.id === M?.id ? 'main\'s' : show(B)} | NOW ${H?.id === M?.id ? 'main\'s' : H?.id === B?.id ? 'd30\'s' : ''} ${show(H)}`,
            q: foodWordQueries(h.corrected_query ?? parseFoodQuery(typed).foodName).typing, name: M ? `${M.name} ${M.brand_or_restaurant ?? ''}` : '', same: H?.id === M?.id,
          });
      }
      memo.clear(); saved.clear();
      if (Date.now() - t0 > 21 * 60_000) { say(`STOPPED after ${i + 1} of ${run.length}`); break; }
    }
    say(`took ${Math.round((Date.now() - t0) / 1000)} s for ${run.length} texts`);
    [...sum].sort().forEach(([k, n]) => say(`SUM ${k}: ${n}`));
    for (const s of seen) {
      const [{ ok }] = await prisma.$queryRaw<{ ok: boolean }[]>`SELECT numnode(to_tsquery('english', ${s.q})) > 0 AND to_tsvector('english', ${s.name}) @@ to_tsquery('english', ${s.q}) AS ok`;
      say(`${ok && !s.same ? 'LOST' : 'ROW'} ${s.line}`);
    }
  }, 25 * 60_000);
});
