/**
 * FOOD-SEARCH-FIX-BE U6 (Known trap 1): the 100 food-score rows (test/food-score/foods.json) make exactly the requests
 * e7bc67f1 makes, so test/rls/food-score.spec.ts finds a saved answer for each (its expect(misses).toEqual([])): no
 * correction and no Branded request on any of them, the 8 chain rows too ("mcdonalds fries", "kfc chicken strips":
 * those brands sit only inside USDA names). Their first results stay as at e7bc67f1, so the v1 score cannot move.
 *
 * No database: the vocabulary is the release catalog files (prisma/data: the 65 built-in foods and the 7,980 USDA
 * foods, as release steps 5 and 6 load them), and the catalog search is test/food-score/record.py's catalog rule over
 * those files (every typed word a whole word, the last a word start, or the name containing the text; then the
 * name's first part holding the first word, then shorter names). Every upstream answer is the saved one, by URL.
 *
 * Measured (R1, the FOOD ROW CONTRACT): every Open Food Facts row in these answers either carries its label serving
 * with the mark, its per-serving calories within 10% of calories x serving / 100, or sends "100g" and 100.
 */
import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { brotliDecompressSync } from 'node:zlib';
import { Prisma } from '@prisma/client';
import { FoodService, FoodResult, FoodSearchResponse } from '../src/food/food.service';
import type { PrismaService } from '../src/prisma.service';
import { parseUsdaFoods, usdaFoodRow } from '../scripts/load-usda-foods';
import { parseSeedFoods, seedFoodRow } from '../scripts/seed-built-in-foods';
import { readableServing } from '../src/food/food-names';

const ROOT = join(__dirname, '..');
const DIR = join(__dirname, 'food-score');
const stub = <T>(v: unknown): T => v as T;
type Answer = FoodSearchResponse & { corrected_query?: string };
type Row = FoodResult & { label_serving?: boolean };

interface ScoreRow {
  typed: string;
  v11: boolean;
  recorded: boolean;
}
interface Saved {
  status: number;
  content_type: string | null;
  body_file: string;
  body_sha256: string;
}
const scoreRows: ScoreRow[] = JSON.parse(readFileSync(join(DIR, 'foods.json'), 'utf8')).rows;
const saved: Record<string, Saved> = JSON.parse(
  readFileSync(join(DIR, 'answers', 'index.json'), 'utf8'),
);
const answerKey = (url: string) =>
  url.replace(/&api_key=[^&]*/g, '').replace(/\?api_key=[^&]*&?/, '?');
function body(a: Saved): Buffer {
  const b = brotliDecompressSync(readFileSync(join(DIR, 'answers', a.body_file)));
  if (createHash('sha256').update(b).digest('hex') !== a.body_sha256)
    throw new Error(`${a.body_file}: sha256`);
  return b;
}

// ---- The release catalog and record.py's catalog rule over it. ----
const fold = (w: string) =>
  w.length <= 3
    ? w
    : w.endsWith('ies')
      ? `${w.slice(0, -3)}y`
      : w.endsWith('oes')
        ? w.slice(0, -2)
        : w.endsWith('s') && !w.endsWith('ss')
          ? w.slice(0, -1)
          : w;
