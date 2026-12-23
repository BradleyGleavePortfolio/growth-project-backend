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
      fdcId: r.fdc_id ?? r.id, description: r.name, dataType: 'SR Legacy', foodCategory: r.usda_category,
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

  it('the empty table: main and the head answer alike', async () => {
    await emptyList(prisma);
    const all: [string, string][] = json('test/fixtures/ls5/searches.json');
    const texts = all.filter(([k], i) => (k === 'half' ? i % 23 === 0 : k === 'family' ? i % 19 === 0 : k === 'count' ? i % 6 === 0 : k === 'dry' ? i % 5 === 0 : k === 'everyday' || k === 'brand' ? i % 3 === 0 : i % 9 === 0)).map((x) => x[1]);
    const [main, head] = [make(Main), make(Head)];
    let n = 0; let differ = 0; let keptDiffer = 0; let askedDiffer = 0;
    for (const typed of texts) {
      for (const st of STATES) for (const limit of [50, 20]) {
        state = st;
        [main, head].forEach(forget);
        asked = []; const m = await main.search(typed, limit, viewer); const am = [...asked].sort().join('\n'); const m2 = await main.search(typed, limit, viewer); const am2 = asked.length;
        asked = []; const h = await head.search(typed, limit, viewer); const ah = [...asked].sort().join('\n'); const h2 = await head.search(typed, limit, viewer); const ah2 = asked.length;
        n += 1;
        if (JSON.stringify(m) !== JSON.stringify(h) || JSON.stringify(m2) !== JSON.stringify(h2)) { differ += 1; say(`EMPTY differs ${st} ${limit} "${typed}": ${show(m.results[0])} | ${show(h.results[0])} | ${m.results.length} ${h.results.length}`); }
        if (am !== ah || am2 !== ah2) { askedDiffer += 1; say(`EMPTY asks otherwise ${st} ${limit} "${typed}"`); }
        if (limit === 50 && kept(main) !== kept(head)) { keptDiffer += 1; say(`EMPTY keeps otherwise ${st} "${typed}" ${kept(main).length} ${kept(head).length}`); }
      }
      memo.clear();
    }
    say(`EMPTY ${texts.length} texts, ${n} answers: rows differ ${differ}, outside requests ${askedDiffer}, kept ${keptDiffer}`);
  }, 15 * 60_000);

  it('the full table: how often the database is asked, and the time of the rule', async () => {
    await load();
    remember = false;
    const { FoodService: _ } = { FoodService: Head }; void _;
    let queries = 0;
    (prisma as unknown as { $on(e: string, f: (q: { query: string }) => void): void }).$on('query', (e) => { if (!/^(BEGIN|COMMIT|SET|ROLLBACK)/.test(e.query)) queries += 1; });
    const twenty = 'eggs|chicken breast|greek yogurt|dried mango|coke|7 up|oatmeal|protein bar|almond milk|peanut butter|3 eggs|a banana|chocolate chip cookie|seltzer|cheerios|kirkland protein bar|costco chicken|bread|icee|fried rice'.split('|');
    const [before, head] = [make(Before), make(Head)];
    for (const s of [before, head]) await s.search('zzz', 50, viewer);
    for (const st of ['both', 'refuse'] as State[]) {
      state = st;
      const out: string[] = [];
      for (const typed of twenty) {
        const ns: number[] = [];
        for (const s of [before, head]) { forget(s); queries = 0; await s.search(typed, 50, viewer); await new Promise((r) => setTimeout(r, 20)); ns.push(queries); }
        out.push(`${typed} ${ns.join('/')}`);
      }
      say(`QUERIES ${st} (d30/now): ${out.join('; ')}`);
    }
    remember = true;
    const time = async (s: Service, typed: string, rounds: number) => {
      const t: number[] = [];
      for (let i = 0; i < rounds; i += 1) { forget(s); const a = process.hrtime.bigint(); await s.search(typed, 50, viewer); t.push(Number(process.hrtime.bigint() - a) / 1e6); }
      return t.sort((x, y) => x - y)[Math.floor(rounds / 2)];
    };
    for (const st of ['both', 'refuse'] as State[]) {
      state = st;
      const out: string[] = []; let [sb, sh] = [0, 0];
      for (const typed of twenty) {
        await time(before, typed, 5); await time(head, typed, 5);
        const b = await time(before, typed, 31); const h = await time(head, typed, 31); sb += b; sh += h;
        out.push(`${typed} ${b.toFixed(1)}/${h.toFixed(1)}`);
      }
      say(`TIME ${st} median ms, database from memory (d30/now): ${out.join('; ')}; together ${(sb / 20).toFixed(2)}/${(sh / 20).toFixed(2)}`);
    }
    // One answer of fifty rows with the longest names of the list, a typed text of eight words, small ones among them.
    const longest = [...list].sort((a, b) => b.name.length - a.name.length).slice(0, 50);
    say(`longest names: ${longest[0].name.length} to ${longest[49].name.length} letters`);
    await emptyList(prisma);
    await prisma.$queryRaw(batchStatement(longest.map((r) => ({ ...r, name: `ZZROW ${r.name}`.slice(0, 500) }))));
    memo.clear(); state = 'empty';
    for (const typed of ['zzrow', '2 zzrow', 'a zzrow of the and in on zzro', '2 a zzrow of the and in zzrow']) {
      const n = (await head.search(typed, 50, viewer)).results.length;
      await time(before, typed, 5); await time(head, typed, 5);
      say(`TIME fifty longest "${typed}" ${n} rows: before ${(await time(before, typed, 31)).toFixed(1)} ms, now ${(await time(head, typed, 31)).toFixed(1)} ms`);
    }
  }, 15 * 60_000);

  it('the kept words with an s, and one word brands with one', async () => {
    remember = true; memo.clear();
    await emptyList(prisma); await load();
    const [main, before, head] = [make(Main), make(Before), make(Head)];
    const texts = ["icees", "icee's", 'icee cherry', "oatly's", 'oatlys', "oatly's oat milk", 'oatlys oatmilk', 'oatly barista', 'wonderfuls', "wonderful's pistachios", 'wonderful pistachios', 'wonderful almonds', "solely's", 'solelys mango', 'solely fruit jerky', 'grainfuls', "grainful's oats", 'grainful steel cut', 'fries fried', 'refried beans', 'refried black beans', 'refry beans', 'pan fried noodles', 'panfried dumplings', 'stirfried rice', 'air fried chicken', 'airfried wings', 'fried', 'fri', 'frie', 'fries', 'french fried potatoes', 'icee zero', 'oat ly', 'wonder ful', 'ice e'];
    for (const typed of texts) for (const st of STATES) {
      state = st; [main, before, head].forEach(forget);
      const [m, d, h] = [await main.search(typed, 50, viewer), await before.search(typed, 50, viewer), await head.search(typed, 50, viewer)];
      const [a, b, c] = [m, d, h].map((x) => show(x.results[0]));
      say(`KEPT ${b === c ? (a === c ? 'same' : 'as d30') : a === c ? 'back to main' : 'NEW'} ${st} "${typed}" MAIN ${a} | D30 ${b} | NOW ${c}`);
    }
  }, 15 * 60_000);
});
