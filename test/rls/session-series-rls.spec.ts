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
  // Two presses wait while a third connection holds the calendar and a fourth looks on.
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

  describe('5. this session and all that follow', () => {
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
    const HOUR = 3_600_000;
    const inWeeks = (n: number, hours = 0) => new Date(Date.now() + (n * 168 + hours) * HOUR);
    /** A row of `n` weekly sessions, the first `from` weeks from now. */
    const row = async (n: number, from = 1) => {
      const ids = Array.from({ length: n }, () => randomUUID());
      await prisma.coachingSession.createMany({
        data: ids.map((id, i) => ({
          id,
          series_id: ids[0],
          coach_id: sam,
          client_id: jordan,
          status: 'scheduled' as const,
          title: 'Strength',
          start_at: inWeeks(i + from),
          end_at: inWeeks(i + from, 1),
        })),
      });
      return ids;
    };
    const standing = () =>
      prisma.coachingSession.count({ where: { coach_id: sam, status: 'scheduled' } });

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

    it('5. the same press twice in the same second, on a session of two weeks ago: one 200, one 409, told once', async () => {
      // Two weeks ago, a week ago, just begun, and three ahead.
      const ids = await row(6, -2);
      [audits.length, told.length] = [0, 0];
      const press = () =>
        svc.cancelSession(coach, ids[0], { following: true }).then(
          () => 200,
          (err: { getStatus?: () => number }) => err.getStatus?.() ?? String(err),
        );
      // Both have read the session as confirmed and wait for the calendar when it is let go.
      let letGo: () => void = () => undefined;
      const free = new Promise<void>((resolve) => (letGo = resolve));
      let taken: () => void = () => undefined;
      const held = new Promise<void>((resolve) => (taken = resolve));
      const holder = prisma.$transaction(
        async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE_COACH_CALENDAR}::int4, hashtext(${sam}))`;
          taken();
          await free;
        },
        { timeout: 20_000 },
      );
      await held;
      const answers: unknown[] = [];
      const both = [press(), press()].map((p) => p.then((answer) => answers.push(answer)));
      const waiting = async () => {
        const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM pg_stat_activity
          WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`;
        return n;
      };
      for (let i = 0; i < 100 && (await waiting()) < 2; i++)
        await new Promise((r) => setTimeout(r, 50));
      const seen = [await waiting(), [...answers]];
      letGo();
      await Promise.all([holder, ...both]);
      expect(seen).toEqual([2, []]);
      expect(answers.sort()).toEqual([200, 409]);
      const gone = [ids[0], ...ids.slice(3)].sort();
      expect([await standing(), [...audits].sort()]).toEqual([2, gone]);
      expect(told).toEqual([expect.stringMatching(/^Sam cancelled 4 of your /)]);
    }, 30_000);

    // LO-PAUSED-B-1: my own cases, never merged.
    const client = { id: jordan, role: 'student', email: null, coach_id: sam } as const;
    const after = () =>
      prisma.coachingSession.findMany({ where: { coach_id: sam }, orderBy: { start_at: 'asc' } });
    const byCoach = async () =>
      (await after()).filter((r) => r.status === 'canceled' && r.end_reason === 'Away').length;
    const heard = () => told.filter((t) => t.startsWith('Sam cancelled'));
    /** The number a notice of the coach's cancel says; one alone has no number. */
    const said = (t: string) => Number(/cancelled (\d+) of your/.exec(t)?.[1] ?? 1);
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 200,
        (e: { getStatus?: () => number }) => e.getStatus?.() ?? String(e),
      );

    it('LO1 25 rounds: Jordan cancels one of the row in the second in which Sam cancels all that follow', async () => {
      const seen: Record<string, number> = {};
      for (let n = 0; n < 25; n++) {
        await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
        const ids = await row(8, -2);
        [audits.length, told.length] = [0, 0];
        const sams = () => code(svc.cancelSession(coach, ids[1], { following: true, reason: 'Away' }));
        const his = () => code(svc.cancelSession(client, ids[5], {}));
        const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
        const [a, b] = await Promise.all([
          sams(),
          wait((n % 5) * 2).then(his),
        ]);
        const rows = await after();
        // Before the pressed one, and the one that has just begun: as they were.
        expect([rows[0].status, rows[2].status]).toEqual(['scheduled', 'scheduled']);
        expect([1, 3, 4, 5, 6, 7].map((i) => rows[i].status)).toEqual(Array(6).fill('canceled'));
        expect(a).toBe(200);
        const mine = await byCoach();
        expect(mine).toBe(b === 200 ? 5 : 6);
        expect(heard().map(said)).toEqual([mine]);
        expect(audits.length).toBe(6);
        expect(new Set(audits).size).toBe(6);
        seen[String(b)] = (seen[String(b)] ?? 0) + 1;
      }
      console.log('LO1', JSON.stringify(seen));
    }, 60_000);

    it('LO2 25 rounds: two presses at one time, from the second and from the fifth: each session once, the numbers add up', async () => {
      const seen: Record<string, number> = {};
      for (let n = 0; n < 25; n++) {
        await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
        const ids = await row(9, -1);
        [audits.length, told.length] = [0, 0];
        const press = (i: number) =>
          code(svc.cancelSession(coach, ids[i], { following: true, reason: 'Away' }));
        const both = n % 2 ? [press(2), press(5)] : [press(5), press(2)];
        const got = (await Promise.all(both)).join(' ');
        const rows = await after();
        expect(rows.map((r) => r.status)).toEqual([
          ...['scheduled', 'scheduled'],
          ...Array(7).fill('canceled'),
        ]);
        expect(heard().reduce((sum, t) => sum + said(t), 0)).toBe(7);
        expect([audits.length, new Set(audits).size]).toEqual([7, 7]);
        seen[got] = (seen[got] ?? 0) + 1;
      }
      console.log('LO2', JSON.stringify(seen));
    }, 60_000);

    it('LO3 every status before, now and ahead: only what holds time and lies ahead goes', async () => {
      const STATES = ['scheduled', 'requested', 'pending_provider', 'completed', 'no_show', 'declined', 'expired', 'canceled'] as const;
      const press = await row(1, -5);
      const make = async (hours: number) => {
        const out: Record<string, string> = {};
        for (const [i, status] of STATES.entries()) {
          const id = (out[status] = randomUUID());
          const start_at = new Date(Date.now() + (hours + i * 2) * HOUR);
          await prisma.coachingSession.create({
            data: { id, series_id: press[0], coach_id: sam, client_id: jordan, status, title: 'Strength', start_at, end_at: new Date(+start_at + HOUR) },
          });
        }
        return out;
      };
      const [past, ahead] = [await make(-200), await make(200)];
      const [before] = await make(-1000).then(async (r) => [r]);
      // Two that have begun and are not over.
      const begun = randomUUID();
      await prisma.coachingSession.create({
        data: { id: begun, series_id: press[0], coach_id: sam, client_id: jordan, status: 'scheduled', title: 'Strength', start_at: new Date(Date.now() - 60_000), end_at: new Date(Date.now() + HOUR) },
      });
      // The same coach, another row and one alone; and another client of the coach in no row.
      const alone = randomUUID();
      const other = randomUUID();
      for (const [id, series_id, h] of [[alone, null, 500], [other, 'another row', 502]] as const)
        await prisma.coachingSession.create({
          data: { id, series_id, coach_id: sam, client_id: jordan, status: 'scheduled', title: 'Strength', start_at: new Date(Date.now() + h * HOUR), end_at: new Date(Date.now() + (h + 1) * HOUR) },
        });
      const was = new Map((await after()).map((r) => [r.id, JSON.stringify(r)]));
      [audits.length, told.length] = [0, 0];
      await svc.cancelSession(coach, press[0], { following: true, reason: 'Away' });
      const changed = (await after()).filter((r) => was.get(r.id) !== JSON.stringify(r));
      const gone = [press[0], ahead.scheduled, ahead.requested, ahead.pending_provider].sort();
      expect(changed.map((r) => r.id).sort()).toEqual(gone);
      expect(changed.every((r) => r.status === 'canceled' && r.end_reason === 'Away' && r.ended_at)).toBe(true);
      expect([...audits].sort()).toEqual(gone);
      expect(heard().map(said)).toEqual([4]);
      void past; void before;
    });

    it('LO4 the last one of the row, and one that has begun with nothing ahead: one session, the words of one', async () => {
      const ids = await row(3, -2);
      told.length = 0;
      await svc.cancelSession(coach, ids[2], { following: true });
      expect(told).toEqual([expect.stringMatching(/^Sam cancelled (the|your upcoming) .*You can book a new time in Calendar\.$/)]);
      expect((await after()).map((r) => r.status)).toEqual(['scheduled', 'scheduled', 'canceled']);
    });
  });
});
