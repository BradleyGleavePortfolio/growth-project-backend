/**
 * LS-1292-5 scratch probe 2 (lane-only, never merged, never on the PR branch): this seat's own R1 table at a722daa3.
 * Recorded answers: test/fixtures/ls-1292-3/fairlife-protien-shake.json, ls-1292-3/market-pantry.json and
 * ls-1292-2/market-pantry-peanut-butter.json. TEST ROWS / TEST ANSWER mark answers no record holds. No live call, no
 * real key.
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
const MEMBER = '00000000-0000-0000-0000-000000012956';
type Json = Record<string, unknown>;
type Row = { name: string; brand_or_restaurant: string | null };

let release: Row[] | null = null;
function releaseRows(): Row[] {
  if (release) return release;
  const usda = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
    (f) => usdaFoodRow(f),
  );
  const seeds = parseSeedFoods(readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8')).map(
    (f) => seedFoodRow(f),
  );
  release = [...seeds, ...usda].map((r) => ({
    name: r.name,
    brand_or_restaurant: r.brand_or_restaurant ?? null,
  }));
  return release;
}

const read = <T>(path: string): T =>
  JSON.parse(readFileSync(join(__dirname, 'fixtures', path), 'utf8'));
const shake = read<{
  typed: string;
  corrected: string;
  usda: { foods: Json[] };
  usda_refusal: { status: number; body: Json };
  off: { products: Json[] };
  off_corrected: { products: Json[] };
}>('ls-1292-3/fairlife-protien-shake.json');
const pantry = read<{ typed: string; usda: { foods: Json[] }; off: { products: Json[] } }>(
  'ls-1292-3/market-pantry.json',
);
const pantryPb = read<{ typed: string; usda: { foods: Json[] }; off: { products: Json[] } }>(
  'ls-1292-2/market-pantry-peanut-butter.json',
);

type Kind = 'usda' | 'branded' | 'off';
type Reply = Json[] | Response;
type Answer = () => Reply;
const OFF_503: Answer = () =>
  new Response('<!DOCTYPE html><title>Page accessible to users</title>', { status: 503 });
const OFF_429: Answer = () => new Response('Too Many Requests', { status: 429 });
const OFF_NOT_JSON: Answer = () => new Response('<html>busy</html>', { status: 200 });
const USDA_429: Answer = () =>
  new Response(JSON.stringify(shake.usda_refusal.body), { status: shake.usda_refusal.status });
const USDA_500: Answer = () => new Response('upstream error', { status: 500 });
const TIMED_OUT: Answer = () => {
  const aborted = new Error('This operation was aborted');
  aborted.name = 'AbortError';
  throw aborted;
};
const NO_FOOD: Answer = () => [];

/** TEST ROW in FoodData Central's search shape (as W1 writes them). */
const usdaRow = (fdcId: number, description: string, dataType: string, brandOwner?: string) => ({
  fdcId,
  description,
  dataType,
  ...(brandOwner ? { brandOwner } : {}),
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
const TEST_FAIRLIFE: Answer = () => [
  usdaRow(990601, 'CORE POWER ELITE HIGH PROTEIN MILK SHAKE, CHOCOLATE', 'Branded', 'fairlife, LLC'),
  usdaRow(990602, 'NUTRITION PLAN HIGH PROTEIN SHAKE, SALTED CARAMEL', 'Branded', 'fairlife, LLC'),
];

interface Setup {
  usda?: (words: string) => Reply;
  branded?: (words: string) => Reply;
  off?: (words: string) => Reply;
  extraVocabulary?: Row[];
}

function setup(o: Setup = {}) {
  const asked: Record<Kind, string[]> = { usda: [], branded: [], off: [] };
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    Prisma.sql(strings, ...values);
    return [];
  });
  const vocabulary = [...releaseRows(), ...(o.extraVocabulary ?? [])];
  const foodItem = { findMany: jest.fn(async () => vocabulary) };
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
    const reply = o[kind]?.(words) ?? [];
    if (reply instanceof Response) return reply;
    return new Response(JSON.stringify(usda ? { foods: reply } : { products: reply }), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    });
  });
  const service = new FoodService(stub<PrismaService>({ $queryRaw, foodItem }));
  const search = async (typed: string, limit = 25, member = MEMBER) =>
    stub<FoodSearchResponse>(await service.search(typed, limit, member));
  const all = () => [...asked.usda, ...asked.branded, ...asked.off];
  return { search, asked, all };
}

const isFairlife = (r: FoodResult) =>
  /fairlife/i.test(r.brand_or_restaurant ?? '') || /fairlife/i.test(r.name);
const shown = (r: FoodResult | undefined) => r && `${r.name} [${r.brand_or_restaurant ?? ''}]`;
const TYPED_USDA = new Set(shake.usda.foods.map((f) => `usda_${String(f.fdcId)}`));
const out = (label: string, v: unknown) =>
  process.stdout.write(`\nLS5P2 ${label} ${JSON.stringify(v)}\n`);

jest.setTimeout(240_000);

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

