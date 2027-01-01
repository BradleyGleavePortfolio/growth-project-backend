/**
 * LO on #1545: red at c52e2917. Cases of the seat's own; the rows are TEST ROWS, no live call.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../src/prisma.service';
import type { BrandFood } from '../src/brand-foods/brand-foods.read';
import { FoodSearchResponse, FoodService } from '../src/food/food.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';
import { stub } from './utils/trial-fakes';

const DATA = join(__dirname, '..', 'prisma', 'data');
const MEMBER = '00000000-0000-0000-0000-0000000040a1';
type Json = Record<string, unknown>;

const release = [
  ...parseSeedFoods(readFileSync(join(DATA, 'seed-foods.json'), 'utf8')).map((f) => seedFoodRow(f)),
  ...parseUsdaFoods(readFileSync(join(DATA, 'usda-foods.jsonl.gz'))).map((f) => usdaFoodRow(f)),
].map((r) => ({ name: r.name, brand_or_restaurant: r.brand_or_restaurant ?? null }));

let barcode = 9913001000000;
/** TEST ROW: one serving of a packaged food: its words, its grams, its calories and its protein. */
type Serving = [
  name: string,
  brand: string,
  serving: string,
  grams: number,
  kcal: number,
  protein: number,
];
const per100 = (amount: number, grams: number) => (amount * 100) / grams;
/** The calories that the protein leaves, half from carbs and half from fat, in 100 g. */
const rest = (kcal: number, protein: number, grams: number) => {
  const half = per100(Math.max(0, kcal - protein * 4) / 2, grams);
  return { carbs: half / 4, fat: half / 9 };
};

const listRow = ([name, brand, serving, grams, kcal, protein]: Serving): BrandFood => ({
  source_key: `off:${++barcode}`,
  barcode: null,
  name,
  brand,
  category: 'Food',
  calories: per100(kcal, grams),
  protein_g: per100(protein, grams),
  carbs_g: rest(kcal, protein, grams).carbs,
  fat_g: rest(kcal, protein, grams).fat,
  saturated_fat_g: null,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  serving_description: serving,
  serving_size_grams: grams,
  source_file_date: '2026-10-29',
});
const offRow = ([name, brand, serving, grams, kcal, protein]: Serving): Json => ({
  code: String(++barcode),
  product_name: name,
  brands: brand,
  serving_size: serving,
  serving_quantity: grams,
  nutriments: {
    'energy-kcal_100g': per100(kcal, grams),
    'energy-kcal_serving': kcal,
    proteins_100g: per100(protein, grams),
    carbohydrates_100g: rest(kcal, protein, grams).carbs,
    fat_100g: rest(kcal, protein, grams).fat,
  },
});

interface World {
  /** The brand list's rows by the words that are searched there. */
  list?: { [words: string]: Serving[] };
  /** Open Food Facts' rows by the words it is asked. */
  off?: { [words: string]: Serving[] };
  /** What USDA gives to every question. */
  usda?: Json[];
  /** Open Food Facts refuses every question. */
  isRefused?: boolean;
}
function setup({ list = {}, off = {}, usda = [], isRefused = false }: World) {
  const asked = { usda: [] as string[], off: [] as string[] };
  const listRows = new Map(Object.entries(list).map(([k, rows]) => [k, rows.map(listRow)]));
  const offRows = new Map(Object.entries(off).map(([k, rows]) => [k, rows.map(offRow)]));
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.nal.usda.gov') {
      asked.usda.push(url.searchParams.get('query') ?? '');
      return new Response(JSON.stringify({ foods: usda }));
    }
    const words = url.searchParams.get('search_terms') ?? '';
    asked.off.push(words);
    if (isRefused) return new Response('', { status: 503 });
    return new Response(JSON.stringify({ products: offRows.get(words.toLowerCase()) ?? [] }));
  });
  const none = { $queryRaw: async () => [], $executeRawUnsafe: async () => 0 };
  const reads = { all: 0, now: 0, most: 0 };
  const counted = async <T>(answer: T) => {
    reads.all++;
    reads.most = Math.max(reads.most, ++reads.now);
    await new Promise((done) => setImmediate(done));
    reads.now--;
    return answer;
  };
  const prisma = {
    ...none,
    $transaction: async (run: (tx: object) => unknown) =>
      run({
        ...none,
        $queryRaw: async (_: TemplateStringsArray, sql: Prisma.Sql) =>
          counted(listRows.get(String(sql.values[0]).replace(/ & /g, ' ').replace(':*', '')) ?? []),
      }),
    foodItem: { findMany: async () => release, findFirst: async () => null },
  };
  const service = new FoodService(stub<PrismaService>(prisma));
  const search = async (typed: string) => {
    const answer = stub<FoodSearchResponse>(await service.search(typed, 25, MEMBER));
    return { answer, names: answer.results.map((r) => r.name) };
  };
  return { asked, reads, search };
}

