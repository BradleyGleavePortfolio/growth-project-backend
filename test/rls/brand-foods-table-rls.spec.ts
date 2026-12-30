/**
 * BRAND-TABLE-BE: brand_foods on the replayed migration chain (rls-live-tests: a superuser copy of rls_replay, so
 * the API roles are taken with SET LOCAL ROLE inside a transaction; a superuser itself skips forced row security).
 *   R1 the table, its columns, key and indexes; row security on and forced; empty after migrate deploy;
 *   R2 class-first, every way an API role could reach it (one table): anon and authenticated see no row and every
 *      write is refused; no table privilege; with the grant put back for one rolled-back transaction, row security
 *      alone still hides the row and refuses every write; no policy for anon, authenticated or public; no view or
 *      function over it;
 *   R3 down.sql then migration.sql gives the same table.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('brand-foods-table-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const ROOT = join(__dirname, '..', '..');
const MIGRATION = join(ROOT, 'prisma/migrations/20270502012700_brand_foods');
const ROLES = ['anon', 'authenticated'] as const;
const PRIVILEGES = [
  'SELECT',
  'INSERT',
  'UPDATE',
  'DELETE',
  'TRUNCATE',
  'REFERENCES',
  'TRIGGER',
] as const;
const SEEDED = 'usda-branded:9100001';

interface LiveClient {
  connect(): Promise<void>;
  query(text: string): Promise<unknown>;
  end(): Promise<void>;
}
interface PgModule {
  Client: new (config: { connectionString: string }) => LiveClient;
}

/** Runs a whole .sql file the way psql and prisma migrate do (one simple-protocol query, many statements). */
async function runSqlFile(path: string): Promise<void> {
  const pg: PgModule = require('pg');
  const url = new URL(DB_URL);
  url.searchParams.delete('connection_limit');
  const client = new pg.Client({ connectionString: url.toString() });
  await client.connect();
  try {
    await client.query(readFileSync(path, 'utf8'));
  } finally {
    await client.end();
  }
}

/** Thrown to roll a transaction back on purpose, carrying what it saw. */
class RolledBack extends Error {
  constructor(readonly seen: unknown) {
    super('rolled back on purpose');
  }
}

