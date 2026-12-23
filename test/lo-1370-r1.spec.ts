/** LO lens, growth-project-backend#1370 round 1: what a client reads, and what the person who runs the load reads. */
import { spawnSync } from 'child_process';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { brotliDecompressSync, gunzipSync } from 'zlib';
import { BrandFoodsSession, main } from '../scripts/load-brand-foods';

const ROOT = join(__dirname, '..');
const SCRIPT = join(ROOT, 'scripts/brand-foods/build.py');
const FIXTURE = join(ROOT, 'test/fixtures/brand-foods');
const [OFF_NAME] = readdirSync(join(FIXTURE, 'off-us'));
const [head] = readFileSync(join(FIXTURE, 'off-us', OFF_NAME), 'utf8').split('\n');
type Cells = Record<string, string>;
type Row = Record<string, string | number | null>;
const say: string[] = [];
const log = (s: string) => say.push(`LO ${s}`);
afterAll(() => process.stdout.write(`${say.join('\n')}\n`));

function build(products: Cells[]) {
  const dir = mkdtempSync(join(tmpdir(), 'lo1370-'));
  mkdirSync(join(dir, 'off'));
  const line = (p: Cells) =>
    head.split('\t').map((k) => p[k] ?? (k === 'countries_tags' ? 'en:united-states' : '')).join('\t');
  writeFileSync(join(dir, 'off', OFF_NAME), `${[head, ...products.map(line)].join('\n')}\n`);
  const out = join(dir, 'list.jsonl.gz');
  const r = spawnSync('python3', [SCRIPT, join(FIXTURE, 'usda-branded'), join(dir, 'off'), out], { encoding: 'utf8' });
  expect([r.status, r.stderr]).toEqual([0, '']);
  const rows = gunzipSync(readFileSync(out)).toString('utf8').trimEnd().split('\n').slice(1).map((l) => JSON.parse(l) as Row);
  return { out, report: JSON.parse(r.stdout), off: rows.filter((x) => String(x.source_key).startsWith('off:')) };
}
/** A label's numbers for one portion, divided by its g or ml, as the site keeps them. */
const typed = ([kcal, p, f, c]: number[], divisor: number, cells: Cells): Cells => ({
  code: '0756702132708', product_name: 'Food', brands: 'Brand',
  'energy-kcal_100g': String(Number(((kcal * 100) / divisor).toPrecision(15))),
  proteins_100g: String(Number(((p * 100) / divisor).toPrecision(15))),
  fat_100g: String(Number(((f * 100) / divisor).toPrecision(15))),
  carbohydrates_100g: String(Number(((c * 100) / divisor).toPrecision(15))),
  ...cells,
});
const per = (r: Row, k: string) => (Number(r[k]) * Number(r.serving_size_grams ?? 0)) / 100;
const phone = (r: Row) =>
  `${r.serving_description ?? '100 g'}, ${Math.round(r.serving_size_grams ? per(r, 'protein_g') : Number(r.protein_g))} g protein; ${Math.round(r.serving_size_grams ? per(r, 'calories') : Number(r.calories))}`;

describe('the four bottles, typed by me from the makers labels', () => {
  it.each<[string, number, number[]]>([
    ['Core Power 26 g', 414, [170, 26, 4.5, 8]],
    ['Core Power Elite, vanilla', 414, [230, 42, 3.5, 8]],
    ['Core Power Elite, chocolate', 414, [230, 42, 3.5, 9]],
    ['Nutrition Plan, chocolate', 340, [150, 30, 2.5, 4]],
  ])('%s', (name, ml, label) => {
    for (const text of [`1 bottle (${ml} ml)`, `1 bottle (${ml} g)`, `${ml} ml (1 bottle)`, `${ml}mL`]) {
      const [r] = build([typed(label, ml, { serving_size: text })]).off;
      log(`${name} "${text}" -> ${phone(r)}`);
      expect(r.serving_size_grams).toBe(ml);
      expect(Math.round(per(r, 'protein_g'))).toBe(label[1]);
      expect(Math.abs(per(r, 'calories') - label[0]) / label[0]).toBeLessThan(0.01);
    }
  });
});

