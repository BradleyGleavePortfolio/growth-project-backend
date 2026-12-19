/**
 * FIX-1292-2 (b#1292 fix round 2; LS-1292-2 B1, with LO-1292-2 C2 and LS-1292-2 N1): a correctly typed word is
 * rewritten because the rows that hold it are not counted.
 *
 * At f3dc222a a typed word the vocabulary lacks is kept only when the member's own food, a catalog row or a USDA row the
 * typed words found holds it (src/food/food-spelling.ts correctFoodQuery, src/food/food.service.ts searchShared). So:
 * (i) a brand only Open Food Facts carries ("gardein", "creamery", "pantry") is corrected while USDA answers without
 * it, and (ii) any typed word is corrected while USDA refused or timed out (nothing could hold it). The rule after the
 * fix: a brand word two or more Open Food Facts rows' brands share is held, and no word is corrected while the typed
 * words' USDA request was refused. One row's brand, or any Open Food Facts name, still holds nothing: the public types
 * them and keeps misspellings ("Premier Protien"), so those are still corrected (the guards).
 *
 * The vocabulary is the release catalog (prisma/data), as test/food-search-fix-be-typed-words.spec.ts builds it; the
 * catalog query answers no row. Every upstream row here is a TEST ROW in the source's own answer shape (never presented
 * as recorded); the Gardein and Tillamook rows take their names, brands and calories from Open Food Facts' live answers
 * of 2026-12-14. 'refused' answers 503. A case reads the words each source was asked for. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const MEMBER = '00000000-0000-0000-0000-000000012922';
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
let fdc = 992920;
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

/** TEST ROW (not recorded): an Open Food Facts product in its search answer shape, numbers per 100 g. */
let barcode = 9912922000000;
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

type Rows = (words: string) => Json[] | 'refused';
interface Setup {
  usda?: Rows;
  branded?: Rows;
  off?: Rows;
}
type Kind = 'usda' | 'branded' | 'off';

