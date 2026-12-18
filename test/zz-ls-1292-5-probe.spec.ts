/**
 * LS-1292-5 scratch probe (lane-only, never merged, never on the PR branch): measures searchShared at a722daa3 on
 * states the round's two specs do not pin. Recorded answers: test/fixtures/ls-1292-3/fairlife-protien-shake.json.
 * TEST ROWS / TEST ANSWER mark answers no record holds. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodResult, FoodSearchResponse, FoodService } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const MEMBER = '00000000-0000-0000-0000-000000012955';
type Json = Record<string, unknown>;
type Row = { name: string; brand_or_restaurant: string | null };

let release: Row[] | null = null;
function releaseRows(): Row[] {
  if (release) return release;
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => usdaFoodRow(f),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f) => seedFoodRow(f),
  );
  release = [...seeds, ...usda].map((r) => ({
    name: r.name,
    brand_or_restaurant: r.brand_or_restaurant ?? null,
  }));
  return release;
}

const shake: {
  typed: string;
  corrected: string;
  usda: { foods: Json[] };
  usda_refusal: { status: number; body: Json };
  off: { products: Json[] };
  off_corrected: { products: Json[] };
} = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'ls-1292-3', 'fairlife-protien-shake.json'), 'utf8'),
);

const OFF_503 = () =>
  new Response('<!DOCTYPE html><title>Page accessible to users</title>', { status: 503 });
const USDA_429 = () =>
  new Response(JSON.stringify(shake.usda_refusal.body), { status: shake.usda_refusal.status });
const NOT_JSON = () => new Response('<html>busy</html>', { status: 200 });
const NOT_FOUND = () => new Response('not found', { status: 404 });

type Kind = 'usda' | 'branded' | 'off';
type Reply = Json[] | Response;
interface Setup {
  usda?: (words: string, nth: number) => Reply;
  branded?: (words: string, nth: number) => Reply;
  off?: (words: string, nth: number) => Reply;
  catalog?: (nth: number) => Json[] | Error;
}

/** TEST ROW in FoodData Central's search shape (as W1 writes them). */
const usdaRow = (fdcId: number, description: string, dataType: string, brandOwner?: string) => ({
  fdcId,
  description,
  dataType,
  ...(brandOwner ? { brandOwner } : {}),
  servingSize: 340,
  servingSizeUnit: 'ml',
  householdServingFullText: '1 bottle',
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: 44 },
    { nutrientName: 'Protein', unitName: 'G', value: 8.8 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 1.2 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 0.7 },
  ],
});
const TEST_FAIRLIFE = [
  usdaRow(990301, 'CORE POWER ELITE HIGH PROTEIN MILK SHAKE, CHOCOLATE', 'Branded', 'fairlife, LLC'),
  usdaRow(990302, 'NUTRITION PLAN HIGH PROTEIN SHAKE, SALTED CARAMEL', 'Branded', 'fairlife, LLC'),
];
/** TEST ROWS: a USDA answer for the corrected words that names no fairlife food. */
const TEST_PLAIN = [
  usdaRow(990401, 'Protein shake', 'Survey (FNDDS)'),
  usdaRow(990402, 'PROTEIN SHAKE, VANILLA', 'Branded', 'Some Other Brand'),
];

