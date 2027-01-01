/**
 * LS-FOOD-SEARCH-FIX-BE-1 B1 (b#1292 review round 1, the LS lens): a correctly spelled word is searched as typed.
 *
 * The spelling fix (src/food/food-spelling.ts, correctWord) replaces a typed word of six letters or more that no
 * shared row holds when it sits one edit from a catalog word, and search() then asks the catalog, USDA and Open Food
 * Facts for the replaced words only (src/food/food.service.ts, search: `searched = corrected ?? q`). A real food or
 * brand the catalog does not hold is such a word: "string cheese" is searched as "spring cheese", "gardein" as
 * "garden" and "chomps" as "chops", and a member's own food named with the typed words drops to the end of the list.
 * At e7bc67f1 the typed words go to both sources unchanged and the member's own food is first.
 *
 * The vocabulary is the release catalog (prisma/data: the 65 built-in foods and the 7,980 USDA foods), as
 * test/food-search-fix-be.spec.ts builds it. Every upstream row here is a TEST ROW in the source's own answer shape
 * (never presented as recorded). A source asked for other words answers with no rows, so a fix may ask more.
 *
 * Red at dbb9e989; green at e7bc67f1.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodService, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';
import { readableName } from '../src/food/food-names';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const VIEWER = '00000000-0000-0000-0000-0000000000f5';
type Answer = FoodSearchResponse & { corrected_query?: string };
type Json = Record<string, unknown>;

/** Every shared row's name and brand, as the release files load them (the vocabulary the spelling fix reads). */
function vocabularyRows(): { name: string; brand_or_restaurant: string | null }[] {
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => usdaFoodRow(f),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f) => seedFoodRow(f),
  );
  return [...seeds, ...usda].map((r) => ({
    name: r.name,
    brand_or_restaurant: r.brand_or_restaurant ?? null,
  }));
}

/** TEST ROW (not recorded): a USDA Branded food in FoodData Central's search answer shape, numbers per 100 g. */
let fdc = 992000;
const branded = (description: string, brandOwner: string) => ({
  fdcId: ++fdc,
  description,
  dataType: 'Branded',
  brandOwner,
  foodCategory: 'Test category',
  servingSize: 28,
  servingSizeUnit: 'g',
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: 280 },
    { nutrientName: 'Protein', unitName: 'G', value: 24 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 4 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 18 },
  ],
});

/** A member's own food, as the own-food search returns it. */
const ownFood = (name: string): Json => ({
  id: 'own-food-1',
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
  created_by_user_id: VIEWER,
});

/** The words a request asked a source for. */
const askedWords = (url: string) =>
  decodeURIComponent((url.match(/[?&](?:query|search_terms)=([^&]*)/) ?? [])[1] ?? '');

function setup(o: { usda: (words: string) => Json[]; own?: Json[] }) {
  const asked = { usda: [] as string[], off: [] as string[] };
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) =>
    Prisma.sql(strings, ...values).sql.includes('"created_by_user_id" IS NULL')
      ? []
      : (o.own ?? []),
  );
  const foodItem = { findMany: jest.fn(async () => vocabularyRows()) };
  jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
    const url = String(input);
    const words = askedWords(url);
    const usda = url.includes('api.nal.usda.gov');
    (usda ? asked.usda : asked.off).push(words);
    return new Response(JSON.stringify(usda ? { foods: o.usda(words) } : { products: [] }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  return { service, asked };
}

describe('LS-FOOD-SEARCH-FIX-BE-1 B1: a correctly spelled word is searched as typed', () => {
  const env = process.env.USDA_API_KEY;
  beforeEach(() => {
    process.env.USDA_API_KEY = 'test-key';
  });
  afterEach(() => {
    jest.restoreAllMocks();
    if (env === undefined) delete process.env.USDA_API_KEY;
    else process.env.USDA_API_KEY = env;
  });

  it.each([
    ['string cheese', 'STRING CHEESE', 'Acme Dairy'],
    ['gardein', 'GARDEIN SEVEN GRAIN CRISPY TENDERS', 'Gardein'],
    ['chomps', 'CHOMPS ORIGINAL BEEF STICK', 'Chomps'],
  ])(
    'typed "%s": both sources are asked for the typed words and its food is listed first',
    async (typed, name, brand) => {
      const s = setup({ usda: (words) => (words === typed ? [branded(name, brand)] : []) });
      const a = stub<Answer>(await s.service.search(typed, 50, VIEWER));
      expect(s.asked.usda).toContain(typed);
      expect(s.asked.off).toContain(typed);
      expect(a.corrected_query).toBeUndefined();
      expect(a.results[0]?.name).toBe(readableName(name));
    },
  );

  it("a member's own food named with the typed words stays first", async () => {
    const s = setup({
      usda: () => [
        branded('SPRING CHEESE SPREAD', 'Acme Dairy'),
        branded('CHEESE', 'Acme Dairy'),
        branded('SPRING ROLL', 'Acme Foods'),
      ],
      own: [ownFood('String cheese stick')],
    });
    const a = stub<Answer>(await s.service.search('string cheese', 50, VIEWER));
    expect(a.results[0]?.name).toBe('String cheese stick');
  });
});
