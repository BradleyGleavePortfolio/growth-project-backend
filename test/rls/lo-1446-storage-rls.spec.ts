/** LO probe of #1446, never to be merged: the migration through prisma migrate deploy on each state of the storage. */
import { execFileSync, spawnSync } from 'child_process';
import { readFileSync } from 'fs';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';

const RAW = process.env.TEST_DATABASE_URL ?? '';
const url = new URL(RAW);
url.search = '';
const DB = url.toString();
const NAME = '20270502014800_exercise_clips_bucket';
const ROOT = join(__dirname, '../..');
const UP = readFileSync(join(ROOT, 'prisma/migrations', NAME, 'migration.sql'), 'utf8');
const DOWN = readFileSync(join(ROOT, 'prisma/migrations', NAME, 'down.sql'), 'utf8');
const DOWN_FILE = join(ROOT, 'prisma/migrations', NAME, 'down.sql');

const at = (user?: string) => {
  const u = new URL(DB);
  if (user) [u.username, u.password] = [user, user];
  return u.toString();
};
/** One simple query, all or nothing, as Prisma's engine sends a migration file. */
const psql = (q: string, user?: string) => {
  const r = spawnSync('psql', [at(user), '-XAtq', '-v', 'ON_ERROR_STOP=1', '-c', q], { encoding: 'utf8' });
  return { ok: r.status === 0, out: r.stdout.trim(), err: r.stderr.trim() };
};
const must = (q: string, user?: string) => {
  const r = psql(q, user);
  if (!r.ok) throw new Error(`${q.slice(0, 200)}\n${r.err}`);
  return r.out;
};
const deploy = () => {
  must(`DELETE FROM _prisma_migrations WHERE migration_name = '${NAME}'`);
  const r = spawnSync('npx', ['prisma', 'migrate', 'deploy'], {
    cwd: ROOT, encoding: 'utf8', env: { ...process.env, DATABASE_URL: DB, DIRECT_URL: DB },
  });
  return { ok: r.status === 0, said: `${r.stdout}\n${r.stderr}` };
};
const recorded = () =>
  must(`SELECT count(*) FROM _prisma_migrations WHERE migration_name = '${NAME}' AND finished_at IS NOT NULL`);

/** The storage as Supabase publishes it today, as far as a bucket, a file and their rules go. */
const STORAGE = `
DO $r$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN CREATE ROLE supabase_storage_admin NOLOGIN NOINHERIT; END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lo_migrator') THEN CREATE ROLE lo_migrator LOGIN PASSWORD 'lo_migrator' NOSUPERUSER BYPASSRLS; END IF;
END $r$;
GRANT supabase_storage_admin TO lo_migrator WITH ADMIN OPTION;
CREATE SCHEMA storage;
CREATE TYPE storage.buckettype AS ENUM ('STANDARD', 'ANALYTICS', 'VECTOR');
CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, owner uuid, created_at timestamptz DEFAULT now(),
  updated_at timestamptz DEFAULT now(), public boolean DEFAULT false, avif_autodetection boolean DEFAULT false,
  file_size_limit bigint, allowed_mime_types text[], owner_id text, type storage.buckettype NOT NULL DEFAULT 'STANDARD');
CREATE UNIQUE INDEX bname ON storage.buckets (name);
CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id),
  name text, owner uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(), last_accessed_at timestamptz DEFAULT now(),
  metadata jsonb, path_tokens text[] GENERATED ALWAYS AS (string_to_array(name, '/')) STORED, version text, owner_id text, user_metadata jsonb);
CREATE UNIQUE INDEX bucketid_objname ON storage.objects (bucket_id, name);
CREATE TABLE storage.s3_multipart_uploads (id text PRIMARY KEY, bucket_id text NOT NULL REFERENCES storage.buckets (id), key text NOT NULL);
ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY;
ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY;
GRANT ALL ON SCHEMA storage TO supabase_storage_admin;
GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role, lo_migrator;
GRANT ALL ON ALL TABLES IN SCHEMA storage TO anon, authenticated, service_role, lo_migrator;
ALTER TABLE storage.buckets OWNER TO supabase_storage_admin;
ALTER TABLE storage.objects OWNER TO supabase_storage_admin;
CREATE FUNCTION storage.protect_delete() RETURNS trigger LANGUAGE plpgsql AS $p$ BEGIN
  IF COALESCE(current_setting('storage.allow_delete_query', true), 'false') != 'true' THEN
    RAISE EXCEPTION 'Direct deletion from storage tables is not allowed. Use the Storage API instead.' USING ERRCODE = '42501';
  END IF; RETURN NULL; END $p$;
CREATE TRIGGER protect_buckets_delete BEFORE DELETE ON storage.buckets FOR EACH STATEMENT EXECUTE FUNCTION storage.protect_delete();
CREATE TRIGGER protect_objects_delete BEFORE DELETE ON storage.objects FOR EACH STATEMENT EXECUTE FUNCTION storage.protect_delete();
INSERT INTO storage.buckets (id, name, public) VALUES ('avatars', 'avatars', true), ('coach-media', 'coach-media', false);
INSERT INTO storage.objects (bucket_id, name) VALUES ('avatars', 'a.png'), ('coach-media', 'plan.pdf');
CREATE POLICY everything ON storage.objects FOR ALL USING (true) WITH CHECK (true);
`;
const HAND = (isPublic: string) => `
INSERT INTO storage.buckets (id, name, public, file_size_limit, allowed_mime_types, owner_id, created_at, updated_at)
  VALUES ('exercise-clips', 'exercise-clips', ${isPublic}, 52428800, ARRAY['video/mp4'], 'the-owner', '2026-12-20', '2026-12-21');
INSERT INTO storage.objects (bucket_id, name, metadata) VALUES ('exercise-clips', 'push-003.mp4', '{"size": 7}'), ('exercise-clips', 'folder/pull-001.mp4', '{"size": 9}');
CREATE POLICY "Public Access" ON storage.objects FOR SELECT TO anon, authenticated USING (bucket_id = 'exercise-clips');`;

