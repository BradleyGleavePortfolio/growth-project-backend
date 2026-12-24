/**
 * FIX-1292-2-R (b#1292 fix round 2; LS-1292-2 B1, class F1): the class's other paths, beside r1 to r6 and g1 to g3 in
 * test/food-search-fix-be-off-words.spec.ts.
 *
 * The class: a correctly typed word is corrected away because the rows that show it is real are not counted (an Open
 * Food Facts brand), or because USDA refused the typed words and nothing could count. The rule: a word the brands of
 * two or more of the typed search's Open Food Facts rows hold is kept; while USDA refused or timed out the typed words,
 * nothing is corrected, nothing more is asked and the answer is not cached. USDA answering (no key, a 404, no foods) is
 * an answer, and one row's brand or any name keeps nothing.
 *
 * The vocabulary is the release catalog (prisma/data), as the class spec builds it; the catalog query answers no row.
 * Every upstream row is a TEST ROW in the source's own answer shape. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';
import { withTransaction } from './support/transaction-double';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const MEMBER = '00000000-0000-0000-0000-000000012923';
type Json = Record<string, unknown>;

let vocabulary: { name: string; brand_or_restaurant: string | null }[] | null = null;
function vocabularyRows() {
  if (vocabulary) return vocabulary;
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => usdaFoodRow(f),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f) => seedFoodRow(f),
  );
  vocabulary = [...seeds, ...usda].map((r) => ({
    name: r.name,
    brand_or_restaurant: r.brand_or_restaurant ?? null,
  }));
  return vocabulary;
}

const fatFor = (kcal: number) => Math.round(((kcal - 120) / 9) * 10) / 10;
let fdc = 992930;
/** TEST ROW: a USDA food in FoodData Central's search answer shape, numbers per 100 g. */
const usdaRow = (description: string, kcal = 300) => ({
  fdcId: ++fdc,
  description,
  dataType: 'SR Legacy',
  foodCategory: 'Test category',
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: kcal },
    { nutrientName: 'Protein', unitName: 'G', value: 10 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 20 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: fatFor(kcal) },
  ],
});
let barcode = 9912923000000;
/** TEST ROW: an Open Food Facts product in its search answer shape, numbers per 100 g. */
const offRow = (name: string, brands: string, kcal = 300) => ({
  code: String(++barcode),
  product_name: name,
  brands,
  nutriments: {
    'energy-kcal_100g': kcal,
    proteins_100g: 10,
    carbohydrates_100g: 20,
    fat_100g: fatFor(kcal),
  },
});

type Kind = 'usda' | 'branded' | 'off';
/** Rows answer 200; a Response is sent as it is; an Error is thrown, as a timeout or a dropped connection throws. */
type Reply = Json[] | Response | Error;

function setup(o: Partial<Record<Kind, (words: string) => Reply>> = {}) {
  const asked: Record<Kind, string[]> = { usda: [], branded: [], off: [] };
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    Prisma.sql(strings, ...values);
    return [];
  });
  const foodItem = { findMany: jest.fn(async () => vocabularyRows()) };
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
    const reply = o[kind]?.(words) ?? [];
    if (reply instanceof Error) throw reply;
    if (reply instanceof Response) return reply;
    return new Response(JSON.stringify(usda ? { foods: reply } : { products: reply }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>(withTransaction({ $queryRaw, foodItem })));
  const search = async (typed: string) =>
    stub<FoodSearchResponse>(await service.search(typed, 50, MEMBER));
  const all = () => [...asked.usda, ...asked.branded, ...asked.off];
  return { search, asked, all };
}

const named = (a: FoodSearchResponse) => ({
  corrected_query: a.corrected_query,
  did_you_mean: a.did_you_mean,
});
const asTyped = { corrected_query: undefined, did_you_mean: false };

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

const abort = () => Object.assign(new Error('This operation was aborted'), { name: 'AbortError' });

