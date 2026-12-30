/**
 * FIX-1292-4 (b#1292 fix round 4; LO-1292-4 B1 and its class, LS-1292-4 C2 closing with it; #203-E179, OR-1217-4):
 * the class's other paths, beside the B-TEST file merged in this round (test/lo-1292-4-b1-corrected-phase-refused).
 *
 * The class: a corrected search listed the corrected phase's answer alone (src/food/food.service.ts searchShared, its
 * one corrected-phase entry), so a source refusing the corrected words took the rows it gave the typed words with it.
 * The rule: a source that refused the corrected words is answered by the rows it gave the typed words; a source that
 * answered them keeps its own answer (row 28's design); an answer with a refused request is never cached, and
 * corrected_query stays the corrected words.
 *
 * The answers are read from test/fixtures/ls-1292-3/fairlife-protien-shake.json and protien-bar.json (recorded
 * 2026-12-17). USDA's answer for the corrected words is in no record: "no food" there is a TEST ANSWER, and so is
 * USDA's answer with no food for "protien bar". The vocabulary is the release catalog (prisma/data), as the B-TEST
 * files build it; the catalog query answers no row. No live call, no real key.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Prisma } from '@prisma/client';
import { FoodResult, FoodSearchResponse, FoodService } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';
import { withTransaction } from './support/transaction-double';

const ROOT = join(__dirname, '..');
const stub = <T>(v: unknown): T => v as T;
const MEMBER = '00000000-0000-0000-0000-000000012943';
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

const fixture = <T>(name: string): T =>
  JSON.parse(readFileSync(join(__dirname, 'fixtures', 'ls-1292-3', name), 'utf8'));
const shake = fixture<{
  typed: string;
  corrected: string;
  usda: { foods: Json[] };
  off: { products: Json[] };
  off_corrected: { products: Json[] };
}>('fairlife-protien-shake.json');
const bar = fixture<{ typed: string; corrected: string; off: { products: Json[] } }>(
  'protien-bar.json',
);

const REFUSED = () =>
  new Response('<!DOCTYPE html><title>Page accessible to users</title>', { status: 503 });
const RATE_LIMITED = () => new Response('{"error":{"code":"OVER_RATE_LIMIT"}}', { status: 429 });

type Kind = 'usda' | 'branded' | 'off';
/** Rows answer 200; a Response is sent as it is; a throw is the 10 s abort. */
type Reply = Json[] | Response;
type Answer = () => Reply;
const TIMED_OUT: Answer = () => {
  const aborted = new Error('This operation was aborted');
  aborted.name = 'AbortError';
  throw aborted;
};
/** TEST ANSWER: USDA answering with no food (its answer for these words is not recorded). */
const NO_FOOD: Answer = () => [];

interface Setup {
  usda?: (words: string) => Reply;
  branded?: (words: string) => Reply;
  off?: (words: string) => Reply;
}

function setup(o: Setup = {}) {
  const asked: Record<Kind, string[]> = { usda: [], branded: [], off: [] };
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    Prisma.sql(strings, ...values);
    return [];
  });
  const vocabulary = releaseRows();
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
  const service = new FoodService(stub<PrismaService>(withTransaction({ $queryRaw, foodItem })));
  const search = async (typed: string, member = MEMBER) =>
    stub<FoodSearchResponse>(await service.search(typed, 50, member));
  const all = () => [...asked.usda, ...asked.branded, ...asked.off];
  return { search, asked, all };
}

const named = (a: FoodSearchResponse) => ({
  corrected_query: a.corrected_query,
  did_you_mean: a.did_you_mean,
});
const asTyped = { corrected_query: undefined, did_you_mean: false };
const correctedTo = (words: string) => ({ corrected_query: words, did_you_mean: true });
const isFairlife = (r: FoodResult) =>
  /fairlife/i.test(r.brand_or_restaurant ?? '') || /fairlife/i.test(r.name);
const shown = (r: FoodResult | undefined) => r && `${r.name} [${r.brand_or_restaurant ?? ''}]`;
/** The rows USDA's recorded answer for his typed words gave (20, "PROTIEN SNACK" among them). */
const TYPED_USDA = new Set(shake.usda.foods.map((f) => `usda_${String(f.fdcId)}`));

const env = process.env.USDA_API_KEY;
beforeEach(() => {
  process.env.USDA_API_KEY = 'test-key';
});
afterEach(() => {
  jest.restoreAllMocks();
  if (env === undefined) delete process.env.USDA_API_KEY;
  else process.env.USDA_API_KEY = env;
});

