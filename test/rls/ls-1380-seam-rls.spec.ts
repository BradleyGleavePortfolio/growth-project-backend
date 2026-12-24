/**
 * PLAN-DAYS-SAVE-BE: PUT /coach/clients/:clientId/plan-days/:id on the replayed migration chain: the real services and
 * the route as WorkoutBuilderModule registers it, over HTTP with the API's own checks of the request and its own error
 * answers; only the login is a stand-in. Races hold one transaction open until the other one waits for the row.
 * Fictional people: head coaches K and O, F (the former coach), S and T of K's team (S seated for the client asked
 * about), W, an owner. The clock: Wednesday 2026-10-14 18:00 UTC.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import type { ExecutionContext, INestApplication, Type } from '@nestjs/common';
import { Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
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
  throw new Error('ls-1380-seam: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const NOW = '2026-10-14T18:00:00.000Z';
const [SQUAT, FRONT, PUSH] = ['seed:legs-001', 'seed:legs-002', 'seed:push-003'];
const OWN = { exercise_external_id: 'my-own-move' }; // an exercise our list does not know
const COUNT = { sets: 3, reps_or_duration_seconds: 10, unit: 'reps' };
const ADD = { exercise_external_id: PUSH, ...COUNT };
const exercise = (order: number, id: string, over: object = {}) => ({
  ...{ exercise_external_id: id, order, ...COUNT, rest_seconds: 90, ...over },
});
/** The day most cases start from: a weight, a note, a swap choice; a superset; a timed exercise. Number 3 is free. */
const NOTED = { weight_lbs: 22.0462, notes: 'SECONDS. Slow' };
const TIMED = { unit: 'seconds', reps_or_duration_seconds: 30 };
const DAY = [
  exercise(1, SQUAT, { ...NOTED, alternative_external_ids: [PUSH] }),
  exercise(2, PUSH, { superset_group_id: 'g', weight_lbs: 0 }),
  exercise(4, FRONT, { superset_group_id: 'g' }),
  exercise(5, 'plank', TIMED),
];
const NONE = { weight_lbs: null, notes: null, alternatives: 0 };
const PLAIN = { ...COUNT, ...NONE, rest_seconds: null, superset_group_id: null };
const SHOWN = ['exercise_external_id', ...Object.keys(PLAIN)];
const seen = (day: any) =>
  day.exercises.map((row: any) => Object.fromEntries(SHOWN.map((f) => [f, row[f]])));
const of = (day: any, field: string) => day.exercises.map((e: any) => e[field]);
/** The whole list as it stands, with changes by number. */
const list = (day: any, over: any = {}): any[] =>
  of(day, 'order').map((from: number) => ({ from, ...over[from] }));
const tidy = (text: string | null) => text?.trim() || null;

/** The request put on the day that was read, by the five rules and nothing else: what the coach's own phone shows. */
function put(day: any, { exercises, note }: any) {
  const rows = (exercises ?? list(day)).map(({ from, ...sent }: any) => {
    const at = of(day, 'order').indexOf(from);
    const old = at < 0 ? PLAIN : seen(day)[at];
    const id = sent.exercise_external_id ?? old.exercise_external_id;
    const row = { ...old, ...(id === old.exercise_external_id ? {} : NONE), ...sent };
    return { ...row, notes: tidy(row.notes) };
  });
  const groups = rows.map((r: any) => r.superset_group_id);
  rows.forEach((r: any, i: number) => {
    if (groups[i] !== groups[i - 1] && groups[i] !== groups[i + 1]) r.superset_group_id = null;
  });
  return { rows, note: note === undefined ? day.note : tidy(note) };
}