function setup(o: Setup = {}) {
  const asked: Record<Kind, string[]> = { usda: [], branded: [], off: [] };
  let catalogCalls = 0;
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    Prisma.sql(strings, ...values);
    catalogCalls += 1;
    const reply = o.catalog?.(catalogCalls) ?? [];
    if (reply instanceof Error) throw reply;
    return reply;
  });
  const vocabulary = releaseRows();
  const foodItem = { findMany: jest.fn(async () => vocabulary) };
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const usda = url.hostname === 'api.nal.usda.gov';
    const kind: Kind = !usda
      ? 'off'
      : url.searchParams.get('dataType') === 'Branded'
        ? 'branded'
        : 'usda';
    const words = url.searchParams.get(usda ? 'query' : 'search_terms') ?? '';
    asked[kind].push(words);
    const reply = o[kind]?.(words, asked[kind].length) ?? [];
    if (reply instanceof Response) return reply;
    return new Response(JSON.stringify(usda ? { foods: reply } : { products: reply }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  const search = async (typed: string, limit = 50, member = MEMBER) =>
    stub<FoodSearchResponse>(await service.search(typed, limit, member));
  const all = () => [...asked.usda, ...asked.branded, ...asked.off];
  return { search, asked, all, catalogCalls: () => catalogCalls };
}

const isFairlife = (r: FoodResult) =>
  /fairlife/i.test(r.brand_or_restaurant ?? '') || /fairlife/i.test(r.name);
const shown = (r: FoodResult | undefined) => r && `${r.name} [${r.brand_or_restaurant ?? ''}]`;
const TYPED_USDA = new Set(shake.usda.foods.map((f) => `usda_${String(f.fdcId)}`));

function measure(a: FoodSearchResponse) {
  const lead = a.results.findIndex((r) => !isFairlife(r));
  return {
    corrected_query: a.corrected_query ?? null,
    did_you_mean: a.did_you_mean,
    query: a.query,
    rows: a.results.length,
    fairlife: a.results.filter(isFairlife).length,
    lead: lead === -1 ? a.results.length : lead,
    typedUsda: a.results.filter((r) => TYPED_USDA.has(r.id)).length,
    first3: a.results.slice(0, 3).map(shown),
    fairlifeRanks: a.results.map((r, i) => (isFairlife(r) ? i + 1 : 0)).filter(Boolean),
    ids: new Set(a.results.map((r) => r.id)).size,
  };
}
const out = (label: string, v: unknown) =>
  process.stdout.write(`\nLS5PROBE ${label} ${JSON.stringify(v)}\n`);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

const T = shake.typed;
const C = shake.corrected;
const on = (words: string, typed: () => Reply, corrected: () => Reply): Reply =>
  words === T ? typed() : words === C ? corrected() : [];

describe('LS-1292-5 probe', () => {
  it('P-A his words, both answer typed; USDA TEST ROWS (2 fairlife) and Open Food Facts 503 on the corrected words', async () => {
    const s = setup({
      usda: (w) => on(w, () => shake.usda.foods, () => TEST_FAIRLIFE),
      off: (w) => on(w, () => shake.off.products, OFF_503),
    });
    const a = await s.search(T);
    const m = measure(a);
    await s.search(T);
    out('P-A', { ...m, asked: s.asked, requestsAfterRepeat: s.all().length });
    expect(m.corrected_query).toBe(C);
    expect(m.fairlife).toBeGreaterThan(0);
  });

  it('P-A2 his words, both answer typed; USDA TEST ROWS (no fairlife) and Open Food Facts 503 / timeout / not JSON on the corrected words', async () => {
    for (const [how, refuse] of [
      ['503', OFF_503],
      ['not-json', NOT_JSON],
    ] as const) {
      const s = setup({
        usda: (w) => on(w, () => shake.usda.foods, () => TEST_PLAIN),
        off: (w) => on(w, () => shake.off.products, refuse),
      });
      const m = measure(await s.search(T));
      await s.search(T);
      out(`P-A2 ${how}`, { ...m, requestsAfterRepeat: s.all().length });
      expect(m.fairlife).toBeGreaterThan(0);
      expect(m.first3[0]).toMatch(/fairlife/i);
    }
  });

  it('P-A3 his words, both answer typed; Open Food Facts 404 (an answer, not a refusal) on the corrected words, USDA TEST ANSWER', async () => {
    const s = setup({
      usda: (w) => on(w, () => shake.usda.foods, () => []),
      off: (w) => on(w, () => shake.off.products, NOT_FOUND),
    });
    const m = measure(await s.search(T));
    await s.search(T);
    out('P-A3', { ...m, requestsAfterRepeat: s.all().length });
    expect(m.corrected_query).toBe(C);
  });

  it.each([20, 25, 50])('P-B F3 at limit %s (USDA 429, Open Food Facts answers the corrected words)', async (limit) => {
    const s = setup({
      usda: (w) => on(w, () => shake.usda.foods, USDA_429),
      off: (w) => on(w, () => shake.off.products, () => shake.off_corrected.products),
    });
    const m = measure(await s.search(T, limit));
    out(`P-B limit ${limit}`, m);
    expect(m.lead).toBeGreaterThan(0);
  });

  it.each([20, 25])('P-C F4 at limit %s (USDA 429 and Open Food Facts 503 on the corrected words)', async (limit) => {
    const s = setup({
      usda: (w) => on(w, () => shake.usda.foods, USDA_429),
      off: (w) => on(w, () => shake.off.products, OFF_503),
    });
    const m = measure(await s.search(T, limit));
    out(`P-C limit ${limit}`, m);
    expect(m.first3[0]).toMatch(/fairlife/i);
  });

  it('P-D recovery: F4 first, then both sources answer every request: the corrected answer alone, then cached', async () => {
    let refuse = true;
    const s = setup({
      usda: (w) => on(w, () => shake.usda.foods, () => (refuse ? USDA_429() : [])),
      off: (w) =>
        on(w, () => shake.off.products, () => (refuse ? OFF_503() : shake.off_corrected.products)),
    });
    const first = measure(await s.search(T));
    const afterFirst = s.all().length;
    refuse = false;
    const second = measure(await s.search(T));
    const afterSecond = s.all().length;
    const third = measure(await s.search(T));
    const afterThird = s.all().length;
    out('P-D', { first, afterFirst, second, afterSecond, third, afterThird });
    expect(first.rows).toBe(21);
    expect(second.rows).toBe(19);
    expect(afterThird).toBe(afterSecond);
  });

  it('P-E the catalog query refused by the database in the corrected phase only (both sources answering)', async () => {
    const calls: number[] = [];
    const counted = setup({
      usda: (w) => on(w, () => shake.usda.foods, () => []),
      off: (w) => on(w, () => shake.off.products, () => shake.off_corrected.products),
      catalog: (n) => {
        calls.push(n);
        return [];
      },
    });
    const base = measure(await counted.search(T));
    const last = calls.length;
    const s = setup({
      usda: (w) => on(w, () => shake.usda.foods, () => []),
      off: (w) => on(w, () => shake.off.products, () => shake.off_corrected.products),
      catalog: (n) => (n === last ? new Error('TEST: the database refused this query') : []),
    });
    const m = measure(await s.search(T));
    const afterFirst = s.all().length;
    await s.search(T);
    out('P-E', { catalogCallsPerSearch: last, base, refusedLast: m, afterFirst, requestsAfterRepeat: s.all().length });
    expect(base.rows).toBe(19);
    expect(m.corrected_query).toBe(C);
  });

  it('P-F "costco protien bars": a store search with a correction, USDA refusing the corrected words (generic and Branded), Open Food Facts answering', async () => {
    const typed = 'costco protien bars';
    const typedRows = [
      usdaRow(990501, 'Protein bar, NFS', 'Survey (FNDDS)'),
      usdaRow(990502, 'Snack bar, oatmeal', 'Survey (FNDDS)'),
    ];
    const offRows = shake.off_corrected.products.slice(0, 3);
    for (const how of ['usda-429-all', 'branded-429-only', 'off-503'] as const) {
      const s = setup({
        usda: (w) =>
          w === typed ? typedRows : how === 'usda-429-all' ? USDA_429() : [usdaRow(990503, 'Protein bars', 'Survey (FNDDS)')],
        branded: () =>
          how === 'off-503'
            ? [usdaRow(990504, 'PROTEIN BARS, CHOCOLATE', 'Branded', 'Kirkland Signature')]
            : USDA_429(),
        off: (w) => (w === typed ? offRows : how === 'off-503' ? OFF_503() : []),
      });
      const a = await s.search(typed);
      await s.search(typed);
      out(`P-F ${how}`, {
        corrected_query: a.corrected_query ?? null,
        rows: a.results.map(shown),
        asked: s.asked,
        requestsAfterRepeat: s.all().length,
      });
      expect(a.corrected_query).toBeDefined();
    }
  });

  it('P-G his words as typed when USDA refuses the typed words (guard), and "market pantry" untouched', async () => {
    const s = setup({
      usda: () => USDA_429(),
      off: (w) => (w === T ? shake.off.products : []),
    });
    const a = await s.search(T);
    out('P-G', { ...measure(a), asked: s.asked });
    expect(a.corrected_query).toBeUndefined();
    expect(a.did_you_mean).toBe(false);
  });
});
