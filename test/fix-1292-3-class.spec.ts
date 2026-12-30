/**
 * FIX-1292-3 (b#1292 fix round 3; LS-1292-3 B1 and B2, LO-1292-3 B1; OR-1217-4): the class's other paths, beside the
 * four B-TEST files merged in this round.
 *
 * The class: a typed word is decided by rows the public typed. A misspelling such a row holds was kept (door 1, a USDA
 * row of the typed answer; door 2, the brands of two Open Food Facts rows; door 3, a stored shared row, counted by the
 * daily vocabulary read), and a word typed right that no answered row holds was rewritten while Open Food Facts refused.
 * The rule: a word two neighbouring letters away from a word the vocabulary holds at least ten times as often
 * ("protien", "protein") is corrected whichever public row holds it; only the member's own foods and curated rows (a
 * release row, a USDA SR Legacy or Foundation row: basic_food) keep it. Any other correction is made only when no
 * answered row holds the word, the word is not counted, and Open Food Facts answered the typed words.
 *
 * The vocabulary is the release catalog (prisma/data), as the B-TEST files build it, plus the stored shared rows a case
 * names. Every upstream row is a TEST ROW in the source's own answer shape, except the answers read from
 * test/fixtures/ls-1292-3/fairlife-protien-shake.json (recorded 2026-12-17). No live call, no real key.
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
const MEMBER = '00000000-0000-0000-0000-000000012933';
const OTHER = '00000000-0000-0000-0000-000000012934';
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

const recorded: {
  typed: string;
  corrected: string;
  usda: { foods: Json[] };
  off: { products: Json[] };
  off_corrected: { products: Json[] };
} = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'ls-1292-3', 'fairlife-protien-shake.json'), 'utf8'),
);

const fatFor = (kcal: number) => Math.round(((kcal - 120) / 9) * 10) / 10;
let fdc = 992933000;
/** TEST ROW: a USDA food in FoodData Central's search answer shape, numbers per 100 g. */
const usdaRow = (description: string, dataType = 'Branded', brandOwner?: string) => ({
  fdcId: ++fdc,
  description,
  dataType,
  ...(brandOwner ? { brandOwner } : {}),
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: 300 },
    { nutrientName: 'Protein', unitName: 'G', value: 10 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 20 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: fatFor(300) },
  ],
});
let barcode = 9912933000000;
/** TEST ROW: an Open Food Facts product in its search answer shape, numbers per 100 g. */
const offRow = (name: string, brands: string) => ({
  code: String(++barcode),
  product_name: name,
  brands,
  nutriments: {
    'energy-kcal_100g': 300,
    proteins_100g: 10,
    carbohydrates_100g: 20,
    fat_100g: fatFor(300),
  },
});
/** TEST ROW: a stored food as searchCatalog and the own-food query return it; `tags` says what it is. */
const storedRow = (
  id: string,
  name: string,
  brand: string | null,
  tags: string[],
  owner: string | null = null,
) => ({
  id,
  name,
  brand_or_restaurant: brand,
  category: 'generic',
  serving_description: '100g',
  serving_size_grams: 100,
  calories: 300,
  protein_g: 10,
  carbs_g: 20,
  fat_g: fatFor(300),
  fiber_g: null,
  sugar_g: null,
  sodium_mg: null,
  tags,
  search_aliases: [],
  image_url: null,
  nutrient_basis: 'PER_100G',
  word_match: 0,
  created_by_user_id: owner,
});

const REFUSED = () =>
  new Response('<!DOCTYPE html><title>Page accessible to users</title>', { status: 503 });
const RATE_LIMITED = () => new Response('{"error":{"code":"OVER_RATE_LIMIT"}}', { status: 429 });

type Kind = 'usda' | 'branded' | 'off';
/** Rows answer 200; a Response is sent as it is. */
type Reply = Json[] | Response;
interface Setup {
  /** Stored shared rows the daily vocabulary read counts beside the release catalog (door 3). */
  stored?: Row[];
  /** What the shared catalog query returns (stored rows; tags say release or import). */
  catalog?: ReturnType<typeof storedRow>[];
  /** The member's own foods. */
  own?: ReturnType<typeof storedRow>[];
  usda?: (words: string) => Reply;
  branded?: (words: string) => Reply;
  off?: (words: string) => Reply;
}

