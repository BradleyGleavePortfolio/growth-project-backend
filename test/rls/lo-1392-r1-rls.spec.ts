/**
 * MEDIA-TRUE-BE: the private bucket coach-media, and one PDF on its whole road, live on the replayed
 * migration chain. Migration 20270502013700_coach_media_bucket.
 *   K  a coach: uploads the PDF, puts it into a $0 package
 *   S  K's client who claims the package; N  K's client who does not
 *   L  another coach; Z  L's client
 * CI's database has no `storage` schema, so the suite makes a Supabase-shaped one and runs every storage
 * block of every migration on it, in folder order. The storage server is a stand-in behind the real
 * supabase-js client. It takes the row security part of the published server (supabase/storage 0667b3c2):
 * a call runs as the role of its key (uploader.ts canUpload), and a signed link runs as the service role
 * whoever opens it (routes/object/index.ts registers both signed routes under dbSuperUser).
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { spawn, spawnSync } from 'child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { CommunityClassroomRepository } from '../../src/community/classroom/community-classroom.repository';
import { CommunityClassroomService } from '../../src/community/classroom/community-classroom.service';
import { createClient } from '@supabase/supabase-js';
import { CoachMediaService } from '../../src/coach-media/coach-media.service';
import { SupabaseStorageProvider } from '../../src/coach-media/supabase-storage.provider';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { MediaAssetResolver } from '../../src/packages/asset-resolvers/media-asset.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-media-bucket-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const DIR = join(__dirname, '../../prisma/migrations');
const blocksOf = (file: string) =>
  (existsSync(file) ? readFileSync(file, 'utf8') : '')
    .match(/DO (\$\w*\$)[\s\S]*?\1;/g)
    ?.filter((b) => /storage\.(buckets|objects)/.test(b)) ?? [];
/** Every storage block of every migration, in the order they are applied. */
const CHAIN = readdirSync(DIR)
  .sort()
  .flatMap((d) => blocksOf(join(DIR, d, 'migration.sql')));
const BLOCK = CHAIN.find((b) => b.includes("'coach-media'")) ?? '';
const DOWN = blocksOf(join(DIR, '20270502013700_coach_media_bucket/down.sql'))[0] ?? '';

const MARK = 'lo 1392 storage fixture';
jest.setTimeout(400_000);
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
  `GRANT USAGE ON SCHEMA storage TO anon, authenticated, service_role`,
  `GRANT ALL ON storage.buckets, storage.objects TO anon, authenticated, service_role`,
  `ALTER TABLE storage.objects OWNER TO supabase_storage_admin`,
  `INSERT INTO storage.buckets (id, name, public) VALUES ('avatars', 'avatars', true)`,
  `INSERT INTO storage.objects (bucket_id, name) VALUES ('avatars', 'a.png')`,
  // As broad as a policy can be: what holds an app login out of a bucket is that bucket's own fence.
  `CREATE POLICY tgp_probe_all ON storage.objects FOR ALL USING (true) WITH CHECK (true)`,
];

