/**
 * PLAN-DAYS-MOVE-BE: POST /coach/clients/:clientId/plan-days/move and POST .../plan-days on the replayed migration
 * chain: the real services and the routes as WorkoutBuilderModule registers them, over HTTP with the API's own checks of
 * the request and its own error answers; the login and the sender of notices are stand-ins. Races hold one transaction
 * open until the other one waits.
 * Fictional people: head coaches K and O, S and T of K's team (S seated for the client asked about), W, an owner. The
 * clock: Wednesday 2026-10-14 18:00 UTC; day(0) is that day, day(7) the Wednesday after it.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import type { ExecutionContext, INestApplication, Type } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { WorkoutBuilderModule } from '../../src/workout-builder/workout-builder.module';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('plan-days-move-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const NOW = '2026-10-14T18:00:00.000Z';
const day = (n: number) =>
  new Date(Date.parse('2026-10-14') + n * 86_400_000).toISOString().slice(0, 10);
const [SQUAT, FRONT, PUSH] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
const COUNT = { sets: 3, reps_or_duration_seconds: 10, unit: 'reps' as const };
const ADD = { exercise_external_id: PUSH, ...COUNT };
const exercise = (order: number, id: string, over: object = {}) => ({
  ...{ exercise_external_id: id, order, ...COUNT, rest_seconds: 90, ...over },
});
/** A weight with a note and a swap choice; a superset; a timed exercise. Number 3 is free. */
const DAY = [
  exercise(1, SQUAT, { weight_lbs: 22.0462, notes: 'Slow', alternative_external_ids: [PUSH] }),
  exercise(2, PUSH, { superset_group_id: 'g', weight_lbs: 0 }),
  exercise(4, FRONT, { superset_group_id: 'g' }),
  exercise(5, 'plank', { unit: 'seconds', reps_or_duration_seconds: 30 }),
];
const of = (d: any, field: string) => d.exercises.map((e: any) => e[field]);
const list = (d: any, over: any = {}): any[] =>
  of(d, 'order').map((from: number) => ({ from, ...over[from] }));