function setup(o: Setup = {}) {
  const asked: Record<Kind, string[]> = { usda: [], branded: [], off: [] };
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const query = Prisma.sql(strings, ...values);
    return query.sql.includes('"created_by_user_id" IS NULL')
      ? (o.catalog ?? [])
      : (o.own ?? []).filter((row) => query.values.includes(row.created_by_user_id));
  });
  const vocabulary = [...releaseRows(), ...(o.stored ?? [])];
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
    const reply = o[kind]?.(words) ?? [];
    if (reply instanceof Response) return reply;
    return new Response(JSON.stringify(usda ? { foods: reply } : { products: reply }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  const search = async (typed: string, member = MEMBER) =>
    stub<FoodSearchResponse>(await service.search(typed, 50, member));
  const all = () => [...asked.usda, ...asked.branded, ...asked.off];
  return { search, asked, all };
}

const named = (a: FoodSearchResponse) => ({
  corrected_query: a.corrected_query,
  did_you_mean: a.did_you_mean,
});
const asTyped = { corrected_query: undefined, did_you_mean: false };
const correctedTo = (words: string) => ({ corrected_query: words, did_you_mean: true });
const isFairlife = (r: FoodResult) =>
  /fairlife/i.test(r.brand_or_restaurant ?? '') || /fairlife/i.test(r.name);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

// Door 1 (LS-1292-3 B1 member 1): red at 455a52fe, where a USDA row of the typed answer keeps every word it holds.
describe('FIX-1292-3 door 1: a USDA Branded row of the typed answer holding a swap misspelling keeps nothing', () => {
  it.each<[string, string, Json[], 'answering' | 'refused', string]>([
    [
      'his words, one Branded row "PROTIEN SNACK"',
      'Fairlife protien shake',
      [usdaRow('PROTIEN SNACK', 'Branded', 'Protos, Inc.')],
      'answering',
      'fairlife protein shake',
    ],
    [
      '"protien bar", a Branded row "PROTIEN BAR, CHOCOLATE"',
      'protien bar',
      [usdaRow('PROTIEN BAR, CHOCOLATE', 'Branded', 'Test Foods')],
      'answering',
      'protein bar',
    ],
    [
      '"protien bar", the same row, Open Food Facts refused',
      'protien bar',
      [usdaRow('PROTIEN BAR, CHOCOLATE', 'Branded', 'Test Foods')],
      'refused',
      'protein bar',
    ],
  ])('%s: corrected', async (_case, typed, usdaTyped, off, corrected) => {
    const s = setup({
      usda: (words) => (words === typed ? usdaTyped : []),
      off: (words) => (off === 'refused' && words === typed ? REFUSED() : []),
    });
    const a = await s.search(typed);
    expect(named(a)).toEqual(correctedTo(corrected));
    expect(s.asked.usda).toEqual([typed, corrected]);
  });
});

// Door 2 (LS-1292-3 B1 member 2): red at 455a52fe, where the brands of two Open Food Facts rows keep every word.
describe('FIX-1292-3 door 2: the brands of two Open Food Facts rows holding a swap misspelling keep nothing', () => {
  it('his words, two brands holding "protien": corrected', async () => {
    const typed = 'Fairlife protien shake';
    const s = setup({
      off: (words) =>
        words === typed
          ? [
              offRow('Protien shake vanilla', 'Simply Protien'),
              offRow('High protien shake', 'Think! High Protien'),
            ]
          : [],
    });
    expect(named(await s.search(typed))).toEqual(correctedTo('fairlife protein shake'));
  });

  it('the other side: a word no swap fixes that two brands hold is kept ("gardein chicken", Gardein)', async () => {
    const typed = 'gardein chicken';
    const s = setup({
      off: (words) =>
        words === typed
          ? [offRow("Chick'n strips", 'Gardein'), offRow('Seven grain crispy tenders', 'Gardein')]
          : [],
    });
    expect(named(await s.search(typed))).toEqual(asTyped);
  });
});

// Door 3 (LS-1292-3 B1, the third door): red at 455a52fe, where a counted word is never corrected and :802 never runs
// the corrected path. Two stored shared rows make "protien" a counted word (2) at the next daily read.
describe('FIX-1292-3 door 3: a stored shared row holding a swap misspelling keeps nothing', () => {
  it('his words, the stored rows "Core Power High Protien Milkshake" [fairlife] and "PROTIEN SNACK": corrected, a fairlife shake first', async () => {
    const s = setup({
      stored: [
        { name: 'Core Power High Protien Milkshake', brand_or_restaurant: 'fairlife' },
        { name: 'PROTIEN SNACK', brand_or_restaurant: 'Protos, Inc.' },
      ],
      off: (words) =>
        words === recorded.typed
          ? recorded.off.products
          : words === recorded.corrected
            ? recorded.off_corrected.products
            : [],
    });
    const a = await s.search(recorded.typed);
    expect(named(a)).toEqual(correctedTo(recorded.corrected));
    expect(isFairlife(a.results[0]) && /shake/i.test(a.results[0].name)).toBe(true);
  });
});

// The catalog (this round's choice, m8): a stored import the catalog finds is a row the public typed and keeps no swap
// misspelling; a release row (basic_food) keeps the words it holds.
describe('FIX-1292-3 the catalog: only a curated row keeps a swap word', () => {
  it('a stored Open Food Facts import holding "protien" (the catalog finds it): corrected', async () => {
    const typed = 'protien bar';
    const s = setup({
      catalog: [storedRow('c1293301', 'Simply Protien Bar', 'Simply Protien', ['off:c1293301'])],
    });
    expect(named(await s.search(typed))).toEqual(correctedTo('protein bar'));
  });

  it('a release row holding "centre" (the catalog finds it): kept as typed', async () => {
    const typed = 'centre cut bacon';
    const s = setup({
      catalog: [storedRow('c1293302', 'Bacon, centre cut, cooked', null, ['basic-food'])],
    });
    expect(named(await s.search(typed))).toEqual(asTyped);
  });
});

// F2 (LO-1292-3 B1 = LS-1292-3 B2): red at 455a52fe, where nothing holds the word once Open Food Facts refused.
describe('FIX-1292-3 F2: while Open Food Facts refuses and USDA answers, a word typed right stays as typed', () => {
  it.each<[string, string, Json[]]>([
    ['"market pantry", USDA answering no food', 'market pantry', []],
    [
      '"gardein chicken", USDA answering without a Gardein row',
      'gardein chicken',
      [usdaRow('Chicken, broilers or fryers, breast, meat only, raw', 'SR Legacy')],
    ],
  ])(
    '%s, Open Food Facts 503: not rewritten, nothing more asked',
    async (_case, typed, usdaTyped) => {
      const s = setup({
        usda: (words) => (words === typed ? usdaTyped : []),
        off: () => REFUSED(),
      });
      const a = await s.search(typed);
      expect(named(a)).toEqual(asTyped);
      // FOOD-SECOND-TRY-BE: USDA once, Open Food Facts and its second try.
      expect(s.all()).toEqual([typed, typed, typed]);
    },
  );
});

// Guards: green at 455a52fe and after.
describe('FIX-1292-3 guards: what stays as typed', () => {
  it('his words, his capital first, USDA refusing (429): as typed, 2 requests, not cached (OR-1217-4)', async () => {
    const s = setup({
      usda: () => RATE_LIMITED(),
      off: (words) => (words === recorded.typed ? recorded.off.products : []),
    });
    expect(named(await s.search(recorded.typed))).toEqual(asTyped);
    expect(s.all()).toEqual([recorded.typed, recorded.typed]);
    await s.search(recorded.typed);
    expect(s.all()).toHaveLength(4);
  });

  it("KT-2: a swap misspelling the member's own food holds stays as typed for them; another member is corrected", async () => {
    const typed = 'protien balls';
    const s = setup({
      own: [storedRow('o1293301', 'Protien Balls', null, [], MEMBER)],
    });
    expect(named(await s.search(typed, MEMBER))).toEqual(asTyped);
    expect(named(await s.search(typed, OTHER))).toEqual(correctedTo('protein balls'));
  });

  it.each<[string, 'answering' | 'refused']>([
    ['pinot noir', 'answering'],
    ['pinot noir', 'refused'],
    ['pickle brine', 'answering'],
    ['pickle brine', 'refused'],
  ])(
    '"%s" (a counted word one swap from a word under ten times as frequent), Open Food Facts %s: as typed',
    async (typed, off) => {
      const s = setup({
        usda: (words) =>
          words === typed ? [usdaRow(typed.toUpperCase(), 'Branded', 'Test Foods')] : [],
        off: () => (off === 'refused' ? REFUSED() : []),
      });
      expect(named(await s.search(typed))).toEqual(asTyped);
    },
  );

  it('"crema" (a real word the release catalog lacks, one swap from "cream"): a USDA SR Legacy row keeps it', async () => {
    const typed = 'crema';
    const s = setup({
      usda: (words) => (words === typed ? [usdaRow('Cheese, crema, Mexican', 'SR Legacy')] : []),
    });
    expect(named(await s.search(typed))).toEqual(asTyped);
  });
});

// The rule's answer for a recorded real word (known trap 3): "crema" (test/fixtures/lo-food-search-fix-be-1/
// s14-off-kirkland-peanut-butter.json) is corrected to "cream" when only a row the public typed holds it. Red at
// 455a52fe, where the USDA row kept it.
describe('FIX-1292-3 the word table: a real word only a public row holds is corrected', () => {
  it('"crema", a USDA Branded row "CREMA MEXICANA": corrected to "cream"', async () => {
    const typed = 'crema';
    const s = setup({
      usda: (words) =>
        words === typed ? [usdaRow('CREMA MEXICANA', 'Branded', 'Test Foods')] : [],
    });
    expect(named(await s.search(typed))).toEqual(correctedTo('cream'));
  });
});
