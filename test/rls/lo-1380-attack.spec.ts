/* eslint-disable */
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
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { writeProgramTree } from '../../src/onboarding/program-writer';
import * as Phone from '../lo1380/phone/src/screens/coach/client-plan/planDraft';
import { assignmentPrescription } from '../lo1380/phone/src/utils/workout/assignmentPrescription';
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

(DB_URL ? describe : describe.skip)('LO1380', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=10');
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
  const delivery = new ProgramDeliveryService(prisma);
  const say = (...a: unknown[]) => process.stdout.write(`LO-SAYS ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}\n`);
  const programOf = async (coach: string) => {
    const own = { coach_id: coach, owner_user_id: coach, name: 'Strength base' };
    const { id: program_id } = await prisma.workoutProgram.create({ data: { ...own, weeks: 2, days_per_week: 2 } });
    for (const [week_index, day_index] of [[0, 0], [0, 2], [1, 0], [1, 2]]) {
      const plan = { coach_id: coach, name: 'Full body A', type: 'strength' as const, program_id, is_template: true, week_index, day_index };
      await prisma.workoutPlan.create({ data: { ...plan, exercises: { create: DAY as any } } });
    }
    return program_id;
  };
  const delivered = async (clientId: string, source: 'bulk_assign' | 'package', masterProgramId: string) => {
    const by = { tenantCoachId: K, actingUserId: K, authorKind: 'coach' as const };
    const startAt = new Date('2026-10-05T00:00:00Z');
    return (await delivery.deliver({ masterProgramId, clientId, source, startAt, ...by, deliveryKey: randomUUID() })).program_id;
  };
  const signUp = (clientId: string) =>
    prisma.$transaction(async (tx) => {
      const data = { name: 'Starter A', type: 'strength', week_index: 0, day_index: 2 };
      const plank = exercise(2, 'plank', { notes: 'SECONDS. Hold.', unit: undefined });
      const plans = [{ data, exercises: [exercise(1, 'back-squat', { weight_lbs: 22.0462, notes: 'REPS. Deep' }), plank] }];
      const own = { tenantCoachId: K, ownerUserId: K, clientId, isTemplate: false, plans };
      const { id } = await writeProgramTree(tx, stub({ ...own, name: 'Starter', weeks: 4, daysPerWeek: 3, revisionMeta: {} }));
      await builder.writeProgramAssignmentsInTx(tx, K, id, clientId, '2026-10-12T00:00:00Z');
      return id;
    });
  const TABLES = ['WorkoutPlan', 'WorkoutPlanExercise', 'WorkoutPlanRevision', 'WorkoutProgram', 'WorkoutProgramRevision', 'ClientWorkoutAssignment',
    'ClientWorkoutAssignmentSnapshot', 'WorkoutAdjustmentProposal', 'User'];
  /** Every stored row of these tables with the transaction that wrote it: a rewrite with the same text shows too. */
  const world = async (without: string[] = []) => {
    const out: Record<string, string> = {};
    for (const t of TABLES) {
      const own = t === 'ClientWorkoutAssignment' ? 'id' : t === 'ClientWorkoutAssignmentSnapshot' ? 'assignment_id' : null;
      const skip = own && without.length ? `WHERE x."${own}" NOT IN (${without.map((i) => `'${i}'`).join(',')})` : '';
      const [r] = await prisma.$queryRawUnsafe<any[]>(
        `SELECT count(*)::int AS n, md5(coalesce(string_agg(x.xmin::text || x::text, '|' ORDER BY x.id), '')) AS h FROM "${t}" x ${skip}`);
      out[t] = `${r.n} ${r.h}`;
    }
    return out;
  };

  const random = (seed: number) => {
    let last = seed;
    return () => (last = (last * 48271) % 2147483647) / 2147483647;
  };
  const values = (r: any) => ({
    exercise_external_id: r.exercise_external_id, sets: r.sets, reps_or_duration_seconds: r.reps_or_duration_seconds, unit: r.unit ?? 'reps',
    weight_lbs: r.weight_lbs ?? null, rest_seconds: r.rest_seconds ?? null, notes: r.notes?.trim() || null,
  });
  const blocks = (rows: any[]) => {
    const out: number[] = [];
    rows.forEach((r, i) => out.push(i && r.superset_group_id && r.superset_group_id === rows[i - 1].superset_group_id ? out[i - 1] : i));
    return out;
  };

  describe('the coach works with the real functions of the phone', () => {
    const kinds: Record<string, (client: string) => Promise<string>> = {
      single: async (c) => {
        const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'One', type: 'strength', exercises: { create: DAY as any } } });
        return (await builder.assignPlan(K, plan.id, { client_id: c, scheduled_for: '2026-10-14T00:00:00Z' })).id;
      },
      program: async (c) => {
        await delivered(c, 'bulk_assign', await programOf(K));
        return (await call('GET', `${c}/plan-days`)).days[1].id;
      },
      package: async (c) => {
        await delivered(c, 'package', await programOf(K));
        return (await call('GET', `${c}/plan-days`)).days[0].id; // a missed day
      },
      'sign-up': async (c) => {
        await signUp(c);
        return (await call('GET', `${c}/plan-days`)).days[0].id;
      },
      'no copy': async (c) => {
        const id = await kinds.single(c);
        await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
        return id;
      },
    };
    it.each(Object.keys(kinds).flatMap((k) => [11, 1380, 99991].map((s) => [k, s] as const)))(
      'a %s day, seed %i: what the phone shows before Send is what the server answers and the client trains',
      async (kind, seed) => {
        const r = random(seed);
        const pick = <X>(...from: X[]): X => from[Math.floor(r() * from.length)];
        const [A, B] = [await person(K), await person(K)];
        const [id] = [await kinds[kind](A), await kinds[kind](B)];
        const before = await world([id]);
        let day = await read(A, id);
        let sends = 0;
        for (let round = 0; round < 25; round++) {
          let d = Phone.openDraft(day);
          const steps = 1 + Math.floor(r() * 6);
          for (let s = 0; s < steps; s++) {
            const key = pick(...d.rows).key;
            const ex = pick(SQUAT, FRONT, PUSH, 'seed:core-002', 'my-own-move', pick(...d.rows).exercise_external_id);
            const what = r();
            if (what < 0.12) d = Phone.addRow(d, ex);
            else if (what < 0.26) d = Phone.swapRow(d, key, ex);
            else if (what < 0.38) d = Phone.removeRow(d, key);
            else if (what < 0.58) d = Phone.moveRow(d, key, pick('up', 'down'));
            else if (what < 0.66) d = Phone.setNote(d, pick(null, '', 'Easy ', 'Go slow', 'x'.repeat(500), '\u{1F4AA} strong'));
            else if (what < 0.70) d = Phone.stepBack(d);
            else {
              d = Phone.changeRow(d, key, pick<any>({ sets: pick(0, 1, 4, 100, 101) }, { reps_or_duration_seconds: pick(1, 12, 45) },
                { unit: pick('reps', 'seconds') }, { rest_seconds: pick(null, 0, 60, 90) }, { weight_lbs: pick(null, 0, 187.5, 22.0462, 135.25, 0.1) },
                { notes: pick(null, ' Slow ', 'SECONDS. Hold', '') }));
            }
          }
          const body = Phone.saveBody(d);
          if (!body) continue;
          const key = randomUUID();
          const out = await save(A, id, body, { key });
          if (out.status !== 200) say('PHONE BODY REFUSED', kind, seed, body, out);
          expect(out.status).toBe(200);
          sends++;
          expect(out.changed).toEqual([id]);
          expect(out.day.exercises.map(values)).toEqual(d.rows.map(values));
          expect(blocks(out.day.exercises)).toEqual(blocks(d.rows));
          expect(out.day.note).toEqual(d.note?.trim() || null);
          expect(out.day.exercises.map((e: any) => e.alternatives)).toEqual(d.rows.map((e) => e.alternatives));
          // The marks the phone drew are the marks the server gives; and what is gone.
          const tidyWas = (w: any) => w && ('notes' in w ? { ...w, notes: w.notes?.trim() || null } : w);
          expect(out.day.exercises.map((e: any) => [e.added, tidyWas(e.was)])).toEqual(d.rows.map((row) => [row.added, tidyWas(Phone.wasOf(d, row))]));
          expect([...out.day.removed].sort()).toEqual([...Phone.takenOut(d)].sort());
          // The read, and the client's own phone.
          expect(await read(A, id)).toEqual(out.day);
          const mine: any = JSON.parse(JSON.stringify(await builder.getMyAssignment(A, id)));
          const trained = assignmentPrescription(mine);
          expect(trained.exercises.map(values)).toEqual(d.rows.map(values));
          expect(blocks(trained.exercises)).toEqual(blocks(d.rows));
          expect(mine.client_note).toBe(out.day.note);
          expect(JSON.stringify(mine)).not.toMatch(/coach_edits|versions|origins|change_id|kept_earlier/);
          if (r() < 0.3) { // the answer was lost: Done again
            const again = await save(A, id, body, { key });
            expect(again).toEqual(out);
          }
          day = out.day;
        }
        expect(sends).toBeGreaterThan(12);
        expect((await audited(A)).length).toBe(sends);
        // Nobody else's plan: no other row of any plan, program, day or copy was written, not even with the same text.
        expect(await world([id])).toEqual(before);
        say('phone', kind, seed, 'sends', sends);
      },
    );
  });

  it('the answer is lost at any moment: the same Done again leaves one change and the same day', async () => {
    const [A, id] = await one();
    let day = await read(A, id);
    let lost = 0;
    for (const ms of [0, 1, 2, 4, 6, 8, 10, 12, 15, 20, 25, 30]) {
      const key = randomUUID();
      const body = { version: day.version, exercises: list(day, { [day.exercises[0].order]: { sets: (day.exercises[0].sets % 9) + 1 } }), note: `try ${ms}` };
      const stop = new AbortController();
      const headers = { authorization: `${K} coach`, 'content-type': 'application/json', 'idempotency-key': key };
      const at = `${await app.getUrl()}/coach/clients/${A}/plan-days/${id}`;
      const first = fetch(at, { method: 'PUT', headers, body: JSON.stringify(body), signal: stop.signal }).then(() => 'came', () => 'lost');
      setTimeout(() => stop.abort(), ms);
      if ((await first) === 'lost') lost++;
      const n = (await audited(A)).length;
      const again = await save(A, id, body, { key });
      expect([again.status, again.changed, again.day.note]).toEqual([200, [id], `try ${ms}`]);
      await new Promise((next) => setTimeout(next, 60));
      expect(await read(A, id)).toEqual(again.day);
      expect(((await column(id)).versions as any[]).filter((v) => v.change_id === key).length).toBe(1);
      expect(n).toBeLessThanOrEqual((await audited(A)).length);
      day = again.day;
    }
    expect((await audited(A)).length).toBe(12);
    say('lost answers', lost);
  });

  it('Done tapped six times at once with one key: one change; six keys with one version: one wins, five are told', async () => {
    const [A, id] = await one();
    const day = await read(A, id);
    const key = randomUUID();
    const body = { version: day.version, exercises: list(day, { 1: { sets: 5 } }), note: 'Six' };
    const all = await Promise.all(Array.from({ length: 6 }, () => save(A, id, body, { key })));
    expect(all.map((o) => o.status)).toEqual(Array(6).fill(200));
    for (const o of all) expect(o).toEqual(all[0]);
    expect([(await audited(A)).length, (await column(id)).versions.length]).toEqual([1, 1]);
    const next = { version: all[0].day.version, exercises: list(all[0].day, { 6: { sets: 6 } }) };
    const many = await Promise.all(Array.from({ length: 6 }, () => save(A, id, next)));
    expect(many.map((o) => o.status).sort()).toEqual([200, 409, 409, 409, 409, 409]);
    expect(many.filter((o) => o.status === 409).map((o) => o.code)).toEqual(Array(5).fill('day_changed'));
    expect((await audited(A)).length).toBe(2);
  });

  it('the answer can be gone on from: any weight, the version of the answer is the version of the next read', async () => {
    const [A, id] = await one();
    const r = random(5);
    const weights = [
      ...Array.from({ length: 80 }, () => Math.round(r() * 5000) / 10), // typed on the phone
      ...Array.from({ length: 60 }, () => Math.round(r() * 2000) / 10 / 0.45359237), // from kilograms
      ...Array.from({ length: 54 }, () => r() * 10 ** Math.floor(r() * 20 - 6)),
      ...[1e-7, 5e-324, 1.7976931348623157e308, 1e21, 123456789.12345679, 0.1 + 0.2],
    ];
    const rows = weights.map((weight_lbs) => ({ ...ADD, weight_lbs }));
    const { version } = await read(A, id);
    const out = await save(A, id, { version, exercises: rows });
    expect(out.status).toBe(200);
    expect(of(out.day, 'weight_lbs')).toEqual(weights);
    const now = await read(A, id);
    expect(now.version).toBe(out.day.version);
    expect(of(now, 'weight_lbs')).toEqual(weights);
    const noted = await save(A, id, { version: out.day.version, note: 'On' });
    expect(noted.status).toBe(200);
    const mine: any = await builder.getMyAssignment(A, id);
    expect(mine.exercises.map((e: any) => e.weight_lbs)).toEqual(weights);
  });

  it('a refused save writes no row of any table, not even with the same text', async () => {
    const [A, id] = await one();
    const { version } = await read(A, id);
    const [C, other] = await one();
    const set = (data: object) => prisma.clientWorkoutAssignment.update({ where: { id }, data });
    const old = { version: 'old', exercises: [{ from: 1, sets: 9 }], note: 'x' };
    const cases: [string, () => Promise<any>, object, Call | undefined, number, string | undefined][] = [
      ['old version', async () => 0, old, undefined, 409, 'day_changed'],
      ['a number not there', async () => 0, { version, exercises: [{ from: 1 }, { from: 77 }], note: 'x' }, undefined, 400, undefined],
      ['unknown field also', async () => 0, { version, note: 'x', also: ['x'] }, undefined, 400, undefined],
      ['superset sent', async () => 0, { version, exercises: [{ from: 2, superset_group_id: 'g' }] }, undefined, 400, undefined],
      ['another coach', async () => 0, { version, note: 'x' }, { who: O }, 403, undefined],
      ['a sub-coach not seated', async () => 0, { version, note: 'x' }, { who: T }, 403, undefined],
      ['the owner', async () => 0, { version, note: 'x' }, { who: W }, 403, undefined],
      ['the client', async () => 0, { version, note: 'x' }, { who: A, role: 'student' }, 403, undefined],
      ['no key', async () => 0, { version, note: 'x' }, { key: '' }, 400, undefined],
      ['left out', () => set({ skipped_at: new Date() }), { version, note: 'x' }, undefined, 409, 'day_left_out'],
      ['done', () => set({ skipped_at: null, completed_at: new Date() }), { version, note: 'x' }, undefined, 409, 'day_done'],
    ];
    for (const [name, prepare, body, as, status, code] of cases) {
      await prepare();
      const [before, rows] = [await world(), (await prisma.auditLog.count({ where: { action: 'coach.plan_day_changed' } }))];
      const out = await save(A, id, body, as);
      say('refused', name, out.status, out.code ?? '-', out.message);
      expect([name, out.status, out.code?.startsWith?.('day_') ? out.code : undefined]).toEqual([name, status, code]);
      expect([name, await world()]).toEqual([name, before]);
      expect(await prisma.auditLog.count({ where: { action: 'coach.plan_day_changed' } })).toBe(rows);
    }
    const before = await world();
    const swapped = await save(C, id, { version, note: 'x' }); // the day of A under the name of C
    expect([swapped.status, (await save(A, other, { version, note: 'x' })).status]).toEqual([404, 404]);
    expect(await world()).toEqual(before);
  });

  it('thirty-five changes in a row: the marks still name the first day, no number twice, the first key is known', async () => {
    const [A, id] = await one();
    let day = await read(A, id);
    const keys: string[] = [];
    const used = new Set<number>(of(day, 'order'));
    for (let i = 0; i < 35; i++) {
      const as = { key: randomUUID() };
      keys.push(as.key);
      const out = await save(A, id, { version: day.version, exercises: list(day, { [day.exercises[0].order]: { sets: 10 + i } }).reverse() }, as);
      expect(out.status).toBe(200);
      for (const n of of(out.day, 'order')) {
        expect(used.has(n)).toBe(false);
        used.add(n);
      }
      day = out.day;
    }
    const col = await column(id);
    expect([col.versions.length, col.first.map((x: any) => x.order)]).toEqual([30, [1, 2, 4, 5]]);
    expect(day.removed).toEqual([]);
    expect(day.exercises.map((e: any) => [e.exercise_external_id, e.was?.sets, e.added])).toEqual(
      day.exercises.map((e: any) => [e.exercise_external_id, e.sets === 3 ? undefined : 3, false]));
    const body = { version: 'old', note: 'x' };
    const tell = await Promise.all(keys.map((key) => save(A, id, body, { key })));
    say('keys known after 35 changes', tell.map((t) => t.status).join(' '));
    expect(tell[0].status).toBe(200);
    expect(tell[34].status).toBe(200);
    say('column bytes', JSON.stringify(col).length);
  });

  it('Roman and the coach: an undo after a new note works and keeps the note; after a new exercise list it answers changed', async () => {
    const [A, id] = await one();
    const roman = (expectedFingerprint: string, sets: Map<number, number>) =>
      prisma.$transaction((tx) => builder.replaceAssignmentSets(tx, id, { expectedFingerprint, sets }));
    const start: any = await builder.readAssignmentPrescription(prisma, id);
    const up: any = await roman(start.fingerprint, new Map([[1, 6]]));
    expect(up.ok).toBe(true);
    const noted = await change(A, id, () => ({ note: 'Six sets now' }));
    expect(noted.day.exercises[0]).toMatchObject({ order: 1, sets: 6 });
    const back: any = await roman(up.fingerprint, new Map([[1, 3]]));
    expect(back.ok).toBe(true);
    const now = await read(A, id);
    expect([now.note, now.exercises[0].sets]).toEqual(['Six sets now', 3]);
    const again: any = await roman(back.fingerprint, new Map([[1, 5]]));
    const mine = await edit(A, id, { 2: { sets: 7 } });
    expect(of(mine.day, 'sets')).toEqual([5, 7, 3, 3]);
    expect(await roman(again.fingerprint, new Map([[1, 3]]))).toEqual({ ok: false, reason: 'changed' });
    expect(of(await read(A, id), 'sets')).toEqual([5, 7, 3, 3]);
  });

  it('a key of a note, the note taken away since, and the lost tap again: what happens', async () => {
    const [A, id] = await one();
    const { version } = await read(A, id);
    const as = { key: randomUUID() };
    const body = { version, note: 'Bring the belt' };
    expect((await save(A, id, body, as)).status).toBe(200);
    const cleared = await change(A, id, () => ({ note: null }));
    say('ABA the version is the first one again', cleared.day.version === version);
    const again = await save(A, id, body, as);
    say('ABA the first tap again', again.status, again.code ?? '-', 'note now', (await read(A, id)).note, 'audit rows', (await audited(A)).length);
  });

  it('a day with a row that cannot be read: neither a new list nor a note is written over it', async () => {
    const [A, id] = await one();
    await write(id, { exercises_json: [exercise(1, SQUAT), { order: 2, name: 'half a row' }, exercise(3, PUSH)] });
    const now = await read(A, id);
    expect([now.can_change, now.exercises.length]).toEqual([false, 2]);
    for (const body of [{ note: 'x' }, { exercises: [{ from: 1 }] }]) {
      const out = await untouched(A, () => save(A, id, { version: now.version, ...body }));
      expect([out.status, out.code]).toEqual([409, 'day_changed']);
    }
  });

  it('a finish that comes in while Done is on its way, forty rounds without a held door: one of the two orders, never a mix', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 40; i++) {
      const [A, id] = await one();
      const day = await read(A, id);
      const body = { version: day.version, exercises: list(day, { 1: { sets: 4 } }), note: 'New' };
      const wait = (ms: number) => new Promise((next) => setTimeout(next, ms));
      const [out] = await Promise.all([
        wait(i % 4 === 3 ? 12 : 0).then(() => save(A, id, body)),
        wait((i * 7) % 25).then(() => builder.completeAssignment(A, id, stub({ idempotency_key: randomUUID() }))),
      ]);
      const after = await read(A, id);
      expect(after.state).toBe('done');
      const got = [out.status, after.exercises[0].sets, after.note];
      expect([[200, 4, 'New'], [409, 3, null]]).toContainEqual(got);
      seen[String(out.status)] = (seen[String(out.status)] ?? 0) + 1;
    }
    say('finish races', seen);
  });

  it('one key on two days of one client: each day is changed once', async () => {
    const [A, id] = await one();
    const plan = await prisma.workoutPlan.create({ data: { coach_id: K, name: 'Two', type: 'strength', exercises: { create: DAY as any } } });
    const two = (await builder.assignPlan(K, plan.id, { client_id: A, scheduled_for: '2026-10-15T00:00:00Z' })).id;
    const as = { key: randomUUID() };
    for (const day of [id, two]) {
      const out = await edit(A, day, { 1: { sets: 4 } }, {}, as);
      expect([out.status, out.changed, out.day.exercises[0].sets]).toEqual([200, [day], 4]);
    }
  });

  it('words a phone can type and a script can send: kept as they are or refused, never a 500', async () => {
    const [A, id] = await one();
    const texts: Record<string, string> = {
      emoji: '\u{1F468}\u200D\u{1F469}\u200D\u{1F467} go', arabic: '\u0645\u0631\u062D\u0628\u0627', lines: 'a\n\nb\tc', quote: `"'\\ ' OR 1=1 --`, nbsp: '\u00A0hi\u00A0',
      emoji500: '\u{1F4AA}'.repeat(500), hearts500: '\u2764\uFE0F'.repeat(500), nul: 'a\u0000b', half: 'a\uD83D', escape: '\\u0000 {"a":1}',
    };
    const bad: string[] = [];
    for (const [name, text] of Object.entries(texts)) {
      const day = await read(A, id);
      const a = await save(A, id, { version: day.version, note: text });
      const now = await read(A, id);
      const b = await save(A, id, { version: now.version, exercises: list(now, { [now.exercises[0].order]: { notes: text } }) });
      const last = await read(A, id);
      say('words', name, 'day note', a.status, 'kept', now.note === text.trim(), '; exercise note', b.status, 'kept', last.exercises[0].notes === text.trim());
      if (a.status >= 500 || b.status >= 500) bad.push(name);
    }
    for (const name of ['  ', 'x'.repeat(5000), 'a\u0000b']) {
      const day = await read(A, id);
      const out = await save(A, id, { version: day.version, exercises: [...list(day), { ...ADD, exercise_external_id: name }] });
      say('exercise id', JSON.stringify(name.slice(0, 10)), out.status);
    }
    say('BAD', bad);
    expect(bad.filter((n) => n !== 'nul' && n !== 'half')).toEqual([]);
  });

  it('who: the week door says true exactly when a save goes through', async () => {
    const [A, id] = await one();
    const door = async (who: string, client: string, role = who === W ? 'owner' : 'coach') =>
      coaches.getClientWeek(who, client, role).then((w: any) => w.can_edit_days, (e) => e.getStatus?.() ?? String(e));
    const tap = async (who: string, client: string, day: string) => {
      const d = await read(client, day, { who });
      return (await save(client, day, { version: d?.version ?? 'x', note: `n ${randomUUID().slice(0, 8)}` }, { who })).status;
    };
    const rows: unknown[] = [];
    const check = async (name: string, who: string, client = A, day = id) => {
      const [d, t] = [await door(who, client), await tap(who, client, day)];
      say('who', name, 'door', d, 'save', t);
      rows.push([name, d === true, t === 200]);
      expect([name, d === true]).toEqual([name, t === 200]);
    };
    await prisma.user.update({ where: { id: A }, data: { archived_at: new Date() } });
    await check('the coach, an archived client', K);
    await prisma.user.update({ where: { id: A }, data: { archived_at: null } });
    await check('a sub-coach not seated', S);
    const seatRow = await seat(A);
    await check('a sub-coach seated', S);
    await prisma.subCoachAssignment.update({ where: { id: seatRow.id }, data: { unassigned_at: new Date() } });
    await check('a sub-coach whose seat ended', S);
    const [own, ownDay] = await one(DAY, S);
    await check('a sub-coach with a client of their own', S, own, ownDay);
    await check('the head coach, a client of the sub-coach', K, own, ownDay);
    const seat2 = await seat(A);
    await prisma.teamSubCoachAssignment.updateMany({ where: { sub_coach_id: S }, data: { archived_at: new Date() } });
    await check('a sub-coach taken off the team, the seat still open', S);
    await prisma.teamSubCoachAssignment.updateMany({ where: { sub_coach_id: S }, data: { archived_at: null } });
    await prisma.subCoachAssignment.delete({ where: { id: seat2.id } });
    await check('the owner', W);
    const { status, code } = await save(A, id, { version: 'x', note: 'x' }, { who: K, role: 'student' });
    say('who coach id with the role of a client', status, code);
    expect(status).toBe(403);
  });

  it('the five rules, one request and one answer each', async () => {
    const [A, id] = await one();
    const show = (name: string, body: any, out: any) =>
      say('RULE', name, 'PUT', { ...body, version: 'v' }, '->', out.status, out.day ? { note: out.day.note, exercises: out.day.exercises.map((e: any) =>
        [e.order, e.exercise_external_id, e.sets, e.reps_or_duration_seconds, e.unit, e.weight_lbs, e.rest_seconds, e.superset_group_id, e.notes, e.alternatives]), removed: out.day.removed } : { code: out.code, message: out.message });
    const go = async (name: string, make: (d: any) => object) => {
      const d = await read(A, id);
      const body = { version: d.version, ...make(d) };
      const out = await save(A, id, body);
      show(name, body, out);
      return { before: d, out };
    };
    show('start', {}, { status: 200, day: await read(A, id) });
    const a = await go('a', () => ({ note: 'Go slow' }));
    expect(of(a.out.day, 'order')).toEqual([1, 2, 4, 5]);
    const b1 = await go('b text', () => ({ exercises: [{ from: 1, notes: 'Hold' }, { from: 2 }, { from: 4 }, { from: 5 }] }));
    expect([b1.out.day.exercises[0].notes, b1.out.day.note]).toEqual(['Hold', 'Go slow']);
    const b2 = await go('b null', () => ({ exercises: [{ from: 6, notes: null }, { from: 7 }, { from: 8 }, { from: 9 }] }));
    expect(b2.out.day.exercises[0].notes).toBeNull();
    await go('b back', () => ({ exercises: [{ from: 10, notes: 'Hold' }, { from: 11 }, { from: 12 }, { from: 13 }] }));
    const b3 = await go('b left out', () => ({ exercises: [{ from: 14, sets: 5 }, { from: 15 }, { from: 16 }, { from: 17 }] }));
    expect(b3.out.day.exercises[0]).toMatchObject({ notes: 'Hold', weight_lbs: 22.0462, alternatives: 1, sets: 5 });
    const c1 = await go('c swap', () => ({ exercises: [{ from: 18, exercise_external_id: FRONT }, { from: 19 }, { from: 20 }, { from: 21 }] }));
    expect(c1.out.day.exercises[0]).toMatchObject({ notes: null, weight_lbs: null, alternatives: 0, sets: 5 });
    const c2 = await go('c swap with a note', () => ({ exercises: [{ from: 22, exercise_external_id: PUSH, notes: 'New' }, { from: 23 }, { from: 24 }, { from: 25 }] }));
    expect(c2.out.day.exercises[0]).toMatchObject({ notes: 'New', weight_lbs: null });
    const d1 = await go('d rounds', () => ({ exercises: [{ from: 26 }, { from: 27, sets: 6 }, { from: 28, sets: 6 }, { from: 29 }] }));
    expect(of(d1.out.day, 'superset_group_id')).toEqual([null, 'g', 'g', null]);
    const d2 = await go('d one alone', () => ({ exercises: [{ from: 30 }, { from: 31 }, { from: 33 }] }));
    expect(of(d2.out.day, 'superset_group_id')).toEqual([null, null, null]);
    const e1 = await go('e weights', () => ({ exercises: [{ from: 34, weight_lbs: 187.5 }, { from: 35, weight_lbs: 0 }, { from: 36, weight_lbs: 22.0462 }, { ...ADD }, { ...ADD, weight_lbs: 0 }] }));
    expect(of(e1.out.day, 'weight_lbs')).toEqual([187.5, 0, 22.0462, null, 0]);
    const e2 = await go('e clear and swap', (x) => ({ exercises: x.exercises.map((r: any, i: number) => ({ from: r.order, ...(i === 0 ? { weight_lbs: null } : i === 2 ? { exercise_external_id: FRONT } : i === 1 ? { exercise_external_id: SQUAT, weight_lbs: 95 } : {}) })) }));
    expect(of(e2.out.day, 'weight_lbs')).toEqual([null, 95, null, null, 0]);
  });
});
