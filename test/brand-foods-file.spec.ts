// BRAND-LIST-BUILDER-BE: the brand list file (scripts/brand-foods/build.py) is checked in CI without downloading
// anything. test/fixtures/brand-foods is a cut of USDA's Branded Foods JSON download and of the Open Food Facts CSV
// export (scripts/brand-foods/cut-fixture.py: whole lines, unchanged). Each case runs build.py on that cut. Every
// number a row holds is checked against its own source cells under the live import's rules (food.service.ts
// mapUSDAFood and mapOpenFoodFactsProduct, rounded as scripts/usda-foods/build.py does, with JavaScript's own
// Math.round), and against food-truth.ts itself; no food number is typed here.
import { spawnSync } from 'child_process';
import { createHash } from 'crypto';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { basename, join } from 'path';
import { gunzipSync } from 'zlib';
import { checkBrandList } from '../scripts/load-brand-foods';
import { numbersCanBeTrue, withinHardCaps } from '../src/food/food-truth';

const ROOT = join(__dirname, '..');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const only = (dir: string) => join(FIXTURE, dir, readdirSync(join(FIXTURE, dir))[0]);
const USDA_FILE = only('usda-branded');
const OFF_FILE = only('off-us');

type N = number | null;
interface Row {
  source_key: string;
  barcode: string | null;
  name: string;
  brand: string | null;
  category: string | null;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  saturated_fat_g: N;
  fiber_g: N;
  sugar_g: N;
  sodium_mg: N;
  serving_description: string | null;
  serving_size_grams: N;
  energy_from: string;
  source_file_date: string;
}
type Example = Pick<
  Row,
  'source_key' | 'calories' | 'protein_g' | 'carbs_g' | 'fat_g' | 'fiber_g'
> & { alcohol_g: N; polyols_g: N };
interface Header {
  files: {
    source: string;
    name: string;
    url: string;
    date: string;
    sha256: string;
    bytes: number;
  }[];
  rows: number;
  rows_per_source: Record<string, number>;
  left_out: Record<string, Record<string, number>>;
  left_out_by_field?: Record<string, Record<string, Record<string, number>>>;
  serving: Record<string, number>;
  pack_names?: [string, number][];
  no_brand_names?: [string, number, string][];
  read_as_no_brand?: [string, number, string][];
  left_out_examples: Record<string, Example[]>;
  size: { rows: number; row_bytes: number; postgres_estimate: { total_bytes: number[] } };
}
interface Built {
  gz: Buffer;
  header: Header;
  rows: Row[];
  byKey: Map<string, Row>;
}

const SCRIPT = 'scripts/brand-foods/build.py';
function python(args: string[], script = SCRIPT): string {
  // A screen that is not UTF-8: the report still prints every name as it stands.
  const env = { ...process.env, PYTHONIOENCODING: 'ascii' };
  const r = spawnSync('python3', [script, ...args], {
    cwd: ROOT,
    encoding: 'utf8',
    env,
  });
  if (r.status !== 0)
    throw new Error(`build.py exited ${String(r.status)}: ${r.stderr}${r.error?.message ?? ''}`);
  return r.stdout;
}
function read(path: string): Built {
  const gz = readFileSync(path);
  const lines = gunzipSync(gz)
    .toString('utf8')
    .split('\n')
    .filter((l) => l !== '');
  const rows = lines.slice(1).map((l) => JSON.parse(l) as Row);
  return {
    gz,
    header: JSON.parse(lines[0]) as Header,
    rows,
    byKey: new Map(rows.map((r) => [r.source_key, r])),
  };
}
function build(): Built & { path: string } {
  const path = join(mkdtempSync(join(tmpdir(), 'brand-foods-')), 'brand-foods.jsonl.gz');
  python([join(FIXTURE, 'usda-branded'), join(FIXTURE, 'off-us'), path]);
  return { path, ...read(path) };
}
const sha256 = (b: Buffer) => createHash('sha256').update(b).digest('hex');

// Each fixture food as its own source cells say, read here without build.py.
interface Source {
  key: string;
  code: string;
  us: boolean;
  discontinued: boolean;
  name: string;
  kcal: [string, N][];
  kj: [string, N];
  protein: N;
  carbs: N;
  fat: N;
  saturated: N;
  fiber: N;
  sugar: N[];
  sodiumMg: N;
  alcoholG: number;
  polyolsG: number;
  lastModified: number;
  serving: { size: N; unit: string; household: string; labelKcal: N } | null;
}
const num = (v: unknown): N =>
  v === '' || v == null || !Number.isFinite(Number(v)) ? null : Number(v);
interface UsdaFood {
  fdcId: number;
  gtinUpc?: string;
  description?: string;
  marketCountry?: string;
  discontinuedDate?: string;
  foodNutrients: { nutrient: { id: number }; amount?: number }[];
  servingSize?: number;
  servingSizeUnit?: string;
  householdServingFullText?: string;
  labelNutrients?: { calories?: { value?: number } };
}
const usdaFoods = readFileSync(USDA_FILE, 'utf8')
  .split('\n')
  .filter((l) => l.startsWith('{"'))
  .map((l) => JSON.parse(l.replace(/,\s*$/, '')) as UsdaFood);
const usda: Source[] = usdaFoods.map((f) => {
  const n = (id: number) =>
    num(f.foodNutrients.find((x) => x.nutrient.id === id && num(x.amount) !== null)?.amount);
  return {
    key: `usda-branded:${f.fdcId}`,
    code: f.gtinUpc ?? '',
    name: (f.description ?? '').trim(),
    us: ['United States', 'US'].includes(f.marketCountry ?? ''),
    discontinued: !!f.discontinuedDate,
    kcal: [
      ['1008', n(1008)],
      ['2047', n(2047)],
      ['2048', n(2048)],
    ],
    kj: ['1062', n(1062)],
    protein: n(1003),
    carbs: n(1005),
    fat: n(1004),
    saturated: n(1258),
    fiber: n(1079),
    sugar: [n(2000), n(1063)],
    sodiumMg: n(1093),
    alcoholG: n(1018) ?? 0,
    polyolsG: n(1086) ?? 0,
    lastModified: 0,
    serving: {
      size: num(f.servingSize),
      unit: f.servingSizeUnit ?? '',
      household: (f.householdServingFullText ?? '').trim(),
      labelKcal: num(f.labelNutrients?.calories?.value),
    },
  };
});
const [offHead, ...offLines] = readFileSync(OFF_FILE, 'utf8')
  .split('\n')
  .filter((l) => l !== '');
// BRAND-PORTIONS-BE: the two fixture foods whose figures are a US label's numbers divided by the serving, worked out by
// hand: 300 kcal, 2.5 g, 80 g x 40 / 100 = 120, 1, 32; 67.6 kcal, 2.03 g x 148 / 100 = 100, 3. No other food's are.
const OFF_SERVINGS: Record<string, NonNullable<Source['serving']>> = {
  '0004656701320': { size: 40, unit: 'g', household: '1/4 cup', labelKcal: 120 },
  '0860129002152': { size: 148, unit: 'ml', household: '', labelKcal: 100 },
};
const offColumns = offHead.split('\t');
const off: Source[] = offLines.map((line) => {
  const cells = line.split('\t');
  const c = (k: string) => cells[offColumns.indexOf(k)] ?? '';
  return {
    key: `off:${c('code')}`,
    code: c('code'),
    name: c('product_name').trim(),
    discontinued: false,
    us: c('countries_tags').split(',').includes('en:united-states'),
    kcal: [['energy-kcal_100g', num(c('energy-kcal_100g'))]],
    kj: ['energy_100g', num(c('energy_100g'))],
    protein: num(c('proteins_100g')),
    carbs: num(c('carbohydrates_100g')),
    fat: num(c('fat_100g')),
    saturated: num(c('saturated-fat_100g')),
    fiber: num(c('fiber_100g')),
    sugar: [num(c('sugars_100g'))],
    // food.service.ts: sodium g x 1000 (:977); alcohol % by volume x 0.789 (:536-539).
    sodiumMg: num(c('sodium_100g')) === null ? null : Number(c('sodium_100g')) * 1000,
    alcoholG: (num(c('alcohol_100g')) ?? 0) * 0.789,
    polyolsG: num(c('polyols_100g')) ?? 0,
    lastModified: Number(c('last_modified_t')),
    serving: OFF_SERVINGS[c('code')] ?? null,
  };
});
// A code listed twice reads as its newest line (the later line on a tie), as build.py keeps it.
const sources = new Map<string, Source>();
for (const s of [...usda, ...off]) {
  if ((sources.get(s.key)?.lastModified ?? -1) <= s.lastModified) sources.set(s.key, s);
}
const gtin14 = (code: string) => code.replace(/^0+/, '').padStart(14, '0');

// The live rules (food.service.ts :851-873, scripts/usda-foods/build.py :187-223): each figure to 0.1 with Math.round
// (halves up), calories and sodium then whole; Energy kcal figures in order, else kJ / 4.184 (a 0 falls through).
const tenth = (x: number) => Math.round(x * 10) / 10;
const orNull = (x: N) => (x === null ? null : tenth(x) || null);
function liveNumbers(s: Source) {
  const kcal = s.kcal.find(([, v]) => v !== null && tenth(v) !== 0);
  const sodium = s.sodiumMg === null ? 0 : tenth(s.sodiumMg);
  return {
    calories: kcal
      ? Math.round(tenth(kcal[1]!))
      : s.kj[1] !== null
        ? Math.round(tenth(s.kj[1]) / 4.184)
        : 0,
    energy_from: kcal
      ? kcal[0]
      : s.kj[1] !== null
        ? s.kj[0]
        : [...s.kcal, s.kj].find(([, v]) => v !== null)![0],
    protein_g: tenth(s.protein!),
    carbs_g: tenth(s.carbs!),
    fat_g: tenth(s.fat!),
    saturated_fat_g: s.saturated === null ? null : tenth(s.saturated),
    fiber_g: orNull(s.fiber),
    sugar_g: s.sugar.map(orNull).find((v) => v !== null) ?? null,
    sodium_mg: sodium ? Math.round(sodium) : null,
  };
}
// The food row contract's 10% check: the label serving stays only when the source's own calories for it are within
// 10% of calories x serving / 100; otherwise null and null.
const UNITS: Record<string, string> = { g: 'g', GRM: 'g', GM: 'g', ml: 'ml', MLT: 'ml' };
function servingOff(s: Source, calories: number): number | null {
  const v = s.serving;
  if (!v || v.labelKcal === null || !UNITS[v.unit] || !v.size || tenth(v.size) <= 0) return null;
  const expected = (calories * v.size) / 100;
  return expected === 0
    ? v.labelKcal === 0
      ? 0
      : Infinity
    : Math.abs(v.labelKcal - expected) / expected;
}

