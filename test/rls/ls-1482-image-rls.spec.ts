/** Review seat LS, backend#1482: the image's own compile lines, and the compiled loader as the live server runs it. */
import { execFileSync, spawn } from 'child_process';
import { readFileSync } from 'fs';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const URL_ = liveTestDatabaseUrl() ?? '';
if (!URL_) throw new Error('no TEST_DATABASE_URL');
const LOADER = 'dist/recipes-load/scripts/recipes/load.js';
const db = new PrismaClient({ datasourceUrl: URL_ });
const name = new URL(URL_).pathname.slice(1);
const run = (args: string[], env: object = { DIRECT_URL: URL_ }, killAfter?: string) =>
  new Promise<{ code: number | null; out: string[]; err: string }>((done) => {
    const p = spawn('node', [LOADER, '--server-database', ...args], {
      env: { PATH: process.env.PATH, NODE_ENV: 'production', ...env },
    });
    let [out, err] = ['', ''];
    p.stdout.on('data', (d) => {
      out += d;
      if (killAfter && out.includes(killAfter)) setTimeout(() => p.kill('SIGKILL'), 700);
    });
    p.stderr.on('data', (d) => (err += d));
    p.on('close', (code) => done({ code, out: out.trim().split('\n'), err }));
  });
const table = async () =>
  db.$queryRawUnsafe(
    `SELECT count(*)::int AS n, md5(coalesce(string_agg(r::text || xmin::text, '|' ORDER BY id), '')) AS h FROM "Recipe" r`,
  );
const last = (r: { out: string[] }) => r.out[r.out.length - 1];
const readOnly = (on: 'on' | 'off') =>
  db.$executeRawUnsafe(`ALTER DATABASE "${name}" SET default_transaction_read_only = ${on}`);

describe('LS 1482: the loader of the image', () => {
  beforeAll(() => {
    const docker = readFileSync('Dockerfile', 'utf8');
    const lines = /^RUN (npx tsc -p tsconfig\.recipes-load\.json[\s\S]*?prisma\/data\/)$/m.exec(
      docker,
    )?.[1];
    expect(lines).toBeDefined();
    execFileSync('bash', ['-euo', 'pipefail', '-c', String(lines)], { stdio: 'pipe' });
    const tests = [...docker.matchAll(/test -f (dist\/recipes-load\S+)/g)].map((m) => m[1]);
    expect(tests).toHaveLength(5);
    for (const t of tests) execFileSync('test', ['-f', t]);
  }, 300_000);
  afterAll(async () => {
    await readOnly('off');
    await db.$disconnect();
  });

  it('a look needs no right to write: it ends well where the database refuses every write, and a load does not', async () => {
    await readOnly('on');
    try {
      const before = await table();
      const look = await run([]);
      expect([look.code, look.err, look.out.length]).toEqual([0, '', 94]);
      expect(last(look)).toMatch(
        /^\[recipes\] look, nothing written: 92 recipes in the file, 92 new/,
      );
      const load = await run(['--confirm']);
      expect([load.code, last(load)]).toEqual([
        1,
        expect.stringContaining('did not answer as it should'),
      ]);
      expect(await table()).toEqual(before);
    } finally {
      await readOnly('off');
    }
  }, 60_000);

  it('killed while it writes: nothing stays, no lock stays, and the next load is whole', async () => {
    await db.$executeRawUnsafe(
      `CREATE FUNCTION public.ls_slow() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN PERFORM pg_sleep(0.05); RETURN NEW; END $$`,
    );
    await db.$executeRawUnsafe(
      `CREATE TRIGGER ls_slow BEFORE INSERT ON "Recipe" FOR EACH ROW EXECUTE FUNCTION public.ls_slow()`,
    );
    const before = await table();
    const killed = await run(['--confirm'], undefined, 'new: tgp/cottage-cheese-herb-dip');
    expect([killed.code, killed.out.some((l) => /^\[recipes\] loaded:/.test(l))]).toEqual([
      null,
      false,
    ]);
    await db.$executeRawUnsafe(`DROP TRIGGER ls_slow ON "Recipe"`); // waits until the dead run is gone
    expect(await table()).toEqual(before);
    const again = await run(['--confirm']);
    expect([again.code, last(again)]).toEqual([
      0,
      expect.stringContaining('loaded: 92 recipes in the file, 92 new'),
    ]);
    const whole = await table();
    const three = await Promise.all([run(['--confirm']), run(['--confirm']), run([])]);
    for (const r of three)
      expect([r.code, last(r)]).toEqual([
        0,
        expect.stringContaining('0 new, 0 changed, 92 the same'),
      ]);
    expect(await table()).toEqual(whole);
  }, 120_000);

  it('a wrong database, a wrong password and no database: red, and no address in any line', async () => {
    const at = (path: string, password = 'hunter2') => {
      const u = new URL(URL_);
      u.pathname = path;
      if (password !== 'hunter2') u.password = password;
      return { DIRECT_URL: u.toString() };
    };
    const wrong: [object, number, RegExp][] = [
      [
        at('/template1'),
        1,
        /nothing written: the migration 20270502014000_recipe_library is missing/,
      ],
      [at('/nosuch'), 1, /did not answer as it should/],
      [at(`/${name}`, 'not-the-password'), 1, /did not answer as it should/],
      [{}, 2, /DIRECT_URL and DATABASE_URL are not set here/],
    ];
    for (const [env, code, why] of wrong) {
      const r = await run(['--confirm'], env);
      expect([r.code, last(r)]).toEqual([code, expect.stringMatching(why)]);
      expect(r.out.join('\n')).not.toMatch(
        /postgres(ql)?:|localhost|127\.0\.0\.1|not-the-password/,
      );
    }
  }, 60_000);
});
