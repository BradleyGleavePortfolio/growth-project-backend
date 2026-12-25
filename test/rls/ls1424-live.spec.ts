// LS lens, #1424: the month on a real Postgres. Throwaway, never merge.
import { randomUUID } from 'crypto';
import { gzipSync } from 'zlib';
import type { AuditService } from '../../src/audit/audit.service';
import { PrismaService } from '../../src/prisma.service';
import { SchedulingAccessService } from '../../src/scheduling/scheduling-access.service';
import { SchedulingCoachCalendarService as Head } from '../../src/scheduling/scheduling-coach-calendar.service';
import { SchedulingCoachCalendarService as Main } from '../../src/scheduling/ls1424-main-calendar.service';
import { SchedulingOpenSlotsService } from '../../src/scheduling/scheduling-open-slots.service';
import type { ActorContext } from '../../src/scheduling/scheduling.types';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl({ required: true });
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
void (null as AuditService | null);

type Q = { query: string; params: string };
const prisma = new PrismaService({
  datasources: { db: { url: DB_URL } },
  log: [{ emit: 'event', level: 'query' }],
} as never);
const log: Q[] = [];
(prisma as unknown as { $on: (e: 'query', f: (q: Q) => void) => void }).$on('query', (q) => {
  log.push({ query: q.query, params: q.params });
});

const [sam, lee] = [randomUUID(), randomUUID()];
const clients = Array.from({ length: 45 }, () => randomUUID());
const [left, delegated, nobodyNow] = [randomUUID(), randomUUID(), randomUUID()];
const [call, gone] = [randomUUID(), randomUUID()];
const actor = (id: string): ActorContext => ({ id, role: 'coach', email: null, coach_id: null });
const access = new SchedulingAccessService(prisma);
const slots = new SchedulingOpenSlotsService(prisma, access);
const head = new Head(prisma, access, slots);
const main = new Main(prisma, access, slots);
const iso = (d: Date | number) => new Date(d).toISOString();
const user = (id: string, name: string, coach_id: string | null) => ({
  id,
  supabase_id: id,
  email: `${id}@example.test`,
  name,
  role: (coach_id ? 'student' : 'coach') as 'student' | 'coach',
  coach_id,
});
const row = (start: number, more: Record<string, unknown> = {}, minutes = 30) => ({
  coach_id: sam,
  client_id: clients[0],
  session_type_id: call as string | null,
  status: 'completed' as const,
  title: 'Session',
  start_at: new Date(start),
  end_at: new Date(start + minutes * MINUTE),
  ...more,
});
/** January 2027 in New York as a grid from Monday to Monday. */
const FROM = Date.parse('2026-12-28T05:00:00Z');
const TO = FROM + 35 * DAY;
const grid = { from: iso(FROM), to: iso(TO) };
const plain = (v: unknown) => JSON.parse(JSON.stringify(v));
const ms = async (f: () => Promise<unknown>, n = 25) => {
  const t: number[] = [];
  for (let i = 0; i < n; i++) {
    const a = process.hrtime.bigint();
    await f();
    t.push(Number(process.hrtime.bigint() - a) / 1e6);
  }
  t.sort((a, b) => a - b);
  return `${t[n >> 1].toFixed(1)} ms, slowest ${t[n - 1].toFixed(1)}`;
};

beforeAll(async () => {
  await prisma.user.createMany({ data: [user(sam, 'Sam', null), user(lee, 'Lee', null)] });
  await prisma.user.createMany({
    data: [
      ...clients.map((id, i) => user(id, i === 7 ? '' : `Client ${i}`, sam)),
      user(left, 'Left', lee),
      user(delegated, 'Delegated', lee),
      { ...user(nobodyNow, 'Alone', sam), coach_id: null },
    ],
  });
  await prisma.coachProfile.createMany({
    data: [sam, lee].map((user_id) => ({ user_id, timezone: 'America/New_York', invite_code: user_id.slice(0, 8) })) as never,
  });
  await prisma.sessionType.createMany({
    data: [
      { id: call, coach_id: sam, name: 'Call', duration_minutes: 30 },
      { id: gone, coach_id: sam, name: 'Old kind', duration_minutes: 30, archived_at: new Date() },
    ] as never,
  });
}, 60000);
afterEach(async () => {
  await prisma.coachingSession.deleteMany({});
  await prisma.coachAvailabilityOverride.deleteMany({});
});
afterAll(() => prisma.$disconnect());