(DB_URL ? describe : describe.skip)('BRAND-TABLE-BE: brand_foods is server-only', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  afterAll(() => prisma.$disconnect());

  /** The table as the catalog describes it: columns, constraints, indexes, row security and its grants. */
  const describeTable = async () => {
    const columns = await prisma.$queryRaw<
      { name: string; type: string; nullable: string; dflt: string | null }[]
    >`
      SELECT column_name AS name, data_type AS type, is_nullable AS nullable, column_default AS dflt
      FROM information_schema.columns WHERE table_schema = 'public' AND table_name = 'brand_foods'
      ORDER BY ordinal_position`;
    const constraints = await prisma.$queryRaw<{ name: string; def: string }[]>`
      SELECT conname AS name, pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'public.brand_foods'::regclass ORDER BY conname`;
    const indexes = await prisma.$queryRaw<{ name: string; def: string }[]>`
      SELECT indexname AS name, indexdef AS def FROM pg_indexes
      WHERE schemaname = 'public' AND tablename = 'brand_foods' ORDER BY indexname`;
    const [flags] = await prisma.$queryRaw<
      { rls: boolean; forced: boolean; acl: string | null; owner: string }[]
    >`
      SELECT relrowsecurity AS rls, relforcerowsecurity AS forced, relacl::text AS acl, pg_get_userbyid(relowner) AS owner
      FROM pg_class WHERE oid = 'public.brand_foods'::regclass`;
    return { columns, constraints, indexes, flags };
  };

  it('R1 the table, its columns, key and indexes; row security on and forced; empty', async () => {
    const t = await describeTable();
    const text = 'text';
    const num = 'double precision';
    expect(t.columns.map((c) => [c.name, c.type, c.nullable, c.dflt])).toEqual([
      ['source_key', text, 'NO', null],
      ['barcode', text, 'YES', null],
      ['name', text, 'NO', null],
      ['brand', text, 'YES', null],
      ['category', text, 'YES', null],
      ['calories', num, 'NO', null],
      ['protein_g', num, 'NO', null],
      ['carbs_g', num, 'NO', null],
      ['fat_g', num, 'NO', null],
      ['saturated_fat_g', num, 'YES', null],
      ['fiber_g', num, 'YES', null],
      ['sugar_g', num, 'YES', null],
      ['sodium_mg', num, 'YES', null],
      ['serving_description', text, 'NO', null],
      ['serving_size_grams', num, 'NO', null],
      ['source_file_date', 'date', 'NO', null],
    ]);
    expect(t.constraints).toEqual([{ name: 'brand_foods_pkey', def: 'PRIMARY KEY (source_key)' }]);
    expect(t.indexes.map((i) => i.name)).toEqual([
      'brand_foods_barcode_idx',
      'brand_foods_pkey',
      'brand_foods_words_idx',
    ]);
    const def = Object.fromEntries(
      t.indexes.map((i) => [i.name, i.def.replace(/^.* USING /, 'USING ')]),
    );
    expect(def.brand_foods_barcode_idx).toBe('USING btree (barcode)');
    expect(def.brand_foods_pkey).toBe('USING btree (source_key)');
    expect(def.brand_foods_words_idx).toMatch(
      /^USING gin \(to_tsvector\('english'::regconfig, .*\bname\b.*COALESCE\(brand\b.*\)\)$/,
    );
    expect(t.flags).toMatchObject({ rls: true, forced: true });
    const [{ n }] = await prisma.$queryRaw<
      { n: number }[]
    >`SELECT count(*)::int AS n FROM "brand_foods"`;
    expect(n).toBe(0);
  });

  describe('R2 every way anon and authenticated could reach brand_foods', () => {
    beforeAll(async () => {
      await prisma.$executeRaw`INSERT INTO "brand_foods" ("source_key", "barcode", "name", "brand", "category",
        "calories", "protein_g", "carbs_g", "fat_g", "serving_description", "serving_size_grams", "source_file_date")
        VALUES (${SEEDED}, '0041234599990', 'Seeded Greek Yogurt', 'Brightfield', 'Yogurt', 59, 10, 3.6, 0.4,
        '1 container', 170, '2026-10-29'::date)`;
    });

    /** Runs `sql` as `role` in its own transaction; with `grant`, the role first gets every privilege back for it. */
    const asRole = async (role: string, sql: Prisma.Sql, grant = false) => {
      try {
        await prisma.$transaction(async (tx) => {
          if (grant) await tx.$executeRawUnsafe(`GRANT ALL ON TABLE "brand_foods" TO ${role}`);
          await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
          throw new RolledBack(await tx.$queryRaw<unknown[]>(sql));
        });
      } catch (e) {
        if (e instanceof RolledBack) return { rows: e.seen as unknown[] };
        return { refused: String(e instanceof Error ? e.message : e) };
      }
      throw new Error('unreachable');
    };
    const SELECT = Prisma.sql`SELECT "source_key" FROM "brand_foods"`;
    const INSERT = Prisma.sql`INSERT INTO "brand_foods" ("source_key", "name", "calories", "protein_g", "carbs_g", "fat_g",
      "serving_description", "serving_size_grams", "source_file_date")
      VALUES ('off:1', 'Planted', 1, 1, 1, 1, '1 g', 1, '2026-10-29'::date) RETURNING "source_key"`;
    const UPDATE = Prisma.sql`UPDATE "brand_foods" SET "calories" = 0 RETURNING "source_key"`;
    const DELETE = Prisma.sql`DELETE FROM "brand_foods" RETURNING "source_key"`;

    const denied = { refused: expect.stringMatching(/permission denied/) };
    type Case = [string, string, Prisma.Sql, object, object];
    const cases: Case[] = ROLES.flatMap((role): Case[] => [
      [role, 'SELECT', SELECT, denied, { rows: [] }],
      [role, 'INSERT', INSERT, denied, { refused: expect.stringMatching(/row-level security/) }],
      [role, 'UPDATE', UPDATE, denied, { rows: [] }],
      [role, 'DELETE', DELETE, denied, { rows: [] }],
    ]);

    it.each(cases)(
      'R2 %s %s: refused; with the grant put back, row security alone still holds',
      async (role, _op, sql, plain, granted) => {
        expect(await asRole(role, sql)).toEqual(plain);
        expect(await asRole(role, sql, true)).toEqual(granted);
      },
    );

    it.each(ROLES)(
      'R2 %s holds no privilege on brand_foods (the rolled-back grants left nothing)',
      async (role) => {
        const held: string[] = [];
        for (const p of PRIVILEGES) {
          const [{ has }] = await prisma.$queryRaw<{ has: boolean }[]>`
          SELECT has_table_privilege(${role}::name, 'public.brand_foods', ${p}::text) AS has`;
          if (has) held.push(p);
        }
        const [{ cols }] = await prisma.$queryRaw<{ cols: boolean }[]>`
        SELECT has_any_column_privilege(${role}::name, 'public.brand_foods', 'SELECT') AS cols`;
        expect([role, held, cols]).toEqual([role, [], false]);
      },
    );

    it('R2 no policy on brand_foods for anon, authenticated or public (none at all)', async () => {
      const policies = await prisma.$queryRaw<{ name: string; roles: string }[]>`
        SELECT policyname AS name, roles::text AS roles FROM pg_policies WHERE schemaname = 'public' AND tablename = 'brand_foods'`;
      expect(policies).toEqual([]);
    });

    it('R2 no view, rule or function reaches brand_foods', async () => {
      const views = await prisma.$queryRaw<{ name: string }[]>`
        SELECT DISTINCT v.oid::regclass::text AS name FROM pg_depend d
        JOIN pg_rewrite r ON r.oid = d.objid JOIN pg_class v ON v.oid = r.ev_class
        WHERE d.classid = 'pg_rewrite'::regclass AND d.refobjid = 'public.brand_foods'::regclass AND v.oid <> d.refobjid`;
      const functions = await prisma.$queryRaw<{ name: string }[]>`
        SELECT p.oid::regprocedure::text AS name FROM pg_proc p
        JOIN pg_namespace n ON n.oid = p.pronamespace
        WHERE n.nspname NOT IN ('pg_catalog', 'information_schema') AND p.prosrc ILIKE '%brand_foods%'`;
      const triggers = await prisma.$queryRaw<{ name: string }[]>`
        SELECT tgname AS name FROM pg_trigger WHERE tgrelid = 'public.brand_foods'::regclass`;
      expect({ views, functions, triggers }).toEqual({ views: [], functions: [], triggers: [] });
    });

    it('R2 control: the server connection (superuser here) reads the seeded row', async () => {
      expect(await prisma.$queryRaw`SELECT "source_key" FROM "brand_foods"`).toEqual([
        { source_key: SEEDED },
      ]);
      await prisma.$executeRaw`DELETE FROM "brand_foods" WHERE "source_key" = ${SEEDED}`;
    });
  });

  it('R3 down.sql then migration.sql gives the same table', async () => {
    const before = await describeTable();
    expect(before.columns.length).toBeGreaterThan(0);
    await runSqlFile(join(MIGRATION, 'down.sql'));
    const [{ gone }] = await prisma.$queryRaw<
      { gone: boolean }[]
    >`SELECT to_regclass('public.brand_foods') IS NULL AS gone`;
    expect(gone).toBe(true);
    await runSqlFile(join(MIGRATION, 'migration.sql'));
    expect(await describeTable()).toEqual(before);
  });
});