describe('FIX-1292-2-R F1: USDA refusing the typed words in any way corrects nothing, asks nothing more, caches nothing', () => {
  // Red at 3762a50c: each is searched as "protein bar" (the corrected words asked), as r5 is for a 503.
  it.each([
    ['a 429', () => new Response('{}', { status: 429 })],
    ['a 500', () => new Response('{}', { status: 500 })],
    ['a timeout (the request aborted)', abort],
    ['a dropped connection', () => new TypeError('fetch failed')],
    ['an answer that is not JSON', () => new Response('<html>', { status: 200 })],
  ])('"protien bar" with %s from USDA', async (_how, refuse) => {
    const typed = 'protien bar';
    const s = setup({ usda: () => refuse() });
    const a = await s.search(typed);
    expect({ ...named(a), otherWords: s.all().filter((w) => w !== typed) }).toEqual({
      ...asTyped,
      otherWords: [],
    });
    const asked = s.all().length;
    await s.search(typed);
    expect(s.all().length).toBe(asked * 2);
  });

  it('a typed store with USDA refused asks no Branded foods after the refusal', async () => {
    // Red at 3762a50c: searched as "costco protein bar", and USDA is asked again for the corrected words and the store.
    const typed = 'costco protien bar';
    const s = setup({ usda: () => abort(), branded: () => abort() });
    const a = await s.search(typed);
    expect({ ...named(a), asked: s.asked }).toEqual({
      ...asTyped,
      asked: { usda: [typed], branded: [], off: [typed] },
    });
  });
});

describe('FIX-1292-2-R F1: USDA answering, even with no row, is an answer: the misspelling is corrected (guards)', () => {
  // Green at 3762a50c and after.
  it.each([
    ['a 404', () => new Response('{}', { status: 404 })],
    ['no foods', () => []],
  ])('"protien bar" with %s from USDA', async (_how, answer) => {
    const s = setup({ usda: () => answer() });
    expect(named(await s.search('protien bar'))).toEqual({
      corrected_query: 'protein bar',
      did_you_mean: true,
    });
  });

  it('"protien bar" with no USDA key (USDA is never asked)', async () => {
    delete process.env.USDA_API_KEY;
    const s = setup();
    expect(named(await s.search('protien bar'))).toEqual({
      corrected_query: 'protein bar',
      did_you_mean: true,
    });
    expect(s.asked.usda).toEqual([]);
  });
});

describe('FIX-1292-2-R F1: the brand rule counts rows, by their brands only', () => {
  const typed = 'gardein chicken';
  const chicken = () => [usdaRow('Chicken, ground, raw', 143)];
  it.each([
    // Red at 3762a50c: two rows' brands hold the word, so it is kept.
    ['two rows whose brands differ but both hold it', ['Gardein', 'Gardein Protein'], asTyped],
    // Green at 3762a50c and after: one row, however often its brand says the word.
    [
      'one row whose brand says it twice',
      ['Gardein Gardein'],
      { corrected_query: 'garden chicken', did_you_mean: true },
    ],
  ])('%s', async (_case, brands, want) => {
    const s = setup({
      usda: chicken,
      off: (words) =>
        words === typed ? brands.map((b, i) => offRow(`Plant-based tenders ${i}`, b)) : [],
    });
    expect(named(await s.search(typed))).toEqual(want);
  });

  it('one brand row and a row whose name holds the word keep nothing (a name never counts)', async () => {
    // Green at 3762a50c and after.
    const s = setup({
      usda: chicken,
      off: (words) =>
        words === typed
          ? [
              offRow('Plant-based tenders', 'Gardein'),
              offRow('Gardein style tenders', 'Acme Foods'),
            ]
          : [],
    });
    expect(named(await s.search(typed))).toEqual({
      corrected_query: 'garden chicken',
      did_you_mean: true,
    });
  });

  it('a word two brands keep is cached as typed: the same search again asks nothing', async () => {
    // Red at 3762a50c: the corrected words are searched and cached under the typed words.
    const s = setup({
      usda: chicken,
      off: (words) =>
        words === typed
          ? [offRow('Plant-based tenders', 'Gardein'), offRow('Plant-based strips', 'Gardein')]
          : [],
    });
    const first = await s.search(typed);
    const asked = s.all().length;
    const again = await s.search(typed);
    expect({
      first: named(first),
      again: named(again),
      askedAgain: s.all().length - asked,
    }).toEqual({ first: asTyped, again: asTyped, askedAgain: 0 });
  });
});
