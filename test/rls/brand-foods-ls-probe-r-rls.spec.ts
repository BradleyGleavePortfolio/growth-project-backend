/**
 * LS-BRAND-TABLE-BE-1-R live probe (a throwaway on a ci/ branch, never merged; P0 to P9 are the stopped seat's
 * cases run again on the head merged with main, Q0 to Q7 are this seat's): scripts/load-brand-foods.ts on a copy
 * of rls_replay as roles other than CI's superuser, its FAILED line on refused connections, a set DATABASE_URL, a -0
 * figure and a transaction past its timeout. Every output is printed; the expectations say what the lens predicted.
 *   P0 the roles and the table's grants as the chain leaves them (printed);
 *   P1 a role with every table privilege and no BYPASSRLS: --confirm is refused, nothing written;
 *   P2 a NOSUPERUSER BYPASSRLS role: the load, a second run and the dry run work;
 *   P3 the no-BYPASSRLS role with rows present: what the dry run says, and --confirm still refused;
 *   P4 a role with no privilege: refused;
 *   P5 the FAILED line never carries the URL's password (wrong password, closed port, malformed URLs);
 *   P6 a set DATABASE_URL, and a .env file, are ignored: only --database-url is used;
 *   P7 a figure of -0 against a stored 0 rewrites nothing;
 *   P8 a transaction past its timeout: the next query throws and nothing stays;
 *   P9 the table's owner without BYPASSRLS is bound by FORCE too.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { spawn } from 'child_process';
import { existsSync, unlinkSync, writeFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import {
  brandListText,
  fixtureLines,
  fixtureRows,
  generatedRows,
  writeGz,
} from '../fixtures/brand-table-be/brand-list';
import { findBrandFoodByBarcode, searchBrandFoods } from '../../src/brand-foods/brand-foods.read';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('brand-foods-ls-probe: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const STEP_MS = 240_000;
const PW = 'Pr0beRolePw';
const ENV_FILE = join(ROOT, '.env');

interface Run {
  code: number | null;
  out: string;
}

/** Runs the loader in its own process. `env` replaces the two database variables (unset when undefined). */
function load(args: string[], env: Record<string, string | undefined> = {}): Promise<Run> {
  return new Promise((resolve) => {
    const childEnv: NodeJS.ProcessEnv = { ...process.env, DATABASE_URL: '', DIRECT_URL: '' };
    for (const [k, v] of Object.entries(env)) {
      if (v === undefined) delete childEnv[k];
      else childEnv[k] = v;
    }
    const child = spawn('node', ['-r', 'ts-node/register/transpile-only', LOADER, ...args], {
      cwd: ROOT,
      env: childEnv,
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), 100_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ code, out });
    });
  });
}

const say = (label: string, r: Run | string) =>
  // eslint-disable-next-line no-console
  console.log(
    typeof r === 'string'
      ? `PROBE ${label}: ${r}`
      : `PROBE ${label}: exit ${r.code}\n${r.out.trim()}`,
  );

