/**
 * FIX-1292-1 (b#1292 fix round 1): a typed food word the search loses.
 *
 * F1 (LO B1, LS B1): a word the vocabulary does not hold but a row holds is searched as typed, never rewritten: a
 * word a catalog or USDA row the typed words find holds, or a word of the member's own foods. Only the remaining
 * words are corrected, and corrected_query is set only when corrected words were searched. An Open Food Facts name
 * is typed by the public and keeps a misspelling ("Premier protien shake"), so it never keeps one.
 * F2 (LO B2, LS B2, bar row s14): inside a typed brand's or store's rows, the food named comes before the brand's
 * other products that only start with its words; the brand's rows still come first (W2, W3).
 *
 * The vocabulary is the release catalog (prisma/data: the built-in foods and the USDA foods), as
 * test/food-search-fix-be.spec.ts builds it. Every upstream row here is a TEST ROW in the source's own answer shape
 * (never presented as recorded). Every request is answered (no rows unless a case gives some), so a case reads the
 * words each source was asked for.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodService, FoodResult, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';
import { readableName } from '../src/food/food-names';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const MEMBER = '00000000-0000-0000-0000-000000001292';
const OTHER_MEMBER = '00000000-0000-0000-0000-000000002921';
type Json = Record<string, unknown>;

let vocabulary: { name: string; brand_or_restaurant: string | null }[] | null = null;
/** Every shared row's name and brand, as the release files load them (the vocabulary the spelling fix reads). */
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

/** Macros that add up to the calories (10 g protein, 20 g carbohydrate, the rest fat), per 100 g. */
const fatFor = (kcal: number) => Math.round(((kcal - 120) / 9) * 10) / 10;

/** TEST ROW (not recorded): a USDA food in FoodData Central's search answer shape, numbers per 100 g. */
let fdc = 991290;
const usdaRow = (description: string, brandOwner: string | null, kcal = 300) => ({
  fdcId: ++fdc,
  description,
  dataType: brandOwner ? 'Branded' : 'SR Legacy',
  ...(brandOwner ? { brandOwner } : {}),
  foodCategory: 'Test category',
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: kcal },
    { nutrientName: 'Protein', unitName: 'G', value: 10 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 20 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: fatFor(kcal) },
  ],
});

/** TEST ROW (not recorded): an Open Food Facts product in its search answer shape, numbers per 100 g. */
let barcode = 9912920000000;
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

/** A member's own food, as the own-food search returns it. */
const ownFood = (name: string, owner = MEMBER): Json => ({
  id: `own-${owner.slice(-4)}`,
  name,
  brand_or_restaurant: null,
  category: 'generic',
  serving_description: '1 stick',
  serving_size_grams: 28,
  calories: 80,
  protein_g: 7,
  carbs_g: 1,
  fat_g: 6,
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  tags: [],
  search_aliases: [],
  image_url: null,
  nutrient_basis: 'PER_SERVING',
  word_match: 0,
  created_by_user_id: owner,
});

type Rows = (words: string) => Json[] | 'refused';
interface Setup {
  usda?: Rows;
  branded?: Rows;
  off?: Rows;
  own?: Json[];
}
/** The words a request asked a source for. */
const askedWords = (url: string) =>
  decodeURIComponent((url.match(/[?&](?:query|search_terms)=([^&]*)/) ?? [])[1] ?? '');