it('every kind of row: the month is its weeks, field for field, and the week is main word for word', async () => {
  const now = Date.now();
  // Times that are near now for the request clock; the grid is ten days before to 25 after.
  const from = Math.floor((now - 10 * DAY) / DAY) * DAY;
  const to = from + 35 * DAY;
  const at = (h: number) => from + h * HOUR;
  const seat = { sub_coach_id: sam, head_coach_id: lee };
  await prisma.teamSubCoachAssignment.create({ data: seat as never });
  await prisma.subCoachAssignment.create({ data: { ...seat, client_id: delegated } as never });
  const statuses = [
    ...['requested', 'scheduled', 'pending_provider', 'completed', 'no_show'],
    ...['canceled', 'declined', 'expired'],
  ];
  const data = [
    ...statuses.map((status, i) => row(at(5 + i * 26), { status, title: status })),
    row(at(300), { client_id: left, status: 'scheduled', title: 'left' }),
    row(at(302), { client_id: left, title: 'left done' }),
    row(at(304), { client_id: delegated, status: 'scheduled', session_type_id: null, title: 'team' }),
    row(at(306), { client_id: nobodyNow, title: 'alone' }),
    row(at(308), { client_id: null, title: 'nobody', session_type_id: null }),
    row(at(310), { client_id: clients[7], session_type_id: gone, series_id: 'S3RIES' }),
    row(at(400), { status: 'requested', request_expires_at: new Date(now - MINUTE), title: 'ran out' }),
    row(at(402), { status: 'requested', request_expires_at: new Date(now + HOUR), title: 'waits' }),
    row(at(404), { status: 'scheduled', video_url: 'https://example.com/L1NK', coach_notes_md: 'N0TES' }),
    row(at(168) - 10 * MINUTE, { status: 'scheduled', title: 'over a week' }, 20),
    row(from - 10 * MINUTE, { status: 'scheduled', title: 'over from' }, 20),
    row(from - 40 * MINUTE, { status: 'scheduled', title: 'ends at from' }, 30),
    row(to - 10 * MINUTE, { status: 'scheduled', title: 'over to' }, 20),
    row(to + 10 * MINUTE, { status: 'scheduled', title: 'after to' }, 20),
    row(at(500), { coach_id: lee, client_id: left, session_type_id: null, title: 'of Lee' }),
    row(at(501), { coach_id: lee, client_id: clients[1], session_type_id: null, title: 'of Lee 2' }),
  ];
  await prisma.coachingSession.createMany({ data: data as never });
  const month = plain(await head.getMyMonth(actor(sam), { from: iso(from), to: iso(to) }));
  const seen = new Map<string, unknown>();
  for (let w = 0; w < 5; w++) {
    const range = { from: iso(from + w * 7 * DAY), to: iso(from + (w + 1) * 7 * DAY) };
    const [a, b] = [
      plain(await head.getMyCalendar(actor(sam), range)),
      plain(await main.getMyCalendar(actor(sam), range)),
    ];
    expect({ ...a, generated_at: 0 }).toEqual({ ...b, generated_at: 0 });
    expect(Object.keys(a)).toEqual(Object.keys(b));
    for (const s of a.sessions)
      seen.set(s.id, {
        ...{ id: s.id, client_id: s.client_id, client_name: s.client_name },
        ...{ start_at: s.start_at, end_at: s.end_at, status: s.status },
        name: s.session_type?.name ?? s.title,
        meeting_link_status: s.meeting_link_status,
        repeats: s.repeats,
      });
  }
  expect(month.sessions).toEqual([...seen.values()]);
  expect(month.sessions).toHaveLength(5 + 3 + 1 + 1 + 1 + 1 + 1 - 0 - 0 + 0);
  expect(JSON.stringify(month)).not.toMatch(/Left|Lee|Alone|S3RIES|L1NK|N0TES|example/);
  const others = plain(await head.getMyMonth(actor(lee), { from: iso(from), to: iso(to) }));
  console.log('LS1424 lee', JSON.stringify(others.sessions.map((s: { client_name: string }) => s.client_name)));
  expect(others.sessions).toHaveLength(1);
  await expect(head.getMyMonth({ ...actor(sam), role: 'owner' }, grid)).rejects.toMatchObject({ status: 403 });
  await expect(head.getMyMonth({ ...actor(clients[0]), role: 'student' }, grid)).rejects.toMatchObject({ status: 403 });
  // A coach by the token who is none in the table any more.
  await expect(head.getMyMonth(actor(clients[0]), grid)).rejects.toMatchObject({ status: 404 });
}, 60000);

