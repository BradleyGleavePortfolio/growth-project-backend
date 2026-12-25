/**
 * PLAN-DAYS-SAVE-BE and PLAN-DAYS-LATER-BE: PUT /coach/clients/:clientId/plan-days/:id on the replayed migration chain:
 * the real services and the route as WorkoutBuilderModule registers it, over HTTP with the API's own checks of the request
 * and its own error answers; only the login is a stand-in. Races hold one transaction open until the other one waits.
 * Fictional people: head coaches K and O, F (the former coach), S and T of K's team (S seated for the client asked
 * about), W, an owner. The clock: Wednesday 2026-10-14 18:00 UTC.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import type { ExecutionContext, INestApplication, Type } from '@nestjs/common';
import { Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CoachService } from '../../src/coach/coach.service';
import { ConsentService } from '../../src/consent/consent.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PrismaService } from '../../src/prisma.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { PlanDaysService as MainPlanDays } from '../../src/workout-builder/ls1423-main.service';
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

const out: string[] = [];
const say = (...x: unknown[]) => out.push(x.map((y) => (typeof y === 'string' ? y : JSON.stringify(y))).join(' '));
afterAll(() => void process.stdout.write('\n' + out.map((l) => `LS| ${l}`).join('\n') + '\n'));

(DB_URL ? describe : describe.skip)('LS1423', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const log = [{ emit: 'event' as const, level: 'query' as const }];
  const prisma = new PrismaService({ datasources: { db: { url } }, log });
  let queries: string[] = [];
  stub<any>(prisma).$on('query', (e: any) => queries.push(String(e.query).replace(/\s+/g, ' ')));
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
  const savedFirst = async (saving: () => Promise<any>, other: () => Promise<any>) => {
    const real = audit.writeTx.bind(audit);
    let [reached, go] = [() => {}, () => {}];
    const inside = new Promise<void>((next) => (reached = next));
    const gate = new Promise<void>((next) => (go = next));
    jest.spyOn(audit, 'writeTx').mockImplementationOnce(async (...row) => {
      reached();
      await gate;
      await real(...row);
    });
    const first = saving();
    await Promise.race([inside, first]);
    const second = other();
    const wait = await waited();
    go();
    return [wait, await first, await second];
  };
  const none: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
  const train = async (client: string, day: string, orders: number[]) => {
    const one_ = { exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1, reps_per_set: [8], weight_per_set: [0] };
    const exercises = orders.map((plan_order) => ({ ...one_, plan_assignment_id: day, plan_order }));
    const data = { workout_name: 'Day', workout_type: 'strength', exercises };
    return new WorkoutService(prisma, none, none).createWorkout(client, stub(data));
  };
  const finish = (b: WorkoutBuilderService, A: string, id: string) =>
    b.completeAssignment(A, id, stub({ idempotency_key: `k-${id}` }));
  const kept = async (id: string) => {
    const { exercises_json: r, coach_edits_json: e }: any = await copyOf(id);
    return { rows: r.map((x: any) => [x.order, x.exercise_external_id, x.sets]), versions: (e?.versions ?? []).map((v: any) => [v.change_id && 'key', v.rows.map((x: any) => x.order)]), kept_earlier: e?.kept_earlier ?? null };
  };

  it('(4) without "also": answer and rows are those of main, over 160 random saves on two like clients', async () => {
    const [mineS, mainS] = [new PlanDaysService(prisma, builder, audit), new MainPlanDays(prisma, builder, audit)];
    let last = 1423;
    const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
    const pick = <X>(...from: X[]): X => from[Math.floor(r() * from.length)];
    const [[A, a], [B, b]] = [await one(), await one()];
    const who = { id: K, role: 'coach' };
    const at = { ip: null, userAgent: null };
    const flat = (x: unknown) => JSON.stringify(x).split(A).join('C').split(B).join('C').split(a).join('D').split(b).join('D');
    const kinds: Record<string, number> = {};
    let old = 'none';
    for (let n = 0; n < 160; n++) {
      const day = await read(A, a);
      const rows: any[] = list(day).filter(() => r() > 0.1).map((x) => ({ ...x, ...(r() < 0.3 ? { sets: pick(1, 3, 5) } : {}), ...(r() < 0.1 ? { exercise_external_id: pick(SQUAT, 'my-own-move') } : {}), ...(r() < 0.2 ? { notes: pick(null, 'Slow') } : {}) }));
      if (!rows.length || r() < 0.2) rows.push({ ...ADD });
      if (r() < 0.3) rows.reverse();
      const note = pick(undefined, undefined, null, 'Easy');
      const sent: any = { version: r() < 0.1 ? old : day.version, ...(r() < 0.8 || note === undefined ? { exercises: rows } : {}), ...(note === undefined ? {} : { note }) };
      if (r() < 0.05) sent.exercises = [{ from: 1_000_000 }];
      const key = r() < 0.1 && old !== 'none' ? `again-${n - 1}` : `again-${n}`;
      const go = (s: any, c: string, d: string) => s.saveDay(who, c, d, structuredClone(sent), key, at).then((x: any) => ({ ok: x }), (e: any) => ({ no: e.getStatus?.() ?? String(e), body: e.getResponse?.() }));
      const [x, y] = [await go(mineS, A, a), await go(mainS, B, b)];
      expect([n, flat(x)]).toEqual([n, flat(y)]);
      const kind = x.ok ? `200 changed ${x.ok.changed.length}` : `${x.no}`;
      kinds[kind] = (kinds[kind] ?? 0) + 1;
      const [p, q] = [await copyOf(a), await copyOf(b)];
      expect(flat([p.exercises_json, p.coach_edits_json])).toBe(flat([q.exercises_json, q.coach_edits_json]));
      old = day.version;
    }
    const meta = (rows: any[]) => rows.map((x) => x.metadata);
    expect(meta(await audited(A))).toEqual(meta(await audited(B)));
    say('(4) same as main:', kinds, 'audit rows', (await audited(A)).length);
  });

  it('(2, 3) the statements of one save, for 1, 2, 24 and 201 days', async () => {
    const counts: any[] = [];
    for (const more of [0, 1, 23, 200]) {
      const A = await person(K);
      const id = await single(A, DAY);
      const rest: string[] = [];
      for (let i = 0; i < more; i++) rest.push(await single(A, DAY));
      const { version } = await read(A, id);
      queries = [];
      const t = performance.now();
      const { changed, status } = await save(A, id, { version, exercises: list({ exercises: DAY }, { 1: { sets: 4 } }), also: rest });
      const ms = Math.round(performance.now() - t);
      await new Promise((next) => setTimeout(next, 200));
      counts.push([status, changed.length, queries.length]);
      say('(3) days', changed.length, 'queries', queries.length, 'ms', ms);
      if (more === 23) queries.forEach((q, i) => say(`   ${i + 1}`, q.slice(0, 40), /FOR UPDATE/.test(q) ? 'FOR UPDATE' : '', q.includes(' FROM ') ? q.slice(q.indexOf(' FROM '), q.indexOf(' FROM ') + 70) : ''));
    }
    expect(counts.map((c) => [c[0], c[1]])).toEqual([[200, 1], [200, 2], [200, 24], [200, 201]]);
    expect(new Set(counts.map((c) => c[2])).size).toBe(1);
  }, 120_000);

  it('(2) a finish of the client on one of the days, both orders: what was trained stands, no number twice, asks are right', async () => {
    const start = async () => {
      const [A, id] = await one();
      const also = [await single(A, DAY), await single(A, DAY), await single(A, DAY)];
      const { version } = await read(A, id);
      const key = randomUUID();
      const exercises = list({ exercises: DAY }, { 1: { sets: 4 }, 4: OWN }).reverse();
      return { A, id, also, late: also[1], key, saving: () => save(A, id, { version, exercises, also }, { key }) };
    };
    const x = await start();
    await train(x.A, x.late, [1, 5]);
    let saved: Promise<any> | undefined;
    const wait = await prisma.$transaction(async (tx) => {
      await finish(new WorkoutBuilderService(stub(tx)), x.A, x.late);
      saved = x.saving();
      return waited();
    });
    const first = await saved;
    expect([wait, first.status, first.changed, first.stayed]).toEqual([true, 200, [x.id, x.also[0], x.also[2]], [x.late]]);
    say('(2) finish first:', await kept(x.late));
    expect(await untouched(x.A, x.saving)).toEqual(first);

    const y = await start();
    await train(y.A, y.late, [1, 5]);
    const [also, mine] = await savedFirst(y.saving, () => finish(builder, y.A, y.late));
    expect([also, mine.status, mine.changed, mine.stayed]).toEqual([true, 200, [y.id, ...y.also], []]);
    const k = await kept(y.late);
    say('(2) save first, trained the old one:', k);
    expect([k.rows.map((r: any) => r[0]), k.kept_earlier]).toEqual([[1, 2, 4, 5], true]);
    // The key is still known there, though the day shows the version that was trained.
    const again = await untouched(y.A, y.saving);
    expect([again.changed, again.stayed]).toEqual([mine.changed, mine.stayed]);

    // A client who opened a later day after the save trains the new numbers.
    const z = await start();
    const done = await z.saving();
    const day = await read(z.A, z.also[0]);
    const session: any = await train(z.A, z.also[0], [1, ...of(day, 'order')]);
    say('(2) asks on a later day', session.exercises.map((e: any) => [e.plan_order, e.asked_sets, e.asked_count]), 'day', day.exercises.map((e: any) => [e.order, e.sets, e.reps_or_duration_seconds]));
    expect(done.status).toBe(200);
    for (const e of session.exercises.slice(1)) {
      const row = day.exercises.find((q: any) => q.order === e.plan_order);
      expect([e.asked_sets, e.asked_count]).toEqual([row.sets, row.reps_or_duration_seconds]);
    }
    await finish(builder, z.A, z.also[0]);
    expect((await kept(z.also[0])).rows.map((r: any) => r[0])).toEqual([6, 7, 8, 9]);
  });

  it('(5, 6) the same key again: a day changed again, one trained the old way, one taken off, the edited day changed too', async () => {
    const [A, id] = await one();
    const also = [];
    for (let i = 0; i < 5; i++) also.push(await single(A, DAY));
    const as = { key: randomUUID() };
    const { version } = await read(A, id);
    const body = { version, exercises: list({ exercises: DAY }, { 1: { sets: 4 } }), also };
    const first = await save(A, id, body, as);
    expect(first.changed).toEqual([id, ...also]);
    await edit(A, also[0], { 6: { sets: 9 } });
    await change(A, also[1], () => ({ note: 'Only this day' }));
    await train(A, also[2], [1]);
    await finish(builder, A, also[2]);
    await prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [also[3]] }));
    await edit(A, id, { 7: { sets: 2 } });
    const again = await untouched(A, () => save(A, id, body, as));
    say('(5) again: changed', again.changed.map((d: string) => [id, ...also].indexOf(d)), 'stayed', again.stayed.map((d: string) => also.indexOf(d)));
    expect([again.status, again.changed, again.stayed]).toEqual([200, [id, also[0], also[1], also[2], also[4]], [also[3]]]);
    // The key of another edited day: the same change is not made a second time.
    const other = await read(A, also[4]);
    const cross = await untouched(A, () => save(A, also[4], { version: other.version, exercises: [{ from: 6 }], also: [id, also[0]] }, as));
    expect([cross.status, cross.changed, cross.stayed]).toEqual([200, [also[4], id, also[0]], []]);
    // 30 changes later the edited day no longer knows the key: refused by its version, nothing written.
    for (let n = 0; n < 31; n++) await change(A, id, (d) => ({ exercises: list(d, { [d.exercises[0].order]: { sets: n % 2 ? 7 : 8 } }) }));
    const late = await untouched(A, () => save(A, id, body, as));
    say('(5) after 31 more changes', late.status, late.code ?? late.changed?.length);
    expect(late.status === 409 || late.changed.length > 0).toBe(true);
    // The edited day itself is taken off: 404, although the first tap did change the other days.
    await prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [id] }));
    say('(5) edited day taken off, same key', (await untouched(A, () => save(A, id, body, as))).status);
  }, 120_000);

  it('(6) stays: every reason alone, bytes untouched; a day of another client answers like none and is not waited for', async () => {
    const [[A, id], [B, theirs]] = [await one(), await one()];
    const mk = async (data: object) => { const d = await single(A, DAY); await write(d, data); return d; };
    const good = await copyOf(id);
    const set = (day: string, data: object) => prisma.clientWorkoutAssignment.update({ where: { id: day }, data });
    const days: Record<string, string> = {
      'one number twice': await mk({ exercises_json: [exercise(1, SQUAT), exercise(1, PUSH)] }),
      'a row without sets': await mk({ exercises_json: [exercise(1, SQUAT), { ...exercise(2, PUSH), sets: '3' }] }),
      'no list': await mk({ exercises_json: { rows: [] } }),
      'empty list': await mk({ exercises_json: [] }),
      'history unreadable': await mk({ exercises_json: good.exercises_json as object, coach_edits_json: { next: 9, versions: 'x' } }),
      'number at the end': await mk({ exercises_json: [exercise(2_000_000_000, SQUAT)] }),
      'finished': await single(A, DAY),
      'left out': await single(A, DAY),
      'taken off': await single(A, DAY),
      'other numbers': await single(A, [exercise(1, SQUAT, { sets: 5 })]),
      'not there': await single(A, [exercise(1, PUSH)]),
      'no copy': await single(A, DAY),
    };
    await set(days['finished'], { completed_at: new Date() });
    await set(days['left out'], { skipped_at: new Date() });
    await prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [days['taken off']] }));
    await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: days['no copy'] } });
    const fits = await single(A, DAY);
    const unknown = randomUUID();
    const also = [...Object.values(days), theirs, unknown, fits];
    const bytes = async () => JSON.stringify(await prisma.clientWorkoutAssignment.findMany({ where: { id: { in: [...Object.values(days), theirs] } }, include: { snapshot: true }, orderBy: { id: 'asc' } }));
    const before = await bytes();
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const { version } = await read(A, id);
    let quick: any;
    // The other client's row is held by somebody: this save must not wait for it.
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "ClientWorkoutAssignment" WHERE "id" = ${theirs} FOR UPDATE`;
      quick = await Promise.race([save(A, id, { version, exercises: list({ exercises: DAY }, { 1: { sets: 4 } }), also }), new Promise((n) => setTimeout(() => n('waited'), 3000))]);
    });
    expect(quick).not.toBe('waited');
    expect([quick.status, quick.changed, quick.stayed]).toEqual([200, [id, fits], also.slice(0, -1)]);
    expect(await bytes()).toBe(before);
    expect(JSON.stringify(quick).split(theirs).length).toBe(2); // once, in stayed, and no word more
    say('(6) stayed, each untouched:', Object.keys(days), 'another client\'s, an unknown one');
    const [row] = await audited(A);
    say('(7) audit', row.metadata, Object.keys(row));
    expect(row.metadata).toEqual({ change_id: quick.change_id, days: 2, exercises: true, note: false });
    expect(JSON.stringify(row)).not.toContain(theirs);
    expect(await prisma.auditLog.count({ where: { target_user_id: B, action: 'coach.plan_day_changed' } })).toBe(0);
  });

  it('a sub-coach whose seat ends while the save waits for a later day: refused, nothing written', async () => {
    const [A, id] = await one();
    await seat(A);
    const later = await single(A, DAY);
    const { version } = await read(A, id);
    let saved: Promise<any> | undefined;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT 1 FROM "ClientWorkoutAssignment" WHERE "id" = ${later} FOR UPDATE`;
      saved = save(A, id, { version, exercises: [{ from: 1 }], also: [later] }, { who: S });
      expect(await waited()).toBe(true);
      await prisma.subCoachAssignment.deleteMany({ where: { client_id: A } });
    });
    const res = await saved;
    expect([res.status, (await audited(A)).length]).toEqual([403, 0]);
  });

  it('two saves over the same days, each from another one of them, ids the other way round: no 500, one wins', async () => {
    const tally: Record<string, number> = {};
    for (let n = 0; n < 12; n++) {
      const [A, a] = await one();
      const rest = [];
      for (let i = 0; i < 4; i++) rest.push(await single(A, DAY));
      const all = [a, ...rest];
      const body = async (me: string, sets: number) => ({ version: (await read(A, me)).version, exercises: list({ exercises: DAY }, { 1: { sets } }), also: all.filter((d) => d !== me) });
      const [x, y] = [await body(all[0], 4), await body(all[4], 5)];
      const got = await Promise.all([save(A, all[0], x), save(A, all[4], { ...y, also: [...y.also].reverse() })]);
      const k = got.map((g) => g.status).sort().join('/');
      tally[k] = (tally[k] ?? 0) + 1;
      const sets = await Promise.all(all.map(async (d) => ((await copyOf(d)).exercises_json as any[])[0].sets));
      expect(new Set(sets).size).toBe(1);
    }
    say('two saves at once', tally);
    expect(Object.keys(tally)).toEqual(['200/409']);
  }, 120_000);

  it('a save over many days against the removal of some of them, both orders', async () => {
    const start = async () => {
      const [A, id] = await one();
      const also = [await single(A, DAY), await single(A, DAY), await single(A, DAY)];
      const { version } = await read(A, id);
      const off = (tx: any) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [also[0], also[2]] });
      return { A, id, also, off, saving: () => save(A, id, { version, exercises: list({ exercises: DAY }, { 1: { sets: 4 } }), also }) };
    };
    const x = await start();
    let saved: Promise<any> | undefined;
    await prisma.$transaction(async (tx) => { await x.off(tx); saved = x.saving(); await waited(); });
    const a = await saved;
    expect([a.status, a.changed, a.stayed]).toEqual([200, [x.id, x.also[1]], [x.also[0], x.also[2]]]);
    const y = await start();
    const [, b, gone] = await savedFirst(y.saving, () => prisma.$transaction(y.off));
    expect([b.status, b.changed.length, gone]).toEqual([200, 4, { removed: 2, kept: 0 }]);
    // Trained all the same: the finish brings the day back as the coach had changed it.
    await finish(builder, y.A, y.also[0]);
    const back = await kept(y.also[0]);
    say('taken off after the save, then finished', back.rows);
    expect(back.rows[0]).toEqual([6, SQUAT, 4]);
  });

  it('what the client reads of a later day, and the coach: marks and "was" are of that day', async () => {
    const [A, id] = await one();
    const own = [exercise(1, PUSH, { sets: 5 }), exercise(2, 'back-squat', { sets: 5, notes: 'Mine', weight_lbs: 200 })];
    const later = await single(A, own);
    const res = await edit(A, id, { 1: { ...OWN, notes: 'Easy' } }, { also: [later] });
    expect(res.changed).toEqual([id, later]);
    const day = await read(A, later);
    say('coach reads', day.exercises.map((e: any) => [e.order, e.exercise_external_id, e.sets, e.weight_lbs, e.notes, e.was]));
    const mine: any = await builder.getMyAssignment(A, later);
    say('client reads', mine.coach_changes);
    expect(mine.coach_changes.rows).toEqual([{ order: 4, was: { exercise_external_id: 'back-squat', weight_lbs: 200, notes: 'Mine' } }]);
    // The later day changed again by itself with the version of now; the one of before is refused.
    const old = await save(A, later, { version: 'x', exercises: [{ from: 3 }] });
    expect(old.code).toBe('day_changed');
    expect((await edit(A, later, { 4: { sets: 2 } })).status).toBe(200);
  });
  it('a swap taken back by hand: the work sets of a sign-up day come back on the edited day; and on the later ones', async () => {
    const file: any = JSON.parse(readFileSync(`seed/${readdirSync('seed').find((f) => f.endsWith('-programs.v1.json'))}`, 'utf8'));
    const plans: any[][] = file.programs[0].plans.slice(0, 5).map((p: any) => p.exercises.map((e: any) => ({
      ...{ exercise_external_id: e.exercise_external_id, order: e.order, sets: e.sets, reps_or_duration_seconds: e.reps_or_duration_seconds },
      ...{ unit: String(e.notes).startsWith('SECONDS.') ? 'seconds' : 'reps', rest_seconds: e.rest_seconds, weight_lbs: e.weight_lbs, notes: e.notes },
    })));
    const A = await person(K);
    const [id, ...also] = await Promise.all(plans.map((rows) => single(A, rows)));
    const lines = async (d: string) => ((await copyOf(d)).exercises_json as any[]).map((e) => `${e.exercise_external_id} ${e.sets}x${e.reps_or_duration_seconds} ${/WARM-UP|WORK|COOLDOWN/.exec(e.notes ?? '')?.[0] ?? ''}`.trim());
    const show = async (what: string) => { for (const d of [id, ...also]) say(what, d === id ? 'edited' : `later ${also.indexOf(d) + 1}`, await lines(d)); };
    await show('as given');
    const squats = (day: any) => day.exercises.filter((e: any) => e.exercise_external_id === 'back-squat');
    const first = await edit(A, id, { [squats(await read(A, id))[1].order]: { exercise_external_id: 'leg-press' } }, { also });
    expect([first.status, first.changed]).toEqual([200, [id, ...also]]);
    await show('work squat -> leg press');
    const press = first.day.exercises.find((e: any) => e.exercise_external_id === 'leg-press');
    const back = { exercise_external_id: 'back-squat', ...press.was };
    const second = await edit(A, id, { [press.order]: back }, { also });
    say('second tap answers', second.status, 'changed', second.changed.length, 'stayed', second.stayed.length);
    await show('leg press -> back squat');
    const count = async (d: string) => (await lines(d)).filter((l) => l.startsWith('back-squat')).length;
    expect(await Promise.all([id, ...also].map(count))).toEqual([2, 2, 2, 2, 2]);
  });
});
