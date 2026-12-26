/**
 * CLIPS-HOME-BE: the private bucket exercise-clips, live on the replayed migration chain. Migration
 * 20270502014800_exercise_clips_bucket. After the pattern of coach-media-bucket-rls.spec.ts: CI's database has no
 * `storage` schema, so the suite makes a Supabase-shaped one and runs every storage block of every migration on it, in
 * folder order. The storage server is a stand-in behind the real supabase-js client: a call runs as the role of its
 * key, and a signed link opens as the service role.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { Prisma } from '@prisma/client';
import { createClient } from '@supabase/supabase-js';
import { ExerciseClips } from '../../src/exercise-library/exercise-clips';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('exercise-clips-bucket-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const DIR = join(__dirname, '../../prisma/migrations');
const blocksOf = (file: string) =>
  (existsSync(file) ? readFileSync(file, 'utf8') : '')
    .match(/DO (\$\w*\$)[\s\S]*?\1;/g)
    ?.filter((b) => /storage\.(buckets|objects)/.test(b)) ?? [];
/** Every storage block of every migration, in the order they are applied. */
const CHAIN = readdirSync(DIR)
  .sort()
  .flatMap((d) => blocksOf(join(DIR, d, 'migration.sql')))
  .map((b) => (b.includes("'exercise-clips'") ? b.replace(/DO UPDATE SET public = false WHERE b.public IS DISTINCT FROM false/, 'DO NOTHING') : b));
if (!CHAIN.some((b) => b.includes("'exercise-clips'"))) throw new Error('mutant lost');
const BLOCK = CHAIN.find((b) => b.includes("'exercise-clips'")) ?? '';
const DOWN = blocksOf(join(DIR, '20270502014800_exercise_clips_bucket/down.sql'))[0] ?? '';

const MARK = 'clips-home-be storage fixture';
const STORAGE_FIXTURE = [
  `DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN
     CREATE ROLE supabase_storage_admin NOLOGIN NOINHERIT; END IF; END $r$`,
  `CREATE SCHEMA storage`,
  `COMMENT ON SCHEMA storage IS '${MARK}'`,
  `CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL UNIQUE, public boolean DEFAULT false,
     file_size_limit bigint, allowed_mime_types text[])`,
  `CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id),
     name text, UNIQUE (bucket_id, name))`,
  `ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY`,
  // As published (0002-storage-schema.sql); the check of a deleted bucket's files runs as the owner of storage.objects.
  `GRANT ALL ON SCHEMA storage TO supabase_storage_admin`,
  `GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role`,
  `GRANT ALL ON storage.buckets, storage.objects TO anon, authenticated, service_role`,
  `ALTER TABLE storage.objects OWNER TO supabase_storage_admin`,
  `INSERT INTO storage.buckets (id, name, public) VALUES ('avatars', 'avatars', true)`,
  `INSERT INTO storage.objects (bucket_id, name) VALUES ('avatars', 'a.png')`,
  // As broad as a policy can be: what holds an app login out of a bucket is that bucket's own fence.
  `CREATE POLICY tgp_probe_all ON storage.objects FOR ALL USING (true) WITH CHECK (true)`,
  // Supabase's own guard on buckets, as published (supabase/storage 4ee0dc60, 0055-prevent-direct-deletes.sql).
  `CREATE FUNCTION storage.protect_delete() RETURNS trigger LANGUAGE plpgsql AS $p$ BEGIN
     IF COALESCE(current_setting('storage.allow_delete_query', true), 'false') != 'true' THEN
       RAISE EXCEPTION 'Direct deletion from storage tables is not allowed. Use the Storage API instead.' USING ERRCODE = '42501';
     END IF; RETURN NULL; END $p$`,
  `CREATE TRIGGER protect_buckets_delete BEFORE DELETE ON storage.buckets FOR EACH STATEMENT EXECUTE FUNCTION storage.protect_delete()`,
];

