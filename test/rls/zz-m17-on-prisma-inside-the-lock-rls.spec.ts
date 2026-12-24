// BLOCK-BOOKING-BE (#203-E194, D106 option 1): a client in a block with the coach, either way, has no open times and
// cannot ask for a session. Live, on the replayed migration chain: the real SchedulingService, real rows in UserBlock
// (forced row rules: a signed-in person reads only the own blocks), the calendar's real lock, and the server's role.
// Every refusal stands between two bookings: before the row is there, and after it is gone.
// The rest of the rule: test/scheduling-block-rule.spec.ts.
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { GoogleCalendarAdapter } from '../../src/scheduling-m17-on-prisma-inside-the-lock/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling-m17-on-prisma-inside-the-lock/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../../src/scheduling-m17-on-prisma-inside-the-lock/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling-m17-on-prisma-inside-the-lock/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling-m17-on-prisma-inside-the-lock/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling-m17-on-prisma-inside-the-lock/providers/zoom-video.adapter';
import { ADVISORY_LOCK_NAMESPACE_COACH_CALENDAR } from '../../src/scheduling-m17-on-prisma-inside-the-lock/scheduling-session-lifecycle.service';
import { SchedulingService } from '../../src/scheduling-m17-on-prisma-inside-the-lock/scheduling.service';
import type { ActorContext } from '../../src/scheduling-m17-on-prisma-inside-the-lock/scheduling.types';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('scheduling-block-rule-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'KIM' | 'ANA' | 'BEN';
const WAYS: Array<[string, Key, Key]> = [
  ['the coach blocked the client', 'KIM', 'ANA'],
  ['the client blocked the coach', 'ANA', 'KIM'],
];

(DB_URL ? describe : describe.skip)(
  'D106: a block closes the coach calendar to that client',
  () => {
    // The address allows one connection; the lock case needs a few at the same time.
    const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
    const prisma = new PrismaService({ datasources: { db: { url } } });
    const id: Record<Key, string> = { KIM: randomUUID(), ANA: randomUUID(), BEN: randomUUID() };
    const kind = randomUUID();
    const actor = (k: Key): ActorContext => ({
      id: id[k],
      role: 'student',
      email: null,
      coach_id: id.KIM,
    });

    const serviceOn = (db: PrismaService) =>
      new SchedulingService(
        db,
        stub<AuditService>({ write: async () => undefined }),
        new SchedulingProviderRegistry(
          new StubCalendarAdapter(),
          new GoogleCalendarAdapter(),
          new StubVideoAdapter(),
          new GoogleMeetAdapter(),
          new ZoomVideoAdapter(),
        ),
        new BookingEmitter(
          stub<NotificationsService>({
            createNotification: async () => ({ id: 'n' }),
            getPreferences: async (user_id: string) => ({
              user_id,
              booking_push: true,
              muted: false,
            }),
            sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }),
          }),
          db,
        ),
      );
    const svc = serviceOn(prisma);

    /** 10:00 UTC some days ahead; the coach is open all day, every day. */
    const at = (days: number, minutes = 0) => {
      const d = new Date();
      d.setUTCDate(d.getUTCDate() + days);
      d.setUTCHours(10, minutes, 0, 0);
      return d.toISOString();
    };
    const ask = (k: Key, days: number, on = svc) =>
      on
        .requestSession(actor(k), {
          coach_id: id.KIM,
          session_type_id: kind,
          title: 'Call',
          start_at: at(days),
          end_at: at(days, 30),
        })
        .then(
          (s) => s.status,
          (e: { response?: { code?: string } }) => e.response?.code ?? e,
        );
    const openTimes = async (k: Key, on = svc) => {
      const range = { from: at(3), to: at(4), session_type_id: kind };
      return (await on.getOpenSlots(actor(k), id.KIM, range)).slots.length;
    };
    const block = (a: Key, b: Key) =>
      prisma.userBlock.create({ data: { blocker_id: id[a], blocked_id: id[b] } });
    const unblock = () =>
      prisma.userBlock.deleteMany({ where: { blocker_id: { in: Object.values(id) } } });
    const booked = () => prisma.coachingSession.count({ where: { coach_id: id.KIM } });

    beforeAll(async () => {
      for (const k of ['KIM', 'ANA', 'BEN'] as Key[]) {
        const coach = k === 'KIM';
        await prisma.user.create({
          data: {
            id: id[k],
            supabase_id: randomUUID(),
            email: `${id[k]}@example.test`,
            name: `Live ${k}`,
            role: coach ? 'coach' : 'student',
            coach_id: coach ? null : id.KIM,
          },
        });
      }
      await prisma.sessionType.create({
        data: {
          id: kind,
          coach_id: id.KIM,
          name: 'Call',
          duration_minutes: 30,
          auto_approve: false,
        },
      });
      await prisma.coachAvailability.createMany({
        data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({
          coach_id: id.KIM,
          day_of_week,
          start_minute: 0,
          end_minute: 24 * 60,
        })),
      });
    });
    afterEach(async () => {
      await unblock();
      await prisma.coachingSession.deleteMany({ where: { coach_id: id.KIM } });
    });
    afterAll(() => prisma.$disconnect());

    it.each(WAYS)(
      '%s: refused while the row stands, booked again when it is gone',
      async (_way, a, b) => {
        expect(await ask('ANA', 5)).toBe('requested');
        await block(a, b);
        expect(await ask('ANA', 6)).toBe('SLOT_UNAVAILABLE');
        expect(await openTimes('ANA')).toBe(0);
        expect(await openTimes('BEN')).toBeGreaterThan(0);
        expect(await booked()).toBe(1); // the session from before the block stays
        await unblock();
        expect(await openTimes('ANA')).toBeGreaterThan(0);
        expect(await ask('ANA', 6)).toBe('requested');
      },
    );

    it.each(WAYS)(
      '%s while the tap waits for the calendar: refused',
      async (_way, a, b) => {
        let release: () => void = () => undefined;
        const released = new Promise<void>((resolve) => (release = resolve));
        let locked: () => void = () => undefined;
        const held = new Promise<void>((resolve) => (locked = resolve));
        const holder = prisma.$transaction(
          async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE_COACH_CALENDAR}::int4, hashtext(${id.KIM}))`;
            locked();
            await released;
          },
          { timeout: 60_000, maxWait: 10_000 },
        );
        await held;
        const tap = ask('ANA', 7);
        const waiting = async () => {
          const [{ n }] = await prisma.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock' AND wait_event = 'advisory'`;
          return n;
        };
        for (let i = 0; (await waiting()) < 1; i++) {
          if (i > 200) throw new TypeError('the tap never waited for the calendar');
          await new Promise((r) => setTimeout(r, 50));
        }
        await block(a, b);
        release();
        await holder;
        expect(await tap).toBe('SLOT_UNAVAILABLE');
        expect(await booked()).toBe(0);
      },
      40_000,
    );

    it('the check runs on the connection that holds the calendar and needs no second one', async () => {
      const one = new PrismaService({ datasources: { db: { url: DB_URL } } });
      try {
        await block('KIM', 'BEN');
        expect(await ask('BEN', 8, serviceOn(one))).toBe('SLOT_UNAVAILABLE');
        expect(await ask('ANA', 8, serviceOn(one))).toBe('requested');
      } finally {
        await one.$disconnect();
      }
    }, 40_000);

    it.each(WAYS)(
      '%s: the role of the server reads the row, whoever set it',
      async (_way, a, b) => {
        const asServer = (k: Key) =>
          prisma.$transaction(async (tx) => {
            await tx.$executeRawUnsafe('SET LOCAL ROLE service_role');
            const [{ role }] = await tx.$queryRaw<
              Array<{ role: string }>
            >`SELECT current_user::text AS role`;
            return [role, (await openTimes(k, serviceOn(stub<PrismaService>(tx)))) > 0];
          });
        expect(await asServer('ANA')).toEqual(['service_role', true]);
        await block(a, b);
        expect(await asServer('ANA')).toEqual(['service_role', false]);
        expect(await asServer('BEN')).toEqual(['service_role', true]);
      },
    );
  },
);
