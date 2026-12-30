/**
 * FOOD-SECOND-TRY-BE: Open Food Facts refuses many requests with a 503 and answers the same words half a second later, so
 * it is asked once more, never a third time. While it refuses both, a misspelled food is corrected on USDA's answer alone,
 * and a brand typed right stays as typed.
 *
 * The vocabulary is the release catalog (prisma/data), as the server ships it. Every answer of the two services is a TEST
 * ROW in the service's own answer shape. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { PrismaService } from '../src/prisma.service';
import { BRAND_WORDS, PACK_WORDS } from '../src/food/food-brand-words';
import { FoodSearchResponse, FoodService } from '../src/food/food.service';
import { buildFoodVocabulary, correctFoodQuery } from '../src/food/food-spelling';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';

const DATA = join(__dirname, '..', 'prisma', 'data');
const stub = <T>(v: unknown): T => v as T;
const MEMBER = '00000000-0000-0000-0000-0000000025d1';
type Json = Record<string, unknown>;

const release = [
  ...parseSeedFoods(readFileSync(join(DATA, 'seed-foods.json'), 'utf8')).map((f) => seedFoodRow(f)),
  ...parseUsdaFoods(readFileSync(join(DATA, 'usda-foods.jsonl.gz'))).map((f) => usdaFoodRow(f)),
].map((r) => ({ name: r.name, brand_or_restaurant: r.brand_or_restaurant ?? null }));

let fdc = 992501000;
/** TEST ROW: a USDA food as FoodData Central's search answers, numbers per 100 g (300 kcal = 4 x 10 + 4 x 20 + 9 x 20). */
const usdaRow = (description: string, dataType = 'SR Legacy', brandOwner?: string): Json => ({
  fdcId: ++fdc,
  description,
  dataType,
  ...(brandOwner ? { brandOwner } : {}),
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: 300 },
    { nutrientName: 'Protein', unitName: 'G', value: 10 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 20 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 20 },
  ],
});
let barcode = 9912501000000;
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

/** An answer's rows, or the status a service refuses with. */
type Reply = Json[] | number;

function setup(replies: { usda?: (q: string) => Reply; off: (q: string, nth: number) => Reply }) {
  const asked = { usda: [] as string[], off: [] as string[] };
  const at: number[] = [];
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = new URL(String(input));
    const usda = url.hostname === 'api.nal.usda.gov';
    const q = url.searchParams.get(usda ? 'query' : 'search_terms') ?? '';
    const list = asked[usda ? 'usda' : 'off'];
    list.push(q);
    if (!usda) at.push(Date.now());
    const reply = usda
      ? (replies.usda?.(q) ?? [])
      : replies.off(q, list.filter((asking) => asking === q).length);
    if (typeof reply === 'number') return new Response('<!DOCTYPE html>', { status: reply });
    return new Response(JSON.stringify(usda ? { foods: reply } : { products: reply }));
  });
  const none = { $queryRaw: async () => [], $executeRawUnsafe: async () => 0 };
  const prisma = {
    ...none,
    $transaction: async (run: (tx: typeof none) => unknown) => run(none),
    foodItem: { findMany: async () => release },
  };
  const service = new FoodService(stub<PrismaService>(prisma));
  const search = async (q: string) => stub<FoodSearchResponse>(await service.search(q, 25, MEMBER));
  return { asked, at, search };
}
const names = (a: FoodSearchResponse) => a.results.map((r) => r.name);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('FOOD-SECOND-TRY-BE: Open Food Facts is asked once more after a refusal', () => {
  it('refused, then answered: its foods are listed, and the answer is kept', async () => {
    const s = setup({
      off: (_q, nth) => (nth === 1 ? 503 : [offRow('Fairlife Whole Milk', 'fairlife')]),
    });
    expect(names(await s.search('fairlife whole milk'))).toEqual(['Fairlife Whole Milk']);
    expect(s.asked.off).toHaveLength(2);
    expect(s.at[1] - s.at[0]).toBeGreaterThanOrEqual(400);
    expect(names(await s.search('fairlife whole milk'))).toEqual(['Fairlife Whole Milk']);
    expect(s.asked.off).toHaveLength(2);
  });

  it("refused twice: never a third time, USDA's foods are listed, and the next search asks again", async () => {
    const s = setup({ usda: () => [usdaRow('Milk, buttermilk')], off: () => 503 });
    expect(names(await s.search('whole milk'))).toEqual(['Milk, buttermilk']);
    expect(s.asked.off).toEqual(['whole milk', 'whole milk']);
    await s.search('whole milk');
    expect(s.asked.off).toHaveLength(4);
  });

  it('a row of USDA holds every typed word: nobody waits for a second try', async () => {
    const s = setup({ usda: () => [usdaRow('Milk, whole, 3.25% fat')], off: () => 503 });
    expect(names(await s.search('whole milk'))).toEqual(['Milk, whole, 3.25% fat']);
    // FOOD-SPEED-BE: it is asked all the same, for the next search.
    expect(s.asked.off).toEqual(['whole milk']);
    await new Promise((resolve) => setTimeout(resolve, 700));
    expect(s.asked.off).toEqual(['whole milk', 'whole milk']);
  });

  it.each([429, 404])('a %s is no refusal for a moment: asked once', async (status) => {
    const s = setup({ usda: () => [usdaRow('Milk, whole, 3.25% fat')], off: () => status });
    expect(names(await s.search('whole milk'))).toEqual(['Milk, whole, 3.25% fat']);
    expect(s.asked.off).toHaveLength(1);
  });

  it('an answer without a food is an answer: asked once', async () => {
    const s = setup({ off: () => [] });
    await s.search('whole milk');
    expect(s.asked.off).toHaveLength(1);
  });
});

