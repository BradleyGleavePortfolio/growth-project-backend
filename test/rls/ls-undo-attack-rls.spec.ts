/**
 * PLAN-DAYS-SAVE-BE, PLAN-DAYS-LATER-BE and PLAN-DAYS-UNDO-BE: PUT /coach/clients/:clientId/plan-days/:id and POST
 * .../plan-days/undo on the replayed migration chain: the real services and the route as WorkoutBuilderModule registers it,
 * over HTTP with the API's own checks of the request and its own error answers; only the login is a stand-in. Races hold
 * one transaction open until the other one waits.
 * Fictional people: head coaches K and O, F (the former coach), S and T of K's team (S seated for the client asked
 * about), W, an owner. The clock: Wednesday 2026-10-14 18:00 UTC.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from "crypto";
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
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderModule } from '../../src/workout-builder/workout-builder.module';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('ls-undo-attack: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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
  const log = [{ emit: 'event' as const, level: 'query' as const }];
  const prisma = new PrismaService({ datasources: { db: { url } }, log });
  let queries = 0;
  stub<any>(prisma).$on('query', () => (queries += 1));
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
    return [client_id, await single(client_id, rows, coach)];
  };
  const single = async (client_id: string, rows: any[], coach = K) => {
    const own = { coach_id: coach, name: 'Full body A', type: 'strength' as const };
    const data = { ...own, exercises: { create: rows } };
    const { id } = await prisma.workoutPlan.create({ data });
    const day = { client_id, scheduled_for: '2026-10-14T00:00:00Z' };
    return (await builder.assignPlan(coach, id, day)).id;
  };
  /** A program, Tuesday and Friday, on the client's plan as the library or a package puts it there: its days, in order. */
  const program = async (
    clientId: string,
    source: 'bulk_assign' | 'package',
    weeks: number,
    rows: any[],
  ) => {
    const own = { coach_id: K, name: 'Strength base', owner_user_id: K, weeks, days_per_week: 2 };
    const { id: masterProgramId } = await prisma.workoutProgram.create({ data: own });
    const plan = { coach_id: K, name: 'Full body A', type: 'strength' as const, is_template: true };
    for (let day = 0; day < weeks * 2; day++) {
      const at = { program_id: masterProgramId, week_index: day >> 1, day_index: day % 2 ? 4 : 1 };
      await prisma.workoutPlan.create({ data: { ...plan, ...at, exercises: { create: rows } } });
    }
    const by = { tenantCoachId: K, actingUserId: K, authorKind: 'coach' as const };
    const startAt = new Date('2026-10-19T00:00:00Z');
    const what = { masterProgramId, clientId, source, startAt, deliveryKey: randomUUID() };
    const { program_id } = await new ProgramDeliveryService(prisma).deliver({ ...what, ...by });
    const days = await prisma.clientWorkoutAssignment.findMany({
      where: { client_id: clientId, workout_plan: { program_id } },
      orderBy: { scheduled_for: 'asc' },
    });
    return days.map((d) => d.id);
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

  const undo = (client: string, change_id: string, ids: string[], as?: Call) =>
    call('POST', `${client}/plan-days/undo`, { change_id, ids }, as);
  /** The client logs a set of the exercise with this number, on the phone. */
  const trained = (client: string, plan_assignment_id: string, plan_order: number) => {
    const none: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
    const set = { exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1, plan_order };
    const exercises = [{ ...set, reps_per_set: [8], weight_per_set: [0], plan_assignment_id }];
    const data = { workout_name: 'Day', workout_type: 'strength', exercises };
    return new WorkoutService(prisma, none, none).createWorkout(client, stub(data));
  };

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

  jest.setTimeout(300_000);
  const say = (...a: unknown[]) => process.stdout.write(`LS| ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
  const lib = () => jest.requireActual('../../src/workout-builder/plan-day-edits');
  const later = () => jest.requireActual('../../src/workout-builder/plan-day-later');
  const set = (id: string, data: object) => prisma.clientWorkoutAssignment.update({ where: { id }, data });
  const shown = async (client: string, id: string) => {
    const { version: _version, exercises, ...day } = await read(client, id);
    const rows = exercises.map(({ order: _order, ...row }: any) => row);
    return { ...day, rows, told: (await builder.getMyAssignment(client, id)).coach_changes };
  };
  /** The stored text of the exercises without their numbers, digit by digit, and the note. */
  const raw = async (ids: string[]) =>
    prisma.$queryRaw<any[]>`
      SELECT a."id", a."client_note" AS note, (SELECT jsonb_agg(x.v - 'order' ORDER BY x.n)::text
        FROM jsonb_array_elements(s."exercises_json"::jsonb) WITH ORDINALITY AS x(v, n)) AS rows
      FROM "ClientWorkoutAssignment" a JOIN "ClientWorkoutAssignmentSnapshot" s ON s."assignment_id" = a."id"
      WHERE a."id" = ANY(${ids}::text[]) ORDER BY a."id"`;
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
  const heldOpen = async (first: () => Promise<any>, other: () => Promise<any>) => {
    const real = audit.writeTx.bind(audit);
    let [reached, go] = [() => {}, () => {}];
    const inside = new Promise<void>((next) => (reached = next));
    const gate = new Promise<void>((next) => (go = next));
    jest.spyOn(audit, 'writeTx').mockImplementationOnce(async (...row) => {
      reached();
      await gate;
      await real(...row);
    });
    const a = first();
    await Promise.race([inside, a]);
    const b = other();
    const wait = await waited();
    go();
    return [wait, await a, await b];
  };
  let seed = 4711;
  const r = () => (seed = (seed * 48271) % 2147483647) / 2147483647;
  const pick = <X>(...from: X[]): X => from[Math.floor(r() * from.length)];

  it('LS1 weights with all their digits: the change goes back and every digit is as before', async () => {
    const weight = (i: number) =>
      [i * 1.25 * 2.2046226218487757, Math.random() * 500, i / 3, 0.1 + 0.2, i * 2.5 * 2.20462262185][i % 5];
    const rows = Array.from({ length: 150 }, (_, i) => exercise(i + 1, SQUAT, { weight_lbs: weight(i) }));
    let [stayed, digits, version] = [0, 0, 0];
    for (let round = 0; round < 4; round++) {
      const [A, id] = await one(rows);
      const twin = await single(A, rows);
      const before = await raw([id, twin]);
      const day = await read(A, id);
      const exercises = day.exercises.map((e: any, i: number) => ({ from: e.order, weight_lbs: weight(i + round * 7 + 1), sets: 5 }));
      const out = await save(A, id, { version: day.version, exercises, also: [twin] });
      expect([out.status, out.changed.length]).toEqual([200, 2]);
      for (const d of [id, twin]) if ((await column(d)).last.version !== (await read(A, d)).version) version++;
      const back = await undo(A, out.change_id, [id, twin]);
      stayed += back.stayed.length;
      const after = await raw([id, twin]);
      if (JSON.stringify(after) !== JSON.stringify(before)) digits++;
    }
    say('LS1 weights 1200: days that stayed', stayed, 'days with another version than kept', version, 'rounds with another digit', digits);
    expect([stayed, version, digits]).toEqual([0, 0, 0]);
  });

  it('LS2 begun on the server, and trained without a finish', async () => {
    const [A, id] = await one();
    const { change_id } = await edit(A, id, { 1: { sets: 4 } });
    await set(id, { started_at: new Date() });
    await trained(A, id, 6);
    const out = await undo(A, change_id, [id]);
    say('LS2 started_at set and a set logged, not finished:', out);
    await builder.completeAssignment(A, id, stub({ idempotency_key: randomUUID() }));
    const now = await read(A, id);
    say('LS2 after the finish', now.state, now.exercises[0].sets, 'kept_earlier', now.kept_earlier);
    expect([now.state, now.exercises[0].sets]).toEqual(['done', 4]);
  });

  it('LS3 Roman counted before the change: what coach and client read before and after the way back', async () => {
    const [A, id] = await one();
    await set(id, { client_note: '  From the plan ' });
    const fp = async () => stub<any>(await builder.readAssignmentPrescription(prisma, id)).fingerprint;
    const base = await fp();
    await prisma.$transaction((tx) =>
      builder.replaceAssignmentSets(tx, id, { expectedFingerprint: base, sets: new Map([[1, 2]]) }));
    const by = { assignment_id: id, client_id: A, coach_id: K, status: 'approved' };
    const text = { severity: 'moderate', base_fingerprint: 'f', roman_text: 't', rule_key: 'r' };
    const rest = { rule_version: 1, signals: {}, proposed_change: {}, decided_at: new Date() };
    const applied_change = { exercises: [{ order: 1, sets_before: 3, sets_after: 2 }], client_reason: 'Easy week.' };
    await prisma.workoutAdjustmentProposal.create({ data: stub({ ...by, ...text, ...rest, applied_change }) });
    const mine = async () => {
      const m: any = await builder.getMyAssignment(A, id);
      return { sets: m.exercises.map((e: any) => [e.order, e.sets]), roman: m.roman_adjusted_sets, told: m.coach_changes, note: m.client_note };
    };
    const [before, client, stored0, print] = [await shown(A, id), await mine(), await raw([id]), await fp()];
    const { change_id } = await change(A, id, (d) => ({ exercises: list(d, { 1: OWN }).slice(0, 2), note: 'x' }));
    const back = await undo(A, change_id, [id]);
    const after = await shown(A, id);
    say('LS3 client before', client);
    say('LS3 client after ', await mine());
    say('LS3 Roman open proposal fits still', (await fp()) === print);
    expect([back.back, await raw([id])]).toEqual([[id], stored0]);
    expect({ ...after, told: null }).toEqual({ ...before, told: null });
  });

  it('LS4 1 and 201 days: queries and time, also with 30 full versions on each day', async () => {
    const rows = Array.from({ length: 8 }, (_, i) => exercise(i + 1, [SQUAT, FRONT, PUSH, 'plank'][i % 4], { notes: 'Slow and deep, three seconds down', weight_lbs: 100 + i }));
    const counts: any[] = [];
    for (const [days, heavy] of [[1, false], [24, false], [201, false], [201, true]] as const) {
      const A = await person(K);
      const plan = { coach_id: K, name: 'Full body A', type: 'strength' as const };
      const { id: planId } = await prisma.workoutPlan.create({ data: { ...plan, exercises: { create: rows } } });
      const ids: string[] = [];
      for (let i = 0; i < days; i++) {
        const at = new Date(Date.parse('2026-10-14T00:00:00Z') + i * 86_400_000).toISOString();
        ids.push((await builder.assignPlan(K, planId, { client_id: A, scheduled_for: at })).id);
      }
      const before = await raw(ids);
      const out = await edit(A, ids[0], { 1: { ...OWN, sets: 5 } }, { also: ids.slice(1), note: 'Easy' });
      expect(out.changed.length).toBe(days);
      if (heavy) {
        await prisma.$executeRaw`
          UPDATE "ClientWorkoutAssignmentSnapshot" s SET "coach_edits_json" = jsonb_set(s."coach_edits_json"::jsonb, '{versions}',
            (SELECT jsonb_agg(jsonb_set(s."coach_edits_json"::jsonb->'versions'->0, '{change_id}', to_jsonb('old' || g)) ORDER BY g) FROM generate_series(1, 29) g)
            || (s."coach_edits_json"::jsonb->'versions'))
          WHERE s."assignment_id" = ANY(${ids}::text[])`;
      }
      queries = 0;
      const t = performance.now();
      const back = await undo(A, out.change_id, [...ids].reverse());
      const ms = Math.round(performance.now() - t);
      await new Promise((next) => setTimeout(next, 200));
      counts.push({ days, heavy, status: back.status, back: back.back?.length, queries, ms });
      if (back.status === 200) expect(await raw(ids)).toEqual(before);
      const [row] = (await audited(A)).slice(-1);
      if (back.status === 200) expect(row.metadata).toMatchObject({ days, undo: true, note: true, exercises: true });
    }
    say('LS4', counts);
    expect(new Set(counts.slice(0, 3).map((c) => c.queries)).size).toBe(1);
    expect(counts.map((c) => c.status)).toEqual([200, 200, 200, 200]);
  });

  it('LS5 two changes taken back in the wrong order and the right one', async () => {
    const [A, id] = await one();
    const days = [id, await single(A, DAY), await single(A, DAY)];
    const zero = await raw(days);
    const first = await edit(A, id, { 1: OWN }, { also: days.slice(1), note: 'One' });
    const mid = await raw(days);
    const second = await edit(A, days[1], { 6: { sets: 9 } }, { also: [days[2]] });
    const a = await undo(A, first.change_id, days);
    expect([a.back, a.stayed]).toEqual([[id], days.slice(1)]);
    const b = await undo(A, second.change_id, days);
    expect([b.back, b.stayed]).toEqual([days.slice(1), [id]]);
    const now = await raw(days);
    const of1 = (all: any[], one: string) => all.find((x) => x.id === one);
    expect(of1(now, id)).toEqual(of1(zero, id));
    for (const d of days.slice(1)) expect(of1(now, d)).toEqual(of1(mid, d));
    const c = await untouched(A, () => undo(A, first.change_id, days));
    say('LS5 the first change again after the second went back:', c.back.length, 'back', c.stayed.length, 'stayed');
    // The ids of another save, in upper case, made up: all stay, nothing written.
    const odd = await untouched(A, () => undo(A, second.change_id.toUpperCase(), days));
    const upper = await untouched(A, () => undo(A, randomUUID(), days.map((d) => d.toUpperCase())));
    expect([odd.back, upper.back, upper.status]).toEqual([[], [], 200]);
  });

  it('LS6 at once: the same key twice, two keys, a save and an undo, a removal and an undo, in both orders', async () => {
    const start = async () => {
      const [A, id] = await one();
      const twin = await single(A, DAY);
      const zero = await raw([id, twin]);
      const saved = await edit(A, id, { 1: { sets: 4 } }, { also: [twin], note: 'Easy' });
      const key = randomUUID();
      return { A, id, twin, zero, saved, back: (as: Call = { key }, ids = [twin, id]) => () => undo(A, saved.change_id, ids, as) };
    };
    const x = await start();
    const [w1, a, b] = await heldOpen(x.back(), x.back(undefined, [x.twin, x.id]));
    expect([w1, a.back, b]).toEqual([true, [x.twin, x.id], a]);
    expect([(await audited(x.A)).length, await raw([x.id, x.twin])]).toEqual([2, x.zero]);
    const y = await start();
    const [w2, c, d] = await heldOpen(y.back({ key: randomUUID() }), y.back({ key: randomUUID() }));
    expect([w2, c.back.length, d.back, d.stayed.length, (await audited(y.A)).length]).toEqual([true, 2, [], 2, 2]);
    // A save of one of the days first, then the undo; and the other way round.
    const z = await start();
    const day = await read(z.A, z.twin);
    const body = { version: day.version, exercises: list(day, { 6: { sets: 7 } }) };
    const [w3, s, u] = await heldOpen(() => save(z.A, z.twin, body), z.back());
    expect([w3, s.status, u.back, u.stayed]).toEqual([true, 200, [z.id], [z.twin]]);
    expect((await read(z.A, z.twin)).exercises[0].sets).toBe(7);
    const v = await start();
    const vday = await read(v.A, v.twin);
    const [w4, u4, s4] = await heldOpen(v.back(), () => save(v.A, v.twin, { version: vday.version, exercises: list(vday, { 6: { sets: 7 } }) }));
    expect([w4, u4.back.length, s4.status, s4.code]).toEqual([true, 2, 409, 'day_changed']);
    expect(await raw([v.id, v.twin])).toEqual(v.zero);
    // The day is taken off the plan.
    const q = await start();
    const off = (A: string, d: string) => (tx: any) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [d] });
    let undone: Promise<any> | undefined;
    const w5 = await prisma.$transaction(async (tx) => {
      await off(q.A, q.twin)(tx);
      undone = q.back()();
      return waited();
    });
    const u5 = await undone;
    expect([w5, u5.status, u5.back, u5.stayed]).toEqual([true, 200, [q.id], [q.twin]]);
    const p = await start();
    const [w6, u6, gone] = await heldOpen(p.back(), () => prisma.$transaction(off(p.A, p.twin)));
    expect([w6, u6.back.length, gone.removed]).toEqual([true, 2, 1]);
  });

  it('LS7 a storm: saves over all days, undos in the opposite order, finishes, skips: no 500, no half day', async () => {
    const tally: Record<string, number> = {};
    for (let round = 0; round < 6; round++) {
      const [A, id] = await one();
      const days = [id];
      for (let i = 0; i < 11; i++) days.push(await single(A, DAY));
      const zero = await raw(days);
      const first = await edit(A, id, { 1: { sets: 4 } }, { also: days.slice(1), note: 'Easy' });
      const one1 = await raw(days);
      const [d1, d2] = [await read(A, days[3]), await read(A, days[7])];
      const key = randomUUID();
      const work: [string, () => Promise<any>][] = [
        ['undo', () => undo(A, first.change_id, [...days].reverse(), { key })],
        ['undo', () => undo(A, first.change_id, [...days].reverse(), { key })],
        ['undo', () => undo(A, first.change_id, days)],
        ['save', () => save(A, days[3], { version: d1.version, exercises: list(d1, { 6: { sets: 8 } }), also: [...days].reverse().filter((d) => d !== days[3]) })],
        ['save', () => save(A, days[7], { version: d2.version, exercises: list(d2, { 6: { sets: 9 } }), also: days.filter((d) => d !== days[7]) })],
        ['finish', async () => ({ status: await builder.completeAssignment(A, days[5], stub({ idempotency_key: 'k' })).then(() => 200, (e) => e.name) })],
        ['skip', async () => ({ status: await builder.updateAssignment(A, days[9], { skip: true }).then(() => 200, (e) => e.name) })],
      ];
      work.sort(() => Math.random() - 0.5);
      const done = await Promise.all(work.map(async ([name, go]) => [name, await go()] as const));
      for (const [name, out] of done) {
        const what = `${name} ${out.status} ${out.code ?? ''}`.trim();
        tally[what] = (tally[what] ?? 0) + 1;
        expect([what, typeof out.status === 'number' && out.status < 500]).toEqual([what, true]);
      }
      const now = await raw(days);
      const saves = done.filter(([n, o]) => n === 'save' && o.status === 200).map(([, o]) => o);
      for (const d of days) {
        const edits = await column(d);
        const day = await read(A, d);
        const text = now.find((x) => x.id === d);
        const isZero = JSON.stringify(text) === JSON.stringify(zero.find((x) => x.id === d));
        const isOne = JSON.stringify(text) === JSON.stringify(one1.find((x) => x.id === d));
        const sets = day.exercises[0].sets;
        const bySave = saves.some((s) => s.changed.includes(d)) && [8, 9].includes(sets);
        expect([d, isZero || isOne || bySave]).toEqual([d, true]);
        if (day.state === 'open') expect(edits.last.version).toBe(day.version);
      }
    }
    say('LS7', tally);
  });

  it('LS8 who may: the client left, the new coach, an assistant whose seat ended, a deleted client', async () => {
    const [A, id] = await one();
    await set(id, { client_note: 'From the plan' });
    const zero = [await raw([id]), await shown(A, id)];
    const first = await change(A, id, (d) => ({ exercises: list(d, { 1: { sets: 4 } }), note: 'Easy' }));
    await moveTo(O, A);
    expect((await untouched(A, () => undo(A, first.change_id, [id]))).status).toBe(403);
    expect((await undo(A, first.change_id, [id], { who: O })).back).toEqual([id]);
    await moveTo(K, A);
    expect([await raw([id]), await shown(A, id)]).toEqual(zero);
    const { id: seatId } = await seat(A);
    const mine = await edit(A, id, { [(await read(A, id)).exercises[0].order]: { sets: 6 } }, {}, { who: S });
    expect(mine.status).toBe(200);
    await prisma.subCoachAssignment.update({ where: { id: seatId }, data: { unassigned_at: new Date() } });
    expect((await untouched(A, () => undo(A, mine.change_id, [id], { who: S }))).status).toBe(403);
    expect((await untouched(A, () => undo(A, mine.change_id, [id], { who: T }))).status).toBe(403);
    await prisma.user.update({ where: { id: A }, data: { deleted_at: new Date() } });
    const gone = await undo(A, mine.change_id, [id]);
    say('LS8 a deleted client', gone.status);
    expect(gone.status).toBe(404);
  });

  it('LS9 an old day without a copy, and a day that waits since yesterday', async () => {
    const [A, id] = await one();
    await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
    const before = await shown(A, id);
    const { change_id } = await edit(A, id, { 1: { sets: 4 } }, { note: 'x' });
    expect((await undo(A, change_id, [id])).back).toEqual([id]);
    expect(await shown(A, id)).toEqual(before);
    const [B, old] = await one();
    await set(old, { scheduled_for: new Date('2026-10-13T00:00:00Z') });
    const was = await shown(B, old);
    const c = await edit(B, old, { 1: OWN });
    expect((await undo(B, c.change_id, [old])).back).toEqual([old]);
    expect(await shown(B, old)).toEqual(was);
    say('LS9 state of the old day', was.state);
  });

  it('LS10 the rows under row security: another coach and another client see and write none', async () => {
    const [A, id] = await one();
    const [B] = await one();
    const { change_id } = await edit(A, id, { 1: { sets: 4 } }, { note: 'Easy' });
    await undo(A, change_id, [id]);
    const as = (who: string, role: string, query: (tx: any) => Promise<any>) =>
      prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
        await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role);
        await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: who, role: 'authenticated' }));
        return query(tx);
      });
    const count = (tx: any) => tx.$queryRaw`SELECT count(*)::int AS n FROM "ClientWorkoutAssignmentSnapshot" WHERE "assignment_id" = ${id}`;
    const wipe = (tx: any) => tx.$executeRaw`UPDATE "ClientWorkoutAssignmentSnapshot" SET "coach_edits_json" = NULL WHERE "assignment_id" = ${id}`;
    const out: any = {};
    for (const [name, who, role] of [['O', O, 'coach'], ['T', T, 'coach'], ['B', B, 'student'], ['A', A, 'student'], ['K', K, 'coach']]) {
      out[name] = [
        await as(who, role, count).then((x) => x[0].n, (e) => `refused ${String(e.message).match(/permission denied[^\n"]*/)?.[0] ?? e.code}`),
        await as(who, role, async (tx) => { const n = await wipe(tx); throw new Error(`wrote ${n}`); }).catch((e) => String(e.message).match(/wrote \d+|permission denied[^\n"]*|row-level[^\n"]*/)?.[0] ?? e.code),
      ];
    }
    say('LS10 [seen, written]', out);
    for (const name of ['O', 'T', 'B']) expect([name, out[name][0] === 0 || /refused/.test(out[name][0]), out[name][1] !== 'wrote 1']).toEqual([name, true, true]);
    expect((await column(id)).versions.length).toBe(2);
  });

  it('LS11 a note alone: the known limit writes nothing; a lost key of a note never takes back more', async () => {
    const [A, id] = await one();
    const first = await change(A, id, () => ({ note: 'Easy' }));
    const as = { key: randomUUID() };
    expect((await undo(A, first.change_id, [id], as)).back).toEqual([id]);
    expect((await untouched(A, () => undo(A, first.change_id, [id], as))).back).toEqual([id]);
    await edit(A, id, { 1: { sets: 4 } });
    const again = await untouched(A, () => undo(A, first.change_id, [id], as));
    say('LS11 the same undo of a note after one more save', again);
    expect(again.back).toEqual([]);
    // The late copy of the save itself after its undo.
    const [B, other] = await one();
    const day = await read(B, other);
    const key = randomUUID();
    const body = { version: day.version, note: 'Easy' };
    await save(B, other, body, { key });
    await undo(B, key, [other]);
    const late = await save(B, other, body, { key });
    say('LS11 a late copy of the save of a note after its undo', late.status, late.day?.note ?? null);
    const [C, third] = await one();
    const d3 = await read(C, third);
    const b3 = { version: d3.version, exercises: list(d3, { 1: { sets: 4 } }) };
    await save(C, third, b3, { key });
    await undo(C, key, [third]);
    const late3 = await untouched(C, () => save(C, third, b3, { key }));
    say('LS11 a late copy of the save of exercises after its undo', late3.status, 'sets', late3.day.exercises[0].sets, 'changed', late3.changed.length);
  });

  const NAMES = [SQUAT, 'back-squat', FRONT, PUSH, 'plank', 'my-own-move', 'row', 'curl'];
  const randomRows = (): any[] => {
    const n = 1 + Math.floor(r() * 7);
    const pairs = Array.from({ length: 4 }, () => r() < 0.35);
    let order = 0;
    return Array.from({ length: n }, (_, i) => ({
      exercise_external_id: pick(...NAMES), order: (order += pick(1, 1, 2)), sets: pick(1, 3, 4, 5),
      reps_or_duration_seconds: pick(5, 8, 10, 12, 30), unit: pick('reps', 'reps', 'seconds'),
      weight_lbs: pick(null, 0, 45, 60.5, 0.1 + 0.2, 187.39292285714594), rest_seconds: pick(null, 0, 60, 90),
      superset_group_id: pairs[i >> 1] ? 'ghij'[i >> 1] : null, notes: pick(null, null, 'Slow', '  Deep ', 'SECONDS. Hold'),
      alternative_external_ids: pick([], [], [PUSH], [FRONT, 'row']),
    }));
  };
  const randomList = (rows: any[]) => {
    const fields = () => ({
      ...(r() < 0.3 ? { sets: pick(2, 3, 6) } : {}), ...(r() < 0.3 ? { reps_or_duration_seconds: pick(6, 10, 15), unit: pick('reps', 'seconds') } : {}),
      ...(r() < 0.3 ? { weight_lbs: pick(null, 0, 60, 100.25) } : {}), ...(r() < 0.2 ? { notes: pick(null, 'New') } : {}),
      ...(r() < 0.2 ? { rest_seconds: pick(null, 45) } : {}), ...(r() < 0.25 ? { exercise_external_id: pick(...NAMES) } : {}),
    });
    const out: any[] = rows.filter(() => r() > 0.2).map((row) => ({ from: row.order, ...fields() }));
    if (r() < 0.4) out.push(...out.splice(0, 1));
    while (out.length === 0 || r() < 0.3) out.splice(Math.floor(r() * (out.length + 1)), 0, { exercise_external_id: pick(...NAMES), sets: pick(1, 3), reps_or_duration_seconds: pick(8, 12), unit: 'reps', ...(r() < 0.4 ? { weight_lbs: pick(0, 55) } : {}) });
    return out;
  };

  it('LS12 5,000 random changes in memory, each over three days with a past of their own, taken back', () => {
    const E = lib();
    const strip = (rows: any[]) => rows.map(({ order: _o, ...x }) => x);
    const keep = (e: any) => E.readEdits(JSON.parse(JSON.stringify(e)), 'x');
    const told = (d: any) => {
      const place = (o: number) => d.rows.findIndex((x: any) => x.order === o);
      const { rows, removed } = E.changesOf(d.rows, d.edits, d.roman);
      const c = E.coachChanges(d.rows, d.edits, d.roman);
      return { rows, removed, client: c && { note_by: c.note_by, removed: c.removed, rows: c.rows.map((x: any) => ({ ...x, order: place(x.order) })) } };
    };
    const step = (d: any, key: string, by: string, list: any[] | null, note: string | null) => {
      const c = { id: key, by, at: 'now', note };
      if (!list) return { ...d, note, edits: keep(E.withNewNote(d, c)) };
      const n = E.withNewNumbers(d, E.aloneIsNormal(E.placedRows(d.rows, list)), c);
      return { ...d, rows: n.rows, note, edits: keep(n.edits) };
    };
    const seen = { days: 0, noteAlone: 0, both: 0, exercises: 0, later: 0, laterStayed: 0, sinceStays: 0, withPast: 0, roman: 0, undoOfUndo: 0, clientNullBefore: 0, clientNullAfter: 0, romanOnlyTold: 0 };
    for (let n = 0; n < 5000; n++) {
      const past = (rows: any[]) => {
        let d: any = { rows, note: pick(null, 'Plan', '  Plan '), edits: null, roman: [] };
        const used = new Set(rows.map((x) => x.order));
        for (let k = 0; r() < 0.45 && k < 4; k++) {
          seen.withPast++;
          if (r() < 0.3) {
            const at = Math.floor(r() * d.rows.length);
            const row = d.rows[at];
            const sets = row.sets + 1;
            d = { ...d, rows: d.rows.map((x: any, i: number) => (i === at ? { ...x, sets } : x)), roman: [...d.roman.filter((x: any) => x.order !== row.order), { order: row.order, sets, sets_before: d.roman.find((x: any) => x.order === row.order)?.sets_before ?? row.sets, client_reason: 'Rest' }] };
            seen.roman++;
          } else d = step(d, `p${k}`, pick('kim', 'sam'), r() < 0.3 ? null : randomList(d.rows), pick(d.note, d.note, 'Earlier', null));
          d.rows.forEach((x: any) => used.add(x.order));
        }
        return { d, used };
      };
      const start = randomRows();
      const [a, b, c] = [past(start), past(r() < 0.5 ? JSON.parse(JSON.stringify(start)) : randomRows()), past(randomRows())];
      const alone = r() < 0.2;
      const list = alone ? null : randomList(a.d.rows);
      const note = alone || r() < 0.3 ? pick('Easy', null, 'Hard') : a.d.note;
      const days = [{ ...a, now: step(a.d, 'c1', 'kim', list, note) }];
      if (list) {
        const carry = later().changeFor(a.d.rows, E.placedRows(a.d.rows, list));
        for (const other of [b, c]) {
          const its = carry(other.d.rows, other.d.edits);
          const out = its && E.withNewNumbers(other.d, its, { id: 'c1', by: 'kim', at: 'now', note: other.d.note });
          if (out) days.push({ ...other, now: { ...other.d, rows: out.rows, edits: keep(out.edits) } });
          else seen.laterStayed++;
        }
      }
      seen[alone ? 'noteAlone' : note === a.d.note ? 'exercises' : 'both']++;
      days.forEach(({ d, used, now }, i) => {
        seen.days++;
        if (i) seen.later++;
        const back = E.takenBack(now, 'c1', { id: 'u1', by: 'sam', at: 'then' });
        expect([n, i, !!back]).toEqual([n, i, true]);
        const after = { ...now, ...back, edits: keep(back.edits) };
        expect([n, i, strip(after.rows), after.note]).toEqual([n, i, strip(d.rows), d.note]);
        const [was, is] = [told(d), told(after)];
        expect([n, i, is.rows, is.removed]).toEqual([n, i, was.rows, was.removed]);
        if (!was.client) seen.clientNullBefore++;
        if (!is.client) seen.clientNullAfter++;
        // Where no coach had changed the day the client is told nothing before; afterwards only Roman's own count may show.
        if (was.client) expect([n, i, is.client]).toEqual([n, i, was.client]);
        else if (is.client) {
          seen.romanOnlyTold++;
          expect([n, i, d.edits, d.roman.length > 0, is.client.note_by, is.client.removed, is.client.rows.every((x: any) => x.was && Object.keys(x.was).join() === 'sets')]).toEqual([n, i, null, true, null, [], true]);
        }
        expect([n, i, after.edits.note_by]).toEqual([n, i, d.edits?.note_by ?? null]);
        expect([n, i, after.edits.first]).toEqual([n, i, E.firstGiven(d.rows, d.edits, d.roman)]);
        if (back.rows !== now.rows) {
          now.rows.forEach((x: any) => used.add(x.order));
          expect([n, i, after.rows.some((x: any) => used.has(x.order))]).toEqual([n, i, false]);
        }
        expect([n, i, after.edits.last.version]).toEqual([n, i, E.versionText(after.rows, after.note)]);
        // Changed since: it stays.
        const since = pick(
          () => ({ ...now, note: `${now.note ?? ''}!` }),
          () => ({ ...now, rows: now.rows.map((x: any, k: number) => (k ? x : { ...x, sets: x.sets + 1 })) }),
          () => step(now, 'c2', 'sam', now.rows.map((x: any) => ({ from: x.order })), now.note),
          () => step(now, 'c2', 'sam', null, 'Since'),
        )();
        expect([n, i, E.takenBack(since, 'c1', { id: 'u1', by: 'sam', at: 'then' })]).toEqual([n, i, null]);
        seen.sinceStays++;
        const again = E.takenBack(after, 'u1', { id: 'u2', by: 'sam', at: 'then' });
        expect([n, i, strip(again.rows), again.note, keep(again.edits).note_by]).toEqual([n, i, strip(now.rows), now.note, now.edits.note_by]);
        seen.undoOfUndo++;
      });
    }
    say('LS12', seen);
  });

  it('LS13 60 random changes over HTTP and the database, six days each, taken back: every stored digit as before', async () => {
    const tally = { back: 0, stayedOfSave: 0, notes: 0 };
    for (let n = 0; n < 60; n++) {
      const base = randomRows();
      const [A, id] = await one(base);
      const days = [id];
      for (let i = 0; i < 5; i++) days.push(await single(A, i < 2 ? base : randomRows()));
      await set(id, { client_note: pick(null, 'Plan', '  Plan ') });
      if (r() < 0.4) await change(A, days[1], (d) => ({ exercises: randomList(d.exercises), note: 'By hand' }));
      const all = async () => Promise.all(days.map((d) => shown(A, d)));
      const [zero, was] = [await raw(days), await all()];
      const out = await change(A, id, (d) => ({ exercises: randomList(d.exercises), ...(r() < 0.5 ? { note: pick('Easy', null) } : {}), also: days.slice(1) }));
      expect([n, out.status]).toEqual([n, 200]);
      if (out.changed.length === 0) continue;
      tally.stayedOfSave += out.stayed.length;
      const back = await undo(A, out.change_id, out.changed);
      expect([n, back.back, back.stayed]).toEqual([n, out.changed, []]);
      tally.back += back.back.length;
      expect([n, await raw(days)]).toEqual([n, zero]);
      const now = await all();
      const plain = (d: any) => ({ ...d, told: d.told && { ...d.told, by: null, rows: d.told.rows.map(({ order: _o, ...x }: any) => x) } });
      expect([n, now.map(plain)]).toEqual([n, was.map(plain)]);
    }
    say('LS13', tally);
  });
});
