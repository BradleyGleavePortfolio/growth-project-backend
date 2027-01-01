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
import {
  oneOfEach,
  packBrand,
  readable,
  readableName,
  readableServing,
} from '../src/food/food-names';
import { type FoodResult, FoodSearchResponse, FoodService } from '../src/food/food.service';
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
  /** What USDA gives to every question. */
  usda?: Json[];
  /** Open Food Facts refuses every question. */
  isRefused?: boolean;
  /** USDA does. */
  isUsdaRefused?: boolean;
}
function setup({
  list = {},
  off = {},
  usda = [],
  isRefused = false,
  isUsdaRefused = false,
}: World) {
  const asked = { usda: [] as string[], off: [] as string[] };
  const listRows = new Map(Object.entries(list).map(([k, rows]) => [k, rows.map(listRow)]));
  const offRows = new Map(Object.entries(off).map(([k, rows]) => [k, rows.map(offRow)]));
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.nal.usda.gov') {
      asked.usda.push(url.searchParams.get('query') ?? '');
      if (isUsdaRefused) return new Response('', { status: 429 });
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
    expect(proteinWish(typed)).toMatchObject({ text, grams, isSure });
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

describe('PROTEIN-SEARCH-BE: a live row of USDA shows one serving of its label', () => {
  // TEST ROW in the shape of a Branded food: the numbers of 100 g, counted out of the serving.
  const nutrient = (nutrientName: string, unitName: string, value: number) => ({
    nutrientName,
    unitName,
    value,
  });
  const shake: Json = {
    fdcId: 99130,
    description: 'PROTEIN SHAKE, CHOCOLATE, CHOCOLATE',
    dataType: 'Branded',
    brandName: 'CORE POWER',
    brandOwner: 'Fair Oaks Farms Brands, Inc.',
    servingSize: 414,
    servingSizeUnit: 'MLT',
    householdServingFullText: '1 BOTTLE',
    foodNutrients: [
      nutrient('Energy', 'KCAL', 41),
      nutrient('Protein', 'G', 6.28),
      nutrient('Carbohydrate, by difference', 'G', 1.93),
      nutrient('Total lipid (fat)', 'G', 1.09),
    ],
  };

  it('with the brand of the pack, and marked for the phone', async () => {
    const { answer } = await setup({ usda: [shake] }).search('core power 26g protein');
    expect(answer.results[0]).toMatchObject({
      name: 'Protein Shake, Chocolate',
      brand_or_restaurant: 'Core Power, Fair Oaks Farms Brands, Inc.',
      serving_description: '1 bottle (414 ml)',
      serving_size_grams: 414,
      label_serving: true,
      calories: 41,
    });
  });

  it('a food with a size that nobody can weigh keeps its 100 g, without the mark', async () => {
    const odd = { ...shake, servingSizeUnit: 'IU', householdServingFullText: undefined };
    const { answer } = await setup({ usda: [odd] }).search('core power');
    expect(answer.results[0].label_serving).toBeUndefined();
  });

  it.each([
    ['PROTEIN SHAKE', 'Fair Oaks', 'CORE POWER', 'CORE POWER, Fair Oaks'],
    ['CORE POWER SHAKE', 'Fair Oaks', 'CORE POWER', 'Fair Oaks'],
    ['SHAKE', 'Quest Nutrition, LLC', 'QUEST', 'Quest Nutrition, LLC'],
    ['SHAKE', 'Acme', 'NO BRAND', 'Acme'],
    ['SHAKE', undefined, 'ACME', 'ACME'],
    ['SHAKE', undefined, undefined, null],
  ])('"%s" of %s, sold as %s: %s', (name, maker, pack, brand) => {
    expect(packBrand(name, maker, pack)).toBe(brand);
  });
});

describe('PROTEIN-SEARCH-BE: a known brand never has an empty page', () => {
  it('without the list one more round asks for the protein of the brand, and no third one', async () => {
    const powder: Serving = ['Whey Protein', 'Kirkland Signature', '1 scoop (35 g)', 35, 130, 25];
    const s = setup({ off: { 'kirkland protein': [powder] } });
    const { answer, names } = await s.search('kirkland protein shake');
    expect([names, answer.query]).toEqual([[powder[0]], 'kirkland protein shake']);
    expect(s.asked.off).toEqual(['kirkland protein shake', 'kirkland protein']);
  });

  it('a service that refuses is not asked again; the other one is, down to the brand alone', async () => {
    const s = setup({ isRefused: true });
    expect((await s.search('kirkland protein shake')).names).toEqual([]);
    expect(new Set(s.asked.off)).toEqual(new Set(['kirkland protein shake']));
    const words = new Set(s.asked.usda.map((q) => q.toLowerCase()));
    expect([...words].filter((q) => !q.includes('signature'))).toEqual([
      'kirkland protein shake',
      'kirkland protein',
      'kirkland',
    ]);
  });

  it('a brand with nothing called protein is asked for by its name alone', async () => {
    const stick: Serving = ['Original Beef Stick', 'Chomps', '1 stick (32 g)', 32, 100, 10];
    const other: Serving = ['Turkey Stick', 'Chomps', '1 stick (32 g)', 32, 80, 12];
    const s = setup({ off: { chomps: [other, stick] } });
    const { names, answer } = await s.search('chomps 10g protein');
    expect([names[0], answer.corrected_query]).toEqual([stick[0], undefined]);
  });

  it("beside a taste the brand does not have, the brand's own come", async () => {
    const bar: Serving = ['Protein Bar', 'Quest', '1 bar (60 g)', 60, 200, 21];
    const { names } = await setup({ off: { quest: [bar] } }).search(
      'quest lava cake bar 21g protein',
    );
    expect(names).toEqual([bar[0]]);
  });

  it('a search that finds its food, or that names no brand, has no second round', async () => {
    const shake: Serving = ['Protein Shake', 'Fairlife', '1 bottle (340 ml)', 340, 150, 30];
    const s = setup({ off: { 'fairlife protein shake': [shake] } });
    await s.search('fairlife protein shake');
    await s.search('protein shake');
    expect(s.asked.off).toEqual(['fairlife protein shake', 'protein shake']);
  });

  it('"kirkland protein shake": the brand has none, its own foods come', async () => {
    const rows: Serving[] = [['Protein Bar Brownie', 'Kirkland', '1 bar (60 g)', 60, 190, 21]];
    const { names, answer } = await setup({ list: { kirkland: rows } }).search(
      'kirkland protein shake',
    );
    expect([names, answer.query]).toEqual([[rows[0][0]], 'kirkland protein shake']);
  });

  it('a scoop in front is the serving of a powder, not a word of its name', async () => {
    const powder: Serving = ['Gold Standard Whey', 'Optimum', '1 scoop (30 g)', 30, 120, 24];
    const s = setup({ list: { 'gold standard whey': [powder] } });
    expect((await s.search('1 scoop gold standard whey')).names).toEqual([powder[0]]);
  });

  it('a word with a wrong letter that no list knows is left out before the page is empty', async () => {
    const list = { core: [BOTTLE_42], elite: [BOTTLE_42], 'core elite': [BOTTLE_42] };
    const s = setup({ list });
    expect((await s.search('core powr elite 42g')).names).toEqual([BOTTLE_42[0]]);
  });

  it('a long text reads the list no more often than one of eight words, a few at once', async () => {
    const readsFor = async (words: number) => {
      const s = setup({});
      const typed = Array.from({ length: words - 1 }, (_, i) => `zq${'abcdefghij'[i % 10]}${i}`);
      await s.search(`${typed.join(' ')} protein`);
      return s.reads;
    };
    const [eight, long] = [await readsFor(8), await readsFor(40)];
    expect(long.all).toBeLessThanOrEqual(eight.all + 2);
    expect(long.most).toBeLessThanOrEqual(8);
  });

  it('a brand with a wrong letter: "farlife"', async () => {
    const s = setup({ list: { fairlife: FAIRLIFE } });
    const { names, answer } = await s.search('farlife 30g protein');
    expect([names[0], answer.corrected_query]).toEqual([BOTTLE_30[0], 'fairlife']);
  });

  it('a brand with a wrong letter beside a bar, without a word of protein', async () => {
    const bar: Serving = ['Caramel Cashew', 'Barebells', '1 bar (55 g)', 55, 200, 20];
    const s = setup({ off: { 'barebells bar': [bar] } });
    const { names, answer } = await s.search('barbells bar');
    expect([names, answer.corrected_query]).toEqual([[bar[0]], 'barebells bar']);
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

describe('PROTEIN-SEARCH-BE: the food that is typed, and not another one', () => {
  const cup: Serving = ['Greek Yogurt Vanilla', 'Chobani', '1 container (150 g)', 150, 130, 15];
  const shake: Serving = ['Nutrition Shake', 'Fairlife', '1 bottle (340 ml)', 340, 150, 30];
  const milk: Serving = ['Milk', 'Chobani, Fairlife', '1 cup (240 ml)', 240, 100, 9];

  it.each([
    ['fairlife 30g protein', ['fairlife protein', 'fairlife']],
    ['chobani 15g protein', ['chobani', 'chobani protein']],
    ['chobani 15g', ['chobani', 'chobani protein']],
  ])(
    '"%s": without the list a brand that showed none so is asked for once more',
    async (typed, asked) => {
      const s = setup({ off: { [asked[0]]: [milk], [asked[1]]: [milk, cup, shake] } });
      const { answer, names } = await s.search(typed);
      expect([names[0], s.asked.off]).toEqual([(/15/.test(typed) ? cup : shake)[0], asked]);
      expect(answer.parsed_quantity).toBeUndefined();
    },
  );

  it('a brand whose food has so much protein is asked for once', async () => {
    const s = setup({ off: { 'fairlife protein': [milk, shake] } });
    const { names } = await s.search('fairlife 30g protein');
    expect([names[0], s.asked.off]).toEqual([shake[0], ['fairlife protein']]);
  });

  it('a cookie is no bar that tastes of it', async () => {
    const bar: Serving = ['Cookies & Cream Protein Bar', 'Quest', '60 g', 60, 190, 15];
    const cookie: Serving = [
      'Chocolate Chip Protein Cookie',
      'Quest',
      '1 cookie (59 g)',
      59,
      250,
      16,
    ];
    const off = { 'quest protein cookie': [bar, cookie], 'quest cookies': [bar, cookie] };
    for (const typed of ['quest protein cookie 15g protein', 'quest cookies'])
      expect((await setup({ off }).search(typed)).names[0]).toBe(cookie[0]);
  });

  const sizeOf = ([, , ...size]: Serving) => size;
  it.each<[string, Serving, Serving]>([
    [
      'chiken breast 30g',
      ['Chicken Breast', 'Market Farms', '4 oz (112 g)', 112, 120, 26],
      ['Chike Iced Coffee', 'Chike', '1 scoop (33 g)', 33, 120, 20],
    ],
    [
      'balance oil 30g',
      ['Balance Oil', 'Zinzino', '1 tbsp (15 ml)', 15, 120, 0],
      ['Protein Pack Balance Oil', 'Simply Fit', '1 pack (90 g)', 90, 290, 30],
    ],
    [
      'pea protein 60g',
      ['Pea Protein', 'Fields', '1 scoop (30 g)', 30, 110, 24],
      ['Split Pea Bowl', 'Fields', '1 bowl (400 g)', 400, 600, 60],
    ],
    [
      'casein 40g',
      ['Casein', 'Fields', '1 scoop (34 g)', 34, 120, 24],
      ['Milk', 'Fields', '1 cup (240 ml)', 240, 100, 8],
    ],
    [
      'sports drink 30g',
      ['Sports Drink', 'Citra', '12 fl oz (360 ml)', 360, 80, 0],
      ['Sports Protein Drink', 'Gains', '1 bottle (330 ml)', 330, 160, 30],
    ],
  ])('"%s" is a weight of that food', async (typed, food, other) => {
    const [words, grams] = [
      typed.replace('chiken', 'chicken').replace(/ \d+g/, ''),
      /\d+/.exec(typed),
    ];
    const rows: Serving[] = [other, food, [`${food[0]} Classic`, 'Any Farms', ...sizeOf(food)]];
    const { answer, names } = await setup({ off: { [words]: rows } }).search(typed);
    const isOther = names[0] === other[0];
    expect([isOther, answer.parsed_quantity, answer.parsed_unit]).toEqual([
      false,
      Number(grams),
      'g',
    ]);
  });

  it('a brand typed without its space is found', async () => {
    const scoop: Serving = ['Whey Protein', 'Body Fortress', '1 scoop (43 g)', 43, 170, 30];
    const { answer, names } = await setup({ off: { 'body fortress whey': [scoop] } }).search(
      'bodyfortress whey 30g',
    );
    expect([names, answer.corrected_query]).toEqual([[scoop[0]], 'body fortress whey']);
  });

  it("a word nobody knows is corrected only when that finds more: else the brand's own foods come", async () => {
    const drink: Serving = ['Sports Drink', 'Body Armor', '12 fl oz (355 ml)', 355, 70, 0];
    const shake: Serving = ['Shake', 'Body Fortress', '11 fl oz (325 ml)', 325, 180, 40];
    const s = setup({ off: { 'body armor': [drink], fortress: [shake] } });
    const typed = ['body armor 20g protein', 'bodyfortress whey 30g'];
    const answers = [await s.search(typed[0]), await s.search(typed[1])];
    expect(answers.map(({ names, answer }) => [names, answer.corrected_query])).toEqual([
      [[drink[0]], undefined],
      [[shake[0]], 'body fortress whey'],
    ]);
  });

  it('a word beside a brand is not corrected to another brand: "core power recovery"', async () => {
    const shake: Serving = ['Core Power', 'Fairlife', '1 bottle (414 ml)', 414, 170, 26];
    const other: Serving = [
      'Whey Protein Powder',
      'Gatorade Recover',
      '1 scoop (43 g)',
      43,
      150,
      20,
    ];
    const off = { 'core power': [shake], 'core power recover': [other] };
    const { names, answer } = await setup({ off }).search('core power recovery 26g protein');
    expect([names, answer.corrected_query]).toEqual([[shake[0]], undefined]);
  });

  it('while both services refuse a wrong letter is corrected to what our list holds', async () => {
    const cakes: Serving = ['Power Cakes', 'Kodiak Cakes', '1/2 cup (53 g)', 53, 190, 14];
    const world = { isRefused: true, isUsdaRefused: true };
    const typed = 'kodiac cakes 14g protein';
    const s = setup({ ...world, list: { 'kodiak cakes': [cakes] } });
    expect((await s.search(typed)).names).toEqual([cakes[0]]);
    const none = setup(world);
    await none.search(typed);
    expect(none.asked.usda).toEqual(['kodiac cakes']);
  });

  it('"legendary roll 20g": a word that is ordinary too is the brand that has so much', async () => {
    const roll: Serving = ['Protein Sweet Roll', 'Legendary Foods', '1 roll (67 g)', 67, 190, 20];
    const plain: Serving = ['Legendary Roll', 'Corner Bakery', '100 g', 100, 300, 8];
    const { answer, names } = await setup({ off: { 'legendary roll': [plain, roll] } }).search(
      'legendary roll 20g',
    );
    expect([names[0], answer.parsed_quantity]).toEqual([roll[0], undefined]);
  });

  it('chips are no cookie with chips in it', async () => {
    const cookie: Serving = [
      'Choc Chip Protein Cookie',
      'Justines',
      '1 cookie (64 g)',
      64,
      250,
      20,
    ];
    const chips: Serving = ['Protein Chips', 'Quest', '1 bag (32 g)', 32, 140, 19];
    const { names } = await setup({ off: { '20g protein chips': [cookie, chips] } }).search(
      'protein chips 20g protein',
    );
    expect(names[0]).toBe(chips[0]);
  });

  it.each(['protien', 'protene', 'proteen', 'prtein'])('"%s" is protein', async (word) => {
    const bottle: Serving = ['Protein Shake', 'Fairlife', '1 bottle (340 ml)', 340, 150, 30];
    const { names } = await setup({ off: { 'fairlife protein': [bottle] } }).search(
      `fairlife 30g ${word}`,
    );
    expect(names).toEqual([bottle[0]]);
  });

  it.each(['20gprotein bar', '20gprotene bar', '20 gprotein baar', 'baar 20g protein'])(
    '"%s" is a bar with 20 g of protein',
    async (typed) => {
      const bar: Serving = ['Protein Bar', 'Quest', '1 bar (60 g)', 60, 200, 20];
      const { names } = await setup({
        off: { '20g protein bar': [bar], '20g bar': [bar] },
      }).search(typed);
      expect(names).toEqual([bar[0]]);
    },
  );

  it('"garbanzo bans 10g protein" is beans, and no bars', async () => {
    const beans: Serving = ['Garbanzo Beans', 'Acme', '1 can (200 g)', 200, 240, 10];
    const bars: Serving = ['Garbanzo Bars', 'Acme', '1 bar (50 g)', 50, 180, 10];
    const s = setup({ list: { 'garbanzo beans': [beans], 'garbanzo bars': [bars] } });
    expect((await s.search('garbanzo bans 10g protein')).names).toEqual([beans[0]]);
  });

  const ON_PACKS = 'bae barz bac bat bats bam bad ban shaka shave'.split(' ');
  const FOODS = ['bran', 'barley', 'shank', 'boar', 'wheat', 'bao', 'bark', 'stake'];
  it.each([...FOODS, ...ON_PACKS, 'when pigs fly'])(
    '"organic %s 10g protein" keeps its food: no bar, no whey and no shake',
    async (food) => {
      const row: Serving = [`Organic ${food}`, 'Acme', '1 serving (50 g)', 50, 180, 10];
      const others: Serving[] = [
        ['Organic Bar', 'Acme', '1 bar (50 g)', 50, 180, 10],
        ['Organic Whey', 'Acme', '1 scoop (30 g)', 30, 120, 10],
        ['Organic Shake', 'Acme', '1 bottle (340 ml)', 340, 150, 10],
      ];
      const list = { 'organic bar': others, 'organic whey': others, 'organic shake': others };
      const s = setup({ list: { ...list, [`organic ${food}`]: [row] } });
      expect((await s.search(`organic ${food} 10g protein`)).names).toEqual([row[0]]);
      if (food === 'wheat')
        expect((await s.search('organic whet 10g protein')).names).toEqual([row[0]]);
    },
  );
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

  const ofSize =
    (ml: number) =>
    ([name, brand, , , kcal, protein]: Serving): Serving => [
      `${name} Light`,
      brand,
      `1 bottle (${ml} ml)`,
      ml,
      kcal,
      protein,
    ];

  it('"premier protein": its bottle before its oats, its powder and 100 g', async () => {
    const list = { 'premier protein': [byHundred, oats, powder, ...shakes] };
    const { names } = await setup({ list }).search('premier protein');
    expect(names.slice(0, 4).every((name) => name.startsWith('Protein Shake'))).toBe(true);
    expect(names[names.length - 1]).toBe('Protein');
  });

  it('a size that one row has where most have another stands behind them', async () => {
    const odd: Serving = ['Protein Shake', 'Premier Protein', '14 fl oz (414 ml)', 414, 160, 30];
    const list = { 'premier protein shake': [odd, ...shakes, ...shakes.map(ofSize(340))] };
    const { names } = await setup({ list }).search('premier protein shake');
    expect([names.length, names.indexOf(odd[0])]).toEqual([9, 8]);
  });

  it('a shake that only holds the letters of a name does not pass the food of that name', async () => {
    const zero: Serving = ['Lemon Lime', 'G Zero', '100 g', 100, 1, 0];
    const shake: Serving = ['Zero Protein 20 G Shake', 'Milk', '1 bottle (330 ml)', 330, 100, 20];
    expect((await setup({ list: { 'g zero': [zero, shake] } }).search('g zero')).names[0]).toBe(
      zero[0],
    );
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

describe('PROTEIN-SEARCH-BE: one product of one maker with the same numbers stands once', () => {
  let id = 0;
  /** TEST ROW as the search gives it. */
  const row = ([name, brand, serving, grams, kcal, protein]: Serving, more = {}) =>
    stub<FoodResult>({
      id: `off_${++id}`,
      name,
      brand_or_restaurant: brand,
      serving_description: serving,
      serving_size_grams: grams,
      calories: per100(kcal, grams),
      protein_g: per100(protein, grams),
      nutrient_basis: 'PER_100G',
      basic_food: false,
      ...more,
    });
  const shake: Serving = ['Protein Shake Vanilla', 'Fairlife', '1 bottle (340 ml)', 340, 150, 30];
  const other = (change: { [at: number]: string | number }) =>
    shake.map((value, i) => change[i] ?? value) as Serving;
  const kept = (...rows: Serving[]) =>
    oneOfEach(
      rows.map((r) => row(r)),
      new Set(),
    ).length;

  it.each<[string, Serving]>([
    ['the words in another order, in capitals', other({ 0: 'VANILLA, PROTEIN SHAKE' })],
    ['the maker in the name', other({ 0: 'Fairlife Vanilla Protein Shake' })],
    ['the maker in two words', other({ 1: 'Fair Life' })],
    ['the grams in the name', other({ 0: 'Protein Shake 30g Vanilla' })],
    ['a label that rounds', other({ 3: 345, 4: 153, 5: 30.5 })],
    ['a row of 100 g', other({ 2: '100 g', 3: 100, 4: 44, 5: 8.8 })],
  ])('%s: once', (_what, same) => expect(kept(shake, same)).toBe(1));

  it.each<[string, Serving]>([
    ['another taste', other({ 0: 'Protein Shake Chocolate' })],
    ['another number in the name', other({ 0: 'Protein Shake Vanilla 2' })],
    ['another size', other({ 3: 414 })],
    ['other calories', other({ 4: 170 })],
    ['other protein', other({ 5: 26 })],
    ["another maker with an 's", other({ 1: "Raley's" })],
  ])('%s: both stay', (_what, another) => {
    const first = other({ 1: another[1] === shake[1] ? shake[1] : "Pete and Gerry's" });
    expect(kept(first, another)).toBe(2);
  });

  it("the first place is kept, with the row that has a portion; a member's own food stays", () => {
    const bare = row(other({ 2: '100 g', 3: 100, 4: 44, 5: 8.8 }));
    const [milk, bottle, own] = [row(MILK), row(shake), row(shake)];
    const rows = [bare, milk, bottle, own];
    expect(oneOfEach(rows, new Set([own.id]))).toEqual([bottle, milk, own]);
  });

  it('two makers that share their first word are two', () => {
    expect(kept(other({ 1: 'Great Value' }), other({ 1: 'Great Lakes' }))).toBe(2);
  });
});

describe('PROTEIN-SEARCH-BE: a name and a serving that read well', () => {
  it.each([
    ['PROTEIN SHAKE, CHOCOLATE, CHOCOLATE', 'Protein Shake, Chocolate'],
    ['CHOCOLATE SHAKE, CHOCOLATE', 'Chocolate Shake'],
    ["REESE'S PUFFS & S'MORES WITH MILK", "Reese's Puffs & S'mores with Milk"],
    ['GNC WHEY PROTEIN 30G', 'GNC Whey Protein 30g'],
    ['OWYN PROTEIN DRINK', 'OWYN Protein Drink'],
    ['CRÈME BRÛLÉE BAR', 'Crème Brûlée Bar'],
    ['Core Power ELITE', 'Core Power ELITE'],
    ['Oats, rolled, dry', 'Oats, rolled, dry'],
  ])('"%s" reads "%s"', (name, text) => expect(readableName(name)).toBe(text));

  it.each([
    ['12 OZA (355 ml)', 355, '12 fl oz (355 ml)'],
    ['2 ONZ', 56, '2 oz'],
    ['None (240 ml)', 240, '240 ml'],
    ['325 ml (325 ml)', 325, '325 ml'],
    ['1 BAR', 60, '1 bar'],
    ['28 GRM', 28, '28 g'],
    ['1 Scoop (33 g) | null', 33, '1 Scoop (33 g)'],
    ['none', 30, '30 g'],
    ['1 cup (240 ml)', 240, '1 cup (240 ml)'],
  ])('"%s" of %d g reads "%s"', (serving, grams, text) =>
    expect(readableServing(serving, grams)).toBe(text),
  );

  it('the maker behind the pack keeps its own writing', () => {
    const item = stub<FoodResult>({
      name: 'BAR',
      brand_or_restaurant: 'PURE PROTEIN, Rexall Sundown, Inc.',
      serving_description: '1 BAR',
    });
    expect(readable(item).brand_or_restaurant).toBe('Pure Protein, Rexall Sundown, Inc.');
  });
});
