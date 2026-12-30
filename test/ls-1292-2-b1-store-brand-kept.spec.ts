/**
 * LS-1292-2 B1 (growth-project-backend#1292 @ f3dc222a): a store brand typed right is searched as typed.
 *
 * At f3dc222a a typed word the catalog's names lack is kept only when the member's own food, a found catalog row or
 * one of USDA's first 20 rows holds it (src/food/food-spelling.ts:148-162, src/food/food.service.ts:834-840); an Open
 * Food Facts row keeps no word, and a USDA row's brandName is never read. "market pantry peanut butter" (a store
 * brand): USDA's 20 rows for the typed words are unbranded peanut butter rows and none holds "pantry", so the search
 * runs as "market pastry peanut butter", and the 20 Market Pantry products Open Food Facts found for the typed words
 * are dropped. At e7bc67f1 the typed words are searched and Market Pantry's "Peanut butter" is the second row.
 *
 * Sources: the two answers for the typed words are recorded (test/fixtures/ls-1292-2/market-pantry-peanut-butter.json:
 * the two requests the service sends, answered live on 2026-12-14, cut to the fields the service reads). Open Food
 * Facts answered the corrected words with no product (recorded). USDA was not recorded for the corrected words or for
 * a Branded request, so those are answered with no food here (TEST ANSWERS). The vocabulary is the release catalog
 * (prisma/data), as test/food-search-fix-be.spec.ts builds it; the catalog query answers no row. No live call, no
 * real key.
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
const VIEWER = '00000000-0000-0000-0000-0000000012b1';
type Json = Record<string, unknown>;
type Answer = FoodSearchResponse & { corrected_query?: string };

const recorded: {
  typed: string;
  usda: { foods: Json[] };
  off: { products: Json[] };
  off_corrected: { products: Json[] };
} = JSON.parse(
  readFileSync(
    join(__dirname, 'fixtures', 'ls-1292-2', 'market-pantry-peanut-butter.json'),
    'utf8',
  ),
);
const TYPED = recorded.typed;
const CORRECTED = 'market pastry peanut butter';

/** What the shared catalog holds for the vocabulary: every release row's name and brand (prisma/data). */
function vocabularyRows(): Json[] {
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

const enc = encodeURIComponent;
const usdaUrl = (q: string) =>
  `https://api.nal.usda.gov/fdc/v1/foods/search?query=${enc(q)}&pageSize=20`;
const offUrl = (q: string) =>
  `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${enc(q)}&search_simple=1&action=process&json=1&page_size=20`;
const answerKey = (url: string) =>
  url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('LS-1292-2 B1: a store brand typed right is searched as typed', () => {
  it('"market pantry peanut butter" asks both sources for the typed words only and lists Market Pantry peanut butter', async () => {
    const requested: string[] = [];
    const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      Prisma.sql(strings, ...values);
      return [];
    });
    const vocabulary = vocabularyRows();
    const foodItem = { findMany: jest.fn(async () => vocabulary) };
    jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const key = answerKey(String(input));
      requested.push(key);
      const body = key.startsWith('https://api.nal.usda.gov/')
        ? // Recorded for the typed words; any other USDA request is a TEST ANSWER (no food).
          { foods: key === usdaUrl(TYPED) ? recorded.usda.foods : [] }
        : // Recorded for the typed words and for the corrected words (no product).
          { products: key === offUrl(TYPED) ? recorded.off.products : [] };
      return new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));

    const a = stub<Answer>(await service.search(TYPED, 25, VIEWER));

    // The typed words are searched as typed: no other words are named or asked for.
    expect(a.corrected_query).toBeUndefined();
    expect(a.did_you_mean).toBe(false);
    expect(requested).toEqual(expect.arrayContaining([usdaUrl(TYPED), offUrl(TYPED)]));
    expect(requested.filter((url) => url.includes(enc(CORRECTED)))).toEqual([]);
    // The store brand's own peanut butter, found by the typed words, is on the list (the second row at e7bc67f1).
    const listed = a.results.map((r) => `${r.name} [${r.brand_or_restaurant ?? ''}]`);
    expect(listed).toContain('Peanut butter [Market Pantry]');
  });
});