(DB_URL ? describe : describe.skip)(
  'CLIPS-HOME-BE: exercise-clips is there, private, and only the server reads it',
  () => {
    const prisma = new PrismaService({
      datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
    });
    const sql = (q: string) => prisma.$executeRawUnsafe(q);
    const bucket = () =>
      prisma.$queryRawUnsafe<
        { public: boolean; limit: number | null; types: string[] | null; row: string }[]
      >(`SELECT public, file_size_limit::int AS "limit", allowed_mime_types AS "types", xmin::text AS "row"
    FROM storage.buckets WHERE id = 'exercise-clips'`);
    const fences = () =>
      prisma.$queryRawUnsafe(
        `SELECT permissive, cmd, roles::text AS roles, qual, with_check FROM pg_policies WHERE policyname = 'exercise_clips_api_roles_fence'`,
      );
    const FENCE = {
      permissive: 'RESTRICTIVE',
      cmd: 'ALL',
      roles: '{public}',
      qual: expect.stringContaining('exercise-clips'),
      with_check: expect.stringContaining('exercise-clips'),
    };
    const as = <T>(role: string, query: (tx: Prisma.TransactionClient) => Promise<T>) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
        return query(tx);
      });
    /** How many rows `role` touches, or the database's refusal. */
    const touch = (role: string, q: string) =>
      as(role, (tx) => tx.$executeRawUnsafe(q)).catch(
        (e: { meta?: { code?: string } }) => e.meta?.code ?? String(e),
      );
    const names = (role: string, b: string, limit = 100, offset = 0) =>
      as(role, (tx) =>
        tx.$queryRawUnsafe<{ name: string }[]>(
          `SELECT name FROM storage.objects WHERE bucket_id = $1 ORDER BY name LIMIT ${limit} OFFSET ${offset}`,
          b,
        ),
      );

    /** The storage server: the list and the signing run as the role of the key. */
    const storageServer = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
      const [, what, b, name] =
        /\/storage\/v1\/object\/(list|sign)\/([^/]+)\/?(.*)$/.exec(String(input)) ?? [];
      const key = new Headers(init.headers).get('authorization');
      const role = key === 'Bearer service-key' ? 'service_role' : 'authenticated';
      const { limit, offset } = JSON.parse(String(init.body)) as Record<string, number>;
      const seen = await names(role, b, limit, offset);
      if (what === 'list') return Response.json(seen);
      if (!seen.some((file) => file.name === name))
        return Response.json({ message: 'Object not found' }, { status: 400 });
      return Response.json({ signedURL: `/object/sign/${b}/${name}?token=${randomUUID()}` });
    };
    const storageAs = (key: string) =>
      createClient('https://storage.example.com', key, {
        global: { fetch: stub<typeof fetch>(storageServer) },
        auth: { persistSession: false },
      });
    const clipsAs = (key: string) =>
      new ExerciseClips(stub<never>({ getClient: () => storageAs(key) }));

    const storageSchema = async () => {
      const [row] = await prisma.$queryRawUnsafe<{ c: string | null }[]>(
        `SELECT obj_description(oid, 'pg_namespace') AS c FROM pg_namespace WHERE nspname = 'storage'`,
      );
      return !row ? 'absent' : row.c === MARK ? 'fixture' : 'foreign';
    };

    beforeAll(async () => {
      if ((await storageSchema()) !== 'absent')
        throw new Error('A storage schema this suite did not create exists; refusing to touch it.');
    });
    afterAll(async () => {
      try {
        if ((await storageSchema()) === 'fixture') await sql('DROP SCHEMA storage CASCADE');
      } finally {
        await prisma.$disconnect();
      }
    });

    it('a database without storage: the migration and its down change nothing', async () => {
      expect([BLOCK, DOWN]).toEqual([
        expect.stringContaining('storage.buckets'),
        expect.stringContaining('storage.buckets'),
      ]);
      for (const block of [BLOCK, DOWN]) await sql(block);
      expect(await storageSchema()).toBe('absent');
    });

    it('after every migration the bucket is there, private, with no size limit and no list of types of ours', async () => {
      for (const s of [...STORAGE_FIXTURE, ...CHAIN]) await sql(s);
      expect(await bucket()).toEqual([
        { public: false, limit: null, types: null, row: expect.any(String) },
      ]);
      expect(await fences()).toEqual([FENCE]);
    });

    it('the server lists the files and gives a signed link; an app login gets neither', async () => {
      await sql(
        `INSERT INTO storage.objects (bucket_id, name) VALUES ('exercise-clips', 'push-003.mp4')`,
      );
      expect(await clipsAs('service-key').linkFor('seed:push-003')).toMatch(
        /\/object\/sign\/exercise-clips\/push-003\.mp4\?token=/,
      );
      expect(await clipsAs('login-key').linkFor('seed:push-003')).toBeNull();
      const login = storageAs('login-key').storage;
      expect((await login.from('avatars').list()).data).toEqual([{ name: 'a.png' }]); // control
      expect((await login.from('exercise-clips').list()).data).toEqual([]);
      const link = await login.from('exercise-clips').createSignedUrl('push-003.mp4', 60);
      expect(link.error?.message).toBe('Object not found');
    });

    it('no app login reads, writes, changes or removes a file of the bucket, whatever other policy exists', async () => {
      const tries = (b: string) => [
        `UPDATE storage.objects SET name = name WHERE bucket_id = '${b}'`,
        `INSERT INTO storage.objects (bucket_id, name) VALUES ('${b}', '${randomUUID()}')`,
        `DELETE FROM storage.objects WHERE bucket_id = '${b}'`,
      ];
      for (const role of ['anon', 'authenticated']) {
        const got: unknown[] = [(await names(role, 'exercise-clips')).length];
        for (const q of tries('exercise-clips')) got.push(await touch(role, q));
        expect([role, ...got]).toEqual([role, 0, 0, '42501', 0]);
      }
      const control: unknown[] = [(await names('authenticated', 'avatars')).length];
      for (const q of tries('avatars')) control.push(await touch('authenticated', q));
      expect(control).toEqual([1, 1, 1, 2]); // the same calls on a bucket without a fence
      expect(await names('service_role', 'exercise-clips')).toEqual([{ name: 'push-003.mp4' }]);
    });

    it('a bucket made by hand keeps its files, its size limit and its types, and is private; a second run writes nothing', async () => {
      await sql('DROP POLICY IF EXISTS exercise_clips_api_roles_fence ON storage.objects');
      await sql(
        `UPDATE storage.buckets SET public = true, file_size_limit = 52428800, allowed_mime_types = ARRAY['video/mp4'] WHERE id = 'exercise-clips'`,
      );
      await sql(BLOCK);
      const [first] = await bucket();
      expect(first).toMatchObject({ public: false, limit: 52428800, types: ['video/mp4'] });
      await sql(BLOCK);
      expect(await bucket()).toEqual([first]);
      expect(await names('service_role', 'exercise-clips')).toHaveLength(1);
      expect(await fences()).toEqual([FENCE]);
    });

    it('the way back leaves a bucket with a clip in it as it is, with its fence, and takes an empty one away', async () => {
      const before = await bucket();
      await expect(sql(DOWN)).rejects.toThrow(/exercise-clips bucket still holds clips/);
      expect([await bucket(), await fences()]).toEqual([before, [FENCE]]);
      await sql(`DELETE FROM storage.objects WHERE bucket_id = 'exercise-clips'`);
      for (const _again of [1, 2]) {
        await sql(DOWN);
        expect([await bucket(), await fences()]).toEqual([[], []]);
      }
      // The guard of the storage is shut again, and no other bucket went.
      await expect(sql(`DELETE FROM storage.buckets WHERE id = 'avatars'`)).rejects.toThrow(
        /Direct deletion/,
      );
    });
  },
);
