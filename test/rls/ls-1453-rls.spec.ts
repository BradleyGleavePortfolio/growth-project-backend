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

(DB_URL ? describe : describe.skip)('LS 1453 live', () => {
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

  describe('5. this session and all that follow', () => {
    const audits: string[] = [];
    const told: string[] = [];
    let ids0: string[] = [];
    const svc = new SchedulingService(
      prisma,
      stub<AuditService>({ write: async (a: AuditWriteInput) => audits.push(`${a.action}:${ids0.indexOf(String(a.targetId))}`) }),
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


    const press = (id: string, more: object = {}) =>
      svc.cancelSession(coach, id, { following: true, ...more }).then(
        () => 200,
        (err: { getStatus?: () => number }) => err.getStatus?.() ?? String(err),
      );
    const states = async () => {
      const rows = await prisma.coachingSession.findMany({ where: { id: { in: ids0 } } });
      return ids0.map((id) => rows.find((r) => r.id === id)!.status).join(' ');
    };
    const waiters = async () => {
      const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      return n;
    };
    const until = async (n: number) => {
      for (let i = 0; i < 100 && (await waiters()) < n; i++) await new Promise((r) => setTimeout(r, 50));
      return waiters();
    };
    /** Somebody else changes one session and commits while the press waits for that row. */
    const meanwhile = async (sql: (tx: Pick<typeof prisma, '$executeRaw'>) => Promise<unknown>, id: string) => {
      [audits.length, told.length] = [0, 0];
      let answer: Promise<unknown> | undefined;
      let seen = 0;
      await prisma.$transaction(
        async (tx) => {
          await sql(tx);
          answer = press(id);
          seen = await until(1);
        },
        { timeout: 20_000 },
      );
      return [await answer, seen, await states(), audits.join(' '), told];
    };

    it('L1 the client cancels a later one in the same moment', async () => {
      ids0 = await row(6);
      const r = await meanwhile(
        (tx) => tx.$executeRaw`UPDATE "CoachingSession" SET status = 'canceled' WHERE id = ${ids0[3]}`,
        ids0[1],
      );
      console.log('L1', JSON.stringify(r));
      expect(r[2]).toBe('scheduled canceled canceled canceled canceled canceled');
      expect(told).toEqual([expect.stringMatching(/^Sam cancelled 4 of your /)]);
      expect(audits).toHaveLength(4);
    }, 30_000);

    it('L2 the client cancels the pressed one in the same moment: 409 and the others stand', async () => {
      ids0 = await row(5);
      const r = await meanwhile(
        (tx) => tx.$executeRaw`UPDATE "CoachingSession" SET status = 'canceled' WHERE id = ${ids0[1]}`,
        ids0[1],
      );
      console.log('L2', JSON.stringify(r));
      expect(r.slice(0, 1)).toEqual([409]);
      expect(r[2]).toBe('scheduled canceled scheduled scheduled scheduled');
      expect([told, audits]).toEqual([[], []]);
    }, 30_000);

    it('L3 a later one moves away to before the pressed one, and one moves in, in the same moment', async () => {
      ids0 = await row(5, -1);
      const early = inWeeks(-2);
      const r = await meanwhile(
        (tx) => tx.$executeRaw`UPDATE "CoachingSession" SET start_at = ${early}, end_at = ${early} + interval '1 hour' WHERE id = ${ids0[3]}`,
        ids0[2],
      );
      console.log('L3', JSON.stringify(r));
      expect(r[2]).toBe('scheduled scheduled canceled scheduled canceled');
      expect(told).toEqual([expect.stringMatching(/^Sam cancelled 2 of your /)]);
    }, 30_000);

    it('L4 two presses on two sessions of one row in the same second: each session once, the sums agree', async () => {
      for (let n = 0; n < 6; n++) {
        await prisma.coachingSession.deleteMany({ where: { coach_id: sam } });
        ids0 = await row(8, -2);
        [audits.length, told.length] = [0, 0];
        const answers = await Promise.all([press(ids0[0]), press(ids0[4])]);
        const gone = (await states()).split(' ').filter((s) => s === 'canceled').length;
        const sum = told.reduce((t, b) => t + Number(/cancelled (\d+) of/.exec(b)?.[1] ?? 1), 0);
        console.log('L4', JSON.stringify([answers, await states(), audits.length, told]));
        expect([sum, audits.length]).toEqual([gone, gone]);
        expect(new Set(audits).size).toBe(audits.length);
      }
    }, 60_000);

    it('L5 52 sessions in one press', async () => {
      ids0 = await row(52);
      [audits.length, told.length] = [0, 0];
      const t0 = Date.now();
      expect(await press(ids0[0])).toBe(200);
      console.log('L5', Date.now() - t0, 'ms', audits.length, told);
      expect([audits.length, told.length]).toEqual([52, 1]);
    }, 60_000);

    it('L6 as an owner, and as a coach whose client moved away', async () => {
      ids0 = await row(3);
      await prisma.user.update({ where: { id: jordan }, data: { coach_id: null } });
      [audits.length, told.length] = [0, 0];
      const r = await press(ids0[0]);
      await prisma.user.update({ where: { id: jordan }, data: { coach_id: sam } });
      console.log('L6', r, await states(), told);
      expect([r, audits.length, told.length]).toEqual([404, 0, 0]);
    });
  });
});