describe('FOOD-SECOND-TRY-BE: a misspelled food while Open Food Facts refuses', () => {
  it.each([
    ['sausge', 'sausage'],
    ['chiken breast', 'chicken breast'],
    ['strawberies', 'strawberries'],
    ['brocoli', 'broccoli'],
  ])('"%s" is searched as "%s", on USDA\'s answer alone', async (typed, meant) => {
    const s = setup({
      usda: (q) => (q === meant ? [usdaRow(`${meant}, raw`)] : []),
      off: () => 503,
    });
    const a = await s.search(typed);
    expect(a).toMatchObject({ did_you_mean: true, corrected_query: meant });
    expect(names(a)).toEqual([`${meant}, raw`]);
    // Refused twice for the typed words, it is asked for the corrected ones once.
    expect(s.asked.off).toEqual([typed, typed, meant]);
  });

  it.each([
    'market pantry peanut butter',
    'gardein chicken',
    'farmer focus chicken',
    'hotel chocolat',
    'better than bouillon',
    'russell stover',
    'cinnabon',
  ])('"%s" is a brand typed right: as typed, and no other words are asked for', async (typed) => {
    const s = setup({ usda: () => [usdaRow('Peanut butter')], off: () => 503 });
    const a = await s.search(typed);
    expect(a).toMatchObject({ did_you_mean: false });
    expect(a.corrected_query).toBeUndefined();
    const first = typed.split(' ')[0];
    expect([...s.asked.usda, ...s.asked.off].filter((q) => !q.startsWith(first))).toEqual([]);
  });

  it('USDA refuses as well: nothing shows a word is real, so nothing is corrected', async () => {
    const s = setup({ usda: () => 503, off: () => 503 });
    expect((await s.search('sausge')).did_you_mean).toBe(false);
  });

  it.each(['wegmans string cheese', 'market pantry tuna'])(
    '"%s" is as many packs write it: as typed, also while Open Food Facts answers',
    async (typed) => {
      const s = setup({ off: () => [] });
      expect(await s.search(typed)).toMatchObject({ did_you_mean: false });
      expect(s.asked.off).toEqual([typed]);
    },
  );

  it('while Open Food Facts answers, its rows decide about a brand as before: "yoghurt" is "yogurt"', async () => {
    const s = setup({ off: () => [] });
    expect(await s.search('yoghurt')).toMatchObject({ corrected_query: 'yogurt' });
  });

  it.each([
    ['turky sandwich', 'turkey sandwich'],
    ['365 cottage chese', '365 cottage cheese'],
    ['wafle', 'waffle'],
    ['almon milk', 'almond milk'],
    ['peper', 'pepper'],
    ['milkk', 'milk'],
    ['kirkand peanut butter', 'kirkland peanut butter'],
  ])('a short word that lost a letter, or a store\'s: "%s" is "%s"', async (typed, meant) => {
    const s = setup({ off: () => [] });
    expect(await s.search(typed)).toMatchObject({ did_you_mean: true, corrected_query: meant });
  });

  it.each(['blueb', 'pinea', 'meatb', 'strawb'])(
    'a word on the way to a known one is not cut shorter: "%s"',
    async (typed) => {
      const s = setup({ usda: () => [usdaRow('Peanut butter')], off: () => 503 });
      expect(await s.search(typed)).toMatchObject({ did_you_mean: false });
    },
  );

  it.each([
    ['chickn', 'chicken'],
    ['bannana', 'banana'],
    ['cheesse', 'cheese'],
  ])('"%s" is no start of a known word: "%s"', async (typed, meant) => {
    const s = setup({ off: () => [] });
    expect(await s.search(typed)).toMatchObject({ corrected_query: meant });
  });

  it.each([
    'iced latte',
    'poke bowl',
    'boba tea',
    'garlic naan',
    'huel',
    'eggo waffles',
    'oikos',
    'goya beans',
    'quest bar',
    'king arthur flour',
    'fleet farm',
    'wilde',
  ])('a short word that is one: "%s" stays as typed', async (typed) => {
    const s = setup({ usda: () => [usdaRow('Peanut butter')], off: () => 503 });
    expect(await s.search(typed)).toMatchObject({ did_you_mean: false });
  });

  it('the counted words are ones the shipped catalog would change, and no other', () => {
    const vocabulary = buildFoodVocabulary(release);
    const fixed = (w: string, offRefused = false) =>
      correctFoodQuery(w, vocabulary, [], { offRefused });
    // "wilde" is counted and kept in every state (KEPT_BRANDS).
    const brands = [...BRAND_WORDS].filter((w) => !PACK_WORDS.has(w) && w !== 'wilde');
    expect([PACK_WORDS.size > 40, brands.length > 150]).toEqual([true, true]);
    expect(brands.filter((w) => fixed(w) === null)).toEqual([]);
    expect([...PACK_WORDS].filter((w) => fixed(w) !== null)).toEqual([]);
    expect(brands.filter((w) => fixed(w, true) !== null)).toEqual([]);
    // Written by many packs, but not by 20 brands: still misspelled.
    expect(['chesse', 'bluberry', 'choclate'].map((w) => fixed(w, true))).toEqual([
      'cheese',
      'blueberry',
      'chocolate',
    ]);
  });
});
