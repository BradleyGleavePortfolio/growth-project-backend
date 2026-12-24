// Throwaway: two connections at once, live. Never merge.
import { randomUUID } from 'crypto';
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
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
(DB_URL ? describe : describe.skip)('attack live', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const mk = () =>
    new PrismaService({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] } as never);
  const [one, two] = [mk(), mk()];
  let queries: string[] = [];
  (one as any).$on('query', (e: { query: string }) => queries.push(e.query));
  const [sam, jordan, kit] = [randomUUID(), randomUUID(), randomUUID()];
  const kind = randomUUID();
  let audits: AuditWriteInput[] = [];
  let told: Array<{ user_id: string; body: string; kind: string }> = [];
  const service = (prisma: PrismaService) =>
    new SchedulingService(
      prisma,
      stub<AuditService>({ write: async (a: AuditWriteInput) => audits.push(a) }),
      new SchedulingProviderRegistry(
        new StubCalendarAdapter(), new GoogleCalendarAdapter(), new StubVideoAdapter(), new GoogleMeetAdapter(), new ZoomVideoAdapter(),
      ),
      new BookingEmitter(
        stub<NotificationsService>({
          createNotification: async (n: { user_id: string; body: string; kind: string }) => ({ id: `${told.push(n)}` }),
          getPreferences: async (user_id: string) => ({ user_id, booking_push: true }),
          sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }),
        }),
        prisma,
      ),
    );
  const [a, b] = [service(one), service(two)];
  const coach = { id: sam, role: 'coach', email: null, coach_id: null } as const;
  const client = { id: jordan, role: 'student', email: null, coach_id: sam } as const;
  const other = { id: kit, role: 'student', email: null, coach_id: sam } as const;
  const at = (days: number, hours = 0) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + days);
    d.setUTCHours(10 + hours, 0, 0, 0);
    return d;
  };
  const span = (d: Date) => ({ start_at: d.toISOString(), end_at: new Date(d.getTime() + 3_600_000).toISOString() });
  const row = async (n: number, step = 7) => {
    const ids = Array.from({ length: n }, () => randomUUID());
    await one.coachingSession.createMany({
      data: ids.map((id, i) => ({
        id, series_id: ids[0], coach_id: sam, client_id: jordan, session_type_id: kind, status: 'scheduled' as const, title: 'S',
        start_at: at(3 + step * i), end_at: at(3 + step * i, 1),
      })),
    });
    return ids;
  };
  const code = (p: Promise<any>) => p.then((s) => s.status as string, (e) => e.response?.code ?? e.message?.slice(0, 200) ?? String(e));
  const all = () => one.coachingSession.findMany({ where: { coach_id: sam }, orderBy: { start_at: 'asc' } });
  const tally: Record<string, Record<string, number>> = {};
  const count = (k: string, v: string) => ((tally[k] ??= {})[v] = (tally[k][v] ?? 0) + 1);

  beforeAll(async () => {
    for (const [id, name, coach_id] of [[sam, 'Sam', null], [jordan, 'Jordan', sam], [kit, 'Kit', sam]] as const)
      await one.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id } });
    await one.sessionType.create({ data: { id: kind, coach_id: sam, name: 'Strength', duration_minutes: 60, auto_approve: true } });
    await one.coachAvailability.createMany({ data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ coach_id: sam, day_of_week, start_minute: 0, end_minute: 1440 })) });
  });
  beforeEach(async () => {
    await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    audits = []; told = []; queries = [];
  });
  afterAll(async () => {
    console.log(`ATTACK tally ${JSON.stringify(tally)}`);
    await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    await one.$disconnect(); await two.$disconnect();
  });
  const ROUNDS = 24;
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('c1. cancel following against the client moving one of them (later, and back before the tapped one)', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
      audits = []; told = [];
      const ids = await row(6);
      const to = i % 2 ? at(20, 3) : at(5, 3); // after the tapped 2nd one, or before it
      const [x, y] = await Promise.all([code(a.cancelSession(coach, ids[1], { following: true })), code(b.rescheduleSession(client, ids[3], span(to)))]);
      count('c1', `${i % 2 ? 'later' : 'earlier'}: cancel ${x}, move ${y}`);
      expect(x).toBe('canceled');
      const rows = await all();
      const tapped = rows.find((r) => r.id === ids[1])!;
      const standing = rows.filter((r) => r.status !== 'canceled');
      expect(standing.filter((r) => r.start_at >= tapped.start_at)).toEqual([]);
      expect(standing.map((r) => r.id)).toEqual(i % 2 || y !== 'scheduled' ? [ids[0]] : [ids[0], ids[3]]);
      expect(audits.filter((r) => r.action === 'session.canceled')).toHaveLength(rows.length - standing.length);
      expect(told.filter((t) => t.user_id === jordan)).toHaveLength(1);
    }
  }, 120_000);

  it('c2. cancel following against the client moving the tapped one, with the time on the screen', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
      audits = []; told = [];
      const ids = await row(5);
      const [x, y] = await Promise.all([
        code(a.cancelSession(coach, ids[1], { following: true, expected_start_at: at(10).toISOString() })),
        wait(i / 3).then(() => code(b.rescheduleSession(client, ids[1], span(at(11, 2))))),
      ]);
      count('c2', `cancel ${x}, move ${y}`);
      const standing = (await all()).filter((r) => r.status !== 'canceled').length;
      expect(standing).toBe(x === 'canceled' ? 1 : 5);
      expect(told.filter((t) => t.user_id === jordan)).toHaveLength(x === 'canceled' ? 1 : 0);
    }
  }, 120_000);

  it('c3. two cancels at once: one wins, one notice, one audit row each', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
      audits = []; told = [];
      const ids = await row(6);
      const second = i % 3 === 0 ? ids[1] : i % 3 === 1 ? ids[3] : ids[0];
      const both = await Promise.all([code(a.cancelSession(coach, ids[1], { following: true })), code(b.cancelSession(coach, second, { following: true }))]);
      count('c3', `${['same', 'later one', 'earlier one'][i % 3]}: ${both.join(', ')}`);
      const rows = await all();
      const gone = rows.filter((r) => r.status === 'canceled');
      expect(audits).toHaveLength(gone.length);
      expect(new Set(audits.map((r) => r.targetId)).size).toBe(gone.length);
      expect(told).toHaveLength(both.filter((s) => s === 'canceled').length);
      if (i % 3 === 0) expect(both.filter((s) => s === 'canceled')).toHaveLength(1);
    }
  }, 120_000);

  it('c4. cancel following against a new booking on a time that it frees', async () => {
    for (let i = 0; i < ROUNDS; i++) {
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
      audits = []; told = [];
      const ids = await row(4);
      const [x, y] = await Promise.all([
        code(a.cancelSession(coach, ids[1], { following: true })),
        wait(i).then(() => code(b.requestSession(other, { coach_id: sam, session_type_id: kind, title: 'x', ...span(at(17)) }))),
      ]);
      count('c4', `after ${i} ms: cancel ${x}, book ${y}`);
      expect(x).toBe('canceled');
      const standing = (await all()).filter((r) => r.status !== 'canceled');
      expect(standing).toHaveLength(y === 'scheduled' ? 2 : 1);
      expect(standing.every((r) => r.id === ids[0] || r.client_id === kit)).toBe(true);
    }
  }, 120_000);

  it('c5. the client cancels one of them, or the tapped one, without the lock', async () => {
    for (let i = 0; i < ROUNDS * 2; i++) {
      await one.coachingSession.deleteMany({ where: { coach_id: sam } });
      audits = []; told = [];
      const ids = await row(5);
      const mine = i % 2 ? ids[1] : ids[3];
      const [x, y] = await Promise.all([code(a.cancelSession(coach, ids[1], { following: true })), wait(i / 3).then(() => code(b.cancelSession(client, mine, {})))]);
      count('c5', `${i % 2 ? 'tapped' : 'later'}: coach ${x}, client ${y}`);
      const rows = await all();
      const gone = rows.filter((r) => r.status === 'canceled');
      expect(audits).toHaveLength(gone.length);
      expect(new Set(audits.map((r) => r.targetId)).size).toBe(gone.length);
      expect(gone.length).toBe(x === 'canceled' ? 4 : 1);
      if (x !== 'canceled') expect(y).toBe('canceled');
    }
  }, 120_000);

  it('e. 52 sessions at once: time and statements', async () => {
    const ids = await row(53);
    queries = [];
    const t = Date.now();
    const view = await a.cancelSession(coach, ids[1], { following: true });
    const ms = Date.now() - t;
    await new Promise((r) => setTimeout(r, 300));
    const short = queries.map((q) => q.replace(/"public"\./g, '').slice(0, 90));
    console.log(`ATTACK e ms=${ms} statements=${queries.length} updates=${queries.filter((q) => q.startsWith('UPDATE')).length} audits=${audits.length} told=${told.length}\n${short.join('\n')}`);
    expect([view.status, audits.length, told.length]).toEqual(['canceled', 52, 1]);
    expect(told[0].body.length).toBeLessThanOrEqual(160);
  });
});