(DB_URL ? describe : describe.skip)('LS-BRAND-TABLE-BE-1 probe: the loader as other roles', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const urlAs = (user: string, password: string) => {
    const u = new URL(DB_URL);
    u.username = user;
    u.password = password;
    return u.toString();
  };
  const fixture = fixtureRows();
  let fixtureFile = '';
  let database = '';
  const count = async () =>
    (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "brand_foods"`)[0].n;
  const snapshot = () =>
    prisma.$queryRaw<{ source_key: string; xmin: string; row: string }[]>`
      SELECT b."source_key", b.xmin::text AS xmin, row_to_json(b)::text AS row FROM "brand_foods" b ORDER BY 1`;
  const loaded = (out: string) =>
    /^\[brand-foods\] loaded: (\d+) inserted, (\d+) updated, (\d+) unchanged /m.exec(out);

  beforeAll(async () => {
    fixtureFile = writeGz('probe-fixture.jsonl.gz', fixtureLines().join('\n') + '\n');
    database = (await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`)[0].db;
    const roles: [string, string][] = [
      ['ls_probe_plain', 'NOSUPERUSER NOBYPASSRLS'],
      ['ls_probe_bypass', 'NOSUPERUSER BYPASSRLS'],
      ['ls_probe_none', 'NOSUPERUSER NOBYPASSRLS'],
      ['ls_probe_owner', 'NOSUPERUSER NOBYPASSRLS'],
    ];
    for (const [role, flags] of roles) {
      await prisma.$executeRawUnsafe(
        `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname = '${role}') THEN
           CREATE ROLE ${role} LOGIN ${flags} PASSWORD '${PW}'; END IF; END $$`,
      );
      await prisma.$executeRawUnsafe(`GRANT USAGE ON SCHEMA public TO ${role}`);
    }
    await prisma.$executeRawUnsafe(
      'GRANT ALL ON TABLE "brand_foods" TO ls_probe_plain, ls_probe_bypass',
    );
  }, STEP_MS);
  afterAll(async () => {
    if (existsSync(ENV_FILE)) unlinkSync(ENV_FILE);
    await prisma.$disconnect();
  });

  it('P0 the roles and the grants on brand_foods, as the chain leaves them', async () => {
    const roles = await prisma.$queryRaw<{ rolname: string; s: boolean; b: boolean; l: boolean }[]>`
      SELECT rolname, rolsuper AS s, rolbypassrls AS b, rolcanlogin AS l FROM pg_roles
      WHERE rolname IN ('postgres', 'anon', 'authenticated', 'service_role', 'ls_probe_plain', 'ls_probe_bypass')
      ORDER BY 1`;
    const [t] = await prisma.$queryRaw<{ acl: string | null; owner: string; me: string }[]>`
      SELECT relacl::text AS acl, pg_get_userbyid(relowner) AS owner, current_user::text AS me
      FROM pg_class WHERE oid = 'public.brand_foods'::regclass`;
    const [pub] = await prisma.$queryRaw<{ sel: boolean; ins: boolean }[]>`
      SELECT has_table_privilege('public', 'public.brand_foods', 'SELECT') AS sel,
             has_table_privilege('public', 'public.brand_foods', 'INSERT') AS ins`;
    const [sr] = await prisma.$queryRaw<{ sel: boolean; ins: boolean }[]>`
      SELECT has_table_privilege('service_role', 'public.brand_foods', 'SELECT') AS sel,
             has_table_privilege('service_role', 'public.brand_foods', 'INSERT') AS ins`;
    say(
      'P0',
      JSON.stringify({ roles, table: t, public: pub, service_role: sr, database }).replace(
        new RegExp(PW, 'g'),
        '<pw>',
      ),
    );
    expect(pub).toEqual({ sel: false, ins: false });
    expect(t.owner).toBe('postgres');
  });

  it(
    'P1 every table privilege, no BYPASSRLS: --confirm is refused by row security, nothing written',
    async () => {
      const r = await load([
        fixtureFile,
        '--database-url',
        urlAs('ls_probe_plain', PW),
        '--confirm',
      ]);
      say('P1 confirm as ls_probe_plain (empty table)', r);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/^\[brand-foods\] FAILED: .*row-level security/m);
      expect(r.out).not.toContain(PW);
      expect(await count()).toBe(0);
    },
    STEP_MS,
  );

  it(
    'P2 a NOSUPERUSER BYPASSRLS role: the load, a second run and the dry run work',
    async () => {
      const url = urlAs('ls_probe_bypass', PW);
      const first = await load([fixtureFile, '--database-url', url, '--confirm']);
      say('P2 confirm as ls_probe_bypass', first);
      expect(first.code).toBe(0);
      expect(loaded(first.out)?.slice(1)).toEqual([String(fixture.length), '0', '0']);
      expect(await count()).toBe(fixture.length);
      const before = await snapshot();
      const second = await load([fixtureFile, '--database-url', url, '--confirm']);
      say('P2 second run as ls_probe_bypass', second);
      expect(loaded(second.out)?.slice(1)).toEqual(['0', '0', String(fixture.length)]);
      expect(await snapshot()).toEqual(before);
      const dry = await load([fixtureFile, '--database-url', url, '--dry-run']);
      say('P2 dry run as ls_probe_bypass', dry);
      expect(dry.out).toMatch(
        new RegExp(`dry run: 0 new, ${fixture.length} already in brand_foods`),
      );
      const both = await load([fixtureFile, '--database-url', url, '--confirm', '--dry-run']);
      say('P2 --confirm and --dry-run together as ls_probe_bypass', both);
      expect(both.code).toBe(0);
      expect(both.out).toMatch(/nothing written$/m);
      expect(both.out).not.toMatch(/^\[brand-foods\] loaded: /m);
      expect(await snapshot()).toEqual(before);
    },
    STEP_MS,
  );

  it(
    'P3 the no-BYPASSRLS role with rows present: the dry run is printed, --confirm is still refused',
    async () => {
      const url = urlAs('ls_probe_plain', PW);
      const before = await snapshot();
      const dry = await load([fixtureFile, '--database-url', url, '--dry-run']);
      say('P3 dry run as ls_probe_plain with 8 rows present', dry);
      expect(dry.code).toBe(0);
      const m = /dry run: (\d+) new, (\d+) already in brand_foods/.exec(dry.out);
      say('P3 dry run counts (new, already)', JSON.stringify(m?.slice(1) ?? null));
      const confirm = await load([fixtureFile, '--database-url', url, '--confirm']);
      say('P3 confirm as ls_probe_plain with 8 rows present', confirm);
      expect(confirm.code).toBe(1);
      expect(await snapshot()).toEqual(before);
    },
    STEP_MS,
  );

  it(
    'P4 a role with no privilege on brand_foods: refused, nothing written',
    async () => {
      const before = await snapshot();
      const r = await load([
        fixtureFile,
        '--database-url',
        urlAs('ls_probe_none', PW),
        '--confirm',
      ]);
      say('P4 confirm as ls_probe_none', r);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/permission denied/);
      expect(await snapshot()).toEqual(before);
    },
    STEP_MS,
  );

  it(
    'P5 the FAILED line never carries the password of the URL',
    async () => {
      const closed = new URL(DB_URL);
      closed.port = '1';
      closed.username = 'probe';
      closed.password = 'Cl0sedPortPw';
      const cases: [string, string, string[]][] = [
        ['a wrong password', urlAs('ls_probe_plain', 'Wr0ngPw'), ['Wr0ngPw']],
        ['a closed port', closed.toString(), ['Cl0sedPortPw']],
        [
          'a port that is not a number',
          'postgresql://probe:B4dPortPw@localhost:notaport/db',
          ['B4dPortPw'],
        ],
        ['another scheme', 'mysql://probe:N0tPgPw@localhost:3306/db', ['N0tPgPw']],
        [
          'a slash in the password',
          'postgresql://probe:Sl4sh/Pw9@localhost:5432/db',
          ['Sl4sh', 'Pw9'],
        ],
        [
          'a hash in the password',
          'postgresql://probe:H4sh#Pw8@localhost:5432/db',
          ['H4sh', 'Pw8'],
        ],
        [
          'a question mark in the password',
          'postgresql://probe:Qu3st?Pw7@localhost:5432/db',
          ['Qu3st', 'Pw7'],
        ],
        ['no scheme at all', 'probe:N0SchemePw@localhost:5432/db', ['N0SchemePw']],
      ];
      const leaks: string[] = [];
      for (const [label, url, secrets] of cases) {
        const r = await load([fixtureFile, '--database-url', url, '--dry-run']);
        say(`P5 ${label}`, r);
        if (r.code !== 1) leaks.push(`${label}: exit ${r.code}`);
        for (const s of secrets) if (r.out.includes(s)) leaks.push(`${label}: prints ${s}`);
      }
      say('P5 leaks', JSON.stringify(leaks));
      expect(leaks).toEqual([]);
    },
    STEP_MS,
  );

  it(
    'P6 a set DATABASE_URL and a .env file are ignored: only --database-url is used',
    async () => {
      const bogus = 'postgresql://nobody:nobody@127.0.0.1:1/nowhere';
      const url = urlAs('ls_probe_bypass', PW);
      const set = await load([fixtureFile, '--database-url', url, '--dry-run'], {
        DATABASE_URL: bogus,
        DIRECT_URL: bogus,
      });
      say('P6 DATABASE_URL and DIRECT_URL set to a closed port', set);
      expect(set.code).toBe(0);
      expect(set.out).toMatch(new RegExp(`^\\[brand-foods\\] database: ${database}$`, 'm'));
      expect(existsSync(ENV_FILE)).toBe(false);
      writeFileSync(ENV_FILE, `DATABASE_URL="${bogus}"\nDIRECT_URL="${bogus}"\n`);
      try {
        const dotenv = await load([fixtureFile, '--database-url', url, '--dry-run'], {
          DATABASE_URL: undefined,
          DIRECT_URL: undefined,
        });
        say('P6 a .env file naming a closed port, the two variables unset', dotenv);
        expect(dotenv.code).toBe(0);
        expect(dotenv.out).toMatch(new RegExp(`^\\[brand-foods\\] database: ${database}$`, 'm'));
      } finally {
        unlinkSync(ENV_FILE);
      }
    },
    STEP_MS,
  );

  it(
    'P7 a figure of -0 against a stored 0 rewrites nothing',
    async () => {
      const lines = fixtureLines();
      const water = lines.findIndex((l) => l.includes('"usda-branded:2000008"'));
      expect(lines[water]).toContain('"calories":0,"protein_g":0,');
      const changed = [...lines];
      changed[water] = lines[water].replace(
        '"calories":0,"protein_g":0,',
        '"calories":-0,"protein_g":-0.0,',
      );
      const before = await snapshot();
      const r = await load([
        writeGz('probe-negzero.jsonl.gz', changed.join('\n') + '\n'),
        '--database-url',
        DB_URL,
        '--confirm',
      ]);
      say('P7 -0 against 0', r);
      expect(r.code).toBe(0);
      expect(loaded(r.out)?.slice(1)).toEqual(['0', '0', String(fixture.length)]);
      expect(await snapshot()).toEqual(before);
    },
    STEP_MS,
  );

  it(
    'P8 a transaction past its timeout: the next query throws and nothing stays',
    async () => {
      const insert = (key: string) =>
        `INSERT INTO "brand_foods" ("source_key", "name", "calories", "protein_g", "carbs_g", "fat_g",
           "serving_description", "serving_size_grams", "source_file_date")
         VALUES ('${key}', 'Probe', 1, 1, 1, 1, '1 g', 1, '2026-10-29'::date)`;
      const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
      const has = async (key: string) =>
        (
          await prisma.$queryRaw<{ n: number }[]>`
            SELECT count(*)::int AS n FROM "brand_foods" WHERE "source_key" = ${key}`
        )[0].n;
      let queried = 'no error';
      try {
        await prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(insert('off:990001'));
            await wait(2500);
            await tx.$queryRawUnsafe('SELECT 1');
          },
          { maxWait: 5000, timeout: 1000 },
        );
      } catch (e) {
        queried = String(e instanceof Error ? e.message : e);
      }
      const lastLine = (s: string) =>
        s
          .split('\n')
          .filter((l) => l.trim() !== '')
          .slice(-1)[0];
      say('P8 a query after the timeout, last line', lastLine(queried));
      expect(queried).not.toBe('no error');
      expect(await has('off:990001')).toBe(0);
      let returned = 'committed';
      try {
        await prisma.$transaction(
          async (tx) => {
            await tx.$executeRawUnsafe(insert('off:990002'));
            await wait(2500);
          },
          { maxWait: 5000, timeout: 1000 },
        );
      } catch (e) {
        returned = String(e instanceof Error ? e.message : e);
      }
      const kept = await has('off:990002');
      say(
        'P8 a callback that returns after the timeout',
        `${lastLine(returned)} | rows kept: ${kept}`,
      );
      expect(kept).toBe(returned === 'committed' ? 1 : 0);
      await prisma.$executeRawUnsafe(`DELETE FROM "brand_foods" WHERE "source_key" = 'off:990002'`);
    },
    STEP_MS,
  );

  it(
    'P9 the table owner without BYPASSRLS is bound by FORCE: --confirm refused',
    async () => {
      await prisma.$executeRawUnsafe('GRANT CREATE ON SCHEMA public TO ls_probe_owner');
      await prisma.$executeRawUnsafe('ALTER TABLE "brand_foods" OWNER TO ls_probe_owner');
      const before = await snapshot();
      const url = urlAs('ls_probe_owner', PW);
      const dry = await load([fixtureFile, '--database-url', url, '--dry-run']);
      say('P9 dry run as the owner without BYPASSRLS', dry);
      const lines = fixtureLines();
      const extra = lines[1].replace('"usda-branded:2000001"', '"usda-branded:2999999"');
      const r = await load([
        writeGz('probe-owner.jsonl.gz', [...lines, extra].join('\n') + '\n'),
        '--database-url',
        url,
        '--confirm',
      ]);
      say('P9 confirm as the owner without BYPASSRLS', r);
      expect(r.code).toBe(1);
      expect(r.out).toMatch(/row-level security/);
      expect(await snapshot()).toEqual(before);
    },
    STEP_MS,
  );
});

