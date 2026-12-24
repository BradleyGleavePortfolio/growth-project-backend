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
import * as phone from '../phone/src/screens/coach/client-plan/planDraft';
import { refusalLine } from '../phone/src/screens/coach/client-plan/planSend';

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

  const P: any = phone;
  const k = (d: any, i: number) => d.rows[i].key;
  const values = (d: any) => d.rows.map((r: any) => ({
    id: r.exercise_external_id, sets: r.sets, count: r.reps_or_duration_seconds, unit: r.unit, weight: r.weight_lbs, rest: r.rest_seconds,
    notes: tidy(r.notes), group: r.superset_group_id, alternatives: r.alternatives, added: r.added,
  }));
  const LONG = 'Slow and steady. '.repeat(40).slice(0, 499) + 'x';
  const CHANGES: Array<[string, (d: any) => any]> = [
    ['reps', (d) => P.changeRow(d, k(d, 0), { reps_or_duration_seconds: 12 })],
    ['sets', (d) => P.changeRow(d, k(d, 0), { sets: 5 })],
    ['rounds of a superset', (d) => P.changeRow(d, k(d, 1), { sets: 4 })],
    ['a weight with one digit after the point', (d) => P.changeRow(d, k(d, 0), { weight_lbs: 187.5 })],
    ['no weight', (d) => P.changeRow(d, k(d, 0), { weight_lbs: null })],
    ['body weight', (d) => P.changeRow(d, k(d, 0), { weight_lbs: 0 })],
    ['seconds in place of reps', (d) => P.changeRow(d, k(d, 0), { unit: 'seconds', reps_or_duration_seconds: 45 })],
    ['rest, and none', (d) => P.changeRow(P.changeRow(d, k(d, 0), { rest_seconds: 120 }), k(d, 3), { rest_seconds: null })],
    ['the note of an exercise', (d) => P.changeRow(d, k(d, 3), { notes: ' Hold it \nto the end ' })],
    ['the note of an exercise emptied', (d) => P.changeRow(d, k(d, 0), { notes: '' })],
    ['another exercise', (d) => P.swapRow(d, k(d, 0), PUSH)],
    ['another exercise with a weight and a note', (d) => P.changeRow(P.swapRow(d, k(d, 0), 'my-own-move'), k(d, 0), { weight_lbs: 95, notes: 'New' })],
    ['one added', (d) => P.addRow(d, PUSH)],
    ['one added and changed', (d) => { const n = P.addRow(d, FRONT); return P.changeRow(n, k(n, 4), { sets: 2, weight_lbs: 50, rest_seconds: null, notes: 'Light' }); }],
    ['one taken out', (d) => P.removeRow(d, k(d, 0))],
    ['one of a superset taken out', (d) => P.removeRow(d, k(d, 1))],
    ['moved past a superset', (d) => P.moveRow(d, k(d, 0), 'down')],
    ['moved inside a superset', (d) => P.moveRow(d, k(d, 1), 'down')],
    ['a note of two lines', (d) => P.setNote(d, 'Go slow.\nCall me after.')],
    ['a note of 500 letters', (d) => P.setNote(d, LONG)],
    ['all at once', (d) => P.setNote(P.moveRow(P.addRow(P.removeRow(P.changeRow(d, k(d, 1), { sets: 6 }), k(d, 0)), SQUAT), k(d, 3), 'up'), 'New day')],
  ];
  it.each(CHANGES)('the request the phone makes of %s: taken, and the server ends with what the coach sees', async (_name, make) => {
    const [A, id] = await one();
    const day = await read(A, id);
    const draft = make(P.openDraft(day));
    const body = P.saveBody(draft);
    expect(body).not.toBeNull();
    const key = randomUUID();
    const out = await save(A, id, body, { key });
    expect({ status: out.status, changed: out.changed, stayed: out.stayed, change_id: out.change_id, message: out.message }).toEqual({ status: 200, changed: [id], stayed: [], change_id: key, message: undefined });
    const after = P.openDraft(out.day);
    expect(values(after)).toEqual(values(draft));
    expect(after.note).toEqual(tidy(draft.note));
    expect(after.rows.map((r: any) => P.wasOf(after, r))).toEqual(draft.rows.map((r: any) => P.wasOf(draft, r)));
    expect(P.takenOut(after)).toEqual(P.takenOut(draft));
    expect(P.saveBody(after)).toBeNull();
    expect(await read(A, id)).toEqual(out.day);
    // The same key again, as after a lost answer: the same day, changed once.
    const again = await untouched(A, () => save(A, id, body, { key }));
    expect([again.status, again.day]).toEqual([200, out.day]);
  });
  it('a note taken away, and a change set back to the day as first given', async () => {
    const [A, id] = await one();
    const first = P.openDraft(await read(A, id));
    const noted = await save(A, id, P.saveBody(P.setNote(P.changeRow(first, k(first, 0), { sets: 5 }), 'Slow')));
    const d = P.openDraft(noted.day);
    const out = await save(A, id, P.saveBody(P.setNote(P.changeRow(d, k(d, 0), { sets: 3 }), '')));
    expect([out.status, out.day.note, out.day.exercises.map((e: any) => e.was)]).toEqual([200, null, [null, null, null, null]]);
  });
  it('each refusal has the code the phone reads', async () => {
    const line = (out: any) => refusalLine({ response: { status: out.status, data: out } }, 'Jordan');
    const [A, id] = await one();
    const d = P.openDraft(await read(A, id));
    const body = P.saveBody(P.changeRow(d, k(d, 0), { sets: 5 }));
    await save(A, id, P.saveBody(P.changeRow(d, k(d, 0), { sets: 6 })));
    expect(line(await save(A, id, body))).toBe('This day was changed somewhere else a moment ago. Here it is now. Make your change again.');
    await prisma.clientWorkoutAssignment.update({ where: { id }, data: { skipped_at: new Date() } });
    expect(line(await save(A, id, body))).toBe('Jordan left this day out.');
    await prisma.clientWorkoutAssignment.update({ where: { id }, data: { skipped_at: null, completed_at: new Date() } });
    expect(line(await save(A, id, body))).toBe('Jordan has finished this workout, so it stays as it was.');
    expect(line(await save(A, randomUUID(), body))).toBe("This workout is no longer on Jordan's plan.");
    expect((await call('GET', `${A}/plan-days`)).can).toContain('save');
  });
});
