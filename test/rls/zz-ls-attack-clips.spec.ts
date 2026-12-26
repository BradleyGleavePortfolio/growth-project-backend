/** LS-1446 attack (never merge): the fence and the bucket as every role, before and after; the list; the way of a release. */
import { readdirSync, readFileSync, existsSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { StorageApiError } from '@supabase/supabase-js';
import { ExerciseClips } from '../../src/exercise-library/exercise-clips';
import { SEED_EXERCISES } from '../../src/exercise-library/seed-catalog';
import { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl() as string;
const DIR = join(__dirname, '../../prisma/migrations');
const OURS = '20270502014800_exercise_clips_bucket';
const blocksOf = (file: string) =>
  (existsSync(file) ? readFileSync(file, 'utf8') : '')
    .match(/DO (\$\w*\$)[\s\S]*?\1;/g)
    ?.filter((b) => /storage\.(buckets|objects)/.test(b)) ?? [];
const dirs = readdirSync(DIR).sort();
const BEFORE = dirs.filter((d) => d !== OURS).flatMap((d) => blocksOf(join(DIR, d, 'migration.sql')));
const [BLOCK] = blocksOf(join(DIR, OURS, 'migration.sql'));
const [DOWN] = blocksOf(join(DIR, OURS, 'down.sql'));
const HAND = ['avatars', 'progress-photos', 'chat-photos'];

jest.setTimeout(180_000);
describe('LS-1446', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const sql = (q: string) => prisma.$executeRawUnsafe(q);
  const rows = (q: string) => prisma.$queryRawUnsafe<any[]>(q);
  const as = async (role: string, ...qs: string[]) => {
    let out: any = 'none';
    try {
      await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE "${role}"`);
        for (const q of qs) {
          out = /^SELECT/.test(q)
            ? (await tx.$queryRawUnsafe<any[]>(q)).length
            : await tx.$executeRawUnsafe(q);
        }
        throw new Error('BACK'); // every try is taken back
      });
    } catch (e: any) {
      if (e.message !== 'BACK') out = e.meta?.code ?? e.message;
    }
    return out;
  };
  const tries = (b: string, other: string) => [
    `SELECT name FROM storage.objects WHERE bucket_id = '${b}'`,
    `SELECT name FROM storage.objects WHERE bucket_id = '${b}' FOR UPDATE`,
    `INSERT INTO storage.objects (bucket_id, name) VALUES ('${b}', 'new.x')`,
    `INSERT INTO storage.objects (bucket_id, name) VALUES ('${b}', 'one.x') ON CONFLICT (bucket_id, name) DO UPDATE SET owner = 'me'`,
    `UPDATE storage.objects SET name = 'two.x' WHERE bucket_id = '${b}'`,
    `UPDATE storage.objects SET bucket_id = '${other}', name = 'moved.x' WHERE bucket_id = '${b}'`,
    `DELETE FROM storage.objects WHERE bucket_id = '${b}'`,
  ];
  let roles: string[] = [];
  let places: string[] = [];
  /** Every try of every role on each standing place. */
  const matrix = async (of: string[]) => {
    const out: Record<string, unknown[]> = {};
    for (const role of roles)
      for (const b of of) {
        const got: unknown[] = [];
        for (const q of tries(b, b === 'avatars' ? 'progress-photos' : 'avatars')) got.push(await as(role, q));
        out[`${role} ${b}`] = got;
      }
    return out;
  };
  const whole = () =>
    rows(`SELECT id, public, file_size_limit::text AS l, allowed_mime_types::text AS t, xmin::text AS x FROM storage.buckets WHERE id <> 'exercise-clips' ORDER BY id`);
  const files = () => rows(`SELECT id::text, bucket_id, name, xmin::text AS x FROM storage.objects ORDER BY bucket_id, name`);
  const policies = () => rows(`SELECT policyname, permissive, cmd, roles::text, qual, with_check FROM pg_policies WHERE schemaname = 'storage' ORDER BY 1`);

  beforeAll(async () => {
    for (const s of [
      `DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'supabase_storage_admin') THEN CREATE ROLE supabase_storage_admin NOLOGIN NOINHERIT; END IF; END $r$`,
      `DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ls_release') THEN CREATE ROLE ls_release NOLOGIN INHERIT BYPASSRLS NOSUPERUSER; END IF; END $r$`,
      `DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ls_plain') THEN CREATE ROLE ls_plain NOLOGIN INHERIT NOBYPASSRLS NOSUPERUSER; END IF; END $r$`,
      `GRANT supabase_storage_admin TO ls_release`,
      `CREATE SCHEMA storage`,
      `CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL UNIQUE, public boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[])`,
      `CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id), name text, owner text, UNIQUE (bucket_id, name))`,
      `ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY`,
      `ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY`,
      `CREATE FUNCTION storage.foldername(name text) RETURNS text[] LANGUAGE sql IMMUTABLE AS $f$ SELECT (string_to_array(name, '/'))[1:1] $f$`,
      `ALTER TABLE storage.objects OWNER TO supabase_storage_admin`,
      `ALTER TABLE storage.buckets OWNER TO supabase_storage_admin`,
      `GRANT ALL ON SCHEMA storage TO supabase_storage_admin`,
      ...HAND.map((b) => `INSERT INTO storage.buckets (id, name, public) VALUES ('${b}', '${b}', ${b === 'avatars'})`),
      `CREATE POLICY zz_all ON storage.objects FOR ALL USING (true) WITH CHECK (true)`,
      `CREATE POLICY zz_photos ON storage.objects FOR SELECT TO authenticated USING (bucket_id = 'progress-photos')`,
      ...BEFORE,
    ])
      await sql(s);
    places = (await rows(`SELECT id FROM storage.buckets ORDER BY id`)).map((r) => r.id);
    for (const b of places) await sql(`INSERT INTO storage.objects (bucket_id, name) VALUES ('${b}', 'one.x')`);
    await sql(`INSERT INTO storage.objects (bucket_id, name) VALUES (NULL, 'nowhere.x')`);
    roles = (
      await rows(`SELECT rolname FROM pg_roles WHERE NOT rolsuper AND rolname !~ '^(pg_|rls_suite|supabase_storage_admin|ls_release)' ORDER BY 1`)
    ).map((r) => r.rolname);
    for (const r of roles) await sql(`GRANT USAGE ON SCHEMA storage TO "${r}"`);
    for (const r of roles) await sql(`GRANT ALL ON storage.objects TO "${r}"`);
  });
  afterAll(async () => {
    await sql('DROP SCHEMA IF EXISTS storage CASCADE');
    await prisma.$disconnect();
  });

  it('A nothing that stands is touched: rows, files, other fences, and every try of every role, before = after', async () => {
    const before = [await whole(), await files(), await policies(), await matrix(places)];
    expect(await rows(`SELECT 1 FROM storage.buckets WHERE id = 'exercise-clips'`)).toEqual([]);
    await sql(BLOCK);
    const after = [
      await whole(),
      await files(),
      (await policies()).filter((p) => p.policyname !== 'exercise_clips_api_roles_fence'),
      await matrix(places),
    ];
    expect(after).toEqual(before);
    process.stdout.write(`LSX roles ${roles.join(',')} places ${places.join(',')}\nLSX ${JSON.stringify(after[3])}\n`);
  });

  it('B each role subject to row security gets nothing at the clips, and cannot move a file in or out', async () => {
    await sql(`INSERT INTO storage.objects (bucket_id, name) VALUES ('exercise-clips', 'one.x')`);
    const free = (await rows(`SELECT rolname FROM pg_roles WHERE rolbypassrls`)).map((r) => r.rolname);
    const got = await matrix(['exercise-clips']);
    const into: Record<string, unknown> = {};
    for (const r of roles)
      into[r] = await as(r, `UPDATE storage.objects SET bucket_id = 'exercise-clips', name = 'in.x' WHERE bucket_id = 'avatars'`);
    process.stdout.write(`LSX clips ${JSON.stringify(got)} into ${JSON.stringify(into)} bypass ${free.join(',')}\n`);
    for (const r of roles) {
      const want = free.includes(r) ? [1, 1, 1, 1, 1, 1, 1] : [0, 0, '42501', '42501', 0, 0, 0];
      expect([r, got[`${r} exercise-clips`]]).toEqual([r, want]);
      expect([r, into[r]]).toEqual([r, free.includes(r) ? 1 : '42501']);
    }
    expect(roles).toEqual(expect.arrayContaining(['anon', 'authenticated', 'service_role', 'ls_plain']));
  });

  it('C a policy made later, for a login or for all, opens nothing', async () => {
    await sql(`CREATE POLICY zz_open ON storage.objects FOR SELECT TO anon, authenticated USING (bucket_id = 'exercise-clips')`);
    expect(await as('anon', tries('exercise-clips', 'avatars')[0])).toBe(0);
    expect(await as('authenticated', tries('exercise-clips', 'avatars')[0])).toBe(0);
    await sql(`DROP POLICY zz_open ON storage.objects`);
  });

  it('D the rights of a release: no superuser, up, up again, down with a clip, down empty, up again', async () => {
    const go = (role: string, q: string) =>
      prisma
        .$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
          await tx.$executeRawUnsafe(q);
          return 'done';
        })
        .catch((e: any) => String(e.meta?.message ?? e.message).slice(0, 160));
    const there = async () => [
      (await rows(`SELECT public FROM storage.buckets WHERE id = 'exercise-clips'`)).map((r) => r.public),
      (await policies()).filter((p) => p.policyname === 'exercise_clips_api_roles_fence').length,
    ];
    await sql(`UPDATE storage.buckets SET public = true WHERE id = 'exercise-clips'`);
    expect(await go('ls_release', BLOCK)).toBe('done');
    expect(await there()).toEqual([[false], 1]);
    expect(await go('ls_release', DOWN)).toMatch(/still holds clips/);
    // One who owns the table's rights but does not see the clips behind the fence: nothing half done.
    const blind = await go('supabase_storage_admin', `ALTER TABLE storage.objects FORCE ROW LEVEL SECURITY; `);
    const hidden = await go('supabase_storage_admin', DOWN);
    process.stdout.write(`LSX blind ${blind} -> ${hidden}\n`);
    expect(hidden).not.toBe('done');
    expect(await there()).toEqual([[false], 1]);
    await sql(`ALTER TABLE storage.objects NO FORCE ROW LEVEL SECURITY`);
    await sql(`DELETE FROM storage.objects WHERE bucket_id = 'exercise-clips'`);
    expect(await go('ls_release', DOWN)).toBe('done');
    expect(await there()).toEqual([[], 0]);
    expect(await go('ls_release', BLOCK)).toBe('done');
    expect(await there()).toEqual([[false], 1]);
  });

  it('E a storage that is busy, and a name that is taken by another id: the release stops and leaves nothing half made', async () => {
    await sql(DOWN);
    let free = () => undefined as void;
    const held = new Promise<void>((done) => (free = done));
    let locked = () => undefined as void;
    const isLocked = new Promise<void>((done) => (locked = done));
    const holder = prisma.$transaction(
      async (tx) => {
        await tx.$queryRawUnsafe(`SELECT count(*)::int FROM storage.objects`);
        locked();
        await held;
      },
      { timeout: 20_000 },
    );
    await isLocked;
    const busy = await prisma
      .$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '1s'`);
          await tx.$executeRawUnsafe(BLOCK);
        },
        { timeout: 15_000 },
      )
      .catch((e: any) => e.meta?.code);
    free();
    await holder;
    expect(busy).toBe('55P03');
    expect(await rows(`SELECT 1 FROM storage.buckets WHERE id = 'exercise-clips'`)).toEqual([]);
    await sql(`INSERT INTO storage.buckets (id, name, public) VALUES ('other-id', 'exercise-clips', true)`);
    const taken = await sql(BLOCK).catch((e: any) => e.meta?.code);
    process.stdout.write(`LSX name taken by another id: ${taken}\n`);
    expect(taken).toBe('23505');
    await sql(`DELETE FROM storage.buckets WHERE id = 'other-id'`);
    await sql(BLOCK);
  });

  it('F the list: none, 100, 101, 250 files, an error, an error on the second page: the answer and the log', async () => {
    const SECRET = 'https://x.supabase.co/object/sign/exercise-clips/push-003.mp4?token=eyJ secret-key pat@example.com';
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const ids = SEED_EXERCISES.map((e) => e.id).sort();
    const run = async (count: number, fail?: (page: number) => Error | null) => {
      warn.mockClear();
      const pages: number[] = [];
      const all = Array.from({ length: count }, (_, i) =>
        i < ids.length ? `${ids[i].slice('seed:'.length)}.mp4` : `strange-${i}.mp4`,
      );
      const from = () => ({
        list: async (_: string, { limit, offset }: any) => {
          pages.push(offset);
          const error = fail?.(offset / limit) ?? null;
          return error ? { data: null, error } : { data: all.slice(offset, offset + limit).map((name) => ({ name })), error: null };
        },
        createSignedUrl: async (f: string) => ({ data: { signedUrl: `signed:${f}` }, error: null }),
      });
      const clips = new ExerciseClips(stub<never>({ getClient: () => ({ storage: { from } }) }));
      const at = (i: number) => clips.linkFor(ids[i]);
      const out = [await at(0), await at(Math.min(count, ids.length) - 1 < 0 ? 1 : Math.min(count, ids.length) - 1), await clips.linkFor('seed:nobody'), await clips.linkFor(null)];
      return { out, pages, log: warn.mock.calls.flat() };
    };
    const name = (i: number) => `signed:${ids[i].slice('seed:'.length)}.mp4`;
    expect(ids.length).toBeGreaterThan(101);
    expect(await run(0)).toEqual({ out: [null, null, null, null], pages: [0], log: [] });
    expect(await run(100)).toEqual({ out: [name(0), name(99), null, null], pages: [0, 100], log: [] });
    expect(await run(101)).toEqual({ out: [name(0), name(100), null, null], pages: [0, 100], log: [] });
    expect((await run(250)).pages).toEqual([0, 100, 200]);
    const first = await run(5, () => new StorageApiError(SECRET, 403, '403'));
    const second = await run(101, (p) => (p === 1 ? new StorageApiError(SECRET, 500, 'x') : null));
    const plain = await run(5, () => Object.assign(new Error(SECRET), { name: SECRET, code: SECRET }));
    process.stdout.write(`LSX log ${JSON.stringify([first.log, second.log, plain.log])}\n`);
    for (const r of [first, second, plain]) {
      expect(r.out).toEqual([null, null, null, null]);
      expect(r.log).toHaveLength(1);
      expect(r.log[0]).toMatch(/^exercise clips: the files were not read \(error=/);
      expect(r.log[0]).not.toMatch(/token|secret|supabase\.co|push-003|pat@/);
    }
    warn.mockRestore();
  });
});
