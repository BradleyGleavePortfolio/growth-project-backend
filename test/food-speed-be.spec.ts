/**
 * FOOD-SPEED-BE: a search whose first row is the typed food waits for Open Food Facts for a moment only, and four seconds when
 * USDA is slow or a word may be a mistake. What comes late is kept for the next search. A search without the typed food at
 * hand waits until the two services are through.
 * FOOD-FAST-BE: with rows of our own brand list that fit what is typed, no outside service is waited for.
 *
 * The vocabulary is the release catalog (prisma/data). Every answer of the two services is a TEST ROW in the service's own
 * answer shape. No live call, no real key.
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
import { readableName } from '../src/food/food-names';

const DATA = join(__dirname, '..', 'prisma', 'data');
const MEMBER = '00000000-0000-0000-0000-0000000025d2';
type Json = Record<string, unknown>;

const release = [
  ...parseSeedFoods(readFileSync(join(DATA, 'seed-foods.json'), 'utf8')).map((f) => seedFoodRow(f)),
  ...parseUsdaFoods(readFileSync(join(DATA, 'usda-foods.jsonl.gz'))).map((f) => usdaFoodRow(f)),
].map((r) => ({ name: r.name, brand_or_restaurant: r.brand_or_restaurant ?? null }));

let fdc = 992601000;
/** TEST ROW: a USDA food as FoodData Central's search answers, numbers per 100 g. */
const usdaRow = (description: string, brandOwner?: string, kcal = 300): Json => ({
  fdcId: ++fdc,
  description,
  dataType: brandOwner ? 'Branded' : 'SR Legacy',
  ...(brandOwner ? { brandOwner } : {}),
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: kcal },
    { nutrientName: 'Protein', unitName: 'G', value: kcal && 10 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: kcal && 20 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: kcal && 20 },
  ],
});
let barcode = 9912601000000;
/** TEST ROW: an Open Food Facts product as its search answers. */
const offRow = (product_name: string, brands: string): Json => ({
  code: String(++barcode),
  product_name,
  brands,
  nutriments: {
    'energy-kcal_100g': 300,
    proteins_100g: 10,
    carbohydrates_100g: 20,
    fat_100g: 20,
  },
});

/** TEST ROW: a food of our own brand list, from Open Food Facts' file or USDA's, numbers per 100 g. */
const listRow = (from: 'off' | 'usda-branded', name: string, brand: string): BrandFood => ({
  source_key: `${from}:${from === 'off' ? ++barcode : ++fdc}`,
  barcode: null,
  name,
  brand,
  category: 'Food',
  calories: 300,
  protein_g: 10,
  carbs_g: 20,
  fat_g: 20,
  saturated_fat_g: null,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  serving_description: '1 serving (30 g)',
  serving_size_grams: 30,
  source_file_date: '2026-10-29',
});

/** TEST ROW: a food a client saved, as the database holds it. */
const OWN_ROW = {
  brand_or_restaurant: null,
  category: 'generic',
  serving_description: '100 g',
  serving_size_grams: 100,
  calories: 120,
  protein_g: 5,
  carbs_g: 15,
  fat_g: 4,
  tags: [],
  search_aliases: [],
  image_url: null,
  nutrient_basis: 'PER_100G',
  word_match: 0,
};

const LATE_MS = 2000;
/**
 * Open Food Facts answers after LATE_MS: with rows, with a refusal (a status), or not at all (an error). With `refusedFirst`
 * it refuses its first request at once.
 */
