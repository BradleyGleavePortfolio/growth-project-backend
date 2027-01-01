/**
 * FIX-1290-1 F2 and F4 (b#1290 round 1; LS C1 and LO N 7678141452, 7677951105; LO C (edge) 7677951105): every row
 * refusal names its line and why, before anything is connected or written.
 *   F2 the refusals the loader already makes, each pinned by its exact line: a null calories, a 0 g serving, a blank
 *      brand, a 501-character category, an empty energy_from, a 0-led usda-branded key, a 15-digit barcode;
 *   F4 text Postgres cannot hold or no one can see is refused: a NUL anywhere in a text value, a value with nothing
 *      visible in it (only spaces, controls or format marks such as U+200B or U+0085), and a day before the year 0001.
 *      A brand of "-" has a visible mark and is still admitted.
 * Each case is the CI-shaped generated list (3 good rows) plus the bad row on line 5, run through main() with a
 * session that only counts; nothing connects to a database.
 */
import { join } from 'path';
import {
  BrandListRow,
  brandListText,
  generatedRows,
  writeGz,
} from '../fixtures/brand-table-be/brand-list';

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';

interface Statement {
  sql: string;
  values: unknown[];
}
interface Session {
  databaseName(): Promise<string>;
  tableSize(): Promise<{ rows: number; tableBytes: number; indexBytes: number }>;
  presentKeys(keys: string[]): Promise<number>;
  inTransaction<T>(
    fn: (writer: { write(s: Statement): Promise<unknown> }) => Promise<T>,
  ): Promise<T>;
  close(): Promise<void>;
}
interface LoaderModule {
  main(
    argv: string[],
    connect?: (url: string) => Session,
    log?: (line: string) => void,
  ): Promise<number>;
}

function loader(): LoaderModule {
  return require(join(ROOT, LOADER)) as LoaderModule;
}

async function load(extra: Partial<BrandListRow> & Record<string, unknown>) {
  const good = generatedRows(3);
  const bad = { ...good[0], source_key: 'usda-branded:9', ...extra };
  const file = writeGz('refusals.jsonl.gz', brandListText(good, [JSON.stringify(bad)]));
  const statements: Statement[] = [];
  let connects = 0;
  const session: Session = {
    databaseName: async () => 'brand_refusals',
    tableSize: async () => ({ rows: 0, tableBytes: 8192, indexBytes: 24576 }),
    presentKeys: async () => 0,
    inTransaction: (fn) =>
      fn({
        write: async (s) => {
          statements.push(s);
          return { inserted: 4, updated: 0 };
        },
      }),
    close: async () => undefined,
  };
  const lines: string[] = [];
  const code = await loader().main(
    ['node', LOADER, file, '--database-url', 'postgresql://fake/fake', '--confirm'],
    () => {
      connects += 1;
      return session;
    },
    (l) => lines.push(l),
  );
  return { code, lines, connects, statements };
}

const SERVING_WHY =
  'serving_description and serving_size_grams are not both null or a serving and its grams';

describe('FIX-1290-1 F2: each refusal names line 5 and why, and nothing connects', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['a null calories', { calories: null }, 'calories is not a number from 0 to 940'],
    ['a 0 g serving', { serving_description: '1 cup', serving_size_grams: 0 }, SERVING_WHY],
    ['a blank brand', { brand: '   ' }, 'brand is not null or text'],
    ['a 501-character category', { category: 'C'.repeat(501) }, 'category is not null or text'],
    ['an empty energy_from', { energy_from: '' }, 'energy_from is empty'],
    [
      'a 0-led usda-branded key',
      { source_key: 'usda-branded:0123' },
      'source_key is not "usda-branded:<fdcId>" or "off:<code>"',
    ],
    ['a 15-digit barcode', { barcode: '123456789012345' }, 'barcode is not null or 1 to 14 digits'],
  ];
  it.each(cases)('%s', async (_label, extra, why) => {
    const r = await load(extra);
    expect([r.code, r.lines, r.connects]).toEqual([1, [`[brand-foods] FAILED: line 5: ${why}`], 0]);
  });
});

describe('FIX-1290-1 F4: text no one can see or store, and a day before 0001, are refused', () => {
  const cases: [string, Record<string, unknown>, string][] = [
    ['a NUL inside a name', { name: 'Oat\u0000Bar' }, 'name is empty or not text'],
    [
      'a NUL inside a serving',
      { serving_description: '1\u0000cup', serving_size_grams: 30 },
      SERVING_WHY,
    ],
    ['a name of U+200B alone', { name: '\u200B' }, 'name is empty or not text'],
    ['a brand of U+0085 alone', { brand: '\u0085' }, 'brand is not null or text'],
    [
      'a category of format and control marks only',
      { category: '\u200D\u2060\u0007 ' },
      'category is not null or text',
    ],
    ['an energy_from of U+FEFF alone', { energy_from: '\uFEFF' }, 'energy_from is empty'],
    [
      'a day in the year 0000',
      { source_file_date: '0000-01-01' },
      'source_file_date is not a day (YYYY-MM-DD)',
    ],
  ];
  it.each(cases)('%s', async (_label, extra, why) => {
    const r = await load(extra);
    expect([r.code, r.lines, r.connects]).toEqual([1, [`[brand-foods] FAILED: line 5: ${why}`], 0]);
  });

  it('a brand of "-" and a day in the year 0001 are admitted and handed to the writer', async () => {
    const r = await load({ brand: '-', source_file_date: '0001-01-01' });
    expect([r.code, r.connects, r.statements.length]).toEqual([0, 1, 1]);
    // The rows of one write are its one value (LIST-LOAD-GENTLE-BE).
    const rows = JSON.parse(String(r.statements[0].values[0])) as Partial<BrandListRow>[];
    expect(rows[rows.length - 1]).toMatchObject({
      source_key: 'usda-branded:9',
      brand: '-',
      source_file_date: '0001-01-01',
    });
    expect(r.lines.some((l) => l.startsWith('[brand-foods] FAILED'))).toBe(false);
  });
});