function setup(o: Setup = {}) {
  const asked = { usda: [] as string[], branded: [] as string[], off: [] as string[] };
  // The shared catalog answers nothing here; the own-food query answers that member's own foods only.
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = Prisma.sql(strings, ...values);
    return query.sql.includes('"created_by_user_id" IS NULL')
      ? []
      : (o.own ?? []).filter((row) => query.values.includes(row.created_by_user_id));
  });
  const foodItem = { findMany: jest.fn(async () => vocabularyRows()) };
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const words = askedWords(url);
    const usda = url.includes('api.nal.usda.gov');
    const kind = !usda ? 'off' : url.includes('dataType=Branded') ? 'branded' : 'usda';
    asked[kind].push(words);
    const rows = o[kind]?.(words) ?? [];
    if (rows === 'refused') return new Response('{}', { status: 503 });
    return new Response(JSON.stringify(usda ? { foods: rows } : { products: rows }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  const search = async (typed: string, member = MEMBER) =>
    stub<FoodSearchResponse>(await service.search(typed, 50, member));
  return { search, asked };
}

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('FIX-1292-1 F1: a word a row holds is searched as typed (the kept table)', () => {
  // Red at dbb9e989: each is rewritten ("spring cheese", "american", "raisin canes ...", "garden", "chops").
  it.each([
    ['string cheese', 'STRING CHEESE, MOZZARELLA', 'Test Dairy Inc.'],
    ['americano', 'CAFFE AMERICANO', 'Test Coffee Inc.'],
    ['raising canes chicken fingers', 'CHICKEN FINGERS, RAISING CANES', 'Test Foods Inc.'],
    ['gardein', 'GARDEIN SEVEN GRAIN CRISPY TENDERS', 'Gardein'],
    ['chomps', 'CHOMPS ORIGINAL BEEF STICK', 'Chomps'],
  ])(
    '"%s": both sources are asked for the typed words only and its food is first',
    async (typed, food, owner) => {
      const s = setup({ usda: (words) => (words === typed ? [usdaRow(food, owner)] : []) });
      const a = await s.search(typed);
      expect({
        corrected_query: a.corrected_query,
        did_you_mean: a.did_you_mean,
        usda: s.asked.usda,
        off: s.asked.off,
        first: a.results[0]?.name,
      }).toEqual({
        corrected_query: undefined,
        did_you_mean: false,
        usda: [typed],
        off: [typed],
        first: readableName(food),
      });
    },
  );

  // Green at dbb9e989 and after: the food bar's brand, store and chain rows (b#1293 at 955eccdf,
  // test/food-score/bar/rows.json) are never corrected, and each asks both sources for the typed words only.
  it.each([
    'fairlife protein shake',
    'fairlife nutrition plan vanilla',
    'core power chocolate',
    'core power vanilla protein shake',
    'fairlife 2% milk',
    'fairlife chocolate milk',
    'premier protein shake',
    'premier protein vanilla shake',
    'premier protein powder chocolate',
    'quest bar chocolate chip cookie dough',
    'quest cookies and cream protein bar',
    'quest birthday cake bar',
    'chobani vanilla greek yogurt',
    'premier protein chocolate shake',
    'whole foods greek yogurt',
    '365 almond milk',
    '365 cheese pizza',
    '365 hummus',
    '365 cinnamon granola',
    '365 tortilla chips',
    '365 rolled oats',
    '365 cottage cheese',
    '365 vanilla ice cream',
    'whole foods orange juice',
    '365 bean and cheese burrito',
    '365 sprouted whole wheat bread',
    'costco protein bar',
    'kirkland peanut butter',
    'kirkland croissant',
  ])('bar row "%s" is searched as typed', async (typed) => {
    const s = setup();
    const a = await s.search(typed);
    expect({ corrected_query: a.corrected_query, usda: s.asked.usda, off: s.asked.off }).toEqual({
      corrected_query: undefined,
      usda: [typed],
      off: [typed],
    });
  });

  // CHAIN-FOODS-BE: the bar's Chick-fil-A and Subway rows are not corrected either, and the chain's own menu answers them,
  // so no source is asked. FOOD-PORTION-WORDS-BE: nor are the three of McDonald's.
  it.each([
    'chick fil a sandwich',
    'chick fil a nuggets',
    'chick fil a waffle fries',
    'chick fil a spicy chicken sandwich',
    'chick fil a grilled nuggets',
    'chick fil a mac and cheese',
    'chick fil a cool wrap',
    'chick fil a hash browns',
    'chick fil a chicken biscuit',
    'chick fil a egg white grill',
    'subway turkey sub',
    'subway italian bmt',
    'subway veggie delite',
    'subway meatball marinara',
    'subway tuna sub',
    'subway steak philly',
    'subway grilled chicken sub',
    'subway roast beef sub',
    'big mac',
    'mcdonalds small fries',
    'mcdonalds 4 piece nuggets',
  ])('bar row "%s" is read as typed and answered from the menu', async (typed) => {
    const s = setup();
    const a = await s.search(typed);
    expect({ corrected_query: a.corrected_query, asked: s.asked }).toEqual({
      corrected_query: undefined,
      asked: { usda: [], branded: [], off: [] },
    });
    expect(a.results.length).toBeGreaterThan(0);
  });

  it("a word of the member's own food is kept, even when no shared row holds it", async () => {
    // Red at dbb9e989: "spring cheese" is searched and the own food falls behind "SPRING CHEESE SPREAD".
    const s = setup({
      usda: () => [
        usdaRow('SPRING CHEESE SPREAD', 'Acme Dairy'),
        usdaRow('SPRING ROLL', 'Acme Foods'),
      ],
      own: [ownFood('String cheese stick')],
    });
    const a = await s.search('string cheese');
    expect({ corrected_query: a.corrected_query, first: a.results[0]?.name }).toEqual({
      corrected_query: undefined,
      first: 'String cheese stick',
    });
  });

  it("a cached correction made for another member is not served over the member's own word", async () => {
    // Red at dbb9e989: the second member gets the first member's cached "cheddar cheese" answer. FOOD-SECOND-TRY-BE: the
    // word was "string", which is no longer corrected for anybody.
    const s = setup({
      usda: () => [
        usdaRow('CHEDDAR CHEESE SPREAD', 'Acme Dairy'),
        usdaRow('CHEDDAR DIP', 'Acme Foods'),
      ],
      own: [ownFood('Chedder cheese stick', MEMBER)],
    });
    const before = await s.search('chedder cheese', OTHER_MEMBER);
    expect(before.corrected_query).toBe('cheddar cheese');
    const a = await s.search('chedder cheese', MEMBER);
    expect({ corrected_query: a.corrected_query, first: a.results[0]?.name }).toEqual({
      corrected_query: undefined,
      first: 'Chedder cheese stick',
    });
    // The member's own answer is theirs: the shared cache still holds the shared answer for the next member.
    const after = await s.search('chedder cheese', OTHER_MEMBER);
    expect(after.corrected_query).toBe('cheddar cheese');
  });

  it('a kept word with a typed store still asks the store brand once, for the typed words', async () => {
    // Red at dbb9e989: "costco spring cheese" is searched and its Branded request asks for "spring".
    const s = setup({
      usda: (words) =>
        words === 'costco string cheese' ? [usdaRow('STRING CHEESE, MOZZARELLA', null)] : [],
      branded: () => [usdaRow('STRING CHEESE', 'Kirkland Signature')],
    });
    const a = await s.search('costco string cheese');
    expect({
      corrected_query: a.corrected_query,
      branded: s.asked.branded,
      first: [a.results[0]?.name, a.results[0]?.brand_or_restaurant],
    }).toEqual({
      corrected_query: undefined,
      branded: ['kirkland signature string cheese'],
      first: ['String Cheese', 'Kirkland Signature'],
    });
  });
});

describe('FIX-1292-1 F1: a misspelled word is still corrected (the still-fixed table)', () => {
  // Green at dbb9e989 and after. Each typed search finds an Open Food Facts product whose name holds the misspelling,
  // as the bar's saved answers do for m01 and m02; a public name never keeps it.
  it.each([
    ['protien bar', 'protein bar'],
    ['premier protien shake', 'premier protein shake'],
    ['fairlife protien shake', 'fairlife protein shake'],
    ['chobanni vanilla greek yogurt', 'chobani vanilla greek yogurt'],
    ['whole foods greek yougurt', 'whole foods greek yogurt'],
  ])('"%s" searches "%s" and names the correction', async (typed, corrected) => {
    const s = setup({
      off: (words) => (words === typed ? [offRow(`${typed} original`, 'Test Brand')] : []),
    });
    const a = await s.search(typed);
    expect({
      corrected_query: a.corrected_query,
      did_you_mean: a.did_you_mean,
      usda: s.asked.usda.includes(corrected),
      off: s.asked.off.includes(corrected),
    }).toEqual({ corrected_query: corrected, did_you_mean: true, usda: true, off: true });
  });

  // CHAIN-FOODS-BE: a misspelled dish of a chain is corrected by its menu, and no source is asked.
  it.each([
    ['subway meatbal marinara', 'subway meatball marinara'],
    ['subway itallian bmt', 'subway italian bmt'],
  ])('"%s" finds "%s" on the menu and names the correction', async (typed, corrected) => {
    const s = setup();
    const a = await s.search(typed);
    expect({ corrected_query: a.corrected_query, did_you_mean: a.did_you_mean }).toEqual({
      corrected_query: corrected,
      did_you_mean: true,
    });
    expect(s.asked).toEqual({ usda: [], branded: [], off: [] });
  });

  it('a misspelled store search asks the store brand once, for the corrected words', async () => {
    const s = setup();
    const a = await s.search('costco protien bar');
    expect({ corrected_query: a.corrected_query, branded: s.asked.branded }).toEqual({
      corrected_query: 'costco protein bar',
      branded: ['kirkland signature protein bar'],
    });
  });

  it('a corrected answer is cached only when every source answered (a refused source asks again)', async () => {
    // Red at dbb9e989: the typed words are never asked, so the corrected answer is cached and the next search asks
    // nothing.
    const s = setup({ off: (words) => (words === 'protien bar' ? 'refused' : []) });
    const first = await s.search('protien bar');
    expect(first.corrected_query).toBe('protein bar');
    const asked = s.asked.usda.length + s.asked.off.length;
    await s.search('protien bar');
    expect(s.asked.usda.length + s.asked.off.length).toBe(asked * 2);
  });
});

/** The bar's rule for row s14 (b#1293 at 955eccdf, test/food-score/bar/rows.json). */
function meetsS14(r: FoodResult | undefined): boolean {
  if (!r) return false;
  const text = `${r.name} ${r.brand_or_restaurant ?? ''}`;
  const named =
    /kirkland|costco/i.test(text) &&
    /peanut butter/i.test(text) &&
    !/cup|chocolate|pretzel|cracker|cookie|bar|powder/i.test(text);
  return named && Math.abs((Number(r.calories) * 32) / 100 - 200) <= 20;
}

describe("FIX-1292-1 F2: inside a typed brand's or store's rows the food named comes first", () => {
  const KIRKLAND = 'Kirkland Signature';
  const PEANUT_BUTTERS = () => [
    offRow('Peanut Butter Cups', KIRKLAND, 520),
    offRow('Peanut Butter Pretzels', KIRKLAND, 470),
    offRow('Organic Creamy Peanut Butter', KIRKLAND, 590),
    offRow('Peanut butter cookies', KIRKLAND, 500),
  ];

  // Red at dbb9e989 ("Peanut Butter Cups" first: brandScore 80 for a name starting with the words).
  it.each(['kirkland peanut butter', 'costco peanut butter'])(
    '"%s": the peanut butter first, the brand still ahead of an unbranded one',
    async (typed) => {
      const s = setup({
        off: (words) => (words === typed ? PEANUT_BUTTERS() : []),
        usda: (words) =>
          words === typed ? [usdaRow('Peanut butter, smooth style, without salt', null, 590)] : [],
      });
      const names = (await s.search(typed)).results.map((r) => r.name);
      expect(names[0]).toBe('Organic Creamy Peanut Butter');
      expect(names.indexOf('Peanut butter, smooth style, without salt')).toBe(4);
    },
  );

  // Red at dbb9e989 ("Croissant Chicken Salad" second).
  it('"kirkland croissant": croissants before a dish that starts with the word', async () => {
    const s = setup({
      off: () => [
        offRow('Croissant Chicken Salad', KIRKLAND, 250),
        offRow('Butter croissants', KIRKLAND, 400),
        offRow('Croissant', KIRKLAND, 410),
      ],
    });
    const names = (await s.search('kirkland croissant')).results.map((r) => r.name);
    expect(names).toEqual(['Croissant', 'Butter croissants', 'Croissant Chicken Salad']);
  });

  // Red at dbb9e989 ("Peanut Butter Cookies" first). The bar's saved Open Food Facts answer for s14 (the LO B-TEST's
  // fixture), answered for the store's search: a store search holds s14 too (trap 4).
  it('"costco peanut butter" on the bar\'s saved answer meets row s14', async () => {
    const saved: { products: Json[] } = JSON.parse(
      readFileSync(
        join(ROOT, 'test/fixtures/lo-food-search-fix-be-1/s14-off-kirkland-peanut-butter.json'),
        'utf8',
      ),
    );
    const s = setup({ off: (words) => (words === 'costco peanut butter' ? saved.products : []) });
    const first = (await s.search('costco peanut butter')).results[0];
    expect({ first: first?.name, meetsS14: meetsS14(first) }).toEqual({
      first: first?.name,
      meetsS14: true,
    });
  });
});
