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
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { FoodService, type FoodResult } from '../../src/food/food.service';
import type { PrismaService } from '../../src/prisma.service';
import { emptyList, loadListRows } from '../fixtures/brand-foods-search/list-rows';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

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
  readFileSync(join(__dirname, '..', '..', 'prisma', 'data', 'seed-foods.json'), 'utf8'),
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

(DB_URL ? describe : describe.skip)('LO probe', () => {
  let prisma: PrismaClient;
  const misses: string[] = []; // "<row id> <url>" for each request with no saved answer
  const served: string[] = []; // "<row id> <url>" for each saved answer served
  const full = new Map<string, FoodResult[]>();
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
    const usdaFile = join(__dirname, '..', '..', 'prisma', 'data', 'usda-foods.jsonl.gz');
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
      if (!a && key.startsWith(OFF) && current && !current.recorded) {
        refused.push(who);
        return new Response('busy', { status: 503 });
      }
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
        out.push(grade(row, res.results[0]));
        full.set(row.id, res.results);
      }
    } finally {
      current = null;
    }
    return out;
  }

  const line = (r: Row, x: FoodResult) => {
    const o = grade(r, x);
    const prot = (Number(x.protein_g) * (o.firstKcal ?? 0)) / (Number(x.calories) || 1);
    return `${o.nameOk ? 'N' : 'n'}${o.kcalOk ? 'K' : 'k'} "${x.name}" (${x.brand_or_restaurant ?? '-'}) ${o.firstKcal} kcal ${prot.toFixed(1)} g protein [per ${x.nutrient_basis}, ${x.serving_size_grams} g, ${x.serving_description}] ${x.id}`;
  };
  async function show(title: string) {
    const out = await scoreOnce(rows);
    const lines = [`#### ${title}`];
    out.forEach((o) => {
      const all = full.get(o.row.id) ?? [];
      const place = all.findIndex((x) => passes(grade(o.row, x))) + 1;
      lines.push(
        `@@ ${o.row.id} ${o.row.recorded ? 'marked' : 'unmarked'} ${passes(o) ? 'FOUND' : 'LOST'} place ${place || '-'} of ${all.length} "${o.row.typed}" want ${o.row.kcal} kcal ${o.row.protein_g} g`,
        ...all.slice(0, passes(o) ? 3 : 2).map((x) => `     ${line(o.row, x)}`),
      );
    });
    const by = (list: Outcome[]) => {
      const sc = byGroup(list);
      return GROUPS.map((g) => `${g} ${sc[g].hit}/${sc[g].of}`).join(', ');
    };
    lines.push(`SUM marked ${title}: ${by(out.filter((o) => o.row.recorded))}`);
    lines.push(`SUM all 69 ${title}: ${by(out)}`);
    // The five rows FOOD-NOVICE-100-BE mends, as the body describes them.
    const mended = rows.map((r) => {
      const rule = (all: string[], none: string[]) => ({ ...r, name_rule: { all, none } });
      if (r.id === 's10') return rule(r.name_rule.all, [...r.name_rule.none, 'apple|carrot']);
      if (r.id === 'm05') return rule(['quest', 'cookies? (and|&|n) cre(am|me)'], r.name_rule.none);
      if (r.id === 's07') return rule(r.name_rule.all, [...r.name_rule.none, 'cinnamon|instant']);
      if (r.id === 's01' || r.id === 'm15')
        return { ...rule(r.name_rule.all, [...r.name_rule.none, 'nonfat|non-fat|fat free']), kcal: 150 };
      return r;
    });
    const again = mended.map((r) => grade(r, (full.get(r.id) ?? [])[0]));
    lines.push(`SUM marked, five rows mended ${title}: ${by(again.filter((o) => o.row.recorded))}`);
    again.forEach((o, i) => {
      if (passes(o) !== passes(out[i])) lines.push(`  mended ${o.row.id}: ${passes(o) ? 'FOUND' : 'LOST'}`);
    });
    process.stdout.write(`\n${lines.join('\n')}\n`);
    return out;
  }

  it('shows every row at main and with the list, and what each request was', async () => {
    const asked = async (title: string) => {
      const s0 = served.length;
      const r0 = refused.length;
      const out = await show(title);
      const sent = [...served.slice(s0), ...refused.slice(r0)];
      const stray = sent.filter((w) => {
        const [id, url] = [w.split(' ')[0], w.slice(w.indexOf(' ') + 1)];
        return !rows.find((r) => r.id === id)?.requests.includes(url);
      });
      process.stdout.write(`\nREQUESTS NOT LISTED ON THEIR ROW (${title}): ${JSON.stringify(stray)}\n`);
      return out;
    };
    await asked('main');
    expect(await loadListRows(prisma)).toBeGreaterThan(0);
    try {
      await asked('list');
    } finally {
      await emptyList(prisma);
    }
    process.stdout.write(`\nMISSES ${JSON.stringify(misses)}\n`);
  }, 240_000);

  it.each(['b02', 'b10', 'b12', 's04', 's10'])('mutation: the new answer of %s emptied', async (id) => {
    const row = rows.find((r) => r.id === id) as Row;
    const url = row.requests.find((u) => u.startsWith(OFF)) as string;
    const kept = answers[url];
    const empty = Object.values(answers).find((a) => a.body_file === 'bodies/920352305af4f516.br');
    answers[url] = { ...kept, body_file: (empty as Answer).body_file, body_sha256: (empty as Answer).body_sha256 };
    try {
      const sc = byGroup(await scoreOnce(recordedRows()));
      const held = GROUPS.map((g) => `${g} ${sc[g].hit}>=${mark.floors[g]} ${sc[g].hit >= mark.floors[g]}`);
      process.stdout.write(`\nMUT emptied ${id}: ${held.join(', ')}\n`);
    } finally {
      answers[url] = kept;
    }
  }, 60_000);

  it('mutation: a lost row marked not recorded', async () => {
    const hidden = recordedRows().filter((r) => !['b03', 'b08', 'c19'].includes(r.id));
    const sc = byGroup(await scoreOnce(hidden));
    process.stdout.write(
      `\nMUT three lost rows hidden: ${GROUPS.map((g) => `${g} ${sc[g].hit} of ${sc[g].of} floor held ${sc[g].hit >= mark.floors[g]}`).join(', ')}\n`,
    );
  }, 60_000);
});