function setup(
  usda: Json[],
  off: Json[] | number | Error,
  late = LATE_MS,
  refusedFirst = false,
  own: string[] = [],
  usdaLate = 0,
  plain: object | null = null,
  list: { [typed: string]: BrandFood[] } = {},
  catalog: object[] = [],
) {
  const asked = { usda: [] as string[], off: [] as string[], database: 0 };
  let answered = 0;
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    if (url.hostname === 'api.nal.usda.gov') {
      asked.usda.push(url.searchParams.get('query') ?? '');
      if (usdaLate) await new Promise((resolve) => setTimeout(resolve, usdaLate));
      return new Response(JSON.stringify({ foods: usda }));
    }
    asked.off.push(url.searchParams.get('search_terms') ?? '');
    if (refusedFirst && asked.off.length === 1) return new Response('', { status: 503 });
    await new Promise((resolve) => setTimeout(resolve, late));
    answered++;
    if (off instanceof Error) throw off;
    if (typeof off === 'number') return new Response('<!DOCTYPE html>', { status: off });
    return new Response(JSON.stringify({ products: off }));
  });
  const none = { $queryRaw: async () => [], $executeRawUnsafe: async () => 0 };
  // The caller's own foods, and ours for the typed words; every other question to the database finds nothing.
  const $queryRaw = async (strings: TemplateStringsArray, ...values: unknown[]) => {
    asked.database++;
    const question = Prisma.sql(strings, ...values);
    if (!question.values.includes(MEMBER))
      return question.sql.includes('AS word_match') ? catalog : [];
    return own.map((name) => ({ ...OWN_ROW, id: name, name }));
  };
  const prisma = {
    ...none,
    $queryRaw,
    // The brand list is read with the typed words as its first value, each with "&" between them.
    $transaction: async (run: (tx: object) => unknown) =>
      run({
        ...none,
        $queryRaw: async (_: TemplateStringsArray, sql: Prisma.Sql) => {
          const words = String(sql.values[0]).replace(/ & /g, ' ').replace(':*', '');
          return list[words] ?? [];
        },
      }),
    foodItem: { findMany: async () => release, findFirst: async () => plain },
  };
  const service = new FoodService(stub<PrismaService>(prisma));
  const search = async (q: string) => {
    const from = Date.now();
    const answer = stub<FoodSearchResponse>(await service.search(q, 25, MEMBER));
    // Whether it came before Open Food Facts answered: a slow machine makes the time no measure.
    const early = answered === 0;
    return { names: answer.results.map((r) => r.name), ms: Date.now() - from, early, answer };
  };
  return { asked, search };
}
const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