it('ice cream sold by fluid ounces, its grams beside them: what a client reads', () => {
  for (const [text, g] of [['1 bar (3 fl oz) (72 g)', 72], ['1 bar (4 fl oz / 81 g)', 81], ['1/2 cup (4 fl oz) (65 g)', 65],
    ['2 scoops (62 g) in 8 fl oz water', 62], ['1 bar (81 g)', 81]] as [string, number][]) {
    const [r] = build([typed([240, 3, 18, 21], g, { serving_size: text })]).off;
    log(`"${text}" -> ${phone(r)}`);
  }
});

it('two turkeys this repo recorded: calories divided by the portion, protein typed per 100 g', () => {
  const found: Record<string, Row> = {};
  const walk = (o: unknown): void => {
    if (Array.isArray(o)) o.forEach(walk);
    else if (o && typeof o === 'object') {
      const x = o as Record<string, unknown>;
      if (['4099100021165', '0022655716006', '0643843714477'].includes(String(x.code)) && x.nutriments) found[String(x.code)] = x as Row;
      Object.values(x).forEach(walk);
    }
  };
  const bodies = join(ROOT, 'test/food-score/answers/bodies');
  for (const f of readdirSync(bodies)) {
    const t = brotliDecompressSync(readFileSync(join(bodies, f))).toString();
    if (/4099100021165|0022655716006|0643843714477/.test(t)) walk(JSON.parse(t));
  }
  for (const [code, x] of Object.entries(found)) {
    const n = x.nutriments as unknown as Record<string, number>;
    const cells: Cells = { code, product_name: String(x.product_name), brands: String(x.brands), serving_size: String(x.serving_size) };
    for (const k of ['energy-kcal_100g', 'proteins_100g', 'fat_100g', 'carbohydrates_100g']) cells[k] = String(n[k] ?? '');
    const b = build([cells]);
    log(`${code} ${x.product_name} ${x.serving_size} ${cells['energy-kcal_100g']} kcal, ${cells.proteins_100g} g protein, ${cells.fat_100g} g fat per 100 -> ${b.off[0] ? phone(b.off[0]) : 'left out'} ${JSON.stringify(b.report.servings.off)}`);
  }
  expect(Object.keys(found).length).toBe(3);
});

it('a load that breaks off after the rows are in and before the last line', async () => {
  const { out } = build([typed([230, 42, 3.5, 9], 414, { serving_size: '1 bottle (414 ml)' })]);
  const table = new Set<string>();
  let sizes = 0;
  const session = (breaks: boolean): BrandFoodsSession => ({
    databaseName: async () => 'throwaway',
    tableSize: async () => {
      sizes += 1;
      if (breaks && sizes === 2) throw new Error('the connection is gone');
      return { rows: table.size, tableBytes: 1, indexBytes: 1 };
    },
    presentKeys: async () => 0,
    inTransaction: async (fn) => {
      const staged = new Set<string>();
      const r = await fn({
        write: async (s) => {
          const keys = s.values.filter((v): v is string => typeof v === 'string' && /^(off|usda-branded):\d+$/.test(v));
          const fresh = keys.filter((k) => !table.has(k));
          fresh.forEach((k) => staged.add(k));
          return { inserted: fresh.length, updated: 0 };
        },
      });
      staged.forEach((k) => table.add(k));
      return r;
    },
    close: async () => undefined,
  });
  for (const breaks of [true, false]) {
    const lines: string[] = [];
    const code = await main(['node', 'x', out, '--database-url', 'postgresql://localhost/x', '--confirm'], () => session(breaks), (l) => lines.push(l));
    log(`${breaks ? 'first' : 'second'} run: exit ${code}, rows in the table ${table.size}: ${lines.join(' / ')}`);
  }
});