/** Every bucket but ours, every file, and every rule but our fence, each with its row version. */
const rest = () =>
  must(`SELECT json_agg(x ORDER BY x)::text FROM (
    SELECT to_jsonb(b)::text || xmin::text AS x FROM storage.buckets b WHERE id <> 'exercise-clips'
    UNION ALL SELECT to_jsonb(o)::text || xmin::text FROM storage.objects o
    UNION ALL SELECT to_jsonb(p)::text FROM pg_policies p WHERE schemaname = 'storage' AND policyname <> 'exercise_clips_api_roles_fence') y`);
const ours = () => must(`SELECT to_jsonb(b)::text FROM storage.buckets b WHERE id = 'exercise-clips'`);
const version = () => must(`SELECT xmin::text FROM storage.buckets WHERE id = 'exercise-clips'`);
const fence = () =>
  must(`SELECT permissive || ' ' || cmd || ' ' || roles::text || ' ' || qual || ' ' || with_check FROM pg_policies WHERE policyname = 'exercise_clips_api_roles_fence'`);
const FENCE = `RESTRICTIVE ALL {public} (bucket_id IS DISTINCT FROM 'exercise-clips'::text) (bucket_id IS DISTINCT FROM 'exercise-clips'::text)`;
const as = (role: string, q: string) => {
  const r = psql(`BEGIN; SET LOCAL ROLE ${role}; ${q}; ROLLBACK`);
  return r.ok ? r.out : `REFUSED ${r.err.split('\n')[0]}`;
};
const drop = () => psql('DROP SCHEMA IF EXISTS storage CASCADE');