it('days off on a real date column, in zones on both sides of UTC, with a range that is not at midnight', async () => {
  const zones = ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'America/New_York', 'Asia/Kolkata'];
  const out: string[] = [];
  for (const timezone of zones) {
    await prisma.coachProfile.update({ where: { user_id: sam }, data: { timezone } as never });
    await prisma.coachAvailabilityOverride.deleteMany({});
    await prisma.coachAvailabilityOverride.createMany({
      data: Array.from({ length: 12 }, (_, i) => ({
        coach_id: i % 2 ? lee : sam,
        date: new Date(Date.parse('2027-01-01T00:00:00Z') + (i >> 1) * DAY),
        kind: 'holiday',
        note: i % 2 ? 'of Lee' : `d${(i >> 1) + 1}`,
      })) as never,
    });
    const key = (t: number) =>
      new Intl.DateTimeFormat('en-CA', { timeZone: timezone, year: 'numeric', month: '2-digit', day: '2-digit' }).format(t);
    for (let h = 0; h < 24; h += 3) {
      const from = Date.parse('2027-01-02T00:00:00Z') + h * HOUR;
      const to = from + 2 * DAY + 30 * MINUTE;
      const want: string[] = [];
      for (let t = from; t < to; t += MINUTE * 15) if (!want.includes(key(t))) want.push(key(t));
      if (!want.includes(key(to - 1))) want.push(key(to - 1));
      const m = await head.getMyMonth(actor(sam), { from: iso(from), to: iso(to) });
      expect([timezone, h, m.days_off.map((d) => d.date)]).toEqual([
        timezone,
        h,
        want.filter((d) => d <= '2027-01-06' && d >= '2027-01-01'),
      ]);
      expect(JSON.stringify(m)).not.toContain('Lee');
    }
    out.push(timezone);
  }
  await prisma.coachProfile.update({ where: { user_id: sam }, data: { timezone: 'America/New_York' } as never });
  console.log('LS1424 days off in', out.join(', '));
}, 60000);

it('180 and 2,000 sessions beside 20,000 others: statements, size, time, and the index', async () => {
  const old = Array.from({ length: 8000 }, (_, i) =>
    row(FROM - 30 * DAY - i * 2 * HOUR, { client_id: clients[i % 45] }),
  );
  const theirs = Array.from({ length: 12000 }, (_, i) =>
    row(TO + 200 * DAY - i * HOUR, { coach_id: lee, client_id: left, session_type_id: null }),
  );
  const ahead = Array.from({ length: 1000 }, (_, i) =>
    row(TO + DAY + i * 4 * HOUR, { client_id: clients[i % 45], status: 'scheduled' }),
  );
  for (const part of [old, theirs, ahead])
    for (let i = 0; i < part.length; i += 2000)
      await prisma.coachingSession.createMany({ data: part.slice(i, i + 2000) as never });
  await prisma.coachingSession.createMany({
    data: Array.from({ length: 180 }, (_, i) =>
      row(FROM + DAY + i * 4 * HOUR, {
        client_id: clients[i % 45],
        status: i % 3 ? 'scheduled' : 'completed',
        title: 'Strength session',
      }),
    ) as never,
  });
  await prisma.$executeRawUnsafe('ANALYZE "CoachingSession"');
  log.length = 0;
  const m = await head.getMyMonth(actor(sam), grid);
  expect(m.sessions).toHaveLength(180);
  const statements = log.length;
  const text = JSON.stringify(m);
  console.log(
    `LS1424 180 sessions: ${statements} statements, ${text.length} bytes, ${gzipSync(text).length} gzip, ${await ms(() => head.getMyMonth(actor(sam), grid))}`,
  );
  console.log(
    `LS1424 one week: ${await ms(() => head.getMyCalendar(actor(sam), { from: iso(FROM + 7 * DAY), to: iso(FROM + 14 * DAY) }))}`,
  );
  const q = log.find((x) => /FROM "public"\."CoachingSession"/.test(x.query) && /LIMIT/.test(x.query));
  expect(q).toBeDefined();
  if (!q) return;
  const values = q.params
    .slice(1, -1)
    .split(',')
    .map((v) => v.trim().replace(/^"|"$/g, '').replace(/ UTC$/, ''))
    .map((v) => (/^-?\d+$/.test(v) ? v : `'${v}'`));
  console.log('LS1424 params', values.length, values.slice(1).join(' ').slice(0, 900));
  const sql = q.query.replace(/\$(\d+)/g, (_, n) => values[Number(n) - 1]);
  const plan = await prisma.$queryRawUnsafe<{ 'QUERY PLAN': string }[]>(`EXPLAIN (ANALYZE, BUFFERS) ${sql}`);
  const lines = plan.map((p) => p['QUERY PLAN']);
  console.log(`LS1424 plan\n${lines.join('\n')}`);
  expect(lines.join('\n')).toMatch(/CoachingSession_coach_id_start_at_idx/);
  expect(lines.join('\n')).not.toMatch(/Seq Scan on "CoachingSession"/);

  await prisma.coachingSession.createMany({
    data: Array.from({ length: 1820 }, (_, i) =>
      row(FROM + 2 * DAY + i * 20 * MINUTE, { client_id: clients[i % 45] }, 20),
    ) as never,
  });
  log.length = 0;
  const big = await head.getMyMonth(actor(sam), grid);
  expect([big.sessions.length, log.length]).toEqual([2000, statements]);
  const bigText = JSON.stringify(big);
  console.log(
    `LS1424 2000 sessions: ${bigText.length} bytes, ${gzipSync(bigText).length} gzip, ${await ms(() => head.getMyMonth(actor(sam), grid), 10)}`,
  );
  await prisma.coachingSession.create({ data: row(FROM + 3 * DAY) as never });
  await expect(head.getMyMonth(actor(sam), grid)).rejects.toMatchObject({ status: 400 });
}, 110000);
