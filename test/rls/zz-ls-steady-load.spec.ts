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

jest.setTimeout(240_000);
(DB_URL ? describe : describe.skip)('PLAN-DAYS-SAVE', () => {
  const realIt = (globalThis as any).it;
  const it: any = Object.assign(() => undefined, { each: () => () => undefined });
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=6');
  const log = [{ emit: 'event' as const, level: 'query' as const }];
  const prisma = new PrismaService({ datasources: { db: { url } }, log });
  /** The beginning of each statement but "SELECT 1", Prisma's own look at a connection that stood idle: no call asks it. */
  let asked: string[] = [];
  stub<any>(prisma).$on('query', ({ query }: { query: string }) => {
    if (query !== 'SELECT 1') asked.push(query.slice(0, 60));
  });
  /** Waits until nothing was asked of the database for 300 ms: what a call still does after its answer is over. */
  const quiet = async () => {
    for (let before = -1; before !== asked.length; ) {
      before = asked.length;
      await new Promise((next) => setTimeout(next, 300));
    }
  };
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const audit = new AuditService(prisma);
  const coaches = new CoachService(prisma, audit, new ConsentService(prisma, audit), scope);
  let app: INestApplication;
  const noise = new PrismaService({ datasources: { db: { url } } });
  const burners: any[] = [];
  let noisy = true;
  /** The audit row of a read is held up for up to this many seconds, by chance. */
  const sleepy = (most: number) =>
    noise.$executeRawUnsafe(
      `CREATE OR REPLACE FUNCTION ls_sleepy() RETURNS trigger LANGUAGE plpgsql AS $f$ BEGIN PERFORM pg_sleep(random() * ${most}); RETURN NEW; END $f$`,
    );
  beforeAll(async () => {
    await sleepy(0.25);
    await noise.$executeRawUnsafe(
      `CREATE TRIGGER ls_sleepy BEFORE INSERT ON "AuditLog" FOR EACH ROW WHEN (NEW.action = 'coach.viewed_client_data') EXECUTE FUNCTION ls_sleepy()`,
    );
    const { spawn } = await import('child_process');
    const { cpus } = await import('os');
    for (let i = 0; i < cpus().length * 2; i++)
      burners.push(spawn(process.execPath, ['-e', 'setTimeout(() => process.exit(), 600000); (function f(){ const t = Date.now(); while (Date.now() - t < 50); setImmediate(f); })()'], { stdio: 'ignore' }));
    for (let i = 0; i < 4; i++)
      void (async () => {
        while (noisy)
          await noise.$queryRawUnsafe(`SELECT count(*)::int FROM generate_series(1, 400000) a JOIN "User" u ON true`).catch(() => undefined);
      })();
  });
  afterAll(async () => {
    noisy = false;
    burners.forEach((b) => b.kill());
    await noise.$disconnect();
  });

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
    const orderBy = { id: 'asc' as const };
    const days = await prisma.clientWorkoutAssignment.findMany({ ...all, orderBy });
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

  describe('the five rules the phone relies on', () => {
    it('(a) a note alone keeps the exercises and their numbers; left out keeps it, null clears it', async () => {
      const [A, id] = await one();
      const old = [{ exercise_external_id: SQUAT, order: 5, sets: 3, reps_or_duration_seconds: 8 }];
      await write(id, { exercises_json: old });
      const { before, day, ...out } = await change(A, id, () => ({ note: '  Go slow ' }));
      expect(out).toMatchObject({ status: 200, changed: [id], stayed: [] });
      const { version, note, ...rest } = day;
      expect([before, note]).toEqual([{ ...rest, version: before.version, note: null }, 'Go slow']);
      const none = { note_before: null, note_by_before: null };
      const last = { change_id: out.change_id, by: K, at: NOW, version, ...none };
      const kept = { next: 6, first: expect.any(Array), origins: {}, versions: [] };
      const by = { last: { ...last, exercises: false }, note_by: K, kept_earlier: false };
      expect((await copyOf(id)).exercises_json).toEqual(old);
      expect(await column(id)).toEqual({ ...kept, ...by });

      const sets = await edit(A, id, { 5: { sets: 4 } });
      expect([sets.day.note, of(sets.day, 'order')]).toEqual(['Go slow', [6]]);
      expect((await column(id)).note_by).toBe(K);
      for (const none of [null, '   ']) {
        const cleared = await change(A, id, () => ({ note: none }));
        expect([cleared.day.note, of(cleared.day, 'order')]).toEqual([null, [6]]);
        const now = { note_by: null, last: { note_before: 'Go slow' } };
        expect(await column(id)).toMatchObject({ ...now, versions: [{ note_by: K }] });
        await change(A, id, () => ({ note: 'Go slow' }));
      }
      expect((await change(A, id, () => ({}))).status).toBe(400); // neither one
    });

    it('(b) a field left out stays; null clears a note, a rest, a weight; a row left out goes', async () => {
      const [A, id] = await one();
      const none = { notes: null, rest_seconds: null, weight_lbs: null };
      const rows = [
        { from: 5, notes: ' Hold ' },
        { from: 1, ...none },
      ];
      const { day, before } = await change(A, id, () => ({ exercises: rows }));
      const [squat, , , plank] = seen(before);
      expect(seen(day)).toEqual([
        { ...plank, notes: 'Hold' },
        { ...squat, ...none },
      ]);
      expect([of(day, 'order'), day.removed]).toEqual([
        [6, 7],
        [PUSH, FRONT],
      ]);
      // The client trains exactly that, and reads nothing of who changed it.
      const mine = JSON.stringify(await builder.getMyAssignment(A, id));
      expect(of(JSON.parse(mine), 'notes')).toEqual(['Hold', null]);
      expect(mine).not.toMatch(/coach_edits|versions|origins/);
    });

    it('(c) a swap keeps counts, unit, rest and superset; the weight, the note and swap choices go', async () => {
      const [A, id] = await one();
      const brought = { weight_lbs: 187.5, notes: 'New' };
      const { day, before } = await edit(A, id, { 1: OWN, 2: { ...OWN, ...brought } });
      const [squat, push, ...rest] = seen(before);
      const swapped = [
        { ...squat, ...OWN, ...NONE },
        { ...push, ...OWN, ...brought },
      ];
      expect(seen(day)).toEqual([...swapped, ...rest]);
      expect(of(day, 'superset_group_id')).toEqual([null, 'g', 'g', null]);
      // Back to the exercise it was, with its first weight and note as stored: a note never sets the unit.
      const back = { exercise_external_id: SQUAT, ...NOTED };
      const reps = { exercise_external_id: FRONT, notes: 'REPS. Count' };
      const both = await edit(A, id, { 6: back, 9: reps });
      expect(both.day.exercises[0]).toMatchObject({ ...back, unit: 'reps', was: null });
      expect(both.day.exercises[3]).toMatchObject({ ...reps, unit: 'seconds' });
      // The exercise it is already is no swap.
      const same = await edit(A, id, { 10: { exercise_external_id: SQUAT, sets: 5 } });
      expect(same.day.exercises[0]).toMatchObject({ ...NOTED, sets: 5, was: { sets: 3 } });
    });

    it('(d) rounds go to every exercise of a superset; one left alone in it becomes a normal one', async () => {
      const g = (n: number) => exercise(n, PUSH, { superset_group_id: 'g' });
      const [A, id] = await one([g(1), g(2), g(3), exercise(4, SQUAT)]);
      const after = async (...numbers: number[]) => {
        const exercises = numbers.map((from) => ({ from, sets: 4 }));
        const { day } = await change(A, id, () => ({ exercises }));
        expect(of(day, 'sets')).toEqual([4, 4, 4]);
        return of(day, 'superset_group_id');
      };
      expect(await after(1, 3, 4)).toEqual(['g', 'g', null]); // of three, the middle one out
      expect(await after(5, 7, 6)).toEqual([null, null, null]); // another one moved in between
      await write(id, { exercises_json: [g(1), g(2), exercise(4, SQUAT)] });
      const { day } = await change(A, id, () => ({ exercises: [{ from: 2 }, { from: 4 }] }));
      expect(of(day, 'superset_group_id')).toEqual([null, null]); // of two, one out
      // Alone as it is stored: setting that right is no change of its own.
      await write(id, { exercises_json: [g(1)] });
      expect((await untouched(A, () => edit(A, id, {}))).changed).toEqual([]);
    });

    it('(e) an added exercise brings its id, sets, count and unit; no superset, no swap choices', async () => {
      const [A, id] = await one();
      for (const field of Object.keys(ADD)) {
        const less = { ...ADD, [field]: undefined };
        const out = await change(A, id, (d) => ({ exercises: [...list(d), less] }));
        expect([field, out.status]).toEqual([field, 400]);
      }
      const exercises = [
        { from: 2 },
        ADD,
        { from: 4 },
        { ...ADD, weight_lbs: 0, rest_seconds: 60 },
      ];
      const { day } = await change(A, id, () => ({ exercises }));
      const added = { ...PLAIN, ...ADD };
      expect(seen(day)[1]).toEqual(added);
      expect(seen(day)[3]).toEqual({ ...added, weight_lbs: 0, rest_seconds: 60 });
      expect(of(day, 'added')).toEqual([false, true, false, true]);
      // Nothing else in the request: one more at the end is a change, and so is that one taken off.
      const more = await change(A, id, (d) => ({ exercises: [...list(d), ADD] }));
      expect([more.changed, of(more.day, 'order')]).toEqual([[id], [10, 11, 12, 13, 14]]);
      const less = await change(A, id, (d) => ({ exercises: list(d).slice(0, 4) }));
      expect([less.changed, of(less.day, 'order')]).toEqual([[id], [15, 16, 17, 18]]);
    });

    it.each([1, 7, 42])(
      'random days, seed %i: the request on the day read is the day answered',
      async (seed) => {
        let last = seed;
        const r = () => (last = (last * 48271) % 2147483647) / 2147483647;
        const some = <X>(share: number, what: X) => (r() < share ? what : {});
        const pick = <X>(...from: X[]): X => from[Math.floor(r() * from.length)];
        const id_ = () => ({ exercise_external_id: pick(SQUAT, PUSH, FRONT, 'my-own-move') });
        const fields = () => ({
          ...some(0.3, { sets: pick(1, 2, 5, 100) }),
          ...some(0.2, { reps_or_duration_seconds: pick(1, 12), unit: pick('reps', 'seconds') }),
          ...some(0.2, { weight_lbs: pick(null, 0, 187.5, 22.0462) }),
          ...some(0.2, { rest_seconds: pick(null, 0, 60) }),
          ...some(0.2, { notes: pick(null, ' ', 'Slow ', 'SECONDS. Hold') }),
        });
        const [A, id] = await one();
        let day = await read(A, id);
        let [top, saves] = [5, 0];
        for (let step = 0; step < 45; step++) {
          const stay = list(day).filter(() => r() > 0.12);
          const rows = stay.map((row) => ({ ...row, ...fields(), ...some(0.15, id_()) }));
          if (rows.length === 0 || r() < 0.3) rows.push({ ...COUNT, ...id_(), ...fields() });
          if (r() < 0.4) rows.splice(Math.floor(r() * rows.length), 0, ...rows.splice(0, 1));
          const note = pick(undefined, undefined, null, 'Easy', ' Easy ', 'Hard');
          const body = note === undefined || r() < 0.8 ? { exercises: rows, note } : { note };
          const out = await save(A, id, { version: day.version, ...body });
          const want = put(day, body);
          expect({ rows: seen(out.day), note: out.day.note }).toEqual(want);
          expect(await read(A, id)).toEqual(out.day);
          // Every exercise has a new number, never used before, or none has.
          const asked = body.exercises?.map((e: any) => e.from) ?? of(day, 'order');
          const now = JSON.stringify([asked, want.rows]);
          const same = now === JSON.stringify([of(day, 'order'), seen(day)]);
          const fresh = want.rows.map((_: any, i: number) => top + 1 + i);
          expect(of(out.day, 'order')).toEqual(same ? of(day, 'order') : fresh);
          const saved = !same || want.note !== day.note;
          expect(out.changed).toEqual(saved ? [id] : []);
          if (!same) top += fresh.length;
          if (saved) saves += 1;
          day = out.day;
        }
        expect((await audited(A)).length).toBe(saves);
        expect(saves).toBeGreaterThan(35);
      },
    );
  });

  describe('what is taken and what is refused', () => {
    it('the limits of the builder; every request outside them is 400 and changes nothing', async () => {
      const [A, id] = await one();
      const { version } = await read(A, id);
      const rows = (n: number) => Array.from({ length: n }, () => ADD);
      const long = 'x'.repeat(500);
      const wrong = {
        from: [3, '1', null, 1.5],
        sets: [0, 101, 2.5, '3', null],
        ...{ reps_or_duration_seconds: [0, 1.5, 2147483648, null], unit: ['minutes', null] },
        ...{ rest_seconds: [-1, 0.5, 2147483648], weight_lbs: [-1, '5', '1e999'] },
        ...{ exercise_external_id: ['', null, 7], notes: [`${long}x`, 5], order: [1] },
        ...{ superset_group_id: [null, 'g'], alternative_external_ids: [[]] },
      };
      const lists = [[], rows(201), [{ from: 1 }, { from: 2 }, { from: 1 }], null, [null], [[ADD]]];
      const bodies: object[] = [
        ...Object.entries(wrong).flatMap(([field, values]) =>
          values.map((value) => ({ exercises: [{ from: 1, [field]: value }] })),
        ),
        ...lists.map((exercises) => ({ exercises })),
        ...[{ note: `${long}x` }, { note: 5 }, { note: 'x', version: '' }],
        ...[null, 'x', ['made-up'], [5], [id], [A, A], Array.from({ length: 201 }, randomUUID)].map(
          (also) => ({ note: 'x', also }),
        ),
        ...[
          { note: 'x', version: 5 },
          { note: 'x', exercises: null },
        ],
        { note: 'x', version: undefined },
      ];
      const note = { version, note: 'x' };
      await untouched(A, async () => {
        for (const body of bodies) {
          const out = await save(A, id, { version, ...body });
          expect([body, out.status]).toEqual([body, 400]);
        }
        expect((await save(A, id, note, { key: 'made-up' })).status).toBe(400);
        expect((await call('PUT', `made-up/plan-days/${id}`, note)).status).toBe(400);
        expect((await call('PUT', `${A}/plan-days/made-up`, note)).status).toBe(400);
      });

      const edge = { ...ADD, sets: 100, reps_or_duration_seconds: 1, rest_seconds: 0 };
      const exercises = [...rows(199), { ...edge, notes: ` ${long} ` }];
      const { status, day } = await save(A, id, { version, exercises, note: ` ${long} ` });
      expect([status, day.note, day.exercises.length]).toEqual([200, long, 200]);
      expect(day.exercises[199]).toMatchObject({ ...edge, notes: long });
      const single = await save(A, id, { version: day.version, exercises: [{ from: 6, sets: 1 }] });
      expect(seen(single.day)).toEqual([{ ...PLAIN, ...ADD, sets: 1 }]);
    });

    it('a weight: set, changed, cleared, left out, 0, 187.5, one of a superset, and with every digit', async () => {
      const [A, id] = await one();
      const steps: [object, unknown[]][] = [
        [{ 2: { weight_lbs: 187.5 }, 4: { sets: 4 } }, [22.0462, 187.5, null, null]],
        [{ 6: { weight_lbs: 0 }, 9: { weight_lbs: 0.1 + 0.2 } }, [0, 187.5, null, 0.1 + 0.2]],
        [{ 10: { weight_lbs: null }, 11: { weight_lbs: 1e6 } }, [null, 1e6, null, 0.1 + 0.2]],
        [{ 14: { weight_lbs: 22.0462 } }, [22.0462, 1e6, null, 0.1 + 0.2]],
      ];
      for (const [over, want] of steps) {
        expect(of((await edit(A, id, over)).day, 'weight_lbs')).toEqual(want);
      }
      const { day } = await edit(A, id, { 18: { weight_lbs: 0 } });
      expect(day.exercises[0].was).toEqual({ weight_lbs: 22.0462 });
    });

    it('a day that is done, left out, changed since, damaged or not there: its code, nothing written', async () => {
      const [[A, id], [B, other]] = [await one(), await one()];
      const { day } = await change(A, id, () => ({ note: 'Easy' }));
      const { exercises_json, coach_edits_json } = await copyOf(id);
      const whole = { exercises_json, coach_edits_json };
      const set = (data: object) => prisma.clientWorkoutAssignment.update({ where: { id }, data });
      const twin = { exercises_json: [exercise(1, SQUAT), exercise(1, PUSH)] };
      const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const cases: [string, () => Promise<unknown>, string][] = [
        ['done', () => set({ completed_at: new Date() }), 'day_done'],
        ['left out', () => set({ completed_at: null, skipped_at: new Date() }), 'day_left_out'],
        ['another note', () => set({ skipped_at: null, client_note: 'New' }), 'day_changed'],
        ['one number twice', () => write(id, twin), 'day_changed'],
        ['too high', () => write(id, { exercises_json: [exercise(2 ** 31, PUSH)] }), 'day_changed'],
        [
          'no column',
          () => write(id, { ...whole, coach_edits_json: { next: 'x' } }),
          'day_changed',
        ],
      ];
      for (const [name, prepare, code] of cases) {
        await prepare();
        const now = await read(A, id);
        // A finish and a day left out are told before the version; damage is refused with the version it reads as now.
        const old: any = { done: 'old', 'left out': 'old', 'another note': day.version };
        const version = old[name] ?? now.version;
        const body = { version, note: 'Late', exercises: [{ from: 1 }] };
        warn.mockClear();
        const out = await untouched(A, () => save(A, id, body));
        expect([name, out.status, out.code]).toEqual([name, 409, code]);
        expect(out.message).toMatch(/^(This|The) .+\.$/);
        expect(now.can_change).toBe(name === 'another note');
        const logged = warn.mock.calls.map(([line]) => String(line).includes(id));
        expect(logged).toEqual(name === 'no column' ? [true] : []);
      }
      await write(id, whole);
      await set({ client_note: 'Easy' });
      const late = { version: day.version, note: 'Late' };
      const [foreign, gone] = await untouched(B, async () => [
        await save(A, other, late),
        await save(A, randomUUID(), late),
      ]);
      expect([foreign.status, foreign.message]).toEqual([404, gone.message]);
      expect((await save(A, id, late)).status).toBe(200);
    });

    it('what changes nothing is answered with the day; nothing is written, not even a first copy', async () => {
      const [A, id] = await one();
      await change(A, id, () => ({ note: 'Easy' }));
      const same = { 1: { sets: 3, notes: ' SECONDS. Slow ', exercise_external_id: SQUAT } };
      const none = async (more: object) => {
        const { before, ...out } = await untouched(A, () => edit(A, id, same, more));
        expect(out).toMatchObject({ status: 200, day: before, changed: [], stayed: [] });
      };
      await none({ note: ' Easy ' });
      const spaced = { client_note: ' Easy ' }; // as another door may have stored it
      await prisma.clientWorkoutAssignment.update({ where: { id }, data: spaced });
      await none({ note: 'Easy' });
      await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
      await none({});
    });
  });

  describe('the same tap again, and two at once', () => {
    it('one key, tapped again at any time later: the day as it is now, and nothing changes', async () => {
      const [A, id] = await one();
      const as = { key: randomUUID() };
      const first = await edit(A, id, { 1: { sets: 4 } }, {}, as);
      const body = { version: first.before.version, note: 'Never', exercises: [{ from: 1 }] };
      const again = async (day: any) => {
        const answer = { change_id: as.key, day, changed: [id], stayed: [] };
        expect(await untouched(A, () => save(A, id, body, as))).toEqual({ status: 200, ...answer });
      };
      await again(first.day);
      await again((await edit(A, id, { 6: { sets: 5 } })).day);
      await builder.completeAssignment(A, id, stub({ idempotency_key: randomUUID() }));
      await again(await read(A, id));
      await moveTo(O, A); // a coach who lost the client reads nothing
      const lost = await save(A, id, body, as);
      expect([lost.status, lost.day]).toEqual([403, undefined]);
    });

    it('two coaches with one version: the second is told that the day changed', async () => {
      const [A, id] = await one();
      await seat(A);
      const { version } = await read(A, id);
      expect((await save(A, id, { version, note: 'K' })).status).toBe(200);
      expect((await save(A, id, { version, note: 'S' }, { who: S })).code).toBe('day_changed');
      const now = await edit(A, id, { 1: { sets: 4 } }, {}, { who: S });
      expect([now.status, now.day.note, (await column(id)).note_by]).toEqual([200, 'K', K]);
    });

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
    /** Holds a save open just before its end, until what `other` starts waits for it. */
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

    it('at once with one key: one change, one answer; with two keys: one change, one told', async () => {
      const [A, id] = await one();
      const day = await read(A, id);
      const tap = (on: any, over: object, key = randomUUID()) => {
        const body = { version: on.version, exercises: list(on, over) };
        return () => save(A, id, body, { key });
      };
      const same = tap(day, { 1: { sets: 4 } });
      const [wait, a, b] = await savedFirst(same, same);
      expect([wait, a.status, b]).toEqual([true, 200, a]);
      expect([(await column(id)).versions.length, (await audited(A)).length]).toEqual([1, 1]);
      const [again, c, d] = await savedFirst(tap(a.day, { 6: { sets: 5 } }), tap(a.day, { 6: {} }));
      expect([again, c.status, d.status, d.code]).toEqual([true, 200, 409, 'day_changed']);
      expect([(await column(id)).versions.length, (await audited(A)).length]).toEqual([2, 2]);
    });

    it('a coach takes the day off the plan while another one saves it, in both orders: the day is gone', async () => {
      const start = async () => {
        const [A, id] = await one();
        const { version } = await read(A, id);
        const who = { actorId: K, tenantId: K, clientId: A };
        const off = (tx: any) => takeOffPlan(tx, who, { workoutIds: [id] });
        return { A, id, off, saving: () => save(A, id, { version, note: 'x' }) };
      };
      const x = await start();
      let saved: Promise<any> | undefined;
      const wait = await prisma.$transaction(async (tx) => {
        await x.off(tx);
        saved = x.saving();
        return waited();
      });
      expect([wait, (await saved).status, (await audited(x.A)).length]).toEqual([true, 404, 0]);
      const y = await start();
      const [also, mine, gone] = await savedFirst(y.saving, () => prisma.$transaction(y.off));
      expect([also, mine.status, gone]).toEqual([true, 200, { removed: 1, kept: 0 }]);
      expect(await read(y.A, y.id)).toBeUndefined();
    });

    it('a client who moves to another coach while a save waits for a day: that save is refused', async () => {
      const [A, id] = await one();
      const later = await single(A, DAY);
      for (const held of [id, later]) {
        await moveTo(K, A);
        const { version } = await read(A, id);
        const body = { version, exercises: [{ from: 1 }], also: held === id ? undefined : [later] };
        let saved: Promise<any> | undefined;
        const wait = await prisma.$transaction(async (tx) => {
          await tx.$queryRaw`SELECT 1 FROM "ClientWorkoutAssignment" WHERE "id" = ${held} FOR UPDATE`;
          saved = save(A, id, body);
          const waits = await waited();
          await moveTo(O, A);
          return waits;
        });
        expect([wait, (await saved).status, (await audited(A)).length]).toEqual([true, 403, 0]);
      }
    });

    it('a save over 12 days while the client finishes one of them, in both orders: what was trained stays', async () => {
      const none: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
      const logged = { exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1 };
      const set = { ...logged, reps_per_set: [8], weight_per_set: [0], plan_order: 1 };
      const start = async () => {
        const [A, id] = await one();
        const rest = await program(A, 'bulk_assign', 6, [exercise(1, SQUAT), exercise(2, PUSH)]);
        const [late, also] = [rest[4], rest.slice(0, 11)];
        const { version } = await read(A, id);
        const body = { version, also, exercises: list({ exercises: DAY }, { 1: { sets: 4 } }) };
        // Trained as it was given, before the coach's change reached the phone.
        const exercises = [{ ...set, plan_assignment_id: late }];
        const data = { workout_name: 'Day', workout_type: 'strength', exercises };
        await new WorkoutService(prisma, none, none).createWorkout(A, stub(data));
        const finish = (b: WorkoutBuilderService) => others.finish(b, A, late);
        return { late, also, id, finish, saving: () => save(A, id, body) };
      };
      const day = async (id: string) => {
        const { completed_at } = await prisma.clientWorkoutAssignment.findFirstOrThrow({
          where: { id },
        });
        const { exercises_json: rows, coach_edits_json: edits }: any = await copyOf(id);
        return [completed_at !== null, rows[0].order, rows[0].sets, edits?.versions.length ?? 0];
      };
      const x = await start();
      let saved: Promise<any> | undefined;
      const wait = await prisma.$transaction(async (tx) => {
        await x.finish(new WorkoutBuilderService(stub(tx)));
        saved = x.saving();
        return waited();
      });
      const out = await saved;
      const rest = x.also.filter((d) => d !== x.late);
      expect([wait, out.status, out.changed, out.stayed]).toEqual([
        true,
        200,
        [x.id, ...rest],
        [x.late],
      ]);
      expect([await day(x.late), await day(rest[9])]).toEqual([
        [true, 1, 3, 0],
        [false, 3, 4, 1],
      ]);
      const y = await start();
      const [also, mine] = await savedFirst(y.saving, () => y.finish(builder));
      expect([also, mine.changed, mine.stayed]).toEqual([true, [y.id, ...y.also], []]);
      expect(await day(y.late)).toEqual([true, 1, 3, 2]); // the version that was trained stands again
    });

    it('a change taken back while the client finishes one of its days, in both orders: what was trained stays', async () => {
      const start = async () => {
        const [A, id] = await one();
        const late = await single(A, DAY);
        const { change_id } = await edit(A, id, { 1: { sets: 4 } }, { also: [late] });
        await trained(A, late, 6);
        const finish = (b: WorkoutBuilderService) => others.finish(b, A, late);
        const day = async () => {
          const { state, exercises, kept_earlier } = await read(A, late);
          return [state, exercises[0].order, exercises[0].sets, kept_earlier];
        };
        return { id, late, finish, day, undoing: () => undo(A, change_id, [late, id]) };
      };
      const x = await start();
      let undone: Promise<any> | undefined;
      const wait = await prisma.$transaction(async (tx) => {
        await x.finish(new WorkoutBuilderService(stub(tx)));
        undone = x.undoing();
        return waited();
      });
      const out = await undone;
      expect([wait, out.back, out.stayed]).toEqual([true, [x.id], [x.late]]);
      expect(await x.day()).toEqual(['done', 6, 4, false]);
      const y = await start();
      const [also, mine] = await savedFirst(y.undoing, () => y.finish(builder));
      expect([also, mine.back, mine.stayed]).toEqual([true, [y.late, y.id], []]);
      expect(await y.day()).toEqual(['done', 6, 4, true]); // the version that was trained stands again
    });

    const others: Record<string, (b: WorkoutBuilderService, A: string, id: string) => any> = {
      finish: (b, A, id) => b.completeAssignment(A, id, stub({ idempotency_key: 'k' })),
      skip: (b, A, id) => b.updateAssignment(A, id, { skip: true }),
      move: (b, A, id) =>
        b.updateAssignment(A, id, stub({ scheduled_for: '2026-10-16T00:00:00Z' })),
    };
    it.each([
      ['finish', [409, 'day_done', 'done', '14', 3], [200, 'done', '14', 4]],
      ['skip', [409, 'day_left_out', 'left_out', '14', 3], [200, 'left_out', '14', 4]],
      ['move', [200, undefined, 'open', '16', 4], [200, 'open', '16', 4]],
      ['Roman', [409, 'day_changed', 'open', '14', 6], [200, 'open', '14', 4]],
    ])(
      'a %s against a save, in both orders: the second waits, nothing is lost',
      async (name, first, second) => {
        const start = async () => {
          const [A, id] = await one();
          const { fingerprint } = stub<any>(await builder.readAssignmentPrescription(prisma, id));
          const sets = { expectedFingerprint: fingerprint, sets: new Map([[1, 6]]) };
          const other = (tx: any) => {
            const inside = new WorkoutBuilderService(tx);
            if (name === 'Roman') return inside.replaceAssignmentSets(tx, id, sets);
            return others[name](inside, A, id);
          };
          const { version } = await read(A, id);
          const body = { version, exercises: list({ exercises: DAY }, { 1: { sets: 4 } }) };
          const after = async () => {
            const { state, day, exercises } = await read(A, id);
            return [state, day.slice(8), exercises[0].sets];
          };
          return { id, other, after, saving: () => save(A, id, body) };
        };
        const x = await start();
        let saved: Promise<any> | undefined;
        const wait = await prisma.$transaction(async (tx) => {
          await x.other(tx);
          saved = x.saving();
          return waited();
        });
        const out = await saved;
        expect([wait, out.status, out.code, ...(await x.after())]).toEqual([true, ...first]);
        const y = await start();
        const theirs = () => prisma.$transaction((tx) => y.other(tx));
        const [also, mine, late] = await savedFirst(y.saving, theirs);
        expect([also, mine.status, ...(await y.after())]).toEqual([true, ...second]);
        if (name === 'Roman') expect(late).toEqual({ ok: false, reason: 'changed' });
        expect((await column(y.id)).versions[0].rows[0].sets).toBe(3);
      },
    );
  });

  describe('the change goes on to the days of "also"', () => {
    const rows = async (id: string) => (await copyOf(id)).exercises_json as any[];

    it('one tap over a library program, a package and single workouts: only what fits, only this client, one change', async () => {
      const [[A, id], [B, theirs]] = [await one(), await one()];
      const library = await program(A, 'bulk_assign', 2, [exercise(1, SQUAT), exercise(2, PUSH)]);
      const bought = await program(A, 'package', 1, [
        exercise(1, 'plank', TIMED),
        exercise(7, 'back-squat', { sets: 5, weight_lbs: 80, notes: 'Deep' }),
      ]);
      const alone = await Promise.all(
        [DAY, [exercise(1, PUSH)], DAY, DAY, DAY, DAY].map((d) => single(A, d)),
      );
      const [twin, other, done, left, broken, bare] = alone;
      const set = (day: string, data: object) =>
        prisma.clientWorkoutAssignment.update({ where: { id: day }, data });
      await set(done, { completed_at: new Date() });
      await set(left, { skipped_at: new Date() });
      await set(twin, { client_note: 'Mine' });
      await write(broken, { exercises_json: [exercise(1, SQUAT), { order: 2, notes: 'No name' }] });
      await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: bare } });
      const plans = () => prisma.workoutPlanExercise.findMany({ orderBy: { id: 'asc' } });
      const [before, was, still] = [await plans(), await stored(B), [other, done, left, broken]];
      const copies = async () => JSON.stringify(await Promise.all(still.map(copyOf)));
      const kept = await copies();

      const no = [theirs, other, done, randomUUID(), left, broken, bare];
      const fits = [...library, twin, ...bought];
      const also = [...no.slice(0, 3), ...fits, ...no.slice(3)];
      const as = { key: randomUUID() };
      const over = {
        1: { ...OWN, sets: 4 },
        4: { weight_lbs: 0.1 + 0.2 },
        5: { rest_seconds: 60 },
      };
      const out = await edit(A, id, over, { also, note: 'x' }, as);
      expect(out).toMatchObject({ status: 200, changed: [id, ...fits], stayed: no });
      // The twin reads as this day does, its own note aside; the others keep their own numbers.
      const now = await read(A, twin);
      expect([seen(now), now.note]).toEqual([seen(out.day), 'Mine']);
      expect(of(now, 'was')).toEqual(of(out.day, 'was'));
      expect(
        (await rows(library[0])).map((r) => [r.order, r.exercise_external_id, r.sets]),
      ).toEqual([
        [3, 'my-own-move', 4],
        [4, PUSH, 3],
      ]);
      const [plank, squat] = await rows(bought[1]);
      expect(plank).toMatchObject({ order: 8, exercise_external_id: 'plank', rest_seconds: 60 });
      expect(squat).toMatchObject({ order: 9, ...OWN, sets: 5, weight_lbs: null, notes: null });
      for (const day of fits) {
        const { last, versions, note_by } = await column(day);
        const [change, note] = [
          { change_id: as.key, by: K, at: NOW },
          day === twin ? 'Mine' : null,
        ];
        expect([last, note_by]).toMatchObject([
          { ...change, exercises: true, note_before: note },
          null,
        ]);
        expect(versions).toMatchObject([{ ...change, note }]);
      }
      expect((await column(twin)).last.version).toBe(now.version);
      const none = { where: { assignment_id: bare } };
      expect(await prisma.clientWorkoutAssignmentSnapshot.count(none)).toBe(0);
      expect([await copies(), await plans(), await stored(B)]).toEqual([kept, before, was]);
      const [row, ...more] = await audited(A);
      expect(more).toEqual([]);
      expect(row.metadata).toEqual({ change_id: as.key, days: 8, exercises: true, note: true });
      expect(row).toMatchObject({ target_type: 'workout_assignment', target_id: id });

      // The same key after one of the days was changed again and one is finished: the same answer, nothing written.
      await edit(A, twin, { 6: { sets: 9 } });
      await builder.completeAssignment(A, library[0], stub({ idempotency_key: randomUUID() }));
      const again = { version: 'old', exercises: [{ from: 1 }], also };
      const { changed, stayed, status } = await untouched(A, () => save(A, id, again, as));
      expect([status, changed, stayed]).toEqual([200, [id, ...fits], no]);
    });

    it('a refused day writes nothing anywhere; the note alone, or what changes nothing, stays on this day', async () => {
      const [A, id] = await one();
      const twin = await single(A, DAY);
      const also = [twin, ...Array.from({ length: 199 }, randomUUID)];
      const late = { version: 'old', exercises: [{ from: 1, sets: 9 }], also };
      expect((await untouched(A, () => save(A, id, late))).code).toBe('day_changed');
      const same = await untouched(A, () => edit(A, id, {}, { also }));
      expect([same.changed, same.stayed]).toEqual([[], also]);
      const noted = await edit(A, id, {}, { also, note: 'Easy' });
      expect([noted.changed, noted.stayed, (await read(A, twin)).note]).toEqual([[id], also, null]);
      const none = await edit(A, id, {}, { also: [], note: null });
      expect([none.changed, none.stayed]).toEqual([[id], []]);
      const all = await edit(A, id, { 1: { sets: 9 } }, { also });
      expect([all.changed, all.stayed]).toEqual([[id, twin], also.slice(1)]);
    });

    realIt.each(['load 1', 'load 2', 'load 3', 'load 4', 'slow 1', 'slow 2', 'slow 3'])('24 days cost as many queries as one: %s', async (how: string) => {
      await sleepy(how.startsWith('slow') ? 1.0 : 0.25);
      const counts: [number, string[]][] = [];
      for (const more of [0, 23]) {
        const A = await person(K);
        const [id, ...rest] = await program(A, 'bulk_assign', 12, [exercise(1, SQUAT)]);
        const { days } = await call('GET', `${A}/plan-days?week=2026-10-20`);
        const exercises = [{ from: 1, sets: 4 }];
        const body = { version: days[0].version, exercises, also: rest.slice(0, more) };
        await quiet(); // what the call above still does
        asked = [];
        const { changed } = await save(A, id, body);
        await quiet();
        counts.push([changed.length, [...asked].sort()]);
      }
      const [[one, statements], many] = counts;
      const same = JSON.stringify([one, many]) === JSON.stringify([1, [24, statements]]);
      process.stdout.write(`LSX steady ${how}: same ${same}, ${statements.length} and ${many[1].length} statements\n`);
      if (how.startsWith('slow')) return;
      expect([one, many]).toEqual([1, [24, statements]]);
      expect(statements.length).toBeGreaterThan(5);
    });
  });

  it('swapped on every day and back again by hand: a light day has its own first weight, not the one of the edited day', async () => {
    const [A, id] = await one([exercise(1, SQUAT, { weight_lbs: 155 })]);
    const light = await single(A, [exercise(1, SQUAT, { weight_lbs: 95 })]);
    const before = await read(A, light);
    await edit(A, id, { 1: { exercise_external_id: FRONT } }, { also: [light] });
    const back = { exercise_external_id: SQUAT, weight_lbs: 155 };
    const out = await edit(A, id, { 2: back }, { also: [light] });
    expect(out.changed).toEqual([id, light]);
    const [now] = (await read(A, light)).exercises;
    expect(now).toEqual({ ...before.exercises[0], order: 3, alternatives: 0 });
  });

  describe('a change taken back', () => {
    const set = (id: string, data: object) =>
      prisma.clientWorkoutAssignment.update({ where: { id }, data });
    /** A day as the coach reads it, without its numbers and its version, and what the client is told was changed. */
    const shown = async (client: string, id: string) => {
      const { version: _version, exercises, ...day } = await read(client, id);
      const rows = exercises.map(({ order: _order, ...row }: any) => row);
      return { ...day, rows, told: (await builder.getMyAssignment(client, id)).coach_changes };
    };

    it('at once: each day it reached reads as before, for coach and client; one audit row; the same key again', async () => {
      const [[A, id], [B, theirs]] = [await one(), await one()];
      const [twin, other] = [await single(A, DAY), await single(A, [exercise(1, PUSH)])];
      await set(id, { client_note: 'From the plan' });
      const days = () => Promise.all([id, twin, other].map((day) => shown(A, day)));
      const [before, was] = [await days(), await stored(B)];
      const list = [{ from: 1, ...OWN }, { from: 4 }]; // a swap, and two of four taken off
      const sent = () => ({ exercises: list, note: 'Easy', also: [twin, other] });
      const out = await change(A, id, sent);
      expect([out.changed, out.stayed]).toEqual([[id, twin], [other]]);
      expect((await days()).map((d) => d.told)).toEqual([
        expect.objectContaining({ note_by: K, removed: [PUSH, 'plank'] }),
        expect.objectContaining({ note_by: null, removed: [PUSH, 'plank'] }),
        null,
      ]);

      const [as, ids] = [{ key: randomUUID() }, [theirs, id, other, randomUUID(), twin]];
      const answer = { status: 200, back: [id, twin], stayed: [theirs, other, ids[3]] };
      expect(await undo(A, out.change_id, ids, as)).toEqual(answer);
      expect([await days(), await stored(B)]).toEqual([before, was]);
      expect(before.map((d) => d.told)).toEqual([null, null, null]);
      const [, row, ...more] = await audited(A);
      const what = { exercises: true, note: true, undo: true };
      expect([row.metadata, more]).toEqual([{ change_id: as.key, days: 2, ...what }, []]);
      const who = { actor_id: K, actor_role: 'coach', tenant_coach_id: K, ip: '203.0.113.7' };
      expect(row).toMatchObject({ ...who, target_type: 'workout_assignment', target_id: id });

      // The same key after a later save and a finish: the same lists. Another key: nothing is left to take back.
      await edit(A, twin, { 8: { sets: 9 } });
      await builder.completeAssignment(A, id, stub({ idempotency_key: randomUUID() }));
      expect(await untouched(A, () => undo(A, out.change_id, ids, as))).toEqual(answer);
      const turned = { status: 200, back: [twin, id], stayed: [ids[3], other, theirs] };
      const backwards = [...ids].reverse();
      expect(await undo(A, out.change_id, backwards, as)).toEqual(turned);
      const late = await untouched(A, () => undo(A, out.change_id, ids));
      expect(late).toEqual({ status: 200, back: [], stayed: ids });
    });

    it('a day saved, noted, counted anew by Roman, finished or left out since stays, and so does a damaged one', async () => {
      const [A, id] = await one();
      const kinds = ['saved', 'noted', 'counted', 'done', 'left out', 'damaged', 'free'];
      const days = await Promise.all(kinds.map(() => single(A, DAY)));
      const [saved, noted, counted, done, left, damaged, free] = days;
      const { change_id, changed } = await edit(A, id, { 1: { sets: 4 } }, { also: days });
      expect(changed).toEqual([id, ...days]);
      await edit(A, saved, { 7: { sets: 5 } });
      await set(noted, { client_note: 'New' });
      const { fingerprint } = stub<any>(await builder.readAssignmentPrescription(prisma, counted));
      const sets = { expectedFingerprint: fingerprint, sets: new Map([[6, 2]]) };
      await prisma.$transaction((tx) => builder.replaceAssignmentSets(tx, counted, sets));
      await builder.completeAssignment(A, done, stub({ idempotency_key: randomUUID() }));
      await builder.updateAssignment(A, left, { skip: true });
      const { exercises_json } = await copyOf(damaged);
      const broken = [...stub<object[]>(exercises_json), { order: 99, notes: 'No name' }];
      await write(damaged, { exercises_json: broken });
      const kept = async () => {
        const still = await Promise.all(days.slice(0, 6).map(copyOf));
        return JSON.stringify(still);
      };
      const before = await kept();
      const out = await undo(A, change_id, [...days, id]);
      expect([out.back, out.stayed]).toEqual([[free, id], days.slice(0, 6)]);
      expect(await kept()).toBe(before);
      expect((await audited(A)).pop()!.metadata).toMatchObject({ days: 2, note: false });
    });

    it('a workout started in between: the finish shows the version that was trained, before or after the change', async () => {
      const [A, id] = await one();
      const twin = await single(A, DAY);
      const { change_id } = await edit(A, id, { 1: { sets: 4 } }, { note: 'Easy', also: [twin] });
      expect((await undo(A, change_id, [id, twin])).back).toEqual([id, twin]);
      expect((await edit(A, id, { 10: { sets: 9 } })).changed).toEqual([id]); // and saved again
      for (const [day, number, sets, note, told] of [
        [id, 6, 4, 'Easy', { note_by: K, rows: [{ order: 6, was: { sets: 3 } }], removed: [] }],
        [twin, 1, 3, null, null],
      ] as const) {
        await trained(A, day, number);
        await builder.completeAssignment(A, day, stub({ idempotency_key: randomUUID() }));
        const now = await read(A, day);
        const first = { order: number, sets };
        expect(now).toMatchObject({ state: 'done', note, exercises: [first, {}, {}, {}] });
        const mine = (await builder.getMyAssignment(A, day)).coach_changes;
        expect(mine).toEqual(told && { by: K, ...told });
      }
    });

    it('a note alone: the numbers stay and it has its old writer again; and an undo is taken back itself', async () => {
      const [A, id] = await one();
      await seat(A);
      await set(id, { client_note: 'From the plan' });
      const before = await read(A, id);
      const noted = await change(A, id, () => ({ note: 'Easy' }));
      const told = async () => (await builder.getMyAssignment(A, id)).coach_changes;
      expect(await told()).toMatchObject({ note_by: K, rows: [] });
      const back = await undo(A, noted.change_id, [id], { who: S, key: randomUUID() });
      expect([back.back, await read(A, id), await told()]).toEqual([[id], before, null]);
      const [, { metadata }]: any = await audited(A);
      expect(metadata).toMatchObject({ days: 1, exercises: false, note: true });
      expect((await undo(A, metadata.change_id, [id], { who: S })).back).toEqual([id]);
      // The coach whose words stand again is still the one who wrote them.
      expect([await read(A, id), (await told())!.note_by]).toEqual([noted.day, K]);
    });

    it('0 and 202 ids and a wrong field: 400; no access: 403; a change of another client or of nobody: all stay', async () => {
      const [[A, id], [B, theirs]] = [await one(), await one()];
      const { change_id } = await edit(A, id, { 1: { sets: 4 } });
      const foreign = await edit(B, theirs, { 1: { sets: 4 } });
      const ids = [id, theirs];
      await untouched(A, async () => {
        const many = Array.from({ length: 202 }, randomUUID);
        for (const wrong of [[], many, [id, id], ['made-up'], id, null, undefined]) {
          const out = await undo(A, change_id, stub(wrong));
          expect([wrong, out.status]).toEqual([wrong, 400]);
        }
        for (const wrong of [undefined, null, '', 'made-up', 5]) {
          expect([wrong, (await undo(A, stub(wrong), ids)).status]).toEqual([wrong, 400]);
        }
        const more = { change_id, ids, note: 'x' };
        expect((await call('POST', `${A}/plan-days/undo`, more)).status).toBe(400);
        // The key names the undo itself: with the one of the change every day would read as done already.
        for (const key of ['made-up', change_id]) {
          expect((await undo(A, change_id, ids, { key })).status).toBe(400);
        }
        for (const who of [O, T]) expect((await undo(A, change_id, ids, { who })).status).toBe(403);
        const student = { who: A, role: 'student' };
        expect((await undo(A, change_id, ids, student)).status).toBe(403);
        expect((await undo('made-up', change_id, ids)).status).toBe(400);
        expect((await undo(randomUUID(), change_id, ids)).status).toBe(404);
        for (const unknown of [foreign.change_id, randomUUID()]) {
          const out = await untouched(B, () => undo(A, unknown, ids));
          expect(out).toEqual({ status: 200, back: [], stayed: ids });
        }
        // No audit row, no change.
        jest.spyOn(audit, 'writeTx').mockRejectedValueOnce(new Error('full'));
        expect((await undo(A, change_id, ids)).status).toBe(500);
        // The client moves to another coach right after the first look.
        const real = builder.assertCanAccessClient.bind(builder);
        jest.spyOn(builder, 'assertCanAccessClient').mockImplementationOnce(async (...asked) => {
          await real(...asked);
          await moveTo(O, A);
        });
        expect((await undo(A, change_id, ids)).status).toBe(403);
        await moveTo(K, A);
      });
      const most = [...Array.from({ length: 200 }, randomUUID), id];
      expect((await undo(A, change_id, most)).back).toEqual([id]);
    });

    realIt.each(['load 1', 'load 2', 'load 3', 'load 4', 'slow 1', 'slow 2', 'slow 3'])('24 days cost as many queries as one: %s', async (how: string) => {
      await sleepy(how.startsWith('slow') ? 1.0 : 0.25);
      const counts: [number, string[]][] = [];
      for (const more of [0, 23]) {
        const A = await person(K);
        const [id, ...rest] = await program(A, 'bulk_assign', 12, [exercise(1, SQUAT)]);
        const { days } = await call('GET', `${A}/plan-days?week=2026-10-20`);
        const body = { version: days[0].version, note: 'Easy', also: rest.slice(0, more) };
        const { change_id, changed } = await save(A, id, {
          ...body,
          exercises: [{ from: 1, sets: 4 }],
        });
        await quiet(); // what the call above still does
        asked = [];
        const { back } = await undo(A, change_id, changed);
        await quiet();
        counts.push([back.length, [...asked].sort()]);
      }
      const [[one, statements], many] = counts;
      const same = JSON.stringify([one, many]) === JSON.stringify([1, [24, statements]]);
      process.stdout.write(`LSX steady ${how}: same ${same}, ${statements.length} and ${many[1].length} statements\n`);
      if (how.startsWith('slow')) return;
      expect([one, many]).toEqual([1, [24, statements]]);
      expect(statements.length).toBeGreaterThan(5);
    });
  });

  it('an old day without a copy: a plan changed since is told; a save gives the day a copy of its own', async () => {
    const [A, id] = await one();
    await prisma.clientWorkoutAssignmentSnapshot.delete({ where: { assignment_id: id } });
    const { version } = await read(A, id);
    const where = { workout_plan: { assignments: { some: { id } } } };
    const inPlan = (sets: number) =>
      prisma.workoutPlanExercise.updateMany({ where, data: { sets } });
    await inPlan(5);
    const late = await untouched(A, () => save(A, id, { version, note: 'x' }));
    expect(late.code).toBe('day_changed');
    // The plan changes once more right before the copy is made: the copy is of the rows this save read.
    const real = builder.writeAssignmentSnapshot.bind(builder);
    jest.spyOn(builder, 'writeAssignmentSnapshot').mockImplementationOnce(async (...asked) => {
      await inPlan(6);
      await real(...asked);
    });
    const { day } = await change(A, id, () => ({ note: 'x' }));
    expect([day.note, of(day, 'order'), of(day, 'sets')]).toEqual([
      'x',
      [1, 2, 4, 5],
      [5, 5, 5, 5],
    ]);
    expect(await read(A, id)).toEqual(day);
  });

  it('the coach now and a seated sub-coach may, and the week door says so for each; no one else', async () => {
    const [A, id] = await one(DAY, F);
    await moveTo(K, A);
    await seat(A);
    const [mine, own] = await one(DAY, W);
    /** What the door says, and what a save answers. */
    const both = async (who: string, client: string, day: string) => {
      const role = who === W ? 'owner' : 'coach';
      const door: any = await coaches.getClientWeek(who, client, role).catch((e) => e.getStatus());
      const { version = 'x' } = (await read(client, day, { who })) ?? {};
      const tap = () => save(client, day, { version, note: `By ${who}` }, { who });
      const { status } = await (door.can_edit_days ? tap() : untouched(client, tap));
      return [door.can_edit_days ?? door, status];
    };
    expect([await both(K, A, id), await both(S, A, id)]).toEqual(Array(2).fill([true, 200]));
    expect([await both(W, mine, own), await both(W, A, id)]).toEqual([
      [true, 200],
      [false, 403],
    ]);
    for (const who of [T, F, O]) expect(await both(who, A, id)).toEqual([404, 403]);
    const none = { version: 'x', note: 'x' };
    expect((await save(A, id, none, { who: A, role: 'student' })).status).toBe(403);
    expect((await save(randomUUID(), id, none)).status).toBe(404);

    const { version } = await read(A, id);
    const real = builder.assertCanAccessClient.bind(builder);
    // The client moves to another coach right after the first look.
    jest.spyOn(builder, 'assertCanAccessClient').mockImplementationOnce(async (...asked) => {
      await real(...asked);
      await moveTo(O, A);
    });
    const late = await untouched(A, () => save(A, id, { version, note: 'Too late' }));
    expect(late.status).toBe(403);
  });

  it('one audit row for one change, in its transaction, without a word of the coach or an exercise', async () => {
    const [A, id] = await one();
    const turned = (more: object) => (d: any) => ({ exercises: list(d).reverse(), ...more });
    const keys: string[] = [];
    for (const make of [() => ({ note: 'Private' }), turned({}), turned({ note: null })]) {
      keys.push((await change(A, id, make)).change_id);
    }
    const what = [
      { exercises: false, note: true },
      { exercises: true, note: false },
      { exercises: true, note: true },
    ];
    const rows = await audited(A);
    expect(rows.map((r) => r.metadata)).toEqual(
      what.map((kind, i) => ({ change_id: keys[i], days: 1, ...kind })),
    );
    const who = { actor_id: K, actor_role: 'coach', tenant_coach_id: K, target_user_id: A };
    const on = { target_type: 'workout_assignment', target_id: id, ip: '203.0.113.7' };
    for (const r of rows) expect(r).toMatchObject({ ...who, ...on });
    // No audit row, no change.
    jest.spyOn(audit, 'writeTx').mockRejectedValueOnce(new Error('full'));
    const failed = await untouched(A, () => change(A, id, turned({ note: 'x' })));
    expect(failed.status).toBe(500);
  });

  it('a set logged from a number of before gets its own ask or none, never that of another exercise', async () => {
    const [A, id] = await one();
    const none: any = { emit: jest.fn(), invalidateForUser: jest.fn() };
    const { day } = await change(A, id, (d) => ({
      exercises: list(d, { 5: { sets: 9 } }).reverse(),
    }));
    const logged = { exercise_name: 'Any', muscle_group: 'legs', sets_completed: 1 };
    const exercises = [1, 2, 4, 5, ...of(day, 'order')].map((plan_order) => ({
      ...{ ...logged, reps_per_set: [8], weight_per_set: [0], plan_assignment_id: id, plan_order },
    }));
    const data = { workout_name: 'Day', workout_type: 'strength', exercises };
    const saved = await new WorkoutService(prisma, none, none).createWorkout(A, stub(data));
    const asks = saved.exercises.map((e) => [e.plan_order, e.asked_sets, e.asked_count]);
    const now = [
      [6, 9, 30],
      [7, 3, 10],
      [8, 3, 10],
      [9, 3, 10],
    ];
    expect(asks.slice(4)).toEqual(now);
    const own = DAY.map((e) => [e.order, e.sets, e.reps_or_duration_seconds]);
    own.forEach((ask, i) => expect([ask, [null, null, null]]).toContainEqual(asks[i]));
  });
});
