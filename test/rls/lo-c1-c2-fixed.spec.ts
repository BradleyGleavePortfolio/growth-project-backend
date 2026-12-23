jest.mock('../../src/coach/client-follows.service', () => jest.requireActual('../../src/coach/client-follows.lofix'));
/** LO lens on 1378: four clients and five programs through the server's own writers, then the recap and its readers. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import type { Role, SessionStatus } from '@prisma/client';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { PrismaService } from '../../src/prisma.service';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { SchedulingSessionLifecycleService } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
jest.setTimeout(300_000);
const DAY = 86_400_000;
const HOUR = 3_600_000;
const LA = 'America/Los_Angeles';

(DB_URL ? describe : describe.skip)('LO 1378', () => {
  const log = [{ emit: 'event' as const, level: 'query' as const }];
  const prisma = new (PrismaService as unknown as new (o: object) => PrismaService)({
    datasources: { db: { url: DB_URL } },
    log,
  });
  const sql: string[] = [];
  (prisma as unknown as { $on: (e: string, f: (q: { query: string }) => void) => void }).$on(
    'query',
    (q) => void sql.push(q.query),
  );
  const say = (what: string, value: unknown) =>
    void process.stderr.write(`LO>> ${what}: ${JSON.stringify(value)}\n`);
  let app: INestApplication;
  let base = '';
  const id: Record<string, string> = {};
  const clock = (iso: string) => void jest.setSystemTime(new Date(iso));

  const call = async (who: string, method: string, path: string, body?: object) => {
    const headers = {
      'content-type': 'application/json',
      authorization: `Bearer ${id[who] ?? who}`,
      'idempotency-key': randomUUID(),
    };
    const res = await fetch(`${base}${path}`, { method, headers, body: body && JSON.stringify(body) });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text || 'null') };
  };
  const good = async (who: string, method: string, path: string, body?: object) => {
    const res = await call(who, method, path, body);
    expect([method, path, res.status < 300 ? 'ok' : res.text]).toEqual([method, path, 'ok']);
    return res.json;
  };
  const follows = (c: string, who = 'K') => good(who, 'GET', `/coach/clients/${c}/follows`);
  const past = (c: string, q = '', who = 'K') =>
    good(who, 'GET', `/coach/clients/${c}/sessions/past${q}`);
  const weeks = async (c: string, now: string) => {
    clock(now);
    const { today, programs } = await follows(c);
    return [today, ...programs.map((p: { week: number; weeks: number }) => `${p.week}/${p.weeks}`)].join(' ');
  };

  const person = async (role: Role, name: string, coach_id: string | null = null) => {
    const key = randomUUID();
    const email = `${key}@example.org`;
    await prisma.user.create({ data: { id: key, supabase_id: key, email, name, role, coach_id } });
    return key;
  };
  const client = async (coach = 'K', zone = LA) => {
    const user_id = await person('student', 'Some Client', id[coach]);
    await prisma.userProfile.create({ data: { user_id, date_of_birth: new Date('1990-01-01') } });
    await prisma.notificationPreferences.create({
      data: { user_id, timezone: zone, timezone_updated_at: new Date() },
    });
    return user_id;
  };
  const master = async (coach: string, name: string, n: number, days: number[]) => {
    const lib = app.get(ProgramLibraryService);
    const p = await lib.createProgram(
      id[coach],
      { name, weeks: n, days_per_week: days.length },
      randomUUID(),
    );
    for (let w = 0; w < n; w++)
      for (const d of days)
        await lib.setDay(id[coach], p.id, w, d, { source: 'blank', name: `W${w}D${d}` }, randomUUID());
    return p.id;
  };
  const assign = async (coach: string, program: string, c: string, start_date: string) => {
    const out = await app
      .get(ProgramLibraryService)
      .bulkAssign(id[coach], program, { client_ids: [c], start_date }, randomUUID());
    expect(out.results[0].status).toBe('assigned');
  };
  const meals = async (coach: string, name: string, n: number) => {
    const food = { calories_kcal: 400, protein_g: 20, carbs_g: 60, fats_g: 9 };
    const m = await good(coach, 'POST', '/coach/meal-templates', { name: 'Oats', ...food });
    const labels = ['breakfast', 'lunch', 'dinner', 'snack', 'snack'];
    const slots = labels.slice(0, n).map((slot_label) => ({ slot_label, meal_template_id: m.id }));
    return (await good(coach, 'POST', '/coach/daily-meal-plans', { name, slots })).id as string;
  };
  const session = async (
    coach: string,
    client_id: string,
    start: string,
    status: SessionStatus = 'completed',
    extra: object = {},
  ) => {
    const start_at = new Date(start);
    const times = { start_at, end_at: new Date(start_at.getTime() + HOUR) };
    return (
      await prisma.coachingSession.create({
        data: { coach_id: id[coach], client_id, status, title: 'Check-in', ...times, ...extra },
      })
    ).id;
  };

  beforeAll(async () => {
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    jest.useFakeTimers({
      now: new Date('2026-09-01T12:00:00Z'),
      doNotFake: [...timers, ...ticks, 'performance', 'hrtime'],
    });
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (sub: string) => ({ sub });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(JwksVerifierService)
      .useValue({ verify, verifyForDeletionReceipt: verify })
      .overrideGuard(ClientEntitlementGuard)
      .useValue({ canActivate: () => true })
      .compile();
    app = ref.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
    for (const [key, name] of Object.entries({ K: 'Kim Head', E: 'Elena Earlier' })) {
      id[key] = await person('coach', name);
      await prisma.coachProfile.create({
        data: { user_id: id[key], invite_code: `lo-${id[key]}`, timezone: LA },
      });
    }
  });
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    await app?.close();
    await prisma.$disconnect();
  });

  it('a session marked complete before its planned end, and its recap', async () => {
    clock('2026-10-14T13:41:00Z');
    const c = await client();
    await session('K', c, '2026-10-01T16:00:00Z', 'no_show');
    const s = await session('K', c, '2026-10-14T13:00:00Z', 'scheduled');
    await good('K', 'POST', `/scheduling/sessions/${s}/complete`, {});
    await good('K', 'PUT', `/scheduling/sessions/${s}/recap`, { recap: 'Done early.' });
    const [f, p] = [await follows(c), await past(c)];
    const own = await good(c, 'GET', '/scheduling/sessions?scope=upcoming');
    say('completed at 13:41, planned end 14:00', {
      last: f.last_session,
      next: f.next_session,
      past: p.sessions.map((x: { id: string }) => x.id === s),
      totals: p.totals,
      client: own.map((x: { status: string; client_recap_md: string }) => [x.status, x.client_recap_md]),
    });
    expect(p.sessions[0]?.id).toBe(s);
    expect(f.last_session?.status).toBe('completed');
    clock('2026-10-14T14:00:00Z');
    const later = await past(c);
    expect(later.sessions[0]).toMatchObject({ id: s, status: 'completed', recap: 'Done early.' });
  });

  it('a request the client took back before the coach answered', async () => {
    clock('2026-10-05T13:41:00Z');
    const c = await client();
    const s = await session('K', c, '2026-10-08T16:00:00Z', 'requested', {
      request_expires_at: new Date('2026-10-07T16:00:00Z'),
    });
    await good(c, 'POST', `/scheduling/sessions/${s}/cancel`, {});
    clock('2026-10-14T13:41:00Z');
    const [f, p] = [await follows(c), await past(c)];
    say('withdrawn request', { last: f.last_session, sessions: p.sessions, totals: p.totals });
    expect([f.last_session, p.totals.count]).toEqual([null, 0]);
    // A booking the coach held and the client cancelled stays, as the owner picked.
    await session('K', c, '2026-10-09T16:00:00Z', 'canceled');
    expect((await past(c)).totals.count).toBe(1);
  });
});
