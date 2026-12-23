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

(DB_URL ? describe : describe.skip)('LO 1378 on main', () => {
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


  it('taken off by the new removal: by program, and day by day', async () => {
    clock('2026-09-29T17:00:00Z');
    const base8 = await master('K', 'Strength base', 8, [0, 2, 4]);
    const seen: Record<string, unknown> = {};
    for (const how of ['program', 'days'] as const) {
      clock('2026-09-29T17:00:00Z');
      const c = await client();
      await assign('K', base8, c, '2026-09-30');
      clock('2026-10-14T13:41:00Z');
      const [{ id: program_id }] = (await follows(c)).programs;
      const rows = await prisma.clientWorkoutAssignment.findMany({
        where: { client_id: c },
        orderBy: { scheduled_for: 'asc' },
      });
      await prisma.clientWorkoutAssignment.updateMany({
        where: { id: { in: rows.slice(0, 5).map((r) => r.id) } },
        data: { completed_at: new Date() },
      });
      const body = how === 'program' ? { program_id } : { workout_ids: rows.map((r) => r.id) };
      const out = await good('K', 'POST', `/coach/clients/${c}/planned-workouts/remove`, body);
      seen[how] = [out, (await follows(c)).programs.map((p: { week: number }) => p.week)];
      if (how === 'program') {
        // The phone finishes a day that was taken off: it counts, and the program does not come back.
        const last = rows[6];
        const res = await call(c, 'PATCH', `/assignments/${last.id}/complete`, { idempotency_key: randomUUID() });
        seen.finish = [res.status, (await follows(c)).programs.length];
      }
    }
    say('removal', seen);
    expect(seen.program).toEqual([{ removed: 19, kept: 5 }, []]);
  });

  it('a team move hands the client to the team coach: who set it, to that coach', async () => {
    clock('2026-09-29T17:00:00Z');
    id.S = await person('coach', 'Sam Seat', id.K);
    await prisma.teamSubCoachAssignment.create({
      data: { head_coach_id: id.K, sub_coach_id: id.S },
    });
    const c = await client();
    const base4 = await master('K', 'Base', 4, [0]);
    await assign('K', base4, c, '2026-09-30');
    await session('K', c, '2026-09-20T16:00:00Z');
    await prisma.user.update({ where: { id: c }, data: { coach_id: id.S } });
    clock('2026-10-14T13:41:00Z');
    const f = await follows(c, 'S');
    say('team move', [f.programs[0].set_by, f.last_session.with]);
    expect((await call('K', 'GET', `/coach/clients/${c}/follows`)).status).toBe(404);
  });

  it('a program of the own library: what its id opens', async () => {
    clock('2026-09-29T17:00:00Z');
    const c = await client();
    await assign('K', await master('K', 'Base', 4, [0]), c, '2026-09-30');
    clock('2026-10-14T13:41:00Z');
    const [p] = (await follows(c)).programs;
    say('own copy by id', (await call('K', 'GET', `/v1/coach/programs/${p.id}`)).status);
    const days = await call('K', 'GET', `/coach/clients/${c}/plan-days?week=2026-10-14`);
    say('plan days', [days.status, days.text.slice(0, 900)]);
  });
});