const env = process.env.USDA_API_KEY;
beforeEach(() => (process.env.USDA_API_KEY = 'test-key'));
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('LO-1545: a person finds the food of a brand by its protein', () => {
  const SCOOP: Serving = [
    'Whey Protein Powder',
    'Optimum Nutrition',
    '1 scoop (31 g)',
    31,
    120,
    24,
  ];
  it("the grams of a brand's powder that are the protein of its scoop open with the scoop", async () => {
    const s = setup({ list: { 'optimum nutrition protein powder': [SCOOP] } });
    const { answer, names } = await s.search('optimum nutrition protein powder 24g');
    expect([names[0], answer.parsed_quantity, answer.parsed_unit]).toEqual([
      SCOOP[0],
      undefined,
      undefined,
    ]);
  });

  const DRINK_13: Serving = [
    'Breakfast Essentials',
    'Carnation',
    '1 bottle (237 ml)',
    237,
    150,
    13,
  ];
  it('without the list one letter missing in a known brand leaves no empty page', async () => {
    const words = ['carnation breakfast', 'carnation protein', 'carnation'];
    const s = setup({ off: Object.fromEntries(words.map((w) => [w, [DRINK_13]])) });
    expect((await s.search('carnation breakfast 13g protein')).names).toEqual([DRINK_13[0]]);
    expect((await s.search('carnaton breakfast 13g protein')).names).toEqual([DRINK_13[0]]);
  });

  const DRINK: Serving = ['Protein Shake', 'Premier Protein', '1 shake (325 ml)', 325, 160, 30];
  it('a slip in the word protein that a few public rows share is no word of the name', async () => {
    const slip = (brand: string): Serving => ['Protene Water', brand, '100 g', 100, 10, 2];
    const s = setup({
      list: { 'premier protein': [DRINK], protene: [slip('Protene One'), slip('Protene Two')] },
      off: { 'premier protein': [DRINK] },
    });
    expect((await s.search('premier protene')).names).toEqual([DRINK[0]]);
  });

  const BAR_10: Serving = ['Chocolate Chip', 'Clif Bar', '1 bar (68 g)', 68, 250, 10];
  it('without the list a wrong letter in "bar" behind a brand typed right leaves no empty page', async () => {
    const words = ['clif bar', 'clif bar protein', 'clif protein', 'clif'];
    const s = setup({ off: Object.fromEntries(words.map((w) => [w, [BAR_10]])) });
    expect((await s.search('clif bar 10g protein')).names).toEqual([BAR_10[0]]);
    expect((await s.search('clif baar 10g protein')).names).toEqual([BAR_10[0]]);
  });

  const SCOOP_24: Serving = [
    'Gold Standard Whey',
    'Optimum Nutrition',
    '1 scoop (31 g)',
    31,
    120,
    24,
  ];
  it('without the list a wrong letter in "whey" behind a brand typed right leaves no empty page', async () => {
    const words = ['gold standard whey', 'gold standard protein', 'gold standard'];
    const s = setup({ off: Object.fromEntries(words.map((w) => [w, [SCOOP_24]])) });
    expect((await s.search('gold standard whey 24g protein')).names).toEqual([SCOOP_24[0]]);
    expect((await s.search('gold standard wey 24g protein')).names).toEqual([SCOOP_24[0]]);
  });

  const RAMEN: Serving = ['Protein Ramen', 'Ramen Bae', '1 pack (80 g)', 80, 320, 28];
  it('"bae" is the brand Ramen Bae and no slip of "bar"', async () => {
    const words = ['ramen bae', 'ramen bae protein', 'ramen bae protein ramen'];
    const s = setup({ off: Object.fromEntries(words.map((w) => [w, [RAMEN]])) });
    expect((await s.search('ramen bae 28g protein')).names).toEqual([RAMEN[0]]);
    expect((await s.search('ramen bae protein ramen')).names).toEqual([RAMEN[0]]);
  });
});
