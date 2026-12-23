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

  it('A: one on a library program and one meal plan', async () => {
    clock('2026-09-29T17:00:00Z');
    id.A = await client();
    id.base8 = await master('K', 'Strength base', 8, [0, 2, 4]);
    await assign('K', id.base8, id.A, '2026-09-30');
    const plan = await meals('K', 'Lean and steady, 2,100', 4);
    await good('K', 'POST', `/coach/daily-meal-plans/${plan}/assignments`, {
      client_id: id.A,
      starts_on: '2026-10-01',
    });
    // First day Wed 09-30. Week 3 = 10-14 (a workout day) to 10-20 (Tuesday, a rest day). Last day = 09-30 + 55 = 11-24.
    expect(await weeks(id.A, '2026-09-30T06:30:00Z')).toBe('2026-09-29');
    expect(await weeks(id.A, '2026-09-30T13:41:00Z')).toBe('2026-09-30 1/8');
    expect(await weeks(id.A, '2026-10-14T13:41:00Z')).toBe('2026-10-14 3/8');
    expect(await weeks(id.A, '2026-10-20T13:41:00Z')).toBe('2026-10-20 3/8');
    expect(await weeks(id.A, '2026-10-21T06:30:00Z')).toBe('2026-10-20 3/8'); // 23:30 at home
    expect(await weeks(id.A, '2026-10-21T07:30:00Z')).toBe('2026-10-21 4/8');
    expect(await weeks(id.A, '2026-11-24T13:41:00Z')).toBe('2026-11-24 8/8');
    expect(await weeks(id.A, '2026-11-25T13:41:00Z')).toBe('2026-11-25');
    clock('2026-10-14T13:41:00Z');
    const mine = await follows(id.A);
    say('A follows', mine);
    expect(mine.meal_plans).toEqual([
      { id: plan, name: 'Lean and steady, 2,100', meals: 4, set_by: 'you', mine: true },
    ]);
    const theirs = await good('A', 'GET', '/me/meal-plan/today?date=2026-10-14');
    const text = JSON.stringify(theirs);
    say('A own meal plan keys', Object.keys(theirs));
    expect(text).toContain(plan);
    // The coach ends the plan: gone the day after its last day.
    const [a] = await good('K', 'GET', `/coach/daily-meal-plans/${plan}/assignments`);
    await good('K', 'POST', `/coach/daily-meal-plans/${plan}/assignments/${a.id}/end`, {
      ends_on: '2026-10-14',
    });
    expect((await follows(id.A)).meal_plans).toHaveLength(1);
    clock('2026-10-15T13:41:00Z');
    expect((await follows(id.A)).meal_plans).toEqual([]);
  });

  it('B: two programs at once, then one is taken off', async () => {
    clock('2026-09-29T17:00:00Z');
    id.B = await client();
    await assign('K', id.base8, id.B, '2026-09-30');
    const mob = await master('K', 'Mobility', 4, [1, 3]);
    await assign('K', mob, id.B, '2026-10-11');
    clock('2026-10-14T13:41:00Z');
    const { programs } = await follows(id.B);
    say('B programs', programs);
    expect(programs.map((p: { name: string; week: number }) => `${p.name} ${p.week}`)).toEqual([
      'Mobility 1',
      'Strength base 3',
    ]);
    // A day finished stays; the program goes off the page with the removal.
    const first = await prisma.clientWorkoutAssignment.findFirstOrThrow({
      where: { client_id: id.B, workout_plan: { program_id: programs[1].id } },
      orderBy: { scheduled_for: 'asc' },
    });
    await prisma.clientWorkoutAssignment.update({
      where: { id: first.id },
      data: { completed_at: new Date() },
    });
    await app.get(ProgramLibraryService).unassignClient(id.K, id.base8, id.B);
    expect((await follows(id.B)).programs.map((p: { name: string }) => p.name)).toEqual(['Mobility']);
  });

  it('C: came from another coach with a program, a meal plan and past sessions', async () => {
    clock('2026-09-01T12:00:00Z');
    id.C = await client('E');
    const prog = await master('E', 'Fat loss', 6, [0, 3]);
    await assign('E', prog, id.C, '2026-09-21');
    const plan = await meals('E', 'High protein', 5);
    await good('E', 'POST', `/coach/daily-meal-plans/${plan}/assignments`, {
      client_id: id.C,
      starts_on: '2026-09-21',
    });
    const words = { title: 'Call with Elena', coach_notes_md: 'Secret', video_url: 'https://e.example.org' };
    const held = await session('E', id.C, '2026-09-08T16:00:00Z', 'completed', words);
    await good('E', 'PUT', `/scheduling/sessions/${held}/recap`, { recap: 'Protein up to 150 g.' });
    await session('E', id.C, '2026-09-20T16:00:00Z', 'no_show', words);
    const ahead = await session('E', id.C, '2026-10-05T16:00:00Z', 'scheduled', words);
    // The move, as the team service writes it.
    clock('2026-10-01T12:00:00Z');
    await prisma.$transaction(async (tx) => {
      await app.get(SchedulingSessionLifecycleService).cancelLeftByMove(tx, [id.C], id.E);
      await tx.user.update({ where: { id: id.C }, data: { coach_id: id.K } });
    });
    // The earlier coach changes the plan and the library program afterwards.
    await good('E', 'PATCH', `/coach/daily-meal-plans/${plan}`, { name: 'Changed later', slots: [] });
    await session('K', id.C, '2026-10-08T16:00:00Z', 'completed', { client_recap_md: 'Kept the split.' });
    const next = await session('K', id.C, '2026-10-16T01:00:00Z', 'scheduled', { title: 'Video check-in' });
    clock('2026-10-14T13:41:00Z');
    const f = await follows(id.C);
    const p = await past(id.C);
    say('C follows', f);
    say('C past', p);
    // 09-21 + 23 days = 10-14: week 4 of 6.
    expect(f.programs.map((x: object) => ({ ...x, id: 0 }))).toEqual([
      { id: 0, name: 'Fat loss', week: 4, weeks: 6, set_by: 'earlier' },
    ]);
    expect(f.meal_plans.map((x: object) => ({ ...x, id: 0 }))).toEqual([
      { id: 0, name: 'High protein', meals: 5, set_by: 'earlier', mine: false },
    ]);
    expect(f.last_session).toEqual({ start_at: '2026-10-08T16:00:00.000Z', status: 'completed', with: 'you' });
    expect(f.next_session).toMatchObject({ id: next, title: 'Video check-in', status: 'scheduled' });
    expect(p.sessions.map((s: { with: string; status: string; recap: string | null }) => [s.status, s.with, s.recap])).toEqual([
      ['completed', 'you', 'Kept the split.'],
      ['no_show', 'earlier', null],
      ['completed', 'earlier', 'Protein up to 150 g.'],
    ]);
    expect(p.totals).toEqual({ count: 3, first_at: '2026-09-08T16:00:00.000Z', with_you: 1 });
    const text = JSON.stringify([f, p]);
    for (const w of [id.E, 'Elena', 'Secret', 'example.org', 'Call with', ahead, 'Changed later'])
      expect([w, text.includes(w)]).toEqual([w, false]);
    // The ids in the answers open nothing of the earlier coach.
    const opens = [
      await call('K', 'GET', `/scheduling/sessions/${held}`),
      await call('K', 'PUT', `/scheduling/sessions/${held}/recap`, { recap: 'mine now' }),
      await call('K', 'GET', `/coach/daily-meal-plans/${f.meal_plans[0].id}`),
      await call('K', 'GET', `/v1/coach/programs/${f.programs[0].id}`),
    ];
    say('C ids opened by the new coach', opens.map((r) => r.status));
    for (const r of opens) expect(r.status).toBeGreaterThanOrEqual(400);
    // The client's own list in Calendar: the same past sessions and the one the move cancelled.
    const own = await good('C', 'GET', '/scheduling/sessions?scope=past');
    const mine = p.sessions.map((s: { id: string }) => s.id);
    expect(own.map((s: { id: string }) => s.id).filter((x: string) => x !== ahead)).toEqual(mine);
    const meal = JSON.stringify(await good('C', 'GET', '/me/meal-plan/today?date=2026-10-14'));
    expect(meal).toContain(f.meal_plans[0].id);
  });

  it('D: a brand new client; a next session with another client is not theirs', async () => {
    clock('2026-10-14T13:41:00Z');
    id.D = await client();
    const other = await client();
    await session('K', other, '2026-10-14T18:00:00Z', 'scheduled');
    await session('K', other, '2026-10-13T18:00:00Z', 'completed');
    expect(await follows(id.D)).toEqual({
      today: '2026-10-14',
      programs: [],
      meal_plans: [],
      last_session: null,
      next_session: null,
    });
    expect(await past(id.D)).toEqual({
      sessions: [],
      more: false,
      totals: { count: 0, first_at: null, with_you: 0 },
    });
  });

  it('five programs by hand', async () => {
    clock('2026-09-15T17:00:00Z');
    const got: Record<string, string[]> = {};
    // 1. Library, Wed 09-30, 8 weeks: see A. Here Thursday 09-17, 4 weeks: last day 10-14 (17 + 27).
    const four = await master('K', 'Four weeks', 4, [0, 1]);
    const one = await client();
    await assign('K', four, one, '2026-09-17');
    got.ends = [await weeks(one, '2026-10-14T13:41:00Z'), await weeks(one, '2026-10-15T13:41:00Z')];
    // 2. A package bought 10-07 19:15 in Los Angeles (10-08 02:15Z).
    const two = await client();
    await app.get(ProgramDeliveryService).deliver({
      ...{ masterProgramId: id.base8, tenantCoachId: id.K, actingUserId: id.K, authorKind: 'coach' },
      ...{ clientId: two, startAt: new Date('2026-10-08T02:15:33Z'), deliveryKey: randomUUID() },
      source: 'package',
    });
    got.package = [
      await weeks(two, '2026-10-08T03:00:00Z'), // the evening it was bought
      await weeks(two, '2026-10-14T06:30:00Z'), // still 10-13: day 7 of week 1
      await weeks(two, '2026-10-14T13:41:00Z'),
      await weeks(two, '2026-11-04T18:00:00Z'), // 28 days on, after the clocks went back: week 5
    ];
    // 3. Sign-up: a copy without a client on it, planned as a plain date.
    const three = await client();
    clock('2026-10-12T17:00:00Z');
    await assign('K', four, three, '2026-10-12');
    const copy = await prisma.workoutProgram.findFirstOrThrow({ where: { client_id: three } });
    await prisma.clientWorkoutAssignment.deleteMany({ where: { client_id: three } });
    await prisma.workoutProgram.update({ where: { id: copy.id }, data: { client_id: null } });
    await prisma.$transaction((tx) =>
      app.get(WorkoutBuilderService).writeProgramAssignmentsInTx(tx, id.K, copy.id, three, '2026-10-12'),
    );
    got.signUp = [
      await weeks(three, '2026-10-12T06:30:00Z'), // 10-11 at home
      await weeks(three, '2026-10-12T17:00:00Z'),
      await weeks(three, '2026-10-18T17:00:00Z'),
      await weeks(three, '2026-10-19T17:00:00Z'),
    ];
    // 4. Moved days: the client moves 10-14 to 10-17 and 10-16 to 10-21, a plain date, by the phone's own route.
    clock('2026-09-29T17:00:00Z');
    const mover = await client();
    await assign('K', id.base8, mover, '2026-09-30');
    clock('2026-10-14T13:41:00Z');
    const rows = await prisma.clientWorkoutAssignment.findMany({
      where: { client_id: mover, scheduled_for: { gte: new Date('2026-10-14'), lt: new Date('2026-10-17') } },
      orderBy: { scheduled_for: 'asc' },
    });
    expect(rows).toHaveLength(2);
    await good(mover, 'PATCH', `/assignments/${rows[0].id}`, { scheduled_for: '2026-10-17' });
    await good(mover, 'PATCH', `/assignments/${rows[1].id}`, { scheduled_for: '2026-10-21' });
    got.moved = [
      await weeks(mover, '2026-10-14T13:41:00Z'),
      await weeks(mover, '2026-10-20T13:41:00Z'),
      await weeks(mover, '2026-10-21T13:41:00Z'),
    ];
    // 5. A full year from 2026-01-05 (Monday): last day 2027-01-03.
    clock('2026-01-04T17:00:00Z');
    const year = await prisma.workoutProgram.findUniqueOrThrow({ where: { id: four } });
    const long = randomUUID();
    await prisma.workoutProgram.create({
      data: {
        ...{ id: long, coach_id: id.K, owner_user_id: id.K, name: year.name },
        ...{ weeks: 52, days_per_week: 1, is_template: false },
      },
    });
    const five = await client();
    for (const w of [0, 25, 51]) {
      const plan = await prisma.workoutPlan.create({
        data: {
          ...{ coach_id: id.K, name: 'Day', type: 'strength', program_id: long },
          ...{ week_index: w, day_index: 0 },
        },
      });
      await prisma.clientWorkoutAssignment.create({
        data: {
          ...{ workout_plan_id: plan.id, client_id: five, assigned_by_coach_id: id.K },
          scheduled_for: new Date(Date.parse('2026-01-05T12:00:00Z') + w * 7 * DAY),
        },
      });
    }
    got.year = [
      await weeks(five, '2026-01-05T18:00:00Z'),
      await weeks(five, '2027-01-03T18:00:00Z'),
      await weeks(five, '2027-01-04T18:00:00Z'),
    ];
    say('five programs', got);
    expect(got).toEqual({
      ends: ['2026-10-14 4/4', '2026-10-15'],
      package: ['2026-10-07 1/8', '2026-10-13 1/8', '2026-10-14 2/8', '2026-11-04 5/8'],
      signUp: ['2026-10-11', '2026-10-12 1/4', '2026-10-18 1/4', '2026-10-19 2/4'],
      moved: ['2026-10-14 3/8', '2026-10-20 3/8', '2026-10-21 4/8'],
      year: ['2026-01-05 1/52', '2027-01-03 52/52', '2027-01-04'],
    });
  });

  it('the recap: written, read by the client and in Roman, changed, taken away', async () => {
    clock('2026-10-14T13:41:00Z');
    const c = await client();
    const s = await session('K', c, '2026-10-12T16:00:00Z', 'completed', { coach_notes_md: 'Private.' });
    const long = `Good depth today. ${'Slow the last two sets. '.repeat(30)}`.trim();
    const ok = jest.spyOn(app.get(AiEgressService), 'coachConsented');
    const roman = async (allowed: boolean) => {
      ok.mockResolvedValue(allowed);
      const page = await app.get(RomanTimelineReader).read(c, {
        from: new Date('2026-10-01T00:00:00Z'),
        to: new Date('2026-10-14T00:00:00Z'),
        kinds: ['booking'],
      });
      return page.events[0];
    };
    const see = async () => {
      const [mine] = await good(c, 'GET', '/scheduling/sessions?scope=past');
      const one = await good(c, 'GET', `/scheduling/sessions/${s}`);
      const coach = (await past(c)).sessions[0].recap;
      expect([mine.coach_notes_md, one.coach_notes_md]).toEqual([null, null]);
      return [mine.client_recap_md, one.client_recap_md, coach];
    };
    await good('K', 'PUT', `/scheduling/sessions/${s}/recap`, { recap: long });
    expect(await see()).toEqual([long, long, long]);
    const [yes, no] = [await roman(true), await roman(false)];
    say('Roman with consent', yes);
    say('Roman without', no);
    expect(yes.text?.startsWith('Good depth today.')).toBe(true);
    expect(yes.text!.length).toBeLessThanOrEqual(601);
    expect(no.text).toBeUndefined();
    expect(JSON.stringify(yes)).not.toContain('Private.');
    await good('K', 'PUT', `/scheduling/sessions/${s}/recap`, { recap: 'Shorter.\n\nTwo lines.' });
    expect(await see()).toEqual(Array(3).fill('Shorter.\n\nTwo lines.'));
    say('Roman, two lines', (await roman(true)).text);
    await good('K', 'PUT', `/scheduling/sessions/${s}/recap`, { recap: null });
    expect(await see()).toEqual([null, null, null]);
    expect((await roman(true)).text).toBeUndefined();
    ok.mockRestore();
    const odd: Record<string, unknown> = {};
    for (const [name, recap] of Object.entries({
      emoji1000: '\u{1F4AA}'.repeat(1000),
      emoji1001: '\u{1F4AA}'.repeat(1001),
      zeroWidth: '\u200b',
      nul: 'a\u0000b',
      list: ['a'],
      object: { a: 1 },
    }))
      odd[name] = (await call('K', 'PUT', `/scheduling/sessions/${s}/recap`, { recap })).status;
    say('odd recaps', odd);
    expect((await prisma.coachingSession.findUniqueOrThrow({ where: { id: s } })).coach_notes_md).toBe('Private.');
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
  });

  it('60 sessions with three coaches cost what 4 cost', async () => {
    clock('2026-10-14T13:41:00Z');
    const count = async (n: number) => {
      const c = await client();
      for (let i = 0; i < n; i++)
        await session(
          i % 2 ? 'K' : 'E',
          c,
          new Date(Date.parse('2026-10-13T16:00:00Z') - i * DAY).toISOString(),
        );
      await past(c);
      const mark = sql.length;
      const p = await past(c, '?limit=50');
      const a = sql.length - mark;
      await follows(c);
      const b = sql.length - mark - a;
      return [p.sessions.length, a, b];
    };
    const [few, many] = [await count(4), await count(60)];
    say('rows, statements past, statements follows', [few, many]);
    expect(many.slice(1)).toEqual(few.slice(1));
  });
});