(DB_URL ? describe : describe.skip)('PLAN-DAYS-MOVE', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const log = [{ emit: 'event' as const, level: 'query' as const }];
  const prisma = new PrismaService({ datasources: { db: { url } }, log });
  let queries = 0;
  stub<any>(prisma).$on('query', () => (queries += 1));
  const scope = new SubCoachScopeService(prisma);
  const told = { createNotification: jest.fn(), sendPush: jest.fn() };
  const builder = new WorkoutBuilderService(prisma, undefined, scope, stub(told));
  const audit = new AuditService(prisma);
  const coaches = new CoachService(prisma, audit, new ConsentService(prisma, audit), scope);
  let app: INestApplication;

  const [K, O, S, T, W]: string[] = Array.from({ length: 5 }, () => randomUUID());
  const person = async (coach_id: string | null, id: string = randomUUID(), timezone?: string) => {
    const staff = [K, O, S, T].includes(id) ? ('coach' as const) : ('student' as const);
    const role = id === W ? ('owner' as const) : staff;
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    const zone = { user_id: id, timezone, timezone_updated_at: new Date() };
    if (timezone) await prisma.notificationPreferences.create({ data: zone });
    return id;
  };
  /** One workout given on these days (day(n), 12:00 UTC as a program is), each with its frozen copy: their ids. */
  const planned = async (client_id: string, on: number[], rows: any[] = DAY): Promise<string[]> => {
    const own = { coach_id: K, name: 'Full body A', type: 'strength' as const };
    const data = { ...own, exercises: { create: rows } };
    const { id: workout_plan_id } = await prisma.workoutPlan.create({ data });
    const days = on.map((n) => ({
      ...{ id: randomUUID(), workout_plan_id, client_id, assigned_by_coach_id: K },
      scheduled_for: `${day(n)}T12:00:00Z`,
    }));
    await prisma.clientWorkoutAssignment.createMany({ data: days });
    const copy = { plan_name: own.name, plan_type: own.type, exercises_json: rows };
    await prisma.clientWorkoutAssignmentSnapshot.createMany({
      data: days.map(({ id }) => ({
        ...{ ...copy, assignment_id: id, source_plan_id: workout_plan_id, source_version: 1 },
      })),
    });
    return days.map((d) => d.id);
  };
  const seat = (client_id: string) =>
    prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id } });
  const toCoach = (coach_id: string, id: string) =>
    prisma.user.update({ where: { id }, data: { coach_id } });
  const set = (id: string, data: object) =>
    prisma.clientWorkoutAssignment.update({ where: { id }, data });

  type Call = { who?: string; role?: string; key?: string };
  const call = async (method: string, at: string, sent?: object, as: Call = {}) => {
    const { who = K, role = who === W ? 'owner' : 'coach', key = randomUUID() } = as;
    const from = { authorization: `${who} ${role}`, 'x-forwarded-for': '203.0.113.7' };
    const headers = { ...from, 'content-type': 'application/json', 'idempotency-key': key };
    const body = sent && JSON.stringify(sent);
    const res = await fetch(`${await app.getUrl()}/coach/clients/${at}`, { method, headers, body });
    return { status: res.status, ...((await res.json()) as any) };
  };
  const week = (client: string, on: string) => call('GET', `${client}/plan-days?week=${on}`);
  /** A day as the coach reads it in the week it stands in. */
  const read = async (client: string, id: string) => {
    const { scheduled_for } = await prisma.clientWorkoutAssignment.findFirstOrThrow({
      where: { id },
    });
    const { days } = await week(client, scheduled_for.toISOString().slice(0, 10));
    return days.find((d: any) => d.id === id);
  };
  const move = (client: string, body: object, as?: Call) =>
    call('POST', `${client}/plan-days/move`, body, as);
  /** The day with this id from day(from) to day(to), and the others with it. */
  const shift = (c: string, id: string, from: number, to: number, also: string[] = [], as?: Call) =>
    move(c, { id, from: day(from), to: day(to), also }, as);
  const add = (client: string, body: object, as?: Call) =>
    call('POST', `${client}/plan-days`, body, as);
  const save = async (client: string, id: string, over: object, more: object = {}, as?: Call) => {
    const d = await read(client, id);
    const body = { version: d.version, exercises: list(d, over), ...more };
    return call('PUT', `${client}/plan-days/${id}`, body, as);
  };
  const undo = (client: string, change_id: string, ids: string[]) =>
    call('POST', `${client}/plan-days/undo`, { change_id, ids });
  const finish = (client: string, id: string, b = builder) =>
    b.completeAssignment(client, id, stub({ idempotency_key: randomUUID() }));
  /** The client logs a set of the exercise with this number, on the phone. */
  const trained = (client: string, plan_assignment_id: string, plan_order: number) => {
    const none: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
    const one = { exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1, plan_order };
    const exercises = [{ ...one, reps_per_set: [8], weight_per_set: [0], plan_assignment_id }];
    const data = { workout_name: 'Day', workout_type: 'strength', exercises };
    return new WorkoutService(prisma, none, none).createWorkout(client, stub(data));
  };

  const rowsOf = (client_id: string) =>
    prisma.clientWorkoutAssignment.findMany({
      where: { client_id },
      include: { snapshot: true },
      orderBy: { id: 'asc' },
    });
  /** The date each day stands on, by its id. */
  const dates = async (client: string) =>
    Object.fromEntries(
      (await rowsOf(client)).map((r) => [r.id, r.scheduled_for.toISOString().slice(0, 10)]),
    );
  const column = async (assignment_id: string) =>
    (await prisma.clientWorkoutAssignmentSnapshot.findFirstOrThrow({ where: { assignment_id } }))
      .coach_edits_json as any;
  const audited = (target_user_id: string) =>
    prisma.auditLog.findMany({
      where: { action: 'coach.plan_day_changed', target_user_id },
      orderBy: { created_at: 'asc' },
    });
  /** Nothing stored of the client's days, and no line of the audit log, changes while `work` runs. */
  const untouched = async <X>(client: string, work: () => Promise<X>) => {
    const stored = async () =>
      JSON.stringify([await rowsOf(client), (await audited(client)).length]);
    const before = await stored();
    const out = await work();
    expect(await stored()).toBe(before);
    return out;
  };
  /** Whether somebody waits for a lock now, within two seconds. */
  const waited = async () => {
    for (let i = 0; i < 80; i++) {
      const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (n > 0) return true;
      await new Promise((next) => setTimeout(next, 25));
    }
    return false;
  };
  /** Holds a request of the coach open just before its end, until what `other` starts waits for it. */
  const heldFirst = async (first: () => Promise<any>, other: () => Promise<any>) => {
    const real = audit.writeTx.bind(audit);
    let [reached, go] = [() => {}, () => {}];
    const inside = new Promise<void>((next) => (reached = next));
    const gate = new Promise<void>((next) => (go = next));
    jest.spyOn(audit, 'writeTx').mockImplementationOnce(async (...row) => {
      reached();
      await gate;
      await real(...row);
    });
    const one = first();
    await Promise.race([inside, one]);
    const two = other();
    const wait = await waited();
    go();
    return [wait, await one, await two];
  };

  beforeAll(async () => {
    const real = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'nextTick'];
    const clock = ['setImmediate', 'clearImmediate', 'queueMicrotask', 'performance', 'hrtime'];
    jest.useFakeTimers({ now: new Date(NOW), doNotFake: stub([...real, ...clock]) });
    for (const id of [K, O, W]) await person(null, id);
    for (const id of [S, T]) {
      await person(K, id);
      await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: id } });
    }
    const listed = (kind: string) =>
      (Reflect.getMetadata(kind, WorkoutBuilderModule) as Type[]).filter((c) =>
        c.name?.startsWith('PlanDays'),
      );
    const login = (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      const [id, role] = req.headers.authorization.split(' ');
      return (req.user = { id, role });
    };
    const module = await Test.createTestingModule({
      controllers: listed('controllers'),
      providers: [
        ...listed('providers'),
        { provide: PrismaService, useValue: prisma },
        { provide: WorkoutBuilderService, useValue: builder },
        { provide: AuditService, useValue: audit },
        { provide: NotificationsService, useValue: told },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .compile();
    app = module.createNestApplication({ logger: false });
    const strict = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(strict));
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
  });
  beforeEach(() => {
    for (const sent of Object.values(told)) sent.mockReset().mockResolvedValue(null);
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    jest.useRealTimers();
  });

  it('measure and coach', async () => {
    const out: string[] = [];
    for (const n of [1, 20, 200]) {
      for (let round = 0; round < 4; round++) {
        const A = await person(K);
        const [id, ...rest] = await planned(A, Array.from({ length: n }, (_, i) => i));
        await new Promise((next) => setTimeout(next, 200));
        queries = 0;
        const from = performance.now();
        const { moved } = await shift(A, id, 0, 7, rest);
        const ms = performance.now() - from;
        await new Promise((next) => setTimeout(next, 200));
        out.push(`MEASURE move days=${n} round=${round} moved=${moved.length} queries=${queries} ms=${ms.toFixed(1)}`);
      }
    }
    const P = await builder.createPlan(K, stub({ name: 'Push day', type: 'strength' }));
    await builder.setExercises(K, P.id, stub(DAY));
    for (let round = 0; round < 3; round++) {
      const A = await person(K);
      await new Promise((next) => setTimeout(next, 200));
      queries = 0;
      const from = performance.now();
      const { status } = await add(A, { workout_plan_id: P.id, day: day(1) });
      const ms = performance.now() - from;
      await new Promise((next) => setTimeout(next, 200));
      out.push(`MEASURE add round=${round} status=${status} queries=${queries} ms=${ms.toFixed(1)}`);
    }
    const A = await person(K);
    const on = [0, 1, 2, 3, 4, 5].flatMap((w) => [0, 2, 4].map((d) => -16 + 7 * w + d));
    const ids = await planned(A, on);
    for (const id of ids.slice(0, 3)) await set(id, { completed_at: new Date(NOW) });
    const table = async (what: string) => {
      const now = await dates(A);
      for (let w = -16; w < 42; w += 7) {
        const [monday, sunday] = [day(w), day(w + 6)];
        const { days } = await week(A, monday);
        out.push(`COACH ${what} ${monday} to ${sunday}: ${days.map((d: any) => `${d.day} ${d.state} no.${ids.indexOf(d.id) + 1}`).join(', ')}`);
      }
      return now;
    };
    await table('before');
    const moved = await shift(A, ids[3], -9, 5, ids.slice(4));
    out.push(`COACH answer ${moved.status} moved=${moved.moved.length} stayed=${moved.stayed.length}`);
    await table('after');
    process.stdout.write('\n' + out.join('\n') + '\n');
  }, 120000);
});
