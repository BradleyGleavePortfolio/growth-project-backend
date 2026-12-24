// Throwaway of review seat LS: live, two pools. Never merge.
import { readFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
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
(DB_URL ? describe : describe.skip)('LS attack live', () => {
  const url = DB_URL.includes('connection_limit=1')
    ? DB_URL.replace('connection_limit=1', 'connection_limit=8')
    : DB_URL;
  const mk = () => new PrismaService({ datasources: { db: { url } } });
  const [one, two] = [mk(), mk()];
  const [sam, lee, jordan, kit] = [randomUUID(), randomUUID(), randomUUID(), randomUUID()];
  const [instant, asks] = [randomUUID(), randomUUID()];
  let told: Array<{ user_id: string; body: string; kind: string }> = [];
  const service = (prisma: PrismaService) =>
    new SchedulingService(
      prisma,
      new AuditService(prisma),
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
  const HOUR = 3_600_000;
  const at = (days: number, hours = 0) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + days);
    d.setUTCHours(10 + hours, 0, 0, 0);
    return d;
  };
  const span = (d: Date) => ({ start_at: d.toISOString(), end_at: new Date(d.getTime() + HOUR).toISOString() });
  const row = async (n: number, more: Record<string, unknown> = {}, first = 3) => {
    const ids = Array.from({ length: n }, () => randomUUID());
    await one.coachingSession.createMany({
      data: ids.map((id, i) => ({
        id, series_id: ids[0], coach_id: sam, client_id: jordan, session_type_id: instant, status: 'scheduled' as const, title: 'S',
        start_at: at(first + 7 * i), end_at: at(first + 7 * i, 1), ...more,
      })),
    });
    return ids;
  };
  type Err = { response?: { code?: string; message?: unknown }; message?: string; code?: string };
  const code = (p: Promise<{ status: string }>) =>
    p.then((s) => s.status, (e: Err) => e.response?.code ?? `${e.code ?? ''} ${String(e.message).slice(0, 160)}`);
  const all = () => one.coachingSession.findMany({ where: { coach_id: sam }, orderBy: { start_at: 'asc' } });
  const wipe = async () => {
    await one.coachingSession.deleteMany({ where: { coach_id: sam } });
    await one.auditLog.deleteMany({ where: { tenant_coach_id: sam } });
    told = [];
  };
  const audits = () => one.auditLog.findMany({ where: { tenant_coach_id: sam, action: 'session.canceled' } });
  const tally: Record<string, Record<string, number>> = {};
  const count = (k: string, v: string) => ((tally[k] ??= {})[v] = (tally[k][v] ?? 0) + 1);
  const lines: string[] = [];
  const log = (k: string, v: unknown) => void lines.push(`LSX ${k}: ${JSON.stringify(v)}`);
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const FF = { following: true };

  beforeAll(async () => {
    for (const [id, name, coach_id] of [[sam, 'Sam', null], [lee, 'Lee', null], [jordan, 'Jordan', sam], [kit, 'Kit', sam]] as const)
      await one.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name, role: coach_id ? 'student' : 'coach', coach_id } });
    for (const [id, auto_approve] of [[instant, true], [asks, false]] as const)
      await one.sessionType.create({ data: { id, coach_id: sam, name: 'Strength', duration_minutes: 60, auto_approve } });
    await one.coachAvailability.createMany({ data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({ coach_id: sam, day_of_week, start_minute: 0, end_minute: 1440 })) });
  });
  beforeEach(wipe);
  afterAll(async () => {
    log('tally', tally);
    console.log(lines.join('\n'));
    await wipe();
    await one.$disconnect();
    await two.$disconnect();
  });

  it('L1 who may write the column at the row layer', async () => {
    log('L1', await one.$queryRaw`
      SELECT r.role, p.priv, has_column_privilege(r.role, '"CoachingSession"', 'series_id', p.priv) AS may,
        has_column_privilege(r.role, '"CoachingSession"', 'moved_by_role', p.priv) AS may_moved_by
      FROM (VALUES ('anon'), ('authenticated')) AS r(role), (VALUES ('SELECT'), ('INSERT'), ('UPDATE')) AS p(priv) ORDER BY 1, 2`);
  });

  it('L2 the migration behind a long read gives up after its own limit and changes nothing', async () => {
    const sql = readFileSync(join(__dirname, '../../prisma/migrations/20270502013400_session_series/migration.sql'), 'utf8')
      .replace(/^\s*--.*$/gm, '').split(';').map((s) => s.trim()).filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));
    await one.$executeRawUnsafe('ALTER TABLE "CoachingSession" DROP COLUMN "series_id"');
    let let_go = () => {};
    const held = new Promise<void>((r) => (let_go = r));
    const reader = one.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT count(*) FROM "CoachingSession"`;
      await held;
    }, { timeout: 30_000 });
    await wait(200);
    const t = Date.now();
    const got = await two.$transaction(async (tx) => { for (const s of sql) await tx.$executeRawUnsafe(s); }, { timeout: 20_000 })
      .then(() => 'ran', (e: Err) => String(e.message).split('\n').pop());
    log('L2', { got, ms: Date.now() - t });
    let_go();
    await reader;
    const t2 = Date.now();
    await two.$transaction(async (tx) => { for (const s of sql) await tx.$executeRawUnsafe(s); });
    log('L2 free', { ms: Date.now() - t2 });
  }, 60_000);

  it('L3 a move over a move: two moves with the same start on the screen', async () => {
    for (let i = 0; i < 25; i++) {
      await wipe();
      const [id] = await row(1);
      const seen = { expected_start_at: at(3).toISOString() };
      const other = i % 2 ? b.rescheduleSession(client, id, { ...span(at(5)), ...seen }) : b.rescheduleSession(coach, id, { ...span(at(5)), ...seen });
      const got = await Promise.all([code(a.rescheduleSession(coach, id, { ...span(at(4)), ...seen })), code(other)]);
      count(i % 2 ? 'L3 coach, client' : 'L3 coach, coach', got.join(', '));
      expect(got.filter((g) => g === 'scheduled')).toHaveLength(1);
      expect(told).toHaveLength(1);
    }
  }, 120_000);

  it('L4 the client moves the tapped one while it waits for a yes of the coach', async () => {
    for (let i = 0; i < 25; i++) {
      await wipe();
      const ids = await row(5, { session_type_id: asks });
      const got = await Promise.all([
        code(a.cancelSession(coach, ids[1], { ...FF, expected_start_at: at(10).toISOString() })),
        wait(i / 4).then(() => code(b.rescheduleSession(client, ids[1], span(at(4))))),
      ]);
      count('L4 cancel, move', got.join(', '));
      const rows = await all();
      const gone = rows.filter((r) => r.status === 'canceled');
      expect(gone.length).toBe(got[0] === 'canceled' ? 4 : 0);
      expect(told.filter((t) => t.user_id === jordan)).toHaveLength(got[0] === 'canceled' ? 1 : 0);
    }
  }, 120_000);

  it('L5 the coach confirms a request of the row at the same moment', async () => {
    for (let i = 0; i < 25; i++) {
      await wipe();
      const ids = await row(4, { session_type_id: asks, status: 'requested', request_expires_at: at(2) });
      const pick = i % 2 ? ids[2] : ids[1];
      const got = await Promise.all([code(a.cancelSession(coach, ids[1], FF)), wait(i / 4).then(() => code(b.approveSession(coach, pick, {})))]);
      const rows = await all();
      const left = rows.filter((r) => !['canceled'].includes(r.status)).map((r) => r.status);
      const from = (await audits()).map((r) => (r.metadata as { from: string }).from);
      count(`L5 ${i % 2 ? 'later' : 'tapped'}: cancel, confirm`, `${got.join(', ')} left ${left.length} from ${[...new Set(from)].sort().join('+')} told ${told.filter((t) => t.kind === 'booking_cancelled').length}`);
      expect(left).toHaveLength(got[0] === 'canceled' ? 1 : 4);
      expect(from).toHaveLength(got[0] === 'canceled' ? 3 : 0);
    }
  }, 120_000);

  it('L6 one waits for another lock: the words when the database ends a deadlock', async () => {
    const ids = await row(6);
    const other = two.$transaction(async (tx) => {
      await tx.$executeRaw`UPDATE "CoachingSession" SET "title" = 'x' WHERE "id" = ${ids[5]}`;
      await wait(400);
      await tx.$executeRaw`UPDATE "CoachingSession" SET "title" = 'x' WHERE "id" = ${ids[2]}`;
    }, { timeout: 15_000 }).then(() => 'stored', (e: Err) => String(e.message).slice(-120));
    await wait(100);
    const mine = await a.cancelSession(coach, ids[1], FF).then((s) => s.status, (e: Err) => [e.response?.code, e.response?.message, e.code, String(e.message).slice(0, 200)]);
    log('L6', [mine, await other, (await all()).map((r) => r.status), told.length]);
  }, 60_000);

  it('L7 a client moves to another coach at the same moment', async () => {
    for (let i = 0; i < 25; i++) {
      await wipe();
      const ids = await row(8);
      const life = (b as unknown as { lifecycle: { cancelLeftByMove: (tx: unknown, c: string[], f: string) => Promise<unknown[]> } }).lifecycle;
      const got = await Promise.all([
        code(a.cancelSession(coach, ids[1], FF)),
        two.$transaction(async (tx) => (await life.cancelLeftByMove(tx, [jordan], sam)).length).then(String, (e: Err) => String(e.message).slice(-90)),
      ]);
      const rows = await all();
      count('L7 cancel, left by the move', `${got.join(', ')} standing ${rows.filter((r) => r.status !== 'canceled').length} told ${told.length}`);
    }
  }, 120_000);

  it('L8 52 with the real audit log', async () => {
    const ids = await row(53, {}, 1);
    const t = Date.now();
    const got = await code(a.cancelSession(coach, ids[1], FF));
    log('L8', { got, ms: Date.now() - t, audits: (await audits()).length, told: told.length });
  }, 60_000);

  it('L9 held sessions of the row, from a session that has been', async () => {
    const ids = await row(6, {}, -20);
    const got = await code(a.cancelSession(coach, ids[0], FF));
    log('L9', { got, rows: (await all()).map((r) => [Math.round((r.start_at.getTime() - Date.now()) / 86_400_000), r.status]), told: told.map((t) => t.body) });
  });
});
