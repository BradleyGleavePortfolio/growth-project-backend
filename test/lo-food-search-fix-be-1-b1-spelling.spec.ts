/**
 * LO-FOOD-SEARCH-FIX-BE-1 B1 (growth-project-backend#1292 @ dbb9e989): a food word typed right is searched as typed.
 *
 * At dbb9e989 the spelling fix (src/food/food-spelling.ts correctWord :130-141, used by search :752-759) changes any
 * word of 5 or more letters that the shared catalog's names do not hold into a catalog word one edit away. The release
 * catalog (prisma/data: the 65 built-in foods and the 7,980 USDA foods, as test/food-search-fix-be.spec.ts reads it)
 * holds no "string", "americano" or "raising", so a client's everyday search is sent to USDA, Open Food Facts and the
 * catalog as another food: "string cheese" as "spring cheese", "americano" as "american" (American cheese comes
 * first), "raising canes chicken fingers" as "raisin canes chicken fingers". The client never sees the food typed.
 *
 * USDA's rows here are TEST ROWs in FoodData Central's search answer shape (not recorded): USDA answers the typed words
 * with the food typed and any other words with nothing; Open Food Facts answers nothing. The catalog answers with the
 * release catalog's rows holding every typed word, as searchCatalog's word search would. No live call, no real key.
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
const VIEWER = '00000000-0000-0000-0000-0000000000b1';
type Json = Record<string, unknown>;
type Answer = FoodSearchResponse & { corrected_query?: string };

interface CatalogRow extends Json {
  name: string;
  brand_or_restaurant: string | null;
}
let release: CatalogRow[] | null = null;
function releaseCatalog(): CatalogRow[] {
  if (release) return release;
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => ({ id: `usda-row-${f.fdc_id}`, ...usdaFoodRow(f) }),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f, i) => ({ id: `built-in-${i}`, ...seedFoodRow(f), sodium_mg: null, image_url: null }),
  );
  release = [...seeds, ...usda];
  return release;
}

/** The release catalog's rows holding every typed word (the bound "%<typed>%" text searchCatalog is asked with). */
function catalogRows(typed: string): Json[] {
  const words = typed.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? [];
  return releaseCatalog()
    .filter((r) => words.every((w) => r.name.toLowerCase().includes(w)))
    .sort((a, b) => a.name.length - b.name.length || a.name.localeCompare(b.name))
    .slice(0, 40)
    .map((r) => ({ ...r, word_match: 0, created_by_user_id: null }));
}

const enc = encodeURIComponent;
const usdaUrl = (q: string) =>
  `https://api.nal.usda.gov/fdc/v1/foods/search?query=${enc(q)}&pageSize=20`;
const offUrl = (q: string) =>
  `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${enc(q)}&search_simple=1&action=process&json=1&page_size=20`;
const answerKey = (url: string) =>
  url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');

/** TEST ROW (not recorded): a USDA Branded food in FDC's search answer shape, numbers per 100 g. */
function testRow(description: string) {
  return {
    fdcId: 991001,
    description,
    dataType: 'Branded',
    brandOwner: 'Test Foods Inc.',
    foodCategory: 'Test category',
    servingSize: 28,
    servingSizeUnit: 'g',
    foodNutrients: [
      { nutrientName: 'Energy', unitName: 'KCAL', value: 300 },
      { nutrientName: 'Protein', unitName: 'G', value: 20 },
      { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 10 },
      { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 20 },
    ],
  };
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

describe('LO-FOOD-SEARCH-FIX-BE-1 B1: a food word typed right is searched as typed, never changed to another food', () => {
  it.each([
    ['string cheese', 'STRING CHEESE, MOZZARELLA'],
    ['americano', 'CAFFE AMERICANO'],
    ['raising canes chicken fingers', 'CHICKEN FINGERS, RAISING CANES'],
  ])('"%s" asks for the typed words and lists the food typed first', async (typed, food) => {
    const requested: string[] = [];
    const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      const sql = Prisma.sql(strings, ...values);
      if (!sql.sql.includes('"created_by_user_id" IS NULL')) return [];
      const contains = values.find((v) => typeof v === 'string' && /^%.*%$/.test(v)) as string;
      return catalogRows(contains.slice(1, -1));
    });
    const foodItem = {
      findMany: jest.fn(async () =>
        releaseCatalog().map((r) => ({ name: r.name, brand_or_restaurant: r.brand_or_restaurant })),
      ),
    };
    jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const key = answerKey(String(input));
      requested.push(key);
      const body = key.startsWith('https://api.nal.usda.gov/')
        ? { foods: key === usdaUrl(typed) ? [testRow(food)] : [] }
        : { products: [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));

    const a = stub<Answer>(await service.search(typed, 50, VIEWER));

    expect(a.corrected_query).toBeUndefined();
    expect(a.did_you_mean).toBe(false);
    expect(requested).toEqual(expect.arrayContaining([usdaUrl(typed), offUrl(typed)]));
    expect(a.results[0]?.name).toBe(readableName(food));
  });
});