(DB_URL ? describe : describe.skip)('PLAN-DAYS-SAVE', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const audit = new AuditService(prisma);
  const coaches = new CoachService(prisma, audit, new ConsentService(prisma, audit), scope);
  let app: INestApplication;

  const [K, O, F, S, T, W]: string[] = Array.from({ length: 6 }, () => randomUUID());
  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const staff = [K, O, F, S, T].includes(id) ? ('coach' as const) : ('student' as const);
    const role = id === W ? ('owner' as const) : staff;
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    return id;
  };
  /** A client of `coach` with one day on Wednesday. */
  const one = async (rows: any[] = DAY, coach = K): Promise<[string, string]> => {
    const client_id = await person(coach);
    const own = { coach_id: coach, name: 'Full body A', type: 'strength' as const };
    const data = { ...own, exercises: { create: rows } };
    const { id } = await prisma.workoutPlan.create({ data });
    const day = { client_id, scheduled_for: '2026-10-14T00:00:00Z' };
    return [client_id, (await builder.assignPlan(coach, id, day)).id];
  };
  const seat = (client_id: string) =>
    prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id } });
  const moveTo = (coach_id: string, id: string) =>
    prisma.user.update({ where: { id }, data: { coach_id } });

  type Call = { who?: string; role?: string; key?: string };
  const call = async (method: string, at: string, sent?: object, as: Call = {}) => {
    const { who = K, role = who === W ? 'owner' : 'coach', key = randomUUID() } = as;
    const from = { authorization: `${who} ${role}`, 'x-forwarded-for': '203.0.113.7' };
    const headers = { ...from, 'content-type': 'application/json', 'idempotency-key': key };
    const body = sent && JSON.stringify(sent).replace('"1e999"', '1e999');
    const res = await fetch(`${await app.getUrl()}/coach/clients/${at}`, { method, headers, body });
    return { status: res.status, ...((await res.json()) as any) };
  };
  const read = async (client: string, id: string, as?: Call) => {
    const { days = [] } = await call('GET', `${client}/plan-days`, undefined, as);
    return days.find((d: any) => d.id === id);
  };
  const save = (client: string, id: string, body: object, as?: Call) =>
    call('PUT', `${client}/plan-days/${id}`, body, as);
  /** Reads the day and saves what `make` asks for on it. */
  const change = async (client: string, id: string, make: (day: any) => object, as?: Call) => {
    const before = await read(client, id);
    return {
      ...(await save(client, id, { version: before.version, ...make(before) }, as)),
      before,
    };
  };
  /** The same with the whole list as it stands and changes by number. */
  const edit = (client: string, id: string, over: object, more: object = {}, as?: Call) =>
    change(client, id, (d) => ({ exercises: list(d, over), ...more }), as);

  const copyOf = (assignment_id: string) =>
    prisma.clientWorkoutAssignmentSnapshot.findFirstOrThrow({ where: { assignment_id } });
  const column = async (id: string) => (await copyOf(id)).coach_edits_json as any;
  const write = (assignment_id: string, data: object) =>
    prisma.clientWorkoutAssignmentSnapshot.update({ where: { assignment_id }, data });
  const audited = (target_user_id: string) =>
    prisma.auditLog.findMany({
      where: { action: 'coach.plan_day_changed', target_user_id },
      orderBy: { created_at: 'asc' },
    });
  /** Everything stored of a client's days, and how many changes the audit log knows. */
  const stored = async (client_id: string) => {
    const all = { where: { client_id }, include: { snapshot: true } };
    const days = await prisma.clientWorkoutAssignment.findMany(all);
    return JSON.stringify([days, (await audited(client_id)).length]);
  };
  /** Nothing of the client's days changes while `work` runs. */
  const untouched = async <X>(client: string, work: () => Promise<X>) => {
    const before = await stored(client);
    const out = await work();
    expect(await stored(client)).toBe(before);
    return out;
  };

  beforeAll(async () => {
    const real = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'nextTick'];
    const clock = ['setImmediate', 'clearImmediate', 'queueMicrotask', 'performance', 'hrtime'];
    jest.useFakeTimers({ now: new Date(NOW), doNotFake: stub([...real, ...clock]) });
    for (const id of [K, O, F, W]) await person(null, id);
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
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    jest.useRealTimers();
  });

  const none: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
  const workouts = new WorkoutService(prisma, none, none);
  const setsOf = (plan_assignment_id: string, numbers: number[]) =>
    numbers.map((plan_order) => ({
      ...{ exercise_name: `n${plan_order}`, muscle_group: 'legs', sets_completed: 1 },
      ...{ reps_per_set: [8], weight_per_set: [0], plan_assignment_id, plan_order },
    }));
  const log = async (A: string, id: string, ...numbers: number[]) => {
    const data = { workout_name: 'Day', workout_type: 'strength', exercises: setsOf(id, numbers) };
    const w = await workouts.createWorkout(A, stub(data));
    const asks = w.exercises.map((e) => [e.plan_order, e.asked_sets, e.asked_count]);
    return { id: w.id, asks: asks.sort((a, b) => Number(a[0] ?? 0) - Number(b[0] ?? 0)) };
  };
  const finish = (A: string, id: string) =>
    builder.completeAssignment(A, id, stub({ idempotency_key: 'k' }));
  const NOASK = [null, null, null];

  it('two saves and a note through the real door, trained on the first save: the day, its asks, each key again', async () => {
    const [A, id] = await one();
    const keys = [randomUUID(), randomUUID(), randomUUID()];
    const at = (n: number) => ({ key: keys[n] });
    const a = await edit(A, id, { 1: { sets: 4 } }, { note: 'Four' }, at(0));
    const b = await edit(A, id, { 6: { sets: 5 } }, { note: 'Five' }, at(1));
    const c = await change(A, id, () => ({ note: 'Six' }), at(2));
    expect([of(a.day, 'order'), of(b.day, 'order'), of(c.day, 'order')]).toEqual([
      [6, 7, 8, 9],
      [10, 11, 12, 13],
      [10, 11, 12, 13],
    ]);
    const w = await log(A, id, 1, 6, 7, 10);
    expect(w.asks).toEqual([
      [1, 3, 10],
      [6, 4, 10],
      [7, 3, 10],
      [10, 5, 10],
    ]);
    await workouts.updateWorkout(A, w.id, stub({ exercises: setsOf(id, [6, 7]) }));
    await finish(A, id);
    const done = await read(A, id);
    expect(done).toMatchObject({ state: 'done', kept_earlier: true, note: 'Four' });
    expect([of(done, 'order'), of(done, 'sets')]).toEqual([
      [6, 7, 8, 9],
      [4, 3, 3, 3],
    ]);
    const mine: any = await builder.getMyAssignment(A, id);
    expect(mine.coach_changes).toEqual({
      ...{ by: K, note_by: K, removed: [] },
      rows: [{ order: 6, was: { sets: 3 } }],
    });
    const old = { version: a.before.version, note: 'Never' };
    for (const n of [0, 1, 2]) {
      const again = await untouched(A, () => save(A, id, old, at(n)));
      expect(again).toEqual({
        ...{ status: 200, change_id: keys[n], day: done, changed: [id], stayed: [] },
      });
    }
    const late = await untouched(A, () => save(A, id, { version: done.version, note: 'x' }));
    expect(late.code).toBe('day_done');
    // The workout is corrected to the numbers that stood: that day comes back, with the note written alone.
    await workouts.updateWorkout(A, w.id, stub({ exercises: setsOf(id, [10]) }));
    const back = await read(A, id);
    expect(back).toMatchObject({ kept_earlier: false, note: 'Six' });
    expect([of(back, 'order'), of(back, 'sets')]).toEqual([
      [10, 11, 12, 13],
      [5, 3, 3, 3],
    ]);
  });

  it('an old day without a copy, saved, trained as it was before: the first rows and their asks', async () => {
    const [A, id] = await one();
    await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
    const before = await read(A, id);
    await edit(A, id, { 1: { sets: 9 } }, { note: 'Nine' });
    const { asks } = await log(A, id, 1, 5);
    expect(asks).toEqual([
      [1, 3, 10],
      [5, 3, 30],
    ]);
    await finish(A, id);
    const done = await read(A, id);
    expect(seen(done)).toEqual(seen(before));
    expect([done.note, done.kept_earlier, of(done, 'order')]).toEqual([null, true, [1, 2, 4, 5]]);
  });

  describe.each([
    ['the exercises', true],
    ['a note alone', false],
  ])('LS C4 of round 1: %s saved, the plan in the library changes, the day is taken off', (_w, rows) => {
    it.each([
      ['with a copy, plan first', true, true],
      ['with a copy, removal first', true, false],
      ['without a copy, plan first', false, true],
      ['without a copy, removal first', false, false],
    ])('%s: no ask of another exercise, and the day comes back as saved', async (_n, copy, first) => {
      const [A, id] = await one();
      const where = { id };
      const { workout_plan_id: plan } = await prisma.clientWorkoutAssignment.findUniqueOrThrow({
        where,
      });
      if (!copy) {
        await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
      }
      const saved = rows
        ? await edit(A, id, { 1: { sets: 4 } })
        : await change(A, id, () => ({ note: 'Easy' }));
      expect(saved.status).toBe(200);
      const grown = Array.from({ length: 12 }, (_, i) => exercise(i + 1, OWN.exercise_external_id, { sets: 11 }));
      const grow = () => builder.setExercises(K, plan, stub(grown));
      const who = { actorId: K, tenantId: K, clientId: A };
      if (first) await grow();
      const off = await prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [id] }));
      expect(off).toEqual({ removed: 1, kept: 0 });
      if (!first) await grow();
      const { asks } = await log(A, id, 1, 2, 3, 6, 7, 12);
      const real = asks.filter(([n]) => n !== null);
      expect(real).toEqual(
        rows
          ? [
              [6, 4, 10],
              [7, 3, 10],
            ]
          : [
              [1, 3, 10],
              [2, 3, 10],
            ],
      );
      expect(asks.filter(([n]) => n === null)).toEqual(Array(4).fill(NOASK));
      await finish(A, id);
      const done = await read(A, id);
      expect(of(done, 'order')).toEqual(of(saved.day, 'order'));
      expect(of(done, 'exercise_external_id')).toEqual(of(saved.day, 'exercise_external_id'));
      expect(of(done, 'sets')).toEqual(of(saved.day, 'sets'));
      expect(of(done, 'weight_lbs')).toEqual(of(saved.day, 'weight_lbs'));
      expect(done.state).toBe('done');
    });
  });

  it('Roman, then a note alone through the door: told once, and the count stands after a removal and a finish', async () => {
    const [A, id] = await one();
    await prisma.$transaction(async (tx) => {
      const { fingerprint } = stub<any>(await builder.readAssignmentPrescription(tx, id));
      const counts = { expectedFingerprint: fingerprint, sets: new Map([[1, 2]]) };
      expect(await builder.replaceAssignmentSets(tx, id, counts)).toMatchObject({ ok: true });
    });
    const rule = { rule_key: 'volume', rule_version: 1, severity: 'moderate', roman_text: 'Less' };
    const applied = { exercises: [{ order: 1, sets_before: 3, sets_after: 2 }] };
    const decided = { status: 'approved', decided_at: new Date(), applied_change: applied };
    const about = { coach_id: K, client_id: A, assignment_id: id, base_fingerprint: 'x' };
    const data = { ...rule, ...decided, ...about, signals: {}, proposed_change: {} };
    await prisma.workoutAdjustmentProposal.create({ data: stub(data) });
    const { day } = await change(A, id, () => ({ note: 'Easy' }));
    expect(day.exercises[0]).toMatchObject({ sets: 2, was: { sets: 3 } });
    const mine: any = await builder.getMyAssignment(A, id);
    expect(mine.coach_changes).toMatchObject({ by: null, note_by: K, removed: [] });
    expect(mine.coach_changes.rows).toMatchObject([{ order: 1, was: { sets: 3 } }]);
    const who = { actorId: K, tenantId: K, clientId: A };
    await prisma.$transaction((tx) => takeOffPlan(tx, who, { workoutIds: [id] }));
    expect((await log(A, id, 1, 2)).asks).toEqual([
      [1, 2, 10],
      [2, 3, 10],
    ]);
    await finish(A, id);
    expect(of(await read(A, id), 'sets')).toEqual([2, 3, 3, 3]);
  });
});