function setup(o: Setup = {}) {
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
    const rows = o[kind]?.(words) ?? [];
    if (rows === 'refused') return new Response('{}', { status: 503 });
    return new Response(JSON.stringify(usda ? { foods: rows } : { products: rows }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  const search = async (typed: string) =>
    stub<FoodSearchResponse>(await service.search(typed, 50, MEMBER));
  /** Every request so far, any source. */
  const all = () => [...asked.usda, ...asked.branded, ...asked.off];
  return { search, asked, all };
}

/** What a case reads: the words named, and every request that asked for words other than the typed ones. */
const read = (a: FoodSearchResponse, s: ReturnType<typeof setup>, typed: string) => ({
  corrected_query: a.corrected_query,
  did_you_mean: a.did_you_mean,
  otherWords: s.all().filter((w) => w !== typed),
});
const asTyped = { corrected_query: undefined, did_you_mean: false, otherWords: [] };
const listed = (a: FoodSearchResponse) =>
  a.results.map((r) => `${r.name} [${r.brand_or_restaurant ?? ''}]`);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

/** Gardein's chicken products as Open Food Facts answered "gardein chicken" (2026-12-14): 9 rows, brand Gardein. */
const GARDEIN = () =>
  (
    [
      ['plant-based seven grain crispy tenders', 195],
      ["Ultimate Plant-Based Chick'n Filets", 211],
      ["Ultimate Plant-Based Bowls Sweet & Sour Chick'n", 149],
      ["SUPRÊME CHICK'N TENDERS", 188],
      ["Seven Grain Crispy Plant-Based Chick'n Tenders (Canada)", 192],
      ["Plant-Based Chick'n Wings, Spicy Gochujang-Style (Canada)", 171],
      ['Ultimate plant-based Chicken tenders', 228],
      ['Plant-based sweet-and-sour chicken', 141],
      ['Ultimate plant-based chicken strips', 183],
    ] as const
  ).map(([name, kcal]) => offRow(name, 'Gardein', kcal));

/** USDA rows for a typed search that hold none of the brand's words. */
const CHICKEN = () => [
  usdaRow('Chicken, broilers or fryers, breast, meat only, cooked, roasted', 165),
  usdaRow('Chicken, ground, raw', 143),
];

describe('FIX-1292-2 F1: a typed word only Open Food Facts brands or a refused USDA holds is searched as typed', () => {
  // Door (i): two or more Open Food Facts rows' brands hold the word, USDA answers without it.
  it('r1 "gardein chicken": nine Gardein rows keep "gardein" while USDA answers without it', async () => {
    // Red at f3dc222a: searched as "garden chicken", and the Gardein rows are gone.
    const typed = 'gardein chicken';
    const s = setup({
      usda: (words) => (words === typed ? CHICKEN() : []),
      off: (words) => (words === typed ? GARDEIN() : []),
    });
    const a = await s.search(typed);
    expect(read(a, s, typed)).toEqual(asTyped);
    expect(listed(a)).toContain('Ultimate plant-based Chicken tenders [Gardein]');
  });

  it('r2 "cabot creamery cheddar": two Cabot Creamery rows keep "creamery"', async () => {
    // Red at f3dc222a: "creamery" is corrected, and the Cabot rows are gone.
    const typed = 'cabot creamery cheddar';
    const s = setup({
      usda: (words) => (words === typed ? [usdaRow('Cheese, cheddar', 403)] : []),
      off: (words) =>
        words === typed
          ? [
              offRow('Sharp Cheddar Cheese', 'Cabot Creamery', 410),
              offRow('Extra Sharp Cheddar Cheese', 'Cabot Creamery', 410),
            ]
          : [],
    });
    const a = await s.search(typed);
    expect(read(a, s, typed)).toEqual(asTyped);
    expect(listed(a)).toContain('Sharp Cheddar Cheese [Cabot Creamery]');
  });

  // Door (ii): the typed words' USDA request was refused or timed out, so no row could hold a word.
  it('r3 "tillamook creamery ice cream", USDA refused: the one row listed, uncached, asked again', async () => {
    // Red at f3dc222a: searched as corrected words, and the Tillamook row is gone.
    const typed = 'tillamook creamery ice cream';
    const s = setup({
      usda: () => 'refused',
      off: (words) =>
        words === typed
          ? [
              offRow(
                'Mountain huckleberry ice cream',
                'Tillamook, Tillamook County Creamery Association',
                221,
              ),
            ]
          : [],
    });
    const a = await s.search(typed);
    expect(read(a, s, typed)).toEqual(asTyped);
    expect(listed(a)).toContain('Mountain huckleberry ice cream [Tillamook]');
    // A refused source is not an answer: the list is not cached, so the next search asks again.
    const asked = s.all().length;
    await s.search(typed);
    expect(s.all().length).toBe(asked * 2);
  });

  it('r4 (LS-1292-2 N1) "string cheese", USDA and Open Food Facts refused: not corrected', async () => {
    // Red at f3dc222a: searched as "spring cheese".
    const typed = 'string cheese';
    const s = setup({ usda: () => 'refused', off: () => 'refused' });
    const a = await s.search(typed);
    expect(read(a, s, typed)).toEqual(asTyped);
  });

  it('r5 "protien bar", USDA refused: searched as typed, uncached, asked again', async () => {
    // Red at f3dc222a: searched as "protein bar" (USDA's refusal let nothing hold the word).
    const typed = 'protien bar';
    const s = setup({ usda: () => 'refused' });
    const a = await s.search(typed);
    expect(read(a, s, typed)).toEqual(asTyped);
    const asked = s.all().length;
    await s.search(typed);
    expect(s.all().length).toBe(asked * 2);
  });

  it('r6 "market pantry peanut butter", USDA refused: the Market Pantry rows listed', async () => {
    // Red at f3dc222a: searched as "market pastry peanut butter".
    const typed = 'market pantry peanut butter';
    const s = setup({
      usda: () => 'refused',
      off: (words) =>
        words === typed
          ? [
              offRow('Peanut butter', 'Market Pantry', 590),
              offRow('Creamy Peanut Butter', 'Market Pantry', 590),
              offRow('Crunchy Peanut Butter', 'Market Pantry', 590),
            ]
          : [],
    });
    const a = await s.search(typed);
    expect(read(a, s, typed)).toEqual(asTyped);
    expect(listed(a)).toContain('Peanut butter [Market Pantry]');
  });
});

describe('FIX-1292-2 F1: a misspelling the public typed is still corrected (the guards)', () => {
  // Green at f3dc222a and after.
  it('g1 "premier protien shake": one "Premier Protien" row among three "Premier Protein" rows keeps nothing', async () => {
    const typed = 'premier protien shake';
    const s = setup({
      off: (words) =>
        words === typed
          ? [
              offRow('Protein Shake Chocolate', 'Premier Protien'),
              offRow('Protein Shake Vanilla', 'Premier Protein'),
              offRow('Protein Shake Caramel', 'Premier Protein'),
              offRow('Protein Shake Strawberry', 'Premier Protein'),
            ]
          : [],
    });
    const a = await s.search(typed);
    expect({ corrected_query: a.corrected_query, did_you_mean: a.did_you_mean }).toEqual({
      corrected_query: 'premier protein shake',
      did_you_mean: true,
    });
  });

  it('g2 "protien bar": two Open Food Facts names hold the word, their brands differ: corrected', async () => {
    const typed = 'protien bar';
    const s = setup({
      off: (words) =>
        words === typed
          ? [
              offRow('Protien bar chocolate', 'Acme Snacks'),
              offRow('Protien bar vanilla', 'Test Bakery'),
            ]
          : [],
    });
    const a = await s.search(typed);
    expect({ corrected_query: a.corrected_query, did_you_mean: a.did_you_mean }).toEqual({
      corrected_query: 'protein bar',
      did_you_mean: true,
    });
  });

  it('g3 "protien bar": USDA answering no rows is an answer (Open Food Facts refused): corrected', async () => {
    const typed = 'protien bar';
    const s = setup({ usda: () => [], off: (words) => (words === typed ? 'refused' : []) });
    const a = await s.search(typed);
    expect({ corrected_query: a.corrected_query, did_you_mean: a.did_you_mean }).toEqual({
      corrected_query: 'protein bar',
      did_you_mean: true,
    });
  });
});