const wl = (t: string) => (t.toLowerCase().match(/[\p{L}\p{N}]+/gu) ?? []).map(fold);
const usdaRows = parseUsdaFoods(readFileSync(join(ROOT, 'prisma/data/usda-foods.jsonl.gz'))).map(
  (f) => ({
    id: `usda-row-${f.fdc_id}`,
    ...usdaFoodRow(f),
  }),
);
const seedRows = parseSeedFoods(
  readFileSync(join(ROOT, 'prisma/data/seed-foods.json'), 'utf8'),
).map((f, i) => ({
  id: `built-in-${i}`,
  ...seedFoodRow(f),
  sodium_mg: null,
  image_url: null,
}));
const catalog = [...seedRows, ...usdaRows].map((r) => ({
  r,
  words: wl(r.name),
  head: wl(r.name.split(',')[0]),
}));
function catalogAnswer(q: string) {
  const qw = wl(q).slice(0, 8);
  const hits: { m: number; lead: number; r: (typeof catalog)[number]['r'] }[] = [];
  for (const { r, words, head } of catalog) {
    let m: number;
    if (qw.length && qw.every((w) => words.includes(w))) m = 0;
    else if (
      qw.length &&
      qw.slice(0, -1).every((w) => words.includes(w)) &&
      words.some((n) => n.startsWith(qw[qw.length - 1]))
    )
      m = 1;
    else if (r.name.toLowerCase().includes(q.toLowerCase())) m = 2;
    else continue;
    const lead = qw.length && head.some((n) => n.startsWith(qw[0])) ? 0 : 1;
    hits.push({ m, lead, r });
  }
  hits.sort(
    (a, b) =>
      a.m - b.m ||
      a.lead - b.lead ||
      a.r.name.length - b.r.name.length ||
      (a.r.name < b.r.name ? -1 : a.r.name > b.r.name ? 1 : 0),
  );
  return hits.slice(0, 40).map(({ m, r }) => ({ ...r, word_match: m, created_by_user_id: null }));
}

function service() {
  const $queryRaw = jest.fn(async (strings: TemplateStringsArray, ...values: unknown[]) => {
    const sql = Prisma.sql(strings, ...values);
    if (!sql.sql.includes('"created_by_user_id" IS NULL')) return [];
    const contains = sql.values.find(
      (v) => typeof v === 'string' && v.startsWith('%') && v.endsWith('%'),
    );
    return catalogAnswer(String(contains).slice(1, -1));
  });
  const findMany = jest.fn(async () =>
    [...seedRows, ...usdaRows].map((r) => ({
      name: r.name,
      brand_or_restaurant: r.brand_or_restaurant,
    })),
  );
  return new FoodService(stub<PrismaService>({ $queryRaw, foodItem: { findMany } }));
}

describe('FOOD-SEARCH-FIX-BE U6: the 100 food-score rows ask what e7bc67f1 asks and keep their first result', () => {
  const env = process.env.USDA_API_KEY;
  afterAll(() => {
    if (env === undefined) delete process.env.USDA_API_KEY;
    else process.env.USDA_API_KEY = env;
  });

  it('every request has its saved answer, no row is corrected, and every first result is the one at e7bc67f1', async () => {
    process.env.USDA_API_KEY = 'food-score-saved-answers';
    const misses: string[] = [];
    const offBodies = new Map<string, Record<string, unknown>>();
    const fetchSpy = jest
      .spyOn(global, 'fetch')
      .mockImplementation(async (input: RequestInfo | URL) => {
        const key = answerKey(String(input));
        const a = saved[key];
        if (!a) {
          misses.push(key);
          throw new Error(`no saved answer for ${key}`);
        }
        const b = body(a);
        if (key.includes('openfoodfacts')) {
          for (const p of JSON.parse(b.toString('utf8')).products ?? [])
            offBodies.set(`off_${p.code || p._id}`, p);
        }
        return new Response(new Uint8Array(b), {
          status: a.status,
          headers: a.content_type ? { 'content-type': a.content_type } : {},
        });
      });
    try {
      const svc = service();
      const firsts: Record<string, string> = {};
      const corrected: string[] = [];
      const offRows: Row[] = [];
      for (const row of scoreRows.filter((r) => r.recorded)) {
        const a = stub<Answer>(await svc.search(row.typed, 50, 'score-viewer'));
        if (a.corrected_query !== undefined || a.did_you_mean) corrected.push(row.typed);
        const first = a.results[0];
        firsts[row.typed] = first
          ? `${first.name} | ${first.brand_or_restaurant ?? ''}`
          : '(no result)';
        offRows.push(...a.results.filter((r) => r.id.startsWith('off_')).map((r) => stub<Row>(r)));
      }
      expect(misses).toEqual([]);
      expect(corrected).toEqual([]);
      expect(firsts).toEqual(BASE_FIRSTS);

      // R1 measured over every Open Food Facts row these answers list.
      let marked = 0;
      for (const r of offRows) {
        const p = offBodies.get(r.id) as {
          serving_size?: string;
          serving_quantity?: unknown;
          nutriments?: Record<string, number>;
        };
        if (r.label_serving) {
          marked++;
          const kcalServing = Number(p.nutriments?.['energy-kcal_serving']);
          expect(r.serving_description).toBe(
            readableServing(String(p.serving_size).trim(), r.serving_size_grams),
          );
          expect(
            Math.abs((r.calories * r.serving_size_grams) / 100 - kcalServing),
          ).toBeLessThanOrEqual(0.1 * kcalServing);
        } else {
          expect([r.serving_description, r.serving_size_grams]).toEqual(['100g', 100]);
        }
        expect(r.nutrient_basis).toBe('PER_100G');
      }
      process.stdout.write(
        `\nFOOD-SEARCH-FIX-BE U6: ${offRows.length} Open Food Facts rows listed, ${marked} carry a checked label serving\n`,
      );
    } finally {
      fetchSpy.mockRestore();
    }
  }, 120_000);
});

