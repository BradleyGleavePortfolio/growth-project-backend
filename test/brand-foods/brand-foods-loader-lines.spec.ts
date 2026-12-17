/**
 * FIX-1290-1 F1 (b#1290 round 1, LO B1 7677951105, LS B1 and C2 7678141452): no line scripts/load-brand-foods.ts
 * prints holds the typed database URL, its user or its password, raw or percent-decoded.
 * The class is every printed line that can carry typed text. Each case below runs main() (or, for the run line, the
 * loader in its own process) and reads every line it printed:
 *   W1 a one-word --database-url=<url> (or a misspelt one) names only the part before "=";
 *   W2 a URL typed where the file goes: a fixed usage line, exit 2, no connection;
 *   W3 every usage and FAILED line shows any URL's user and password as "://[redacted]@" and the typed user and
 *      password as "[redacted]": a connect that throws, a failed query, a failed write, an error naming the user,
 *      a multi-line error, a close that throws after the first error, and the run line's last-resort print;
 *   and the lines with no typed text (database, file, sizes, dry run, loaded) print exactly as before.
 * Every URL, user and password here is invented; nothing connects to a database.
 */
import { spawn } from 'child_process';
import { mkdtempSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { brandListText, generatedRows, writeGz } from '../fixtures/brand-table-be/brand-list';

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const SPAWN_MS = 50_000;
/** The user and the database share a name, as CI's may (brand-foods-load-rls.spec.ts:157). */
const USER = 'brand_l1';

interface Typed {
  label: string;
  url: string;
  /** Every form of the password that must never be printed. */
  secrets: string[];
}
const TYPED: Typed[] = [
  {
    label: 'a plain password',
    url: `postgresql://${USER}:Inv3nted-pw-1290@127.0.0.1:1/${USER}`,
    secrets: ['Inv3nted-pw-1290'],
  },
  {
    label: 'a password holding a raw "@", ":" and "/"',
    url: `postgresql://${USER}:p@ss:w/rd-1290@127.0.0.1:1/${USER}`,
    secrets: ['p@ss:w/rd-1290', 'ss:w/rd-1290'],
  },
  {
    label: 'a percent-encoded password, postgres:// scheme',
    url: `postgres://${USER}:p%40ss%3Aw%2Frd-1290@127.0.0.1:1/${USER}`,
    secrets: ['p%40ss%3Aw%2Frd-1290', 'p@ss:w/rd-1290'],
  },
];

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

/** A session whose named step fails with `error`; every call is recorded. */
function session(fail: Partial<Record<keyof Session, Error>> = {}) {
  const calls: string[] = [];
  const step = async <T>(name: keyof Session, value: T): Promise<T> => {
    calls.push(name);
    const e = fail[name];
    if (e) throw e;
    return value;
  };
  const s: Session = {
    databaseName: () => step('databaseName', USER),
    tableSize: () => step('tableSize', { rows: 0, tableBytes: 8192, indexBytes: 24576 }),
    presentKeys: () => step('presentKeys', 0),
    inTransaction: async (fn) => {
      await step('inTransaction', undefined);
      return fn({ write: async () => ({ inserted: 3, updated: 0 }) });
    },
    close: () => step('close', undefined),
  };
  return { calls, s };
}

interface Printed {
  code: number;
  lines: string[];
  connects: number;
  calls: string[];
}

async function run(
  args: string[],
  how: { fail?: Partial<Record<keyof Session, Error>>; connectThrows?: Error } = {},
): Promise<Printed> {
  const { calls, s } = session(how.fail);
  let connects = 0;
  const connect = () => {
    connects += 1;
    if (how.connectThrows) throw how.connectThrows;
    return s;
  };
  const lines: string[] = [];
  const code = await loader().main(['node', LOADER, ...args], connect, (l) => lines.push(l));
  return { code, lines, connects, calls };
}

/** No line holds the password in any form; no usage or FAILED line holds the user either. */
function expectNothingTyped(p: Printed, t: Typed) {
  for (const line of p.lines) {
    for (const secret of t.secrets) expect(line).not.toContain(secret);
    if (/^\[brand-foods\] (usage|FAILED): /.test(line)) expect(line).not.toContain(USER);
  }
}

const file = () => writeGz('lines.jsonl.gz', brandListText(generatedRows(3)));

describe.each(TYPED)('FIX-1290-1 F1 with $label: no printed line carries it', (t) => {
  it('W1 --database-url=<url> as one word: exit 2, "unknown flag --database-url", no connection', async () => {
    const p = await run([file(), `--database-url=${t.url}`, '--confirm']);
    expect([p.code, p.lines, p.connects]).toEqual([
      2,
      ['[brand-foods] usage: unknown flag --database-url'],
      0,
    ]);
    expectNothingTyped(p, t);
  });

  it('W1 --database_url=<url> (a misspelt flag, one word): exit 2, the name before "=" only', async () => {
    const p = await run([file(), `--database_url=${t.url}`, '--dry-run']);
    expect([p.code, p.lines, p.connects]).toEqual([
      2,
      ['[brand-foods] usage: unknown flag --database_url'],
      0,
    ]);
    expectNothingTyped(p, t);
  });

  it('W2 the URL typed first, where the file goes: exit 2, the fixed line, nothing read or connected', async () => {
    const p = await run([t.url, '--database-url', file(), '--dry-run']);
    expect([p.code, p.lines, p.connects]).toEqual([
      2,
      [
        '[brand-foods] usage: the first argument is the brand list file; the database URL goes after --database-url',
      ],
      0,
    ]);
    expectNothingTyped(p, t);
  });

  it('W3 a connect that throws with the URL: exit 1, one redacted FAILED line, no session closed', async () => {
    const p = await run([file(), '--database-url', t.url, '--confirm'], {
      connectThrows: new Error(`Error validating datasource \`db\`: ${t.url}`),
    });
    expect(p.code).toBe(1);
    expect(p.lines[p.lines.length - 1]).toMatch(
      /^\[brand-foods\] FAILED: Error validating datasource `db`: postgres(ql)?:\/\/\[redacted\]@127\.0\.0\.1:1\/\[redacted\]$/,
    );
    expect(p.calls).toEqual([]);
    expectNothingTyped(p, t);
  });

  it('W3 a failed query whose last line ends in the URL: exit 1, redacted, the session closed', async () => {
    const p = await run([file(), '--database-url', t.url, '--dry-run'], {
      fail: { databaseName: new Error(`Can't reach database server\n\nat ${t.url}\n`) },
    });
    expect(p.code).toBe(1);
    expect(p.lines[p.lines.length - 1]).toMatch(
      /^\[brand-foods\] FAILED: at postgres(ql)?:\/\/\[redacted\]@127\.0\.0\.1:1\/\[redacted\]$/,
    );
    expect(p.calls).toEqual(['databaseName', 'close']);
    expectNothingTyped(p, t);
  });

  it('W3 a failed write whose message ends in the URL: exit 1, redacted', async () => {
    const p = await run([file(), '--database-url', t.url, '--confirm'], {
      fail: { inTransaction: new Error(`Transaction API error: lost ${t.url}`) },
    });
    expect(p.code).toBe(1);
    expect(p.lines[p.lines.length - 1]).toMatch(
      /^\[brand-foods\] FAILED: Transaction API error: lost /,
    );
    expectNothingTyped(p, t);
  });

  it('W3 an error naming the user (P1000): the user shows as [redacted]', async () => {
    const p1000 = `Authentication failed against database server at \`127.0.0.1\`, the provided database credentials for \`${USER}\` are not valid.`;
    const p = await run([file(), '--database-url', t.url, '--dry-run'], {
      fail: { databaseName: new Error(p1000) },
    });
    expect([p.code, p.lines[p.lines.length - 1]]).toEqual([
      1,
      '[brand-foods] FAILED: Authentication failed against database server at `127.0.0.1`, the provided database credentials for `[redacted]` are not valid.',
    ]);
    expectNothingTyped(p, t);
  });

  it('W3 a close that throws after a failed query: the first error stands, exit 1', async () => {
    const p = await run([file(), '--database-url', t.url, '--dry-run'], {
      fail: {
        tableSize: new Error(`relation "brand_foods" does not exist at ${t.url}`),
        close: new Error(`disconnect failed for ${t.url}`),
      },
    });
    expect(p.code).toBe(1);
    expect(p.lines[p.lines.length - 1]).toMatch(
      /^\[brand-foods\] FAILED: relation "brand_foods" does not exist at postgres(ql)?:\/\/\[redacted\]@/,
    );
    expect(p.lines.join('\n')).not.toContain('disconnect failed');
    expectNothingTyped(p, t);
  });
});

describe('FIX-1290-1 F1: a URL in an error that is not the typed one still loses its user and password', () => {
  it('W3 any "://<user>:<password>@" on a FAILED line becomes "://[redacted]@"', async () => {
    const p = await run([file(), '--database-url', TYPED[0].url, '--dry-run'], {
      fail: {
        databaseName: new Error('proxy said postgres://other_user:Other-pw-1290@10.0.0.9/x'),
      },
    });
    expect([p.code, p.lines[p.lines.length - 1]]).toEqual([
      1,
      '[brand-foods] FAILED: proxy said postgres://[redacted]@10.0.0.9/x',
    ]);
  });
});

describe('FIX-1290-1 F1: the lines with no typed text print exactly as before', () => {
  it('a dry run: the database line names the database exactly, even when the user shares its name', async () => {
    const p = await run([file(), '--database-url', TYPED[0].url, '--dry-run']);
    expect([p.code, p.lines]).toEqual([
      0,
      [
        '[brand-foods] file: 3 rows checked (2 usda-branded, 1 off)',
        `[brand-foods] database: ${USER}`,
        '[brand-foods] brand_foods before: 0 rows, 8192 table bytes, 24576 index bytes',
        "[brand-foods] dry run: 3 new, 0 already in brand_foods; would add about 1128 bytes (376 bytes a row, CI's measured bytes a row); nothing written",
      ],
    ]);
  });

  it('a load: the loaded and after lines print as they are', async () => {
    const p = await run([file(), '--database-url', TYPED[0].url, '--confirm']);
    expect(p.code).toBe(0);
    expect(p.lines[1]).toBe(`[brand-foods] database: ${USER}`);
    expect(p.lines[3]).toMatch(
      /^\[brand-foods\] loaded: 3 inserted, 0 updated, 0 unchanged \(1 batches of at most \d+ rows, \d+ ms\)$/,
    );
    expect(p.lines[4]).toBe(
      '[brand-foods] brand_foods after: 0 rows, 8192 table bytes, 24576 index bytes',
    );
  });
});

describe('FIX-1290-1 F1: the run line (the last-resort print when main itself throws)', () => {
  it(
    'W3 an error thrown out of main with the URL in it: exit 1, the FAILED line redacted from the typed flags',
    async () => {
      // Makes the loader's first "file:" write throw once, with the typed URL in the message, so main rejects and
      // only the run line's handler prints. Written at run time; nothing is added to the repo.
      const preload = join(mkdtempSync(join(tmpdir(), 'brand-lines-')), 'throw-once.js');
      writeFileSync(
        preload,
        [
          'const write = process.stdout.write.bind(process.stdout);',
          'let thrown = false;',
          'process.stdout.write = (chunk, ...rest) => {',
          "  if (!thrown && String(chunk).startsWith('[brand-foods] file:')) {",
          '    thrown = true;',
          "    throw new Error('stdout refused a line for ' + process.argv.find((a) => a.includes('://')));",
          '  }',
          '  return write(chunk, ...rest);',
          '};',
        ].join('\n'),
      );
      const t = TYPED[1];
      const out = await new Promise<{ code: number | null; out: string }>((resolve) => {
        const child = spawn(
          'node',
          [
            '-r',
            preload,
            '-r',
            'ts-node/register/transpile-only',
            LOADER,
            file(),
            '--database-url',
            t.url,
            '--dry-run',
          ],
          { cwd: ROOT, env: { ...process.env, DATABASE_URL: '', DIRECT_URL: '' } },
        );
        let text = '';
        child.stdout.on('data', (d: Buffer) => (text += d.toString()));
        child.stderr.on('data', (d: Buffer) => (text += d.toString()));
        const timer = setTimeout(() => child.kill('SIGKILL'), SPAWN_MS - 5_000);
        child.on('close', (code) => {
          clearTimeout(timer);
          resolve({ code, out: text });
        });
      });
      expect([out.code, out.out.trim()]).toEqual([
        1,
        '[brand-foods] FAILED: stdout refused a line for postgresql://[redacted]@127.0.0.1:1/[redacted]',
      ]);
      for (const secret of t.secrets) expect(out.out).not.toContain(secret);
      expect(out.out).not.toContain(USER);
    },
    SPAWN_MS,
  );
});
