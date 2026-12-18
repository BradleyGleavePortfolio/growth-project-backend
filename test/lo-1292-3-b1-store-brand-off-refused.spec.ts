/**
 * LO-1292-3 B1 (growth-project-backend#1292 @ 455a52fe; OPERATOR RULING OR-1217-4, R1): "market pantry" typed right is
 * never rewritten while USDA answers, also while Open Food Facts refuses.
 *
 * At 455a52fe a typed word the vocabulary lacks is kept when the member's own food, a found catalog row or a USDA row
 * holds it, or when the brands of two or more Open Food Facts rows hold it (src/food/food-spelling.ts:161-177,
 * src/food/food.service.ts:845). Only a refused USDA request stops the correction (:835, :845). A refused Open Food
 * Facts request reads as no rows (:833), so no brand holds the word. "market pantry peanut butter": USDA's 20 rows for
 * the typed words are unbranded peanut butter rows and none holds "pantry" (recorded), so while Open Food Facts refuses
 * the search runs as "market pastry peanut butter" (the body's "Found, not fixed" row 29; R1 grades it a B).
 *
 * Sources: USDA's answer for the typed words is recorded (test/fixtures/ls-1292-2/market-pantry-peanut-butter.json,
 * answered live on 2026-12-14). Any other USDA request is answered with no food (TEST ANSWER). Open Food Facts refuses
 * every request with the 503 page its search URL answered on 2026-12-10 (test/fixtures/food-search-fix-be/
 * off-records.json, "about"). The vocabulary is the release catalog (prisma/data); the catalog query answers no row.
 * No live call, no real key.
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
const VIEWER = '00000000-0000-0000-0000-0000000012b3';
type Json = Record<string, unknown>;
type Answer = FoodSearchResponse & { corrected_query?: string };

const recorded: { typed: string; usda: { foods: Json[] } } = JSON.parse(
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
const answerKey = (url: string) =>
  url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');
const OFF_REFUSED =
  '<!DOCTYPE html><title>Page accessible to users with an Open Food Facts account</title>';

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('LO-1292-3 B1: a store brand typed right is searched as typed while USDA answers and Open Food Facts refuses', () => {
  it('"market pantry peanut butter", USDA answering and Open Food Facts refused: "pantry" is not rewritten', async () => {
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
      if (!key.startsWith('https://api.nal.usda.gov/'))
        return new Response(OFF_REFUSED, { status: 503, headers: { 'content-type': 'text/html' } });
      // Recorded for the typed words; any other USDA request is a TEST ANSWER (no food).
      return new Response(
        JSON.stringify({ foods: key === usdaUrl(TYPED) ? recorded.usda.foods : [] }),
        {
          status: 200,
          headers: { 'content-type': 'application/json' },
        },
      );
    });
    const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));

    const a = stub<Answer>(await service.search(TYPED, 25, VIEWER));

    // R1: with USDA answering, "market pantry" is never rewritten: no other words are named or asked for.
    expect(a.corrected_query).toBeUndefined();
    expect(a.did_you_mean).toBe(false);
    expect(requested.filter((url) => url.includes(enc(CORRECTED)))).toEqual([]);
    // USDA answered the typed words (its recorded rows are listed): this is not the refused-USDA path.
    expect(requested).toContain(usdaUrl(TYPED));
    expect(a.results.length).toBeGreaterThan(0);
  });
});