const T = shake.typed;
const C = shake.corrected;
const pick = (words: string, onTyped: Answer, onCorrected: Answer): Reply =>
  words === T ? onTyped() : words === C ? onCorrected() : [];

type Named = [string, Answer, boolean];
// [label, answer, refused?]
const USDA_TYPED: Named[] = [
  ['recorded', () => shake.usda.foods, false],
  ['429', USDA_429, true],
];
const OFF_TYPED: Named[] = [
  ['recorded', () => shake.off.products, false],
  ['503', OFF_503, true],
];
const USDA_CORRECTED: Named[] = [
  ['TEST ANSWER no food', NO_FOOD, false],
  ['TEST ROWS 2 fairlife', TEST_FAIRLIFE, false],
  ['429', USDA_429, true],
  ['500', USDA_500, true],
  ['timeout', TIMED_OUT, true],
];
const OFF_CORRECTED: Named[] = [
  ['recorded', () => shake.off_corrected.products, false],
  ['503', OFF_503, true],
  ['429', OFF_429, true],
  ['timeout', TIMED_OUT, true],
  ['not JSON', OFF_NOT_JSON, true],
];

describe('LS-1292-5 probe 2: R1 at a722daa3', () => {
  it('his words in every source state, limit 25: a fairlife row wherever a recorded answer holds one; a refused answer is never cached', async () => {
    const table: unknown[] = [];
    for (const [ut, usdaTyped, utRefused] of USDA_TYPED)
      for (const [ot, offTyped, otRefused] of OFF_TYPED)
        for (const [uc, usdaCorrected, ucRefused] of USDA_CORRECTED)
          for (const [oc, offCorrected, ocRefused] of OFF_CORRECTED) {
            const s = setup({
              usda: (w) => pick(w, usdaTyped, usdaCorrected),
              off: (w) => pick(w, offTyped, offCorrected),
            });
            const a = await s.search(T);
            const afterFirst = s.all().length;
            const firstAsked = { usda: [...s.asked.usda], off: [...s.asked.off], branded: [...s.asked.branded] };
            await s.search(T);
            const afterRepeat = s.all().length;
            jest.restoreAllMocks();
            const fairlife = a.results.filter(isFairlife).length;
            const lead = a.results.findIndex((r) => !isFairlife(r));
            const row = {
              usdaTyped: ut,
              offTyped: ot,
              usdaCorrected: uc,
              offCorrected: oc,
              corrected_query: a.corrected_query ?? null,
              did_you_mean: a.did_you_mean,
              rows: a.results.length,
              fairlife,
              lead: lead === -1 ? a.results.length : lead,
              typedUsda: a.results.filter((r) => TYPED_USDA.has(r.id)).length,
              first: shown(a.results[0]) ?? null,
              requests: afterFirst,
              cached: afterRepeat === afterFirst,
            };
            table.push(row);
            const label = `${ut} / ${ot} ; ${uc} / ${oc}`;
            // CONTRACT 7606948390: did_you_mean exactly when corrected_query is present.
            expect([label, a.did_you_mean]).toEqual([label, a.corrected_query !== undefined]);
            expect([label, a.query]).toEqual([label, T]);
            if (utRefused) {
              // OR-1217-4: USDA refusing his typed words is answered as typed, 2 requests, not cached.
              expect([label, a.corrected_query, afterFirst, row.cached]).toEqual([label, undefined, 2, false]);
              expect([label, fairlife]).toEqual([label, otRefused ? 0 : 1]);
              continue;
            }
            expect([label, a.corrected_query]).toEqual([label, C]);
            expect([label, firstAsked]).toEqual([label, { usda: [T, C], off: [T, C], branded: [] }]);
            // A fairlife row is owed wherever a recorded Open Food Facts answer in use holds one (OR-1218-11 b).
            const owed = !otRefused || !ocRefused;
            if (owed) {
              expect([label, fairlife > 0, isFairlife(a.results[0])]).toEqual([label, true, true]);
            }
            // T3: only an answer with no refused request is cached.
            const anyRefused = otRefused || ucRefused || ocRefused;
            expect([label, row.cached]).toEqual([label, !anyRefused]);
            // The typed USDA rows are listed exactly when USDA refused the corrected words.
            expect([label, row.typedUsda > 0]).toEqual([label, ucRefused]);
          }
    for (const row of table) out('R1', row);
    expect(table).toHaveLength(2 * 2 * 5 * 5);
  });

  it('"fairlife" known as a brand (a stored row carries it): the corrected phase also asks Branded; refusals there', async () => {
    const extraVocabulary = [{ name: 'Core Power Elite Chocolate', brand_or_restaurant: 'fairlife' }];
    const cases: [string, Answer, Answer, Answer][] = [
      ['all answer, Branded TEST ROWS', NO_FOOD, TEST_FAIRLIFE, () => shake.off_corrected.products],
      ['USDA 429 on both corrected requests, Open Food Facts answers', USDA_429, USDA_429, () => shake.off_corrected.products],
      ['USDA 429 on both corrected requests, Open Food Facts 503', USDA_429, USDA_429, OFF_503],
      ['Branded 429 only, Open Food Facts answers', NO_FOOD, USDA_429, () => shake.off_corrected.products],
      ['Branded 429 only, Open Food Facts 503', NO_FOOD, USDA_429, OFF_503],
      ['USDA 429 on the generic request, Branded TEST ROWS, Open Food Facts 503', USDA_429, TEST_FAIRLIFE, OFF_503],
    ];
    for (const [label, usdaCorrected, branded, offCorrected] of cases) {
      const s = setup({
        extraVocabulary,
        usda: (w) => pick(w, () => shake.usda.foods, usdaCorrected),
        branded: () => branded(),
        off: (w) => pick(w, () => shake.off.products, offCorrected),
      });
      const a = await s.search(T);
      const afterFirst = s.all().length;
      const asked = { usda: [...s.asked.usda], branded: [...s.asked.branded], off: [...s.asked.off] };
      await s.search(T);
      const afterRepeat = s.all().length;
      jest.restoreAllMocks();
      const fairlife = a.results.filter(isFairlife).length;
      out('BRAND', {
        label,
        corrected_query: a.corrected_query ?? null,
        rows: a.results.length,
        fairlife,
        typedUsda: a.results.filter((r) => TYPED_USDA.has(r.id)).length,
        first3: a.results.slice(0, 3).map(shown),
        asked,
        cached: afterRepeat === afterFirst,
      });
      expect([label, a.corrected_query]).toEqual([label, C]);
      expect([label, asked.branded]).toEqual([label, [C]]);
      expect([label, fairlife > 0, isFairlife(a.results[0])]).toEqual([label, true, true]);
      expect([label, afterRepeat === afterFirst]).toEqual([label, label.startsWith('all answer')]);
    }
  });

  it('"market pantry" and "market pantry peanut butter" in four source states: never rewritten, 2 requests, no "pastry"', async () => {
    for (const fixture of [pantry, pantryPb])
      for (const [ul, usda, uRefused] of [
        ['recorded', () => fixture.usda.foods, false],
        ['429', USDA_429, true],
      ] as Named[])
        for (const [ol, off, oRefused] of [
          ['recorded', () => fixture.off.products, false],
          ['503', OFF_503, true],
        ] as Named[]) {
          const s = setup({
            usda: (w) => (w === fixture.typed ? usda() : []),
            off: (w) => (w === fixture.typed ? off() : []),
          });
          const a = await s.search(fixture.typed);
          const afterFirst = s.all().length;
          const asked = s.all();
          await s.search(fixture.typed);
          const afterRepeat = s.all().length;
          jest.restoreAllMocks();
          const label = `${fixture.typed}: USDA ${ul}, Open Food Facts ${ol}`;
          out('PANTRY', {
            label,
            corrected_query: a.corrected_query ?? null,
            did_you_mean: a.did_you_mean,
            rows: a.results.length,
            marketPantry: a.results.filter((r) =>
              /market pantry/i.test(`${r.name} ${r.brand_or_restaurant ?? ''}`),
            ).length,
            first: shown(a.results[0]) ?? null,
            asked,
            cached: afterRepeat === afterFirst,
          });
          expect([label, a.corrected_query, a.did_you_mean]).toEqual([label, undefined, false]);
          expect([label, asked.some((w) => /pastry/i.test(w))]).toEqual([label, false]);
          expect([label, afterFirst]).toEqual([label, 2]);
          expect([label, afterRepeat === afterFirst]).toEqual([label, !uRefused && !oRefused]);
        }
  });

  it('constructed (no record shows it): Open Food Facts answering the corrected words with no product, or a 404', async () => {
    const NOT_FOUND: Answer = () => new Response('not found', { status: 404 });
    for (const [oc, offCorrected] of [
      ['200 with no product', NO_FOOD],
      ['404', NOT_FOUND],
    ] as [string, Answer][])
      for (const [uc, usdaCorrected] of [
        ['TEST ANSWER no food', NO_FOOD],
        ['429', USDA_429],
      ] as [string, Answer][]) {
        const s = setup({
          usda: (w) => pick(w, () => shake.usda.foods, usdaCorrected),
          off: (w) => pick(w, () => shake.off.products, offCorrected),
        });
        const a = await s.search(T);
        const afterFirst = s.all().length;
        await s.search(T);
        const afterRepeat = s.all().length;
        jest.restoreAllMocks();
        out('CONSTRUCTED', {
          usdaCorrected: uc,
          offCorrected: oc,
          corrected_query: a.corrected_query ?? null,
          rows: a.results.length,
          fairlife: a.results.filter(isFairlife).length,
          typedUsda: a.results.filter((r) => TYPED_USDA.has(r.id)).length,
          first: shown(a.results[0]) ?? null,
          requests: afterFirst,
          cached: afterRepeat === afterFirst,
        });
        expect(a.corrected_query).toBe(C);
      }
  });
});
