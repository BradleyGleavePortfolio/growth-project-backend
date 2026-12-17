/**
 * LO-BRAND-TABLE-BE-1-R B1 (B-TEST, review round 1 of #1290 at becef009): the loader prints an unknown flag whole
 * (scripts/load-brand-foods.ts:304 and :325), so the one-word form --database-url=<url>, and a misspelt flag written
 * the same way, puts the database URL and its password on the loader's output. The loader's own docstring (:6-7)
 * says the URL is never printed, and A1 checks that for every other usage line. Run as an operator runs it.
 */
import { spawn } from 'child_process';
import { createServer, Server, Socket } from 'net';
import { join } from 'path';
import { fixtureLines, writeGz } from '../fixtures/brand-table-be/brand-list';

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const SPAWN_MS = 50_000;
/** Not a real password: a word the output must never carry. */
const SECRET = 'b1-not-a-real-password';

interface Run {
  code: number | null;
  out: string;
}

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

describe('LO-BRAND-TABLE-BE-1-R B1: no output line carries the database URL or its password', () => {
  let server: Server;
  let port = 0;
  const sockets: Socket[] = [];
  let file = '';
  beforeAll(async () => {
    file = writeGz('b1.jsonl.gz', fixtureLines().join('\n') + '\n');
    server = createServer((s) => {
      sockets.push(s);
      s.destroy();
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    const address = server.address();
    port = typeof address === 'object' && address ? address.port : 0;
  });
  afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

  const url = () => `postgresql://brand_b1:${SECRET}@localhost:${port}/brand_b1`;
  it.each([
    ['--database-url=<url> (the flag and its value as one word)', () => `--database-url=${url()}`],
    ['--database_url=<url> (a misspelt flag, one word)', () => `--database_url=${url()}`],
  ])(
    'B1 %s: the output never holds the password or the URL',
    async (_label, arg) => {
      const r = await spawnLoader([file, arg(), '--confirm']);
      expect(r.out).not.toContain(SECRET);
      expect(r.out).not.toContain('postgresql://');
    },
    SPAWN_MS,
  );
});
