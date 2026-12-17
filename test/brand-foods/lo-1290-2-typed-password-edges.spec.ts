/**
 * LO-1290-2 (b#1290 review round 2, the LO lens): two edges of "no line the loader prints holds the typed password",
 * each graded C (edge, v1.1: the single-coach test) in its AUDIT. A lane proof on a throwaway commit (parent 1938bd98),
 * never a B-TEST and never merged. Each case runs main() with a fake session and reads every line it printed.
 * Every URL, user and password here is invented; nothing connects to a database.
 */
import { join } from 'path';
import { brandListText, generatedRows, writeGz } from '../fixtures/brand-table-be/brand-list';

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const USER = 'brand_l1';

interface Session {
  databaseName(): Promise<string>;
  tableSize(): Promise<{ rows: number; tableBytes: number; indexBytes: number }>;
  presentKeys(keys: string[]): Promise<number>;
  inTransaction<T>(fn: (writer: { write(s: unknown): Promise<unknown> }) => Promise<T>): Promise<T>;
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

async function run(args: string[], failName?: Error) {
  let connects = 0;
  const s: Session = {
    databaseName: async () => {
      if (failName) throw failName;
      return USER;
    },
    tableSize: async () => ({ rows: 0, tableBytes: 8192, indexBytes: 24576 }),
    presentKeys: async () => 0,
    inTransaction: async (fn) => fn({ write: async () => ({ inserted: 3, updated: 0 }) }),
    close: async () => undefined,
  };
  const lines: string[] = [];
  const code = await loader().main(
    ['node', LOADER, ...args],
    () => {
      connects += 1;
      return s;
    },
    (l) => lines.push(l),
  );
  return { code, lines, connects };
}

const file = () => writeGz('typed-edges.jsonl.gz', brandListText(generatedRows(3)));

describe('LO-1290-2 E1: a password typed without "://" where the file goes', () => {
  const PW = 'Fp-pw-1290x';
  const NO_SCHEME = `${USER}:${PW}@127.0.0.1:1/${USER}`;

  it('control: with the same password in the --database-url value, the FAILED line is redacted', async () => {
    const url = `postgresql://${USER}:${PW}@127.0.0.1:1/${USER}`;
    const p = await run([NO_SCHEME, '--database-url', url, '--dry-run']);
    expect([p.code, p.connects]).toEqual([1, 0]);
    for (const line of p.lines) expect(line).not.toContain(PW);
  });

  it('a URL with no scheme where the file goes, the list file after --database-url: no line holds its password', async () => {
    const p = await run([NO_SCHEME, '--database-url', file(), '--dry-run']);
    expect([p.code, p.connects]).toEqual([1, 0]);
    for (const line of p.lines) expect(line).not.toContain(PW);
  });

  it('a conninfo string where the file goes, the list file after --database-url: no line holds its password', async () => {
    const conninfo = `host=127.0.0.1 port=1 user=${USER} password=${PW} dbname=${USER}`;
    const p = await run([conninfo, '--database-url', file(), '--dry-run']);
    expect([p.code, p.connects]).toEqual([1, 0]);
    for (const line of p.lines) expect(line).not.toContain(PW);
  });
});

describe('LO-1290-2 E2: an "@" in the typed URL\'s query (the brief\'s trap 1)', () => {
  it('an error that quotes the bare password: no line holds it', async () => {
    const PW = 'Fq-pw-1290z';
    const url = `postgresql://${USER}:${PW}@127.0.0.1:1/${USER}?options=x@y`;
    const p = await run(
      [file(), '--database-url', url, '--dry-run'],
      new Error(`password authentication failed: ${PW}`),
    );
    expect(p.code).toBe(1);
    for (const line of p.lines) expect(line).not.toContain(PW);
  });
});
