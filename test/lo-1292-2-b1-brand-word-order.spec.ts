/**
 * LO-1292-2 B1 (growth-project-backend#1292 @ f3dc222a): a brand search whose other words come in another order than the
 * product name lists the shortest product of the brand first.
 *
 * The food search bar's brand row b14 (growth-project-backend#1293 at 955eccdf, test/food-score/bar/rows.json): a client
 * types "premier protein chocolate shake"; the first row must name Premier and chocolate, and no powder or bar.
 * "protein" names a food, so the brand words are "premier" alone and the other words are "protein chocolate shake".
 * At f3dc222a the brand's rows are split by namesOther (src/food/food.service.ts :459-461), which is 1 only for a row
 * whose name (before a comma or " - ") ends with those words in the typed order. No Premier row does ("Chocolate Protein
 * Shake"), so every brand row ties and falls to the order on the whole typed words, where "premier" is in no product
 * name (each scores 5) and the shortest name wins: "Café Latte" first, "Chocolate Shake" second. At dbb9e989 the brand
 * rows were ranked by how the name matches the other words (brandScore, matchOf on "protein chocolate shake"), so
 * "Chocolate Protein Shake" (every word whole, 40) came first.
 *
 * Open Food Facts' answer is the one the bar saved for b07 ("premier protein shake"), the same brand's products, as the
 * bar's index at 955eccdf holds no Open Food Facts answer for b14 (test/fixtures/lo-1292-2/, its source named there).
 * USDA's plain answer holds no foods, as the bar saved it for b14. The Branded request, if asked, is refused (429) or
 * answers no foods. The shared catalog holds no Premier row. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodService, FoodResult } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const VIEWER = '00000000-0000-0000-0000-0000000012b1';
const TYPED = 'premier protein chocolate shake';

const saved: { products: unknown[] } = JSON.parse(
  readFileSync(
    join(__dirname, 'fixtures', 'lo-1292-2', 'b07-off-premier-protein-shake.json'),
    'utf8',
  ),
);

/** The vocabulary the shared catalog gives: the release catalog's names and brands (prisma/data). */
function releaseNames() {
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => usdaFoodRow(f),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f) => seedFoodRow(f),
  );
  return [...seeds, ...usda].map((r) => ({
    name: r.name,
    brand_or_restaurant: r.brand_or_restaurant,
  }));
}

const enc = encodeURIComponent;
const usdaUrl = `https://api.nal.usda.gov/fdc/v1/foods/search?query=${enc(TYPED)}&pageSize=20`;
const offUrl = `https://world.openfoodfacts.org/cgi/search.pl?search_terms=${enc(TYPED)}&search_simple=1&action=process&json=1&page_size=20`;
const answerKey = (url: string) =>
  url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');
const isBranded = (url: string) =>
  url.startsWith('https://api.nal.usda.gov/fdc/v1/foods/search?') &&
  url.includes('&dataType=Branded');

/** The bar's b14 name rule: Premier and chocolate in the name or brand, no powder or bar (rows.json at 955eccdf). */
function meetsB14(r: FoodResult | undefined): boolean {
  if (!r) return false;
  const text = `${r.name} ${r.brand_or_restaurant ?? ''}`;
  return /premier/i.test(text) && /chocolate/i.test(text) && !/powder|bar/i.test(text);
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

describe('LO-1292-2 B1: "premier protein chocolate shake" lists a Premier chocolate shake first (bar row b14)', () => {
  it.each([
    ['refused (429)', { status: 429, body: '{}' }],
    ['answering no foods', { foods: [] }],
  ])('with the Branded request, if asked, %s', async (_label, branded) => {
    const answers: Record<string, unknown> = {
      [usdaUrl]: { foods: [] },
      [offUrl]: saved,
    };
    const unanswered: string[] = [];
    const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
      Prisma.sql(strings, ...values);
      return [];
    });
    const foodItem = { findMany: jest.fn(async () => releaseNames()) };
    jest.spyOn(global, 'fetch').mockImplementation(async (input: RequestInfo | URL) => {
      const key = answerKey(String(input));
      const a = isBranded(key) ? branded : answers[key];
      if (a === undefined) {
        unanswered.push(key);
        throw new Error(`no answer for ${key}`);
      }
      if (a && typeof a === 'object' && 'status' in a && 'body' in a) {
        const { status, body } = stub<{ status: number; body: string }>(a);
        return new Response(body, { status });
      }
      return new Response(JSON.stringify(a), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    });
    const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));

    const { results } = await service.search(TYPED, 50, VIEWER);

    expect(unanswered).toEqual([]);
    expect(results.length).toBeGreaterThan(0);
    expect({ first: results[0]?.name, meetsB14: meetsB14(results[0]) }).toEqual({
      first: results[0]?.name,
      meetsB14: true,
    });
  });
});
