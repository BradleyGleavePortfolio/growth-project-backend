/**
 * BRAND-TABLE-BE: scripts/load-brand-foods.ts without Postgres.
 *   A1 without --database-url or --confirm it exits 2 naming the flag and opens no connection (spawned as an
 *      operator runs it, through ts-node transpile-only, against a local socket that counts connections);
 *   A2 a bad row is refused by its line number before anything is handed to the writer, and a row OPERATOR RULING
 *      OR-1210-17 admits (an off: key of up to 40 digits, calories up to 940 per 100 g) is handed to the writer;
 *   A3 no write holds more rows than the set batch size, and every write is keyed on source_key;
 *   A4 --dry-run on a brand_foods of fewer than 1,000 rows estimates with CI's measured 376 bytes a row (Z1) and
 *      hands nothing to the writer.
 * The loader is loaded by a path resolved at run time, so this file compiles before the loader exists.
 */
import { spawn } from 'child_process';
import { createServer, Server, Socket } from 'net';
import { join } from 'path';
import {
  brandListText,
  fixtureLines,
  generatedRows,
  writeGz,
} from '../fixtures/brand-table-be/brand-list';

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const SPAWN_MS = 50_000;
/** 40 digits: the longest off: code OR-1210-17 admits. */
const DIGITS_40 = '1234567890'.repeat(4);

