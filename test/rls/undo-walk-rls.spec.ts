/**
 * PLAN-DAYS-SAVE-BE, PLAN-DAYS-LATER-BE and PLAN-DAYS-UNDO-BE: PUT /coach/clients/:clientId/plan-days/:id and POST
 * .../plan-days/undo on the replayed migration chain: the real services and the route as WorkoutBuilderModule registers it,
 * over HTTP with the API's own checks of the request and its own error answers; only the login is a stand-in. Races hold
 * one transaction open until the other one waits.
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

(DB_URL ? describe : describe.skip)('UNDO-WALK', () => {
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

  const say = (...l: string[]) => l.forEach((x) => process.stdout.write(`WALK> ${x}\n`));
  const NAMES: Record<string, string> = { [SQUAT]: 'squat', 'back-squat': 'squat', [FRONT]: 'front squat', [PUSH]: 'press', 'kettle-row': 'row' };
  const rowText = (r: any) =>
    `${NAMES[r.exercise_external_id] ?? r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? ' s' : ''}` +
    `${r.weight_lbs == null ? '' : ` ${r.weight_lbs} lb`}${r.notes == null ? '' : ` "${r.notes}"`}${r.superset_group_id == null ? '' : ' (superset)'}`;
  const dayTextOf = (d: any) => d.exercises.map(rowText).join('; ');
  const tue = (w: number) => [
    exercise(1, SQUAT, { sets: 4, reps_or_duration_seconds: 10 - w, weight_lbs: 125 + 10 * w, notes: 'Slow down' }),
    exercise(2, PUSH, { reps_or_duration_seconds: 7 + w }),
    exercise(3, 'plank', { unit: 'seconds', reps_or_duration_seconds: 30 }),
  ];
  const fri = (_w: number) => [
    exercise(1, PUSH),
    exercise(2, 'back-squat', { reps_or_duration_seconds: 12, superset_group_id: 'g' }),
    exercise(3, 'kettle-row', { reps_or_duration_seconds: 12, superset_group_id: 'g' }),
  ];
  const sixWeeks = async (clientId: string): Promise<string[]> => {
    const own = { coach_id: K, name: 'Six weeks', owner_user_id: K, weeks: 6, days_per_week: 2 };
    const { id: masterProgramId } = await prisma.workoutProgram.create({ data: own });
    const plan = { coach_id: K, type: 'strength' as const, is_template: true };
    for (let day = 0; day < 12; day++) {
      const at = { program_id: masterProgramId, week_index: day >> 1, day_index: day % 2 ? 4 : 1 };
      const rows = day % 2 ? fri((day >> 1) + 1) : tue((day >> 1) + 1);
      await prisma.workoutPlan.create({ data: { ...plan, name: day % 2 ? 'B' : 'A', ...at, exercises: { create: rows } } });
    }
    const by = { tenantCoachId: K, actingUserId: K, authorKind: 'coach' as const };
    const startAt = new Date('2026-10-19T00:00:00Z');
    const what = { masterProgramId, clientId, source: 'bulk_assign' as const, startAt, deliveryKey: randomUUID() };
    const { program_id } = await new ProgramDeliveryService(prisma).deliver({ ...what, ...by });
    const days = await prisma.clientWorkoutAssignment.findMany({
      where: { client_id: clientId, workout_plan: { program_id } }, orderBy: { scheduled_for: 'asc' },
    });
    return days.map((d) => d.id);
  };
  const WEEKS = ['2026-10-20', '2026-10-27', '2026-11-03', '2026-11-10', '2026-11-17', '2026-11-24'];
  const coachReads = async (A: string) => {
    const out = new Map<string, any>();
    for (const week of WEEKS) for (const d of (await call('GET', `${A}/plan-days?week=${week}`)).days) out.set(d.id, d);
    return out;
  };
  const label = (i: number) => `week ${(i >> 1) + 1} ${i % 2 ? 'Fri' : 'Tue'}`;

  it('six weeks: a swap in every workout, one day changed by hand, the first change taken back', async () => {
    const A = await person(K);
    const ids = await sixWeeks(A);
    const given = await coachReads(A);
    const mon = given.get(ids[0]);
    const swap = { exercise_external_id: FRONT, weight_lbs: 95, notes: 'Easy on the knee' };
    const one = await save(A, ids[0], {
      version: mon.version, note: 'New start',
      exercises: mon.exercises.map((r: any, i: number) => ({ from: r.order, ...(i === 0 ? swap : {}) })),
      also: ids.slice(1),
    });
    expect([one.status, one.changed.length, one.stayed.length]).toEqual([200, 12, 0]);
    const swapped = await coachReads(A);
    const byHand = swapped.get(ids[7]);
    const two = await save(A, ids[7], {
      version: byHand.version,
      exercises: byHand.exercises.map((r: any) => ({ from: r.order, ...(r.order === byHand.exercises[0].order ? { sets: 5 } : {}) })),
    });
    expect([two.status, two.changed]).toEqual([200, [ids[7]]]);
    const after = await coachReads(A);
    const back = await call('POST', `${A}/plan-days/undo`, { change_id: one.change_id, ids });
    expect([back.status, back.back.length, back.stayed]).toEqual([200, 11, [ids[7]]]);
    const now = await coachReads(A);
    say(`tap 1 changed ${one.changed.length}, stayed ${one.stayed.length}; taken back ${back.back.length}, stayed ${back.stayed.map((id: string) => label(ids.indexOf(id)))}`);
    for (const [i, id] of ids.entries()) {
      const [a, b, c] = [given.get(id), after.get(id), now.get(id)];
      say(`${label(i)} | ${dayTextOf(a)} | ${dayTextOf(b)} | ${dayTextOf(c) === dayTextOf(a) ? 'as before' : dayTextOf(c) === dayTextOf(b) ? 'stays: ' + dayTextOf(c) : dayTextOf(c)}`);
      const told = (await builder.getMyAssignment(A, id)).coach_changes;
      const marked = c.exercises.some((r: any) => r.was || r.added) || c.removed.length > 0;
      expect([i, dayTextOf(c) === dayTextOf(a), told === null, marked, c.note]).toEqual([i, i !== 7, i !== 7, i === 7, a.note]);
      if (i === 7) say(`the client reads of it: ${JSON.stringify(told)}`);
    }
  });

  it('a second, lighter one of an exercise that stands there, on every Tuesday, and taken back', async () => {
    const A = await person(K);
    const ids = await sixWeeks(A);
    const [given, tuesdays] = [await coachReads(A), ids.filter((_, i) => i % 2 === 0)];
    const first = given.get(ids[0]);
    const light = { exercise_external_id: SQUAT, sets: 2, reps_or_duration_seconds: 15, unit: 'reps', weight_lbs: 65, rest_seconds: 60 };
    const out = await save(A, ids[0], {
      version: first.version, also: tuesdays.slice(1),
      exercises: [...first.exercises.map((r: any) => ({ from: r.order })), light],
    });
    const after = await coachReads(A);
    const back = await call('POST', `${A}/plan-days/undo`, { change_id: out.change_id, ids: out.changed });
    const now = await coachReads(A);
    say(`ADDED changed ${out.changed.length}, stayed ${out.stayed.length}; taken back ${back.back.length}, stayed ${back.stayed.length}`);
    for (const id of tuesdays) {
      say(`ADDED ${label(ids.indexOf(id))} | ${dayTextOf(given.get(id))} | ${dayTextOf(after.get(id))} | ${dayTextOf(now.get(id)) === dayTextOf(given.get(id)) ? 'as before' : dayTextOf(now.get(id))}`);
      expect([after.get(id).exercises.length, dayTextOf(now.get(id))]).toEqual([4, dayTextOf(given.get(id))]);
    }
    expect([out.status, out.changed, out.stayed, back.back]).toEqual([200, tuesdays, [], tuesdays]);
  });

  it('the number of queries', async () => {
    for (const more of [0, 23]) {
      const A = await person(K);
      const [id, ...rest] = await program(A, 'bulk_assign', 12, [exercise(1, SQUAT)]);
      const { days } = await call('GET', `${A}/plan-days?week=2026-10-20`);
      const out = await save(A, id, { version: days[0].version, note: 'Easy', also: rest.slice(0, more), exercises: [{ from: 1, sets: 4 }] });
      queries = 0;
      const { back } = await call('POST', `${A}/plan-days/undo`, { change_id: out.change_id, ids: out.changed });
      await new Promise((next) => setTimeout(next, 200));
      say(`undo of ${back.length} day(s): ${queries} queries`);
    }
  });
});