let built: Built & { path: string };
beforeAll(() => {
  built = build();
});
const rowOf = (s: Source) => built.byKey.get(s.key);

describe('scripts/brand-foods/build.py — the brand list file from USDA Branded and Open Food Facts US', () => {
  it('line 1 names each download with its URL, date, sha256 and bytes, and every fixture food is a row or counted', () => {
    const { header, rows } = built;
    expect(header.files.map((f) => [f.source, f.name, f.url, f.date])).toEqual([
      [
        'usda-branded',
        'FoodData_Central_branded_food_json_2026-10-29.jsonl',
        'https://fdc.nal.usda.gov/fdc-datasets/FoodData_Central_branded_food_json_2026-10-29.zip',
        '2026-10-29',
      ],
      [
        'off',
        'en.openfoodfacts.org.products.2026-12-08.tsv',
        'https://static.openfoodfacts.org/data/en.openfoodfacts.org.products.csv.gz',
        '2026-12-08',
      ],
    ]);
    expect(header.files.map((f) => [f.sha256, f.bytes])).toEqual(
      [USDA_FILE, OFF_FILE].map((p) => [sha256(readFileSync(p)), statSync(p).size]),
    );
    expect([header.rows, header.size.rows]).toEqual([rows.length, rows.length]);
    const counted = (s: string) => Object.values(header.left_out[s]).reduce((a, b) => a + b, 0);
    expect(header.rows_per_source['usda-branded'] + counted('usda-branded')).toBe(usda.length);
    expect(header.rows_per_source.off + counted('off')).toBe(off.length);
    expect(rows.every((r) => sources.has(r.source_key))).toBe(true);
    for (const r of rows)
      expect(r.source_file_date).toBe(
        r.source_key.startsWith('off:') ? '2026-12-08' : '2026-10-29',
      );
    const text = gunzipSync(built.gz);
    expect(header.size.row_bytes).toBe(text.length - text.indexOf(10) - 1);
    expect(header.size.postgres_estimate.total_bytes.every((b) => b > 0)).toBe(true);
  });

  it('two builds of the same inputs give the same bytes: gzip mtime 0 and rows in source_key order', () => {
    const again = build();
    expect(sha256(again.gz)).toBe(sha256(built.gz));
    expect(built.gz.readUInt32LE(4)).toBe(0);
    const keys = built.rows.map((r) => r.source_key);
    expect(keys).toEqual([...keys].sort());
  });

  // Class-first: every rule that sets a kept row's numbers or serving, both sources alike, over every kept row.
  const CLASS: [string, (s: Source, r: Row) => unknown, (s: Source, r: Row) => unknown][] = [
    [
      'energy order, rounding, zero as null, OFF sodium g x 1000 (the live import)',
      (s) => liveNumbers(s),
      (_s, r) => ({
        calories: r.calories,
        energy_from: r.energy_from,
        protein_g: r.protein_g,
        carbs_g: r.carbs_g,
        fat_g: r.fat_g,
        saturated_fat_g: r.saturated_fat_g,
        fiber_g: r.fiber_g,
        sugar_g: r.sugar_g,
        sodium_mg: r.sodium_mg,
      }),
    ],
    [
      'each value within 0.1 g, 1 kcal or 1 mg of its source cell',
      () => [true, true],
      (s, r) => {
        const kcal =
          r.energy_from === s.kj[0]
            ? s.kj[1]! / 4.184
            : s.kcal.find(([k]) => k === r.energy_from)![1]!;
        const grams = [
          [r.protein_g, s.protein],
          [r.carbs_g, s.carbs],
          [r.fat_g, s.fat],
        ] as const;
        return [
          Math.abs(r.calories - kcal) <= 1,
          grams.every(([a, b]) => Math.abs(a - b!) <= 0.1) &&
            (r.sodium_mg === null || Math.abs(r.sodium_mg - s.sodiumMg!) <= 1),
        ];
      },
    ],
    [
      'the label serving: kept within 10%, else null and null; in ml for an ml product',
      (s, r) => {
        const o = servingOff(s, r.calories);
        if (o === null || o > 0.1) return [null, null];
        const unit = UNITS[s.serving!.unit];
        return [
          unit === 'ml' ? expect.stringMatching(/\u00a0ml\)?$/) : expect.any(String),
          tenth(s.serving!.size!),
        ];
      },
      (_s, r) => [r.serving_description, r.serving_size_grams],
    ],
    [
      'food-truth.ts numbersCanBeTrue holds, with the alcohol (OFF % x 0.789) and sugar alcohols the source lists',
      () => true,
      (s, r) => numbersCanBeTrue(r, s.alcoholG, s.polyolsG),
    ],
    [
      'one barcode normal form: GTIN-14 digits, or null',
      (s) =>
        /^\d{8,}$/.test(s.code) && gtin14(s.code).length === 14 && !/^0+$/.test(s.code)
          ? gtin14(s.code)
          : null,
      (_s, r) => r.barcode,
    ],
    [
      'name and brand: the source text, spaces folded',
      (s) => s.name.split(/\s+/).join(' '),
      (_s, r) => r.name,
    ],
  ];
  it.each(CLASS)('class rule: %s', (_name, want, got) => {
    expect(built.rows.length).toBeGreaterThan(0);
    for (const r of built.rows) {
      const s = sources.get(r.source_key)!;
      expect([r.source_key, got(s, r)]).toEqual([r.source_key, want(s, r)]);
    }
  });

  it('half up: a figure that lands on a half rounds up as Math.round does (Python round() goes to even)', () => {
    const half = (x: N) =>
      x !== null && Math.abs(((x * 10) % 1) - 0.5) < 1e-9 && Math.floor(x * 10) % 2 === 0;
    const hit = usda.filter(
      (s) => rowOf(s) && [s.protein, s.carbs, s.fat, s.fiber, s.saturated].some(half),
    );
    expect(hit.length).toBeGreaterThan(0);
    for (const s of hit) expect(rowOf(s)).toMatchObject(liveNumbers(s));
  });

  it('a label serving 10% off keeps it; one more than 10% off (under 20%) keeps null and null', () => {
    const off = (s: Source) => (rowOf(s) ? servingOff(s, rowOf(s)!.calories) : null);
    const near = usda.filter((s) => (off(s) ?? 0) > 0.07 && off(s)! <= 0.1);
    const over = usda.filter((s) => (off(s) ?? 0) > 0.1 && off(s)! <= 0.2);
    expect([near.length > 0, over.length > 0]).toEqual([true, true]);
    for (const s of near) expect(rowOf(s)!.serving_size_grams).toBe(tenth(s.serving!.size!));
    for (const s of over)
      expect([rowOf(s)!.serving_description, rowOf(s)!.serving_size_grams]).toEqual([null, null]);
    const allOver = usda.filter((s) => (off(s) ?? 0) > 0.1);
    const s = built.header.serving;
    const OVER = 'null: label calories more than 10% off';
    expect(
      (s[OVER] ?? 0) + (s[`${OVER}, label under 50 kcal (FDA rounds it to 5 kcal steps)`] ?? 0),
    ).toBe(allOver.length);
  });

  it('a label serving under 0.05 g (a 0.015 g tablet) would store 0 g: null and null, counted', () => {
    const tiny = usda.filter(
      (s) =>
        rowOf(s) &&
        s.serving?.labelKcal != null &&
        UNITS[s.serving.unit] &&
        s.serving.size! > 0 &&
        tenth(s.serving.size!) === 0,
    );
    expect(tiny.length).toBeGreaterThan(0);
    for (const s of tiny)
      expect([rowOf(s)!.serving_description, rowOf(s)!.serving_size_grams]).toEqual([null, null]);
    expect(built.header.serving['null: serving under 0.05 g or ml']).toBe(tiny.length);
  });

  it('an ml product: per 100 ml, the serving in ml, and the description says ml', () => {
    const ml = usda.filter(
      (s) => rowOf(s)?.serving_size_grams != null && UNITS[s.serving!.unit] === 'ml',
    );
    expect(ml.length).toBeGreaterThan(0);
    for (const s of ml) {
      const amount = `${tenth(s.serving!.size!)}\u00a0ml`;
      expect(rowOf(s)!.serving_description).toBe(
        s.serving!.household ? `${s.serving!.household} (${amount})` : amount,
      );
    }
  });

  it('kJ without kcal: calories are kJ / 4.184, rounded', () => {
    const kj = [...usda, ...off].filter(
      (s) => rowOf(s) && s.kcal.every(([, v]) => v === null) && s.kj[1] !== null,
    );
    expect(kj.length).toBeGreaterThan(0);
    for (const s of kj)
      expect([rowOf(s)!.calories, rowOf(s)!.energy_from]).toEqual([
        Math.round(tenth(s.kj[1]!) / 4.184),
        s.kj[0],
      ]);
  });

  it('alcohol: a wine is kept, its alcohol (% by volume x 0.789) counted at 7 kcal a gram', () => {
    const wine = off.filter(
      (s) => s.alcoholG > 0 && rowOf(s) && !numbersCanBeTrue(rowOf(s)!, 0, s.polyolsG),
    );
    expect(wine.length).toBeGreaterThan(0);
    for (const s of wine) expect(numbersCanBeTrue(rowOf(s)!, s.alcoholG, s.polyolsG)).toBe(true);
  });

  it('US only: OFF rows not tagged en:united-states, USDA rows sold elsewhere and discontinued ones are counted out', () => {
    const offOut = off.filter((s) => !s.us);
    const usdaOut = usda.filter((s) => !s.us && !s.discontinued);
    const gone = usda.filter((s) => s.discontinued);
    expect([offOut.length > 0, usdaOut.length > 0, gone.length > 0]).toEqual([true, true, true]);
    for (const s of [...offOut, ...usdaOut, ...gone]) expect(rowOf(s)).toBeUndefined();
    expect(built.header.left_out.off['not sold in the US']).toBe(offOut.length);
    expect(built.header.left_out['usda-branded']['not sold in the US']).toBe(usdaOut.length);
    expect(built.header.left_out['usda-branded'].discontinued).toBe(gone.length);
  });

  it('one row per barcode: a barcode in both sources keeps the USDA row, its leading zeros aside', () => {
    const pairs = off.filter(
      (o) =>
        o.us &&
        usda.some((u) => rowOf(u) && u.code !== o.code && gtin14(u.code) === gtin14(o.code)),
    );
    expect(pairs.length).toBeGreaterThan(0);
    for (const o of pairs) {
      const u = usda.find((x) => gtin14(x.code) === gtin14(o.code))!;
      expect([rowOf(o), rowOf(u)?.barcode]).toEqual([undefined, gtin14(o.code)]);
    }
    expect(built.header.left_out.off['barcode kept from USDA Branded']).toBe(pairs.length);
    const barcodes = built.rows.map((r) => r.barcode).filter((b) => b !== null);
    expect(new Set(barcodes).size).toBe(barcodes.length);
  });

  it('one row per code and barcode within a source: the newest stays, the older are counted out', () => {
    const groups = new Map<string, Source[]>();
    for (const o of off.filter((s) => s.us && /^\d{8,14}$/.test(s.code))) {
      groups.set(gtin14(o.code), [...(groups.get(gtin14(o.code)) ?? []), o]);
    }
    const twins = [...groups.values()].filter((g) => g.length > 1);
    // One barcode under two codes (leading zeros), and one code the export lists twice.
    expect(
      twins.some((g) => g[0].code !== g[1].code) && twins.some((g) => g[0].code === g[1].code),
    ).toBe(true);
    for (const g of twins) {
      const newest = g.reduce((a, b) => (b.lastModified >= a.lastModified ? b : a));
      const kept = built.rows.filter((r) => r.barcode === gtin14(newest.code));
      expect(kept.map((r) => r.source_key)).toEqual([newest.key]);
      expect(kept[0]).toMatchObject(liveNumbers(newest));
    }
    const older = twins.reduce((n, g) => n + g.length - 1, 0);
    expect(built.header.left_out.off['an older row on the same code or barcode']).toBe(older);
  });

  it("over 940 kcal per 100 g: left out and counted under the cap's own rule (food-truth.ts:84)", () => {
    const over = built.header.left_out_examples['over 940 kcal per 100 g'] ?? [];
    expect(over.length).toBeGreaterThan(0);
    const count = (k: string) => built.header.left_out[k]['over 940 kcal per 100 g'] ?? 0;
    expect(count('usda-branded') + count('off')).toBe(over.length);
    for (const e of over)
      expect([built.byKey.has(e.source_key), withinHardCaps(e), e.calories > 940]).toEqual([
        false,
        false,
        true,
      ]);
  });

  it('no protein, carbohydrate or fat figure: left out and counted, never read as 0 g', () => {
    const missing = [...usda, ...off].filter(
      (s) =>
        s.us &&
        !s.discontinued &&
        s.name &&
        [...s.kcal, s.kj].some(([, v]) => v !== null) &&
        [s.protein, s.carbs, s.fat].some((v) => v === null),
    );
    expect(missing.length).toBeGreaterThan(0);
    for (const s of missing) expect(rowOf(s)).toBeUndefined();
    const count = (k: string) =>
      built.header.left_out[k]['no protein, carbohydrate or fat figure'] ?? 0;
    expect(count('usda-branded') + count('off')).toBe(missing.length);
  });

  // OR-1210-17 item 3: the brand table's loader (b#1290, scripts/load-brand-foods.ts) refuses sodium over 100,000 mg
  // and sugar, saturated fat or fibre over 100 g per 100 g. The row's written (rounded) amount is judged, as the
  // loader reads it; an amount at the limit itself is kept.
  const LIMITS = { sodium_mg: 100000, sugar_g: 100, saturated_fat_g: 100, fiber_g: 100 } as const;
  const FIELDS = Object.keys(LIMITS) as (keyof typeof LIMITS)[];
  const IMPOSSIBLE =
    'an impossible amount: sodium over 100,000 mg, or sugar, saturated fat or fibre over 100 g';
  // A fixture food every earlier rule keeps: US, current, named, with energy and the three macros, numbers true.
  const keptBefore = (s: Source) =>
    s.us &&
    !s.discontinued &&
    s.name !== '' &&
    [...s.kcal, s.kj].some(([, v]) => v !== null) &&
    [s.protein, s.carbs, s.fat].every((v) => v !== null) &&
    numbersCanBeTrue(liveNumbers(s), s.alcoholG, s.polyolsG);
  const overLimit = (s: Source) => FIELDS.filter((k) => (liveNumbers(s)[k] ?? 0) > LIMITS[k]);

  it('an impossible amount (sodium over 100,000 mg; sugar, saturated fat or fibre over 100 g): left out and counted by source and field; the limit itself is kept', () => {
    const foods = [...usda, ...off].filter(keptBefore);
    const over = foods.filter((s) => overLimit(s).length > 0);
    const atLimit = foods.filter(
      (s) => overLimit(s).length === 0 && FIELDS.some((k) => liveNumbers(s)[k] === LIMITS[k]),
    );
    expect([
      ...['usda-branded:', 'off:'].map((p) => over.some((s) => s.key.startsWith(p))),
      over.some((s) => overLimit(s).length > 1),
      atLimit.length > 0,
    ]).toEqual([true, true, true, true]);
    for (const s of over) expect([s.key, rowOf(s)]).toEqual([s.key, undefined]);
    for (const s of atLimit) expect([s.key, rowOf(s) !== undefined]).toEqual([s.key, true]);
    const want: Record<string, Record<string, number>> = { 'usda-branded': {}, off: {} };
    for (const s of over) {
      const by = want[s.key.split(':')[0]];
      for (const k of overLimit(s)) by[k] = (by[k] ?? 0) + 1;
    }
    expect(built.header.left_out_by_field?.[IMPOSSIBLE]).toEqual(want);
    const count = (k: string) => built.header.left_out[k][IMPOSSIBLE] ?? 0;
    expect([count('usda-branded'), count('off')]).toEqual(
      ['usda-branded:', 'off:'].map((p) => over.filter((s) => s.key.startsWith(p)).length),
    );
  });

  // OR-1210-17 item 4: the loader takes a name of 1 to 500 characters, counted as JavaScript counts them (UTF-16
  // units: a character outside the BMP counts two), on the name as written (spaces folded).
  it('a name over 500 characters (JavaScript length, as the loader counts): left out and counted', () => {
    const LONG_NAME = 'a name over 500 characters';
    const long = [...usda, ...off].filter(
      (s) =>
        keptBefore(s) && overLimit(s).length === 0 && s.name.split(/\s+/).join(' ').length > 500,
    );
    expect(long.length).toBeGreaterThan(0);
    for (const s of long) expect([s.key, rowOf(s)]).toEqual([s.key, undefined]);
    const count = (k: string) => built.header.left_out[k][LONG_NAME] ?? 0;
    expect(count('usda-branded') + count('off')).toBe(long.length);
    expect(built.rows.filter((r) => r.name.length > 500).map((r) => r.source_key)).toEqual([]);
  });

  it('food-truth.ts the other way: every row left out for its numbers fails the TypeScript check', () => {
    const refused = built.header.left_out_examples['numbers food-truth.ts refuses'] ?? [];
    expect(refused.length).toBeGreaterThan(0);
    for (const e of refused) {
      expect([
        e.source_key,
        built.byKey.has(e.source_key),
        numbersCanBeTrue(e, e.alcohol_g ?? 0, e.polyols_g ?? 0),
      ]).toEqual([e.source_key, false, false]);
    }
  });

  it('the OFF-only cut (ODbL) holds every off: row of the list and no other', () => {
    const out = join(mkdtempSync(join(tmpdir(), 'brand-foods-off-')), 'brand-foods-off.jsonl.gz');
    python(['--off-only', built.path, out]);
    const lines = gunzipSync(readFileSync(out))
      .toString('utf8')
      .split('\n')
      .filter((l) => l !== '');
    const head = JSON.parse(lines[0]) as {
      files: { source: string }[];
      rows: number;
      from_list_sha256: string;
    };
    const want = built.rows.filter((r) => r.source_key.startsWith('off:'));
    expect(want.length).toBeGreaterThan(0);
    expect(lines.slice(1).map((l) => JSON.parse(l) as Row)).toEqual(want);
    expect([head.rows, head.files.map((f) => f.source), head.from_list_sha256]).toEqual([
      want.length,
      ['off'],
      sha256(built.gz),
    ]);
  });
});

