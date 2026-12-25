// scratch, never committed: the month on a real Postgres with every migration: same sessions as the weeks, time and size
import { randomUUID } from 'crypto';
import { gzipSync } from 'zlib';
import { AuditService } from '../../src/audit/audit.service';
import { PrismaService } from '../../src/prisma.service';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import type { ActorContext } from '../../src/scheduling/scheduling.types';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
const MIN = 60_000;
const DAY = 1440 * MIN;
const say = (s: string) => process.stdout.write(`MONTHLIVE ${s}\n`);

(DB_URL ? describe : describe.skip)('scratch: the month live', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=10') } },
  });
  const svc = new SchedulingService(prisma, stub<AuditService>({ write: async () => undefined }));
  const SAM = randomUUID();
  const LEE = randomUUID();
  const clients = Array.from({ length: 45 }, () => randomUUID());
  const jordan = randomUUID();
  const kinds = [randomUUID(), randomUUID()];
  const actor = (id: string): ActorContext => ({ id, role: 'coach', email: null, coach_id: null });
  // January 2027 in Los Angeles, whole weeks from Monday.
  const from = new Date('2026-12-28T08:00:00.000Z');
  const to = new Date('2027-02-01T08:00:00.000Z');
  const range = (a: Date, b: Date) => ({ from: a.toISOString(), to: b.toISOString() });
  const session = (i: number, start: Date, more: Record<string, unknown> = {}) => ({
    coach_id: SAM,
    client_id: clients[i % 45],
    session_type_id: kinds[i % 2],
    title: 'Session',
    status: 'scheduled' as const,
    start_at: start,
    end_at: new Date(+start + 45 * MIN),
    video_url: i % 3 ? 'https://example.com/room' : null,
    coach_notes_md: 'n'.repeat(400),
    client_recap_md: 'r'.repeat(400),
    series_id: i % 4 ? null : 'row',
    ...more,
  });
  const time = async (n: number, f: () => Promise<unknown>) => {
    await f();
    const ms: number[] = [];
    for (let i = 0; i < n; i++) {
      const t = process.hrtime.bigint();
      await f();
      ms.push(Number(process.hrtime.bigint() - t) / 1e6);
    }
    ms.sort((a, b) => a - b);
    return `median ${ms[Math.floor(n / 2)].toFixed(1)} ms, worst ${ms[n - 1].toFixed(1)} ms`;
  };
  const weekIds = async () => {
    const seen = new Set<string>();
    let bytes = 0;
    for (let w = 0; w < 5; w++) {
      const a = new Date(+from + w * 7 * DAY);
      const week = await svc.getMyCalendar(actor(SAM), range(a, new Date(+a + 7 * DAY)));
      bytes += Buffer.byteLength(JSON.stringify(week));
      for (const s of week.sessions) seen.add(s.id);
    }
    return { ids: [...seen], bytes };
  };

  beforeAll(async () => {
    const person = (id: string, name: string, role: 'coach' | 'student', coach_id: string | null) => ({
      id, supabase_id: randomUUID(), email: `${id}@example.test`, name, role, coach_id,
    });
    await prisma.user.createMany({ data: [person(SAM, 'Sam', 'coach', null), person(LEE, 'Lee', 'coach', null)] });
    await prisma.user.createMany({
      data: [
        ...clients.map((id, i) => person(id, `Client Number ${i + 1}`, 'student', SAM)),
        person(jordan, 'Jordan', 'student', LEE),
      ],
    });
    await prisma.sessionType.createMany({
      data: kinds.map((id, i) => ({ id, coach_id: SAM, name: ['Strength session', 'Check-in call'][i], duration_minutes: 45, auto_approve: false })),
    });
    await prisma.coachAvailability.createMany({
      data: [1, 2, 3, 4, 5].map((day_of_week) => ({ coach_id: SAM, day_of_week, start_minute: 540, end_minute: 1080 })),
    });
    const date = (d: string) => new Date(`${d}T00:00:00.000Z`);
    await prisma.coachAvailabilityOverride.createMany({
      data: [
        { coach_id: SAM, date: date('2027-01-18'), kind: 'holiday', note: 'Skiing' },
        { coach_id: SAM, date: date('2027-01-19'), kind: 'block', start_minute: 0, end_minute: 1440, note: 'Dentist' },
        { coach_id: SAM, date: date('2027-01-20'), kind: 'block', start_minute: 540, end_minute: 600, note: 'Errand' },
        { coach_id: SAM, date: date('2026-12-27'), kind: 'holiday', note: 'The day before' },
        { coach_id: SAM, date: date('2027-02-01'), kind: 'holiday', note: 'The day after' },
        { coach_id: LEE, date: date('2027-01-21'), kind: 'holiday', note: 'Of another coach' },
      ],
    });
    // 180 in the grid, four hours apart, and 4,000 of the past.
    await prisma.coachingSession.createMany({
      data: Array.from({ length: 180 }, (_, i) => session(i, new Date(+from + i * 270 * MIN))),
    });
    await prisma.coachingSession.createMany({
      data: Array.from({ length: 4000 }, (_, i) =>
        session(i, new Date(+from - 40 * DAY - i * 240 * MIN), { status: 'completed' }),
      ),
    });
    await prisma.$executeRawUnsafe('ANALYZE "CoachingSession"');
  }, 120_000);

  afterAll(async () => {
    await prisma.coachingSession.deleteMany({ where: { coach_id: { in: [SAM, LEE] } } });
    await prisma.sessionType.deleteMany({ where: { coach_id: SAM } });
    await prisma.user.deleteMany({ where: { id: { in: [...clients, jordan] } } });
    await prisma.user.deleteMany({ where: { id: { in: [SAM, LEE] } } });
    await prisma.$disconnect();
  }, 120_000);

  it('180 sessions: the same as the weeks, the days off, time and size', async () => {
    const month = await svc.getMyMonth(actor(SAM), range(from, to));
    const weeks = await weekIds();
    expect(month.sessions).toHaveLength(180);
    expect(month.sessions.map((s) => s.id)).toEqual(weeks.ids);
    expect(month.days_off).toEqual([
      { date: '2027-01-18', note: 'Skiing' },
      { date: '2027-01-19', note: 'Dentist' },
    ]);
    expect(Object.keys(month.sessions[0]).sort()).toEqual(
      ['client_id', 'client_name', 'end_at', 'id', 'meeting_link_status', 'name', 'repeats', 'start_at', 'status'],
    );
    const body = JSON.stringify(month);
    say(`first session ${JSON.stringify(month.sessions[0])}`);
    say(`180 sessions: month ${Buffer.byteLength(body)} bytes (gzip ${gzipSync(body).length}), its five weeks ${weeks.bytes} bytes`);
    say(`month: ${await time(30, () => svc.getMyMonth(actor(SAM), range(from, to)))}`);
    say(`one week: ${await time(30, () => svc.getMyCalendar(actor(SAM), range(from, new Date(+from + 7 * DAY))))}`);
    say(`five weeks one after the other: ${await time(10, weekIds)}`);
  }, 120_000);

  it('who left, a lapsed request, and a request that waits', async () => {
    const at = new Date('2027-01-14T18:01:00.000Z');
    const rows = await Promise.all(
      [
        { client_id: jordan, status: 'completed' as const },
        { status: 'requested' as const, request_expires_at: new Date(Date.now() - DAY) },
      ].map((more, i) => prisma.coachingSession.create({ data: { ...session(i, at), ...more, start_at: new Date(+at + 0), end_at: new Date(+at + MIN) } }).catch((e) => e)),
    );
    const ids = rows.map((r) => r.id);
    const month = await svc.getMyMonth(actor(SAM), range(from, to));
    expect(month.sessions).toHaveLength(180);
    expect(month.sessions.some((s) => ids.includes(s.id))).toBe(false);
    expect((await weekIds()).ids).toEqual(month.sessions.map((s) => s.id));
    const lee = await svc.getMyMonth(actor(LEE), range(from, to));
    expect(lee.sessions).toEqual([]);
    expect(lee.days_off).toEqual([{ date: '2027-01-21', note: 'Of another coach' }]);
    say(`rows made: ${rows.map((r) => r.status ?? String(r)).join(', ')}`);
  }, 60_000);

  it('2,000 sessions are taken, 2,001 not', async () => {
    const at = new Date('2027-01-14T18:00:00.000Z');
    const have = 180;
    await prisma.coachingSession.createMany({
      data: Array.from({ length: 2000 - have }, (_, i) => session(i, at, { status: 'completed' })),
    });
    const full = await svc.getMyMonth(actor(SAM), range(from, to));
    const n = full.sessions.length;
    say(`${n} sessions: ${Buffer.byteLength(JSON.stringify(full))} bytes, ${await time(10, () => svc.getMyMonth(actor(SAM), range(from, to)))}`);
    expect(n).toBe(2000);
    await prisma.coachingSession.create({ data: session(1, at, { status: 'completed' }) });
    await expect(svc.getMyMonth(actor(SAM), range(from, to))).rejects.toMatchObject({
      response: { code: 'INVALID_TIME', message: 'Ask for at most six weeks at a time.' },
    });
  }, 120_000);
});