(DB_URL ? describe : describe.skip)(
  'LO 1392 r1: the same road, other cases',
  () => {
    const prisma = new PrismaService({
      datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
    });
    const sql = (q: string) => prisma.$executeRawUnsafe(q);
    const bucket = () =>
      prisma.$queryRawUnsafe(`SELECT public, file_size_limit::int AS "limit", allowed_mime_types AS "types", xmin::text AS "row"
    FROM storage.buckets WHERE id = 'coach-media'`) as Promise<
        { public: boolean; limit: number | null; types: string[] | null; row: string }[]
      >;
    const as = <T>(role: string, query: (tx: Prisma.TransactionClient) => Promise<T>) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
        return query(tx);
      });
    /** How many rows `role` touches in a bucket, or the database's refusal. */
    const touch = (role: string, q: string) =>
      as(role, (tx) => tx.$executeRawUnsafe(q)).catch(
        (e: { meta?: { code?: string } }) => e.meta?.code ?? String(e),
      );

    // -- the storage stand-in --
    const HOST = 'https://storage.example.com';
    const bytes = new Map<string, string>();
    const links = new Map<string, string>();
    const answer = (status: number, body: unknown) =>
      new Response(typeof body === 'string' ? body : JSON.stringify(body), {
        status,
        headers: { 'content-type': 'application/json' },
      });
    const storageServer = async (input: unknown, init: RequestInit = {}): Promise<Response> => {
      const url = new URL(String(input));
      const [, upload, bucketId, name] =
        /^\/storage\/v1\/object\/(upload\/)?sign\/([^/]+)\/(.+)$/.exec(url.pathname) ?? [];
      const what = `${upload ? 'put' : 'get'} ${bucketId}/${name}`;
      const token = url.searchParams.get('token');
      if (token && links.get(token) !== what) return answer(400, { message: 'InvalidSignature' });
      const role =
        token || new Headers(init.headers).get('authorization') === 'Bearer service-key'
          ? 'service_role'
          : 'authenticated';
      const refused = await as(role, async (tx) => {
        if (upload) {
          await tx.$executeRawUnsafe(
            `INSERT INTO storage.objects (bucket_id, name) VALUES ($1, $2)`,
            bucketId,
            name,
          );
          // Asking for a link only tries the write; the row stays when the link itself is used.
          if (!token)
            await tx.$executeRawUnsafe(
              `DELETE FROM storage.objects WHERE bucket_id = $1 AND name = $2`,
              bucketId,
              name,
            );
          return null;
        }
        const [row] = await tx.$queryRawUnsafe<{ n: number }[]>(
          `SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = $1 AND name = $2`,
          bucketId,
          name,
        );
        return row.n ? null : 'Object not found';
      }).catch((e: Error) => e.message);
      if (refused) return answer(400, { message: refused });
      if (token && upload) bytes.set(`${bucketId}/${name}`, String(init.body));
      if (token) return answer(200, upload ? {} : (bytes.get(`${bucketId}/${name}`) ?? ''));
      const fresh = randomUUID();
      links.set(fresh, what);
      const path = `/object/${upload ?? ''}sign/${bucketId}/${name}?token=${fresh}`;
      return answer(200, upload ? { url: path } : { signedURL: path });
    };
    const storageAs = (key: string) =>
      createClient(HOST, key, {
        global: { fetch: stub<typeof fetch>(storageServer) },
        auth: { persistSession: false },
      });

    // -- the real services --
    const run = randomUUID().slice(0, 8);
    const [K, L, S, N, Z, PK, PL] = ['K', 'L', 'S', 'N', 'Z', 'PK', 'PL'].map((t) => `${t}-${run}`);
    const quiet = new Proxy(
      {},
      { get: (_t, p) => (p === 'then' ? undefined : async () => undefined) },
    );
    const scope = new SubCoachScopeService(prisma);
    const config = stub<never>({
      get: (k: string) =>
        k.startsWith('SUPABASE_') && k !== 'SUPABASE_MEDIA_BUCKET' ? 'set' : undefined,
    });
    const media = new CoachMediaService(
      prisma,
      new SupabaseStorageProvider(
        stub<never>({ getClient: () => storageAs('service-key') }),
        config,
      ),
      stub<never>({}),
      scope,
      config,
    );
    const contents = new PackageContentsService(
      prisma,
      new PackagesService(prisma, scope),
      scope,
      stub<never>(quiet),
    );
    const fanout = new PurchaseFanoutService(
      new AssignableAssetResolverRegistry([
        new MediaAssetResolver(prisma, new ResolverSubCoachScope(scope)),
      ]),
      undefined,
      undefined,
      prisma,
    );
    const grants = new InviteGrantService(prisma, stub<never>(quiet), fanout);

    const person = (id: string, role: 'coach' | 'student', coach_id: string | null) =>
      prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `mediatrue-${id}`,
          name: 'Live person',
          role,
          coach_id,
        },
      });
    const attach = (coach: string, pkg: string, asset_id: string) =>
      contents.attach(coach, coach, pkg, {
        asset_type: 'pdf',
        asset_id,
        cadence_kind: 'immediate',
        cadence_payload: {},
      });
    const claim = (client: string, coach_id: string) =>
      grants.claimFreePackage({ id: client, role: 'student', coach_id }, PK).then((r) => r.status);
    const refusal = (p: Promise<unknown>) =>
      p.then(
        () => 'let in',
        (e: { getStatus?: () => number }) => e.getStatus?.() ?? String(e),
      );
    /** What `who` reads through the link the server gives, or the server's refusal. */
    const reads = async (link: Promise<{ url: string }>) =>
      link.then(
        async ({ url }) => (await storageServer(url)).text(),
        (e: { getStatus?: () => number }) => e.getStatus?.() ?? String(e),
      );

    const storageSchema = async () => {
      const [row] = await prisma.$queryRawUnsafe<{ c: string | null }[]>(
        `SELECT obj_description(oid, 'pg_namespace') AS c FROM pg_namespace WHERE nspname = 'storage'`,
      );
      return !row ? 'absent' : row.c === MARK ? 'fixture' : 'foreign';
    };

    const contracts = process.env.FEATURE_CONTRACTS_ENABLED;
    beforeAll(async () => {
      process.env.FEATURE_CONTRACTS_ENABLED = 'false'; // as in production; a test run turns it on by itself
      if ((await storageSchema()) !== 'absent')
        throw new Error('A storage schema this suite did not create exists; refusing to touch it.');
      await person(K, 'coach', null);
      await person(L, 'coach', null);
      await person(S, 'student', K);
      await person(N, 'student', K);
      await person(Z, 'student', L);
      for (const [id, coach_id] of [
        [PK, K],
        [PL, L],
      ]) {
        await prisma.coachPackage.create({
          data: {
            id,
            coach_id,
            name: 'Getting started',
            amount_cents: 0,
            published_at: new Date(),
          },
        });
      }
    });
    afterAll(async () => {
      if (contracts === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
      else process.env.FEATURE_CONTRACTS_ENABLED = contracts;
      try {
        if ((await storageSchema()) === 'fixture') await sql('DROP SCHEMA storage CASCADE');
      } finally {
        await prisma.$disconnect();
      }
    });

    it('a database without storage: the migration and its down change nothing', async () => {
      expect([BLOCK, DOWN]).toEqual([
        expect.stringContaining('storage.buckets'),
        expect.stringContaining('storage.objects'),
      ]);
      for (const block of [BLOCK, DOWN]) await sql(block);
      expect(await storageSchema()).toBe('absent');
    });

    it('after every migration the bucket is there, private, with no size limit and no list of types of ours', async () => {
      for (const s of [...STORAGE_FIXTURE, ...CHAIN]) await sql(s);
      expect(await bucket()).toEqual([
        { public: false, limit: null, types: null, row: expect.any(String) },
      ]);
    });

    it('L1 a file cannot be moved or upserted into the bucket by an app login, from another bucket or fresh', async () => {
      for (const s of [
        `UPDATE storage.objects SET bucket_id = 'coach-media' WHERE bucket_id = 'avatars'`,
        `INSERT INTO storage.objects (bucket_id, name) VALUES ('coach-media', 'x') ON CONFLICT (bucket_id, name) DO UPDATE SET name = excluded.name`,
      ])
        for (const role of ['anon', 'authenticated', 'app_authenticated']) {
          if (role === 'app_authenticated') {
            await sql('GRANT USAGE ON SCHEMA storage TO app_authenticated');
            await sql('GRANT ALL ON storage.buckets, storage.objects TO app_authenticated');
          }
          expect([role, await touch(role, s)]).toEqual([role, '42501']);
        }
      // control: the same move between two buckets without a fence goes through
      await sql(`INSERT INTO storage.buckets (id, name) VALUES ('other', 'other') ON CONFLICT DO NOTHING`);
      expect(
        await touch('authenticated', `UPDATE storage.objects SET bucket_id = 'other' WHERE bucket_id = 'avatars'`),
      ).toBe(1);
      await sql(`UPDATE storage.objects SET bucket_id = 'avatars' WHERE bucket_id = 'other'`);
    });

    it('L2 classroom: a 500 MB video post and its picture get links in this bucket; a member reads them; storage refuses the member itself', async () => {
      const G = randomUUID();
      await person(G, 'coach', null);
      const ws = await prisma.communityWorkspace.create({
        data: { coach_id: G, name: 'W', slug: `w-${run}` },
      });
      const access = stub<never>({
        findWorkspace: async () => ws,
        canAccessWorkspace: async () => true,
        isWorkspaceCoach: async (_w: string, u: string) => u === G,
      });
      const room = new CommunityClassroomService(
        access,
        new CommunityClassroomRepository(prisma),
        config,
        new SupabaseStorageProvider(stub<never>({ getClient: () => storageAs('service-key') }), config),
        stub<never>({ assertVisibleTo: async () => undefined }),
      );
      const coach = stub<never>({ id: G, role: 'coach' });
      const made = await room.create(coach, ws.id, {
        title: 'Lesson',
        body_markdown: 'x',
        media: [
          { kind: 'video', bytes: 500 * 1024 * 1024, mime_type: 'video/mp4' },
          { kind: 'image', bytes: 1000, mime_type: 'image/jpeg' },
        ],
      });
      expect(made.upload_targets.map((t) => t.kind).sort()).toEqual(['image', 'video']);
      for (const t of made.upload_targets) {
        expect(t.upload_url).toContain('/coach-media/community-classroom/');
        expect((await storageServer(t.upload_url, { method: 'PUT', body: `bytes ${t.kind}` })).status).toBe(200);
      }
      await room.publish(coach, made.post.id, {});
      const seen = await room.getOne(stub<never>({ id: S, role: 'student' }), made.post.id);
      const got = await Promise.all(seen.post.media.map(async (m) => (await storageServer(m.url ?? '')).text()));
      expect(got.sort()).toEqual(['bytes image', 'bytes video']);
      const login = storageAs('login-key').storage.from('coach-media');
      expect((await login.createSignedUrl(made.upload_targets[0].storage_key, 60)).error?.message).toBe('Object not found');
    });

    it('L3 a PDF whose bytes never came: what the coach and the buyer get', async () => {
      const up = await media.createPdfUpload(K, { title: 'Lost', content_type: 'application/pdf' });
      expect((await media.getOne(K, up.media_asset_id)).status).toBe('uploading');
      expect(await refusal(media.getOwnerSignedUrl(K, up.media_asset_id))).toBe(409);
      // The phone confirms only after a 2xx from storage; a direct call is not looked at by the server.
      expect((await media.confirmPdfUpload(K, up.media_asset_id, {})).status).toBe('ready');
      expect(await refusal(media.getOwnerSignedUrl(K, up.media_asset_id))).toMatch(/Object not found/);
    });

    it('L7 (probe) a caller that sends byte_size: the library can no longer be written as JSON', async () => {
      await media.createPdfUpload(L, { title: 'Sized', content_type: 'application/pdf', byte_size: 5 });
      const rows = await media.list(L, {});
      expect(() => JSON.stringify(rows)).toThrow(/BigInt/);
    });

    // -- the real file through the real `prisma migrate deploy`, as a role that does not own storage --
    const root = join(__dirname, '../..');
    const base = new URL(DB_URL || 'postgresql://x@localhost/x');
    const NAME = '20270502013700_coach_media_bucket';
    const make = async (tag: string) => {
      const db = `lo1392_${tag}_${run}`.replace(/-/g, '_');
      await sql(
        `DO $r$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'lo_migrator') THEN
           CREATE ROLE lo_migrator LOGIN PASSWORD 'lo' NOSUPERUSER BYPASSRLS; END IF; END $r$`,
      );
      await sql(`REVOKE supabase_storage_admin FROM lo_migrator`).catch(() => 0);
      await sql(`CREATE DATABASE ${db} OWNER lo_migrator`);
      const u = new URL(base.toString());
      u.pathname = `/${db}`;
      u.search = 'connection_limit=2';
      const admin = new PrismaClient({ datasources: { db: { url: u.toString() } } });
      for (const s of [
        `CREATE SCHEMA storage AUTHORIZATION supabase_storage_admin`,
        `CREATE TYPE storage.buckettype AS ENUM ('STANDARD', 'ANALYTICS', 'VECTOR')`,
        `CREATE TABLE storage.buckets (id text PRIMARY KEY, name text NOT NULL, owner uuid, created_at timestamptz DEFAULT now(), updated_at timestamptz DEFAULT now(),
           public boolean DEFAULT false, avif_autodetection boolean DEFAULT false, file_size_limit bigint, allowed_mime_types text[], owner_id text, type storage.buckettype NOT NULL DEFAULT 'STANDARD')`,
        `CREATE UNIQUE INDEX bname ON storage.buckets (name)`,
        `CREATE TABLE storage.objects (id uuid PRIMARY KEY DEFAULT gen_random_uuid(), bucket_id text REFERENCES storage.buckets (id), name text)`,
        `ALTER TABLE storage.buckets OWNER TO supabase_storage_admin`,
        `ALTER TABLE storage.objects OWNER TO supabase_storage_admin`,
        `ALTER TABLE storage.buckets ENABLE ROW LEVEL SECURITY`,
        `ALTER TABLE storage.objects ENABLE ROW LEVEL SECURITY`,
        `GRANT USAGE ON SCHEMA storage TO lo_migrator, anon, authenticated, service_role`,
        `GRANT ALL ON storage.buckets, storage.objects TO lo_migrator, anon, authenticated, service_role`,
      ])
        await admin.$executeRawUnsafe(s);
      const dir = mkdtempSync(join(tmpdir(), 'lo1392-'));
      mkdirSync(join(dir, 'migrations'));
      writeFileSync(
        join(dir, 'schema.prisma'),
        'datasource db {\n  provider = "postgresql"\n  url = env("LO_URL")\n}\n',
      );
      cpSync(join(root, 'prisma/migrations/migration_lock.toml'), join(dir, 'migrations/migration_lock.toml'));
      for (const [n, q] of [
        ['20270502013000_before', 'CREATE TABLE before_it (id int);'],
        ['20270502013800_after', 'CREATE TABLE after_it (id int);'],
      ]) {
        mkdirSync(join(dir, 'migrations', n));
        writeFileSync(join(dir, 'migrations', n, 'migration.sql'), q);
      }
      cpSync(join(root, 'prisma/migrations', NAME), join(dir, 'migrations', NAME), { recursive: true });
      u.username = 'lo_migrator';
      u.password = 'lo';
      const env = { ...process.env, LO_URL: u.toString() };
      const cli = (...a: string[]) => {
        const r = spawnSync('npx', ['--no-install', 'prisma', ...a, '--schema', join(dir, 'schema.prisma')], {
          cwd: root,
          env,
          encoding: 'utf8',
        });
        return { code: r.status, out: `${r.stdout}${r.stderr}` };
      };
      const state = async () => {
        const [r] = await admin.$queryRawUnsafe<Record<string, unknown>[]>(`SELECT
          (SELECT count(*)::int FROM storage.buckets WHERE id = 'coach-media') AS bucket,
          (SELECT count(*)::int FROM pg_policies WHERE policyname = 'coach_media_api_roles_fence') AS fence,
          to_regclass('public.before_it') IS NOT NULL AS before_it, to_regclass('public.after_it') IS NOT NULL AS after_it`);
        return r;
      };
      return { db, admin, cli, state };
    };

    it('L4 refused (the role may not make a rule on storage): the deploy stops, nothing of 013700 stays, nothing after it runs, and it stays stopped until resolved', async () => {
      const t = await make('refused');
      try {
        const first = t.cli('migrate', 'deploy');
        expect(first.out).toMatch(/must be owner of (table|relation) objects/);
        expect(first.code).not.toBe(0);
        expect(await t.state()).toEqual({ bucket: 0, fence: 0, before_it: true, after_it: false });
        const second = t.cli('migrate', 'deploy');
        expect([second.code === 0, /P3009/.test(second.out)]).toEqual([false, true]);
        await sql('GRANT supabase_storage_admin TO lo_migrator');
        expect(t.cli('migrate', 'resolve', '--rolled-back', NAME).code).toBe(0);
        expect(t.cli('migrate', 'deploy').code).toBe(0);
        expect(await t.state()).toEqual({ bucket: 1, fence: 1, before_it: true, after_it: true });
        expect(t.cli('migrate', 'deploy').out).toMatch(/No pending migrations/);
      } finally {
        await t.admin.$disconnect();
      }
    });

    it('L5 storage busy for longer than 5 seconds: the same stop, nothing half done; a short wait goes through', async () => {
      const t = await make('busy');
      await sql('GRANT supabase_storage_admin TO lo_migrator');
      try {
        const psql = (s: number) =>
          spawn('psql', [
            `${base.protocol}//${base.username}:${base.password}@${base.host}/${t.db}`,
            '-c',
            `BEGIN; LOCK TABLE storage.objects IN ACCESS SHARE MODE; SELECT pg_sleep(${s}); COMMIT`,
          ]);
        const long = psql(40);
        await new Promise((r) => setTimeout(r, 1500));
        const first = t.cli('migrate', 'deploy');
        expect(first.out).toMatch(/lock timeout/);
        expect(first.code).not.toBe(0);
        expect(await t.state()).toEqual({ bucket: 0, fence: 0, before_it: true, after_it: false });
        await new Promise((r) => long.on('exit', r));
        expect(t.cli('migrate', 'resolve', '--rolled-back', NAME).code).toBe(0);
        const short = psql(4);
        await new Promise((r) => setTimeout(r, 500));
        expect(t.cli('migrate', 'deploy').code).toBe(0);
        await new Promise((r) => (short.exitCode === null ? short.on('exit', r) : r(0)));
        expect(await t.state()).toEqual({ bucket: 1, fence: 1, before_it: true, after_it: true });
      } finally {
        await t.admin.$disconnect();
      }
    });

    it('L6 the owner makes it by hand first, public, with a limit, and with files: the real deploy keeps all and closes it; the raw file twice more changes nothing', async () => {
      const t = await make('byhand');
      await sql('GRANT supabase_storage_admin TO lo_migrator');
      try {
        await t.admin.$executeRawUnsafe(
          `INSERT INTO storage.buckets (id, name, public, file_size_limit) VALUES ('coach-media', 'coach-media', true, 52428800)`,
        );
        await t.admin.$executeRawUnsafe(`INSERT INTO storage.objects (bucket_id, name) VALUES ('coach-media', 'k/a.pdf')`);
        await t.admin.$executeRawUnsafe(`CREATE POLICY open_all ON storage.objects FOR ALL USING (true) WITH CHECK (true)`);
        expect(t.cli('migrate', 'deploy').code).toBe(0);
        const row = () =>
          t.admin.$queryRawUnsafe(
            `SELECT b.public, b.file_size_limit::int AS l, b.xmin::text AS x, (SELECT count(*)::int FROM storage.objects) AS files FROM storage.buckets b`,
          );
        const one = await row();
        expect(one).toEqual([{ public: false, l: 52428800, x: expect.any(String), files: 1 }]);
        for (const n of [1, 2]) {
          const r = t.cli('db', 'execute', '--file', join(root, 'prisma/migrations', NAME, 'migration.sql'));
          expect([n, r.code]).toEqual([n, 0]);
        }
        expect(await row()).toEqual(one);
        expect(await t.state()).toEqual({ bucket: 1, fence: 1, before_it: true, after_it: true });
        const down = t.cli('db', 'execute', '--file', join(root, 'prisma/migrations', NAME, 'down.sql'));
        expect(down.code).toBe(0);
        expect(await t.state()).toMatchObject({ bucket: 1, fence: 0 });
      } finally {
        await t.admin.$disconnect();
      }
    });
  },
);
