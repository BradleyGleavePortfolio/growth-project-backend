/**
 * SESSIONS-ROW-BE (#203-E205, #203-E207), live on the replayed migration chain:
 * the column that ties the sessions of a row together. The number in a name is
 * the point of the order it holds; the rest is in test/session-series.spec.ts.
 *
 * Runs in the rls-live-tests job on a superuser copy of rls_replay.
 * Gate: TEST_DATABASE_URL. No URL -> skip, except under CI=true (hard failure).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { Prisma } from '@prisma/client';
import type { AuditService, AuditWriteInput } from '../../src/audit/audit.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { GoogleCalendarAdapter } from '../../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling/providers/zoom-video.adapter';
import { ADVISORY_LOCK_NAMESPACE_COACH_CALENDAR } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('session-series-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const FOLDER = join(__dirname, '../../prisma/migrations/20270502013400_session_series');
/** The statements of one file of the migration, between its BEGIN and COMMIT. */
const statements = (file: string) =>
  readFileSync(join(FOLDER, file), 'utf8')
    .replace(/^\s*--.*$/gm, '')
    .split(';')
    .map((s) => s.trim())
    .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));

(DB_URL ? describe : describe.skip)('sessions of a row that repeats, live', () => {
  // The address allows one connection; the cases of two at once need a few.
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const [sam, jordan] = [randomUUID(), randomUUID()];

  beforeAll(async () => {
    const user = (id: string, name: string, coach_id: string | null) =>
      prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `${id}@example.test`,
          name,
          role: coach_id ? 'student' : 'coach',
          coach_id,
        },
      });
    await user(sam, 'Sam', null);
    await user(jordan, 'Jordan', sam);
  });
  afterEach(() => prisma.coachingSession.deleteMany({ where: { coach_id: sam } }));
  afterAll(() => prisma.$disconnect());

  describe('1. the column', () => {
    /** All that a reader or the planner could see of the table, without the column's own line. */
    const table = async () => ({
      column: await prisma.$queryRaw`
        SELECT data_type, is_nullable, column_default FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'CoachingSession' AND column_name = 'series_id'`,
      policies: await prisma.$queryRaw`
        SELECT policyname::text, cmd, roles::text, qual, with_check FROM pg_policies
        WHERE tablename = 'CoachingSession' ORDER BY 1`,
      indexes: await prisma.$queryRaw<Array<{ indexdef: string }>>`
        SELECT indexdef FROM pg_indexes WHERE tablename = 'CoachingSession' ORDER BY 1`,
      readable: await prisma.$queryRaw<Array<{ column: string }>>`
        SELECT r.role || ' ' || c.column_name AS "column"
        FROM information_schema.columns c, (VALUES ('anon'), ('authenticated')) AS r(role)
        WHERE c.table_schema = 'public' AND c.table_name = 'CoachingSession'
          AND has_column_privilege(r.role, '"CoachingSession"', c.column_name, 'SELECT') ORDER BY 1`,
    });
    const run = (file: string) =>
      prisma.$transaction(async (tx) => {
        for (const s of statements(file)) await tx.$executeRawUnsafe(s);
      });
    const book = () =>
      prisma.coachingSession.create({
        data: {
          coach_id: sam,
          client_id: jordan,
          title: 'Strength',
          start_at: new Date('2031-01-06T17:00:00Z'),
          end_at: new Date('2031-01-06T18:00:00Z'),
        },
      });

    it('1. is text, may be empty, has no default and no index, and is null on a session booked alone', async () => {
      const { column, indexes } = await table();
      expect(column).toEqual([{ data_type: 'text', is_nullable: 'YES', column_default: null }]);
      expect(indexes.filter((i) => i.indexdef.includes('series_id'))).toEqual([]);
      expect((await book()).series_id).toBeNull();
    });

    it('1. nobody who signed in reads it at the row layer, the own coach and client neither', async () => {
      const { id } = await prisma.coachingSession.update({
        where: { id: (await book()).id },
        data: { series_id: 'row' },
      });
      const read = (who: string, role: string, column: string) =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true),
            set_config('app.current_user_role', ${role}, true)`;
          await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
          return tx.$queryRaw`SELECT ${Prisma.raw(`"${column}"`)} FROM "CoachingSession" WHERE "id" = ${id}`;
        });
      for (const [who, role] of [
        [sam, 'coach'],
        [jordan, 'student'],
      ]) {
        expect(await read(who, role, 'id')).toEqual([{ id }]);
        await expect(read(who, role, 'series_id')).rejects.toThrow(/permission denied/);
      }
      const { readable } = await table();
      expect(readable).toContainEqual({ column: 'authenticated id' });
      expect(readable.filter((r) => r.column.endsWith('series_id'))).toEqual([]);
    });

    it('1. down.sql takes away the column and nothing else; the migration brings it back, twice the same', async () => {
      const before = await table();
      const { id } = await book();
      await run('down.sql');
      expect(await table()).toEqual({ ...before, column: [] });
      expect(
        await prisma.$queryRaw`SELECT "title" FROM "CoachingSession" WHERE "id" = ${id}`,
      ).toEqual([{ title: 'Strength' }]);
      await run('migration.sql');
      await run('migration.sql');
      expect(await table()).toEqual(before);
    });
  });

  describe('two at once, and all or none', () => {
    const audits: string[] = [];
    const told: string[] = [];
    const svc = new SchedulingService(
      prisma,
      stub<AuditService>({ write: async (a: AuditWriteInput) => audits.push(String(a.targetId)) }),
      new SchedulingProviderRegistry(
        new StubCalendarAdapter(),
        new GoogleCalendarAdapter(),
        new StubVideoAdapter(),
        new GoogleMeetAdapter(),
        new ZoomVideoAdapter(),
      ),
      new BookingEmitter(
        stub<NotificationsService>({
          createNotification: async (n: { body: string }) => ({ id: `${told.push(n.body)}` }),
          getPreferences: async (user_id: string) => ({ user_id, booking_push: true }),
          sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }),
        }),
        prisma,
      ),
    );
    const coach = { id: sam, role: 'coach', email: null, coach_id: null } as const;
    /** 10:00 UTC on a day this many weeks and days from now. */
    const at = (weeks: number, days = 0) => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + 7 * weeks + days);
      d.setUTCHours(10, 0, 0, 0);
      return d;
    };
    const hour = (d: Date) => ({ start_at: d, end_at: new Date(d.getTime() + 3_600_000) });
    const sent = (d: Date) => ({
      start_at: hour(d).start_at.toISOString(),
      end_at: hour(d).end_at.toISOString(),
    });
    /** A row of `n` weekly sessions, the first a week from now. */
    const row = async (n: number) => {
      const ids = Array.from({ length: n }, () => randomUUID());
      await prisma.coachingSession.createMany({
        data: ids.map((id, i) => ({
          id,
          series_id: ids[0],
          coach_id: sam,
          client_id: jordan,
          status: 'scheduled' as const,
          title: 'Strength',
          ...hour(at(i + 1)),
        })),
      });
      return ids;
    };
    const standing = () =>
      prisma.coachingSession.count({ where: { coach_id: sam, status: 'scheduled' } });
    const code = (e: { response?: { code?: string } }) => e.response?.code ?? 'not a coded answer';
    beforeEach(() => void [audits, told].forEach((list) => list.splice(0)));

    it('4. a move that waited for the calendar while the other side moved the session says so', async () => {
      const [id] = await row(1);
      let answer: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE_COACH_CALENDAR}::int4, hashtext(${sam}))`;
          await tx.coachingSession.update({ where: { id }, data: hour(at(1, 1)) });
          const body = { ...sent(at(1, 2)), expected_start_at: at(1).toISOString() };
          answer = svc.rescheduleSession(coach, id, body).then(() => 'moved', code);
          for (let i = 0, n = 0; n < 1; i++) {
            if (i > 200) throw new TypeError('the move never waited for the calendar');
            await new Promise((r) => setTimeout(r, 50));
            [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
              SELECT count(*)::int AS n FROM pg_stat_activity
              WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`;
          }
        },
        { timeout: 30_000, maxWait: 10_000 },
      );
      expect(await answer).toBe('SESSION_MOVED');
      const now = await prisma.coachingSession.findUniqueOrThrow({ where: { id } });
      expect([now.start_at, told]).toEqual([at(1, 1), []]);
    }, 40_000);

    it('5. all or none: one session that cannot be cancelled keeps the whole row, then 11 go at once', async () => {
      const ids = await row(12);
      const body = { reason: 'Away', following: true };
      const all = () => svc.cancelSession(coach, ids[1], body);
      const sql = (s: string) => prisma.$executeRawUnsafe(s);
      await sql(`CREATE FUNCTION series_test_refuse() RETURNS trigger LANGUAGE plpgsql AS $$
        BEGIN RAISE EXCEPTION 'refused for the test'; END $$`);
      try {
        await sql(`CREATE TRIGGER series_test_refuse BEFORE UPDATE ON "CoachingSession" FOR EACH ROW
          WHEN (OLD."id" = '${ids[7]}') EXECUTE FUNCTION series_test_refuse()`);
        await expect(all()).rejects.toThrow(/refused for the test/);
      } finally {
        await sql('DROP FUNCTION series_test_refuse() CASCADE');
      }
      expect([await standing(), audits, told]).toEqual([12, [], []]);
      expect(await all()).toMatchObject({ id: ids[1], status: 'canceled', repeats: true });
      expect([await standing(), audits.length, told.length]).toEqual([1, 11, 1]);
    });
  });
});
