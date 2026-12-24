// FOOD-BAR-SET-R (agent 203, #ALM-E94 d90 op 3): the food search bar. Brand, store, restaurant chain and misspelled
// searches (test/food-score/bar/rows.json), each with the label's portion, kcal and protein read on the brand's own
// page or from a dated USDA FoodData Central record (its source and grams_from name USDA), scored with
// food-score.spec.ts's harness (its lines 94-189, copied below) and held to a floor per group
// (test/food-score/bar/mark.json). The mark there is the owner's bar for food search before launch (#ALM-E94, ledger
// 7498189078): it is printed beside the score and never fails this spec; the floors (the score when the bar was
// recorded) do.
//
// It runs the real FoodService.search against this job's Postgres copy holding the shared catalog the release steps
// write (the built-in foods, then prisma/data/usda-foods.jsonl.gz). Every outside call is served from answers saved
// under test/food-score/bar/answers/ (bar/record.py: USDA's answers from that same catalog file, Open Food Facts'
// recorded with one real call each); nothing reaches the network. A request with no saved answer is a failure that
// names the row and the URL. A row with any request not saved is "not recorded": printed, and left out of the score.
//
// One brand row is marked without_outside_services: Open Food Facts refuses its request (403), as when that service
// is down or blocks us, so it shows whether a brand is found from our own data alone.
import { createHash, randomUUID } from 'crypto';
import { readFileSync, appendFileSync } from 'fs';
import { join } from 'path';
import { brotliDecompressSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { loadUsdaFoods, parseUsdaFoods } from '../../../../../scripts/load-usda-foods';
import { FoodService, type FoodResult } from '../../../../../src/food/food.service';
import type { PrismaService } from '../../../../../src/prisma.service';
import { emptyList, loadListRows } from '../../../../fixtures/brand-foods-search/list-rows';
import { liveTestDatabaseUrl } from '../../../../utils/live-test-db';
import { stub } from '../../../../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('food-bar: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const DIR = join(__dirname, '..', 'food-score', 'bar');
const SEARCH_LIMIT = 50; // GET /foods/search's default (food.controller.ts)
const TOLERANCE = 0.1;
const GROUPS = ['brand', 'store', 'chain', 'misspelled'] as const;
type Group = (typeof GROUPS)[number];
const USDA = 'https://api.nal.usda.gov/';
const OFF = 'https://world.openfoodfacts.org/';

interface Row {
  id: string;
  typed: string;
  group: Group;
  name_rule: { all: string[]; none: string[] };
  portion: { grams: number; text: string; grams_from?: string };
  kcal: number;
  protein_g: number;
  source: { url: string; read_on: string; label: string };
  requests: string[];
  recorded: boolean;
  without_outside_services?: boolean;
  misspelling_of?: string;
}
interface Answer {
  url: string;
  status: number;
  content_type: string | null;
  body_file: string;
  body_encoding: 'br';
  body_sha256: string;
}
interface Mark {
  mark: Record<Group, number>;
  floors: Record<Group, number>;
  floors_with_list: Record<Group, number>;
  note: string;
}
interface SeedFood {
  name: string;
  brand: string | null;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  fiber_g: number | null;
  sugar_g: number | null;
  serving_size_grams: number;
  serving_description: string;
  food_category: string;
  tags?: string[];
}

const rows: Row[] = JSON.parse(readFileSync(join(DIR, 'rows.json'), 'utf8')).rows;
const mark: Mark = JSON.parse(readFileSync(join(DIR, 'mark.json'), 'utf8'));
const answers: Record<string, Answer> = JSON.parse(
  readFileSync(join(DIR, 'answers', 'index.json'), 'utf8'),
);
const seedFoods: SeedFood[] = JSON.parse(
  readFileSync(join(process.cwd(), 'prisma', 'data', 'seed-foods.json'), 'utf8'),
);

// The row prisma/seed-foods.ts and b#1203's seedFoodRow create for one seed food, field for field.
function seedFoodRow(food: SeedFood) {
  return {
    name: food.name,
    brand_or_restaurant: food.brand,
    category: 'generic' as const,
    serving_description: food.serving_description,
    serving_size_grams: food.serving_size_grams,
    calories: food.calories,
    protein_g: food.protein_g,
    carbs_g: food.carbs_g,
    fat_g: food.fat_g,
    fiber_g: food.fiber_g,
    sugar_g: food.sugar_g,
    tags: [...(food.tags ?? []), `category:${food.food_category}`, 'seed:common-foods'],
    search_aliases: [],
    nutrient_basis: 'PER_100G' as const,
  };
}

// ---- food-score.spec.ts:94-131, copied ----
/** The saved-answer key: the request URL with any api_key removed, left otherwise byte for byte. */
function answerKey(url: string): string {
  return url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');
}

/** The recorded body, byte for byte: stored brotli-compressed for size, checked against the sha256 taken at recording. */
function savedBody(a: Answer): Buffer {
  const body = brotliDecompressSync(readFileSync(join(DIR, 'answers', a.body_file)));
  const sha = createHash('sha256').update(body).digest('hex');
  if (sha !== a.body_sha256) {
    throw new Error(`food-bar: saved answer ${a.body_file} does not match its sha256`);
  }
  return body;
}

function kcalForPortion(r: FoodResult, grams: number): number {
  const per = Number(r.calories);
  if (r.nutrient_basis === 'PER_SERVING') return (per * grams) / Number(r.serving_size_grams);
  return (per * grams) / 100;
}

function meetsNameRule(r: FoodResult, rule: Row['name_rule']): boolean {
  const text = `${r.name} ${r.brand_or_restaurant ?? ''}`;
  return (
    rule.all.every((p) => new RegExp(p, 'i').test(text)) &&
    !rule.none.some((p) => new RegExp(p, 'i').test(text))
  );
}

interface Outcome {
  row: Row;
  first: FoodResult | undefined;
  firstKcal: number | null;
  nameOk: boolean;
  kcalOk: boolean;
}

function grade(row: Row, first: FoodResult | undefined): Outcome {
  const firstKcal = first ? Math.round(kcalForPortion(first, row.portion.grams) * 10) / 10 : null;
  const nameOk = !!first && meetsNameRule(first, row.name_rule);
  const kcalOk = firstKcal !== null && Math.abs(firstKcal - row.kcal) <= TOLERANCE * row.kcal;
  return { row, first, firstKcal, nameOk, kcalOk };
}
// ---- end of the copied grading ----

const passes = (x: Outcome) => x.nameOk && x.kcalOk;
const recordedRows = () => rows.filter((r) => r.recorded);
function byGroup(out: Outcome[]): Record<Group, { hit: number; of: number }> {
  const score = {} as Record<Group, { hit: number; of: number }>;
  for (const g of GROUPS) {
    const of = out.filter((x) => x.row.group === g);
    score[g] = { hit: of.filter(passes).length, of: of.length };
  }
  return score;
}

(DB_URL ? describe : describe.skip)('food search bar (FOOD-BAR-SET-R)', () => {
  let prisma: PrismaClient;
  const misses: string[] = []; // "<row id> <url>" for each request with no saved answer
  const served: string[] = []; // "<row id> <url>" for each saved answer served
  const refused: string[] = []; // "<row id> <url>" for each request the stub refused
  let fetchSpy: jest.SpyInstance;
  let current: Row | null = null; // the row being searched
  let sourcesDown = false; // the worse search: USDA and Open Food Facts both refuse (429)
  const keyBefore = process.env.USDA_API_KEY;

  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const before = await prisma.foodItem.findMany({
      where: { created_by_user_id: null, name: { in: seedFoods.map((f) => f.name) } },
      select: { name: true, brand_or_restaurant: true },
    });
    const have = new Set(before.map((r) => JSON.stringify([r.name, r.brand_or_restaurant])));
    const toAdd = seedFoods.filter((f) => !have.has(JSON.stringify([f.name, f.brand])));
    if (toAdd.length) await prisma.foodItem.createMany({ data: toAdd.map(seedFoodRow) });
    // Release step 6 (b#1212): the USDA foods the shared catalog lacks, as production holds them.
    const usdaFile = join(process.cwd(), 'prisma', 'data', 'usda-foods.jsonl.gz');
    const usda = await loadUsdaFoods(prisma, parseUsdaFoods(readFileSync(usdaFile)));
    expect(usda.missing).toBe(0);
    // searchUSDA asks only with a key (production has one); its answers here are the saved ones.
    process.env.USDA_API_KEY = 'food-bar-saved-answers';

    fetchSpy = jest.spyOn(globalThis, 'fetch').mockImplementation(async (input: unknown) => {
      const url =
        typeof input === 'string'
          ? input
          : input instanceof URL
            ? input.href
            : (input as Request).url;
      const key = answerKey(url);
      const who = `${current?.id ?? '-'} ${key}`;
      if (sourcesDown && (key.startsWith(USDA) || key.startsWith(OFF))) {
        return new Response('{}', { status: 429 });
      }
      // "without outside services": Open Food Facts refuses this row, as when it is down or blocks us.
      if (current?.without_outside_services && key.startsWith(OFF)) {
        refused.push(who);
        return new Response('{}', { status: 403 });
      }
      const a = answers[key];
      if (!a) {
        misses.push(who);
        throw new Error(`food-bar: no saved answer for ${key}`);
      }
      served.push(who);
      const body = savedBody(a);
      return new Response(new Uint8Array(body), {
        status: a.status,
        headers: a.content_type ? { 'content-type': a.content_type } : {},
      });
    });
  }, 120_000);

  afterAll(async () => {
    fetchSpy?.mockRestore();
    if (keyBefore === undefined) delete process.env.USDA_API_KEY;
    else process.env.USDA_API_KEY = keyBefore;
    await prisma?.$disconnect();
  });

  async function scoreOnce(list: Row[], db: PrismaClient = prisma): Promise<Outcome[]> {
    // A fresh service per run: its in-memory search cache starts empty, so every run calls every source.
    const service = new FoodService(stub<PrismaService>(db));
    const viewer = randomUUID(); // a member with no foods of their own
    const out: Outcome[] = [];
    try {
      for (const row of list) {
        current = row;
        const res = await service.search(row.typed, SEARCH_LIMIT, viewer);
        const g = grade(row, res.results[0]);
        const per = (r: FoodResult) =>
          r.nutrient_basis === 'PER_SERVING'
            ? (Number(r.protein_g) * row.portion.grams) / Number(r.serving_size_grams)
            : (Number(r.protein_g) * row.portion.grams) / 100;
        const place = res.results.findIndex((r) => passes(grade(row, r))) + 1;
        process.stdout.write(
          `LS ${passes(g) ? 'HIT' : 'LOST'} ${row.id} "${row.typed}" place ${place} of ${res.results.length} | ${g.first?.name ?? '-'} (${g.first?.brand_or_restaurant ?? '-'}) ${g.firstKcal} kcal want ${row.kcal} | protein ${g.first ? per(g.first).toFixed(1) : '-'} want ${row.protein_g}\n`,
        );
        out.push(g);
      }
    } finally {
      current = null;
    }
    return out;
  }

  it('scores the recorded rows the same on two runs, never calls the network, and holds each group floor', async () => {
    process.stdout.write('LS MAIN\n');
    const run1 = await scoreOnce(recordedRows());
    process.stdout.write('LS END\n');
    const run2 = await scoreOnce(recordedRows());

    const score = byGroup(run1);
    const notRecorded = rows.filter((r) => !r.recorded);
    const per = (f: (g: Group) => string | number) => GROUPS.map((g) => `${g} ${f(g)}`).join(', ');
    const fmt = (x: Outcome) =>
      `  MISS [${x.row.group}] "${x.row.typed}" -> first: ${
        x.first
          ? `"${x.first.name}"${x.first.brand_or_restaurant ? ` (${x.first.brand_or_restaurant})` : ''}`
          : '(no result)'
      }, ${x.firstKcal ?? '-'} kcal for ${x.row.portion.grams} g (want ${x.row.kcal}; ${[
        x.nameOk ? null : 'name rule',
        x.kcalOk ? null : 'kcal',
      ]
        .filter(Boolean)
        .join(' + ')})`;
    const report = [
      `Food bar: ${per((g) => `${score[g].hit} of ${score[g].of}`)} (recorded rows)`,
      `  mark (the owner's bar, never fails): ${per((g) => mark.mark[g])}`,
      `  floors (fail below): ${per((g) => mark.floors[g])}`,
      `  not recorded: ${per((g) => notRecorded.filter((r) => r.group === g).length)}; saved answers served: ${
        served.length
      }`,
      ...run1.filter((x) => !passes(x)).map(fmt),
      ...notRecorded.map((r) => `  not recorded [${r.group}] "${r.typed}"`),
      ...[...new Set(refused)].map((m) => `  refused (without outside services): ${m}`),
      ...misses.map((m) => `  no saved answer: ${m}`),
    ].join('\n');
    process.stdout.write(`\n${report}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      appendFileSync(
        process.env.GITHUB_STEP_SUMMARY,
        `\n### Food bar\n\n\`\`\`\n${report}\n\`\`\`\n`,
      );
    }

    // No request left the process: every one had a saved answer (or was the deliberate refusal).
    expect(misses).toEqual([]);
    // Same answers, same score: run 2 picks the same first result and the same verdict for every row.
    const brief = (o: Outcome[]) =>
      o.map((x) => [x.row.id, x.first?.name ?? null, x.firstKcal, x.nameOk, x.kcalOk]);
    expect(brief(run2)).toEqual(brief(run1));
    // The score only goes up: each group at its floor or above.
    expect(GROUPS.map((g) => [g, score[g].hit >= mark.floors[g]])).toEqual(
      GROUPS.map((g) => [g, true]),
    );
  }, 240_000);

  it('gives the "without outside services" row no Open Food Facts answer', async () => {
    const without = rows.filter((r) => r.without_outside_services);
    expect(without.map((r) => r.group)).toEqual(['brand']);
    const before = { refused: refused.length, served: served.length };
    await scoreOnce(without);
    const asked = (list: string[], from: number) =>
      list.slice(from).filter((w) => w.split(' ')[1].startsWith(OFF));
    // It asked Open Food Facts, was refused, and was served nothing from it.
    expect(asked(refused, before.refused).length).toBeGreaterThan(0);
    expect(asked(served, before.served)).toEqual([]);
    // No answer from Open Food Facts is saved for it either.
    expect(
      without.flatMap((r) => r.requests).filter((u) => u.startsWith(OFF) && answers[u]),
    ).toEqual([]);
  }, 60_000);

  it('scores fewer rows with a worse search: the catalog lookup failing and both sources refusing', async () => {
    const real = (await scoreOnce(recordedRows())).filter(passes).length;
    const broken = new Proxy(prisma, {
      get: (target, key) =>
        key === '$queryRaw'
          ? () => Promise.reject(new Error('catalog lookup off'))
          : Reflect.get(target, key),
    });
    sourcesDown = true;
    try {
      const worse = (await scoreOnce(recordedRows(), broken)).filter(passes).length;
      process.stdout.write(`\nFood bar, worse search: ${worse} rows (real search ${real})\n`);
      expect(worse).toBeLessThan(real);
    } finally {
      sourcesDown = false;
    }
  }, 240_000);

  // BRAND-FOODS-BE: with every row of our own brand list that a search here matches (test/fixtures/brand-foods-search).
  it('scores no lower with our own brand list loaded, asks nothing more, and finds the brand Open Food Facts refuses', async () => {
    const requests = async () => {
      const from = served.length;
      const out = await scoreOnce(recordedRows());
      return { out, asked: served.slice(from).sort() };
    };
    const without = await requests();
    expect(await loadListRows(prisma)).toBeGreaterThan(0);
    try {
      process.stdout.write('LS LIST\n');
      const listed = await requests();
      process.stdout.write('LS END\n');
      const score = byGroup(listed.out);
      const per = (f: (g: Group) => string | number) =>
        GROUPS.map((g) => `${g} ${f(g)}`).join(', ');
      const report = [
        `Food bar with our own brand list: ${per((g) => `${score[g].hit} of ${score[g].of}`)}`,
        `  floors with the list (fail below): ${per((g) => mark.floors_with_list[g])}`,
        ...listed.out
          .filter((x) => !passes(x))
          .map(
            (x) =>
              `  MISS [${x.row.group}] "${x.row.typed}" -> first: "${x.first?.name ?? '(no result)'}" (${x.first?.brand_or_restaurant ?? '-'}), ${x.firstKcal ?? '-'} kcal (want ${x.row.kcal})`,
          ),
      ].join('\n');
      process.stdout.write(`\n${report}\n`);
      if (process.env.GITHUB_STEP_SUMMARY) {
        appendFileSync(
          process.env.GITHUB_STEP_SUMMARY,
          `\n### Food bar with our own brand list\n\n\`\`\`\n${report}\n\`\`\`\n`,
        );
      }
      expect(misses).toEqual([]);
      expect(listed.asked).toEqual(without.asked);
      expect(GROUPS.map((g) => [g, score[g].hit >= mark.floors_with_list[g]])).toEqual(
        GROUPS.map((g) => [g, true]),
      );
      const refusedRow = listed.out.filter((x) => x.row.without_outside_services);
      expect(refusedRow.map(passes)).toEqual([true]);
      // A row found before the list is still found.
      const lost = without.out.filter((x, i) => passes(x) && !passes(listed.out[i]));
      expect(lost.map((x) => x.row.typed)).toEqual([]);
    } finally {
      await emptyList(prisma);
    }
  }, 240_000);

  it('serves a saved answer for every recorded request, and none for an unknown URL', async () => {
    for (const row of recordedRows()) {
      expect([row.id, row.requests.length > 0]).toEqual([row.id, true]);
      for (const url of row.requests) {
        // The refused Open Food Facts request of the "without outside services" row has none, by design.
        if (row.without_outside_services && url.startsWith(OFF)) continue;
        expect([row.id, answers[url] ? url : `no saved answer: ${url}`]).toEqual([row.id, url]);
      }
    }
    const before = misses.length;
    const unknown = `${OFF}cgi/search.pl?search_terms=not%20saved&search_simple=1&action=process&json=1&page_size=20`;
    await expect(fetch(unknown)).rejects.toThrow(`no saved answer for ${unknown}`);
    misses.splice(before); // the deliberate miss above is not a search miss
  });

  it('keeps every row grouped, sourced and dated (a USDA row names USDA), the mark on the same groups, and no key saved', () => {
    expect(rows.length).toBeGreaterThanOrEqual(60);
    expect(rows.length).toBeLessThanOrEqual(100);
    expect(new Set(rows.map((r) => r.id)).size).toBe(rows.length);
    expect(new Set(rows.map((r) => r.typed)).size).toBe(rows.length);
    const ids = new Map(rows.map((r) => [r.id, r]));
    for (const r of rows) {
      const facts = [
        GROUPS.includes(r.group),
        /^https:\/\//.test(r.source.url),
        /^\d{4}-\d{2}-\d{2}$/.test(r.source.read_on ?? ''),
        (r.source.label ?? '').length > 0,
        r.portion.grams > 0,
        r.portion.text.length > 0,
        r.kcal > 0,
        r.protein_g >= 0,
        r.name_rule.all.length > 0,
      ];
      expect([r.id, ...facts]).toEqual([r.id, ...facts.map(() => true)]);
      if (/^https:\/\/fdc\.nal\.usda\.gov\//.test(r.source.url)) {
        // A row whose facts come from a dated USDA record says so in its label and in where its grams come from.
        expect([
          r.id,
          /USDA/.test(r.source.label),
          /USDA/.test(r.portion.grams_from ?? ''),
        ]).toEqual([r.id, true, true]);
      }
      if (r.group === 'misspelled') {
        // A misspelled row carries the facts of the row it misspells.
        const of = ids.get(r.misspelling_of ?? '');
        expect([
          r.id,
          of?.group !== 'misspelled',
          of?.kcal,
          of?.portion.grams,
          of?.source.url,
        ]).toEqual([r.id, true, r.kcal, r.portion.grams, r.source.url]);
      }
    }
    for (const g of GROUPS) expect([g, rows.some((r) => r.group === g)]).toEqual([g, true]);
    expect(Object.keys(mark.mark).sort()).toEqual([...GROUPS].sort());
    expect(Object.keys(mark.floors).sort()).toEqual([...GROUPS].sort());
    for (const g of GROUPS) {
      const n = rows.filter((r) => r.group === g).length;
      const ok = (v: number) => Number.isInteger(v) && v >= 0 && v <= n;
      expect([g, ok(mark.mark[g]), ok(mark.floors[g])]).toEqual([g, true, true]);
    }
    for (const [key, a] of Object.entries(answers)) {
      expect(key).toBe(a.url);
      expect(key).not.toMatch(/api_key/i);
      if (key.startsWith(USDA)) {
        expect([key, savedBody(a).includes('api_key')]).toEqual([key, false]);
      }
    }
  });
});