const lastLine = (s: string) =>
  s
    .split('\n')
    .filter((l) => l.trim() !== '')
    .slice(-1)[0] ?? '';

(DB_URL ? describe : describe.skip)(
  'LS-BRAND-TABLE-BE-1-R probe: grants, refused URLs, a failed write, the read',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const TYPED_PW = 'Inv3ntedPw1290';
    let fixtureFile = '';
    const count = async () =>
      (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "brand_foods"`)[0].n;
    const urlFor = (user: string, password: string, edit: (u: URL) => void = () => undefined) => {
      const u = new URL(DB_URL);
      u.username = user;
      u.password = password;
      edit(u);
      return u.toString();
    };

    beforeAll(async () => {
      fixtureFile = writeGz('probe-r-fixture.jsonl.gz', fixtureLines().join('\n') + '\n');
      await prisma.$executeRawUnsafe('ALTER TABLE "brand_foods" OWNER TO postgres');
      await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
    }, STEP_MS);
    afterAll(async () => {
      await prisma.$disconnect();
    });

    it(
      'Q0 the grants in full, and a control table showing the defaults the REVOKE undoes',
      async () => {
        const [t] = await prisma.$queryRaw<{ acl: string | null; rls: boolean; force: boolean }[]>`
          SELECT relacl::text AS acl, relrowsecurity AS rls, relforcerowsecurity AS force
          FROM pg_class WHERE oid = 'public.brand_foods'::regclass`;
        const defaults = await prisma.$queryRaw<{ by: string; kind: string; acl: string }[]>`
          SELECT pg_get_userbyid(d.defaclrole) AS by, d.defaclobjtype::text AS kind, d.defaclacl::text AS acl
          FROM pg_default_acl d JOIN pg_namespace n ON n.oid = d.defaclnamespace
          WHERE n.nspname = 'public' ORDER BY 1, 2`;
        const [policies] = await prisma.$queryRaw<{ n: number }[]>`
          SELECT count(*)::int AS n FROM pg_policy WHERE polrelid = 'public.brand_foods'::regclass`;
        const held = (table: string) =>
          prisma.$queryRawUnsafe<{ role: string; privilege: string }[]>(
            `SELECT r.role, p.privilege
             FROM unnest(ARRAY['anon', 'authenticated', 'public']) AS r(role),
                  unnest(ARRAY['SELECT', 'INSERT', 'UPDATE', 'DELETE', 'TRUNCATE', 'REFERENCES', 'TRIGGER'])
                    AS p(privilege)
             WHERE has_table_privilege(r.role, '${table}', p.privilege) ORDER BY 1, 2`,
          );
        await prisma.$executeRawUnsafe('CREATE TABLE public."ls_probe_r_control" (id int)');
        try {
          const control = await held('public.ls_probe_r_control');
          const table = await held('public.brand_foods');
          say(
            'Q0',
            JSON.stringify({
              table: t,
              policies: policies.n,
              defaults,
              heldOnBrandFoods: table,
              heldOnAControlTable: control.map((c) => `${c.role}:${c.privilege}`).join(' '),
            }),
          );
          expect(table).toEqual([]);
          expect(control.filter((c) => c.role !== 'public').length).toBeGreaterThan(0);
          expect(t.rls && t.force).toBe(true);
          expect(policies.n).toBe(0);
        } finally {
          await prisma.$executeRawUnsafe('DROP TABLE public."ls_probe_r_control"');
        }
      },
      STEP_MS,
    );

    it(
      'Q1 anon and authenticated are refused on every verb; service_role reads',
      async () => {
        const as = async (role: string, sql: string) => {
          try {
            return await prisma.$transaction(async (tx) => {
              await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
              const rows = await tx.$queryRawUnsafe<unknown[]>(sql);
              return `ok, ${rows.length} rows`;
            });
          } catch (e) {
            return lastLine(String(e instanceof Error ? e.message : e)).slice(0, 160);
          }
        };
        const verbs: [string, string][] = [
          ['select', 'SELECT 1 FROM "brand_foods" LIMIT 1'],
          [
            'insert',
            `INSERT INTO "brand_foods" ("source_key", "name", "calories", "protein_g", "carbs_g", "fat_g",
               "serving_description", "serving_size_grams", "source_file_date")
             VALUES ('off:990003', 'Probe', 1, 1, 1, 1, '1 g', 1, '2026-10-29'::date) RETURNING 1`,
          ],
          ['update', `UPDATE "brand_foods" SET "name" = 'x' RETURNING 1`],
          ['delete', 'DELETE FROM "brand_foods" RETURNING 1'],
        ];
        const lines: string[] = [];
        for (const role of ['anon', 'authenticated', 'service_role']) {
          for (const [verb, sql] of verbs.slice(0, role === 'service_role' ? 1 : 4)) {
            lines.push(`${role} ${verb}: ${await as(role, sql)}`);
          }
        }
        say('Q1', lines.join('\n'));
        for (const l of lines.filter((x) => !x.startsWith('service_role'))) {
          expect(l).toMatch(/permission denied/);
        }
        expect(lines[lines.length - 1]).toMatch(/^service_role select: ok/);
        expect(await count()).toBe(0);
      },
      STEP_MS,
    );

    it(
      'Q2 no refused URL prints its password',
      async () => {
        const cases: [string, string, string[]][] = [
          [
            'unknown host',
            `postgresql://invented_user:${TYPED_PW}@no-such-host.invalid:5432/invented_db`,
            [TYPED_PW],
          ],
          [
            'no such database',
            urlFor('ls_probe_bypass', PW, (u) => {
              u.pathname = '/ls_probe_r_no_such_db';
            }),
            [PW],
          ],
          [
            'TLS asked of a server without it',
            urlFor('ls_probe_bypass', PW, (u) => u.searchParams.set('sslmode', 'require')),
            [PW],
          ],
          [
            'a schema that is not there',
            urlFor('ls_probe_bypass', PW, (u) => u.searchParams.set('schema', 'ls_probe_r_nope')),
            [PW],
          ],
          [
            'a connection_limit that is not a number',
            urlFor('ls_probe_bypass', PW, (u) => u.searchParams.set('connection_limit', 'abc')),
            [PW],
          ],
          ['a role that is not there', urlFor('ls_probe_r_nobody', TYPED_PW), [TYPED_PW]],
          [
            'an @ in the password, not encoded',
            'postgresql://invented_user:Inv3nted@Pw1290@127.0.0.1:1/invented_db',
            ['Inv3nted', 'Pw1290'],
          ],
          [
            'a percent sign in the password, not encoded',
            'postgresql://invented_user:Inv3nted%Pw1290zz@127.0.0.1:1/invented_db',
            ['Pw1290zz'],
          ],
          [
            'a closed port on an IPv6 address',
            `postgresql://invented_user:${TYPED_PW}@[::1]:1/invented_db`,
            [TYPED_PW],
          ],
          ['no host', `postgresql://invented_user:${TYPED_PW}@/invented_db`, [TYPED_PW]],
          [
            'a space in the URL',
            `postgresql://invented_user:${TYPED_PW}@127.0.0.1:1/invented db`,
            [TYPED_PW],
          ],
        ];
        const leaks: string[] = [];
        for (const [label, url, secrets] of cases) {
          const r = await load([fixtureFile, '--database-url', url, '--dry-run']);
          say(`Q2 ${label}`, r);
          if (r.code !== 1) leaks.push(`${label}: exit ${r.code}`);
          for (const s of secrets) if (r.out.includes(s)) leaks.push(`${label}: prints ${s}`);
        }
        say('Q2 leaks', JSON.stringify(leaks));
        expect(leaks).toEqual([]);
      },
      STEP_MS,
    );

    it(
      'Q3 a row the checker passes and Postgres refuses (a NUL in a name) in the second batch: nothing kept',
      async () => {
        const rows = generatedRows(700);
        rows[650] = { ...rows[650], name: 'Probe\u0000Name' };
        const file = writeGz('probe-r-nul.jsonl.gz', brandListText(rows));
        const before = await count();
        const dry = await load([file, '--database-url', DB_URL, '--dry-run']);
        say('Q3 dry run of a file with a NUL in one name', dry);
        const r = await load([file, '--database-url', DB_URL, '--confirm']);
        say('Q3 confirm of the same file', r);
        expect(r.code).toBe(1);
        expect(await count()).toBe(before);
      },
      STEP_MS,
    );

    it(
      'Q4 the word search and the barcode lookup never throw on what a person can type',
      async () => {
        const ok = await load([fixtureFile, '--database-url', DB_URL, '--confirm']);
        expect(ok.code).toBe(0);
        const show = (t: unknown) =>
          JSON.stringify(typeof t === 'string' ? t.slice(0, 40) : String(t));
        const typed: unknown[] = [
          `'`,
          `"`,
          `a'b`,
          'yogurt:',
          ':',
          'a:b',
          'yogurt & greek',
          '&',
          'yogurt | greek',
          '|',
          '!',
          '!yogurt',
          '(yogurt',
          'yogurt)',
          '()',
          '<->',
          'yogurt <-> greek',
          'yogurt:*',
          ':*',
          '*',
          '\\',
          'yogurt\\',
          `yogurt'; DROP TABLE "brand_foods"; --`,
          '%',
          '_',
          'the',
          'the and of',
          'a',
          'of the yogurt',
          'y'.repeat(250),
          'yogurt '.repeat(60),
          `${'y'.repeat(199)}\u{1F600}`,
          '\u{1F600}',
          '\u{1F600} yogurt',
          '\ud83d',
          'молоко',
          '牛奶',
          'حليب',
          'İstanbul',
          'ｙｏｇｕｒｔ',
          '٣',
          '１２３',
          '1e5',
          '5x',
          '-1',
          '0',
          '00012',
          '\u0000yogurt',
          'yo\u0000gurt',
          '\t\n',
          '',
          '   ',
          'yogurt​greek',
          'é',
          'ß',
          '\u{1D49C}',
          '\u{20000}',
          null,
          undefined,
          123,
          {},
          [],
          true,
        ];
        const words: string[] = [];
        for (const t of typed) {
          let got: string;
          try {
            got = `${(await searchBrandFoods(prisma, t as string)).length} rows`;
          } catch (e) {
            got = `THREW ${lastLine(String(e instanceof Error ? e.message : e))}`;
          }
          words.push(`${show(t)} -> ${got}`);
        }
        say('Q4 typed', words.join('\n'));
        const limits: unknown[] = [0, -1, 1.9, NaN, Infinity, -Infinity, 51, 1e308, '2', null, 2];
        const limited: string[] = [];
        for (const l of limits) {
          let got: string;
          try {
            got = `${(await searchBrandFoods(prisma, 'yogurt', l as number)).length} rows`;
          } catch (e) {
            got = `THREW ${lastLine(String(e instanceof Error ? e.message : e))}`;
          }
          limited.push(`limit ${String(l)} (${typeof l}) -> ${got}`);
        }
        say('Q4 limits, three rows match', limited.join('\n'));
        const codes: unknown[] = [
          '0',
          '0000',
          '00000000000000',
          '000000000000000',
          '123456789012345',
          '041234500017',
          '0041234500017',
          '00041234500017',
          '41234500017',
          ' 041234500017 ',
          '041234500017\n',
          '+41234500017',
          '4.1234500017e10',
          '４１２３４５０００１７',
          '',
          ' ',
          'abc',
          '5012345678900',
          '412347',
          '0000000412347',
          '041234500031',
          '0041234500031',
          41234500017,
          null,
          undefined,
          {},
          [],
        ];
        const scanned: string[] = [];
        for (const c of codes) {
          let got: string;
          try {
            got = (await findBrandFoodByBarcode(prisma, c as string))?.source_key ?? 'null';
          } catch (e) {
            got = `THREW ${lastLine(String(e instanceof Error ? e.message : e))}`;
          }
          scanned.push(`${show(c)} -> ${got}`);
        }
        say('Q4 scanned', scanned.join('\n'));
        expect([...words, ...limited, ...scanned].filter((r) => r.includes('THREW'))).toEqual([]);
        expect(scanned[5]).toBe('"041234500017" -> usda-branded:2000001');
        expect(scanned[8]).toBe('"41234500017" -> usda-branded:2000001');
        expect(scanned[21]).toBe('"0041234500031" -> usda-branded:2000003');
        expect(scanned.slice(0, 5).every((s) => s.endsWith('-> null'))).toBe(true);
      },
      STEP_MS,
    );

    it(
      'Q7 10,000 rows: the time a batch takes here, against the 3,600,000 ms the transaction is given',
      async () => {
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        const file = writeGz('probe-r-10000.jsonl.gz', brandListText(generatedRows(10_000)));
        const t0 = Date.now();
        const first = await load([file, '--database-url', DB_URL, '--confirm']);
        const t1 = Date.now();
        const second = await load([file, '--database-url', DB_URL, '--confirm']);
        const t2 = Date.now();
        say('Q7 first load', first);
        say('Q7 second load', second);
        say('Q7 wall clock', `first ${t1 - t0} ms, second ${t2 - t1} ms, 20 batches each`);
        expect(first.code).toBe(0);
        expect(second.code).toBe(0);
        expect(await count()).toBe(10_000);
      },
      STEP_MS,
    );
  },
);
