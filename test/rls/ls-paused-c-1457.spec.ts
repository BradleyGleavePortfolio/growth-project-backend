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

(DB_URL ? describe : describe.skip)('LS 1457', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=24');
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

  const saved = async (rows: any[] = DAY, coach = K) => {
    const { id } = await builder.createPlan(coach, stub({ name: 'Push day', type: 'strength' }));
    await builder.setExercises(coach, id, stub(rows));
    const { head_revision_id: revision } = await builder.getPlan(coach, id);
    return { workout_plan_id: id, revision };
  };
  const off = (client: string, ids: string[]) =>
    prisma.$transaction((tx) =>
      takeOffPlan(tx, { actorId: K, tenantId: K, clientId: client }, { workoutIds: ids }),
    );
  const at = (iso: Date) => iso.toISOString().slice(0, 10);

  it('S1 storm: 201 days, moves in both orders with saves, undos, finishes, skips, removals, adds; no 500, no lost or double move', async () => {
    const A = await person(K);
    const ids = await planned(A, Array.from({ length: 201 }, (_, i) => i));
    const shiftBy: Record<string, number> = Object.fromEntries(ids.map((d) => [d, 0]));
    const own = new Map<string, true>();
    const seenStatus: Record<string, number> = {};
    const count = (what: string, s: any) => {
      const k = `${what}:${s}`;
      seenStatus[k] = (seenStatus[k] ?? 0) + 1;
    };
    const plan = await saved();
    const removed: string[] = [];
    const finished: string[] = [];
    for (let round = 0; round < 8; round++) {
      const lead = [ids[0], ids[200]];
      const now = await dates(A);
      const n = (d: string) => (Date.parse(now[d]) - Date.parse(day(0))) / 86_400_000;
      const lap = 10 + round * 5;
      const edited = await read(A, ids[1]);
      const key = randomUUID();
      const jobs: [string, Promise<any>][] = [
        ['m1', shift(A, lead[0], n(lead[0]), n(lead[0]) + 1, ids.slice(1))],
        ['m2', shift(A, lead[1], n(lead[1]), n(lead[1]) - 1 < 0 ? 0 : n(lead[1]) - 1, [...ids].reverse().slice(1))],
        ['m3', shift(A, lead[0], n(lead[0]), n(lead[0]) + 2, ids.slice(1).reverse())],
        [
          'save',
          call(
            'PUT',
            `${A}/plan-days/${ids[1]}`,
            {
              version: edited.version,
              exercises: list(edited, { [edited.exercises[0].order]: { sets: 4 + round } }),
              also: ids.slice(2).reverse(),
            },
            { key },
          ),
        ],
        ['finish', finish(A, ids[lap]).then(() => ({ status: 200 }))],
        [
          'skip',
          builder
            .updateAssignment(A, ids[lap + 1], { skip: true })
            .then(() => ({ status: 200 }), (e) => ({ status: e.status ?? 500, e })),
        ],
        ['off', off(A, [ids[lap + 2]]).then(() => ({ status: 200 }))],
        [
          'own',
          builder
            .updateAssignment(A, ids[lap + 3], stub({ scheduled_for: `${day(3)}T00:00:00Z` }))
            .then(() => ({ status: 200 }), (e) => ({ status: e.status ?? 500, e })),
        ],
        ['add', add(A, { workout_plan_id: plan.workout_plan_id, day: day(3 + round) })],
        ['add', add(A, { ...plan, day: day(3 + round), exercises: [{ from: 1, sets: 9 }] })],
        ['undo', undo(A, key, ids.slice(1))],
        [
          'roman',
          prisma
            .$transaction(async (tx) => {
              const cur = await builder.readAssignmentPrescription(tx, ids[2]);
              if (!cur.ok) return cur;
              const sets = new Map([[cur.exercises[0].order, 2 + round]]);
              return builder.replaceAssignmentSets(tx, ids[2], {
                expectedFingerprint: cur.fingerprint,
                sets,
              });
            })
            .then((o) => ({ status: o.ok ? 200 : o.reason })),
        ],
      ];
      finished.push(ids[lap]);
      removed.push(ids[lap + 2]);
      own.set(ids[lap + 3], true);
      const outs = await Promise.all(jobs.map(async ([w, p]) => [w, await p] as const));
      for (const [w, o] of outs) {
        count(w, o.status);
        if (o.status >= 500) console.log('LS500', w, JSON.stringify(o).slice(0, 400));
        if (w[0] === 'm' && o.status === 200 && o.moved.length) {
          const by = { m1: 1, m2: -1, m3: 2 }[w]!;
          for (const d of o.moved) shiftBy[d.id] += by;
        }
      }
    }
    console.log('LS storm', JSON.stringify(seenStatus));
    expect(Object.keys(seenStatus).filter((k) => /:5/.test(k))).toEqual([]);
    const end = await dates(A);
    const wrong = ids.flatMap((d, i) => {
      if (removed.includes(d)) return d in end ? [['back', i]] : [];
      if (own.has(d)) return [];
      return end[d] === day(i + shiftBy[d]) ? [] : [[i, end[d], day(i + shiftBy[d])]];
    });
    expect(wrong).toEqual([]);
    expect(Object.values(shiftBy).some((v) => v !== 0)).toBe(true);
    const rows = await rowsOf(A);
    expect(rows.filter((r) => finished.includes(r.id)).every((r) => r.completed_at)).toBe(true);
    // Every day can still be read and none became damaged.
    for (const d of ids.slice(0, 5)) expect(await read(A, d)).toMatchObject({ can_change: true });
  }, 110_000);

  it('S2 one key ten times at once: move of 201 and add; one write, ten equal answers, one notice', async () => {
    const A = await person(K);
    const ids = await planned(A, Array.from({ length: 201 }, (_, i) => i));
    const as = { key: randomUUID() };
    const outs = await Promise.all(
      Array.from({ length: 10 }, () => shift(A, ids[0], 0, 7, ids.slice(1), as)),
    );
    expect(outs.map((o) => [o.status, o.moved?.length])).toEqual(outs.map(() => [200, 201]));
    expect(new Set(outs.map((o) => JSON.stringify(o))).size).toBe(1);
    expect((await audited(A)).length).toBe(1);
    expect(Object.values(await dates(A)).sort()).toEqual(ids.map((_, i) => day(i + 7)).sort());
    const { workout_plan_id } = await saved();
    const adds = await Promise.all(
      Array.from({ length: 10 }, () => add(A, { workout_plan_id, day: day(2), note: 'x' }, as)),
    );
    expect(new Set(adds.map((o) => `${o.status} ${o.day?.id}`)).size).toBe(1);
    expect(adds[0].status).toBe(201);
    expect((await rowsOf(A)).length).toBe(202);
    expect(told.sendPush).toHaveBeenCalledTimes(1);
  });

  it('S3 an add that has the workout first: a save, and an archive of the client, wait for it; the day holds the version it named', async () => {
    const A = await person(K);
    const plan = await saved();
    const body = { ...plan, day: day(1), exercises: [{ from: 1, sets: 6 }, { from: 4 }] };
    const [wait, given] = await heldFirst(
      () => add(A, body),
      () => builder.setExercises(K, plan.workout_plan_id, stub([exercise(1, PUSH)])),
    );
    expect([wait, given.status]).toEqual([true, 201]);
    expect(of(given.day, 'exercise_external_id')).toEqual([SQUAT, FRONT]);
    expect(of(given.day, 'sets')).toEqual([6, 3]);
    expect((await add(A, body)).code).toBe('workout_changed');
    const { head_revision_id: revision } = await builder.getPlan(K, plan.workout_plan_id);
    const next = { ...body, revision, exercises: [{ from: 1, sets: 7 }] };
    const archive = (at: Date | null) =>
      prisma.user.update({ where: { id: A }, data: { archived_at: at } });
    const [waits, last] = await heldFirst(
      () => add(A, next),
      () => archive(new Date()),
    );
    expect([waits, last.status, of(last.day, 'exercise_external_id')]).toEqual([true, 201, [PUSH]]);
    expect((await add(A, next)).status).toBe(403);
    await archive(null);
    // Many at once, a save started a little later each time: some win, some lose, none is mixed.
    const tally: Record<string, number> = {};
    for (let i = 0; i < 12; i++) {
      const { head_revision_id } = await builder.getPlan(K, plan.workout_plan_id);
      const [was, will] = i % 2 ? [FRONT, PUSH] : [PUSH, FRONT];
      const outs = await Promise.all([
        ...Array.from({ length: 5 }, () => add(A, { ...next, revision: head_revision_id })),
        new Promise((go) => setTimeout(go, i * 4))
          .then(() => builder.setExercises(K, plan.workout_plan_id, stub([exercise(1, will)])))
          .then(() => null),
      ]);
      for (const o of outs.filter(Boolean)) {
        tally[`${o.status} ${o.code ?? ''}`] = (tally[`${o.status} ${o.code ?? ''}`] ?? 0) + 1;
        if (o.status === 201) expect(of(o.day, 'exercise_external_id')).toEqual([was]);
      }
    }
    console.log('LS adds', JSON.stringify(tally));
    expect(Object.keys(tally).sort()).toEqual(['201 ', '409 workout_changed']);
    expect((await rowsOf(A)).length).toBe(2 + tally['201 ']);
    await builder.archivePlan(K, plan.workout_plan_id);
    const late = await add(A, { workout_plan_id: plan.workout_plan_id, day: day(1) });
    expect([late.status, late.code]).toEqual([404, 'saved_workout_not_found']);
  });

  it('S10 a day that somebody holds for seven seconds: what the coach gets, nothing half, the same key works after', async () => {
    const A = await person(K);
    const [id, later] = await planned(A, [0, 7]);
    const as = { key: randomUUID() };
    const send = () => shift(A, id, 0, 1, [later], as);
    let sent: Promise<any> | undefined;
    const before = await dates(A);
    await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "ClientWorkoutAssignment" WHERE "id" = ${later} FOR UPDATE`;
        sent = send();
        await new Promise((next) => setTimeout(next, 7000));
      },
      { timeout: 20_000 },
    );
    const out = await sent;
    console.log('LS held 7s', out.status, out.message, JSON.stringify(await dates(A)) === JSON.stringify(before));
    if (out.status !== 200) {
      expect(await dates(A)).toEqual(before);
      expect((await audited(A)).length).toBe(0);
    }
    expect((await send()).moved.map((d: any) => d.day)).toEqual([day(1), day(8)]);
    expect((await audited(A)).length).toBe(1);
  }, 40_000);

  it('S4 a day of another client in "also" is not even waited for', async () => {
    const [A, B] = [await person(K), await person(O)];
    const [[id], [theirs]] = [await planned(A, [0]), await planned(B, [0])];
    const out = await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "ClientWorkoutAssignment" WHERE "id" = ${theirs} FOR UPDATE`;
      return Promise.race([
        shift(A, id, 0, 1, [theirs]),
        new Promise((next) => setTimeout(() => next('waited'), 3000)),
      ]);
    });
    expect(out).toMatchObject({ status: 200, stayed: [theirs] });
  });

  it('S5 a program at noon UTC for a client in Auckland, and a client who flew between the read and the tap', async () => {
    const A = await person(K, randomUUID(), 'Pacific/Auckland');
    // Noon UTC of day n is day n + 1 there; today there is day(1).
    const [id, later, late] = await planned(A, [2, 9, 16]);
    expect((await read(A, id))?.day ?? (await week(A, day(3))).days.find((d: any) => d.id === id).day).toBe(day(3));
    const out = await shift(A, id, 3, 5, [later]);
    expect(out.moved).toEqual([
      { id, day: day(5) },
      { id: later, day: day(12) },
    ]);
    const stored = Object.fromEntries((await rowsOf(A)).map((r) => [r.id, r.scheduled_for.toISOString()]));
    expect([stored[id], stored[later], stored[late]]).toEqual([
      `${day(5)}T00:00:00.000Z`,
      `${day(12)}T00:00:00.000Z`,
      `${day(16)}T12:00:00.000Z`,
    ]);
    // The coach read day(17) for the third one; the client lands in Los Angeles, where it is day(16).
    await prisma.notificationPreferences.update({
      where: { user_id: A },
      data: { timezone: 'America/Los_Angeles' },
    });
    const flew = await untouched(A, () => shift(A, late, 17, 18, [id]));
    expect([flew.status, flew.code]).toEqual([409, 'day_changed']);
    // The two that were moved keep their day in the new zone.
    const now = await week(A, day(5));
    expect(now.days.map((d: any) => [d.id, d.day])).toContainEqual([id, day(5)]);
  });

  it('S6 the server of today reads and saves a day that the new one moved (rolling release, rollback)', async () => {
    const old = await import('./ls-old-edits');
    const fresh = await import('../../src/workout-builder/plan-day-edits');
    const A = await person(K);
    const [plain, edited] = await planned(A, [0, 1]);
    await save(A, edited, { 1: { sets: 5 } });
    await shift(A, plain, 0, 2);
    const as = { key: randomUUID() };
    await shift(A, edited, 1, 3, [], as);
    const [one, two] = [await column(plain), await column(edited)];
    expect(Object.keys(one)).toEqual(['moved']);
    expect([old.readEdits(one, plain), fresh.readEdits(one, plain)]).toEqual([null, null]);
    const { moved: _m, ...rest } = two;
    const byOld = old.readEdits(two, edited);
    expect([byOld?.next, byOld?.versions.length, 'moved' in byOld!]).toEqual([
      rest.next,
      rest.versions.length,
      false,
    ]);
    expect(fresh.readEdits(two, edited)?.moved).toEqual(two.moved);
    // A save of the old server drops the part: the first tap again is refused, never moved a second time.
    await prisma.clientWorkoutAssignmentSnapshot.update({
      where: { assignment_id: edited },
      data: { coach_edits_json: old.readEdits(two, edited) as any },
    });
    const again = await untouched(A, () => shift(A, edited, 1, 3, [], as));
    expect([again.status, again.code]).toEqual([409, 'day_changed']);
  });

  it('S7 the account of the client is deleted between the look and the lock; a tap after a removal', async () => {
    const A = await person(K);
    const [id, other] = await planned(A, [0, 1]);
    const real = stub<any>(builder).assertCanAccessClient.bind(builder);
    jest.spyOn(stub<any>(builder), 'assertCanAccessClient').mockImplementationOnce(async (...x) => {
      await real(...x);
      await prisma.user.update({ where: { id: A }, data: { deleted_at: new Date() } });
    });
    expect((await untouched(A, () => shift(A, id, 0, 1, [other]))).status).toBe(404);
    await prisma.user.update({ where: { id: A }, data: { deleted_at: null } });
    const as = { key: randomUUID() };
    expect((await shift(A, id, 0, 1, [other], as)).status).toBe(200);
    await off(A, [id]);
    expect((await untouched(A, () => shift(A, id, 0, 1, [other], as))).status).toBe(404);
    const { workout_plan_id } = await saved();
    const add1 = await add(A, { workout_plan_id, day: day(1) }, as);
    await off(A, [add1.day.id]);
    const add2 = await add(A, { workout_plan_id, day: day(1) }, as);
    console.log('LS add again after removal', add2.status, add2.day?.id !== add1.day.id);
    // Trained without signal: the first one comes back too, finished.
    await finish(A, add1.day.id);
    expect((await rowsOf(A)).filter((r) => r.completed_at).map((r) => r.id)).toEqual([add1.day.id]);
  });

  it('S8 sizes: 200 exercises added; a finish that waits behind 201 days; 201 days of which all have edits', async () => {
    const A = await person(K);
    const big = Array.from({ length: 200 }, (_, i) => exercise(i + 1, i % 2 ? PUSH : SQUAT, { notes: 'n'.repeat(400) }));
    const plan = await saved(big);
    const out = await add(A, { ...plan, day: day(1), exercises: big.map((e) => ({ from: e.order, sets: 4 })) });
    expect([out.status, out.day.exercises.length]).toEqual([201, 200]);
    const ids = await planned(A, Array.from({ length: 201 }, (_, i) => i));
    const first = await read(A, ids[0]);
    const sent = await call('PUT', `${A}/plan-days/${ids[0]}`, {
      version: first.version,
      exercises: list(first, { 1: { sets: 8 } }),
      also: ids.slice(1),
    });
    expect(sent.changed.length).toBe(201);
    const { performance: clock } = await import('node:perf_hooks');
    const t1 = clock.now();
    const going = shift(A, ids[0], 0, 7, ids.slice(1));
    const w0 = clock.now();
    await finish(A, ids[150]);
    const w1 = clock.now();
    const res = await going;
    const t2 = clock.now();
    console.log('LS ms', JSON.stringify({ move201: Math.round(t2 - t1), finish: Math.round(w1 - w0), moved: res.moved.length }));
    expect(w1 - w0).toBeLessThan(1500);
    expect(res.moved.length + res.stayed.length).toBe(201);
    const rows = await rowsOf(A);
    expect(rows.filter((r) => ids.includes(r.id)).every((r) => (r.snapshot!.coach_edits_json as any).first.length === 4)).toBe(true);
    expect(at(rows.find((r) => r.id === ids[200])!.scheduled_for)).toBe(day(207));
  }, 60_000);

  it('S9 a client who skips while the coach moves that very day: what stands afterwards', async () => {
    const A = await person(K);
    const [id] = await planned(A, [0]);
    const [wait, out] = await heldFirst(
      () => shift(A, id, 0, 7),
      () => builder.updateAssignment(A, id, { skip: true }),
    );
    const now = await read(A, id);
    console.log('LS skip after move', wait, out.status, now.day, now.state);
    expect(now.day).toBe(day(7));
    // The coach can put it back on its own date.
    expect((await shift(A, id, 7, 7)).moved).toEqual([{ id, day: day(7) }]);
    expect((await read(A, id)).state).toBe('open');
  });
});
