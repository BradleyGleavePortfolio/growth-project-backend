/**
 * LS-1292-3 B1 (growth-project-backend#1292 @ 455a52fe): the owner's own search, "Fairlife protien shake", on the
 * answers USDA and Open Food Facts really give it (OR-1217-4; #ALM-D90: "shows a 30 g Fairlife shake on top whenever
 * a source has it").
 *
 * At 455a52fe a typed word is kept as typed when any row of USDA's answer for the typed words holds it
 * (src/food/food.service.ts:844-845, src/food/food-spelling.ts:168-169). USDA's real answer for "Fairlife protien
 * shake" holds one Branded row named "PROTIEN SNACK" (fdcId 2116727, Protos, Inc.) and no fairlife row, so "protien"
 * is kept, nothing is corrected and "fairlife protein shake" is never asked of any source. With Open Food Facts
 * refusing, the answer holds no fairlife row and "PROTIEN SNACK" is first. With Open Food Facts answering, the one
 * fairlife row is the product whose public name holds the same misspelling ("Core Power High Protien Milkshake"); the
 * 19 fairlife rows Open Food Facts lists for the corrected words, the 30 g bottle among them, are never asked for.
 * W1 (test/food-search-fix-be.spec.ts) is green only because its USDA answer is test rows that hold no "protien".
 *
 * Sources: test/fixtures/ls-1292-3/fairlife-protien-shake.json holds USDA's answer for the typed words and Open Food
 * Facts' answers for the typed and the corrected words, recorded live on 2026-12-17 and cut to the fields the service
 * reads. USDA refused the corrected words that day (HTTP 429), so its answer for them is marked below: a TEST ANSWER
 * (no food) where Open Food Facts answers, and TEST ROWS in FoodData Central's shape (W1's fairlife rows) where Open
 * Food Facts refuses. The vocabulary is the release catalog (prisma/data), as test/food-search-fix-be.spec.ts builds
 * it; the catalog query answers no row. No live call, no real key.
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
const VIEWER = '00000000-0000-0000-0000-0000000012b3';
type Json = Record<string, unknown>;
type Answer = FoodSearchResponse & { corrected_query?: string };

const recorded: {
  typed: string;
  corrected: string;
  usda: { foods: Json[] };
  off: { products: Json[] };
  off_corrected: { products: Json[] };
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

/** TEST ROW (not recorded): a fairlife Branded shake in FoodData Central's search shape, as W1 writes them. */
const testFairlifeShake = (fdcId: number, description: string) => ({
  fdcId,
  description,
  dataType: 'Branded',
  brandOwner: 'fairlife, LLC',
  servingSize: 340,
  servingSizeUnit: 'ml',
  householdServingFullText: '1 bottle',
  foodNutrients: [
    { nutrientName: 'Energy', unitName: 'KCAL', value: 44 },
    { nutrientName: 'Protein', unitName: 'G', value: 8.8 },
    { nutrientName: 'Carbohydrate, by difference', unitName: 'G', value: 1.2 },
    { nutrientName: 'Total lipid (fat)', unitName: 'G', value: 0.7 },
  ],
});
const TEST_FAIRLIFE_SHAKES = [
  testFairlifeShake(990301, 'CORE POWER ELITE HIGH PROTEIN MILK SHAKE, CHOCOLATE'),
  testFairlifeShake(990302, 'NUTRITION PLAN HIGH PROTEIN SHAKE, SALTED CARAMEL'),
];
/** Open Food Facts' refusal as this job's build saw it on 2026-12-10 (test/food-search-fix-be.spec.ts REFUSED). */
const OFF_REFUSED = new Response('<!DOCTYPE html><title>Page accessible to users</title>', {
  status: 503,
});

interface Upstream {
  /** USDA's answer for the corrected words (never recorded: a TEST ANSWER or TEST ROWS). */
  usdaCorrected: Json[];
  /** Open Food Facts answers its recorded answers, or refuses every request (503). */
  off: 'recorded' | 'refused';
}
function setup(o: Upstream) {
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
    if (isUsda(key)) {
      // Recorded for the typed words. The corrected words: o.usdaCorrected. Any other (Branded): no food, a TEST ANSWER.
      if (key === usdaUrl(TYPED)) return json({ foods: recorded.usda.foods });
      return json({ foods: key === usdaUrl(CORRECTED) ? o.usdaCorrected : [] });
    }
    if (o.off === 'refused') return OFF_REFUSED.clone();
    // Recorded for the typed words and for the corrected words.
    if (key === offUrl(TYPED)) return json({ products: recorded.off.products });
    return json({ products: key === offUrl(CORRECTED) ? recorded.off_corrected.products : [] });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  return { service, requested };
}
const isFairlife = (r: FoodResult) =>
  (r.brand_or_restaurant ?? '').toLowerCase().includes('fairlife') || /fairlife/i.test(r.name);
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

describe('LS-1292-3 B1: "Fairlife protien shake" on the recorded answers still finds fairlife shakes', () => {
  it('the fixture holds what USDA really answered: a Branded row named "PROTIEN SNACK" and no fairlife row', () => {
    const names = recorded.usda.foods.map(
      (f) => `${String(f.description)} [${String(f.brandOwner ?? '')}]`,
    );
    expect(names).toHaveLength(20);
    expect(names).toContain('PROTIEN SNACK [Protos, Inc.]');
    expect(names.filter((n) => /fairlife/i.test(n))).toEqual([]);
  });

  it('USDA and Open Food Facts answering as recorded: the corrected words are searched and the 30 g fairlife shake is listed', async () => {
    // USDA for the corrected words: a TEST ANSWER (no food); every fairlife row below is Open Food Facts' recorded one.
    const s = setup({ usdaCorrected: [], off: 'recorded' });

    const a = stub<Answer>(await s.service.search(TYPED, 25, VIEWER));

    expect(a.query).toBe(TYPED);
    expect(a.corrected_query).toBe(CORRECTED);
    expect(a.did_you_mean).toBe(true);
    expect(s.requested).toEqual(expect.arrayContaining([usdaUrl(CORRECTED), offUrl(CORRECTED)]));
    const first = a.results[0];
    expect(isFairlife(first) && /shake/i.test(first.name)).toBe(true);
    // Open Food Facts' recorded row 0811620022156: 44 kcal and 8.8 g protein per 100 ml, "1 bottle (340 ml)" = 30 g.
    expect(listed(a)).toContain('Fairlife Protein Shake - Chocolate [fairlife]');
    expect(a.results.filter(isFairlife).length).toBeGreaterThan(1);
  });

  it('USDA answering as recorded while Open Food Facts refuses (503): the corrected words are still searched and a fairlife row is listed', async () => {
    // USDA for the corrected words: TEST ROWS (W1's fairlife shakes), not recorded.
    const s = setup({ usdaCorrected: TEST_FAIRLIFE_SHAKES, off: 'refused' });

    const a = stub<Answer>(await s.service.search(TYPED, 25, VIEWER));

    expect(s.requested).toContain(usdaUrl(CORRECTED));
    expect(a.corrected_query).toBe(CORRECTED);
    expect(a.results.filter(isFairlife).length).toBeGreaterThan(0);
    expect(isFairlife(a.results[0])).toBe(true);
  });
});
