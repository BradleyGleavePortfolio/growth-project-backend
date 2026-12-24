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
        id, coach_id: sam, client_id: jordan, session_type_id: kind, status: 'scheduled' as const, title: 'S',
        start_at: at(3 + step * i), end_at: at(3 + step * i, 1),
      })),
    });
    // What the new server wrote before it was taken back.
    await one.$executeRawUnsafe(`UPDATE "CoachingSession" SET "series_id" = '${ids[0]}' WHERE "coach_id" = '${sam}'`);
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

  it('f. the server of main on rows that carry series_id: plain sessions', async () => {
    const ids = await row(4);
    const list = await a.listSessions(coach, {} as never);
    const seen = JSON.stringify(list);
    expect(seen).toContain(ids[3]);
    expect(seen).not.toMatch(/series_id|repeats/);
    expect(await code(a.rescheduleSession(coach, ids[1], span(at(12))))).toBe('scheduled');
    expect(await code(a.cancelSession(coach, ids[2], {}))).toBe('canceled');
    expect((await all()).filter((r) => r.status === 'scheduled')).toHaveLength(3);
    expect(told).toHaveLength(2);
    // The mark is still there for the day the change comes back.
    const marks = await one.$queryRawUnsafe(`SELECT count(*)::int AS n FROM "CoachingSession" WHERE "series_id" = '${ids[0]}'`);
    expect(marks).toEqual([{ n: 4 }]);
  });
});
