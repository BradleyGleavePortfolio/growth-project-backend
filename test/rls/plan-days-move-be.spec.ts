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

  describe('a day to another date', () => {
    const LEFT = { skipped_at: new Date(NOW) };
    it.each<[string, number, object, number, string]>([
      ['open, a day later', 0, {}, 1, 'all'],
      ['open, a day earlier', 2, {}, 1, 'all'],
      ['missed, to today', -2, {}, 0, 'all'],
      ['missed, a week on', -2, {}, 5, 'all'],
      ['left out, to another date', 1, LEFT, 3, 'all'],
      ['left out, back on its own date', 1, LEFT, 1, 'itself'],
      ['on that date already', 1, {}, 1, 'none'],
      ['finished', 0, { completed_at: new Date(NOW) }, 1, 'day_done'],
      ['finished, on its own date', 0, { completed_at: new Date(NOW) }, 0, 'day_done'],
      [
        'moved by the client meanwhile',
        0,
        { scheduled_for: `${day(3)}T00:00:00Z` },
        1,
        'day_changed',
      ],
    ])('%s: alone and with two later ones', async (_what, from, data, to, outcome) => {
      for (const more of [0, 2]) {
        const A = await person(K);
        const [id, ...rest] = await planned(A, [from, 7, 14]);
        await set(id, data);
        const also = rest.slice(0, more);
        const send = () => shift(A, id, from, to, also);
        const before = await dates(A);
        if (outcome.startsWith('day_')) {
          const out = await untouched(A, send);
          expect(out).toMatchObject({ status: 409, code: outcome });
          expect(out.message).toMatch(/^This .+\.$/);
          continue;
        }
        const which: Record<string, string[]> = { all: [id, ...also], itself: [id], none: [] };
        const goes = which[outcome];
        const out = await (outcome === 'none' ? untouched(A, send) : send());
        const now = (one: string) => day([from, 7, 14][[id, ...rest].indexOf(one)] + to - from);
        const moved = goes.map((one) => ({ id: one, day: now(one) }));
        const stayed = also.filter((one) => !goes.includes(one));
        expect(out).toEqual({ status: 200, moved, stayed });
        const after = Object.fromEntries(moved.map((d) => [d.id, d.day]));
        expect(await dates(A)).toEqual({ ...before, ...after });
        expect(await read(A, id)).toMatchObject({ day: day(to), state: 'open', can_change: true });
      }
      expect(told.createNotification).not.toHaveBeenCalled();
      expect(told.sendPush).not.toHaveBeenCalled();
    });

    it('of "also" only open days of this client go, each by as many days, none before today and none twice', async () => {
      const [A, B] = [await person(K), await person(K)];
      const on = [2, 1, 9, 30, 3, 4, 2, 100];
      const [id, ...rest] = await planned(A, on);
      const [early, next, far, done, left, twin, last] = rest;
      const [theirs] = await planned(B, [9]);
      await set(done, { completed_at: new Date() });
      await set(left, { skipped_at: new Date() });
      const nobody = randomUUID();
      const also = [theirs, last, id, done, next, early, nobody, left, far, twin];
      const other = await rowsOf(B);
      // Two days back, to today: what stands on tomorrow would be yesterday and stays.
      const out = await shift(A, id, 2, 0, also);
      const moved = [
        ...[{ id, day: day(0) }],
        ...[{ id: last, day: day(98) }],
        ...[{ id: next, day: day(7) }],
        ...[{ id: far, day: day(28) }],
        ...[{ id: twin, day: day(0) }], // two workouts on one day, as before
      ];
      expect(out).toEqual({ status: 200, moved, stayed: [theirs, done, early, nobody, left] });
      const want = { [done]: day(3), [left]: day(4), [early]: day(1) };
      for (const d of moved) want[d.id] = d.day;
      expect(await dates(A)).toEqual(want);
      expect((await rowsOf(A)).filter((r) => r.skipped_at).map((r) => r.id)).toEqual([left]);
      expect(await rowsOf(B)).toEqual(other);
      // No upper limit for them: the last one runs past the year.
      const year = await shift(A, id, 0, 365, [last]);
      expect(year.moved).toEqual([
        { id, day: '2027-10-14' },
        { id: last, day: day(98 + 365) },
      ]);
    });

    it('every day that went is marked as moved by the coach, each with its own dates; one that stayed is not', async () => {
      const A = await person(K);
      const [id, next, left] = await planned(A, [0, 7, 9]);
      await set(left, { skipped_at: new Date() });
      await shift(A, id, 0, 2, [next, left]);
      expect((await column(id)).moved).toMatchObject({ from: day(0), to: day(2), ids: [id, next] });
      expect((await column(next)).moved).toMatchObject({ from: day(7), to: day(9), ids: [next] });
      expect(await column(left)).toBeNull();
    });

    it('LS: the same tap again after the others moved by themselves; a day of the group then saved, undone and moved', async () => {
      const A = await person(K);
      const [id, next, far] = await planned(A, [0, 7, 14]);
      const as = { key: randomUUID() };
      await shift(A, id, 0, 2, [next, far], as);
      const once = await dates(A);
      const again = await untouched(A, () => shift(A, id, 0, 2, [next, far], as));
      expect(again.moved.length).toBe(3);
      expect(await dates(A)).toEqual(once);
      // The day that went along moves on its own, is changed, taken back and trained as any other.
      expect((await shift(A, next, 9, 10)).moved).toEqual([{ id: next, day: day(10) }]);
      const same = await untouched(A, () => shift(A, id, 0, 2, [next, far], as));
      expect(same.status).toBe(200);
      const saved = await save(A, next, { 1: { sets: 4 } });
      expect(saved.changed).toEqual([next]);
      expect((await column(next)).moved).toMatchObject({ from: day(9), to: day(10), ids: [next] });
      expect((await undo(A, saved.change_id, [next])).back).toEqual([next]);
      const mine: any = await builder.getMyAssignment(A, far);
      expect(mine.coach_changes ?? null).toBeNull();
      expect((await save(A, far, { 1: { sets: 5 } })).changed).toEqual([far]);
    });

    it('from today to the same date a year on, over a month, a clock change and a year; else 400', async () => {
      const A = await person(K);
      const [id] = await planned(A, [0]);
      let from = day(0);
      for (const to of ['2026-10-31', '2026-11-02', '2027-01-01', '2027-10-14', '2026-10-14']) {
        expect(await move(A, { id, from, to })).toMatchObject({
          status: 200,
          moved: [{ id, day: to }],
        });
        expect((await read(A, id)).day).toBe(to);
        from = to;
      }
      const wrong = [
        '2026-10-13',
        '2027-10-15',
        '2027-02-29',
        '2026-13-01',
        '2026-11-1',
        '',
        null,
        5,
      ];
      const sent = { id, from, to: day(1) };
      const bodies = [
        ...wrong.flatMap((date) => [
          { ...sent, to: date },
          ...(date === '2026-10-13' || date === '2027-10-15' ? [] : [{ ...sent, from: date }]),
        ]),
        { ...sent, to: `${day(1)}T00:00:00Z` },
        { ...sent, to: undefined },
        { ...sent, from: undefined },
        ...[undefined, null, 'made-up', 5].map((other) => ({ ...sent, id: other })),
        ...[null, 'x', ['made-up'], [5], [A, A]].map((also) => ({ ...sent, also })),
        { ...sent, also: Array.from({ length: 201 }, randomUUID) },
        { ...sent, note: 'x' },
      ];
      await untouched(A, async () => {
        for (const body of bodies) {
          expect([body, (await move(A, stub(body))).status]).toEqual([body, 400]);
        }
        expect((await move(A, sent, { key: 'made-up' })).status).toBe(400);
        expect((await move('made-up', sent)).status).toBe(400);
      });
      const also = Array.from({ length: 200 }, randomUUID);
      expect(await move(A, { ...sent, also })).toMatchObject({ status: 200, stayed: also });
    });

    it.each([
      ['Pacific/Honolulu', 0, 'T12'],
      ['America/Los_Angeles', 0, 'T12'],
      ['America/New_York', 0, 'T12'],
      ['Asia/Tokyo', 1, 'T12'],
      ['Pacific/Auckland', 1, 'T00'],
    ])(
      '%s: one day in the answer, both reads of the coach and on the phone',
      async (zone, now, at) => {
        const A = await person(K, randomUUID(), zone);
        const [first, later] = await planned(A, [now + 2, now + 9]);
        /** assignmentDay of the phone: an exact midnight UTC as written, else the client's local day. */
        const phone = (moment: string) =>
          moment.endsWith('T00:00:00.000Z')
            ? moment.slice(0, 10)
            : new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(new Date(moment));
        await set(first, { scheduled_for: `${day(now + 2)}T00:00:00Z` });
        await set(later, { scheduled_for: `${day(now + 9)}T00:00:00Z` });
        let from = now + 2;
        // Today and tomorrow, a Sunday and a Monday, behind the clock change of autumn and the one of spring.
        for (const to of [now, now + 1, 11, 12, 25, 173]) {
          const out = await shift(A, first, from, to, [later]);
          expect(out.moved).toEqual([
            { id: first, day: day(to) },
            { id: later, day: day(to + 7) },
          ]);
          const { items } = stub<any>(await builder.listMyAssignments(A));
          for (const { id, day: on } of out.moved) {
            const mine = items.find((a: any) => a.id === id).scheduled_for.toISOString();
            expect([phone(mine), mine.slice(10, 13)]).toEqual([on, at]);
            expect((await week(A, on)).days.map((d: any) => [d.id, d.day])).toContainEqual([
              id,
              on,
            ]);
            // The saved moment of that day lies in it for this client: noon UTC is the next day in Auckland.
            const then = new Date(`${on}${at}:00:00Z`);
            const strip = await coaches.getClientWeek(K, A, 'coach', {}, then);
            expect(strip.assignments.map((d) => [d.id, d.day])).toContainEqual([id, on]);
          }
          from = to;
        }
        const early = await untouched(A, () => shift(A, first, from, now - 1));
        expect(early.status).toBe(400); // yesterday there
      },
    );
  });

  describe('only the date changes', () => {
    it('the planned time, the exercises, the note, the marks and the version stay as they were', async () => {
      const A = await person(K);
      const [id, later] = await planned(A, [0, 7]);
      await set(id, { scheduled_time: '07:30' });
      await set(later, { scheduled_time: '18:00', client_note: 'From the plan' });
      const change = { also: [later], note: 'Easy' };
      expect((await save(A, id, { 1: { sets: 4 } }, change)).changed).toEqual([id, later]);
      const all = async () => {
        const rows = await rowsOf(A);
        const reads = [await read(A, id), await read(A, later)].map(({ day: _day, ...d }) => d);
        const mine = await Promise.all([id, later].map((d) => builder.getMyAssignment(A, d)));
        const marks = mine.map((d) => d.coach_changes);
        const kept = rows.map(({ scheduled_for: _at, snapshot, ...r }) => {
          const { moved: _moved, ...edits }: any = snapshot!.coach_edits_json;
          return { ...r, snapshot: { ...snapshot, coach_edits_json: edits } };
        });
        return { reads, marks, kept };
      };
      const before = await all();
      expect(before.marks).toMatchObject([{ note_by: K, rows: [{ order: 6 }] }, { rows: [{}] }]);
      const as = { key: randomUUID() };
      expect((await shift(A, id, 0, 2, [later], as)).moved.length).toBe(2);
      expect(await all()).toEqual(before);
      const own = { change_id: as.key, by: K, at: NOW, from: day(0), to: day(2) };
      expect((await column(id)).moved).toEqual({ ...own, ids: [id, later] });
      expect((await column(later)).moved).toEqual({
        ...own,
        ...{ from: day(7), to: day(9), ids: [later] },
      });
      // The client reads nothing of it.
      expect(JSON.stringify(await builder.listMyAssignments(A))).not.toMatch(/coach_edits|"moved"/);
    });

    it('changed and moved in any order, then taken back: the old exercises, on the new date', async () => {
      const A = await person(K);
      const plain = (d: any) => d.exercises.map(({ order: _order, ...row }: any) => row);
      for (const first of ['changed', 'moved']) {
        const [id, later] = await planned(A, [0, 7]);
        const before = plain(await read(A, id));
        const as = { key: randomUUID() };
        const over = { 1: { exercise_external_id: FRONT }, 4: { sets: 5 } };
        const change = () => save(A, id, over, { also: [later], note: 'Easy' });
        const go = () => shift(A, id, 0, 1, [later], as);
        const [one, two] = first === 'moved' ? [go, change] : [change, go];
        const outs = [await one(), await two()];
        const { change_id } = outs.find((o) => o.change_id);
        expect(await undo(A, change_id, [id, later])).toMatchObject({ back: [id, later] });
        for (const [d, on] of [
          [id, 1],
          [later, 8],
        ] as const) {
          const now = await read(A, d);
          expect([first, now.day, plain(now), now.note]).toEqual([first, day(on), before, null]);
          expect((await builder.getMyAssignment(A, d)).coach_changes).toBeNull();
        }
        // And the move still knows its key.
        const again = await untouched(A, go);
        expect(again.moved.map((d: any) => d.day)).toEqual([day(1), day(8)]);
      }
    });

    it('a day opened before the move is saved after it; a day whose only change is a move has no change', async () => {
      const A = await person(K);
      const [id, later] = await planned(A, [0, 7]);
      const { version } = await read(A, id);
      await shift(A, id, 0, 1);
      const body = { version, exercises: [{ from: 1, sets: 6 }, { from: 2 }], note: 'Easy' };
      const out = await call('PUT', `${A}/plan-days/${id}`, body);
      expect([out.status, out.day.day, of(out.day, 'was')]).toEqual([
        200,
        day(1),
        [{ sets: 3 }, null],
      ]);
      // The others of a save too: one that was moved takes the change of another day.
      await shift(A, later, 7, 8);
      const twice = await save(A, id, { 6: { sets: 9 } }, { also: [later] });
      expect(twice.changed).toEqual([id]); // that day has 3 sets, not 6
      const more = await save(A, id, { 9: { rest_seconds: 60 } }, { also: [later] });
      expect(more.changed).toEqual([id, later]);
      expect((await column(later)).moved).toMatchObject({ from: day(7), to: day(8) });
    });

    it('a day trained before the move reached the phone counts, on its new date, with the version that was trained', async () => {
      const A = await person(K);
      const [id] = await planned(A, [0]);
      await save(A, id, { 1: { sets: 4 } });
      const as = { key: randomUUID() };
      await shift(A, id, 0, 1, [], as);
      await trained(A, id, 1);
      await finish(A, id);
      const now = await read(A, id);
      expect(now).toMatchObject({ day: day(1), state: 'done', kept_earlier: true });
      expect(of(now, 'sets')).toEqual([3, 3, 3, 3]);
      expect((await untouched(A, () => shift(A, id, 0, 1, [], as))).moved).toEqual([
        { id, day: day(1) },
      ]);
    });

    it('a moved day that is taken off and finished all the same comes back whole, on its new date', async () => {
      const A = await person(K);
      const own = { coach_id: K, name: 'Base', owner_user_id: K, weeks: 1, days_per_week: 1 };
      const program = { ...own, is_template: false, client_id: A };
      const { id: program_id } = await prisma.workoutProgram.create({ data: program });
      const [id] = await planned(A, [0]);
      const plans = { where: { assignments: { some: { id } } }, data: { program_id } };
      await prisma.workoutPlan.updateMany(plans);
      await shift(A, id, 0, 1);
      const who = { actorId: K, tenantId: K, clientId: A };
      await prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [id] }));
      await finish(A, id);
      const now = await read(A, id);
      expect([now.day, now.state, of(now, 'notes')]).toEqual([
        day(1),
        'done',
        ['Slow', null, null, null],
      ]);
      expect(of(now, 'alternatives')).toEqual([1, 0, 0, 0]);
    });

    it('an old day without a copy gets one of what it shows; one with a damaged copy moves and stays as it is', async () => {
      const A = await person(K);
      const [old, later, broken] = await planned(A, [0, 7, 1]);
      const gone = { where: { assignment_id: { in: [old, later] } } };
      await prisma.clientWorkoutAssignmentSnapshot.deleteMany(gone);
      const { day: _day, ...before } = await read(A, old);
      const as = { key: randomUUID() };
      const out = await shift(A, old, 0, 2, [later], as);
      expect(out.moved.map((d: any) => d.day)).toEqual([day(2), day(9)]);
      expect(await read(A, old)).toEqual({ ...before, day: day(2) });
      expect((await column(old)).moved.change_id).toBe(as.key);
      expect(await prisma.clientWorkoutAssignmentSnapshot.count(gone)).toBe(1);
      const damaged = { next: 'x' };
      await prisma.clientWorkoutAssignmentSnapshot.update({
        where: { assignment_id: broken },
        data: { coach_edits_json: damaged },
      });
      expect((await shift(A, broken, 1, 2)).status).toBe(200);
      expect(await column(broken)).toMatchObject(damaged);
    });
  });

  describe('the same tap again, and two at once', () => {
    it('one key gives its answer with the days as they are now, whatever came after it; nothing moves again', async () => {
      const A = await person(K);
      const [id, one, two, done] = await planned(A, [0, 7, 14, 3]);
      await set(done, { completed_at: new Date() });
      const as = { key: randomUUID() };
      const send = () => shift(A, id, 0, 1, [one, done, two], as);
      const first = await send();
      const days = (...on: number[]) => [id, one, two].map((d, i) => ({ id: d, day: day(on[i]) }));
      expect(first).toEqual({ status: 200, moved: days(1, 8, 15), stayed: [done] });
      expect(await untouched(A, send)).toEqual(first);
      await builder.updateAssignment(A, one, stub({ scheduled_for: `${day(4)}T00:00:00Z` }));
      await finish(A, id);
      const now = { ...first, moved: days(1, 4, 15) };
      expect(await untouched(A, send)).toEqual(now);
      // Moved once more, and by another day: the first key still knows only its own.
      const next = { key: randomUUID() };
      const second = () => shift(A, two, 15, 20, [one], next);
      expect((await second()).moved.map((d: any) => d.day)).toEqual([day(20), day(9)]);
      expect(await untouched(A, send)).toEqual({ ...first, moved: days(1, 9, 20) });
      expect((await untouched(A, second)).moved.length).toBe(2);
      expect((await audited(A)).length).toBe(2);
    });

    it('two moves of one day after each other: the first key again is told that the day changed', async () => {
      const A = await person(K);
      const [id, later] = await planned(A, [0, 7]);
      const [one, two] = [{ key: randomUUID() }, { key: randomUUID() }];
      await shift(A, id, 0, 1, [later], one);
      const second = await shift(A, id, 1, 3, [later], two);
      expect(second.moved.map((d: any) => d.day)).toEqual([day(3), day(10)]);
      const late = await untouched(A, () => shift(A, id, 0, 1, [later], one));
      expect([late.status, late.code]).toEqual([409, 'day_changed']);
      expect(await untouched(A, () => shift(A, id, 1, 3, [later], two))).toEqual(second);
    });

    it('at once with one key: one move, one answer; with two keys: one move, one told; a failure writes nothing', async () => {
      const A = await person(K);
      const [id, later] = await planned(A, [0, 7]);
      const tap = (from: number, to: number, key = randomUUID()) => {
        return () => shift(A, id, from, to, [later], { key });
      };
      const same = tap(0, 1);
      const [wait, a, b] = await heldFirst(same, same);
      expect([wait, a.status, b]).toEqual([true, 200, a]);
      const [again, c, d] = await heldFirst(tap(1, 2), tap(1, 5));
      expect([again, c.status, d.status, d.code]).toEqual([true, 200, 409, 'day_changed']);
      expect((await audited(A)).length).toBe(2);
      const crashed = tap(2, 4);
      jest.spyOn(audit, 'writeTx').mockRejectedValueOnce(new Error('full'));
      expect((await untouched(A, crashed)).status).toBe(500);
      expect((await crashed()).moved.map((x: any) => x.day)).toEqual([day(4), day(11)]);
    });

    const others: Record<string, (b: WorkoutBuilderService, A: string, id: string) => any> = {
      finish: (b, A, id) => finish(A, id, b),
      skip: (b, A, id) => b.updateAssignment(A, id, { skip: true }),
      'move of the client': (b, A, id) =>
        b.updateAssignment(A, id, stub({ scheduled_for: `${day(2)}T00:00:00Z` })),
    };
    // 50 days in a row, moved a week on; the client or a coach takes one of them, on day 10, in the same moment.
    it.each<[string, [boolean, number | null, string?], [boolean, number | null, string?]]>([
      ['finish', [false, 10, 'done'], [true, 17, 'done']],
      ['skip', [false, 10, 'left_out'], [true, 17, 'left_out']],
      ['move of the client', [true, 9, 'open'], [true, 2, 'open']],
      ['save', [true, 17, 'open'], [true, 17, 'open']],
      ['removal', [false, null], [true, null]],
      ['second move in another order', [false, 10, 'open'], [true, 17, 'open']],
    ])(
      'a move over 50 days against a %s, in both orders: the second waits, nothing is lost or moved twice',
      async (name, first, second) => {
        for (const [order, want] of [
          ['theirs first', first],
          ['the move first', second],
        ] as const) {
          const A = await person(K);
          const ids = await planned(
            A,
            Array.from({ length: 50 }, (_, i) => i),
          );
          const [id, late] = [ids[0], ids[10]];
          const { version } = await read(A, late);
          const mine = () => shift(A, id, 0, 7, ids.slice(1));
          const exercises = list({ exercises: DAY }, { 1: { sets: 4 } });
          const requests: Record<string, () => Promise<any>> = {
            save: () => call('PUT', `${A}/plan-days/${late}`, { version, exercises }),
            // Of the same days, from the last to the first, by three days.
            'second move in another order': () =>
              shift(A, ids[49], 49, 52, [...ids].reverse().slice(1)),
          };
          const who = { actorId: K, tenantId: K, clientId: A };
          const inTx = (tx: any) =>
            name === 'removal'
              ? takeOffPlan(tx, who, { workoutIds: [late] })
              : others[name](new WorkoutBuilderService(tx), A, late);
          const theirs = requests[name] ?? (() => prisma.$transaction(inTx));
          let [wait, out]: any[] = [];
          if (order === 'the move first') [wait, out] = await heldFirst(mine, theirs);
          else if (requests[name]) [wait, , out] = await heldFirst(theirs, mine);
          else {
            let sent: Promise<any> | undefined;
            wait = await prisma.$transaction(async (tx) => {
              await inTx(tx);
              sent = mine();
              return waited();
            });
            out = await sent;
          }
          const [goes, on, state] = want;
          expect([order, wait]).toEqual([order, true]);
          const now = await dates(A);
          if (name.startsWith('second')) {
            // Both name every day: the one that came second is refused, and the days went once.
            const by = goes ? 7 : 3;
            expect(out).toMatchObject(
              goes ? { status: 200 } : { status: 409, code: 'day_changed' },
            );
            expect(ids.map((d) => now[d])).toEqual(ids.map((_, i) => day(i + by)));
            continue;
          }
          expect(out.stayed).toEqual(goes ? [] : [late]);
          expect(out.moved.length).toBe(goes ? 50 : 49);
          const wanted = ids.map((d, i) => (d === late ? on : i + 7));
          expect(ids.map((d) => now[d])).toEqual(
            wanted.map((n) => (n === null ? undefined : day(n))),
          );
          if (state) expect(await read(A, late)).toMatchObject({ state });
          if (name === 'save') expect(of(await read(A, late), 'sets')).toEqual([4, 3, 3, 3]);
        }
      },
    );

    it('a move costs as many queries for 24 days as for one', async () => {
      const counts: number[][] = [];
      // The log tells of a query a moment after its answer.
      const quiet = () => new Promise((next) => setTimeout(next, 200));
      for (const more of [0, 23]) {
        const A = await person(K);
        const [id, ...rest] = await planned(
          A,
          Array.from({ length: 24 }, (_, i) => i),
        );
        await quiet();
        queries = 0;
        const { moved } = await shift(A, id, 0, 7, rest.slice(0, more));
        await quiet();
        counts.push([moved.length, queries]);
      }
      const [[one, n], many] = counts;
      expect([one, many]).toEqual([1, [24, n]]);
      expect(n).toBeGreaterThan(5);
    });
  });

  it('the coach now and a seated sub-coach may move and add; no one else, also not between a tap and its repeat', async () => {
    const [A, mine] = [await person(K), await person(W)];
    await seat(A);
    const [[id], [own]] = [await planned(A, [0]), await planned(mine, [0])];
    const plans: Record<string, string> = {};
    for (const who of [K, O, S, T, W]) {
      const data = { coach_id: who, name: 'Push', type: 'strength' as const };
      const exercises = { create: [exercise(1, PUSH)] };
      plans[who] = (await prisma.workoutPlan.create({ data: { ...data, exercises } })).id;
    }
    const both = async (who: string, client: string, d: string, from: number, as: Call = {}) => {
      const by = { who, ...as };
      const one = await shift(client, d, from, from + 1, [], by);
      const two = await add(client, { workout_plan_id: plans[who] ?? plans[K], day: day(5) }, by);
      return [one.status, two.status];
    };
    expect(await both(K, A, id, 0)).toEqual([200, 201]);
    const tap = { key: randomUUID() };
    expect(await both(S, A, id, 1, tap)).toEqual([200, 201]);
    expect(await both(W, mine, own, 0)).toEqual([200, 201]);
    for (const who of [T, O, W]) {
      expect(await untouched(A, () => both(who, A, id, 2))).toEqual([403, 403]);
    }
    const student = { role: 'student' };
    expect(await untouched(A, () => both(A, A, id, 2, student))).toEqual([403, 403]);
    expect(await both(K, randomUUID(), id, 2)).toEqual([404, 404]);

    // A day of another client reads as one that is not there.
    const [foreign, gone] = await untouched(A, () =>
      Promise.all([own, randomUUID()].map((d) => shift(A, d, 1, 2))),
    );
    expect([foreign.status, foreign.message]).toEqual([404, gone.message]);

    await prisma.subCoachAssignment.updateMany({
      where: { client_id: A },
      data: { unassigned_at: new Date() },
    });
    expect(await untouched(A, () => both(S, A, id, 1, tap))).toEqual([403, 403]);
    // An archived client is given nothing new; what they have can still be moved, as it can be changed.
    const archived = (at: Date | null) =>
      prisma.user.update({ where: { id: A }, data: { archived_at: at } });
    await archived(new Date());
    expect((await untouched(A, () => both(K, A, id, 9)))[1]).toBe(403);
    expect((await shift(A, id, 2, 3)).status).toBe(200);
    await archived(null);
    // The client moves to another coach right after the first look.
    for (const [gate, late] of [
      ['assertCanAccessClient', () => shift(A, id, 3, 4)],
      ['assertMayGiveTo', () => add(A, { workout_plan_id: plans[K], day: day(5) })],
    ] as const) {
      await toCoach(K, A);
      const real = stub<any>(builder)[gate].bind(builder);
      jest.spyOn(stub<any>(builder), gate).mockImplementationOnce(async (...asked) => {
        await real(...asked);
        await toCoach(O, A);
      });
      expect([gate, (await untouched(A, late)).status]).toEqual([gate, 403]);
    }
    // While a day is being added the client cannot be moved to another coach: that waits until the day stands.
    await toCoach(K, A);
    const giving = () => add(A, { workout_plan_id: plans[K], day: day(6) });
    const [wait, given] = await heldFirst(giving, async () => toCoach(O, A));
    expect([wait, given.status]).toEqual([true, 201]);
  });

  it('one audit row for each, in its transaction: ids and counts, no date, no word of the coach, no exercise', async () => {
    const A = await person(K);
    const [id, later] = await planned(A, [0, 7]);
    const [one, two] = [{ key: randomUUID() }, { key: randomUUID() }];
    await shift(A, id, 0, 1, [later, randomUUID()], one);
    const plan = await prisma.workoutPlan.findFirstOrThrow({
      where: { assignments: { some: { id } } },
    });
    const out = await add(A, { workout_plan_id: plan.id, day: day(3), note: 'Private' }, two);
    const rows = await audited(A);
    expect(rows.map((r) => r.metadata)).toEqual([
      { change_id: one.key, days: 2, moved: true },
      { change_id: two.key, days: 1, added: true },
    ]);
    const who = { actor_id: K, actor_role: 'coach', tenant_coach_id: K, target_user_id: A };
    const on = { target_type: 'workout_assignment', ip: '203.0.113.7' };
    expect(rows).toMatchObject([
      { ...who, ...on, target_id: id },
      { ...who, ...on, target_id: out.day.id },
    ]);
  });

  describe('one more workout, together with its changes', () => {
    /** A saved workout as the builder saves it, with the version the phone reads (GET /workout-plans/:id). */
    const saved = async (rows: any[] = DAY, data: object = {}, coach = K) => {
      const { id } = await builder.createPlan(coach, stub({ name: 'Push day', type: 'strength' }));
      await builder.setExercises(coach, id, stub(rows));
      await prisma.workoutPlan.update({ where: { id }, data });
      const { head_revision_id: revision } = await builder.getPlan(coach, id);
      return { workout_plan_id: id, revision };
    };
    const NONE = { weight_lbs: null, notes: null, alternatives: 0 };
    const FIELDS = ['exercise_external_id', ...Object.keys(COUNT), ...Object.keys(NONE)].concat(
      ...['rest_seconds', 'superset_group_id'],
    );
    const seen = (d: any) =>
      d.exercises.map((row: any) => Object.fromEntries(FIELDS.map((f) => [f, row[f]])));
    /** Nothing reads as changed, for the coach and for the client; `note_by`: whose name stands under the note. */
    const unmarked = async (client: string, d: any, note_by: string | null = null) => {
      expect([of(d, 'was').some(Boolean), of(d, 'added').some(Boolean)]).toEqual([false, false]);
      expect([d.removed, d.kept_earlier]).toEqual([[], false]);
      const mine = stub<any>(await builder.getMyAssignment(client, d.id));
      const none = expect.objectContaining({ note_by, rows: [], removed: [] });
      expect(mine.coach_changes).toEqual(note_by && none);
      expect(of(mine, 'order')).toEqual(of(d, 'order'));
      expect(JSON.stringify(mine)).not.toMatch(/coach_edits|versions|origins/);
    };

    it('as it is: the day a coach gives today, with the note of the workout and one notice', async () => {
      const A = await person(K);
      const { workout_plan_id } = await saved(DAY, { day_note: 'Bring a towel' });
      const given = { client_id: A, scheduled_for: `${day(2)}T12:00:00Z` };
      const { id: twin } = await builder.assignPlan(K, workout_plan_id, given);
      await new Promise((next) => setImmediate(next));
      for (const sent of Object.values(told)) sent.mockClear();
      const { status, day: added } = await add(A, { workout_plan_id, day: day(2) });
      expect([status, added]).toEqual([201, await read(A, added.id)]);
      expect(added).toMatchObject({
        day: day(2),
        state: 'open',
        note: 'Bring a towel',
        can_change: true,
      });
      const own = await read(A, twin);
      expect(added).toEqual({ ...own, id: added.id });
      await unmarked(A, added);
      expect(await column(added.id)).toBeNull();
      const [row, other] = [added.id, twin].map(async (id) =>
        prisma.clientWorkoutAssignment.findFirstOrThrow({ where: { id } }),
      );
      const { idempotency_key, ...rest } = await row;
      expect({ ...rest, id: twin }).toEqual({ ...(await other), idempotency_key: undefined });
      expect(idempotency_key).toMatch(/^[0-9a-f]{64}$/);

      const [[inbox], [push]] = [told.createNotification.mock.calls, told.sendPush.mock.calls];
      const what = {
        user_id: A,
        kind: 'workout_assigned',
        deep_link: `tgp://workouts/${added.id}`,
      };
      const body = 'Your coach assigned a new workout.';
      expect([inbox[0], push[0]]).toMatchObject([
        { ...what, body },
        { ...what, body },
      ]);
      expect([told.createNotification, told.sendPush].map((f) => f.mock.calls.length)).toEqual([
        1, 1,
      ]);
    });

    it('a swap, one taken off, a new one, a superset, a weight and a note: the first state, without a mark', async () => {
      const [A, B] = [await person(K), await person(K)];
      const { workout_plan_id, revision } = await saved(DAY, { day_note: 'Of the workout' });
      const given = { client_id: B, scheduled_for: `${day(2)}T12:00:00Z` };
      await builder.assignPlan(K, workout_plan_id, given);
      const rest = async () => {
        const where = { id: workout_plan_id };
        const include = { exercises: true, revisions: true };
        return JSON.stringify([
          await prisma.workoutPlan.findFirstOrThrow({ where, include }),
          await rowsOf(B),
        ]);
      };
      const before = await rest();
      const exercises = [
        { from: 2, weight_lbs: 0.1 + 0.2, sets: 5 },
        { from: 4, sets: 5 },
        { ...ADD, notes: ' New ' },
        { from: 1, exercise_external_id: FRONT },
      ];
      const body = { workout_plan_id, revision, day: day(1), exercises, note: ' Easy ' };
      const { status, day: added } = await add(A, body);
      expect([status, added.note, added.name]).toEqual([201, 'Easy', 'Push day']);
      const row = { ...COUNT, ...NONE, rest_seconds: 90, superset_group_id: null };
      expect(seen(added)).toEqual([
        {
          ...{ ...row, exercise_external_id: PUSH, sets: 5, weight_lbs: 0.1 + 0.2 },
          superset_group_id: 'g',
        },
        { ...row, exercise_external_id: FRONT, sets: 5, superset_group_id: 'g' },
        { ...row, ...ADD, notes: 'New', rest_seconds: null },
        { ...row, exercise_external_id: FRONT },
      ]);
      await unmarked(A, added, K);
      expect(await rest()).toBe(before);

      // A change of it afterwards is marked against what was added, and is taken back to that; the adding itself is not.
      const first = seen(added);
      const [a, b, c, d] = of(added, 'order');
      expect(new Set([a, b, c, d]).size).toBe(4);
      const as = { key: randomUUID() };
      const later = await save(A, added.id, { [c]: { sets: 9 } }, {}, as);
      expect(of(later.day, 'was')).toEqual([null, null, { sets: 3 }, null]);
      expect((await undo(A, as.key, [added.id])).back).toEqual([added.id]);
      const now = await read(A, added.id);
      expect([seen(now), now.note]).toEqual([first, 'Easy']);
      await unmarked(A, now, K);
    });

    it('a note alone, none instead of the one of the workout, and what changes nothing', async () => {
      const A = await person(K);
      const odd = [exercise(1, SQUAT, { weight_lbs: 0.1 + 0.2 }), exercise(2, PUSH)];
      const { workout_plan_id, revision } = await saved(odd, { day_note: ' Of the workout ' });
      const on = day(0);
      const send = async (more: object) =>
        (await add(A, { workout_plan_id, day: on, ...more })).day;
      const noted = await send({ note: 'Easy' });
      expect(noted.note).toBe('Easy');
      await unmarked(A, noted, K);
      const cleared = await send({ note: null });
      expect(cleared.note).toBeNull();
      await unmarked(A, cleared);
      const same = await send({
        note: 'Of the workout',
        revision,
        exercises: [{ from: 1 }, { from: 2, sets: 3 }],
      });
      expect(same.note).toBe(' Of the workout ');
      await unmarked(A, same);
      expect(await column(same.id)).toBeNull();
    });

    it('the workout changed in between: refused, when the exercises are named by number or its version is sent', async () => {
      const A = await person(K);
      const { workout_plan_id, revision } = await saved();
      const body = { workout_plan_id, day: day(1) };
      const exercises = [{ from: 1 }, { from: 2, sets: 5 }];
      expect((await untouched(A, () => add(A, { ...body, exercises }))).status).toBe(400); // no version
      await builder.setExercises(K, workout_plan_id, stub([exercise(1, PUSH), exercise(2, FRONT)]));
      const late = await untouched(A, () => add(A, { ...body, revision, exercises }));
      expect(late).toMatchObject({ status: 409, code: 'workout_changed' });
      expect(late.message).toMatch(/^This workout .+\.$/);
      expect((await untouched(A, () => add(A, { ...body, revision }))).code).toBe(
        'workout_changed',
      );
      const { head_revision_id } = await builder.getPlan(K, workout_plan_id);
      const now = await add(A, { ...body, revision: head_revision_id, exercises });
      expect(of(now.day, 'exercise_external_id')).toEqual([PUSH, FRONT]);
      // A save of the workout that is still being written: the day waits for it and is refused.
      let sent: Promise<any> | undefined;
      const wait = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${workout_plan_id} FOR UPDATE`;
        sent = add(A, { ...body, revision: head_revision_id, exercises });
        const waits = await waited();
        const where = { id: workout_plan_id };
        await tx.workoutPlan.update({ where, data: { head_revision_id: revision } });
        return waits;
      });
      expect([wait, (await sent).code]).toEqual([true, 'workout_changed']);
      // One that never had a version: the phone sends the none it read.
      await prisma.workoutPlan.update({
        where: { id: workout_plan_id },
        data: { head_revision_id: null },
      });
      expect((await add(A, { ...body, revision: null, exercises })).status).toBe(201);
      expect((await add(A, { ...body, revision, exercises })).code).toBe('workout_changed');
    });

    it('what is not a saved workout of this coach reads as not there; one without an exercise, a wrong day or field is 400', async () => {
      const [A, B] = [await person(K), await person(O)];
      const mine = await saved();
      const own = { coach_id: K, name: 'Base', owner_user_id: K, weeks: 1, days_per_week: 1 };
      const { id: program_id } = await prisma.workoutProgram.create({ data: own });
      const others = [
        await saved(DAY, { archived_at: new Date() }),
        await saved(DAY, { program_id, week_index: 0, day_index: 0 }),
        await saved(DAY, {}, O),
        { ...mine, workout_plan_id: randomUUID() },
      ];
      const [empty, on] = [await saved([]), { day: day(1) }];
      await untouched(A, async () => {
        const said = [];
        for (const other of others) {
          for (const more of [{}, { exercises: [{ from: 1 }] }]) {
            const { status, message } = await add(A, { ...other, ...on, ...more });
            said.push([status, message]);
          }
        }
        expect(new Set(said.map(String)).size).toBe(1);
        expect(said[0][0]).toBe(404);
        expect((await add(A, { ...empty, ...on })).status).toBe(400);
        const body = { ...mine, ...on };
        const many = Array.from({ length: 201 }, () => ADD);
        for (const wrong of [
          ...[-1, 366].map((n) => ({ day: day(n) })),
          ...['2027-02-29', '', null, undefined].map((d) => ({ day: d })),
          ...[[], many, [{ from: 1 }, { from: 1 }], [{ from: 3 }], null, [{}]].map((exercises) => ({
            exercises,
          })),
          ...[
            { from: 1, sets: 0 },
            { ...ADD, unit: undefined },
          ].map((row) => ({ exercises: [row] })),
          ...[{ note: 'x'.repeat(501) }, { revision: 'made-up' }, { workout_plan_id: 'made-up' }],
          ...[{ workout_plan_id: undefined }, { scheduled_time: '07:00' }],
        ]) {
          expect([wrong, (await add(A, { ...body, ...wrong })).status]).toEqual([wrong, 400]);
        }
        expect((await add(A, body, { key: 'made-up' })).status).toBe(400);
        expect((await add(B, body)).status).toBe(403);
        jest.spyOn(audit, 'writeTx').mockRejectedValueOnce(new Error('full'));
        expect((await add(A, body)).status).toBe(500);
      });
      expect(told.createNotification).not.toHaveBeenCalled();
      // An empty workout with an exercise added in the same tap has one in the end.
      expect((await add(A, { ...empty, ...on, exercises: [ADD] })).day.exercises.length).toBe(1);
      expect((await add(A, { ...mine, day: day(365) })).day.day).toBe('2027-10-14');
    });

    it('one key, again and at once: one day, one notice, the same answer; another client or coach has its own', async () => {
      const [A, B] = [await person(K), await person(K)];
      await seat(A);
      const { workout_plan_id, revision } = await saved();
      const as = { key: randomUUID() };
      const body = {
        workout_plan_id,
        revision,
        day: day(1),
        exercises: [{ from: 1, sets: 7 }],
        note: 'x',
      };
      const tap = () => add(A, body, as);
      const [wait, one, two] = await heldFirst(tap, tap);
      expect([wait, one.status, two]).toEqual([true, 201, one]);
      expect(await untouched(A, tap)).toEqual(one);
      expect([told.createNotification, told.sendPush].map((f) => f.mock.calls.length)).toEqual([
        1, 1,
      ]);
      expect([(await rowsOf(A)).length, (await audited(A)).length]).toEqual([1, 1]);
      // The workout was changed and the day moved since: the day as it is now.
      await builder.setExercises(K, workout_plan_id, stub([exercise(1, FRONT)]));
      await shift(A, one.day.id, 1, 2);
      expect(await untouched(A, tap)).toEqual({ status: 201, day: { ...one.day, day: day(2) } });
      const { head_revision_id } = await builder.getPlan(K, workout_plan_id);
      const other = await add(B, { ...body, revision: head_revision_id }, as);
      expect([other.status, other.day.id === one.day.id]).toEqual([201, false]);
      const theirs = { workout_plan_id: (await saved(DAY, {}, S)).workout_plan_id, day: day(1) };
      const third = await add(A, theirs, { ...as, who: S });
      expect([third.status, third.day.id === one.day.id]).toEqual([201, false]);
      // A first try that failed gives the key free.
      const next = { key: randomUUID() };
      const now = { workout_plan_id, day: day(3) };
      jest.spyOn(audit, 'writeTx').mockRejectedValueOnce(new Error('full'));
      expect((await untouched(A, () => add(A, now, next))).status).toBe(500);
      expect((await add(A, now, next)).status).toBe(201);
      await toCoach(O, A); // a coach who lost the client reads nothing
      const lost = await untouched(A, tap);
      expect([lost.status, lost.day]).toEqual([403, undefined]);
    });

    it('taken off while the client trains it: the finish brings it back as it was added, not as the workout is', async () => {
      const A = await person(K);
      const { workout_plan_id, revision } = await saved();
      const exercises = [{ from: 4, sets: 8 }, ADD];
      const { day: added } = await add(A, { workout_plan_id, revision, day: day(0), exercises });
      const who = { actorId: K, tenantId: K, clientId: A };
      await prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [added.id] }));
      await finish(A, added.id);
      const now = await read(A, added.id);
      expect([now.state, of(now, 'exercise_external_id'), of(now, 'sets')]).toEqual([
        ...['done', [FRONT, PUSH]],
        [8, 3],
      ]);
      expect(of(now, 'order')).toEqual(of(added, 'order'));
    });
  });
});
