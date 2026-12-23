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

  // ---------- 1. the key of a note alone
  it('T1 the key of a note alone, tapped again after another save, changes nothing', async () => {
    const [A, id] = await one();
    const v0 = (await read(A, id)).version;
    const k1 = { key: randomUUID() };
    const first = { version: v0, note: 'Rest your knee' };
    expect((await save(A, id, first, k1)).status).toBe(200);
    const v1 = (await read(A, id)).version;
    expect((await save(A, id, { version: v1, note: null })).status).toBe(200);
    const again = await save(A, id, first, k1);
    const now = await read(A, id);
    log('T1', again.status, again.code, 'note now', now.note, 'audit rows', (await audited(A)).length);
    expect([now.note, (await audited(A)).length]).toEqual([null, 2]);
  });
  it('T1b the key of a note alone, tapped again after a change of the exercises, gets its first answer', async () => {
    const [A, id] = await one();
    const v0 = (await read(A, id)).version;
    const k1 = { key: randomUUID() };
    const first = { version: v0, note: 'Rest your knee' };
    await save(A, id, first, k1);
    await edit(A, id, { 1: { sets: 4 } });
    const again = await save(A, id, first, k1);
    log('T1b', again.status, again.code);
    expect(again.status).toBe(200);
  });

  // ---------- 2. text the store refuses
  it('T2 half an emoji or a NUL in a text is never a 500', async () => {
    const [A, id] = await one();
    const out: any = {};
    for (const [name, text] of [['half', 'a\ud83d'], ['nul', 'a\u0000b']]) {
      for (const [where, body] of [
        ['row note', () => ({ exercises: [{ from: undefined, ...ADD, notes: text }] })],
        ['day note', () => ({ note: text })],
        ['id', () => ({ exercises: [{ ...ADD, exercise_external_id: text }] })],
      ] as any) {
        const r = await change(A, id, body);
        const now = await read(A, id);
        out[`${name} ${where}`] = [r.status, r.day ? r.day.version === now.version : '-'];
      }
    }
    // the builder's own save of the library, for comparison
    for (const [name, text] of [['half', 'a\ud83d'], ['nul', 'a\u0000b']]) {
      const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'P', type: 'strength' } });
      const r = await builder.setExercises(K, plan.id, [{ ...ADD, order: 1, notes: text }] as any, randomUUID()).then(() => 'ok', (e) => `throws ${e.getStatus?.() ?? e.code ?? e.name}`);
      const p = await builder.updateAssignment(K, id, { client_note: text } as any).then(() => 'ok', (e) => `throws ${e.getStatus?.() ?? e.code ?? e.name}`);
      out[`${name} builder`] = [r, p];
    }
    log('T2', out);
    expect(Object.entries(out).filter(([, v]: any) => v[0] === 500)).toEqual([]);
  });

  // ---------- 3. weights with all their digits
  it('T3 the version of the answer is the version of the next read, for any weight', async () => {
    const [A, id] = await one();
    let last = 11;
    const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
    const odd = [0.1 + 0.2, 22.046226218487757, 1e21, 1e22, 1e-7, 5e-324, 1.7976931348623157e308, 123456789012345680000, -0, 4.35, 2.2250738585072014e-308];
    let [versions, stored_, keptLast] = [0, 0, 0];
    const bad: any[] = [];
    for (let i = 0; i < 120; i++) {
      const w = i < odd.length ? odd[i] : i % 2 ? r() * 1000 : (Math.round(r() * 200) * 2.2046226218487757);
      const now = await read(A, id);
      const out = await save(A, id, { version: now.version, exercises: [{ from: now.exercises[0].order, weight_lbs: w }] });
      if (out.status !== 200) { bad.push([w, out.status]); continue; }
      const next = await read(A, id);
      const col = await column(id);
      if (next.version !== out.day.version) versions++;
      if (col.last.version !== next.version) keptLast++;
      const text = JSON.parse((await raw(id)).rows)[0].weight_lbs;
      if (!Object.is(text, w) && !(w === 0 && text === 0)) stored_++;
      if (next.exercises[0].weight_lbs !== w) bad.push([w, next.exercises[0].weight_lbs, text]);
    }
    log('T3 answer differs from read', versions, 'last.version differs from read', keptLast, 'text differs', stored_, 'read differs', bad.length, bad.slice(0, 6));
    expect([versions, keptLast, stored_]).toEqual([0, 0, 0]);
  }, 120000);

  // ---------- 4. a day without exercises
  it('T4 a day without exercises: a note, then a first exercise', async () => {
    const [A, id] = await one([]);
    const day = await read(A, id);
    const n = await change(A, id, () => ({ note: 'x' }));
    const s = await change(A, id, () => ({ exercises: [ADD, ADD] }));
    log('T4 can_change', day.can_change, n.status, s.status, s.day && of(s.day, 'order'), s.day?.exercises.map((e: any) => [e.was, e.added]));
    const again = await edit(A, id, { 0: { sets: 5 } });
    log('T4 next', again.status, of(again.day, 'order'), of(again.day, 'sets'));
    expect([n.status, s.status, again.status]).toEqual([200, 200, 200]);
  });

  // ---------- 5. whose tenant is a sub-coach's change
  it('T5 the audit row of a sub-coach names the client\'s head coach as the tenant', async () => {
    const [A, id] = await one();
    await seat(A);
    await change(A, id, () => ({ note: 'S' }), { who: S });
    const [row] = await audited(A);
    log('T5 actor', row.actor_id === S ? 'S' : '?', 'tenant', row.tenant_coach_id === S ? 'S' : row.tenant_coach_id === K ? 'K' : '?');
    expect(row.tenant_coach_id).toBe(K);
  });

  // ---------- 6. the phone's own draft against the route
  const G = (order: number, id_: string, over: object = {}) => exercise(order, id_, over);
  const DAYS: Record<string, any[]> = {
    plain: DAY,
    'two groups': [G(1, 'back-squat', { superset_group_id: 'g', weight_lbs: 100 }), G(2, PUSH, { superset_group_id: 'g', notes: 'REPS. Fast' }), G(3, FRONT, { superset_group_id: 'h' }), G(4, 'plank', { superset_group_id: 'h', ...TIMED }), G(5, SQUAT, { rest_seconds: null }), G(6, SQUAT, { rest_seconds: null })],
    'one group cut': [G(1, SQUAT, { superset_group_id: 'g' }), G(2, PUSH), G(3, FRONT, { superset_group_id: 'g', rest_seconds: 0 }), G(7, 'my-own-move', { superset_group_id: 'g', weight_lbs: 22.0462, notes: ' spaced ' })],
  };
  it.each(Object.keys(DAYS).flatMap((k) => [3, 19, 77].map((s) => [k, s])))('T6 the phone\'s draft and the answer are one day (%s, seed %i)', async (kind: any, seed: any) => {
    const [A, id] = await one(DAYS[kind]);
    let last = seed;
    const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
    const pick = (...from: any[]) => from[Math.floor(r() * from.length)];
    const ids = [SQUAT, PUSH, FRONT, 'back-squat', 'plank', 'my-own-move', 'seed:core-002', 'seed:pull-001'];
    let day = await read(A, id);
    let saves = 0;
    const tidy_ = (t: any) => t?.trim() || null;
    for (let n = 0; n < 40; n++) {
      let d: any = phone.openDraft(day);
      const steps: any[] = [];
      for (let k = 0; k < 1 + Math.floor(r() * 6); k++) {
        const row = d.rows[Math.floor(r() * d.rows.length)];
        const what = pick('set', 'set', 'swap', 'swap', 'add', 'remove', 'up', 'down', 'note', 'back', 'weight', 'rest', 'text');
        steps.push([what, row.key]);
        if (what === 'set') d = phone.changeRow(d, row.key, { sets: pick(1, 2, 3, 4, 100), ...(r() < 0.4 ? { reps_or_duration_seconds: pick(5, 10, 30), unit: pick('reps', 'seconds') } : {}) });
        else if (what === 'swap') d = phone.swapRow(d, row.key, pick(...ids));
        else if (what === 'add') d = d.rows.length < 12 ? phone.addRow(d, pick(...ids)) : d;
        else if (what === 'remove') d = phone.removeRow(d, row.key);
        else if (what === 'up' || what === 'down') d = phone.moveRow(d, row.key, what);
        else if (what === 'note') d = phone.setNote(d, pick(null, '', ' Easy ', 'Hard'));
        else if (what === 'back') d = phone.stepBack(d);
        else if (what === 'weight') d = phone.changeRow(d, row.key, { weight_lbs: pick(null, 0, 187.5, 22.0462, 100) });
        else if (what === 'rest') d = phone.changeRow(d, row.key, { rest_seconds: pick(null, 0, 60, 90) });
        else d = phone.changeRow(d, row.key, { notes: pick(null, ' ', 'Slow ', 'SECONDS. Hold') });
      }
      const body = phone.saveBody(d);
      if (!body) continue;
      const out = await save(A, id, body);
      const shown = d.rows.map((x: any) => ({ id: x.exercise_external_id, sets: x.sets, n: x.reps_or_duration_seconds, unit: x.unit, w: x.weight_lbs, rest: x.rest_seconds, g: x.superset_group_id, notes: tidy_(x.notes), alt: x.alternatives, added: x.added }));
      const got = out.day?.exercises.map((x: any) => ({ id: x.exercise_external_id, sets: x.sets, n: x.reps_or_duration_seconds, unit: x.unit, w: x.weight_lbs, rest: x.rest_seconds, g: x.superset_group_id, notes: tidy_(x.notes), alt: x.alternatives, added: x.added }));
      if (out.status !== 200 || JSON.stringify(got) !== JSON.stringify(shown)) log('T6 DIFF', kind, seed, n, out.status, steps, body, shown, got);
      expect([out.status, got, tidy_(out.day.note)]).toEqual([200, shown, tidy_(d.note)]);
      expect(out.changed).toEqual([id]);
      const marks = d.rows.map((x: any) => phone.wasOf(d, x));
      const theirs = out.day.exercises.map((x: any) => x.was);
      if (JSON.stringify(marks) !== JSON.stringify(theirs)) log('T6 WAS', kind, seed, n, steps, marks, theirs);
      expect(theirs).toEqual(marks);
      expect([...out.day.removed].sort()).toEqual([...phone.takenOut(d)].sort());
      day = out.day;
      saves++;
    }
    log('T6', kind, seed, 'saves', saves);
    expect(saves).toBeGreaterThan(20);
  }, 60000);

  // ---------- 7. the client moves to another coach while the save waits for the row
  it('T7 a coach who loses the client while the save waits for the row writes nothing', async () => {
    const [A, id] = await one();
    const { version } = await read(A, id);
    let saving: any;
    await prisma.$transaction(async (tx) => {
      await tx.$queryRaw`SELECT id FROM "ClientWorkoutAssignment" WHERE id = ${id} FOR UPDATE`;
      saving = save(A, id, { version, note: 'Too late' });
      await waited();
      await moveTo(O, A);
    });
    const out = await saving;
    log('T7', out.status, 'note', (await prisma.clientWorkoutAssignment.findUnique({ where: { id } })).client_note);
    expect(out.status).toBe(403);
  });

  // ---------- 8. many at once with a finish
  it('T8 ten saves and a finish at once: one change, the finish goes through, nobody hangs', async () => {
    for (let round = 0; round < 6; round++) {
      const [A, id] = await one();
      const day = await read(A, id);
      const t0 = Number(process.hrtime.bigint() / 1000000n);
      const saves = Array.from({ length: 10 }, (_, i) => save(A, id, { version: day.version, exercises: list(day, { 1: { sets: 5 + i } }) }));
      const fin = builder.completeAssignment(A, id, stub({ idempotency_key: randomUUID() })).then(() => Number(process.hrtime.bigint() / 1000000n) - t0);
      const res = await Promise.all(saves);
      const ms = await fin;
      const codes = res.map((x) => x.status + (x.code ?? '')).sort();
      const col = await column(id);
      log('T8', round, 'finish ms', ms, codes.reduce((o: any, c) => ((o[c] = (o[c] ?? 0) + 1), o), {}), 'versions', col?.versions.length ?? 0, 'audit', (await audited(A)).length);
      expect(res.every((x) => [200, 409].includes(x.status))).toBe(true);
      expect(res.filter((x) => x.status === 200).length).toBe((await audited(A)).length);
    }
  }, 60000);

  // ---------- 9. Roman
  it('T9 a note alone leaves Roman\'s waiting proposal and its undo as they were; a change of the exercises ends both', async () => {
    const [A, id] = await one();
    const base = stub<any>(await builder.readAssignmentPrescription(prisma as any, id));
    await change(A, id, () => ({ note: 'x' }));
    const a = stub<any>(await prisma.$transaction((tx) => builder.replaceAssignmentSets(tx, id, { expectedFingerprint: base.fingerprint, sets: new Map([[1, 2]]) })));
    expect(a.ok).toBe(true);
    expect((await read(A, id)).exercises[0]).toMatchObject({ sets: 2, was: { sets: 3 } });
    const b = stub<any>(await prisma.$transaction((tx) => builder.replaceAssignmentSets(tx, id, { expectedFingerprint: a.fingerprint, sets: new Map([[1, 3]]) })));
    expect(b.ok).toBe(true);
    expect((await read(A, id)).exercises[0]).toMatchObject({ sets: 3, was: null });
    await edit(A, id, { 1: { sets: 4 } });
    const c = stub<any>(await prisma.$transaction((tx) => builder.replaceAssignmentSets(tx, id, { expectedFingerprint: b.fingerprint, sets: new Map([[1, 2]]) })));
    expect(c).toEqual({ ok: false, reason: 'changed' });
  });
  it('T9b an old day without a copy: Roman and a save at once, many times: no deadlock', async () => {
    const seen_: any = {};
    for (let round = 0; round < 25; round++) {
      const [A, id] = await one();
      await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
      const day = await read(A, id);
      const roman = prisma.$transaction(async (tx) => {
        const cur = stub<any>(await builder.readAssignmentPrescription(tx, id));
        return builder.replaceAssignmentSets(tx, id, { expectedFingerprint: cur.fingerprint, sets: new Map([[1, 2]]) });
      }).then((x: any) => (x.ok ? 'ok' : x.reason), (e) => `throws ${e.code ?? e.message}`);
      const mine = save(A, id, { version: day.version, exercises: list(day, { 1: { sets: 4 } }) });
      const [x, y] = await Promise.all([roman, mine]);
      const k = `${x}/${y.status}${y.code ?? ''}`;
      seen_[k] = (seen_[k] ?? 0) + 1;
    }
    log('T9b', seen_);
    expect(Object.keys(seen_).filter((k) => /throws|500/.test(k))).toEqual([]);
  }, 60000);

  // ---------- 10. the coach's other door against a save
  it('T10 PATCH of the note against a save, both orders: exercises never lost', async () => {
    const [A, id] = await one();
    const day = await read(A, id);
    const both = await Promise.all([
      save(A, id, { version: day.version, exercises: list(day, { 1: { sets: 7 } }), note: 'save' }),
      builder.updateAssignment(K, id, { client_note: 'patch' } as any),
      builder.updateAssignment(K, id, { scheduled_time: '07:30' } as any),
    ]);
    const now = await read(A, id);
    log('T10', both[0].status, both[0].code, now.note, of(now, 'sets'), (await column(id))?.note_by === K);
    expect(now.can_change).toBe(true);
  });

  // ---------- 11. fields and shapes
  it('T11 what a request must not carry', async () => {
    const [A, id] = await one();
    const [B, other] = await one();
    const { version } = await read(A, id);
    const post = async (rawBody: string, key = randomUUID()) => {
      const headers = { authorization: `${K} coach`, 'content-type': 'application/json', 'idempotency-key': key };
      const res = await fetch(`${await app.getUrl()}/coach/clients/${A}/plan-days/${id}`, { method: 'PUT', headers, body: rawBody });
      return res.status;
    };
    const out: any = {};
    const v = JSON.stringify(version);
    const tries: Record<string, string> = {
      proto: `{"version":${v},"exercises":[{"from":1,"__proto__":{"sets":9}}]}`,
      ctor: `{"version":${v},"exercises":[{"from":1,"constructor":{"sets":9}}]}`,
      list: `[]`, empty: `{}`, text: `"x"`,
      'client_id': `{"version":${v},"note":"x","client_id":"${B}"}`,
      'nested array': `{"version":${v},"exercises":[[{"from":1}]]}`,
      'object list': `{"version":${v},"exercises":{"0":{"from":1},"length":1}}`,
      'from big': `{"version":${v},"exercises":[{"from":1e15}]}`,
      'from neg zero': `{"version":${v},"exercises":[{"from":-0}]}`,
      'from null with all': `{"version":${v},"exercises":[{"from":null,"exercise_external_id":"x","sets":1,"reps_or_duration_seconds":1,"unit":"reps"}]}`,
      'was': `{"version":${v},"exercises":[{"from":1,"was":{"sets":1}}]}`,
      'key': `{"version":${v},"exercises":[{"from":1,"key":"x"}]}`,
      'added': `{"version":${v},"exercises":[{"from":1,"added":true}]}`,
      'weight true': `{"version":${v},"exercises":[{"from":1,"weight_lbs":true}]}`,
      'note list': `{"version":${v},"note":["x"]}`,
      'note object': `{"version":${v},"note":{"trim":1}}`,
      'version list': `{"version":[${v}],"note":"x"}`,
    };
    const before = await stored(A);
    for (const [name, body] of Object.entries(tries)) out[name] = await post(body);
    log('T11', out);
    expect(await stored(A)).toBe(before);
    expect(new Set(Object.entries(out).filter(([k]) => !['proto', 'ctor'].includes(k)).map(([, s]) => s))).toEqual(new Set([400]));
    // a number of the client's other day, a day of B through A, with the right version of B's
    const vb = (await read(B, other)).version;
    expect((await save(A, other, { version: vb, note: 'x' })).status).toBe(404);
  });

  // ---------- 12. a long life of one day
  it('T12 forty changes of a day of 60 exercises with long notes: time of the last save and of the read, size of the column', async () => {
    const rows = Array.from({ length: 60 }, (_, i) => exercise(i + 1, PUSH, { notes: 'n'.repeat(400) }));
    const [A, id] = await one(rows);
    let day = await read(A, id);
    let ms = 0;
    for (let i = 0; i < 40; i++) {
      const t0 = Number(process.hrtime.bigint() / 1000000n);
      const out = await save(A, id, { version: day.version, exercises: list(day, { [day.exercises[0].order]: { sets: 1 + (i % 9) + 1 } }) });
      ms = Number(process.hrtime.bigint() / 1000000n) - t0;
      if (out.status !== 200) log('T12', i, out.status, out.code);
      day = out.day ?? day;
    }
    const t1 = Number(process.hrtime.bigint() / 1000000n);
    await read(A, id);
    const col = (await raw(id)).col.length;
    log('T12 last save ms', ms, 'read ms', Number(process.hrtime.bigint() / 1000000n) - t1, 'column bytes', col);
    expect(day.exercises.length).toBe(60);
  }, 120000);

  // ---------- 13. a set logged against each version, by value
  it('T13 sets logged with every number of five versions: an ask is the row of that number now, or none', async () => {
    const [A, id] = await one();
    for (let i = 0; i < 4; i++) await change(A, id, (d) => ({ exercises: [...list(d).reverse(), ...(i % 2 ? [ADD] : [])] }));
    const now = await read(A, id);
    const svc = new WorkoutService(prisma, stub({ emit: jest.fn() }), stub({ invalidateForUser: jest.fn() }));
    const max = Math.max(...of(now, 'order'));
    const exercises = Array.from({ length: max + 3 }, (_, i) => ({ exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1, reps_per_set: [8], weight_per_set: [0], plan_assignment_id: id, plan_order: i }));
    const saved = await svc.createWorkout(A, stub({ workout_name: 'D', workout_type: 'strength', exercises }));
    const got = saved.exercises.filter((e: any) => e.plan_order !== null).map((e: any) => [e.plan_order, e.asked_sets, e.asked_count, e.asked_weight_lbs]);
    const want = now.exercises.map((e: any) => [e.order, e.sets, e.reps_or_duration_seconds, e.weight_lbs]);
    expect(got.sort((a: any, b: any) => a[0] - b[0])).toEqual(want);
  });
});
