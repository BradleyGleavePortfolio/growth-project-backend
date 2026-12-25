/**
 * TOUR-KEEP-BE (#203-E165), live on the replayed migration chain: what the real PreferencesService leaves in
 * "UserPreferences" for the tour. One statement decides it, so two phones at the same moment both keep what they said.
 * The row is read as JSON, never by its type: each case is red by its own name without the columns, and a connection
 * that has read the table before a column goes or comes reads it again without an error.
 * The routes, the logins and what a body may say are in test/tour-keep-be.spec.ts; that the row goes with the account
 * is in test/account-deletion/erasure-manifest-coverage.spec.ts.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { Prisma } from '@prisma/client';
import { DataExportService } from '../../src/data-export/data-export.service';
import { PrismaService } from '../../src/prisma.service';
import { PreferencesService } from '../../src/users/ls-mut/m10_only_tour_writes_all/preferences.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('tour-keep-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Row = Record<string, unknown>;
type Answer = Row & { tour: { skipped: boolean; seen: string[] } };
const OLD = '2026-01-01T00:00:00';
const DIR = join(__dirname, '../../prisma/migrations/20270502013800_tour_state');
const ROUNDS = Array.from({ length: 20 }, (_, i) => i);
const ids = (from: number, to: number) =>
  Array.from({ length: to - from }, (_, i) => `tip_${from + i}`);

(DB_URL ? describe : describe.skip)('TOUR-KEEP: what the account remembers of the tour', () => {
  // Eight connections, so that two phones are two sessions; and a zone far from UTC, so that a time written in the
  // zone of the session is seen.
  const url = `${DB_URL.split('?')[0]}?connection_limit=8&options=-c%20TimeZone%3DAsia/Tokyo`;
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const service = new PreferencesService(prisma);

  const person = async (role: 'student' | 'coach' = 'student') => {
    const id = randomUUID();
    const data = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role };
    await prisma.user.create({ data });
    return id;
  };
  const read = async (id: string) => stub<Answer>(await service.getPreferences(id));
  const patch = async (id: string, body: object) =>
    stub<Answer>(await service.patchPreferences(id, body));
  const tour = async (id: string, said: object) => (await patch(id, { tour: said })).tour;
  const row = async (id: string) => {
    const [found] = await prisma.$queryRaw<{ r: Row }[]>`
      SELECT to_jsonb(p) AS r FROM "UserPreferences" p WHERE "user_id" = ${id}`;
    return found?.r;
  };
  /** The time of the skip and of the last write, moved back to January. */
  const backdate = (id: string) => prisma.$executeRaw`
    UPDATE "UserPreferences" SET "tour_skipped_at" = '2026-01-01', "updated_at" = '2026-01-01' WHERE "user_id" = ${id}`;
  /** This time of the row is now, in UTC. */
  const now = async (id: string, column = 'tour_skipped_at') => {
    const at = Date.parse(`${(await row(id))[column]}Z`);
    expect(Math.abs(Date.now() - at)).toBeLessThan(60_000);
  };
  const run = async (file: 'migration.sql' | 'down.sql') => {
    const sql = readFileSync(join(DIR, file), 'utf8').replace(/^--.*$/gm, '');
    const parts = sql.split(';').map((s) => s.trim());
    const own = parts.filter((s) => s && s !== 'BEGIN' && s !== 'COMMIT');
    await prisma.$transaction(own.map((s) => prisma.$executeRawUnsafe(s)));
  };
  /** Columns, row rules and rights of the table. */
  const shape = async () => ({
    columns: await prisma.$queryRaw<Row[]>`
      SELECT column_name::text AS name, udt_name::text AS type, is_nullable::text AS empty, column_default AS preset
        FROM information_schema.columns
       WHERE table_schema = 'public' AND table_name = 'UserPreferences' ORDER BY ordinal_position`,
    rules: await prisma.$queryRaw<Row[]>`
      SELECT policyname::text, cmd::text, roles::text, qual, with_check FROM pg_policies
       WHERE schemaname = 'public' AND tablename = 'UserPreferences' ORDER BY 1`,
    rights: await prisma.$queryRaw<Row[]>`
      SELECT relacl::text, relrowsecurity, relforcerowsecurity FROM pg_class
       WHERE oid = 'public."UserPreferences"'::regclass`,
  });

  afterAll(() => prisma.$disconnect());

  it('up, down and up again: two columns come and go, a row from before keeps all it had', async () => {
    const id = await person();
    const full = await shape();
    expect(full.columns.slice(-2)).toEqual([
      { name: 'tour_skipped_at', type: 'timestamp', empty: 'YES', preset: null },
      { name: 'tour_seen', type: '_text', empty: 'NO', preset: "'{}'::text[]" },
    ]);
    expect(full.rules).toHaveLength(3);
    await run('down.sql');
    expect(await shape()).toEqual({ ...full, columns: full.columns.slice(0, -2) });
    await prisma.$executeRaw`
      INSERT INTO "UserPreferences" ("id", "user_id", "units", "updated_at")
      VALUES (${randomUUID()}, ${id}, 'metric', '2026-12-01')`;
    const before = await row(id);
    await run('migration.sql');
    await run('migration.sql');
    expect(await shape()).toEqual(full);
    expect(await row(id)).toEqual({ ...before, tour_skipped_at: null, tour_seen: [] });
    const kept = { units: 'metric', tour: { skipped: false, seen: [] } };
    expect(await read(id)).toMatchObject(kept);
  });

  it.each(['student', 'coach'] as const)(
    'a %s without a row: a read writes nothing, the first tip makes the row with the defaults of the app',
    async (role) => {
      const id = await person(role);
      const fresh = await read(id);
      expect(fresh.tour).toEqual({ skipped: false, seen: [] });
      expect(await row(id)).toBeUndefined();
      const after = await patch(id, { tour: { seen: ['story'] } });
      expect(after).toEqual({ ...fresh, tour: { skipped: false, seen: ['story'] } });
      expect(await read(id)).toEqual(after);
    },
  );

  it('seen adds: what was there stays in its place, each id once', async () => {
    const id = await person();
    await tour(id, { seen: ['story', 'home'] });
    const both = { skipped: false, seen: ['story', 'home', 'train'] };
    expect(await tour(id, { seen: ['home', 'train', 'story'] })).toEqual(both);
    expect(await tour(id, { seen: ['home'] })).toEqual(both);
  });

  it('skipped sticks: the first time is kept, now in UTC; false takes nothing back', async () => {
    const id = await person();
    expect(await tour(id, { skipped: true })).toEqual({ skipped: true, seen: [] });
    await now(id);
    await backdate(id);
    expect(await tour(id, { seen: ['home'] })).toEqual({ skipped: true, seen: ['home'] });
    for (const said of [
      { skipped: true },
      { skipped: false },
      { skipped: false, seen: ['home'] },
    ]) {
      expect(await tour(id, said)).toEqual({ skipped: true, seen: ['home'] });
    }
    expect((await row(id)).tour_skipped_at).toBe(OLD);
  });

  it('restart empties both first, then takes what else the same body says', async () => {
    const id = await person();
    const [none, story] = [
      { skipped: false, seen: [] },
      { skipped: false, seen: ['story'] },
    ];
    expect(await tour(id, { restart: true })).toEqual(none);
    await tour(id, { skipped: true, seen: ['home', 'train'] });
    expect(await tour(id, { restart: true, seen: ['story'] })).toEqual(story);
    await tour(id, { skipped: true });
    expect(await tour(id, { restart: true })).toEqual(none);
    await tour(id, { skipped: true });
    await backdate(id);
    expect(await tour(id, { restart: true, skipped: true })).toEqual({ skipped: true, seen: [] });
    await now(id);
  });

  it('a row holds 60 ids at most: the ones it has stay, the first new ones fill it', async () => {
    const id = await person();
    expect((await tour(id, { seen: ids(0, 58) })).seen).toHaveLength(58);
    expect((await tour(id, { seen: ids(56, 90) })).seen).toEqual(ids(0, 60));
    expect((await tour(id, { seen: ids(100, 600), skipped: true })).seen).toEqual(ids(0, 60));
    expect((await tour(id, { seen: ids(100, 600), restart: true })).seen).toEqual(ids(100, 160));
  });

  it('only "tour" leaves every other setting, and a body without it leaves the tour', async () => {
    const id = await person();
    const mine = { homeModules: ['hero'], units: 'metric', firstDayOfWeek: 0 };
    const both = await patch(id, { ...mine, tour: { skipped: true, seen: ['home'] } });
    expect(both).toMatchObject({ ...mine, tour: { skipped: true, seen: ['home'] } });
    await backdate(id);
    const { tour_seen, updated_at, ...others } = await row(id);
    expect([tour_seen, updated_at]).toEqual([['home'], OLD]);
    const added = await patch(id, { tour: { seen: ['train'] } });
    expect(added).toMatchObject({ ...mine, tour: { skipped: true, seen: ['home', 'train'] } });
    expect(await row(id)).toMatchObject(others);
    await now(id, 'updated_at');
    const tone = await patch(id, { motivationalTone: 'gentle' });
    expect(tone).toEqual({ ...added, motivationalTone: 'gentle' });
    expect(await row(id)).toMatchObject({ tour_skipped_at: OLD, tour_seen: ['home', 'train'] });
  });

  it('two phones and a change of the units at the same moment, no row before, 20 times: nothing is lost', async () => {
    for (const _ of ROUNDS) {
      const id = await person();
      await Promise.all([
        patch(id, { tour: { skipped: true } }),
        patch(id, { units: 'metric' }),
        patch(id, { tour: { seen: ['story'] } }),
        patch(id, { tour: { seen: ['home'] } }),
      ]);
      const { units, tour: kept } = await read(id);
      expect([units, kept.skipped, [...kept.seen].sort()]).toEqual([
        'metric',
        true,
        ['home', 'story'],
      ]);
    }
  });

  it('the download of the person holds both', async () => {
    const id = await person();
    await tour(id, { skipped: true, seen: ['story'] });
    await backdate(id);
    const exporter = new DataExportService(prisma);
    const build: (u: string, e: string) => Promise<{ buffer: Buffer }> = Reflect.get(
      exporter,
      '_buildArchive',
    );
    const { buffer } = await build.call(exporter, id, randomUUID());
    expect(JSON.parse(buffer.toString('utf8')).preferences).toEqual([
      expect.objectContaining({
        tour_skipped_at: `${OLD}.000Z`,
        tour_seen: ['story'],
      }),
    ]);
  });

  it.each(['anon', 'authenticated'])(
    '%s at the row layer reads and writes neither',
    async (role) => {
      const id = await person();
      await tour(id, { skipped: true });
      const as = (sql: string) =>
        prisma.$transaction(async (tx: Prisma.TransactionClient) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
          await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id);
          return tx.$executeRawUnsafe(sql);
        });
      for (const sql of [
        'SELECT "tour_seen", "tour_skipped_at" FROM "UserPreferences"',
        `UPDATE "UserPreferences" SET "tour_skipped_at" = NULL`,
      ]) {
        await expect(as(sql)).rejects.toThrow(/permission denied/);
      }
    },
  );
});
