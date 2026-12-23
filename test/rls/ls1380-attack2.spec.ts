// @ts-nocheck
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
import * as phone from './ls-phone/planDraft';
import { changesOf, keyOf } from '../../src/workout-builder/plan-day-edits';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('plan-days-save-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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
  const log = (...x: any[]) => process.stdout.write('LS| ' + x.map((v) => (typeof v === 'string' ? v : JSON.stringify(v))).join(' ') + '\n');
  const waited = async (many = 1) => {
    for (let i = 0; i < 80; i++) {
      const [{ n }] = await prisma.$queryRaw<{ n: number }[]>`
        SELECT count(*)::int AS n FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (n >= many) return true;
      await new Promise((next) => setTimeout(next, 25));
    }
    return false;
  };
  const raw = async (id: string) =>
    (await prisma.$queryRaw<any[]>`SELECT exercises_json::text AS rows, coach_edits_json::text AS col FROM "ClientWorkoutAssignmentSnapshot" WHERE assignment_id = ${id}`)[0];

  const nap = (ms: number) => new Promise((next) => setTimeout(next, ms));
  const tick = () => Number(process.hrtime.bigint() / 1000000n);
  it('A1 __proto__ and constructor carry nothing in', async () => {
    const [A, id] = await one();
    const { version, exercises } = await read(A, id);
    const rows = exercises.map((e: any) => `{"from":${e.order},"__proto__":{"sets":500,"order":9},"constructor":{"sets":500}}`);
    const headers = { authorization: `${K} coach`, 'content-type': 'application/json', 'idempotency-key': randomUUID() };
    const res = await fetch(`${await app.getUrl()}/coach/clients/${A}/plan-days/${id}`, { method: 'PUT', headers, body: `{"version":"${version}","exercises":[${rows}],"__proto__":{"note":"x"}}` });
    const now = await read(A, id);
    log('A1', res.status, of(now, 'sets'), of(now, 'order'), now.note);
    expect([of(now, 'sets'), of(now, 'order'), now.note]).toEqual([[3, 3, 3, 3], [1, 2, 4, 5], null]);
  });
  it('A2 a finish at any moment of a save: it always goes through, no 500', async () => {
    const got: any = {};
    let most = 0;
    for (let i = 0; i < 40; i++) {
      const [A, id] = await one();
      const day = await read(A, id);
      const mine = save(A, id, { version: day.version, exercises: list(day, { 1: { sets: 7 } }) });
      await nap(i);
      const t0 = tick();
      const f = await builder.completeAssignment(A, id, stub({ idempotency_key: randomUUID() })).then(() => 'fin', (e) => `throws ${e.message}`);
      most = Math.max(most, tick() - t0);
      const out = await mine;
      const now = await read(A, id);
      const k = `${f} ${out.status}${out.code ?? ''} sets ${now.exercises[0].sets} ${now.state}`;
      got[k] = (got[k] ?? 0) + 1;
    }
    log('A2', got, 'longest finish ms', most);
    expect(Object.keys(got).sort()).toEqual(['fin 200 sets 7 done', 'fin 409day_done sets 3 done'].filter((k) => got[k]).sort());
  }, 120000);
  it('A3 Roman at any moment of a save: one of the two, never half, never a deadlock', async () => {
    const got: any = {};
    for (let i = 0; i < 40; i++) {
      const [A, id] = await one();
      const day = await read(A, id);
      const mine = i % 2 ? save(A, id, { version: day.version, exercises: list(day, { 1: { sets: 7 } }) }) : null;
      if (i % 2) await nap(i);
      const roman = prisma.$transaction(async (tx) => {
        const cur = stub<any>(await builder.readAssignmentPrescription(tx, id));
        await nap(i % 5);
        return builder.replaceAssignmentSets(tx, id, { expectedFingerprint: cur.fingerprint, sets: new Map([[cur.exercises[0].order, 2]]) });
      }).then((x: any) => (x.ok ? 'ok' : x.reason), (e) => `throws ${e.code ?? e.message}`);
      if (!mine) await nap(i / 4);
      const out = await (mine ?? save(A, id, { version: day.version, exercises: list(day, { 1: { sets: 7 } }) }));
      const x = await roman;
      const now = await read(A, id);
      const k = `roman ${x} save ${out.status}${out.code ?? ''} sets ${now.exercises[0].sets}`;
      got[k] = (got[k] ?? 0) + 1;
    }
    log('A3', got);
    expect(Object.keys(got).filter((k) => /throws|500/.test(k))).toEqual([]);
    expect(Object.keys(got).filter((k) => /roman ok save 409/.test(k) && !/sets 2/.test(k))).toEqual([]);
  }, 120000);
  it('A4 a changed day, taken off and finished after all, after its plan grew: a set gets its own ask or none', async () => {
    const [A, id] = await one();
    const { day } = await edit(A, id, { 1: { sets: 7 } });
    const { workout_plan_id } = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id } });
    for (const order of [6, 7, 8, 9]) await prisma.workoutPlanExercise.create({ data: { workout_plan_id, ...exercise(order, 'my-other-move', { sets: 9, reps_or_duration_seconds: 99 }) } });
    await prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [id] }));
    await builder.completeAssignment(A, id, stub({ idempotency_key: randomUUID() }));
    const svc = new WorkoutService(prisma, stub({ emit: jest.fn() }), stub({ invalidateForUser: jest.fn() }));
    const exercises = day.exercises.map((e: any) => ({ exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1, reps_per_set: [8], weight_per_set: [0], plan_assignment_id: id, plan_order: e.order }));
    const saved = await svc.createWorkout(A, stub({ workout_name: 'D', workout_type: 'strength', exercises }));
    const got = saved.exercises.map((e: any) => [e.plan_order, e.asked_sets, e.asked_count]);
    log('A4 trained', day.exercises.map((e: any) => [e.order, e.sets, e.reps_or_duration_seconds]), 'asked', got);
    day.exercises.forEach((e: any, i: number) => expect([[null, null, null], [e.order, e.sets, e.reps_or_duration_seconds]]).toContainEqual(got[i]));
  });
  it('A5 one key on two days changes both; a request above the size limit changes nothing; a deleted client is 404', async () => {
    const [A, id] = await one();
    const [B, other] = await one();
    const as = { key: randomUUID() };
    const a = await change(A, id, () => ({ note: 'x' }), as);
    const b = await change(B, other, () => ({ note: 'y' }), as);
    const version = b.day.version;
    const huge = await save(B, other, { version, exercises: Array.from({ length: 200 }, () => ({ ...ADD, notes: 'n'.repeat(500) })) });
    const still = await read(B, other);
    await prisma.user.update({ where: { id: B }, data: { deleted_at: new Date() } });
    const gone = await save(B, other, { version, note: 'z' });
    log('A5', a.status, b.status, 'huge', huge.status, huge.message, still.exercises.length, 'deleted', gone.status);
    expect([a.status, b.status, still.exercises.length, gone.status]).toEqual([200, 200, 4, 404]);
  });
  it('A6 a sub-coach whose seat is closed, with the client still delegated: no door, no save', async () => {
    const [A, id] = await one();
    await seat(A);
    const { version } = await read(A, id);
    await prisma.teamSubCoachAssignment.updateMany({ where: { sub_coach_id: S }, data: { archived_at: new Date() } });
    const door: any = await coaches.getClientWeek(S, A, 'coach').catch((e) => e.getStatus());
    const out = await save(A, id, { version, note: 'S' }, { who: S });
    log('A6', door.can_edit_days ?? door, out.status);
    await prisma.teamSubCoachAssignment.updateMany({ where: { sub_coach_id: S }, data: { archived_at: null } });
    expect([door, out.status]).toEqual([404, 403]);
  });
  it('A7 the answer and the read name nobody: no id of a coach, no word taken back', async () => {
    const [A, id] = await one();
    await seat(A);
    await change(A, id, () => ({ note: 'Secret words' }), { who: S });
    const out = await edit(A, id, { 1: { notes: 'Other' } }, { note: null });
    const text = JSON.stringify([{ ...out, before: 0 }, await read(A, id)]) + JSON.stringify(await builder.getMyAssignment(A, id)) + JSON.stringify(await builder.listMyAssignments(A));
    expect(text).not.toMatch(/Secret words|note_before|versions/);
    expect(text.replace(/assigned_by_coach_id":"[^"]+/g, '')).not.toContain(S);
  });
  it('A8 a day that the client moved while the coach had it open is saved on its new day, and its time of day stays', async () => {
    const [A, id] = await one();
    const { version } = await read(A, id);
    await builder.updateAssignment(K, id, { scheduled_time: '07:30' } as any);
    await builder.updateAssignment(A, id, { scheduled_for: '2026-10-19T00:00:00Z' } as any, new Date(NOW));
    const out = await save(A, id, { version, note: 'x' });
    const row = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id } });
    log('A8', out.status, out.day?.day, row.scheduled_time);
    expect([out.status, out.day.day, row.scheduled_time]).toEqual([200, '2026-10-19', '07:30']);
  });
});