// The first result (name | brand) e7bc67f1 gives for each recorded row (read by running this case there). CHAIN-FOODS-BE:
// the two rows that name Chick-fil-A and Subway start with the food of the chain's own menu since then, and
// FOOD-PORTION-WORDS-BE: the two of McDonald's with the same USDA food, for its whole portion.
const BASE_FIRSTS: Record<string, string> = {
  eggs: 'Egg, whole, raw | ',
  bacon: 'Bacon, pan-fried | ',
  ham: 'Ham, sliced, restaurant | ',
  'white rice': 'Rice, white, long grain, unenriched, raw | ',
  sausage: 'Sausage, turkey, fresh, raw | ',
  steak: 'Sauce, steak, tomato based | ',
  'chicken breast': 'Chicken breast, raw, skinless | ',
  'raw chicken breast': 'Chicken breast, raw, skinless | ',
  'chicken thigh': 'Chicken thigh, cooked, roasted | ',
  'ground beef 80/20': 'Ground beef, 80/20, raw | ',
  'ground beef 90/10': 'Ground beef, 90/10, raw | ',
  salmon: 'Salmon, Atlantic, cooked | ',
  tuna: 'Tuna, canned in water, drained | ',
  'egg white': 'Egg white, raw | ',
  'nonfat greek yogurt': 'Greek yogurt, plain, nonfat | ',
  'whole milk greek yogurt': 'Greek yogurt, plain, whole milk | ',
  'plain yogurt': 'Yogurt, plain, whole milk | ',
  'whole milk': 'Milk, whole, 3.25% fat | ',
  '2% milk': 'Milk, 2% fat | ',
  'skim milk': 'Milk, skim, nonfat | ',
  'almond milk': 'Almond milk, unsweetened | ',
  'cheddar cheese': 'Cheddar cheese | ',
  mozzarella: 'Cheese, mozzarella, nonfat | ',
  'cottage cheese': 'Cottage cheese, lowfat 2% | ',
  butter: 'Butter, salted | ',
  'olive oil': 'Olive oil, extra virgin | ',
  'coconut oil': 'Coconut oil | ',
  avocado: 'Avocado, raw | ',
  banana: 'Banana, raw | ',
  apple: 'Apple, raw, with skin | ',
  strawberries: 'Strawberries, raw | ',
  blueberries: 'Blueberries, raw | ',
  orange: 'Orange, raw | ',
  grapes: 'Grapes, raw | ',
  broccoli: 'Broccoli, raw | ',
  spinach: 'Spinach, raw | ',
  carrots: 'Carrots, raw | ',
  'sweet potato': 'Sweet potato, raw | ',
  potato: 'Potato, white, raw | ',
  tomato: 'Tomato, raw | ',
  onion: 'Onion, raw | ',
  'red bell pepper': 'Bell pepper, red, raw | ',
  oats: 'Oats, rolled, dry | ',
  'brown rice': 'Rice, brown, long grain, unenriched, raw | ',
  quinoa: 'Quinoa, cooked | ',
  pasta: 'Pasta, dry | ',
  'dry pasta': 'Pasta, dry | ',
  'white bread': 'Bread, white | ',
  'whole wheat bread': 'Bread, whole wheat | ',
  almonds: 'Almonds, raw | ',
  'peanut butter': 'Peanut butter, smooth | ',
  walnuts: 'Walnuts, raw | ',
  'black beans': 'Black beans, cooked | ',
  lentils: 'Lentils, raw | ',
  chickpeas: 'Chickpeas, cooked | ',
  tofu: 'Tofu, raw, regular, prepared with calcium sulfate | ',
  sugar: 'Sugar, granulated, white | ',
  honey: 'Honey | ',
  'maple syrup': 'Maple syrup, pure | ',
  flour: 'Flour, 00 | ',
  'whey protein': 'Whey protein powder | ',
  'pork tenderloin': 'Pork tenderloin, cooked | ',
  shrimp: 'Shrimp, cooked | ',
  cucumber: 'Cucumber, raw | ',
  'romaine lettuce': 'Lettuce, romaine, raw | ',
  mushrooms: 'Mushrooms, white, raw | ',
  hummus: 'Hummus, plain | ',
  'dark chocolate': 'Dark chocolate, 70-85% cacao | ',
  'ground turkey': 'Turkey, Ground, raw | ',
  'turkey breast': 'Turkey breast, pre-basted, meat and skin, cooked, roasted | ',
  'pork chop': 'Pork, chop, center cut, raw | ',
  'hard boiled egg': 'Egg, whole, cooked, hard-boiled | ',
  'scrambled eggs': 'Eggs, scrambled, frozen mixture | ',
  cod: 'Cod, Pacific or Alaskan, frozen, wild caught | ',
  tilapia: 'Fish, tilapia, raw | ',
  bagel: 'Bagels, egg | ',
  'flour tortilla': 'Wheat flour, white, tortilla mix, enriched | ',
  'corn tortilla': 'Tortillas, ready-to-bake or -fry, corn | ',
  'sweet corn': 'Corn, sweet, white, raw | ',
  'green beans': 'Beans, snap, green, raw | ',
  peas: 'Peas, green, raw | ',
  peanuts: 'Peanuts, raw | ',
  parmesan: 'Cheese, parmesan, hard | ',
  'cream cheese': 'Cream cheese, full fat, block | ',
  'cheese pizza': 'Pizza, cheese topping, thin crust, frozen, cooked | ',
  'french fries': 'Restaurant, family style, french fries | ',
  'orange juice': "Orange juice, raw (Includes foods for USDA's Food Distribution Program) | ",
  granola: 'Granola bar, soft, milk chocolate coated, peanut butter | ',
  watermelon: 'Watermelon, raw | ',
  pineapple: 'Pineapple, raw | ',
  mango: 'Mangos, raw | ',
  cauliflower: 'Cauliflower, raw | ',
  'big mac': "McDonald's Big Mac | McDonald's",
  'mcdonalds fries': "McDonald's French Fries, small | McDonald's",
  'chick fil a sandwich': 'Chick-fil-A Chicken Sandwich | Chick-fil-A',
  'taco bell taco': 'TACO BELL, Taco Salad | ',
  // ODD-NUMBER-BE: a dish without a pack's barcode is no longer listed; USDA's row is the one food-score/foods.json names.
  'wendys daves single': "WENDY'S, DAVE'S Hot 'N Juicy 1/4 LB, single | ",
  'subway turkey sub': 'Subway Oven-Roasted Turkey Sub, 6 inch | Subway',
  'pizza hut cheese pizza': 'PIZZA HUT 12" Cheese Pizza, Pan Crust | ',
  'kfc chicken strips': 'KFC, Crispy Chicken Strips | ',
};
