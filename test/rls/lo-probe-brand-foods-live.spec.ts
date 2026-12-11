/**
 * LO-BRAND-TABLE-BE-1 probe (a lens's throwaway ci/ branch, never merged; rls-live-tests on a copy of rls_replay).
 * Prints what scripts/load-brand-foods.ts does where no spec of the PR looks:
 *   P1 as a role without BYPASSRLS (granted every privilege, then as the table's owner): FAILED, exit 1, nothing written;
 *      its dry run counts every present row as new;
 *   P2 a wrong password, a closed port, a malformed URL, another protocol: the FAILED line, and whether it carries the
 *      user or password;
 *   P3 DATABASE_URL and DIRECT_URL set to another database: ignored (--database-url wins);
 *   P4 a row the checks admit that the database refuses (a NUL in a name; the day 0000-01-01);
 *   P5 the dry run while another session holds the loader's lock; --confirm waits for the lock past maxWait;
 *   P6 a copy of the loader without the lock: two loads at once, as L6 asserts;
 *   P7 the CI-size load (100,000 rows) timed; a copy with a 2-second transaction timeout: rollback, FAILED, exit 1.
 */
import { spawn } from 'child_process';
import { readFileSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import {
  brandListText,
  fixtureLines,
  generatedRows,
  writeGz,
} from '../fixtures/brand-table-be/brand-list';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('lo-probe-brand-foods-live: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const STEP_MS = 300_000;
const LOCK = `SELECT pg_advisory_xact_lock(hashtext('brand-table-be:brand-foods'))`;

interface Run {
  code: number | null;
  out: string;
  ms: number;
}
interface LiveClient {
  connect(): Promise<void>;
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
}
interface PgModule {
  Client: new (config: { connectionString: string }) => LiveClient;
}

function load(script: string, args: string[], env: Record<string, string> = {}): Promise<Run> {
  return new Promise((resolve) => {
    const started = Date.now();
    const child = spawn('node', ['-r', 'ts-node/register/transpile-only', script, ...args], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: '', DIRECT_URL: '', ...env },
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), STEP_MS - 10_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out, ms: Date.now() - started });
    });
  });
}

const show = (label: string, r: Run) => {
  // eslint-disable-next-line no-console
  console.log(`PROBE ${label}: exit ${r.code} in ${r.ms} ms\n${r.out.trim()}`);
};
const note = (line: string) => {
  // eslint-disable-next-line no-console
  console.log(`PROBE ${line}`);
};
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** A copy of the loader beside it (so its relative import still resolves), with one text replaced. */
function loaderCopy(name: string, from: string, to: string): string {
  const source = readFileSync(join(ROOT, LOADER), 'utf8');
  if (!source.includes(from)) throw new Error(`loader copy ${name}: text not found`);
  const path = `scripts/${name}.ts`;
  writeFileSync(join(ROOT, path), source.replace(from, to));
  return path;
}

