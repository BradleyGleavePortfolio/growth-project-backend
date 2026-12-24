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
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import type { Prisma } from '@prisma/client';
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

const MARK = 'media-true-be storage fixture';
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
  'MEDIA-TRUE-BE: coach-media is there, private, and a PDF reaches its buyer',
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
      if (init.method === 'DELETE') {
        const b = url.pathname.split('/').pop() as string;
        const who = new Headers(init.headers).get('authorization') === 'Bearer service-key' ? 'service_role' : 'authenticated';
        const names = (JSON.parse(String(init.body)) as { prefixes: string[] }).prefixes;
        const gone = await as(who, (tx) =>
          tx.$queryRawUnsafe<{ name: string }[]>(`DELETE FROM storage.objects WHERE bucket_id = $1 AND name = ANY($2::text[]) RETURNING name`, b, names),
        );
        return answer(200, gone);
      }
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

    it('a PDF goes from the coach to the client who claims the package, and to nobody else', async () => {
      const PDF = '%PDF-1.7 week one';
      const up = await media.createPdfUpload(K, {
        title: 'Week 1',
        content_type: 'application/pdf',
        byte_size: PDF.length,
      });
      expect(up.storage_key.startsWith(`${K}/`)).toBe(true);
      expect((await storageServer(up.upload_url, { method: 'PUT', body: PDF })).status).toBe(200);
      const id = up.media_asset_id;
      expect((await media.confirmPdfUpload(K, id, {})).status).toBe('ready');
      await attach(K, PK, id);
      expect(await reads(media.getOwnerSignedUrl(K, id))).toBe(PDF);

      expect(await reads(media.getBuyerSignedUrl(S, id))).toBe(404); // not claimed yet
      expect([await claim(S, K), await claim(S, K)]).toEqual(['created', 'already_active']);
      expect(await prisma.clientAssetGrant.count({ where: { media_asset_id: id } })).toBe(1);
      expect(await reads(media.getBuyerSignedUrl(S, id))).toBe(PDF);

      // Another client: the coach's own who did not claim, and another coach's.
      expect([
        await reads(media.getBuyerSignedUrl(N, id)),
        await reads(media.getBuyerSignedUrl(Z, id)),
      ]).toEqual([404, 404]);
      expect(await refusal(claim(Z, L))).toBe(404);
      // Another coach: no link, no place in a package, nothing in the library.
      expect([
        await reads(media.getOwnerSignedUrl(L, id)),
        await refusal(attach(L, PL, id)),
      ]).toEqual([404, 404]);
      expect([(await media.list(K, {})).length, (await media.list(L, {})).length]).toEqual([1, 0]);

      // Past the server: a plain app login asks storage itself for a link to this file, and to write one.
      const login = storageAs('login-key').storage;
      expect((await login.from('avatars').createSignedUrl('a.png', 60)).error).toBeNull(); // control
      expect(
        (await login.from('coach-media').createSignedUrl(up.storage_key, 60)).error?.message,
      ).toBe('Object not found');
      expect(
        (await login.from('coach-media').createSignedUploadUrl(`${K}/mine.pdf`)).error?.message,
      ).toMatch(/row-level security/);
      // A link opens its own file only.
      const other = up.upload_url.replace(up.storage_key, `${K}/other.pdf`);
      expect((await storageServer(other, { method: 'PUT', body: 'x' })).status).toBe(400);
    });

    it('LS own case: an archived PDF still opens for its buyer; an undelivered one leaves the bucket; a login removes nothing', async () => {
      const files = () =>
        prisma.$queryRawUnsafe<{ name: string }[]>(`SELECT name FROM storage.objects WHERE bucket_id = 'coach-media' ORDER BY name`);
      const [sold] = await media.list(K, {});
      const content = await prisma.coachPackageContent.findFirstOrThrow({ where: { asset_id: sold.id } });
      expect(await refusal(media.softDelete(K, sold.id))).toBe(409); // still in the package
      await contents.softDelete(K, PK, content.id);
      expect(await refusal(media.softDelete(L, sold.id))).toBe(404); // another coach
      expect((await media.softDelete(K, sold.id)).object_deleted).toBe(false);
      expect(await reads(media.getBuyerSignedUrl(S, sold.id))).toBe('%PDF-1.7 week one');
      expect(await reads(media.getBuyerSignedUrl(N, sold.id))).toBe(404);

      const up = await media.createPdfUpload(K, { title: 'Never sold', content_type: 'application/pdf' });
      expect((await storageServer(up.upload_url, { method: 'PUT', body: '%PDF x' })).status).toBe(200);
      await media.confirmPdfUpload(K, up.media_asset_id, {});
      expect(await files()).toHaveLength(2);
      const login = storageAs('login-key').storage.from('coach-media');
      expect((await login.remove([up.storage_key, sold.storage_key])).data).toEqual([]);
      expect(await files()).toHaveLength(2);
      expect((await media.softDelete(K, up.media_asset_id)).object_deleted).toBe(true);
      expect(await files()).toEqual([{ name: sold.storage_key }]);
    });

    it('LS: a PDF whose size was sent cannot be answered as JSON; one without a size can', async () => {
      const a = await media.createPdfUpload(L, { title: 'No size', content_type: 'application/pdf' });
      expect(JSON.stringify({ media: await media.list(L, {}) })).toContain(a.media_asset_id);
      await media.createPdfUpload(L, { title: 'With size', content_type: 'application/pdf', byte_size: 5 });
      const rows = await media.list(L, {});
      expect(() => JSON.stringify({ media: rows })).toThrow(/BigInt/);
    });

    it('no app login reads, writes, changes or removes a file of the bucket, whatever other policy exists', async () => {
      const tries = (b: string) => [
        `UPDATE storage.objects SET name = name WHERE bucket_id = '${b}'`,
        `INSERT INTO storage.objects (bucket_id, name) VALUES ('${b}', '${randomUUID()}')`,
        `DELETE FROM storage.objects WHERE bucket_id = '${b}'`,
      ];
      const count = (role: string, b: string) =>
        as(role, (tx) =>
          tx.$queryRawUnsafe<{ n: number }[]>(
            `SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = '${b}'`,
          ),
        ).then(([r]) => r.n);
      const [here] = await prisma.$queryRawUnsafe<{ n: number }[]>(
        `SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'coach-media'`,
      );
      expect(here.n).toBe(1);
      for (const role of ['anon', 'authenticated']) {
        const got: unknown[] = [await count(role, 'coach-media')];
        for (const q of tries('coach-media')) got.push(await touch(role, q));
        expect([role, ...got]).toEqual([role, 0, 0, '42501', 0]);
      }
      const control: unknown[] = [await count('authenticated', 'avatars')];
      for (const q of tries('avatars')) control.push(await touch('authenticated', q));
      expect(control).toEqual([1, 1, 1, 2]); // the same calls on a bucket without a fence
      expect(await count('service_role', 'coach-media')).toBe(1);
    });

    it('a bucket made by hand keeps its files, its size limit and its types, and is private; a second run writes nothing', async () => {
      await sql('DROP POLICY IF EXISTS coach_media_api_roles_fence ON storage.objects');
      await sql(
        `UPDATE storage.buckets SET public = true, file_size_limit = 524288000, allowed_mime_types = ARRAY['application/pdf', 'video/mp4'] WHERE id = 'coach-media'`,
      );
      await sql(BLOCK);
      const [first] = await bucket();
      expect(first).toMatchObject({
        public: false,
        limit: 524288000,
        types: ['application/pdf', 'video/mp4'],
      });
      await sql(BLOCK);
      expect(await bucket()).toEqual([first]);
      expect(
        await prisma.$queryRawUnsafe(
          `SELECT count(*)::int AS n FROM storage.objects WHERE bucket_id = 'coach-media'`,
        ),
      ).toEqual([{ n: 1 }]);
      expect(
        await prisma.$queryRawUnsafe(
          `SELECT permissive, cmd, roles::text AS roles, qual, with_check FROM pg_policies WHERE policyname = 'coach_media_api_roles_fence'`,
        ),
      ).toEqual([
        {
          permissive: 'RESTRICTIVE',
          cmd: 'ALL',
          roles: '{public}',
          qual: expect.stringContaining('coach-media'),
          with_check: expect.stringContaining('coach-media'),
        },
      ]);
    });

    it('the way back takes the fence away and leaves the bucket and its files', async () => {
      const before = await bucket();
      await sql(DOWN);
      expect(await bucket()).toEqual(before);
      expect(
        await prisma.$queryRawUnsafe(`SELECT (SELECT count(*)::int FROM storage.objects WHERE bucket_id = 'coach-media') AS files,
      (SELECT count(*)::int FROM pg_policies WHERE policyname = 'coach_media_api_roles_fence') AS fences`),
      ).toEqual([{ files: 1, fences: 0 }]);
    });
  },
);
