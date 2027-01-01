/**
 * PROTEIN-SEARCH-BE: a shake, a bar or a powder is asked for by its protein. "fairlife 30g protein" is a wish for the bottle with
 * about 30 g of it, and no word a name must hold.
 *
 * The vocabulary is the release catalog (prisma/data). Every row of the brand list and of the two services is a TEST ROW in the
 * source's own shape, with the numbers of 100 g. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import type { PrismaService } from '../src/prisma.service';
import { brandWordSearchStatement, type BrandFood } from '../src/brand-foods/brand-foods.read';
import { FoodSearchResponse, FoodService } from '../src/food/food.service';
import { proteinWish } from '../src/food/protein-foods';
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
}
function setup({ list = {}, off = {} }: World) {
  const asked = { usda: [] as string[], off: [] as string[] };
  const listRows = new Map(Object.entries(list).map(([k, rows]) => [k, rows.map(listRow)]));
  const offRows = new Map(Object.entries(off).map(([k, rows]) => [k, rows.map(offRow)]));
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.nal.usda.gov') {
      asked.usda.push(url.searchParams.get('query') ?? '');
      return new Response(JSON.stringify({ foods: [] }));
    }
    const words = url.searchParams.get('search_terms') ?? '';
    asked.off.push(words);
    return new Response(JSON.stringify({ products: offRows.get(words.toLowerCase()) ?? [] }));
  });
  const none = { $queryRaw: async () => [], $executeRawUnsafe: async () => 0 };
  const prisma = {
    ...none,
    $transaction: async (run: (tx: object) => unknown) =>
      run({
        ...none,
        $queryRaw: async (_: TemplateStringsArray, sql: Prisma.Sql) =>
          listRows.get(String(sql.values[0]).replace(/ & /g, ' ').replace(':*', '')) ?? [],
      }),
    foodItem: { findMany: async () => release, findFirst: async () => null },
  };
  const service = new FoodService(stub<PrismaService>(prisma));
  const search = async (typed: string) => {
    const answer = stub<FoodSearchResponse>(await service.search(typed, 25, MEMBER));
    return { answer, names: answer.results.map((r) => r.name) };
  };
  return { asked, search };
}

const env = process.env.USDA_API_KEY;
beforeEach(() => (process.env.USDA_API_KEY = 'test-key'));
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

const BOTTLE_30: Serving = [
  'Nutrition Plan, Chocolate',
  'Fairlife',
  '1 bottle (340 ml)',
  340,
  150,
  30,
];
const BOTTLE_26: Serving = ['Core Power, Chocolate', 'Fairlife', '1 bottle (414 ml)', 414, 170, 26];
const BOTTLE_42: Serving = ['Core Power Elite', 'Fairlife', '1 bottle (414 ml)', 414, 230, 42];
const MILK: Serving = ['Whole Milk', 'Fairlife', '1 cup (240 ml)', 240, 150, 13];
const BY_100_G: Serving = ['Chocolate Shake', 'Fairlife', '100 g', 100, 44, 9];
const FAIRLIFE = [BY_100_G, MILK, BOTTLE_42, BOTTLE_26, BOTTLE_30];

describe('PROTEIN-SEARCH-BE: grams of protein are a wish, not a word', () => {
  it.each([
    ['Fairlife 30g protein', 'Fairlife', 30, true],
    ['fairlife 30 g of protein', 'fairlife', 30, true],
    ['fairlife 30 grams protein', 'fairlife', 30, true],
    ['fairlife protein 30g', 'fairlife protein', 30, true],
    ['Muscle Milk 42g Protein', 'Muscle Milk', 42, true],
    ['30g protein shake', 'protein shake', 30, true],
    ['20g protein bar quest', 'protein bar quest', 20, true],
    ['quest bar 20g', 'quest bar', 20, false],
    ['30g shake', 'shake', 30, false],
    ['fairlife 30g', 'fairlife', 30, false],
  ])('"%s" searches for "%s"', (typed, text, grams, isSure) => {
    expect(proteinWish(typed)).toEqual({ text, grams, isSure });
  });

  it.each([
    '30g almonds',
    '40g protein powder',
    '30g whey',
    'protein powder 45g',
    'chicken breast 150g',
    'steak 8oz',
    'cheerios 3g protein',
    '30g protein',
  ])('"%s" has no such wish', (typed) => expect(proteinWish(typed)).toBeNull());

  it.each(['Fairlife 30g protein', 'fairlife 30 g of protein', 'fairlife 30g'])(
    '"%s": the serving with so much protein first, then the nearest, the row of 100 g last',
    async (typed) => {
      const { answer, names } = await setup({ list: { fairlife: FAIRLIFE } }).search(typed);
      expect(names).toEqual(
        [BOTTLE_30, BOTTLE_26, BOTTLE_42, MILK, BY_100_G].map(([name]) => name),
      );
      expect([answer.query, answer.parsed_quantity]).toEqual([typed, undefined]);
      expect(answer.results[0]).toMatchObject({
        serving_description: '1 bottle (340 ml)',
        label_serving: true,
      });
    },
  );

  it('a name that says the number itself stands first when its numbers agree', async () => {
    const rows: Serving[] = [
      ['Chocolate Shake', 'Muscle Milk', '1 bottle (414 ml)', 414, 230, 41],
      ['Pro 42g', 'Muscle Milk', '1 bottle (414 ml)', 414, 240, 42],
      ['Pro 42 g Bar', 'Muscle Milk', '1 bar (60 g)', 60, 200, 20],
    ];
    const { names } = await setup({ list: { 'muscle milk': rows } }).search(
      'Muscle Milk 42g Protein',
    );
    expect(names).toEqual(['Pro 42g', 'Chocolate Shake', 'Pro 42 g Bar']);
  });

  it("bare grams that are no row's protein stay the amount that is eaten", async () => {
    const bar: Serving = ['Dark Chocolate Nuts Bar', 'Kind', '1 bar (40 g)', 40, 184, 6];
    const mix: Serving = ['Trail Mix', 'Kirkland', '1 oz (28 g)', 28, 140, 4];
    const s = setup({ list: { 'kind bar': [bar], 'kirkland trail mix': [mix] } });
    const opened = async (typed: string) => {
      const { answer } = await s.search(typed);
      return [answer.results[0].name, answer.parsed_quantity, answer.parsed_unit];
    };
    // A bar's own weight: it opens with its one bar.
    expect(await opened('kind bar 40g')).toEqual([bar[0], undefined, undefined]);
    expect(await opened('kirkland trail mix 45g')).toEqual([mix[0], 45, 'g']);
    expect(await opened('45g kirkland trail mix')).toEqual([mix[0], 45, 'g']);
  });

  it('the list reads the rows with so much protein before the others', () => {
    const read = brandWordSearchStatement('fairlife', 50, 30);
    expect(read?.values).toContain(30);
    expect(read?.sql).toMatch(/ORDER BY other, part/);
    expect(brandWordSearchStatement('fairlife', 50)?.sql).not.toMatch(/abs\(/);
  });
});

describe('PROTEIN-SEARCH-BE: without the brand list', () => {
  it('a brand alone is asked for with the word "protein", and its bottle is found', async () => {
    const s = setup({ off: { 'fairlife protein': FAIRLIFE, fairlife: [MILK] } });
    const { names } = await s.search('Fairlife 30g protein');
    expect(names[0]).toBe(BOTTLE_30[0]);
    expect(s.asked.off).toEqual(['Fairlife protein']);
  });

  it('a brand with a kind of food is asked for as it is typed', async () => {
    const bar: Serving = ['Quest Bar Cookies', 'Quest', '1 bar (60 g)', 60, 200, 21];
    const s = setup({ off: { 'quest bar': [bar] } });
    expect((await s.search('quest bar 20g protein')).names).toEqual([bar[0]]);
  });
});

describe('PROTEIN-SEARCH-BE: a known brand never has an empty page', () => {
  it('"kirkland protein shake": the brand has none, its own foods come', async () => {
    const rows: Serving[] = [['Protein Bar Brownie', 'Kirkland', '1 bar (60 g)', 60, 190, 21]];
    const { names, answer } = await setup({ list: { kirkland: rows } }).search(
      'kirkland protein shake',
    );
    expect([names, answer.query]).toEqual([[rows[0][0]], 'kirkland protein shake']);
  });

  it('a brand with a wrong letter: "farlife"', async () => {
    const s = setup({ list: { fairlife: FAIRLIFE } });
    const { names, answer } = await s.search('farlife 30g protein');
    expect([names[0], answer.corrected_query]).toEqual([BOTTLE_30[0], 'fairlife']);
  });

  it('a brand of the list with almost the same name is no mistake', async () => {
    const shake: Serving = ['Protein Shake', 'Farlife', '1 bottle (330 ml)', 330, 160, 30];
    const s = setup({ list: { farlife: [shake], fairlife: FAIRLIFE } });
    const { names, answer } = await s.search('farlife 30g protein');
    expect([names, answer.corrected_query]).toEqual([[shake[0]], undefined]);
  });

  it('a bar that is named by its taste alone is found by its serving', async () => {
    const rows: Serving[] = [
      ['Caramel Cashew', 'Barebells', '1 bar (55 g)', 55, 200, 20],
      ['Milkshake Vanilla', 'Barebells', '1 bottle (330 ml)', 330, 150, 24],
    ];
    const { names } = await setup({ list: { barebells: rows } }).search('barebells protein bar');
    expect(names[0]).toBe('Caramel Cashew');
  });
});

describe('PROTEIN-SEARCH-BE: what is sold under a name stands first', () => {
  const powder: Serving = [
    'Protein Powder Vanilla',
    'Premier Protein',
    '1 scoop (39 g)',
    39,
    150,
    30,
  ];
  const byHundred: Serving = ['Protein', 'Premier Protein', '100 g', 100, 380, 70];
  const oats: Serving = ['Protein Oats', 'Premier Protein', '1 pack (57 g)', 57, 210, 20];
  const shakes: Serving[] = ['Vanilla', 'Caramel', 'Chocolate', 'Cafe Latte'].map((taste) => [
    `Protein Shake ${taste}`,
    'Premier Protein',
    '1 bottle (325 ml)',
    325,
    160,
    30,
  ]);

  it('"premier protein": its bottle before its oats, its powder and 100 g', async () => {
    const list = { 'premier protein': [byHundred, oats, powder, ...shakes] };
    const { names } = await setup({ list }).search('premier protein');
    expect(names.slice(0, 4).every((name) => name.startsWith('Protein Shake'))).toBe(true);
    expect(names[names.length - 1]).toBe('Protein');
  });

  it('"shake" is the bottle, "powder" is the scoop', async () => {
    const mix: Serving = ['Protein Shake Powder', 'Premier Protein', '1 scoop (39 g)', 39, 150, 30];
    const rows = [mix, shakes[0]];
    const list = {
      'premier protein shake': rows,
      'premier protein shake powder': [shakes[0], mix],
    };
    expect((await setup({ list }).search('premier protein shake')).names[0]).toBe(shakes[0][0]);
    expect((await setup({ list }).search('premier protein shake powder')).names[0]).toBe(mix[0]);
  });
});
