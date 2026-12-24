/**
 * Review LS round 1 on 1392: the real migration file through the real Prisma command, on a storage schema
 * shaped like the hosted one (both tables owned by supabase_storage_admin, row security on, the release role
 * is neither superuser nor owner). Never merged.
 */
import { spawnSync } from 'child_process';
import { join } from 'path';
import type { Prisma } from '@prisma/client';
import { PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('ls-1392: no TEST_DATABASE_URL');
const NAME = '20270502013700_coach_media_bucket';
const ROOT = join(__dirname, '../..');
const FILE = `prisma/migrations/${NAME}/migration.sql`;
const DOWN = `prisma/migrations/${NAME}/down.sql`;
jest.setTimeout(240000);

const FIXTURE = [
  `DO $r$ BEGIN
     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN CREATE ROLE supabase_storage_admin NOLOGIN NOINHERIT; END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tgp_release') THEN CREATE ROLE tgp_release LOGIN PASSWORD 'tgp_release' NOSUPERUSER BYPASSRLS; END IF;
     IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'tgp_custom_jwt') THEN CREATE ROLE tgp_custom_jwt NOLOGIN NOSUPERUSER NOBYPASSRLS; END IF;
   END $r$`,
  `CREATE SCHEMA storage`,
  `CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, owner uuid, public boolean DEFAULT false,
     avif_autodetection boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[], owner_id text,
     type text NOT NULL DEFAULT 'STANDARD', updated_at timestamptz DEFAULT now())`,
  `CREATE UNIQUE INDEX bname ON storage.buckets (name)`,
  `CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id),
     name text, owner uuid, owner_id text, UNIQUE (bucket_id, name))`,
  `CREATE FUNCTION storage.protect_delete() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN
     IF coalesce(current_setting('storage.allow_delete_query', true), 'false') <> 'true' THEN
       RAISE EXCEPTION 'Direct deletion from storage tables is not allowed.' USING ERRCODE = '42501'; END IF; RETURN NULL; END $f$`,
  `CREATE TRIGGER protect_buckets_delete BEFORE DELETE ON storage.buckets FOR EACH STATEMENT EXECUTE FUNCTION storage.protect_delete()`,
  `ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY`,
  `ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY`,
  `GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role, tgp_release, tgp_custom_jwt, supabase_storage_admin`,
  `GRANT ALL ON storage.buckets, storage.objects TO anon, authenticated, service_role, tgp_release, tgp_custom_jwt`,
  `ALTER TABLE storage.objects OWNER TO supabase_storage_admin`,
  `ALTER TABLE storage.buckets OWNER TO supabase_storage_admin`,
  `INSERT INTO storage.buckets (id, name, public) VALUES ('avatars', 'avatars', true)`,
  `INSERT INTO storage.objects (bucket_id, name) VALUES ('avatars', 'a.png')`,
  `GRANT USAGE ON SCHEMA public TO tgp_release`,
  `GRANT ALL ON public._prisma_migrations TO tgp_release`,
];

(DB_URL ? describe : describe.skip)('LS 1392: the release itself, on a storage schema of another owner', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } } });
  const sql = (q: string) => db.$executeRawUnsafe(q);
  const rows = <T>(q: string) => db.$queryRawUnsafe<T[]>(q);
  const releaseUrl = () => {
    const u = new URL(DB_URL);
    u.username = 'tgp_release';
    u.password = 'tgp_release';
    return u.toString();
  };
  const cli = (...args: string[]) => {
    const r = spawnSync('npx', ['prisma', ...args], {
      cwd: ROOT,
      encoding: 'utf8',
      env: { ...process.env, DATABASE_URL: releaseUrl(), DIRECT_URL: releaseUrl() },
    });
    return { code: r.status, out: `${r.stdout}\n${r.stderr}` };
  };
  const file = (f: string) => cli('db', 'execute', '--url', releaseUrl(), '--file', f);
  const state = async () => ({
    bucket: await rows(`SELECT public, file_size_limit::int AS lim, allowed_mime_types AS types FROM storage.buckets WHERE id = 'coach-media'`),
    fence: (await rows<{ n: number }>(`SELECT count(*)::int AS n FROM pg_policies WHERE schemaname = 'storage' AND policyname = 'coach_media_api_roles_fence'`))[0].n,
  });
  const ledger = () =>
    rows<{ done: boolean; back: boolean }>(
      `SELECT finished_at IS NOT NULL AS done, rolled_back_at IS NOT NULL AS back FROM public._prisma_migrations WHERE migration_name = '${NAME}' ORDER BY started_at`,
    );
  const as = <T>(role: string, q: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
      return q(tx);
    });
  const touch = (role: string, q: string) =>
    as(role, (tx) => tx.$executeRawUnsafe(q)).catch((e: { meta?: { code?: string } }) => e.meta?.code ?? String(e));

  beforeAll(async () => {
    for (const s of FIXTURE) await sql(s);
    await sql(`DELETE FROM public._prisma_migrations WHERE migration_name = '${NAME}'`); // pending, as on the live server
  });
  afterAll(async () => {
    await sql('DROP SCHEMA IF EXISTS storage CASCADE');
    await db.$disconnect();
  });

  it('R1 the fence is refused: the deploy stops, no bucket, no fence, and the next deploy refuses too', async () => {
    const first = cli('migrate', 'deploy');
    expect(first.code).not.toBe(0);
    expect(first.out).toMatch(/42501|must be owner/);
    expect(await state()).toEqual({ bucket: [], fence: 0 });
    expect(await ledger()).toEqual([{ done: false, back: false }]);
    const second = cli('migrate', 'deploy');
    expect(second.code).not.toBe(0);
    expect(second.out).toMatch(/P3009/);
    expect(await state()).toEqual({ bucket: [], fence: 0 });
  });

  it('R2 the same file goes through once the role may write rules there, and a further deploy has nothing to do', async () => {
    await sql('GRANT supabase_storage_admin TO tgp_release');
    expect(cli('migrate', 'resolve', '--rolled-back', NAME).code).toBe(0);
    const go = cli('migrate', 'deploy');
    expect([go.code, go.code ? go.out : '']).toEqual([0, '']);
    expect(await state()).toEqual({ bucket: [{ public: false, lim: null, types: null }], fence: 1 });
    expect(cli('migrate', 'deploy').out).toMatch(/No pending migrations/);
    expect((await ledger()).filter((r) => r.done && !r.back)).toHaveLength(1);
  });

  it('R3 a reader who holds the table: the file gives up after about five seconds and leaves nothing half done', async () => {
    await sql(`SELECT set_config('storage.allow_delete_query', 'true', false)`);
    expect(file(DOWN).code).toBe(0);
    await sql(`UPDATE storage.buckets SET public = true WHERE id = 'coach-media'`);
    let took = 0;
    let r = { code: 0 as number | null, out: '' };
    await db.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe('SELECT 1 AS x FROM storage.objects LIMIT 1');
        const t = Date.now();
        r = file(FILE);
        took = Date.now() - t;
      },
      { timeout: 60000 },
    );
    expect(r.code).not.toBe(0);
    expect(r.out).toMatch(/lock timeout|55P03/);
    expect(took).toBeGreaterThan(4500);
    expect(took).toBeLessThan(30000);
    expect(await state()).toEqual({ bucket: [{ public: true, lim: null, types: null }], fence: 0 });
  });

  it('R4 made by hand with public empty, rules of its own and files: private, fenced, files kept; the way back and again', async () => {
    await sql(`UPDATE storage.buckets SET public = NULL, file_size_limit = 1000, allowed_mime_types = ARRAY['application/pdf'] WHERE id = 'coach-media'`);
    await sql(`INSERT INTO storage.objects (bucket_id, name) VALUES ('coach-media', 'K/1/a.pdf')`);
    await sql(`CREATE POLICY hand_all ON storage.objects FOR ALL TO anon, authenticated, tgp_custom_jwt USING (true) WITH CHECK (true)`);
    for (let i = 0; i < 2; i += 1) {
      expect(file(FILE).code).toBe(0);
      expect(await state()).toEqual({ bucket: [{ public: false, lim: 1000, types: ['application/pdf'] }], fence: 1 });
    }
    expect(file(DOWN).code).toBe(0);
    expect(file(DOWN).code).toBe(0);
    expect((await state()).bucket).toHaveLength(1);
    expect(file(FILE).code).toBe(0);
    expect(await rows(`SELECT name FROM storage.objects WHERE bucket_id = 'coach-media'`)).toEqual([{ name: 'K/1/a.pdf' }]);
  });

  it('R5 plain logins: no read, no lock, no move in or out, no upsert, no rename over; another bucket still works', async () => {
    for (const role of ['anon', 'authenticated', 'tgp_custom_jwt']) {
      const seen = await as(role, (tx) =>
        tx.$queryRawUnsafe<{ b: string }[]>('SELECT DISTINCT bucket_id AS b FROM storage.objects'),
      );
      const locked = await as(role, (tx) =>
        tx.$queryRawUnsafe<unknown[]>(`SELECT id FROM storage.objects WHERE bucket_id = 'coach-media' FOR UPDATE`),
      );
      expect([role, seen, locked]).toEqual([role, [{ b: 'avatars' }], []]);
      expect([
        role,
        await touch(role, `UPDATE storage.objects SET bucket_id = 'coach-media', name = 'K/1/b.pdf' WHERE bucket_id = 'avatars'`),
        await touch(role, `UPDATE storage.objects SET bucket_id = 'avatars' WHERE bucket_id = 'coach-media'`),
        await touch(role, `INSERT INTO storage.objects (bucket_id, name) VALUES ('coach-media', 'K/1/a.pdf') ON CONFLICT (bucket_id, name) DO UPDATE SET owner_id = 'x'`),
        await touch(role, `INSERT INTO storage.objects (bucket_id, name) VALUES ('coach-media', 'K/1/a.pdf') ON CONFLICT DO NOTHING`),
        await touch(role, `UPDATE storage.buckets SET public = true WHERE id = 'coach-media'`),
        await touch(role, `UPDATE storage.objects SET owner_id = 'me' WHERE bucket_id = 'avatars'`),
      ]).toEqual([role, '42501', 0, '42501', '42501', 0, 1]);
    }
    expect(await rows(`SELECT bucket_id AS b, name, owner_id AS o FROM storage.objects ORDER BY 1`)).toEqual([
      { b: 'avatars', name: 'a.png', o: 'me' },
      { b: 'coach-media', name: 'K/1/a.pdf', o: null },
    ]);
    // the server's own role: read, write, remove
    const del = await db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE service_role');
      const put = await tx.$executeRawUnsafe(`INSERT INTO storage.objects (bucket_id, name) VALUES ('coach-media', 'community-classroom/w/p/video/1')`);
      return [put, await tx.$executeRawUnsafe(`DELETE FROM storage.objects WHERE bucket_id = 'coach-media' AND name LIKE 'community-classroom/%'`)];
    });
    expect(del).toEqual([1, 1]);
  });

  it('R6 a size sent to the server makes the library answer impossible to write as JSON (as on main)', async () => {
    expect(() => JSON.stringify({ media: [{ byte_size: BigInt(5) }] })).toThrow(/BigInt/);
  });
});