const HIS = { typed: shake.typed, corrected: shake.corrected };
const BAR = { typed: bar.typed, corrected: bar.corrected };
const usdaTyped: Answer = () => shake.usda.foods;
const offTyped: Answer = () => shake.off.products;
const offCorrected: Answer = () => shake.off_corrected.products;

interface Path {
  words: { typed: string; corrected: string };
  /** USDA and Open Food Facts on the typed words, then on the corrected words. */
  typed: [Answer, Answer];
  corrected: [Answer, Answer];
  rows: number;
  first: string | undefined;
  fairlife: number;
  /** The fairlife rows ranked first (rankFoodResults' order, unchanged by this round). */
  lead: number;
  /** Rows of USDA's recorded answer for his typed words. */
  typedUsda: number;
  cached: boolean;
}

const FAIRLIFE_FIRST = 'Fairlife Protein Shake - Chocolate [fairlife]';
const CORE_POWER = 'Core Power High Protien Milkshake [fairlife]';

// Red at c517752a for F3, F4, F4t, F5, F5t, F8, F8b and "protien bar" (the refused source's typed rows were dropped);
// green there for F1, F9 and F2b (a source that answered the corrected words keeps its own answer).
/** FOOD-SPEED-BE: an answer that will do goes out before the second try of Open Food Facts, which goes on without it. */
async function untilAsked(s: { all(): string[] }, count: number) {
  for (let i = 0; i < 40 && s.all().length < count; i++)
    await new Promise((resolve) => setTimeout(resolve, 50));
}