interface Statement {
  sql: string;
  values: unknown[];
}
interface Writer {
  write(statement: Statement): Promise<{ inserted: number; updated: number }>;
}
interface Session {
  databaseName(): Promise<string>;
  tableSize(): Promise<{ rows: number; tableBytes: number; indexBytes: number }>;
  presentKeys(keys: string[]): Promise<number>;
  inTransaction<T>(fn: (writer: Writer) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
interface LoaderModule {
  BATCH_SIZE: number;
  main(
    argv: string[],
    connect?: (url: string) => Session,
    log?: (line: string) => void,
  ): Promise<number>;
}

function loader(): LoaderModule {
  return require(join(ROOT, LOADER)) as LoaderModule;
}

/** The INSERT's column list, so a statement's rows can be counted from its bound values. */
function columnsOf(s: Statement): string[] {
  const list = /INSERT INTO "brand_foods" \(([^)]*)\)/.exec(s.sql)?.[1] ?? '';
  return list.split(',').map((c) => c.trim().replace(/"/g, ''));
}

/** A session that records every call and every statement, and never touches a database. */
function fakeSession() {
  const calls: string[] = [];
  const statements: Statement[] = [];
  const session: Session = {
    databaseName: async () => (calls.push('databaseName'), 'fake_db'),
    tableSize: async () => (
      calls.push('tableSize'),
      { rows: 0, tableBytes: 8192, indexBytes: 24576 }
    ),
    presentKeys: async () => (calls.push('presentKeys'), 0),
    inTransaction: async (fn) => {
      calls.push('inTransaction');
      return fn({
        write: async (s) => {
          statements.push(s);
          return { inserted: s.values.length / columnsOf(s).length, updated: 0 };
        },
      });
    },
    close: async () => void calls.push('close'),
  };
  const connects: string[] = [];
  const connect = (url: string) => (connects.push(url), session);
  return { calls, statements, connect, connects };
}

interface Run {
  code: number | null;
  out: string;
}

/** Runs the loader as an operator would, in its own process. */
function spawnLoader(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn('node', ['-r', 'ts-node/register/transpile-only', LOADER, ...args], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: '', DIRECT_URL: '' },
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), SPAWN_MS - 5_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

describe('BRAND-TABLE-BE: the loader refuses to run without its two flags (A1)', () => {
  let server: Server;
  let port = 0;
  const sockets: Socket[] = [];
  let file = '';
  beforeAll(async () => {
    file = writeGz('a1.jsonl.gz', fixtureLines().join('\n') + '\n');
    server = createServer((s) => {
      sockets.push(s);
      s.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const url = () => `postgresql://brand_a1:brand_a1@127.0.0.1:${port}/brand_a1`;
  it.each([
    ['no flags at all', '--database-url', () => [file]],
    ['--confirm without --database-url', '--database-url', () => [file, '--confirm']],
    ['--database-url without --confirm', '--confirm', () => [file, '--database-url', url()]],
    ['--dry-run without --database-url', '--database-url', () => [file, '--dry-run']],
    ['--database-url with no value', '--database-url', () => [file, '--confirm', '--database-url']],
  ])(
    'A1 %s: exit 2 naming %s, no connection',
    async (_label, flag, args) => {
      const before = sockets.length;
      const r = await spawnLoader(args());
      expect([r.code, r.out]).toEqual([2, expect.stringContaining(flag)]);
      expect(r.out).toMatch(/^\[brand-foods\] usage: /m);
      expect(r.out).not.toContain('brand_a1:brand_a1');
      expect(sockets.length).toBe(before);
    },
    SPAWN_MS,
  );

  it(
    'A1 an unknown flag: exit 2 naming it, no connection',
    async () => {
      const before = sockets.length;
      const r = await spawnLoader([file, '--database-url', url(), '--confirm', '--force']);
      expect([r.code, r.out]).toEqual([2, expect.stringContaining('--force')]);
      expect(sockets.length).toBe(before);
    },
    SPAWN_MS,
  );
});

describe('BRAND-TABLE-BE: every row is checked before the first write (A2)', () => {
  const good = generatedRows(1201);
  const argv = (file: string) => [
    'node',
    LOADER,
    file,
    '--database-url',
    'postgresql://fake/fake',
    '--confirm',
  ];
  const bad: [string, string][] = [
    [
      'a name that is empty',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', name: ' ' }),
    ],
    [
      'calories that are not a number',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', calories: '59' }),
    ],
    [
      'calories over 940 per 100 g',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', calories: 941 }),
    ],
    [
      'protein over 100 g per 100 g',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', protein_g: 100.5 }),
    ],
    [
      'a missing fat figure (never read as 0 g)',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', fat_g: null }),
    ],
    ['a source key of another kind', JSON.stringify({ ...good[0], source_key: 'fdc:9' })],
    ['a source key listed twice', JSON.stringify({ ...good[0] })],
    [
      'a barcode with letters',
      JSON.stringify({ ...good[0], source_key: 'off:9', barcode: '04123A' }),
    ],
    [
      'a serving with no grams',
      JSON.stringify({
        ...good[0],
        source_key: 'off:9',
        serving_description: '1 cup',
        serving_size_grams: null,
      }),
    ],
    [
      'a date that is not a day',
      JSON.stringify({ ...good[0], source_key: 'off:9', source_file_date: '2026-13-40' }),
    ],
    ['a line that is not JSON', '{"source_key": "off:9", '],
    [
      'an off: key of 41 digits',
      JSON.stringify({ ...good[0], source_key: `off:${DIGITS_40}1`, barcode: null }),
    ],
    [
      'an off: key with a non-digit',
      JSON.stringify({ ...good[0], source_key: 'off:0041234a5678', barcode: null }),
    ],
    [
      'sodium over 100,000 mg per 100 g',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', sodium_mg: 100001 }),
    ],
    [
      'sugar over 100 g per 100 g',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', sugar_g: 100.5 }),
    ],
    [
      'saturated fat over 100 g per 100 g',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', saturated_fat_g: 100.5 }),
    ],
    [
      'fibre over 100 g per 100 g',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', fiber_g: 100.5 }),
    ],
    [
      'a name of 501 characters',
      JSON.stringify({ ...good[0], source_key: 'usda-branded:9', name: 'N'.repeat(501) }),
    ],
  ];

  it.each(bad)(
    'A2 %s on the last line: exit 1 naming line 1203, nothing handed to the writer',
    async (_label, line) => {
      const fake = fakeSession();
      const log: string[] = [];
      const file = writeGz(
        `a2-${bad.findIndex(([, l]) => l === line)}.jsonl.gz`,
        brandListText(good, [line]),
      );
      const code = await loader().main(argv(file), fake.connect, (l) => log.push(l));
      expect(code).toBe(1);
      expect(log.join('\n')).toMatch(/^\[brand-foods\] FAILED: line 1203: /m);
      expect(fake.statements).toEqual([]);
      expect(fake.calls).not.toContain('inTransaction');
    },
  );

  // OR-1210-17: what the builder's file may hold, so the loader takes it.
  const admitted: [string, Record<string, unknown>][] = [
    ['a row at 940 kcal per 100 g', { source_key: 'usda-branded:9', calories: 940 }],
    [
      "an off: key of 18 digits (the build's off:100000000002869954)",
      { source_key: 'off:100000000002869954', barcode: null },
    ],
    ['an off: key of 40 digits', { source_key: `off:${DIGITS_40}`, barcode: null }],
  ];

  it.each(admitted)(
    'A2 %s on the last line: exit 0, the row handed to the writer',
    async (label, change) => {
      const fake = fakeSession();
      const log: string[] = [];
      const file = writeGz(
        `a2-ok-${admitted.findIndex(([l]) => l === label)}.jsonl.gz`,
        brandListText(good, [JSON.stringify({ ...good[0], ...change })]),
      );
      const code = await loader().main(argv(file), fake.connect, (l) => log.push(l));
      expect([code, log.join('\n')]).toEqual([
        0,
        expect.stringMatching(/^\[brand-foods\] loaded: 1202 inserted, 0 updated, 0 unchanged /m),
      ]);
      const last = fake.statements[fake.statements.length - 1];
      const columns = columnsOf(last);
      const tuple = last.values.slice(-columns.length);
      expect(Object.fromEntries(columns.map((c, i) => [c, tuple[i]]))).toMatchObject(change);
    },
  );

  it('A2 line 1 is the build description, never a row: a row there is refused as line 1', async () => {
    const fake = fakeSession();
    const log: string[] = [];
    const text = [JSON.stringify(good[0]), ...good.slice(1).map((r) => JSON.stringify(r))].join(
      '\n',
    );
    const code = await loader().main(argv(writeGz('a2-header.jsonl.gz', text)), fake.connect, (l) =>
      log.push(l),
    );
    expect(code).toBe(1);
    expect(log.join('\n')).toMatch(/^\[brand-foods\] FAILED: line 1: /m);
    expect(fake.statements).toEqual([]);
  });
});

describe('BRAND-TABLE-BE: writes come in batches of the set size, keyed on source_key (A3)', () => {
  it('A3 1,201 rows: three writes of at most BATCH_SIZE rows each, every row once, all keyed on source_key', async () => {
    const rows = generatedRows(1201);
    const fake = fakeSession();
    const log: string[] = [];
    const file = writeGz('a3.jsonl.gz', brandListText(rows));
    const argv = ['node', LOADER, file, '--database-url', 'postgresql://fake/fake', '--confirm'];
    const { BATCH_SIZE, main } = loader();
    expect(await main(argv, fake.connect, (l) => log.push(l))).toBe(0);
    expect(BATCH_SIZE).toBeGreaterThan(0);
    expect(BATCH_SIZE).toBeLessThanOrEqual(1000);
    expect(fake.connects).toEqual(['postgresql://fake/fake']);
    expect(fake.calls.filter((c) => c === 'inTransaction')).toHaveLength(1);
    expect(fake.statements).toHaveLength(Math.ceil(rows.length / BATCH_SIZE));
    const keys: unknown[] = [];
    for (const s of fake.statements) {
      expect(s.sql).toMatch(/^\s*(WITH [\s\S]*)?INSERT INTO "brand_foods"/);
      expect(s.sql).toMatch(/ON CONFLICT \("source_key"\) DO UPDATE SET/);
      expect(s.sql).toMatch(/IS DISTINCT FROM/);
      expect(s.sql).not.toMatch(/ON CONFLICT \([^)]*"(name|brand)"/);
      const columns = columnsOf(s);
      expect(columns[0]).toBe('source_key');
      expect(s.values.length % columns.length).toBe(0);
      const tuples = s.values.length / columns.length;
      expect(tuples).toBeGreaterThan(0);
      expect(tuples).toBeLessThanOrEqual(BATCH_SIZE);
      for (let t = 0; t < tuples; t += 1) keys.push(s.values[t * columns.length]);
    }
    expect(keys).toEqual(rows.map((r) => r.source_key));
    expect(log.join('\n')).toMatch(
      /^\[brand-foods\] loaded: 1201 inserted, 0 updated, 0 unchanged /m,
    );
    expect(log.join('\n')).not.toContain('postgresql://fake');
  });
});

describe("BRAND-TABLE-BE-R: --dry-run on a small brand_foods uses CI's measured bytes a row (A4)", () => {
  it('A4 --dry-run with 0 rows in brand_foods: exit 0, 376 bytes a row (Z1), nothing handed to the writer', async () => {
    const rows = generatedRows(100);
    const fake = fakeSession();
    const log: string[] = [];
    const file = writeGz('a4.jsonl.gz', brandListText(rows));
    const argv = ['node', LOADER, file, '--database-url', 'postgresql://fake/fake', '--dry-run'];
    const code = await loader().main(argv, fake.connect, (l) => log.push(l));
    expect([code, log.join('\n')]).toEqual([
      0,
      expect.stringContaining(
        "[brand-foods] dry run: 100 new, 0 already in brand_foods; would add about 37600 bytes (376 bytes a row, CI's measured bytes a row); nothing written",
      ),
    ]);
    expect(fake.statements).toEqual([]);
    expect(fake.calls).not.toContain('inTransaction');
  });
});
