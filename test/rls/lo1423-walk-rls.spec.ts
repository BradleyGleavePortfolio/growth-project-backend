/**
 * PLAN-DAYS-SAVE-BE and PLAN-DAYS-LATER-BE: PUT /coach/clients/:clientId/plan-days/:id on the replayed migration chain:
 * the real services and the route as WorkoutBuilderModule registers it, over HTTP with the API's own checks of the request
 * and its own error answers; only the login is a stand-in. Races hold one transaction open until the other one waits.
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
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { PlanDaysService as MainPlanDaysService } from '../utils/lo1423-main-plan-days.service';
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

(DB_URL ? describe : describe.skip)('LO 1423', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const log = [{ emit: 'event' as const, level: 'query' as const }];
  const prisma = new PrismaService({ datasources: { db: { url } }, log });
  let queries = 0;
  const sql: string[] = [];
  stub<any>(prisma).$on('query', (e: any) => {
    queries += 1;
    sql.push(String(e.query).replace(/\s+/g, ' ').trim());
  });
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


  const say = (...l: string[]) => l.forEach((x) => process.stdout.write(`LO> ${x}\n`));
  const NAMES: Record<string, string> = { [SQUAT]: 'squat', 'back-squat': 'squat(old id)', [FRONT]: 'front', [PUSH]: 'push' };
  const rowText = (r: any) =>
    `${NAMES[r.exercise_external_id] ?? r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds}${r.unit === 'seconds' ? 's' : ''}` +
    `${r.rest_seconds === 90 ? '' : ` /${r.rest_seconds}`}${r.weight_lbs == null ? '' : ` @${r.weight_lbs}`}${r.notes == null ? '' : ` "${r.notes}"`}${r.superset_group_id == null ? '' : ' (g)'}`;
  const dayTextOf = (d: any) => d.exercises.map(rowText).join(' | ');
  /** Six weeks, Tuesday and Friday, built up week by week as a coach writes it; week 5 is a lighter one. */
  const tue = (w: number) => [
    exercise(1, SQUAT, { sets: 1, reps_or_duration_seconds: 10, weight_lbs: 45, notes: 'Warm up' }),
    exercise(2, SQUAT, w === 5
      ? { sets: 3, reps_or_duration_seconds: 5, rest_seconds: 60, weight_lbs: 115, notes: 'Light week' }
      : { sets: 4, reps_or_duration_seconds: 9 - w, rest_seconds: 120, weight_lbs: 135 + 10 * (w - 1), notes: 'Slow down' }),
    exercise(3, PUSH),
    exercise(4, 'plank', { unit: 'seconds', reps_or_duration_seconds: 25 + 5 * w }),
  ];
  const fri = (w: number) => [
    exercise(1, PUSH, { reps_or_duration_seconds: 8 }),
    exercise(2, 'back-squat', { reps_or_duration_seconds: 12, weight_lbs: 95 + 5 * w, superset_group_id: 'g' }),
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
  /** All twelve days as the coach's page reads them, by id. */
  const coachReads = async (A: string) => {
    const out = new Map<string, any>();
    for (const week of WEEKS) for (const d of (await call('GET', `${A}/plan-days?week=${week}`)).days) out.set(d.id, d);
    return out;
  };
  const clientReads = async (A: string, ids: string[]) => {
    const out = new Map<string, any>();
    for (const id of ids) out.set(id, JSON.parse(JSON.stringify(await builder.getMyAssignment(A, id))));
    return out;
  };
  const labels = (ids: string[]) => new Map(ids.map((id, i) => [id, `week ${(i >> 1) + 1} ${i % 2 ? 'Fri' : 'Tue'}`]));
  const tellWeeks = (what: string, ids: string[], a: Map<string, any>, b: Map<string, any>, out: any) => {
    const l = labels(ids);
    say(`== ${what}`, `changed: ${out.changed.map((d: string) => l.get(d)).join(', ')}`, `stayed: ${out.stayed.map((d: string) => l.get(d)).join(', ')}`);
    for (const id of ids) say(`${l.get(id)} before: ${dayTextOf(a.get(id))}`, `${l.get(id)} after : ${dayTextOf(a.get(id)) === dayTextOf(b.get(id)) ? 'the same' : dayTextOf(b.get(id))}`);
  };
  /** The lists are true for the coach and on the client's phone, and what the coach sees is what the client trains. */
  const listsTrue = async (A: string, ids: string[], before: any, mine: any, out: any) => {
    const [after, now] = [await coachReads(A), await clientReads(A, ids)];
    for (const id of ids) {
      const changed = out.changed.includes(id);
      expect([id, changed || out.stayed.includes(id) || id === ids[0]]).toEqual([id, true]);
      if (changed) {
        expect([id, after.get(id).version === before.get(id).version]).toEqual([id, false]);
        expect([id, dayTextOf(after.get(id)) === dayTextOf(before.get(id))]).toEqual([id, false]);
      } else {
        expect(after.get(id)).toEqual(before.get(id));
        expect(now.get(id)).toEqual(mine.get(id));
      }
      const theirs = now.get(id);
      expect(theirs.exercises.map(rowText)).toEqual(after.get(id).exercises.map(rowText));
    }
    return [after, now];
  };

  it('LO walk: one squat day, then every Tuesday, then every workout with squats', async () => {
    const A = await person(K);
    const ids = await sixWeeks(A);
    const tuesdays = ids.filter((_, i) => i % 2 === 0);
    let [before, mine] = [await coachReads(A), await clientReads(A, ids)];
    const [first] = ids;
    const day = before.get(first);
    // Tap 1: the working squat gets a fifth set and 2:30 rest, every Tuesday.
    const body1 = {
      version: day.version, also: tuesdays.slice(1),
      exercises: day.exercises.map((r: any) => (r.order === 2 ? { from: 2, sets: 5, rest_seconds: 150 } : { from: r.order })),
    };
    const one = await save(A, first, body1);
    expect(one.status).toBe(200);
    const fridays = ids.filter((_, i) => i % 2);
    const all = { ...one, stayed: [...one.stayed, ...fridays] };
    let [after, now] = await listsTrue(A, ids, before, mine, all);
    tellWeeks('tap 1, 4 to 5 sets and 2:00 to 2:30 rest, every Tuesday', ids, before, after, one);
    expect(one.stayed).toEqual([tuesdays[4]]); // the lighter week has numbers of its own
    say(`client sees of week 3 Tue: ${JSON.stringify(now.get(ids[4]).coach_changes)}`);

    // The client finishes week 1 Tuesday's twin on Friday and leaves week 2 Friday out.
    await builder.completeAssignment(A, ids[1], stub({ idempotency_key: randomUUID() }));
    await builder.updateAssignment(A, ids[3], { skip: true });
    [before, mine] = [await coachReads(A), await clientReads(A, ids)];
    // Tap 2: both squats of the day become a front squat with a note, every workout with squats.
    const d2 = before.get(first);
    const two = await save(A, first, {
      version: d2.version, also: ids.slice(1),
      exercises: d2.exercises.map((r: any) => (r.key === SQUAT ? { from: r.order, exercise_external_id: FRONT, notes: 'Easy on the knee' } : { from: r.order })),
    });
    [after, now] = await listsTrue(A, ids, before, mine, two);
    tellWeeks('tap 2, both squats become a front squat, every workout with squats', ids, before, after, two);
    expect(two.stayed).toEqual([ids[1], ids[3]]);
    for (const id of two.changed) expect([id, dayTextOf(after.get(id)).includes('squat')]).toEqual([id, false]);
    say(`client sees of week 4 Fri: ${JSON.stringify(now.get(ids[7]).coach_changes)}`);

    // Tap 3: a curl at the end, the plank before the push, every Tuesday.
    [before, mine] = [after, now];
    const d3 = before.get(first);
    const [w, s, p, plank] = d3.exercises.map((r: any) => ({ from: r.order }));
    const curl = { exercise_external_id: 'curl', sets: 2, reps_or_duration_seconds: 12, unit: 'reps', rest_seconds: 60 };
    const three = await save(A, first, { version: d3.version, also: tuesdays.slice(1), exercises: [w, s, plank, p, curl] });
    [after, now] = await listsTrue(A, ids, before, mine, { ...three, stayed: [...three.stayed, ...fridays] });
    tellWeeks('tap 3, plank before push and a curl at the end, every Tuesday', ids, before, after, three);
    expect(three.stayed).toEqual([]);

    // The audit rows: ids and counts, no word.
    const audits = await audited(A);
    say(`audit: ${JSON.stringify(audits.map((a) => a.metadata))}`);
    expect(audits.map((a: any) => a.metadata.days)).toEqual([5, 10, 6]);
    expect(JSON.stringify(audits)).not.toMatch(/Easy|knee|squat|legs-00|curl|plank|Slow/i);
  });

  it('LO the lock is the first statement, and 24 days cost what one costs', async () => {
    const got: Record<number, string[]> = {};
    for (const more of [0, 23]) {
      const A = await person(K);
      const ids = [...(await sixWeeks(A)), ...(await sixWeeks(A))];
      const { days } = await call('GET', `${A}/plan-days?week=2026-10-20`);
      const mine = days.find((d: any) => d.id === ids[0]);
      const body = { version: mine.version, also: ids.slice(1, 1 + more), exercises: mine.exercises.map((r: any) => ({ from: r.order, rest_seconds: 75 })) };
      sql.length = 0;
      const out = await save(A, ids[0], body);
      await new Promise((next) => setTimeout(next, 250));
      got[more + 1] = [...sql];
      say(`${more + 1} days asked: changed ${out.changed.length}, statements ${sql.length}`);
    }
    got[24].forEach((q, i) => say(`q${i + 1} ${q.slice(0, 170)}`));
    expect(got[24].length).toBe(got[1].length);
    const begin = got[24].findIndex((q) => q.startsWith('BEGIN'));
    expect(got[24][begin + 1]).toMatch(/FROM "ClientWorkoutAssignment" WHERE "client_id" = .* ORDER BY "id" FOR UPDATE$/);
    expect(got[24].slice(0, begin).filter((q) => /ClientWorkoutAssignment/.test(q))).toEqual([]);
  });

  it('LO without "also": the answer, the rows and the audit row are to the letter those of main', async () => {
    const services = [new MainPlanDaysService(prisma, builder, audit), new PlanDaysService(prisma, builder, audit)];
    const caller = { id: K, role: 'coach' };
    const cases: [string, (d: any) => any, ((id: string, A: string) => Promise<unknown>)?][] = [
      ['a note', () => ({ note: 'Easy' })],
      ['the note taken away', () => ({ note: null })],
      ['sets, a weight with every digit, a rest', (d) => ({ exercises: list(d, { 1: { sets: 4, weight_lbs: 0.1 + 0.2 }, 5: { rest_seconds: null } }) })],
      ['a swap and a note', (d) => ({ exercises: list(d, { 1: { ...OWN, notes: 'New' } }), note: 'Both' })],
      ['one off', (d) => ({ exercises: list(d).slice(1) })],
      ['one more, first', (d) => ({ exercises: [ADD, ...list(d)] })],
      ['off and on again', (d) => ({ exercises: [...list(d).slice(0, -1), { exercise_external_id: 'plank', sets: 3, reps_or_duration_seconds: 30, unit: 'seconds', rest_seconds: 90 }] })],
      ['a new order', (d) => ({ exercises: list(d).reverse() })],
      ['nothing', (d) => ({ exercises: list(d) })],
      ['an old version', () => ({ version: 'old', note: 'x' })],
      ['a number that is not there', () => ({ exercises: [{ from: 77 }] })],
      ['no copy of its own', (d) => ({ exercises: list(d, { 1: { sets: 6 } }) }), (id) => prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } })],
      ['no copy, a note', () => ({ note: 'x' }), (id) => prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } })],
      ['finished', () => ({ note: 'x' }), (id) => prisma.clientWorkoutAssignment.update({ where: { id }, data: { completed_at: new Date(NOW) } })],
      ['left out', () => ({ note: 'x' }), (id) => prisma.clientWorkoutAssignment.update({ where: { id }, data: { skipped_at: new Date(NOW) } })],
    ];
    const key = randomUUID();
    let n = 0;
    for (const [name, make, prepare] of cases) {
      const both: string[] = [];
      for (const service of services) {
        const [A, id] = await one();
        const steps: unknown[] = [];
        for (const round of [0, 1, 2]) {
          if (round === 0) await prepare?.(id, A);
          const day = await read(A, id);
          // The third one is the second one's key again.
          const as = `${key}-${Math.min(round, 1)}`;
          const body = { version: day.version, ...(round === 0 || name !== 'nothing' ? make(day) : { note: 'n' }) };
          if (round > 0 && body.exercises && /from/.test(JSON.stringify(body.exercises))) body.exercises = list(day, { [day.exercises[0].order]: { sets: 7 + round } });
          const out = await service.saveDay(caller, A, id, body, as, { ip: null, userAgent: null }).catch((e: any) => [e.status, e.response]);
          steps.push(out);
        }
        const copy = await prisma.clientWorkoutAssignmentSnapshot.findFirst({ where: { assignment_id: id } });
        const at = await prisma.clientWorkoutAssignment.findFirst({ where: { id } });
        const rows = (await audited(A)).map(({ id: _i, created_at: _c, ...r }: any) => r);
        both.push(JSON.stringify([steps, copy?.exercises_json, copy?.coach_edits_json, at?.client_note, rows]).split(id).join('DAY').split(A).join('CLIENT'));
      }
      expect([name, both[1]]).toEqual([name, both[0]]);
      n++;
    }
    say(`without also: ${n} cases of three saves each give what main gives`);
  });

  it('LO who ends in stayed, each for its reason, and a foreign day reads like one that is not there', async () => {
    const [[A, id], [B, theirs]] = [await one([exercise(1, SQUAT), exercise(2, PUSH)]), await one([exercise(1, SQUAT)])];
    const g = { superset_group_id: 'g' };
    const day = async (rows: any[]) => single(A, rows);
    const reasons: [string, string][] = [
      ['fits', await day([exercise(1, SQUAT)])],
      ['finished', await day([exercise(1, SQUAT)])],
      ['left out', await day([exercise(1, SQUAT)])],
      ['own numbers', await day([exercise(1, SQUAT, { sets: 5 })])],
      ['not there', await day([exercise(1, PUSH)])],
      ['superset with another number', await day([exercise(1, SQUAT, g), exercise(2, 'curl', { ...g, sets: 4 })])],
      ['cannot be read whole', await day([exercise(1, SQUAT)])],
      ['no copy', await day([exercise(1, SQUAT)])],
      ['taken off after the read', await day([exercise(1, SQUAT)])],
      ['another client', theirs],
      ['nowhere', randomUUID()],
    ];
    const of1 = Object.fromEntries(reasons);
    const set = (day1: string, data: object) => prisma.clientWorkoutAssignment.update({ where: { id: day1 }, data });
    await set(of1['finished'], { completed_at: new Date(NOW) });
    await set(of1['left out'], { skipped_at: new Date(NOW) });
    await write(of1['cannot be read whole'], { exercises_json: [exercise(1, SQUAT), { order: 2 }] });
    await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: of1['no copy'] } });
    const { version } = await read(A, id);
    await prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [of1['taken off after the read']] }));
    const foreign = await stored(B);
    const out = await save(A, id, { version, also: reasons.map(([, d]) => d), exercises: [{ from: 1, sets: 4 }, { from: 2 }] });
    const named = (l: string[]) => l.map((d) => reasons.find(([, x]) => x === d)?.[0] ?? 'the edited day');
    say(`changed: ${named(out.changed).join(', ')}`, `stayed: ${named(out.stayed).join(', ')}`);
    expect(named(out.changed)).toEqual(['the edited day', 'fits']);
    expect(out.stayed.length).toBe(10);
    expect(Object.keys(out).sort()).toEqual(['change_id', 'changed', 'day', 'status', 'stayed']);
    expect(JSON.stringify(out.day)).not.toContain(theirs);
    expect(await stored(B)).toBe(foreign);
    // The foreign day alone, and an unknown one alone: the same answer but for the id itself.
    const day2 = await read(A, id);
    const ask = async (other: string) => {
      const o = await save(A, id, { version: day2.version, also: [other], exercises: list(day2) });
      return JSON.stringify(o).split(o.change_id).join('KEY').split(other).join('ID');
    };
    expect(await ask(theirs)).toBe(await ask(randomUUID()));
    // A sub-coach with a seat may, the former coach may not.
    await seat(A);
    const sub = await edit(A, id, { 3: { sets: 6 } }, { also: [of1['fits']] }, { who: S });
    expect([sub.status, sub.changed]).toEqual([200, [id, of1['fits']]]);
    await moveTo(O, A);
    const kept = await stored(A);
    expect((await save(A, id, { version: sub.day.version, note: 'x', also: [of1['fits']] })).status).toBe(403);
    expect(await stored(A)).toBe(kept);
  });

  it('LO the same key after everything moved on: the same lists, nothing written', async () => {
    const A = await person(K);
    const ids = await sixWeeks(A);
    const as = { key: randomUUID() };
    const all = await coachReads(A);
    const d = all.get(ids[0]);
    const body = { version: d.version, also: ids.slice(1), exercises: d.exercises.map((r: any) => (r.key === SQUAT ? { from: r.order, exercise_external_id: FRONT } : { from: r.order })) };
    const first = await save(A, ids[0], body, as);
    expect(first.changed.length).toBe(12);
    const reads = await coachReads(A);
    const alone = async (id: string, over: (r: any) => object) => {
      const now = (await coachReads(A)).get(id);
      return save(A, id, { version: now.version, exercises: now.exercises.map((r: any) => ({ from: r.order, ...over(r) })) });
    };
    expect(reads.get(ids[2]).exercises[0].key).toBe(FRONT);
    expect((await alone(ids[2], () => ({ sets: 9 }))).status).toBe(200);
    expect((await alone(ids[0], () => ({ rest_seconds: 30 }))).status).toBe(200);
    await builder.completeAssignment(A, ids[4], stub({ idempotency_key: randomUUID() }));
    await builder.updateAssignment(A, ids[5], { skip: true });
    await prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [ids[7]] }));
    const again = await untouched(A, () => save(A, ids[0], body, as));
    expect([again.status, again.change_id, again.changed, again.stayed]).toEqual([200, as.key, first.changed.filter((x: string) => x !== ids[7]), [ids[7]]]);
    expect(again.day.exercises.map((r: any) => r.rest_seconds)).toEqual([30, 30, 30, 30]);
  });

  it('LO at once, 12 rounds: a finish with its logged sets, a removal and two saves over the same 12 days', async () => {
    const none: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
    const seenBy: Record<string, number> = {};
    for (let round = 0; round < 12; round++) {
      const A = await person(K);
      const ids = await sixWeeks(A);
      const [late, off] = [ids[4 + (round % 3)], ids[9 - (round % 2)]];
      const days = await coachReads(A);
      const bodyOf = (id: string, others: string[], sets: number) => ({
        version: days.get(id).version, also: others,
        exercises: days.get(id).exercises.map((r: any) => ({ from: r.order, rest_seconds: 40 + sets })),
      });
      const was = await copyOf(late);
      const logged = { exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1, reps_per_set: [8], weight_per_set: [0], plan_order: 2 };
      const data = { workout_name: 'Day', workout_type: 'strength', exercises: [{ ...logged, plan_assignment_id: late }] };
      await new WorkoutService(prisma, none, none).createWorkout(A, stub(data));
      const [first, last] = [ids[0], ids[11]];
      const work = [
        () => save(A, first, bodyOf(first, ids.slice(1), 1)),
        () => save(A, last, bodyOf(last, [...ids.slice(0, 11)].reverse(), 2)),
        () => builder.completeAssignment(A, late, stub({ idempotency_key: randomUUID() })),
        () => prisma.$transaction((tx) => takeOffPlan(tx, { actorId: K, tenantId: K, clientId: A }, { workoutIds: [off] })),
      ];
      const turned = [...work.slice(round % 4), ...work.slice(0, round % 4)];
      const out: any[] = await Promise.all(turned.map((w) => w()));
      const statuses = out.map((o) => o.status).filter((s) => typeof s === 'number');
      for (const st of statuses) expect([200, 409]).toContain(st);
      seenBy[statuses.join('/')] = (seenBy[statuses.join('/')] ?? 0) + 1;
      const row = await prisma.clientWorkoutAssignment.findFirstOrThrow({ where: { id: late } });
      const copy: any = await copyOf(late);
      expect(row.completed_at).not.toBeNull();
      expect(copy.exercises_json).toEqual(was.exercises_json); // what was trained stands on the finished day
      expect(await prisma.clientWorkoutAssignment.count({ where: { id: off } })).toBe(0);
      const saves = out.filter((o) => o.status === 200);
      for (const s of saves) if (s.stayed.includes(late)) expect(s.changed).not.toContain(late);
    }
    say(`at once: ${JSON.stringify(seenBy)}`);
  });

  it('LO the app\'s own sign-up program, four weeks: a swap to seconds, off and on again, the warm-up off', async () => {
    const seed = JSON.parse(require('fs').readFileSync(`${process.cwd()}/seed/${['cli', 'nic-programs.v1.json'].join('')}`, 'utf8'));
    const deliver = async (A: string, plans: { week: number; day: number; rows: any[] }[], weeks: number) => {
      const own = { coach_id: K, name: 'Own program', owner_user_id: K, weeks, days_per_week: 2 };
      const { id: masterProgramId } = await prisma.workoutProgram.create({ data: own });
      const plan = { coach_id: K, name: 'Day', type: 'strength' as const, is_template: true };
      for (const { week, day, rows } of plans)
        await prisma.workoutPlan.create({ data: { ...plan, program_id: masterProgramId, week_index: week, day_index: day, exercises: { create: rows } } });
      const by = { tenantCoachId: K, actingUserId: K, authorKind: 'coach' as const };
      const what = { masterProgramId, clientId: A, source: 'bulk_assign' as const, startAt: new Date('2026-10-19T00:00:00Z'), deliveryKey: randomUUID() };
      const { program_id } = await new ProgramDeliveryService(prisma).deliver({ ...what, ...by });
      const days = await prisma.clientWorkoutAssignment.findMany({ where: { client_id: A, workout_plan: { program_id } }, orderBy: { scheduled_for: 'asc' } });
      return days.map((d) => d.id);
    };
    const short = (d: any, ...ids: string[]) => d.exercises.filter((r: any) => ids.includes(r.exercise_external_id)).map((r: any) => `${r.exercise_external_id} ${r.sets}x${r.reps_or_duration_seconds} ${r.unit}`).join(' | ') || 'none';
    const program = seed.programs.find((p: any) => p.data.name === 'Considered Strength');
    const plans = program.plans.map((p: any) => ({
      week: p.data.week_index, day: p.data.day_index,
      rows: p.exercises.map((r: any) => ({ ...r, unit: r.notes.startsWith('SECONDS.') ? 'seconds' : 'reps' })),
    }));
    // C1: leg press becomes a wall sit of 30 seconds, every workout with leg press.
    const A = await person(K);
    const ids = await deliver(A, plans, 4);
    let days = await coachReads(A);
    const d = days.get(ids[0]);
    const swapped = { exercise_external_id: 'wall-sit', unit: 'seconds', reps_or_duration_seconds: 30 };
    const c1 = await save(A, ids[0], {
      version: d.version, also: ids.slice(1).filter((id) => JSON.stringify(days.get(id)).includes('leg-press')),
      exercises: d.exercises.map((r: any) => (r.exercise_external_id === 'leg-press' ? { from: r.order, ...swapped } : { from: r.order })),
    });
    const now = await clientReads(A, c1.changed);
    say(`C1 changed ${c1.changed.length}, stayed ${c1.stayed.length}`, ...c1.changed.map((id: string) => `C1 ${days.get(id).day} was ${short(days.get(id), 'leg-press')}; the client reads ${short(now.get(id), 'wall-sit')}`));
    // C2: plank (seconds) off and on again as it was, every one of that weekday.
    const B = await person(K);
    const own = await deliver(B, plans, 4);
    days = await coachReads(B);
    const mid = own.filter((_, i) => i % 3 === 1);
    const m = days.get(mid[0]);
    const row = m.exercises.find((r: any) => r.exercise_external_id === 'front-squat');
    const again = { exercise_external_id: 'front-squat', sets: row.sets, reps_or_duration_seconds: row.reps_or_duration_seconds, unit: row.unit, rest_seconds: row.rest_seconds, weight_lbs: row.weight_lbs, notes: row.notes };
    const c2 = await save(B, mid[0], { version: m.version, also: mid.slice(1), exercises: m.exercises.map((r: any) => (r === row ? again : { from: r.order })) });
    const after = await coachReads(B);
    const sameDay = dayTextOf(after.get(mid[0])) === dayTextOf(m);
    say(`C2 the edited day reads as before: ${sameDay}; changed ${c2.changed.length}`, ...mid.map((id: string) => `C2 ${days.get(id).day} was ${short(days.get(id), 'front-squat')}; now ${short(after.get(id), 'front-squat')}`));
    // C3: a Tuesday with a warm-up and a top set, a Friday with one: the warm-up off, every workout with squats.
    const C = await person(K);
    const six = await sixWeeks(C);
    days = await coachReads(C);
    const t = days.get(six[0]);
    const c3 = await save(C, six[0], { version: t.version, also: six.slice(1), exercises: t.exercises.slice(1).map((r: any) => ({ from: r.order })) });
    const then = await coachReads(C);
    say(`C3 changed ${c3.changed.length}, stayed ${c3.stayed.length}`, `C3 Tue ${dayTextOf(t)} => ${dayTextOf(then.get(six[0]))}`, `C3 Fri ${dayTextOf(days.get(six[1]))} => ${dayTextOf(then.get(six[1]))}`);
  });
});