(DB_URL ? describe : describe.skip)(
  'LO-BRAND-TABLE-BE-1 probe: the loader on a test database',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const plainUrl = () => {
      const u = new URL(DB_URL);
      u.searchParams.delete('connection_limit');
      return u.toString();
    };
    const count = async () =>
      (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "brand_foods"`)[0].n;
    const fixtureFile = () => writeGz('probe-fixture.jsonl.gz', fixtureLines().join('\n') + '\n');
    const database = new URL(DB_URL || 'postgresql://x/none').pathname.slice(1);
    afterAll(() => prisma.$disconnect());

    it(
      'P1 a role without BYPASSRLS loads nothing; its dry run counts present rows as new',
      async () => {
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        const seed = await load(LOADER, [fixtureFile(), '--database-url', DB_URL, '--confirm']);
        show('P1 seed as the suite superuser', seed);
        const seeded = await count();
        const role = `lo_probe_${Date.now()}`;
        await prisma.$executeRawUnsafe(
          `CREATE ROLE ${role} LOGIN PASSWORD 'lo-probe-pw-1' NOBYPASSRLS`,
        );
        await prisma.$executeRawUnsafe(`GRANT CONNECT ON DATABASE "${database}" TO ${role}`);
        await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
        await prisma.$executeRawUnsafe(`GRANT ALL ON TABLE "brand_foods" TO ${role}`);
        const u = new URL(plainUrl());
        u.username = role;
        u.password = 'lo-probe-pw-1';
        const asRole = u.toString();
        const fresh = writeGz('probe-fresh.jsonl.gz', brandListText(generatedRows(20, 4242)));
        const dry = await load(LOADER, [fixtureFile(), '--database-url', asRole, '--dry-run']);
        show(`P1 dry run as ${role} (granted, no BYPASSRLS) with ${seeded} rows present`, dry);
        const granted = await load(LOADER, [fresh, '--database-url', asRole, '--confirm']);
        show(`P1 --confirm as ${role} (granted, no BYPASSRLS)`, granted);
        const afterGranted = await count();
        const [{ owner }] = await prisma.$queryRaw<{ owner: string }[]>`
        SELECT pg_get_userbyid(relowner) AS owner FROM pg_class WHERE oid = 'public.brand_foods'::regclass`;
        await prisma.$executeRawUnsafe(`ALTER TABLE "brand_foods" OWNER TO ${role}`);
        const asOwner = await load(LOADER, [fresh, '--database-url', asRole, '--confirm']);
        show(`P1 --confirm as ${role} made the owner (was ${owner}), no BYPASSRLS`, asOwner);
        await prisma.$executeRawUnsafe(`ALTER TABLE "brand_foods" OWNER TO ${owner}`);
        const afterOwner = await count();
        note(
          `P1 rows: seeded ${seeded}, after granted run ${afterGranted}, after owner run ${afterOwner}`,
        );
        expect([seed.code, granted.code, asOwner.code]).toEqual([0, 1, 1]);
        expect([afterGranted, afterOwner]).toEqual([seeded, seeded]);
        expect(dry.out).toMatch(/dry run: \d+ new, 0 already in brand_foods/);
      },
      STEP_MS,
    );

    it(
      'P2 a bad URL: the FAILED line carries no password',
      async () => {
        const file = fixtureFile();
        const wrongPw = new URL(plainUrl());
        wrongPw.password = 'lo-probe-wrong-pw-9271';
        const cases: [string, string, string][] = [
          ['wrong password', wrongPw.toString(), 'lo-probe-wrong-pw-9271'],
          [
            'closed port',
            'postgresql://lo_probe_user:lo-probe-pw-closed@127.0.0.1:1/x',
            'lo-probe-pw-closed',
          ],
          [
            'malformed port',
            'postgresql://lo_probe_user:lo-probe-pw-port@localhost:notaport/x',
            'lo-probe-pw-port',
          ],
          [
            'another protocol',
            'mysql://lo_probe_user:lo-probe-pw-mysql@localhost:3306/x',
            'lo-probe-pw-mysql',
          ],
        ];
        const seen: [string, number | null, boolean, string][] = [];
        for (const [label, url, pw] of cases) {
          const r = await load(LOADER, [file, '--database-url', url, '--dry-run']);
          show(`P2 ${label}`, r);
          const failed = /^\[brand-foods\] FAILED: .*$/m.exec(r.out)?.[0] ?? '(no FAILED line)';
          seen.push([label, r.code, r.out.includes(pw), failed]);
        }
        note(`P2 [case, exit, password printed, FAILED line]: ${JSON.stringify(seen)}`);
        expect(seen.map((s) => [s[0], s[1], s[2]])).toEqual(cases.map((c) => [c[0], 1, false]));
      },
      STEP_MS,
    );

    it(
      'P3 DATABASE_URL and DIRECT_URL set elsewhere are ignored: --database-url wins',
      async () => {
        const elsewhere = 'postgresql://lo_probe_user:lo-probe-pw-env@127.0.0.1:1/elsewhere';
        const r = await load(LOADER, [fixtureFile(), '--database-url', DB_URL, '--dry-run'], {
          DATABASE_URL: elsewhere,
          DIRECT_URL: elsewhere,
        });
        show('P3 dry run with DATABASE_URL and DIRECT_URL set to a closed port', r);
        expect(r.code).toBe(0);
        expect(r.out).toMatch(new RegExp(`^\\[brand-foods\\] database: ${database}$`, 'm'));
      },
      STEP_MS,
    );

    it(
      'P4 rows the checks admit and the database refuses: a NUL in a name, the day 0000-01-01',
      async () => {
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        const rows = generatedRows(600, 777);
        const nul = rows.map((r, i) => (i === 550 ? { ...r, name: 'Nul\u0000Name' } : r));
        const r1 = await load(LOADER, [
          writeGz('probe-nul.jsonl.gz', brandListText(nul)),
          '--database-url',
          DB_URL,
          '--confirm',
        ]);
        show('P4 a NUL in the name of row 551 (line 552), batch 2', r1);
        const n1 = await count();
        const year0 = rows.map((r, i) => (i === 3 ? { ...r, source_file_date: '0000-01-01' } : r));
        const r2 = await load(LOADER, [
          writeGz('probe-year0.jsonl.gz', brandListText(year0)),
          '--database-url',
          DB_URL,
          '--confirm',
        ]);
        show('P4 the day 0000-01-01 on row 4 (line 5)', r2);
        const n2 = await count();
        const stored = await prisma.$queryRaw<{ d: string }[]>`
        SELECT "source_file_date"::text AS d FROM "brand_foods" WHERE "source_key" = ${rows[3].source_key}`;
        note(
          `P4 rows after the NUL run ${n1}; after the year-0 run ${n2}; row 4's stored day ${JSON.stringify(stored)}`,
        );
        expect(r1.code).toBe(1);
        expect(n1).toBe(0);
        expect([0, 1]).toContain(r2.code);
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
      },
      STEP_MS,
    );

    it(
      'P5 the dry run takes no lock; --confirm waits for the lock past maxWait (65 s)',
      async () => {
        const pg: PgModule = require('pg');
        const holder = new pg.Client({ connectionString: plainUrl() });
        await holder.connect();
        await holder.query('BEGIN');
        await holder.query(LOCK);
        const file = fixtureFile();
        const dry = await load(LOADER, [file, '--database-url', DB_URL, '--dry-run']);
        show('P5 dry run while another session holds the lock', dry);
        const confirm = load(LOADER, [file, '--database-url', DB_URL, '--confirm']);
        await sleep(65_000);
        const whileHeld = await count();
        await holder.query('COMMIT');
        await holder.end();
        const r = await confirm;
        show('P5 --confirm started while the lock was held for 65 s', r);
        note(`P5 rows while the lock was held: ${whileHeld}; after: ${await count()}`);
        expect(dry.code).toBe(0);
        expect(dry.ms).toBeLessThan(60_000);
        expect(r.code).toBe(0);
        expect(r.ms).toBeGreaterThan(60_000);
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
      },
      STEP_MS,
    );

    it(
      'P6 a loader copy without the lock: two loads at once, as L6 asserts',
      async () => {
        const copy = loaderCopy('lo-probe-nolock', `await tx.$executeRaw\`${LOCK}\`;`, '');
        try {
          expect(readFileSync(join(ROOT, copy), 'utf8')).not.toContain('pg_advisory_xact_lock');
          await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
          const file = fixtureFile();
          const confirm = (f: string) => [f, '--database-url', DB_URL, '--confirm'];
          const [a, b] = await Promise.all([load(copy, confirm(file)), load(copy, confirm(file))]);
          show('P6 no-lock copy, load A', a);
          show('P6 no-lock copy, load B', b);
          const inserted = [a, b]
            .map((x) => Number(/loaded: (\d+) inserted/.exec(x.out)?.[1]))
            .sort((x, y) => x - y);
          const n = await count();
          note(`P6 exits ${a.code} ${b.code}; inserted ${JSON.stringify(inserted)}; rows ${n}`);
          expect([a.code, b.code]).toEqual([0, 0]);
          expect(inserted).toEqual([0, fixtureLines().length - 1]);
          expect(n).toBe(fixtureLines().length - 1);
        } finally {
          unlinkSync(join(ROOT, copy));
          await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        }
      },
      STEP_MS,
    );

    it(
      'P7 the CI-size load timed; a copy with a 2-second transaction timeout rolls back',
      async () => {
        const file = writeGz('probe-ci-size.jsonl.gz', brandListText(generatedRows(100_000)));
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        const real = await load(LOADER, [file, '--database-url', DB_URL, '--confirm']);
        show('P7 the real loader, 100,000 rows', real);
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        const copy = loaderCopy('lo-probe-timeout', 'timeout: 3_600_000', 'timeout: 2_000');
        try {
          const r = await load(copy, [file, '--database-url', DB_URL, '--confirm']);
          show('P7 the 2-second-timeout copy, 100,000 rows', r);
          const n = await count();
          note(`P7 rows after the timed-out run: ${n}`);
          expect(real.code).toBe(0);
          expect(r.code).toBe(1);
          expect(r.out).toMatch(/FAILED: /);
          expect(n).toBe(0);
        } finally {
          unlinkSync(join(ROOT, copy));
          await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        }
      },
      STEP_MS,
    );
  },
);
