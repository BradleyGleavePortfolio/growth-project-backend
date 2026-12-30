/**
 * LO-1292-4 B1 (growth-project-backend#1292 @ c517752a): the owner's own search, "Fairlife protien shake", lists no
 * fairlife row when USDA and Open Food Facts answer his typed words and then a source refuses the corrected words
 * (OR-1217-4: with USDA answering, a path where his query finds no Fairlife row is a B).
 *
 * At c517752a his typed words are answered first (src/food/food.service.ts:828-838). Both sources answer as recorded,
 * so neither usdaRefused nor offRefused is set, and correctFoodQuery corrects "protien" (food-spelling.ts:205-209):
 * the one USDA row holding it is Branded, a row the public typed. :859-860 then returns the corrected phase's answer
 * alone, and the rows the typed words found are dropped, Open Food Facts' recorded fairlife row "Core Power High
 * Protien Milkshake" among them. When the corrected words are refused, nothing is left to list. At 455a52fe the same
 * answers kept "protien" (the Branded row held it) and listed that fairlife row first; fix round 3's correction now
 * sends his words to :860.
 *
 * Sources: test/fixtures/ls-1292-3/fairlife-protien-shake.json holds USDA's and Open Food Facts' answers for the typed
 * words, recorded live on 2026-12-17, and USDA's refusal that day (usda_refusal, HTTP 429). Open Food Facts' refusal
 * is its 503 page as test/food-search-fix-be.spec.ts records it, or the 10 s abort. USDA's answer for the corrected
 * words is in no record: the third case answers it with no food, a TEST ANSWER. The vocabulary is the release catalog
 * (prisma/data), as the LS-1292-3 B-TEST files build it; the catalog query answers no row. No live call, no real key.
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
const VIEWER = '00000000-0000-0000-0000-0000000012b5';
type Json = Record<string, unknown>;
type Answer = FoodSearchResponse & { corrected_query?: string };

const recorded: {
  typed: string;
  corrected: string;
  usda: { foods: Json[] };
  usda_refusal: { status: number; body: Json };
  off: { products: Json[] };
} = JSON.parse(
  readFileSync(join(__dirname, 'fixtures', 'ls-1292-3', 'fairlife-protien-shake.json'), 'utf8'),
);
const TYPED = recorded.typed;
const CORRECTED = recorded.corrected;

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

const json = (body: unknown) =>
  new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
/** USDA's recorded refusal (2026-12-17, its rate limit). */
const usdaRefused = () =>
  new Response(JSON.stringify(recorded.usda_refusal.body), {
    status: recorded.usda_refusal.status,
    headers: { 'content-type': 'application/json' },
  });
/** USDA answering the corrected words with no food: a TEST ANSWER (its answer for them is not recorded). */
const usdaNoFood = () => json({ foods: [] });
/** Open Food Facts' refusal as test/food-search-fix-be.spec.ts records it (2026-12-10). */
const offRefused = () =>
  new Response('<!DOCTYPE html><title>Page accessible to users</title>', { status: 503 });
/** The 10 s abort (src/food/food.service.ts searchOpenFoodFacts). */
const offTimedOut = (): Response => {
  const aborted = new Error('This operation was aborted');
  aborted.name = 'AbortError';
  throw aborted;
};

/** Both sources answer the typed words as recorded; the corrected words get `usda` and `off`. */
function setup(usda: () => Response, off: () => Response) {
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
    if (key === usdaUrl(TYPED)) return json({ foods: recorded.usda.foods });
    if (key === offUrl(TYPED)) return json({ products: recorded.off.products });
    if (isUsda(key)) return key === usdaUrl(CORRECTED) ? usda() : json({ foods: [] });
    return key === offUrl(CORRECTED) ? off() : json({ products: [] });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  return { service, requested };
}
const isFairlife = (r: FoodResult) =>
  (r.brand_or_restaurant ?? '').toLowerCase().includes('fairlife') || /fairlife/i.test(r.name);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

describe('LO-1292-4 B1: a refused corrected phase drops the fairlife row his typed words found', () => {
  it('the recorded answers for his typed words hold a fairlife row (Open Food Facts) and no USDA fairlife row', () => {
    const offNames = recorded.off.products.map(
      (p) => `${String(p.product_name)} [${String(p.brands ?? '')}]`,
    );
    expect(offNames).toContain('Core Power High Protien Milkshake [fairlife]');
    expect(recorded.usda.foods.filter((f) => /fairlife/i.test(String(f.brandOwner ?? '')))).toEqual(
      [],
    );
  });

  it.each<[string, () => Response, () => Response]>([
    ['USDA 429 and Open Food Facts 503', usdaRefused, offRefused],
    ['USDA 429 and Open Food Facts timing out', usdaRefused, offTimedOut],
    ['USDA no food (a TEST ANSWER) and Open Food Facts 503', usdaNoFood, offRefused],
  ])(
    '"Fairlife protien shake", both sources answering his typed words as recorded, then %s on the corrected words: a fairlife row is still listed',
    async (_how, usda, off) => {
      const s = setup(usda, off);

      const a = stub<Answer>(await s.service.search(TYPED, 25, VIEWER));

      expect(a.query).toBe(TYPED);
      expect(s.requested).toEqual(expect.arrayContaining([usdaUrl(CORRECTED), offUrl(CORRECTED)]));
      expect(a.results.filter(isFairlife).length).toBeGreaterThan(0);
    },
  );
});