describe('FIX-1292-4 the class: a source refusing the corrected words is answered by its typed rows, never cached', () => {
  it.each<[string, Path]>([
    [
      'F1, both answer; USDA no food (TEST ANSWER) and Open Food Facts answer: the corrected answer alone, cached',
      {
        words: HIS,
        typed: [usdaTyped, offTyped],
        corrected: [NO_FOOD, offCorrected],
        rows: 19,
        first: FAIRLIFE_FIRST,
        fairlife: 19,
        lead: 19,
        typedUsda: 0,
        cached: true,
      },
    ],
    [
      'F3, both answer; USDA 429 and Open Food Facts answers: the 19 fairlife rows and the 20 typed USDA rows',
      {
        words: HIS,
        typed: [usdaTyped, offTyped],
        corrected: [RATE_LIMITED, offCorrected],
        rows: 39,
        first: FAIRLIFE_FIRST,
        fairlife: 19,
        lead: 18,
        typedUsda: 20,
        cached: false,
      },
    ],
    [
      'F4, both answer; USDA 429 and Open Food Facts 503: the typed fairlife row, then the 20 typed USDA rows',
      {
        words: HIS,
        typed: [usdaTyped, offTyped],
        corrected: [RATE_LIMITED, REFUSED],
        rows: 21,
        first: CORE_POWER,
        fairlife: 1,
        lead: 1,
        typedUsda: 20,
        cached: false,
      },
    ],
    [
      'F4t, both answer; USDA 429 and Open Food Facts timing out: as F4',
      {
        words: HIS,
        typed: [usdaTyped, offTyped],
        corrected: [RATE_LIMITED, TIMED_OUT],
        rows: 21,
        first: CORE_POWER,
        fairlife: 1,
        lead: 1,
        typedUsda: 20,
        cached: false,
      },
    ],
    [
      'F5, both answer; USDA no food (TEST ANSWER) and Open Food Facts 503: the typed fairlife row (LS-1292-4 C2)',
      {
        words: HIS,
        typed: [usdaTyped, offTyped],
        corrected: [NO_FOOD, REFUSED],
        rows: 1,
        first: CORE_POWER,
        fairlife: 1,
        lead: 1,
        typedUsda: 0,
        cached: false,
      },
    ],
    [
      'F5t, both answer; USDA no food (TEST ANSWER) and Open Food Facts timing out: as F5',
      {
        words: HIS,
        typed: [usdaTyped, offTyped],
        corrected: [NO_FOOD, TIMED_OUT],
        rows: 1,
        first: CORE_POWER,
        fairlife: 1,
        lead: 1,
        typedUsda: 0,
        cached: false,
      },
    ],
    [
      'F8, USDA answers and Open Food Facts 503; USDA 429 and Open Food Facts 503: the 20 typed USDA rows, no fairlife row',
      {
        words: HIS,
        typed: [usdaTyped, REFUSED],
        corrected: [RATE_LIMITED, REFUSED],
        rows: 20,
        first: 'PROTIEN SNACK [Protos, Inc.]',
        fairlife: 0,
        lead: 0,
        typedUsda: 20,
        cached: false,
      },
    ],
    [
      'F8b, USDA answers and Open Food Facts 503; USDA 429 and Open Food Facts answers: as F3',
      {
        words: HIS,
        typed: [usdaTyped, REFUSED],
        corrected: [RATE_LIMITED, offCorrected],
        rows: 39,
        first: FAIRLIFE_FIRST,
        fairlife: 19,
        lead: 18,
        typedUsda: 20,
        cached: false,
      },
    ],
    [
      "F9, USDA answers and Open Food Facts 503; USDA no food (TEST ANSWER) and Open Food Facts answer: row 28's design",
      {
        words: HIS,
        typed: [usdaTyped, REFUSED],
        corrected: [NO_FOOD, offCorrected],
        rows: 19,
        first: FAIRLIFE_FIRST,
        fairlife: 19,
        lead: 19,
        typedUsda: 0,
        cached: false,
      },
    ],
    [
      'F2b, USDA answers and Open Food Facts 503; USDA no food (TEST ANSWER) and Open Food Facts 503: nothing (row 39)',
      {
        words: HIS,
        typed: [usdaTyped, REFUSED],
        corrected: [NO_FOOD, REFUSED],
        rows: 0,
        first: undefined,
        fairlife: 0,
        lead: 0,
        typedUsda: 0,
        cached: false,
      },
    ],
    [
      '"protien bar", USDA no food (TEST ANSWER) and Open Food Facts answers; USDA no food and Open Food Facts 503: the 20 typed Open Food Facts rows',
      {
        words: BAR,
        typed: [NO_FOOD, () => bar.off.products],
        corrected: [NO_FOOD, REFUSED],
        rows: 20,
        first: 'Protein bar [Premiet protien]',
        fairlife: 0,
        lead: 0,
        typedUsda: 0,
        cached: false,
      },
    ],
  ])('%s', async (_path, p) => {
    const { typed, corrected } = p.words;
    const pick = (words: string, [onTyped, onCorrected]: [Answer, Answer]) =>
      words === typed ? onTyped() : words === corrected ? onCorrected() : [];
    const s = setup({
      usda: (words) => pick(words, [p.typed[0], p.corrected[0]]),
      off: (words) => pick(words, [p.typed[1], p.corrected[1]]),
    });

    const a = await s.search(typed);

    expect(named(a)).toEqual(correctedTo(corrected));
    // FOOD-SECOND-TRY-BE: Open Food Facts is asked once more after its first refusal, and no third time.
    const refused = p.typed[1] === REFUSED ? typed : p.corrected[1] === REFUSED ? corrected : null;
    const off = [typed, corrected].flatMap((words) => (words === refused ? [words, words] : words));
    await untilAsked(s, 2 + off.length);
    expect(s.asked).toEqual({ usda: [typed, corrected], branded: [], off });
    expect(a.results).toHaveLength(p.rows);
    expect(shown(a.results[0])).toBe(p.first);
    expect(a.results.filter(isFairlife)).toHaveLength(p.fairlife);
    const lead = a.results.findIndex((r) => !isFairlife(r));
    expect(lead === -1 ? a.results.length : lead).toBe(p.lead);
    expect(a.results.filter((r) => TYPED_USDA.has(r.id))).toHaveLength(p.typedUsda);
    // KT-13: the repeat asks nothing when the answer was cached, and asks all of it again when it was not.
    const asked = s.all().length;
    await s.search(typed);
    await untilAsked(s, p.cached ? asked : 2 * asked);
    expect(s.all()).toHaveLength(p.cached ? asked : 2 * asked);
  });
});

// Guards (OR-1217-4): USDA refusing his typed words answers them as typed, 2 requests, not cached; green before and after.
describe('FIX-1292-4 guards: USDA refusing his typed words', () => {
  it.each<[string, Answer, number, number]>([
    ['F6, Open Food Facts answering: one fairlife row, as typed, 2 requests', offTyped, 1, 2],
    // FOOD-SECOND-TRY-BE: 3 with the second try.
    ['F7, Open Food Facts 503: nothing, as typed, 3 requests', REFUSED, 0, 3],
  ])('%s, not cached', async (_path, off, fairlife, asked) => {
    const s = setup({
      usda: () => RATE_LIMITED(),
      off: (words) => (words === shake.typed ? off() : []),
    });
    const a = await s.search(shake.typed);
    expect(named(a)).toEqual(asTyped);
    expect(s.all()).toEqual(Array(asked).fill(shake.typed));
    expect(a.results.filter(isFairlife)).toHaveLength(fairlife);
    await s.search(shake.typed);
    expect(s.all()).toHaveLength(2 * asked);
  });
});