const env = process.env.USDA_API_KEY;
const unhandled: unknown[] = [];
const note = (why: unknown) => unhandled.push(why);
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
  unhandled.length = 0;
  process.on('unhandledRejection', note);
});
afterEach(() => {
  process.off('unhandledRejection', note);
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('FOOD-SPEED-BE: the typed food is at hand and Open Food Facts is late', () => {
  it.each([
    ['whole milk', 'Milk, whole, 3.25% fat', undefined],
    ['silk oat milk', 'OAT MILK', 'Silk'],
  ])('"%s" is answered before it, and is whole at the next search', async (typed, name, brand) => {
    const s = setup([usdaRow(name, brand)], [offRow('Another One', 'Silk')]);
    const first = await s.search(typed);
    expect([first.names, first.early]).toEqual([[readableName(name)], true]);
    await pause(LATE_MS);
    const next = await s.search(typed);
    expect(next.names).toEqual([readableName(name), 'Another One']);
    expect(s.asked.off).toEqual([typed]);
  });

  it('an answer in time is waited for', async () => {
    const s = setup([usdaRow('Milk, whole, 3.25% fat')], [offRow('Another One', 'Silk')], 200);
    expect((await s.search('whole milk')).names).toEqual(['Milk, whole, 3.25% fat', 'Another One']);
  });

  it.each([
    ['a refusal', 503],
    ['an error', new Error('connection lost')],
  ])(
    '%s that comes late harms nobody, is not kept, and the next search asks again',
    async (_what, off) => {
      const s = setup([usdaRow('Milk, whole, 3.25% fat')], off);
      const first = await s.search('whole milk');
      expect([first.names, first.early]).toEqual([['Milk, whole, 3.25% fat'], true]);
      await pause(2 * LATE_MS + 800);
      expect(unhandled).toEqual([]);
      const asked = s.asked.off.length;
      expect((await s.search('whole milk')).names).toEqual(['Milk, whole, 3.25% fat']);
      expect(s.asked.off.length).toBeGreaterThan(asked);
    },
  );
});

describe('FOOD-SPEED-BE: Open Food Facts refuses for the moment', () => {
  it('a row holds every typed word: there is no second try, and the next search asks again', async () => {
    const s = setup([usdaRow('OAT MILK CREAMER', 'Silk')], [offRow('Skyr', 'Silk')], LATE_MS, true);
    const first = await s.search('silk oat milk');
    expect([first.names, first.early]).toEqual([['Oat Milk Creamer'], true]);
    await pause(700);
    expect(s.asked.off).toHaveLength(1);
    expect((await s.search('silk oat milk')).names.sort()).toEqual(['Oat Milk Creamer', 'Skyr']);
    expect(s.asked.off).toHaveLength(2);
  });

  it('the typed food was at hand before it refused: there is no second try either', async () => {
    const s = setup([usdaRow('OAT MILK', 'Silk')], 503, 900);
    const first = await s.search('silk oat milk');
    expect([first.names, first.early]).toEqual([['Oat Milk'], true]);
    await pause(1600);
    expect(s.asked.off).toHaveLength(1);
  });

  it('no row holds every typed word: its second try is waited for', async () => {
    const s = setup([usdaRow('OAT DRINK', 'Silk')], [offRow('Skyr', 'Siggis')], LATE_MS, true);
    const { names, ms } = await s.search('siggis skyr');
    expect([names[0], ms >= LATE_MS]).toEqual(['Skyr', true]);
  });

  it('a word that may be a mistake: a row that holds it as typed is enough', async () => {
    const s = setup([usdaRow('COTTAGE CHESE', 'Dairy Farm')], [], LATE_MS, true);
    const { names, early, answer } = await s.search('cottage chese');
    expect([names, early, answer.corrected_query]).toEqual([['Cottage Chese'], true, undefined]);
  });

  it('a word that may be a mistake: a row that holds it corrected is not', async () => {
    const s = setup([usdaRow('Cheese, cottage')], [], LATE_MS, true);
    const { ms, answer } = await s.search('cottage chese');
    expect([answer.corrected_query, ms >= LATE_MS]).toEqual(['cottage cheese', true]);
  });
});

describe('FOOD-SPEED-BE: without the typed food at hand the search waits as before', () => {
  it.each([
    ['no row', 'siggis skyr', [], ['Skyr']],
    [
      'another food of the brand',
      'silk oat milk',
      [usdaRow('OAT MILK CREAMER', 'Silk')],
      ['Skyr', 'OAT MILK CREAMER'],
    ],
    [
      'a dish made with it',
      'whole milk',
      [usdaRow('Pudding, made with whole milk')],
      ['Pudding, made with whole milk', 'Skyr'],
    ],
    [
      'the food of another brand',
      'silk oat milk',
      [usdaRow('OAT MILK', 'Planet Oat')],
      ['OAT MILK', 'Skyr'],
    ],
    ['a row of 0 kcal', 'silk oat milk', [usdaRow('OAT MILK', 'Silk', 0)], ['OAT MILK', 'Skyr']],
    // Found by an audit: the words of a maker's name are not the typed ones.
    [
      'a maker whose name holds the typed words and more',
      'best foods mayo',
      [usdaRow('CAJUN MAYO', 'Best Stop Cajun Food')],
      ['CAJUN MAYO', 'Skyr'],
    ],
    [
      'the brand of another company',
      'premier protein chocolate shake',
      [usdaRow('CHOCOLATE PROTEIN SHAKE', 'PowerBar, Premier Nutrition Corporation')],
      ['CHOCOLATE PROTEIN SHAKE', 'Skyr'],
    ],
  ])('%s: "%s"', async (_what, typed, usda, names) => {
    const s = setup(usda, [offRow('Skyr', 'Siggis')]);
    const { names: found, ms } = await s.search(typed);
    expect([[...found].sort(), ms >= LATE_MS - 50]).toEqual([names.map(readableName).sort(), true]);
  });

  it('a misspelled word: the rows of Open Food Facts say first which word is a brand', async () => {
    const s = setup([usdaRow('Cheese, cottage')], []);
    const { answer, ms } = await s.search('cottage chese');
    expect([answer.corrected_query, ms >= LATE_MS - 50]).toEqual(['cottage cheese', true]);
  });
});

describe('FOOD-SPEED-BE: the longest wait for the outside services, by a clock of its own', () => {
  beforeEach(() => jest.useFakeTimers());
  afterEach(() => jest.useRealTimers());

  /** The answer, and after how many milliseconds it came. */
  async function timed<T>(asked: Promise<T>) {
    let ms = 0;
    let answer: T | undefined;
    void asked.then((a) => (answer = a));
    for (; answer === undefined && ms < 30_000; ms += 50) await jest.advanceTimersByTimeAsync(50);
    return { answer, ms };
  }
  /** The full answer is there for the next search, and nothing was asked twice for it. */
  async function isKept(s: ReturnType<typeof setup>, typed: string) {
    await jest.advanceTimersByTimeAsync(20_000);
    const [requests, questions] = [s.asked.usda.length + s.asked.off.length, s.asked.database];
    const next = await timed(s.search(typed));
    expect(next.answer?.names).toContain('Skyr');
    expect(next.ms).toBeLessThanOrEqual(100);
    expect(s.asked.usda.length + s.asked.off.length).toBe(requests);
    expect(new Set(s.asked.usda).size).toBe(s.asked.usda.length);
    expect(s.asked.database - questions).toBe(1);
  }

  // Asked on 2026-12-30: rows after 2.6 to 9.4 s, every second request refused at first.
  const cheese = usdaRow('Cheese, cottage');
  it.each([
    ['a misspelled word', 'cottage chese', cheese, 9000, false],
    ['the same, refused at first', 'cottage chese', cheese, 3700, true],
    ['the same, its first rows in time', 'cottage chese', cheese, 3000, false],
  ])(
    'four seconds when the typed food is at hand: %s, "%s"',
    async (_what, typed, row, late, refusedFirst) => {
      const s = setup([row], [offRow('Skyr', 'Siggis')], late, refusedFirst);
      const { answer, ms } = await timed(s.search(typed));
      expect(answer?.names[0]).toBe(row.description);
      expect(ms).toBeLessThanOrEqual(4100);
      await isKept(s, typed);
    },
  );

  // Found by an audit: "cliff bar" and "chirp chips" are only at Open Food Facts, and the page said that nothing was found;
  // "great value honey" began with a ham, "members mark blueberries" with a coffee cake that holds every typed word. A word
  // that may be a mistake is asked as typed, then corrected, as before.
  const drink = usdaRow('OAT DRINK', 'Silk');
  const creamer = usdaRow('OAT MILK CREAMER', 'Silk');
  const both = ['OAT MILK CREAMER', 'Skyr'];
  it.each([
    [
      'another food of the brand',
      'silk oat milk',
      [drink],
      5000,
      false,
      ['OAT DRINK', 'Skyr'],
      5000,
    ],
    [
      'the same, refused at first',
      'silk oat milk',
      [drink],
      3700,
      true,
      ['OAT DRINK', 'Skyr'],
      4200,
    ],
    ['the same, much later', 'silk oat milk', [drink], 9000, false, ['OAT DRINK', 'Skyr'], 9000],
    ['a row that holds every typed word', 'silk oat milk', [creamer], 9000, false, both, 9000],
    ['no row at all', 'siggis skyr', [], 9000, false, ['Skyr'], 9000],
    ['no row at all, refused at first', 'siggis skyr', [], 8000, true, ['Skyr'], 8500],
    [
      'no row at all for a word that may be a mistake',
      'cliff skyr',
      [],
      5700,
      false,
      ['Skyr'],
      11400,
    ],
  ])(
    'the typed food is not at hand: the search waits until it is there: %s, "%s"',
    async (_what, typed, usda, late, refusedFirst, names, after) => {
      const s = setup(usda, [offRow('Skyr', 'Siggis')], late, refusedFirst);
      const { answer, ms } = await timed(s.search(typed));
      expect([...(answer?.names ?? ['none'])].sort()).toEqual(names.map(readableName));
      expect([ms >= after - 50, ms <= after + 100]).toEqual([true, true]);
      await isKept(s, typed);
    },
  );

  it('nothing to show and the services give up: only then is the answer empty', async () => {
    const s = setup([], new Error('socket hang up'), 9000);
    const { answer, ms } = await timed(s.search('siggis skyr'));
    expect([answer?.names, ms >= 8950]).toEqual([[], true]);
  });

  it.each([
    ['their own food after four seconds', 'oat latte', ['Oat latte'], ['Oat latte'], 4000],
    ['nothing until they answer', 'oat latte', [], ['Cheese, cottage', 'Skyr'], 9000],
  ])('USDA is late as well: %s', async (_what, typed, own, names, after) => {
    const s = setup([cheese], [offRow('Skyr', 'Siggis')], 9000, false, own, 9000);
    const { answer, ms } = await timed(s.search(typed));
    expect([...(answer?.names ?? ['none'])].sort()).toEqual(names.map(readableName));
    expect([ms >= after - 50, ms <= after + 100]).toEqual([true, true]);
    await isKept(s, typed);
  });

  it('a misspelled word is corrected in the early answer too', async () => {
    const s = setup([cheese], [], 9000);
    const { answer } = await timed(s.search('cottage chese'));
    expect([answer?.answer.did_you_mean, answer?.answer.corrected_query]).toEqual([
      true,
      'cottage cheese',
    ]);
  });

  it('a corrected word whose food is not at hand waits as well', async () => {
    const s = setup([usdaRow('Puffs, made with cottage cheese')], [offRow('Skyr', 'Dairy')], 3000);
    const { answer, ms } = await timed(s.search('cottage chese'));
    expect([answer?.answer.corrected_query, ms >= 5950]).toEqual(['cottage cheese', true]);
  });

  // FOOD-PLAIN-WORDS-BE: its row stands first in every answer (plain-foods.ts), whatever the services say.
  const RICE = {
    ...{ ...OWN_ROW, id: 'rice', name: 'Rice, white, cooked', created_by_user_id: null },
    tags: ['usda:168878', 'basic-food'],
  };
  it.each([
    ['rice', 'typed in one word'],
    ['2 cups of rice', 'typed with an amount'],
  ])('a plain everyday food is at hand after the short wait: "%s", %s', async (typed) => {
    const s = setup([], [offRow('Skyr', 'Siggis')], 9000, false, [], 0, RICE);
    const { answer, ms } = await timed(s.search(typed));
    expect(answer?.names).toEqual(['Rice, white, cooked']);
    expect(ms).toBeLessThanOrEqual(700);
  });

  it("the client's own food typed by its name is there at once, and first", async () => {
    const s = setup([drink], [offRow('Skyr', 'Siggis')], 9000, false, ['Oat latte']);
    const { answer, ms } = await timed(s.search('oat latte'));
    expect(answer?.names).toEqual(['Oat latte', 'Oat Drink']);
    expect(ms).toBeLessThanOrEqual(700);
  });

  describe('FOOD-FAST-BE: with rows of our own brand list', () => {
    const SKYR = [offRow('Skyr', 'Siggis')];
    const ours = listRow('off', 'Oat Milk Creamer', 'Silk');
    const broken = { ...ours, calories: 9000 };
    const cottage = listRow('usda-branded', 'COTTAGE CHEESE', 'Dairy Farm');
    /** Open Food Facts answers after nine seconds, USDA after `usdaLate`. */
    const withList = (usda: Json[], usdaLate: number, list: { [typed: string]: BrandFood[] }) =>
      setup(usda, SKYR, 9000, false, [], usdaLate, null, list);

    it('a first row that holds every typed word goes out at once, whatever the services do', async () => {
      const s = withList([drink], 8000, { 'silk oat milk': [ours] });
      const { answer, ms } = await timed(s.search('silk oat milk'));
      expect(answer?.names).toEqual(['Oat Milk Creamer']);
      expect(ms).toBeLessThanOrEqual(100);
      await isKept(s, 'silk oat milk');
    });

    it('a plant milk is found by the name on its label, a beverage', async () => {
      const row = listRow('off', 'Almond Non-Dairy Beverage', 'Silk');
      const s = withList([drink], 8000, { 'silk almond beverage': [row] });
      const { answer, ms } = await timed(s.search('silk almond milk'));
      expect([answer?.names, ms <= 100]).toEqual([['Almond Non-Dairy Beverage'], true]);
    });

    it.each([
      ['as it is typed', 'cottage chese', 300],
      ['as it is corrected', 'cottage cheese', 300],
      ['as it is corrected, and USDA is slow', 'cottage cheese', 1500],
    ])(
      'a misspelled word is corrected as soon as USDA has answered: the list knows it %s',
      async (_what, known, usdaLate) => {
        const s = withList([cheese], usdaLate, { [known]: [cottage] });
        const { answer, ms } = await timed(s.search('cottage chese'));
        expect(answer?.answer.corrected_query).toBe('cottage cheese');
        expect([ms >= usdaLate, ms <= usdaLate + 100]).toEqual([true, true]);
        await isKept(s, 'cottage chese');
      },
    );

    it("the list's rows of Open Food Facts' file stand where its own would: a misspelled word", async () => {
      const row = { ...listRow('off', 'Greek Yogurt', 'Chobani'), serving_size_grams: 100 };
      const list = { 'chobani greek yogurt': [{ ...row, serving_description: '100\u00a0g' }] };
      const s = withList([usdaRow('GREEK YOGURT, VANILLA', 'Chobani, Inc.')], 0, list);
      const { answer } = await timed(s.search('chobani greek yogrt'));
      expect(answer?.names).toEqual(['Greek Yogurt', 'Greek Yogurt, Vanilla']);
    });

    // Names, brands and numbers as the catalog and the two files have them.
    const held = (usda: number, name: string, kcal: number, serving: string, grams: number) => ({
      ...{ ...OWN_ROW, id: `00000000-0000-0000-0000-${usda}000000`, name, calories: kcal },
      ...{ protein_g: 0, carbs_g: kcal / 10, fat_g: kcal / 15 },
      ...{ serving_description: serving, serving_size_grams: grams },
      tags: [`usda:${usda}`, 'basic-food'],
    });
    const named = (
      from: 'off' | 'usda-branded',
      name: string,
      brand: string,
      kcal: number,
      serving = '100 g',
      grams = 100,
    ) => ({
      ...{ ...listRow(from, name, brand), category: 'Water', calories: kcal },
      ...{ protein_g: 0, carbs_g: kcal / 10, fat_g: kcal / 15 },
      ...{ serving_description: serving, serving_size_grams: grams },
    });
    const SAUCE = held(171827, "Sauce, barbecue, SWEET BABY RAY'S, original", 192, '1 tbsp', 18);
    const WATER = 'Beverages, The COCA-COLA company, DASANI, water, bottled, non-carbonated';
    const DRINK = 'Fluid replacement, electrolyte solution (include PEDIALYTE)';
    const SESAME = 'Seeds, sesame butter, tahini, from roasted and toasted kernels';
    const DIP = held(171834, "Dip, FRITO'S, bean, original flavor", 119, '2 tbsp', 36);
    it.each([
      [
        "another company's food",
        'sweet baby rays',
        SAUCE,
        [named('off', "Sweet Baby Ray's Beef Jerky", 'Bridgford', 321)],
        192,
      ],
      [
        'a row of no brand that the others do not bear out',
        'dasani',
        held(175104, WATER, 0, '1 fl oz', 29.6),
        [
          named('off', 'DASANI', '', 200),
          named('usda-branded', 'DASANI, PURIFIED WATER', 'Coca-Cola USA Operations', 0),
          named('off', 'Dasani purified water', 'Coca-Cola', 0),
        ],
        0,
      ],
      [
        "the brand's powder, where most rows are its drink",
        'pedialyte',
        held(169883, DRINK, 10, '1 fl oz', 31.2),
        [
          named('off', 'Pedialyte', 'Abbott', 294, '1 Packet (17 g)', 17),
          named('usda-branded', 'PEDIALYTE GRAPE 1/33.8 FL OZ (1L) BOTTLE', 'Abbott Nutrition', 12),
          named('usda-branded', 'PEDIALYTE UNFLAVORED 1 LITER BOTTLE', 'Abbott Nutrition', 11),
        ],
        10,
      ],
    ])(
      "the typed brand's food of our catalog comes before %s, when Open Food Facts refuses at the next search too: %s",
      async (_what, typed, food, rows, kcal) => {
        const s = setup([], 503, 300, false, [], 600, null, { [typed]: rows }, [food]);
        const first = await timed(s.search(typed));
        await jest.advanceTimersByTimeAsync(20_000);
        const next = await timed(s.search(typed));
        expect([first, next].map(({ answer }) => answer?.answer.results[0].calories)).toEqual([
          kcal,
          kcal,
        ]);
      },
    );

    it.each([
      [
        "a dip with the brand's crisps",
        'fritos',
        DIP,
        [
          named('off', 'Fritos', '', 571),
          named('usda-branded', 'Fritos Regular 10.25z', 'Pepsico Inc.', 571),
        ],
        'Fritos',
      ],
      [
        'a food that names no brand',
        'toast with butter',
        held(170189, SESAME, 595, '1 tbsp', 15),
        [named('off', 'Toast Butter', 'Kaufland', 279)],
        'Toast Butter',
      ],
    ])(
      'the food named as it is typed comes before another one of our catalog: %s, %s',
      async (_what, typed, food, rows, name) => {
        const s = setup([], 503, 300, false, [], 600, null, { [typed]: rows }, [food]);
        const { answer } = await timed(s.search(typed));
        expect(answer?.names[0]).toBe(name);
      },
    );

    it('no row of ours can be shown: USDA is waited for, no longer', async () => {
      const s = withList([creamer], 1500, { 'silk oat milk': [broken] });
      const { answer, ms } = await timed(s.search('silk oat milk'));
      expect(answer?.names[0]).toBe('Oat Milk Creamer');
      expect([ms, ms <= 1600]).toEqual([1500, true]);
    });

    it.each([
      ['no row to show', [], ['Skyr']],
      ['another food of the brand', [drink], ['OAT DRINK', 'Skyr']],
    ])('the typed food is nowhere: the search waits as before: %s', async (_what, usda, names) => {
      const s = withList(usda, 0, { 'silk oat milk': [broken] });
      const { answer, ms } = await timed(s.search('silk oat milk'));
      expect([...(answer?.names ?? ['none'])].sort()).toEqual(names.map(readableName));
      expect(ms).toBeGreaterThanOrEqual(8950);
    });
  });
});