// BRAND-PACK-NAME-BE: USDA names a food's maker (brandOwner) and the name on its pack (brandName). The row's brand
// (with subbrandName, USDA's second part of it) holds both, so a search for either finds it; the maker's words always stay (food-stores.ts reads "costco" there).
describe('build.py: the brand of a USDA row keeps the name on the pack with its maker', () => {
  type Food = UsdaFood & { brandOwner?: string; brandName?: string; subbrandName?: string };
  const foods = usdaFoods as Food[];
  /** build.py (or a copy of it, script) on these USDA foods and the fixture's Open Food Facts file (offBrands: its
   * brand cells by code). */
  function buildOf(
    list: object[],
    report: { printed?: string } = {},
    offBrands: Record<string, string> = {},
    script = SCRIPT,
  ): Built {
    const dir = mkdtempSync(join(tmpdir(), 'brand-pack-name-'));
    const usdaDir = join(dir, 'usda');
    mkdirSync(usdaDir);
    writeFileSync(
      join(usdaDir, basename(USDA_FILE)),
      list.map((f) => `${JSON.stringify(f)}\n`).join(''),
    );
    const offDir = join(dir, 'off');
    mkdirSync(offDir);
    const [code, brand] = ['code', 'brands'].map((k) => offColumns.indexOf(k));
    const offRows = offLines.map((line) => {
      const cells = line.split('\t');
      cells[brand] = offBrands[cells[code]] ?? cells[brand];
      return cells.join('\t');
    });
    writeFileSync(join(offDir, basename(OFF_FILE)), `${[offHead, ...offRows].join('\n')}\n`);
    report.printed = python([usdaDir, offDir, join(dir, 'out.jsonl.gz')], script);
    return read(join(dir, 'out.jsonl.gz'));
  }
  const word = (n: number, letter = 'x') => letter.repeat(n);

  // [case, food name, brandOwner, brandName, the row's brand, subbrandName]
  type Case = [string, string, string | undefined, string | undefined, string | null, string?];
  // USDA's own words for no brand: a brandOwner in test/fixtures/ls-1198r2 and a brandName in its live API (read
  // 2026-12-22, fdcId 2672037 of Dole Packaged Foods); the second is the brandOwner of this suite's fdcId 2182820.
  const FILLER = 'NOT A BRANDED ITEM';
  const FILLER_NZ = 'No Brand Owner supplied for New Zealand Data';
  const CASES: Case[] = [
    [
      'both: a maker and a pack name',
      'COOKIES',
      'Costco Companies Inc.',
      'KIRKLAND',
      'KIRKLAND, Costco Companies Inc.',
    ],
    [
      'both: spaces folded',
      'DIP',
      ' Wells  Select ',
      ' WHOLE   FOODS MARKET ',
      'WHOLE FOODS MARKET, Wells Select',
    ],
    [
      'both: the food name holds only one of its words',
      'PANTRY BREAD',
      'Target Stores',
      'MARKET PANTRY',
      'MARKET PANTRY, Target Stores',
    ],
    [
      'both: the food name holds it only inside a longer word',
      'SILKY TOFU',
      'Danone US, LLC',
      'SILK',
      'SILK, Danone US, LLC',
    ],
    [
      'both: the food name holds its words in a row, marks between them',
      'MARKET-PANTRY BREAD',
      'Target Stores',
      'MARKET PANTRY',
      'Target Stores',
    ],
    [
      'both: the food name holds its words apart',
      'PURE COCOA PROTEIN BAR',
      'Acme',
      'PURE PROTEIN',
      'PURE PROTEIN, Acme',
    ],
    [
      'both: the food name holds its words in another order',
      'PANTRY BREAD FROM THE MARKET',
      'Target Stores',
      'MARKET PANTRY',
      'MARKET PANTRY, Target Stores',
    ],
    [
      'both: the maker is only part of a longer word of the pack name',
      'BARS',
      'Acme',
      'ACMEX BARS',
      'ACMEX BARS, Acme',
    ],
    [
      'both: the words of the maker stand apart in the pack name',
      'BREAD',
      'Acme Farms',
      'THE ACME BEST FARMS',
      'THE ACME BEST FARMS, Acme Farms',
    ],
    [
      'both: the maker shares one word, so each name stays whole',
      'CHEESE',
      'Kraft Foods',
      'KRAFT SINGLES',
      'KRAFT SINGLES, Kraft Foods',
    ],
    [
      'both: a comma at the end of the pack name is not doubled',
      'TABLETS',
      'TC Heartland LLC',
      'SPLENDA,',
      'SPLENDA, TC Heartland LLC',
    ],
    [
      'in the food name, in any case: the maker alone',
      'Splenda Naturals Packets',
      'TC Heartland LLC',
      'SPLENDA',
      'TC Heartland LLC',
    ],
    [
      'in the maker, in any case: the maker alone',
      'OLIVES',
      'The Kroger Co.',
      'KROGER',
      'The Kroger Co.',
    ],
    [
      'the maker is inside the pack name: written once',
      'TUNA',
      'Bumble Bee',
      'BUMBLE BEE FOODS',
      'BUMBLE BEE FOODS',
    ],
    ['no maker', 'Oat, Original', '', 'Pacific', 'Pacific'],
    ['no maker, the pack name also in the food name', 'Lattini Milk', '  ', 'Lattini', 'Lattini'],
    ['no brandOwner field', 'OAT DRINK', undefined, 'Pacific', 'Pacific'],
    ['a maker that is only marks', 'OAT DRINK', '-', 'Pacific', 'Pacific'],
    ['a maker that is only marks and no pack name', 'OAT DRINK', '-', '', null],
    ['no brandName field', 'RICE', 'ATRY', undefined, 'ATRY'],
    ['an empty brandName', 'RICE', 'ATRY', '', 'ATRY'],
    ['a brandName of spaces', 'RICE', 'ATRY', '   ', 'ATRY'],
    ['a brandName that is only marks', 'RICE', 'ATRY', '***', 'ATRY'],
    ['only marks and no maker', 'RICE', '', '***', null],
    ['neither', 'RICE', undefined, undefined, null],
    [
      '500: exactly at the limit',
      'RICE',
      word(248),
      word(250, 'y'),
      `${word(250, 'y')}, ${word(248)}`,
    ],
    [
      '500: one over drops the last words of the pack name, never the maker',
      'RICE',
      word(248),
      `AB ${word(248, 'y')}`,
      `AB, ${word(248)}`,
    ],
    [
      '500: no room for the pack name leaves the maker alone',
      'RICE',
      word(499),
      'SPLENDA',
      word(499),
    ],
    [
      '500: a long pack name with no maker is cut at a whole word',
      'RICE',
      '',
      `AB ${word(498, 'y')}`,
      'AB',
    ],
    [
      '500: a maker that is too long alone is cut at a whole word',
      'RICE',
      `AB ${word(498)}`,
      '',
      'AB',
    ],
    [
      '500: the maker inside a pack name that is too long still stays',
      'RICE',
      'Acme',
      `BEST ${word(495, 'y')} ACME`,
      'BEST, Acme',
    ],
    [
      '500: counted as JavaScript counts (a letter outside the BMP is two)',
      'RICE',
      word(248),
      `AB ${'\u{20000}'.repeat(124)}`,
      `AB, ${word(248)}`,
    ],
    [
      'letters: an accent, in the maker in another case',
      'CHOCOLATE',
      'Nestl\u00e9 USA',
      'NESTL\u00c9',
      'Nestl\u00e9 USA',
    ],
    [
      'letters: another alphabet',
      'KEFIR',
      'Lifeway Foods',
      '\u041f\u0440\u043e\u0441\u0442\u043e',
      '\u041f\u0440\u043e\u0441\u0442\u043e, Lifeway Foods',
    ],
    [
      'letters: a name with no spaces between words',
      'TEA',
      'ITO EN',
      '\u304a\u30fc\u3044\u304a\u8336',
      '\u304a\u30fc\u3044\u304a\u8336, ITO EN',
    ],
    ['marks: an ampersand and an apostrophe', 'CANDY', 'Mars Inc.', "M&M'S", "M&M'S, Mars Inc."],
    [
      'marks: an apostrophe in the maker',
      'SNACK',
      "Sam's Club",
      "MEMBER'S MARK",
      "MEMBER'S MARK, Sam's Club",
    ],
    [
      'split: brandName then subbrandName',
      'COOKIES',
      'Costco Companies Inc.',
      'KIRKLAND',
      'KIRKLAND SIGNATURE, Costco Companies Inc.',
      'SIGNATURE',
    ],
    [
      'split: spaces folded',
      'COOKIES',
      'Costco Companies Inc.',
      ' KIRKLAND ',
      'KIRKLAND SIGNATURE, Costco Companies Inc.',
      '  SIGNATURE ',
    ],
    [
      'split: a subbrandName with no word of its own adds nothing',
      'COOKIES',
      'Costco Companies Inc.',
      'KIRKLAND SIGNATURE',
      'KIRKLAND SIGNATURE, Costco Companies Inc.',
      'Signature',
    ],
    [
      'split: a subbrandName that repeats the brandName is written once',
      'COOKIES',
      'Costco Companies Inc.',
      'KIRKLAND',
      'KIRKLAND SIGNATURE, Costco Companies Inc.',
      'KIRKLAND SIGNATURE',
    ],
    [
      'split: only a subbrandName',
      'COOKIES',
      'Costco Companies Inc.',
      '',
      'SIGNATURE, Costco Companies Inc.',
      'SIGNATURE',
    ],
    [
      'split: only a subbrandName, in the food name',
      'SIGNATURE COOKIES',
      'Costco Companies Inc.',
      undefined,
      'Costco Companies Inc.',
      'SIGNATURE',
    ],
    [
      'split: both parts in the food name',
      'KIRKLAND SIGNATURE BAR',
      'Costco Companies Inc.',
      'KIRKLAND',
      'Costco Companies Inc.',
      'SIGNATURE',
    ],
    [
      'split: one part in the food name keeps the whole pack name',
      'SIGNATURE BAR',
      'Costco Companies Inc.',
      'KIRKLAND',
      'KIRKLAND SIGNATURE, Costco Companies Inc.',
      'SIGNATURE',
    ],
    [
      'split: both parts in the food name, apart',
      'SIGNATURE BAR BY KIRKLAND',
      'Costco Companies Inc.',
      'KIRKLAND',
      'KIRKLAND SIGNATURE, Costco Companies Inc.',
      'SIGNATURE',
    ],
    ['split: both parts in the maker', 'BAR', 'Acme Gold Foods', 'ACME', 'Acme Gold Foods', 'GOLD'],
    [
      'split: the maker is inside the joined name',
      'BAR',
      'Acme Gold',
      'ACME',
      'ACME GOLD RESERVE',
      'GOLD RESERVE',
    ],
    ['split: no maker', 'BAR', '', 'KIRKLAND', 'KIRKLAND SIGNATURE', 'SIGNATURE'],
    [
      'split: a subbrandName that is only marks',
      'BAR',
      'Costco Companies Inc.',
      'KIRKLAND',
      'KIRKLAND, Costco Companies Inc.',
      '***',
    ],
    [
      'split: a brandName that is only marks',
      'BAR',
      'Costco Companies Inc.',
      '-',
      'SIGNATURE, Costco Companies Inc.',
      'SIGNATURE',
    ],
    [
      'split: 500, exactly at the limit',
      'RICE',
      word(248),
      'AB',
      `AB ${word(247, 'y')}, ${word(248)}`,
      word(247, 'y'),
    ],
    [
      'split: 500, one over uses the brandName alone',
      'RICE',
      word(248),
      'AB CD',
      `AB CD, ${word(248)}`,
      word(246, 'y'),
    ],
    [
      'split: 500, one over with no maker uses the brandName alone',
      'RICE',
      '',
      'AB CD',
      'AB CD',
      `EF ${word(492, 'y')}`,
    ],
    [
      'split: 500, one over uses the brandName alone, the maker inside it',
      'RICE',
      'Acme',
      `ACME ${word(495)}`,
      `ACME ${word(495)}`,
      'ZZ',
    ],
    [
      'filler: a pack name that says there is none',
      'PINEAPPLE',
      'Dole Packaged Foods, LLC',
      FILLER,
      'Dole Packaged Foods, LLC',
    ],
    [
      'filler: in any case and spacing',
      'PINEAPPLE',
      'Dole Packaged Foods, LLC',
      ' Not a  Branded item ',
      'Dole Packaged Foods, LLC',
    ],
    ['filler: a maker that says there is none', 'OAT DRINK', FILLER, 'Pacific', 'Pacific'],
    ['filler: a maker that says there is none, no pack name', 'OAT DRINK', FILLER, undefined, null],
    ['filler: both say there is none', 'OAT DRINK', FILLER, FILLER, null],
    [
      'filler: the maker words of New Zealand rows',
      'BEEF STICK',
      FILLER_NZ,
      "Jack Link's",
      "Jack Link's",
    ],
    [
      'filler: a subbrandName that says there is none',
      'BAR',
      'Costco Companies Inc.',
      'KIRKLAND',
      'KIRKLAND, Costco Companies Inc.',
      FILLER,
    ],
    [
      'filler: a brandName that says there is none, a real subbrandName',
      'BAR',
      'Costco Companies Inc.',
      FILLER,
      'SIGNATURE, Costco Companies Inc.',
      'SIGNATURE',
    ],
    ['filler: only the whole value is one', 'BAR', 'Acme', `${FILLER} CO`, `${FILLER} CO, Acme`],
    ['filler: with a full stop', 'BAR', 'Acme', `${FILLER}.`, 'Acme'],
    ['filler: a maker with a full stop', 'BAR', `${FILLER}.`, 'Pacific', 'Pacific'],
    ['filler: split over the two fields', 'BAR', 'Acme', 'NOT A', 'Acme', 'BRANDED ITEM'],
    [
      'filler: split over the two fields, no maker',
      'BAR',
      undefined,
      'NOT A BRANDED',
      null,
      'ITEM.',
    ],
    [
      'filler: a name that is not listed stays until a person lists it',
      'BAR',
      'TEST N/A',
      'NO TEST BRAND',
      'NO TEST BRAND, TEST N/A',
    ],
  ];
  let brands: Map<string, string | null>;
  const idOf = (i: number) => 9000001 + i;
  beforeAll(() => {
    // A fixture food that is kept, renamed for each case; no code, so no two share a barcode.
    const base = foods.find((f) => f.fdcId === 2316052)!;
    const list = CASES.map(([, description, brandOwner, brandName, , subbrandName], i) => ({
      ...base,
      fdcId: idOf(i),
      gtinUpc: undefined,
      description,
      brandOwner,
      brandName,
      subbrandName,
    }));
    brands = new Map(buildOf(list).rows.map((r) => [r.source_key, r.brand]));
  });
  it.each(CASES.map((c, i) => [c[0], i] as const))('brand: %s', (_name, i) => {
    expect(brands.get(`usda-branded:${idOf(i)}`)).toBe(CASES[i][4]);
  });

  // USDA documents these four cells as text. One that is not, a zero character (Postgres stores none) or half an
  // emoji (no UTF-8 file holds one) is read as nothing, so one odd food never stops the build or the load.
  type Kept = [name: string, brand: string | null];
  const ODD: [string, Record<string, unknown>, Kept | 'left out'][] = [
    ['a number as the pack name', { brandName: 365 }, ['NUTS', 'Acme']],
    ['a list as the pack name', { brandName: ['GOLD'] }, ['NUTS', 'Acme']],
    ['true as the pack name', { brandName: true }, ['NUTS', 'Acme']],
    ['a number as the second name', { subbrandName: 365 }, ['NUTS', 'GOLD, Acme']],
    ['a number as the maker', { brandOwner: 7 }, ['NUTS', 'GOLD']],
    ['an object as the maker', { brandOwner: { name: 'Acme' } }, ['NUTS', 'GOLD']],
    ['a number as the food name', { description: 365 }, 'left out'],
    ['a zero character in the pack name', { brandName: 'GO\u0000LD' }, ['NUTS', 'GOLD, Acme']],
    [
      'a zero character in the second name',
      { subbrandName: '\u0000RESERVE' },
      ['NUTS', 'GOLD RESERVE, Acme'],
    ],
    ['a zero character in the maker', { brandOwner: 'Acme\u0000' }, ['NUTS', 'GOLD, Acme']],
    ['a zero character in the food name', { description: 'NU\u0000TS' }, ['NUTS', 'GOLD, Acme']],
    ['only a zero character as the pack name', { brandName: '\u0000' }, ['NUTS', 'Acme']],
    ['only a zero character as the food name', { description: ' \u0000 ' }, 'left out'],
    ['the first half of an emoji', { brandName: 'GOLD \ud83c' }, ['NUTS', 'GOLD, Acme']],
    ['the second half, in the maker', { brandOwner: '\udf6a Acme' }, ['NUTS', 'GOLD, Acme']],
    ['the first half, in the second name', { subbrandName: '\ud83c' }, ['NUTS', 'GOLD, Acme']],
    ['the second half, in the food name', { description: 'NUTS\udf6a' }, ['NUTS', 'GOLD, Acme']],
    [
      'a whole emoji stays',
      { description: 'NUTS \ud83c\udf6a', brandName: 'GOLD \ud83c\udf6a' },
      ['NUTS \ud83c\udf6a', 'GOLD \ud83c\udf6a, Acme'],
    ],
  ];
  it.each(ODD)(
    'an odd cell, %s: the food is read and the loader takes the file',
    (_n, odd, want) => {
      const base = foods.find((f) => f.fdcId === 2316052)!;
      const cells = { description: 'NUTS', brandOwner: 'Acme', brandName: 'GOLD', ...odd };
      // One more food, so the list is never without a USDA food (that stops the build).
      const spare = { ...base, fdcId: idOf(0), gtinUpc: undefined, description: 'SPARE' };
      const { gz, header } = buildOf([{ ...base, ...cells }, spare]);
      const own = `usda-branded:${base.fdcId}`;
      const kept = checkBrandList(gz).filter((r) => r.source_key === own);
      expect(kept.map((r) => [r.name, r.brand])).toEqual(want === 'left out' ? [] : [want]);
      expect(header.left_out['usda-branded']['no name'] ?? 0).toBe(want === 'left out' ? 1 : 0);
    },
  );

  it('an Open Food Facts brand that says there is none reads as empty by the same rule; no other row changes', () => {
    const want: Record<string, [cell: string, brand: string | null]> = {
      '0023249011729': ['Not A Branded Item', null],
      '0020652005123': [' not a  branded item., Cedar Crest', 'Cedar Crest'],
      '0020133465894': ['***', null],
      '0860129002152': ['TEST N/A', 'TEST N/A'],
    };
    const off = ({ rows }: Built) => rows.filter((r) => r.source_key.startsWith('off:'));
    const cells = Object.entries(want).map(([code, [cell]]) => [code, cell]);
    const after = off(buildOf(foods, {}, Object.fromEntries(cells) as Record<string, string>));
    expect(after).toEqual(
      off(built).map((r) => ({ ...r, brand: (want[r.source_key.slice(4)] ?? [0, r.brand])[1] })),
    );
    expect(after.filter((r) => r.source_key.slice(4) in want)).toHaveLength(4);
  });

  it('the fixture: a pack name found nowhere else is in the brand, and a food with no maker has its pack name', () => {
    const brandOf = (id: number) => built.byKey.get(`usda-branded:${id}`)?.brand;
    expect([2316052, 2551708, 2652005, 2756265, 2757459, 577616].map(brandOf)).toEqual([
      'SPLENDA, TC Heartland LLC',
      'The Kroger Co.',
      'Dry Soda Co.',
      'Lattini',
      'Pacific',
      'ATRY',
    ]);
  });

  it('nothing but the brand changes: the same foods with no brandName give the same rows, order and counts', () => {
    const without = buildOf(
      foods.map((f) => ({ ...f, brandName: undefined, subbrandName: undefined })),
    );
    const rest = (b: Built) => b.rows.map((r) => ({ ...r, brand: null }));
    expect(rest(built)).toEqual(rest(without));
    const counts = ({ header: h }: Built) => [
      h.rows,
      h.rows_per_source,
      h.left_out,
      h.left_out_by_field,
      h.left_out_examples,
      h.serving,
    ];
    expect(counts(built)).toEqual(counts(without));
    const changed = built.rows.filter((r, i) => r.brand !== without.rows[i].brand);
    expect(changed.map((r) => r.source_key)).toEqual([
      'usda-branded:2316052',
      'usda-branded:2756265',
      'usda-branded:2757459',
    ]);
  });

  it('the report names the 40 most common pack names of the kept rows with their counts, most first, no filler', () => {
    const base = foods.find((f) => f.fdcId === 2316052)!;
    const names: [string, string?][] = [
      ...Array.from({ length: 41 }, (_, i): [string] => [`PACK ${10 + i}`]),
      ['ZETA'],
      ['ZETA'],
      ['ZETA'],
      ['KIRKLAND', 'SIGNATURE'],
      ['KIRKLAND', 'SIGNATURE'],
      ...Array.from({ length: 5 }, (): [string] => [FILLER]),
      ...Array.from({ length: 5 }, (): [string] => ['']),
    ];
    const list: Food[] = names.map(([brandName, subbrandName], i) => ({
      ...base,
      fdcId: idOf(i),
      gtinUpc: undefined,
      brandName,
      subbrandName,
    }));
    // A name the list drops (discontinued) and one on the older of two rows with one barcode are not counted.
    const gone = { brandName: 'ZETA', gtinUpc: '00012345678905' };
    list.push({ ...base, ...gone, fdcId: 8000001, discontinuedDate: '1/1/2020' });
    list.push({ ...base, ...gone, fdcId: 8000002, publicationDate: '1/1/2020' } as Food);
    list.push({
      ...base,
      ...gone,
      fdcId: 8000003,
      publicationDate: '1/1/2021',
      brandName: '',
    } as Food);
    const want = [
      ['ZETA', 3],
      ['KIRKLAND SIGNATURE', 2],
      ...Array.from({ length: 38 }, (_, i) => [`PACK ${10 + i}`, 1]),
    ];
    const report: { printed?: string } = {};
    expect(buildOf(list, report).header.pack_names).toEqual(want);
    expect((JSON.parse(report.printed!) as Header).pack_names).toEqual(want);
    expect(built.header.pack_names).toEqual([
      ['DRY', 1],
      ['KROGER', 1],
      ['Lattini', 1],
      ['Pacific', 1],
      ['SPLENDA', 1],
    ]);
  });

  describe('the names that say there is no brand, for a person to read before the load', () => {
    const base = foods.find((f) => f.fdcId === 2316052)!;
    const acme = (brandName: string, more: object = {}) => ({
      ...base,
      gtinUpc: undefined,
      description: 'NUTS',
      brandOwner: 'Acme',
      brandName,
      ...more,
    });
    const report: { printed?: string } = {};
    let list: Built;
    // Every name the list must hold: [name, foods, where it stands], most foods first, then by name. A name a person may
    // put into NO_BRAND one day has the word "test" in it here, so no case turns red that day.
    const WANT = [
      ['TEST N/A', 3, 'USDA maker'],
      ['NO TEST TEST BRAND', 2, 'USDA pack name'],
      ['TEST N/A', 2, 'Open Food Facts brand'],
      ['NO NAME', 1, 'USDA pack name'],
      ['No test brand specified.', 1, 'USDA maker'],
      ['TEST N/A', 1, 'USDA pack name'],
      ['TEST NONE', 1, 'USDA pack name'],
      ['Unknown test', 1, 'Open Food Facts brand'],
      ['misc test', 1, 'USDA pack name'],
    ];
    beforeAll(() => {
      const twins = { gtinUpc: '00012345678905' };
      const usdaList = [
        // 40 real names of three foods each: none of the names below is one of the 40 most common.
        ...Array.from({ length: 120 }, (_, i) => acme(`STORE ${10 + (i % 40)}`)),
        acme('NO TEST TEST BRAND'),
        acme('NO TEST', { subbrandName: 'TEST BRAND' }),
        acme('NO NAME'),
        acme('misc test'),
        acme('KIRKLAND', { subbrandName: 'TEST NONE' }),
        acme('TEST N/A', { brandOwner: 'TEST N/A' }),
        acme('PACIFIC', { brandOwner: 'TEST N/A' }),
        acme('', { brandOwner: ' TEST N/A ' }),
        acme('', { brandOwner: 'No test brand specified.' }),
        // Not in it: a name with one word more, one this script already reads as empty, and foods the list drops.
        acme('NO BRAND BAKERY'),
        acme(FILLER, { brandOwner: FILLER }),
        acme('NOT A', { subbrandName: 'BRANDED ITEM' }),
        acme('GENERIC', { discontinuedDate: '1/1/2020' }),
        acme('GENERIC', { ...twins, publicationDate: '1/1/2020' }),
        acme('GOLD', { ...twins, publicationDate: '1/1/2021' }),
      ];
      list = buildOf(
        usdaList.map((f, i) => ({ ...f, fdcId: idOf(i) })),
        report,
        {
          '0023249011729': 'TEST N/A',
          '0020652005123': 'TEST N/A,Cedar Crest',
          '0020133465894': 'Unknown test',
          '0860129002152': 'Not A Branded Item',
        },
      );
    });

    it('line 1 lists every pack name, maker and Open Food Facts brand made only of such words, at any count', () => {
      expect(list.header.no_brand_names).toEqual(WANT);
      expect(list.header.pack_names!.map(([name]) => name)).toEqual(
        Array.from({ length: 40 }, (_, i) => `STORE ${10 + i}`),
      );
    });

    it('nothing is dropped by itself: the foods keep those names', () => {
      const usdaRows = list.rows.filter((r) => r.source_key.startsWith('usda-branded:'));
      expect(usdaRows.slice(120, 129).map((r) => r.brand)).toEqual([
        'NO TEST TEST BRAND, Acme',
        'NO TEST TEST BRAND, Acme',
        'NO NAME, Acme',
        'misc test, Acme',
        'KIRKLAND TEST NONE, Acme',
        'TEST N/A',
        'PACIFIC, TEST N/A',
        'TEST N/A',
        'No test brand specified.',
      ]);
      const offBrand = (code: string) => list.byKey.get(`off:${code}`)!.brand;
      expect(['0023249011729', '0020652005123', '0020133465894'].map(offBrand)).toEqual([
        'TEST N/A',
        'TEST N/A',
        'Unknown test',
      ]);
    });

    it.each(['pack_names', 'no_brand_names', 'read_as_no_brand'] as const)(
      'the printed %s: one name a line with its count, under a line that says what to look for',
      (key) => {
        const lines = report.printed!.split('\n');
        const at = lines.indexOf(`"${key}": [`);
        expect(lines[at - 1]).toMatch(
          new RegExp(`^"${key}_look_for": ".*(says there is|that gave) no brand.*",$`),
        );
        const names = list.header[key]!;
        const printed = lines.slice(at + 1, at + 1 + names.length);
        expect(printed.map((l) => JSON.parse(l.replace(/\]?,?$/, ']')) as unknown)).toEqual(names);
        expect((JSON.parse(report.printed!) as Header)[key]).toEqual(names);
      },
    );

    it('a printed name reads as it stands on the pack, in any alphabet', () => {
      const accent: { printed?: string } = {};
      buildOf([acme('NESTL\u00c9 \u041f\u0440\u043e\u0441\u0442\u043e')], accent);
      expect(accent.printed).toContain('["NESTL\u00c9 \u041f\u0440\u043e\u0441\u0442\u043e", 1]');
    });

    it('the fixture has none', () => {
      expect(built.header.no_brand_names).toEqual([]);
    });
  });

  // BRAND-LOAD-3-BE (DECISION 7950299851 on growth-project-backend#1347): a real brand, or half a source, never goes
  // without a word.
  describe('before the load: no real brand and no half source goes in silence', () => {
    const base = foods.find((f) => f.fdcId === 2316052)!;
    const nuts = (brandOwner: unknown, brandName: unknown, more: object = {}) => ({
      ...base,
      gtinUpc: undefined,
      description: 'NUTS',
      brandOwner,
      brandName,
      ...more,
    });
    const times = <T>(n: number, food: T) => Array.from({ length: n }, () => food);
    const numbered = (list: object[]) => list.map((f, i) => ({ ...f, fdcId: idOf(i) }));
    const page = () => /\nTHE LOAD, [^]*?(?=\nThe OFF-only cut)/.exec(source())?.[0] ?? '';
    const source = () => readFileSync(join(ROOT, SCRIPT), 'utf8');
    /** A copy of the script with this text put in place of that one, which it holds once. */
    function scriptWith(from: string, to: string): string {
      expect(source().split(from)).toHaveLength(2);
      const path = join(mkdtempSync(join(tmpdir(), 'brand-load-3-')), 'build.py');
      writeFileSync(
        path,
        source().replace(from, () => to),
      );
      return path;
    }
    const KNOWN = "'No Brand Owner supplied for New Zealand Data'";
    const listing = (...entries: string[]) => scriptWith(KNOWN, [KNOWN, ...entries].join(', '));
    const usdaBrands = (b: Built) =>
      b.rows.filter((r) => r.source_key.startsWith('usda-branded:')).map((r) => r.brand);
    /** Four Open Food Facts foods of the fixture that the list keeps. */
    const OFF_CODES = ['0023249011729', '0020652005123', '0020133465894', '0860129002152'];
    const offCells = (...cells: string[]) =>
      Object.fromEntries(cells.map((cell, i) => [OFF_CODES[i], cell]));
    const offBrand = (b: Built, i: number) => b.byKey.get(`off:${OFF_CODES[i]}`)!.brand;

    it("the two seats' table: N/A and NO BRAND go, the real N.A. and No Brand stay and are still shown", () => {
      const b = buildOf(
        numbered([
          ...times(4, nuts('TEST N/A', 'PACIFIC')),
          ...times(3, nuts('Dole', 'NO TEST BRAND')),
          ...times(12, nuts('Acme', 'TEST N.A.')),
        ]),
        {},
        offCells('No Test Brand', 'No Test Brand', 'No Test Brand'),
        listing("'TEST N/A'", '["NO TEST BRAND", 3, "USDA pack name"]'),
      );
      expect(usdaBrands(b)).toEqual([
        ...times(4, 'PACIFIC'),
        ...times(3, 'Dole'),
        ...times(12, 'TEST N.A., Acme'),
      ]);
      expect([0, 1, 2].map((i) => offBrand(b, i))).toEqual(times(3, 'No Test Brand'));
      expect(b.header.no_brand_names).toEqual([
        ['TEST N.A.', 12, 'USDA pack name'],
        ['No Test Brand', 3, 'Open Food Facts brand'],
      ]);
      expect(b.header.read_as_no_brand).toEqual([
        ['TEST N/A', 4, 'USDA maker'],
        ['NO TEST BRAND', 3, 'USDA pack name'],
      ]);
    });

    it.each<[string, string, string[], string[]]>([
      ['N/A, in the script now', "'N/A'", ['N/A', 'n/a', 'N/a', 'N/A.', '(N/A)'], ['N.A. TEST']],
      [
        'a name alone: any letter case, marks at its ends; never other marks inside',
        "'TEST N/A'",
        ['TEST N/A', 'test n/a', 'TEST N/A.', '(Test N/A)', '"TEST N/A"'],
        ['TEST N.A.', 'TEST NA', 'TEST N A', 'TEST N-A', 'TEST N/A Foods'],
      ],
      ['Unknown: only the whole name', "'Unknown'", ['Unknown', 'UNKNOWN'], ['Unknown Brewing']],
      [
        "a line of the report: that name as written, in that place, not the maker's",
        '["TEST NONE", 1, "USDA pack name"]',
        [],
        ['TEST NONE', 'Test None', 'TEST-NONE'],
      ],
    ])('one entry takes one spelling: %s', (_name, entry, gone, stay) => {
      const makers = [...gone, ...stay];
      const b = buildOf(numbered(makers.map((m) => nuts(m, 'GOLD'))), {}, {}, listing(entry));
      expect(usdaBrands(b)).toEqual([
        ...gone.map(() => 'GOLD'),
        ...stay.map((name) => `GOLD, ${name}`),
      ]);
    });

    it('a pasted line of either list takes its pack name out: whole, as a second name, and split over the two', () => {
      const pasted = [
        '["TEST NONE", 2, "USDA pack name"]',
        '["TEST NULL TEST NIL", 1, "USDA pack name"]',
        '["DOES NOT APPLY", 1]',
      ];
      const list = [
        nuts('Acme', 'TEST NONE'),
        nuts('Acme', 'KIRKLAND', { subbrandName: 'TEST NONE' }),
        nuts('Acme', 'TEST NULL', { subbrandName: 'TEST NIL' }),
        nuts('Acme', 'DOES NOT APPLY'),
        nuts('Acme', 'Test None'),
      ];
      const b = buildOf(numbered(list), {}, {}, listing(...pasted));
      expect(usdaBrands(b)).toEqual(['Acme', 'KIRKLAND, Acme', 'Acme', 'Acme', 'Test None, Acme']);
      expect(b.header.read_as_no_brand).toEqual([
        ['TEST NONE', 2, 'USDA pack name'],
        ['DOES NOT APPLY', 1, 'USDA pack name'],
        ['TEST NULL TEST NIL', 1, 'USDA pack name'],
      ]);
    });

    it('as the page says: the lines of the report, copied under # PASTE HERE, take those names out of the next list', () => {
      const list = numbered([nuts('TEST N/A', 'TEST "NONE"'), nuts('Acme', 'NO NAME')]);
      const report: { printed?: string } = {};
      buildOf(list, report, offCells('Test None'));
      const lines = report.printed!.split('\n');
      const from = lines.indexOf('"no_brand_names": [');
      const copied = lines.slice(from + 1, from + 5).filter((l) => /test/i.test(l));
      expect(copied).toHaveLength(3);
      const here = /^ *# PASTE HERE\b.*$/m.exec(source())?.[0] ?? 'no line says # PASTE HERE';
      const comma = (l: string) => l.replace(/,?$/, ',');
      const b = buildOf(
        list,
        {},
        offCells('Test None'),
        scriptWith(here, [here, ...copied.map(comma)].join('\n')),
      );
      expect([...usdaBrands(b), offBrand(b, 0)]).toEqual([null, 'NO NAME, Acme', null]);
      expect(b.header.no_brand_names).toEqual([['NO NAME', 1, 'USDA pack name']]);
      expect(b.header.read_as_no_brand).toEqual([
        ['TEST "NONE"', 1, 'USDA pack name'],
        ['TEST N/A', 1, 'USDA maker'],
        ['Test None', 1, 'Open Food Facts brand'],
      ]);
    });

    it('read_as_no_brand: every brand cell that was not empty and gave no brand, its foods and its place', () => {
      const list = [
        nuts(FILLER, FILLER),
        nuts('Acme', 'NOT A', { subbrandName: 'BRANDED ITEM' }),
        nuts('Acme', FILLER, { subbrandName: FILLER }),
        nuts('Unknown', 'GOLD'),
        nuts('Acme', '***'),
        nuts('Acme', 'KIRKLAND', { subbrandName: '-' }),
        // A maker of one word that is over the loader's limit gives no brand either.
        nuts(word(501), undefined),
        // Not in it: an empty cell, a repeated name, a name the food's own name or the maker holds.
        nuts('', ' ', { subbrandName: null }),
        nuts(undefined, 'GOLD', { subbrandName: 'Gold' }),
        nuts('Acme Foods', 'ACME'),
        nuts('Acme', 'NUTS'),
        // Not counted: a food the list leaves out.
        nuts('N/A', 'N/A', { discontinuedDate: '1/1/2020' }),
        // Cells that are not text: one line a place, with the first one seen; an empty one says nothing.
        nuts({ name: 'Costco Companies Inc.' }, 'GOLD'),
        nuts({ name: 'Another' }, 'GOLD'),
        nuts('Acme', 365),
        nuts('Acme', 7, { subbrandName: ['X'] }),
        nuts('Acme', '\u0000'),
        nuts([], {}),
      ];
      const report: { printed?: string } = {};
      const b = buildOf(
        numbered(list),
        report,
        offCells('Unknown', ' ,***,N/A, Cedar Crest, Unknown', 'Not A Branded Item', ' '),
      );
      expect(b.header.read_as_no_brand).toEqual([
        ['NOT A BRANDED ITEM', 3, 'USDA pack name'],
        ['NOT TEXT, such as 365', 3, 'USDA pack name'],
        ['NOT TEXT, such as {"name": "Costco Companies Inc."}', 2, 'USDA maker'],
        ['***', 1, 'Open Food Facts brand'],
        ['***', 1, 'USDA pack name'],
        ['-', 1, 'USDA pack name'],
        ['N/A', 1, 'Open Food Facts brand'],
        ['NOT A BRANDED ITEM', 1, 'USDA maker'],
        ['Not A Branded Item', 1, 'Open Food Facts brand'],
        ['Unknown', 1, 'Open Food Facts brand'],
        ['Unknown', 1, 'USDA maker'],
        [word(501), 1, 'USDA maker'],
      ]);
      expect([1, 0, 2].map((i) => offBrand(b, i))).toEqual(['Cedar Crest', null, null]);
      expect(built.header.read_as_no_brand).toEqual([]);
    });

    it('every word of the word list is held: a name made only of it is shown to a person', () => {
      const WORDS = (
        'a applicable assigned available blank brand branded brands company data empty found generic given ' +
        'information item items known label listed maker manufacturer marca marque misc miscellaneous missing n na ' +
        'name nan nil no nobrand nom non noname none not null other own owner private product products provided sans ' +
        'sin specified stated store supplied tbd test un unbranded undefined unknown unspecified various without'
      ).split(' ');
      const b = buildOf(numbered(WORDS.map((w) => nuts(`${w} ${w}`, 'GOLD'))));
      expect(b.header.no_brand_names).toEqual(WORDS.map((w) => [`${w} ${w}`, 1, 'USDA maker']));
    });

    describe('the size of a whole list', () => {
      const FAR =
        /^"next": "STOP: (.*)\. TELL THE OPERATOR\. The steps .* top of scripts\/brand-foods\/build\.py\."$/;
      const last = (printed: string) => printed.trimEnd().split('\n').slice(-2);
      it('the report names it beside the rows, and says in capital letters that a list is far from it', () => {
        const report = { printed: '' };
        const b = buildOf(numbered([nuts('Acme', 'GOLD')]), report);
        const told = JSON.parse(report.printed) as Record<string, unknown>;
        expect(told.rows).toEqual(b.header.rows_per_source);
        expect(told.rows_expected).toEqual({ 'usda-branded': 414509, off: 488556 });
        const [next, end] = last(report.printed);
        const off = b.header.rows_per_source.off + b.header.left_out.off['no barcode'];
        expect(FAR.exec(next)?.[1]).toBe(
          `USDA HAS 1 FOODS, NOT NEAR 414,509; OPEN FOOD FACTS HAS ${off} FOODS, NOT NEAR 488,556`,
        );
        expect(end).toBe('}');
      });

      it.each<[number, boolean]>([
        [18, false],
        [17, true],
        [22, false],
        [23, true],
      ])('ten percent: %i foods where 20 are right', (n, far) => {
        const off = 12; // the fixture's Open Food Facts foods, when no USDA food has the barcode of one; one has none
        const script = scriptWith('{USDA: 414509, OFF: 488556}', `{USDA: 20, OFF: ${off}}`);
        const report = { printed: '' };
        const b = buildOf(numbered(times(n, nuts('Acme', 'GOLD'))), report, {}, script);
        expect(b.header.rows_per_source).toEqual({ 'usda-branded': n, off: off - 1 });
        const [next] = last(report.printed);
        if (far) expect(FAR.exec(next)?.[1]).toBe(`USDA HAS ${n} FOODS, NOT NEAR 20`);
        else
          expect(next).toMatch(
            /^"next": "Next: step \d\. The steps .* top of scripts\/brand-foods\/build\.py\."$/,
          );
      });

      it.each<[number, boolean]>([
        [89, true],
        [90, false],
        [110, false],
        [111, true],
      ])('ten percent, and not twelve: %i foods where 100 are right', (n, far) => {
        const script = scriptWith('{USDA: 414509, OFF: 488556}', '{USDA: 100, OFF: 12}');
        const report = { printed: '' };
        buildOf(numbered(times(n, nuts('Acme', 'GOLD'))), report, {}, script);
        expect(last(report.printed)[0].includes('STOP')).toBe(far);
      });

      it.each<[string, 'USDA' | 'Open Food Facts', () => [usda: string, off: string]]>([
        ['an empty USDA file', 'USDA', () => ['', readFileSync(OFF_FILE, 'utf8')]],
        [
          'a USDA file whose foods are all left out',
          'USDA',
          () => [
            `${JSON.stringify(nuts('Acme', 'GOLD', { marketCountry: 'New Zealand' }))}\n`,
            readFileSync(OFF_FILE, 'utf8'),
          ],
        ],
        [
          'an empty Open Food Facts file',
          'Open Food Facts',
          () => [readFileSync(USDA_FILE, 'utf8'), ''],
        ],
        [
          'an Open Food Facts file with its first line only',
          'Open Food Facts',
          () => [readFileSync(USDA_FILE, 'utf8'), `${offHead}\n`],
        ],
      ])('%s stops the build and writes no list', (_name, label, cells) => {
        const dir = mkdtempSync(join(tmpdir(), 'brand-load-3-none-'));
        const [usda, off] = cells();
        const files = [basename(USDA_FILE), basename(OFF_FILE)].map((f) => join(dir, f));
        writeFileSync(files[0], usda);
        writeFileSync(files[1], off);
        const out = join(dir, 'list.jsonl.gz');
        const run = () => python([...files, out]);
        expect(run).toThrow(new RegExp(`STOP: no food from ${label}\\b`));
        expect(readdirSync(dir)).not.toContain('list.jsonl.gz');
        writeFileSync(out, 'an older list');
        expect(run).toThrow(/an older list/);
        expect(readFileSync(out, 'utf8')).toBe('an older list');
      });
    });

    describe('the page: the steps at the top of the script', () => {
      it.each<[string, RegExp]>([
        [
          'first, before step 1: the live server holds the food search that reads the list',
          /^\nTHE LOAD, .*? First: the live server must hold growth-project-backend#1343\b.* 1\. /,
        ],
        [
          'the size of a whole list: USDA has one fixed file, so its number is exact',
          / 3\. Read "rows_found".* exactly 414,509 .* near 488,556 .*growth-project-backend#1291\. .*ends with STOP\./,
        ],
        [
          'the foods and their maker are looked at before a name is listed',
          / look at its foods and their maker first.* N\/A and NONE .*# PASTE HERE/,
        ],
        ['a real shop label stays', /real brand[^.]*\bNo Brand\b[^.]*: leave it\./],
        ['the names already taken out are read', /"read_as_no_brand".* NOT TEXT/],
        [
          'a number for a large KIRKLAND, and who decides after it',
          / Stop: kirkland has more than two foods for every ten of KIRKLAND SIGNATURE\. The operator decides if the load goes on\. Good: fewer/,
        ],
        [
          'an older list is never loaded',
          / 2\. .*After an error .* older list: never load it\..* 3\. /,
        ],
        [
          'the build prints nothing while it works; the load prints three lines first',
          / 2\. .*prints nothing until it is done\..* 3\. .* 8\. .*prints three lines, then nothing for some minutes; it is done when the line "brand_foods after" is there\..* 9\. /,
        ],
        [
          'the foods left out for their barcode are read, and why; the known number, and no sum by hand',
          / 3\. .*"left_out_no_barcode".* restaurant .* 32,484 of the 488,556 .*More than one in ten: the report ends with STOP\. .* 4\. /,
        ],
        [
          'the brands of the foods left out are read',
          / 3\. .* Read "left_out_brands", .* Good: nearly all are restaurants\. Stop: .* 4\. /,
        ],
        ['an emptied column is a stop', / 3\. .*"foods_with_a".* Stop: a 0 .* half .* 4\. /],
        [
          'the question for a name, and what is good after it',
          / 5\. .* Good: \[ \], .*names you decided to leave\..* Is this name, alone, a brand that one of these makers sells\? .* 6\. /,
        ],
        [
          'the check writes nothing: --dry-run, the address in quotes',
          / 7\. (?:(?! 8\. |--confirm).)* --database-url '<url>' --dry-run (?:(?! 8\. |--confirm).)* 8\. .* --confirm in place of --dry-run\./,
        ],
        [
          'the good answers of a second pass after the load',
          /A wrong name seen after the load: .*steps 2, 7 and 8 again\. Good this time: step 7 says 0 new; step 8 says 0 inserted, /,
        ],
        [
          'the way back',
          /To go back: stop and tell the operator\. .*owner's word.* emptied.* 24 hours more\./,
        ],
      ])('%s', (_name, says) => {
        expect(page().replace(/(?<!^)\s+/g, ' ')).toMatch(says);
      });

      it('its command counts KIRKLAND alone and KIRKLAND SIGNATURE, in any letter case', () => {
        const list = [
          ...times(3, nuts('Costco Companies Inc.', 'KIRKLAND')),
          nuts('Costco Companies Inc.', 'Kirkland'),
          nuts(undefined, 'Kirkland'),
          ...times(4, nuts('Costco Companies Inc.', 'KIRKLAND', { subbrandName: 'SIGNATURE' })),
          nuts('Costco Companies Inc.', 'Kirkland Signature'),
          nuts('Acme', 'KIRKLAND FARMS'),
          nuts('Acme', 'GOLD'),
        ];
        const dir = mkdtempSync(join(tmpdir(), 'brand-load-3-page-'));
        // USDA's packs only: people type Open Food Facts' brands by hand and often leave out "Signature".
        const { gz } = buildOf(numbered(list), {}, offCells('Kirkland', 'KIRKLAND', 'kirkland'));
        writeFileSync(join(dir, 'brand-foods.jsonl.gz'), gz);
        const [, command] = /^ *(gzip [^]*? uniq -ci)$/m.exec(page()) ?? [];
        const shown = spawnSync('bash', ['-c', command], { cwd: dir, encoding: 'utf8' }).stdout;
        const counts = shown
          .trim()
          .split('\n')
          .map((l) => l.trim().toLowerCase().split(/\s+/, 3));
        expect(counts).toEqual([
          ['5', 'brand:kirkland'],
          ['5', 'brand:kirkland', 'signature'],
        ]);
      });

      it('its command counts the foods of each maker of a name, so a real brand among fillers is seen', () => {
        const list = [
          ...times(3, nuts('Dole', 'NO TEST BRAND')),
          ...times(12, nuts('E-MART INC.', 'NO TEST BRAND')),
          nuts('E-MART INC.', 'No Test Brand'),
          nuts('Acme', 'NO TEST BRANDY'),
        ];
        const dir = mkdtempSync(join(tmpdir(), 'brand-load-3-page-'));
        const b = buildOf(numbered(list), {}, offCells('No Test Brand', 'No Test Brand'));
        writeFileSync(join(dir, 'brand-foods.jsonl.gz'), b.gz);
        const [, makers] = /^ *(gzip .* 'no name' .* uniq -c)$/m.exec(page()) ?? [];
        const run = spawnSync('bash', ['-c', makers.replace('no name', 'NO TEST BRAND')], {
          cwd: dir,
          encoding: 'utf8',
          env: { ...process.env, LC_ALL: 'C' },
        });
        const lines = run.stdout.split('\n').map((l) => l.trim());
        expect(lines.filter((l) => l !== '')).toEqual([
          '3 "brand":"NO TEST BRAND, Dole","category"',
          '12 "brand":"NO TEST BRAND, E-MART INC.","category"',
          '2 "brand":"No Test Brand","category"',
          '1 "brand":"No Test Brand, E-MART INC.","category"',
        ]);
      });

      it('its command shows the foods of every name the report lists', () => {
        const names: [string, object][] = [
          ['TEST NONE', nuts('Acme', 'KIRKLAND', { subbrandName: 'TEST NONE' })],
          ['(test nil)', nuts('Acme', '(test nil)')],
          ['[TEST N/A]', nuts('Acme', '[TEST N/A]')],
          ['"TEST N/A"', nuts('"TEST N/A"', 'GOLD')],
          ['***TEST NO BRAND***', nuts('Acme', '***TEST NO BRAND***')],
          ['-TEST NULL-', nuts('Acme', '-TEST NULL-')],
          ['TEST N\\A', nuts('Acme', 'TEST N\\A')],
          ['TEST NO MAKER', nuts('Test No Maker Foods', 'TEST NO MAKER')],
          [
            'TEST UNKNOWN',
            nuts('Acme', 'TEST UNKNOWN', { description: 'TEST UNKNOWN CHOCOLATE BAR' }),
          ],
          ['TEST NA', nuts('Acme', 'TEST NA')],
        ];
        const report: { printed?: string } = {};
        // And a food that only holds the letters of a listed name inside a longer word.
        const list = [...names.map(([, food]) => food), nuts('Contest Nabob', 'GOLD')];
        const dir = mkdtempSync(join(tmpdir(), 'brand-load-3-page-'));
        const b = buildOf(numbered(list), report);
        writeFileSync(join(dir, 'brand-foods.jsonl.gz'), b.gz);
        const [, command] = /Its foods:\n *(gzip .*\| head)$/m.exec(page()) ?? [];
        const [, makers] = /^ *(gzip .* 'no name' .* uniq -c)$/m.exec(page()) ?? [];
        const printed = b.header.no_brand_names!.map(([name]) => name);
        expect([...printed].sort()).toEqual(names.map(([name]) => name).sort());
        for (const [i, [name]] of names.entries()) {
          // The name as the report prints it, without the quotes around it.
          const typed = JSON.stringify(name).slice(1, -1);
          expect(report.printed).toContain(`["${typed}", 1, "USDA `);
          const run = (line: string) =>
            spawnSync('bash', ['-c', line.replace('no name', () => typed)], {
              cwd: dir,
              encoding: 'utf8',
            }).stdout.trim();
          const keys = run(command)
            .split('\n')
            .map((l) => (JSON.parse(l) as Row).source_key);
          expect([name, keys]).toEqual([name, [`usda-branded:${idOf(i)}`]]);
          const { brand } = b.byKey.get(keys[0])!;
          expect(run(makers)).toBe(`1 "brand":${JSON.stringify(brand)},"category"`);
        }
      });
    });
  });
});
