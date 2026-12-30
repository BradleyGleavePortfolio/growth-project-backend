/**
 * LS-1292-3 B2 (growth-project-backend#1292 @ 455a52fe): "market pantry peanut butter" is still rewritten while
 * USDA answers and Open Food Facts refuses (OR-1217-4: with USDA answering, "market pantry" rewritten is a B; the PR
 * body's "Found, not fixed" row 29).
 *
 * At 455a52fe "pantry" is kept only when a row found for the typed words holds it: an own food, a catalog row, a USDA
 * row, or the brands of two Open Food Facts rows (src/food/food.service.ts:844-845, src/food/food-spelling.ts:147-177).
 * USDA's 20 recorded rows for "market pantry peanut butter" are plain peanut butter rows and none holds "pantry", so
 * the store brand lives only in Open Food Facts' rows. When Open Food Facts refuses (a 503, a timeout) while USDA
 * answers, usdaRefused is false, nothing holds "pantry", and the search runs as "market pastry peanut butter":
 * corrected_query and did_you_mean name a word the client never typed, and the rows USDA found for the typed words
 * are dropped. "market pantry" with no other word is not rewritten then, because USDA's own rows for it are named
 * "MARKET PANTRY, ...": the last two cases hold that and are green at 455a52fe.
 *
 * Sources: USDA's answer for "market pantry peanut butter" is LS-1292-2's recorded one
 * (test/fixtures/ls-1292-2/market-pantry-peanut-butter.json, 2026-12-14); the answers for "market pantry" were
 * recorded live on 2026-12-17 (test/fixtures/ls-1292-3/market-pantry.json), each cut to the fields the service
 * reads. USDA was not recorded for "market pastry ..." or for a Branded request: those are answered with no food
 * here (TEST ANSWERS). The vocabulary is the release catalog (prisma/data); the catalog query answers no row. No
 * live call, no real key.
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
const VIEWER = '00000000-0000-0000-0000-0000000012b4';
type Json = Record<string, unknown>;
type Answer = FoodSearchResponse & { corrected_query?: string };
interface Recorded {
  typed: string;
  usda: { foods: Json[] };
  off: { products: Json[] };
}
const fixture = (...path: string[]): Recorded =>
  JSON.parse(readFileSync(join(__dirname, 'fixtures', ...path), 'utf8'));
const withFood = fixture('ls-1292-2', 'market-pantry-peanut-butter.json');
const alone = fixture('ls-1292-3', 'market-pantry.json');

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

/** How Open Food Facts answers every request of a case. */
type Off = 'recorded' | '503' | 'timeout';
function setup(recorded: Recorded, off: Off) {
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
    const json = (body: unknown) =>
      new Response(JSON.stringify(body), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    // USDA: recorded for the typed words; any other USDA request is a TEST ANSWER (no food).
    if (isUsda(key))
      return json({ foods: key === usdaUrl(recorded.typed) ? recorded.usda.foods : [] });
    if (off === '503')
      return new Response('<!DOCTYPE html><title>Page accessible to users</title>', {
        status: 503,
      });
    if (off === 'timeout') {
      const aborted = new Error('This operation was aborted');
      aborted.name = 'AbortError';
      throw aborted;
    }
    return json({ products: key === offUrl(recorded.typed) ? recorded.off.products : [] });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  return { service, requested };
}
const listed = (a: Answer) => a.results.map((r) => `${r.name} [${r.brand_or_restaurant ?? ''}]`);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('LS-1292-3 B2: a store brand typed right stays as typed while Open Food Facts refuses and USDA answers', () => {
  it.each<[string, Off]>([
    ['refuses (503)', '503'],
    ['times out', 'timeout'],
  ])(
    '"market pantry peanut butter", USDA answering as recorded while Open Food Facts %s: no "pastry" is named or asked for',
    async (_how, off) => {
      const s = setup(withFood, off);

      const a = stub<Answer>(await s.service.search(withFood.typed, 25, VIEWER));

      expect(a.query).toBe('market pantry peanut butter');
      expect(a.corrected_query).toBeUndefined();
      expect(a.did_you_mean).toBe(false);
      expect(s.requested.filter((url) => url.includes('pastry'))).toEqual([]);
      // The rows USDA found for the typed words are listed (its first recorded row).
      expect(listed(a)).toContain('Peanut butter []');
    },
  );

  it('"market pantry" alone, USDA answering as recorded while Open Food Facts refuses (503): as typed, USDA\'s MARKET PANTRY rows listed', async () => {
    const s = setup(alone, '503');

    const a = stub<Answer>(await s.service.search(alone.typed, 25, VIEWER));

    expect(a.corrected_query).toBeUndefined();
    expect(a.did_you_mean).toBe(false);
    expect(s.requested.filter((url) => url.includes('pastry'))).toEqual([]);
    expect(listed(a)).toContain('MARKET PANTRY, OLIVE OIL [Target Stores]');
  });

  it('"Market Pantry" alone, USDA and Open Food Facts answering as recorded: as typed, a Market Pantry row first', async () => {
    const s = setup({ ...alone, typed: 'Market Pantry' }, 'recorded');

    const a = stub<Answer>(await s.service.search('Market Pantry', 25, VIEWER));

    expect(a.corrected_query).toBeUndefined();
    expect(a.did_you_mean).toBe(false);
    expect(s.requested.filter((url) => url.includes('pastry'))).toEqual([]);
    expect(a.results[0].brand_or_restaurant).toBe('Market Pantry');
  });
});
