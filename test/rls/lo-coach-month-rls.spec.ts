import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { gzipSync } from 'node:zlib';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { Role, SessionStatus } from '@prisma/client';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { PrismaService } from '../../src/prisma.service';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
jest.setTimeout(600_000);

const MIN = 60_000;
const DAY = 1440 * MIN;
const NOW = new Date('2027-01-13T17:00:00Z');
const FROM = new Date('2026-12-28T08:00:00Z'); // Monday 0:00 in Los Angeles
const TO = new Date('2027-02-01T08:00:00Z');
const q = (from: Date, to: Date) => ({ from: from.toISOString(), to: to.toISOString() });
const say: string[] = [];

(DB_URL ? describe : describe.skip)('LO live: the month on a real Postgres', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  } as never);
  const sql: Array<{ query: string; params: string }> = [];
  let app: INestApplication;
  let base = '';
  const id: Record<string, string> = {};
  const person = async (role: Role, name: string, coach_id: string | null = null, more: object = {}) => {
    const key = randomUUID();
    await prisma.user.create({
      data: { id: key, supabase_id: key, email: `${key}@example.org`, name, role, coach_id, ...more },
    });
    if (role === 'student') {
      await prisma.userProfile.create({ data: { user_id: key, date_of_birth: new Date('1990-01-01') } });
    }
    return key;
  };
  const row = (coach_id: string, client_id: string | null, start: Date, minutes: number, status: SessionStatus, more: object = {}) => ({
    id: randomUUID(), coach_id, client_id, title: 'Session', status,
    start_at: start, end_at: new Date(+start + minutes * MIN), ...more,
  });
  const get = async (who: string, path: string, method = 'GET') => {
    const headers: Record<string, string> = who === 'nobody' ? {} : { authorization: `Bearer ${id[who]}` };
    const res = await fetch(`${base}${path}`, { method, headers });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text || 'null') };
  };
  const url = (path: string, from = FROM, to = TO, more = '') =>
    `/scheduling/coach/calendar${path}?${new URLSearchParams(q(from, to))}${more}`;
  const med = (xs: number[]) => xs.sort((a, b) => a - b)[Math.floor(xs.length / 2)].toFixed(1);

  beforeAll(async () => {
    (prisma as unknown as { $on(e: string, f: (x: { query: string; params: string }) => void): void }).$on('query', (e) => sql.push(e));
    jest.useFakeTimers({
      now: NOW,
      doNotFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask', 'performance', 'hrtime'],
    });
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (sub: string) => ({ sub });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService).useValue(prisma)
      .overrideProvider(JwksVerifierService).useValue({ verify, verifyForDeletionReceipt: verify })
      .compile();
    app = ref.createNestApplication({ logger: false });
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));

    id.K = await person('coach', 'Kim');
    id.N = await person('coach', 'Noor');
    id.S = await person('coach', 'Sam Seat', id.K);
    id.B = await person('coach', 'Busy');
    id.O = await person('owner', 'Ola');
    id.HOLD = await person('coach', 'Hold', null, { deletion_scheduled_at: NOW });
    id.GONE = await person('coach', 'Gone', null, { deleted_at: NOW });
    for (const c of ['K', 'N', 'S', 'B']) {
      await prisma.coachProfile.create({ data: { user_id: id[c], invite_code: `lo-${id[c]}`, timezone: 'America/Los_Angeles' } });
    }
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: id.K, sub_coach_id: id.S } });
    const clients: string[] = [];
    for (let i = 0; i < 45; i++) clients.push(await person('student', `Client Number ${i}`, id.K));
    const busy: string[] = [];
    for (let i = 0; i < 45; i++) busy.push(await person('student', `Busy Client ${i}`, id.B));
    id.C = clients[0];
    id.LEFT = await person('student', 'Left', id.N);
    await prisma.subCoachAssignment.create({ data: { client_id: clients[1], head_coach_id: id.K, sub_coach_id: id.S } });
    const kinds = await Promise.all(['Strength session', 'Check-in call'].map((name) =>
      prisma.sessionType.create({ data: { coach_id: id.K, name, duration_minutes: 30 } })));

    // 180 sessions in the five weeks: 36 a week, 7.2 a working day, all statuses that show.
    const month = [];
    for (let i = 0; i < 180; i++) {
      const start = new Date(+FROM + Math.floor(i / 36) * 7 * DAY + (Math.floor(i / 7.2) % 5) * DAY + (7 + (i % 8)) * 60 * MIN);
      const status: SessionStatus = +start < +NOW ? (i % 9 ? 'completed' : 'no_show') : i % 7 ? 'scheduled' : 'requested';
      month.push(row(id.K, clients[i % 45], start, 45, status, {
        session_type_id: kinds[i % 2].id, series_id: i % 3 ? randomUUID() : null,
        coach_notes_md: 'SECRET '.repeat(40), client_recap_md: 'SECRET recap '.repeat(20), video_url: 'https://example.com/room/SECRET',
        request_expires_at: status === 'requested' ? new Date(+NOW + DAY) : null,
      }));
    }
    // Beside them: what must not show, and the edges.
    const odd = (h: number, minutes = 30) => [new Date(+FROM + h * 60 * MIN), minutes] as const;
    month.push(
      row(id.K, id.LEFT, ...odd(60), 'completed'),
      row(id.K, clients[2], ...odd(40.5), 'canceled'),
      row(id.K, clients[2], ...odd(41), 'declined'),
      row(id.K, clients[2], ...odd(41.5), 'expired'),
      row(id.K, clients[2], ...odd(24 * 25 + 1), 'requested', { request_expires_at: new Date(+NOW - 1) }),
      row(id.K, clients[2], ...odd(-0.5), 'completed'), // ends at from
      row(id.K, clients[2], new Date(+FROM - 15 * MIN), 30, 'completed'), // over from
      row(id.K, null, new Date(+FROM + 7 * DAY - 15 * MIN), 30, 'completed'), // over midnight and a week
      row(id.K, clients[2], new Date(+TO - 15 * MIN), 30, 'scheduled'), // over to
      row(id.K, clients[2], new Date(+TO + 15 * MIN), 30, 'scheduled'), // after to
      row(id.S, clients[1], ...odd(200), 'completed'),
      row(id.S, id.C, ...odd(210), 'completed'), // the head's client, not given to S
      row(id.N, id.LEFT, ...odd(200), 'completed'),
    );
    await prisma.coachingSession.createMany({ data: month });
    // Years of history of the same coach, and a crowd of other coaches in the same weeks.
    const many = [];
    for (let i = 0; i < 20_000; i++) many.push(row(id.K, clients[i % 45], new Date(+FROM - 2 * DAY - (i + 1) * 100 * MIN), 45, 'completed'));
    for (let i = 0; i < 20_000; i++) many.push(row(id.N, id.LEFT, new Date(+FROM + (i % 5000) * 10 * MIN), 45, 'completed'));
    for (let i = 0; i < 2000; i++) many.push(row(id.B, busy[i % 45], new Date(+FROM + 60 * MIN + i * 25 * MIN), 20, 'completed'));
    for (let i = 0; i < many.length; i += 5000) await prisma.coachingSession.createMany({ data: many.slice(i, i + 5000) });
    const day = (date: string) => new Date(`${date}T00:00:00Z`);
    await prisma.coachAvailabilityOverride.createMany({
      data: [
        ...['2027-01-18', '2027-01-19', '2027-01-20'].map((d) => ({ coach_id: id.K, date: day(d), kind: 'holiday', note: 'Skiing' })),
        { coach_id: id.K, date: day('2027-01-21'), kind: 'block', start_minute: 540, end_minute: 720, note: 'Dentist' },
        { coach_id: id.K, date: day('2027-01-22'), kind: 'extra', start_minute: 540, end_minute: 720 },
        { coach_id: id.K, date: day('2026-12-27'), kind: 'holiday', note: 'before' },
        { coach_id: id.K, date: day('2027-01-31'), kind: 'holiday' },
        { coach_id: id.K, date: day('2027-02-01'), kind: 'holiday', note: 'after' },
        { coach_id: id.N, date: day('2027-01-25'), kind: 'holiday', note: 'of Noor' },
      ],
    });
    await prisma.$executeRawUnsafe('ANALYZE "CoachingSession"');
  });
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    process.stdout.write(`\nLO-NUMBERS\n${say.join('\n')}\nLO-END\n`);
    await app?.close();
    await prisma.$disconnect();
  });

  it('over HTTP: the month names what its five weeks name, and no secret', async () => {
    const month = await get('K', url('/month'));
    expect(month.status).toBe(200);
    const weeks = new Map<string, unknown>();
    for (let w = 0; w < 5; w++) {
      const a = await get('K', url('', new Date(+FROM + w * 7 * DAY), new Date(+FROM + (w + 1) * 7 * DAY)));
      expect(a.status).toBe(200);
      for (const s of a.json.sessions) {
        weeks.set(s.id, {
          id: s.id, client_id: s.client_id, client_name: s.client_name, start_at: s.start_at, end_at: s.end_at, status: s.status,
          name: s.session_type?.name ?? s.title, meeting_link_status: s.meeting_link_status, repeats: s.repeats,
        });
      }
    }
    expect(month.json.sessions).toEqual([...weeks.values()]);
    expect(month.json.sessions).toHaveLength(183);
    expect(Object.keys(month.json).sort()).toEqual(['days_off', 'from', 'generated_at', 'sessions', 'timezone', 'to']);
    expect(month.text).not.toMatch(/SECRET|example\.|of Noor|Dentist/);
    expect(month.json.days_off).toEqual([
      { date: '2027-01-18', note: 'Skiing' }, { date: '2027-01-19', note: 'Skiing' }, { date: '2027-01-20', note: 'Skiing' },
      { date: '2027-01-31', note: null },
    ]);
  });

  it('who: the week and the month give the same refusal to everybody, and nothing in the query widens it', async () => {
    const lines: string[] = [];
    for (const who of ['O', 'C', 'HOLD', 'GONE', 'nobody']) {
      const [week, month] = [await get(who, url('', FROM, new Date(+FROM + 7 * DAY))), await get(who, url('/month'))];
      expect([who, month.status, month.json.message]).toEqual([who, week.status, week.json.message]);
      lines.push(`${who} ${month.status}`);
    }
    say.push(`refused: ${lines.join(', ')}`);
    expect(lines).toEqual(['O 403', expect.stringMatching(/^C 40[23]$/), 'HOLD 403', 'GONE 403', 'nobody 401']);
    const plain = (await get('K', url('/month'))).json;
    const more = `&coach_id=${id.N}&coachId=${id.N}&client_id=${id.C}&status=canceled&take=1&include_archived=true`;
    const asked = (await get('K', url('/month', FROM, TO, more))).json;
    expect(asked).toEqual(plain);
    const seat = (await get('S', url('/month'))).json;
    expect(seat.sessions.map((s: { client_id: string }) => s.client_id)).toHaveLength(1);
    expect(seat.days_off).toEqual([]);
    expect((await get('K', url('/month'), 'POST')).status).toBe(404);
    expect((await get('K', `${url('/month')}&from=2027-01-02T00:00:00Z`)).status).toBe(400);
  });

  it('strange years answer as the week does', async () => {
    for (const [from, to] of [['0001-01-01T00:00:00Z', '0001-01-05T00:00:00Z'], ['9999-12-25T00:00:00Z', '9999-12-31T23:59:59Z']]) {
      const [a, b] = [new Date(from), new Date(to)];
      const [week, month] = [await get('K', url('', a, b)), await get('K', url('/month', a, b))];
      say.push(`${from}: week ${week.status}, month ${month.status}`);
      expect(month.status).toBe(week.status);
    }
  });

  it('time, size, statements and the index', async () => {
    const svc = new SchedulingService(prisma, {} as never);
    const actor = (who: string) => ({ id: id[who], role: 'coach' as const, email: null, coach_id: null });
    for (const [who, count] of [['K', 183], ['B', 2000]] as const) {
      const times: number[] = [];
      let body = '';
      for (let i = 0; i < 25; i++) {
        const t = performance.now();
        body = JSON.stringify(await svc.getMyMonth(actor(who), q(FROM, TO)));
        times.push(performance.now() - t);
      }
      expect(JSON.parse(body).sessions).toHaveLength(count);
      say.push(`${who} ${count} sessions: ${body.length} bytes, gzip ${gzipSync(body).length}, middle ${med(times)} ms, slowest ${times[times.length - 1].toFixed(1)}`);
      sql.length = 0;
      await svc.getMyMonth(actor(who), q(FROM, TO));
      say.push(`${who} statements: ${sql.length}`);
      const main = sql.find((s) => /FROM "public"\."CoachingSession"/.test(s.query) && /ORDER BY/.test(s.query));
      if (!main) throw new Error(`no read of sessions among ${sql.map((s) => s.query.slice(0, 200)).join('\n')}`);
      const params = JSON.parse(main.params) as unknown[];
      const text = main.query.replace(/\$(\d+)/g, (_m, n) => `'${String(params[Number(n) - 1]).replace(/'/g, "''")}'`);
      const plan = await prisma.$queryRawUnsafe<Array<Record<string, string>>>(`EXPLAIN (ANALYZE, BUFFERS) ${text}`);
      const lines = plan.map((p) => Object.values(p)[0]);
      say.push(...lines.map((l) => `  ${l.slice(0, 260)}`));
      expect(lines.join('\n')).toMatch(/CoachingSession_coach_id_start_at_idx/);
    }
    // One more than 2,000 is a 400.
    await prisma.coachingSession.create({ data: row(id.B, null, new Date(+FROM + 30 * MIN), 20, 'completed') });
    const over = await get('B', url('/month'));
    expect([over.status, over.json.code, over.json.message]).toEqual([400, 'INVALID_TIME', 'Ask for at most six weeks at a time.']);
    const http: number[] = [];
    for (let i = 0; i < 15; i++) {
      const t = performance.now();
      await get('K', url('/month'));
      http.push(performance.now() - t);
    }
    say.push(`K over HTTP with every guard: middle ${med(http)} ms`);
  });
});
