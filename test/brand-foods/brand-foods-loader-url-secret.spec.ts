/**
 * LS-BRAND-TABLE-BE-1-R B-TEST for B1 (growth-project-backend#1290 at becef009): scripts/load-brand-foods.ts prints
 * the database URL, its password included, when the URL is typed in a form the flag reader does not take.
 *   U1 --database-url=<url> typed as one word (the common flag form): the usage line carries the whole word;
 *   U2 the URL typed where the file goes: the FAILED line carries the path it could not open, which is the URL.
 * CONTRACT section 3: the URL is read from the flag only and is never printed. Both cases fail at becef009.
 * Every URL and password here is invented; nothing connects (U1 and U2 end before any connection is made).
 */
import { spawn } from 'child_process';
import { join } from 'path';
import { fixtureLines, writeGz } from '../fixtures/brand-table-be/brand-list';

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const SPAWN_MS = 50_000;
const PASSWORD = 'Inv3ntedPw1290';
const TYPED_URL = `postgresql://invented_user:${PASSWORD}@127.0.0.1:1/invented_db`;

interface Session {
  databaseName(): Promise<string>;
  tableSize(): Promise<{ rows: number; tableBytes: number; indexBytes: number }>;
  presentKeys(keys: string[]): Promise<number>;
  inTransaction<T>(fn: (writer: unknown) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}
interface LoaderModule {
  main(
    argv: string[],
    connect?: (url: string) => Session,
    log?: (line: string) => void,
  ): Promise<number>;
}

/** A session that answers a dry run and never touches a database (a fix may take the one-word form and go on). */
function fakeSession(): Session {
  return {
    databaseName: async () => 'fake_db',
    tableSize: async () => ({ rows: 0, tableBytes: 8192, indexBytes: 24576 }),
    presentKeys: async () => 0,
    inTransaction: async () => {
      throw new Error('this test writes nothing');
    },
    close: async () => undefined,
  };
}

/** Runs the loader's main in this process and returns every line it printed. */
async function printed(args: string[]): Promise<string> {
  const { main } = require(join(ROOT, LOADER)) as LoaderModule;
  const lines: string[] = [];
  await main(['node', LOADER, ...args], fakeSession, (l) => lines.push(l));
  return lines.join('\n');
}

/** Runs the loader as an operator would, in its own process. */
function spawnLoader(args: string[]): Promise<string> {
  return new Promise((resolve) => {
    const child = spawn('node', ['-r', 'ts-node/register/transpile-only', LOADER, ...args], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: '', DIRECT_URL: '' },
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), SPAWN_MS - 5_000);
    child.on('close', () => {
      clearTimeout(timer);
      resolve(out);
    });
  });
}

describe('LS-BRAND-TABLE-BE-1-R B1: the loader never prints the database URL', () => {
  let file = '';
  beforeAll(() => {
    file = writeGz('ls-b1.jsonl.gz', fixtureLines().join('\n') + '\n');
  });

  it('U1 --database-url=<url> as one word: no printed line carries the URL or its password', async () => {
    const out = await printed([file, `--database-url=${TYPED_URL}`, '--dry-run']);
    expect(out).not.toContain(PASSWORD);
    expect(out).not.toContain(TYPED_URL);
  });

  it(
    'U1 the same in its own process, as an operator types it',
    async () => {
      const out = await spawnLoader([file, `--database-url=${TYPED_URL}`, '--confirm']);
      expect(out).not.toContain(PASSWORD);
    },
    SPAWN_MS,
  );

  it('U2 the URL typed where the file goes: no printed line carries the URL or its password', async () => {
    const out = await printed([TYPED_URL, '--database-url', file, '--dry-run']);
    expect(out).not.toContain(PASSWORD);
    expect(out).not.toContain(TYPED_URL);
  });
});
