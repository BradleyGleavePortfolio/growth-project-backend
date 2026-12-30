/**
 * LS-1292-3 B1, class member 2 (growth-project-backend#1292 @ 455a52fe): "protien bar" is no longer corrected once
 * Open Food Facts answers what it really answers.
 *
 * B1's class: a misspelling is kept, and the search left uncorrected, because rows the public typed hold it. Its first
 * door is one USDA row of the typed answer (test/ls-1292-3-b1-owner-words-recorded.spec.ts). This is its second door,
 * new at 455a52fe: a word the brands of two or more Open Food Facts rows hold is kept
 * (src/food/food-spelling.ts:147-153, :170; src/food/food.service.ts:844-845). Open Food Facts' own answer for
 * "protien bar" holds three such rows, each with the misspelling in its brand ("Simply Protien", "Think! High
 * Protien", "Premiet protien"), so "protien" is kept and "protein bar" is never searched. At f3dc222a the same
 * answers are corrected.
 *
 * Sources: Open Food Facts' answer was recorded live on 2026-12-17 (test/fixtures/ls-1292-3/protien-bar.json), cut to
 * the fields the service reads. USDA refused the same words that day (its public demo key was over its rate limit), so
 * every USDA request here is a TEST ANSWER (no food), which is an answer and not a refusal; Open Food Facts' answer for
 * the corrected words is a TEST ANSWER too (no product). The vocabulary is the release catalog (prisma/data); the
 * catalog query answers no row. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodSearchResponse, FoodService } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const VIEWER = '00000000-0000-0000-0000-0000000012b5';
type Json = Record<string, unknown>;
type Answer = FoodSearchResponse & { corrected_query?: string };
interface Recorded {
  typed: string;
  corrected: string;
  off: { products: { product_name: string; brands?: string }[] };
}
const recorded: Recorded = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'ls-1292-3', 'protien-bar.json'), 'utf8'),
);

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
const isUsda = (url: string) => new URL(url).hostname === 'api.nal.usda.gov';

function setup() {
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
    // USDA: a TEST ANSWER (no food) for every request. Open Food Facts: recorded for the typed words, else a TEST
    // ANSWER (no product).
    const body = isUsda(key)
      ? { foods: [] }
      : { products: key === offUrl(recorded.typed) ? recorded.off.products : [] };
    return new Response(JSON.stringify(body), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  return { service, requested };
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

describe('LS-1292-3 B1, class member 2: "protien bar" on Open Food Facts\' recorded answer is still corrected', () => {
  it('the fixture holds what Open Food Facts really answered: three rows whose brands hold "protien"', () => {
    const brands = recorded.off.products
      .map((p) => (p.brands ?? '').split(',')[0].trim())
      .filter((brand) => /protien/i.test(brand));
    expect(brands).toEqual(['Simply Protien', 'Think! High Protien', 'Premiet protien']);
  });

  it('"protien bar", Open Food Facts answering as recorded and USDA answering no food: "protein bar" is searched and named', async () => {
    const s = setup();

    const a = stub<Answer>(await s.service.search(recorded.typed, 25, VIEWER));

    expect({ corrected_query: a.corrected_query, did_you_mean: a.did_you_mean }).toEqual({
      corrected_query: recorded.corrected,
      did_you_mean: true,
    });
    expect(s.requested).toEqual(
      expect.arrayContaining([usdaUrl(recorded.corrected), offUrl(recorded.corrected)]),
    );
  });
});