describe('LO 1446: the migration as the storage meets it', () => {
  jest.setTimeout(120_000);
  beforeEach(() => { drop(); });
  afterAll(() => { drop(); });

  it('A no storage schema: the release goes through, nothing is made, the way back does nothing', () => {
    const r = deploy();
    expect([r.ok, recorded()]).toEqual([true, '1']);
    expect(must(`SELECT count(*) FROM pg_namespace WHERE nspname = 'storage'`)).toBe('0');
    expect(psql(DOWN).ok).toBe(true);
  });

  it('B no place yet: it is made private, fenced, and nothing else is touched', () => {
    must(STORAGE);
    const before = rest();
    const r = deploy();
    expect([r.ok, recorded()]).toEqual([true, '1']);
    expect(JSON.parse(ours())).toMatchObject({ id: 'exercise-clips', name: 'exercise-clips', public: false, type: 'STANDARD', file_size_limit: null, allowed_mime_types: null });
    expect(fence()).toBe(FENCE);
    expect(rest()).toBe(before);
  });

  it.each<[string, boolean | null]>([['false', false], ['true', true], ['NULL', null]])('C made by hand, public = %s, with files and an open rule of its own: private, all else kept, and shut', (word, was) => {
    must(STORAGE);
    must(HAND(word));
    const [before, mine, row] = [rest(), JSON.parse(ours()), version()];
    expect(mine.public).toBe(was);
    expect(as('anon', `SELECT count(*) FROM storage.objects WHERE bucket_id = 'exercise-clips'`)).toBe('2'); // open before
    const r = deploy();
    expect([r.ok, recorded()]).toEqual([true, '1']);
    expect(JSON.parse(ours())).toEqual({ ...mine, public: false });
    expect(rest()).toBe(before);
    expect(fence()).toBe(FENCE);
    if (word === 'false') expect(version()).toBe(row);
    for (const role of ['anon', 'authenticated']) {
      expect(as(role, `SELECT count(*) FROM storage.objects WHERE bucket_id = 'exercise-clips'`)).toBe('0');
      expect(as(role, `SELECT count(*) FROM storage.objects WHERE name LIKE 'push%'`)).toBe('0');
      expect(as(role, `SELECT count(*) FROM storage.objects`)).toBe('2'); // avatars and coach-media, whose own fence is not in this fixture
    }
    expect(as('service_role', `SELECT count(*) FROM storage.objects WHERE bucket_id = 'exercise-clips'`)).toBe('2');
  });

  it('D the same migration twice: the second writes nothing', () => {
    must(STORAGE);
    must(HAND('true'));
    expect(deploy().ok).toBe(true);
    const [mine, row, all] = [ours(), version(), rest()];
    expect(deploy().ok).toBe(true);
    expect([ours(), version(), rest(), fence()]).toEqual([mine, row, all, FENCE]);
  });

  it('E no app login gets a file in, out, over or away; nor makes the place public', () => {
    must(STORAGE);
    must(HAND('false'));
    expect(deploy().ok).toBe(true);
    const got: Record<string, string[]> = {};
    for (const role of ['anon', 'authenticated', 'service_role']) {
      got[role] = [
        `INSERT INTO storage.objects (bucket_id, name) VALUES ('exercise-clips', 'x.mp4') RETURNING 1`,
        `WITH u AS (UPDATE storage.objects SET bucket_id = 'exercise-clips' WHERE bucket_id = 'avatars' RETURNING 1) SELECT count(*) FROM u`,
        `WITH u AS (UPDATE storage.objects SET bucket_id = 'avatars' WHERE bucket_id = 'exercise-clips' RETURNING 1) SELECT count(*) FROM u`,
        `SET LOCAL storage.allow_delete_query = 'true'; WITH u AS (DELETE FROM storage.objects WHERE bucket_id = 'exercise-clips' RETURNING 1) SELECT count(*) FROM u`,
        `WITH u AS (UPDATE storage.buckets SET public = true WHERE id = 'exercise-clips' RETURNING 1) SELECT count(*) FROM u`,
        `SELECT count(*) FROM storage.buckets WHERE id = 'exercise-clips'`,
      ].map((q) => as(role, q));
    }
    const no = 'REFUSED ERROR:  new row violates row-level security policy "exercise_clips_api_roles_fence" for table "objects"';
    expect(got).toEqual({
      anon: [no, no, '0', '0', '0', '0'],
      authenticated: [no, no, '0', '0', '0', '0'],
      service_role: ['1', '1', '2', '2', '1', '1'],
    });
  });

  it('F a rule of the same name that lets everything in is replaced; a place without a table of files stops the release and makes nothing', () => {
    must(STORAGE);
    must(HAND('false'));
    must(`CREATE POLICY exercise_clips_api_roles_fence ON storage.objects FOR ALL USING (true)`);
    expect(deploy().ok).toBe(true);
    expect(fence()).toBe(FENCE);
    must(`DELETE FROM _prisma_migrations WHERE migration_name = '${NAME}'; DROP SCHEMA storage CASCADE; ${STORAGE}; DROP TABLE storage.objects CASCADE`);
    const r = psql(UP);
    expect([r.ok, r.err]).toEqual([false, expect.stringContaining('refusing to create an unfenced bucket')]);
    expect(ours()).toBe('');
  });

  it('G as a login that is not a superuser: up, down refused with files, down when empty, up again', () => {
    must(STORAGE);
    must(HAND('true'));
    expect(psql(UP, 'lo_migrator')).toMatchObject({ ok: true });
    expect([JSON.parse(ours()).public, fence()]).toEqual([false, FENCE]);
    const kept = [ours(), rest(), fence()];
    const full = psql(DOWN, 'lo_migrator');
    expect([full.ok, full.err]).toEqual([false, expect.stringContaining('still holds clips')]);
    expect([ours(), rest(), fence()]).toEqual(kept);
    must(`SET storage.allow_delete_query = 'true'; DELETE FROM storage.objects WHERE bucket_id = 'exercise-clips'`);
    must(`INSERT INTO storage.s3_multipart_uploads VALUES ('u1', 'exercise-clips', 'push-001.mp4')`);
    const under = psql(DOWN, 'lo_migrator');
    expect([under.ok, under.err]).toEqual([false, expect.stringContaining('s3_multipart_uploads')]);
    expect([ours() !== '', fence()]).toEqual([true, FENCE]);
    must(`DELETE FROM storage.s3_multipart_uploads`);
    const others = rest();
    // Through psql -f, and in the same session the guard is shut again.
    const f = spawnSync('psql', [at('lo_migrator'), '-XAtq', '-v', 'ON_ERROR_STOP=1', '-f', DOWN_FILE, '-c', `DELETE FROM storage.buckets WHERE id = 'avatars'`], { encoding: 'utf8' });
    expect([f.status !== 0, f.stderr]).toEqual([true, expect.stringContaining('Direct deletion')]);
    expect([ours(), fence(), rest()]).toEqual(['', '', others]);
    expect(psql(UP, 'lo_migrator').ok).toBe(true);
    expect([JSON.parse(ours()).public, fence(), rest()]).toEqual([false, FENCE, others]);
  });

  it('H a file is being read or written the whole time: it gives up after five seconds, and nothing of it stays', async () => {
    must(STORAGE);
    const prisma = new PrismaClient({ datasources: { db: { url: DB } } });
    let r = { ok: true, out: '', err: '' };
    let ms = 0;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRawUnsafe('SELECT count(*)::int FROM storage.objects');
      const from = Date.now();
      r = psql(UP);
      ms = Date.now() - from;
    }, { timeout: 60_000 });
    await prisma.$disconnect();
    expect([r.ok, r.err]).toEqual([false, expect.stringContaining('lock timeout')]);
    expect(ms).toBeGreaterThan(4_500);
    expect(ms).toBeLessThan(9_000);
    expect([ours(), fence()]).toEqual(['', '']);
    expect(psql(UP).ok).toBe(true);
    expect(fence()).toBe(FENCE);
  });

  it('I the page of the owner: the check of a whole folder says 0 and 0', () => {
    const dir = execFileSync('mktemp', ['-d'], { encoding: 'utf8' }).trim();
    const run = (...a: string[]) => spawnSync('npx', ['ts-node', 'scripts/exercise-clip-names.ts', ...a], { cwd: ROOT, encoding: 'utf8' });
    const ids = run().stdout.trim().split('\n').map((l) => l.split('  ')[0]);
    for (const id of ids) execFileSync('touch', [join(dir, `${id}.mp4`)]);
    const good = run(dir).stdout;
    execFileSync('touch', [join(dir, 'push-003.MP4')]);
    execFileSync('mkdir', [join(dir, 'more')]);
    expect([good, run(dir).stdout]).toEqual([
      'Exercises without a clip here: 0 of 392\nFiles that fit no exercise: 0\n',
      'Exercises without a clip here: 0 of 392\nFiles that fit no exercise: 2\n  more\n  push-003.MP4\n',
    ]);
  });
});
