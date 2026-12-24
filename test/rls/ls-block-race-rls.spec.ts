// LS lens, own attack on growth-project-backend#1384, live: the block and the tap in the same moment, twenty times
// each way, for a new session, a kind that confirms itself and a move; the row rules for the server's roles; the real
// writer of a block (MessagesSafetyService) on both sides.
import { randomUUID } from 'crypto';
import { AnalyticsService } from '../../src/analytics/analytics.service';
import { AuditService } from '../../src/audit/audit.service';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { GoogleCalendarAdapter } from '../../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling/providers/zoom-video.adapter';
import { SchedulingAccessService } from '../../src/scheduling/scheduling-access.service';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import type { ActorContext } from '../../src/scheduling/scheduling.types';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL) throw new Error('ls-block-race-rls: no TEST_DATABASE_URL');

/** When each check of the block began and ended, and what it said. */
const checks: Array<{ from: number; to: number; blocked: boolean }> = [];
class Watched extends SchedulingAccessService {
  async inBlockWithCoach(...a: Parameters<SchedulingAccessService['inBlockWithCoach']>): Promise<boolean> {
    const from = performance.now();
    const blocked = await super.inBlockWithCoach(...a);
    checks.push({ from, to: performance.now(), blocked });
    return blocked;
  }
}

describe('a block and a tap', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=12') } },
  });
  const [KIM, ANA, BEN] = [randomUUID(), randomUUID(), randomUUID()];
  const [ASK, NOW] = [randomUUID(), randomUUID()];
  const who = (id: string, role: ActorContext['role'] = 'student'): ActorContext => ({
    id,
    role,
    email: null,
    coach_id: role === 'student' ? KIM : null,
  });
  const audit = stub<AuditService>({ write: async () => undefined });
  const svc = new SchedulingService(
    prisma,
    audit,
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
        getPreferences: async (user_id: string) => ({ user_id, booking_push: true, muted: false }),
        sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }),
      }),
      prisma,
    ),
    undefined,
    undefined,
    undefined,
    new Watched(prisma),
  );
  const safety = Object.assign(Object.create(MessagesSafetyService.prototype) as MessagesSafetyService, {
    prisma,
    audit,
    analytics: stub<AnalyticsService>({ capture: () => undefined }),
  });
  const at = (days: number, h = 10) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + days);
    d.setUTCHours(h, 0, 0, 0);
    return d.toISOString();
  };
  const half = (iso: string) => new Date(Date.parse(iso) + 30 * 60_000).toISOString();
  const code = (e: { response?: { code?: string } }) => e.response?.code ?? String(e);
  const ask = (id: string, kind: string, start: string) =>
    svc
      .requestSession(who(id), { coach_id: KIM, session_type_id: kind, title: 'Call', start_at: start, end_at: half(start) })
      .then((s) => s.status as string, code);
  const move = (sid: string, start: string) =>
    svc.rescheduleSession(who(ANA), sid, { start_at: start, end_at: half(start) }).then((s) => s.status as string, code);
  const clear = async () => {
    await prisma.userBlock.deleteMany({ where: { blocker_id: { in: [KIM, ANA, BEN] } } });
    await prisma.coachingSession.deleteMany({ where: { coach_id: KIM } });
    checks.length = 0;
  };

  beforeAll(async () => {
    for (const [id, coach] of [[KIM, null], [ANA, KIM], [BEN, KIM]] as const) {
      await prisma.user.create({
        data: { id, supabase_id: randomUUID(), email: `${id}@example.test`, name: 'Live', role: coach ? 'student' : 'coach', coach_id: coach },
      });
    }
    for (const [id, auto_approve] of [[ASK, false], [NOW, true]] as const) {
      await prisma.sessionType.create({ data: { id, coach_id: KIM, name: 'Call', duration_minutes: 30, auto_approve } });
    }
    await prisma.coachAvailability.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ coach_id: KIM, day_of_week, start_minute: 0, end_minute: 1440 })),
    });
  });
  afterEach(clear);
  afterAll(() => prisma.$disconnect());

  it.each([
    ['the coach blocks', KIM, ANA],
    ['the client blocks', ANA, KIM],
  ])('%s in the same moment as a tap, sixty times: booked only when the check came before the block', async (_n, a, b) => {
    const tally: Record<string, number> = {};
    for (let i = 0; i < 60; i++) {
      await clear();
      const kind = i % 2 ? NOW : ASK;
      let sid = '';
      if (i % 3 === 2) {
        expect(await ask(ANA, kind, at(4))).toBe(kind === NOW ? 'scheduled' : 'requested');
        sid = (await prisma.coachingSession.findFirstOrThrow({ where: { coach_id: KIM } })).id;
        checks.length = 0;
      }
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      let sent = 0;
      let done = 0;
      const set = (async () => {
        await wait(i % 12); // walk the block over the whole length of a booking
        sent = performance.now();
        await safety.blockUser(a, b);
        done = performance.now();
      })();
      const tap = sid ? move(sid, at(5)) : ask(ANA, kind, at(5));
      const [answer] = await Promise.all([tap, set]);
      const [check] = checks;
      const refused = answer === 'SLOT_UNAVAILABLE';
      expect(check.blocked).toBe(refused);
      if (check.from > done) expect(refused).toBe(true); // the block stood before the check
      if (check.to < sent) expect(refused).toBe(false); // the check was over before the block
      const rows = await prisma.coachingSession.findMany({ where: { coach_id: KIM, start_at: new Date(at(5)) } });
      expect(rows).toHaveLength(refused ? 0 : 1);
      tally[refused ? 'refused' : 'booked'] = (tally[refused ? 'refused' : 'booked'] ?? 0) + 1;
      // From here on nothing goes in any more.
      expect(await ask(ANA, NOW, at(6))).toBe('SLOT_UNAVAILABLE');
      expect(await ask(BEN, NOW, at(6))).toBe('scheduled');
    }
    console.log(`TALLY ${JSON.stringify(tally)}`);
    expect(tally.refused).toBeGreaterThan(0);
    expect(tally.booked).toBeGreaterThan(0);
  }, 180_000);

  it('the real writer of a block, both ways, taken back one after the other', async () => {
    const open = async (id: string) =>
      (await svc.getOpenSlots(who(id), KIM, { from: at(3), to: at(4), session_type_id: ASK })).slots.length;
    const full = await open(BEN);
    expect(full).toBeGreaterThan(0);
    await safety.blockUser(KIM, ANA);
    await safety.blockUser(ANA, KIM);
    expect([await open(ANA), await open(BEN)]).toEqual([0, full]);
    expect(await svc.getAvailability(who(ANA), KIM)).toEqual([]);
    await safety.unblockUser(KIM, ANA);
    expect([await open(ANA), await open(BEN)]).toEqual([0, full]);
    expect(await ask(ANA, NOW, at(6))).toBe('SLOT_UNAVAILABLE');
    await safety.unblockUser(ANA, KIM);
    expect([await open(ANA), await open(BEN)]).toEqual([full, full]);
    expect(await svc.getAvailability(who(ANA), KIM)).toHaveLength(7);
    expect(await ask(ANA, NOW, at(6))).toBe('scheduled');
  });

  it('a time another client holds and a free one read the same; the cancel of both sides still works', async () => {
    expect(await ask(BEN, NOW, at(8))).toBe('scheduled');
    expect(await ask(ANA, ASK, at(9))).toBe('requested');
    expect(await ask(ANA, NOW, at(10))).toBe('scheduled');
    expect(await ask(ANA, NOW, at(8))).toBe('SLOT_TAKEN');
    await safety.blockUser(KIM, ANA);
    const taps = await Promise.all([at(8), at(8, 12), at(9), at(10)].map((s) => ask(ANA, NOW, s)));
    expect(new Set(taps)).toEqual(new Set(['SLOT_UNAVAILABLE']));
    const mine = await svc.listSessionsForActor(who(ANA), {});
    expect(mine).toHaveLength(2);
    expect((await svc.cancelSession(who(ANA), mine[0].id, {})).status).toBe('canceled');
    expect((await svc.cancelSession(who(KIM, 'coach'), mine[1].id, {})).status).toBe('canceled');
  });

  it('forty-five clients in the same tick, ten of them in a block: each reads the own answer', async () => {
    const many = Array.from({ length: 45 }, () => randomUUID());
    await prisma.user.createMany({
      data: many.map((id) => ({ id, supabase_id: randomUUID(), email: `${id}@example.test`, name: 'Live', role: 'student' as const, coach_id: KIM })),
    });
    try {
      const shut = many.filter((_, i) => i % 9 < 2);
      expect(shut).toHaveLength(10);
      for (const [i, id] of shut.entries()) await (i % 2 ? safety.blockUser(KIM, id) : safety.blockUser(id, KIM));
      const want = many.map((id) => shut.includes(id));
      const access = new SchedulingAccessService(prisma);
      for (let round = 0; round < 5; round++) {
        expect(await Promise.all(many.map((id) => access.inBlockWithCoach(who(id), KIM)))).toEqual(want);
        const slots = await Promise.all(
          many.map((id) => svc.getOpenSlots(who(id), KIM, { from: at(3), to: at(4), session_type_id: ASK })),
        );
        expect(slots.map((p) => p.slots.length === 0)).toEqual(want);
        const hours = await Promise.all(many.map((id) => svc.getAvailability(who(id), KIM)));
        expect(hours.map((h) => h.length)).toEqual(want.map((b) => (b ? 0 : 7)));
        await svc.cancelSession(who(KIM, 'coach'), (await prisma.coachingSession.create({
          data: { coach_id: KIM, client_id: many[2], session_type_id: ASK, status: 'scheduled', title: 'x', start_at: new Date(at(20 + round)), end_at: new Date(half(at(20 + round))) },
        })).id, {}); // forgets the stored lists of this coach
      }
    } finally {
      await clear();
      await prisma.userBlock.deleteMany({ where: { blocker_id: { in: many } } });
      await prisma.user.deleteMany({ where: { id: { in: many } } });
    }
  }, 120_000);

  it.each(['service_role', 'postgres'])('as %s, the row is read whoever set it', async (role) => {
    const reads = (id: string) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
        return new SchedulingAccessService(prisma).inBlockWithCoach(who(id), KIM, tx);
      });
    expect([await reads(ANA), await reads(BEN)]).toEqual([false, false]);
    for (const [a, b] of [[KIM, ANA], [ANA, KIM]]) {
      await clear();
      await safety.blockUser(a, b);
      expect([await reads(ANA), await reads(BEN)]).toEqual([true, false]);
    }
  });
});
