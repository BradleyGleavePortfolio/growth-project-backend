/**
 * PLAN-DAYS-READ-BE: GET /coach/clients/:clientId/plan-days on the replayed migration chain: the real services, the
 * route as WorkoutBuilderModule registers it, over HTTP with the API's own query checks; only the login is a stand-in.
 * Also what a client is sent of a day, before and after, and the migration forward, down and forward again.
 * Fictional people: head coaches K and O, F (the former coach), S and T of K's team (S seated for the client asked
 * about), W, an owner. The clock: Wednesday 2026-10-14 18:00 UTC. The new column is written with SQL, by its name.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import type { ExecutionContext, INestApplication, Type } from '@nestjs/common';
import { ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { writeProgramTree } from '../../src/onboarding/program-writer';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderModule } from '../../src/workout-builder/workout-builder.module';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('plan-days-read-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const REAL = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'nextTick'] as const;
const CLOCK = [
  'setImmediate',
  'clearImmediate',
  'queueMicrotask',
  'performance',
  'hrtime',
] as const;
const LA = 'America/Los_Angeles';
const SQUAT = 'seed:legs-001'; // "back-squat", as the sign-up programs name it
const PUSH = 'seed:push-003';
const COUNT = { sets: 3, reps_or_duration_seconds: 10, rest_seconds: 90 };
const exercise = (order: number, exercise_external_id: string, over: object = {}) => ({
  ...{ exercise_external_id, order, ...COUNT },
  ...over,
});
/** An exercise as the read shows it. */
const NONE = { weight_lbs: null, superset_group_id: null, notes: null, alternatives: 0 };
const shown = (order: number, id: string, over: object = {}) =>
  exercise(order, id, { key: id, unit: 'reps', ...NONE, was: null, added: false, ...over });

(DB_URL ? describe : describe.skip)('PLAN-DAYS-READ', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const builder = new WorkoutBuilderService(prisma, undefined, new SubCoachScopeService(prisma));
  const delivery = new ProgramDeliveryService(prisma);
  let app: INestApplication;

  const [K, O, F, S, T, W]: string[] = Array.from({ length: 6 }, () => randomUUID());
  const person = async (coach_id: string | null, timezone = LA, id: string = randomUUID()) => {
    const staff = [K, O, F, S, T].includes(id) ? ('coach' as const) : ('student' as const);
    const role = id === W ? ('owner' as const) : staff;
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    const zone = { user_id: id, timezone, timezone_updated_at: new Date() };
    await prisma.notificationPreferences.create({ data: zone });
    return id;
  };
  const planOf = async (coach_id: string, over: object = {}) => {
    const own = { coach_id, name: 'Full body A', type: 'strength' as const, ...over };
    const exercises = { create: [exercise(1, SQUAT), exercise(2, PUSH)] };
    return (await prisma.workoutPlan.create({ data: { ...own, exercises } })).id;
  };
  /** One single workout; `copy` false: an old day without a frozen copy. */
  const planned = async (client_id: string, at: string, over: object = {}, copy = true) => {
    const plan = await planOf(K);
    const scheduled_for = at.length === 10 ? `${at}T00:00:00Z` : at;
    const own = { workout_plan_id: plan, client_id, assigned_by_coach_id: K };
    const { id } = copy
      ? await builder.assignPlan(K, plan, { client_id, scheduled_for })
      : await prisma.clientWorkoutAssignment.create({ data: { ...own, scheduled_for } });
    await prisma.clientWorkoutAssignment.update({ where: { id }, data: over });
    return id;
  };
  /** A program of two weeks, days 1 and 3. */
  const programOf = async (coach: string) => {
    const own = { coach_id: coach, owner_user_id: coach, name: 'Strength base' };
    const data = { ...own, weeks: 2, days_per_week: 2 };
    const { id: program_id } = await prisma.workoutProgram.create({ data });
    for (const [week_index, day_index] of [
      [0, 0],
      [0, 2],
      [1, 0],
      [1, 2],
    ]) {
      await planOf(coach, { program_id, is_template: true, week_index, day_index });
    }
    return program_id;
  };
  /** The same, or the one given, put on the client's plan as a coach or a purchase does. */
  const delivered = async (
    clientId: string,
    coach: string,
    source: 'bulk_assign' | 'package',
    program?: string,
  ) => {
    const masterProgramId = program ?? (await programOf(coach));
    const by = { tenantCoachId: coach, actingUserId: coach, authorKind: 'coach' as const };
    const startAt = new Date('2026-10-05T00:00:00Z');
    const what = { masterProgramId, clientId, source, startAt };
    return (await delivery.deliver({ ...what, ...by, deliveryKey: randomUUID() })).program_id;
  };
  /** The starter program as sign-up writes it: older ids, and a note that says the count is seconds. */
  const signUp = (clientId: string) =>
    prisma.$transaction(async (tx) => {
      const data = { name: 'Starter A', type: 'strength', week_index: 0, day_index: 2 };
      const plank = exercise(2, 'plank', { notes: 'SECONDS. Hold.' });
      const plans = [{ data, exercises: [exercise(1, 'back-squat'), plank] }];
      const own = { tenantCoachId: K, ownerUserId: K, clientId, isTemplate: false, plans };
      const rest = { name: 'Starter', weeks: 4, daysPerWeek: 3, revisionMeta: {} };
      const { id } = await writeProgramTree(tx, stub({ ...own, ...rest }));
      await builder.writeProgramAssignmentsInTx(tx, K, id, clientId, '2026-10-12T00:00:00Z');
      return id;
    });
  const get = async (who: string, client: string, week?: string, role = 'coach') => {
    const at = `/coach/clients/${client}/plan-days${week === undefined ? '' : `?week=${week}`}`;
    const headers = {
      authorization: `${who} ${role}`,
      'x-forwarded-for': '203.0.113.7, 10.0.0.1',
    };
    const res = await fetch((await app.getUrl()) + at, { headers });
    return res.status === 200 ? res.json() : res.status;
  };
  const days = async (client: string, week?: string) =>
    ((await get(K, client, week)).days ?? []) as any[];
  const dates = async (client: string, week?: string) =>
    (await days(client, week)).map((d) => d.day);
  const rowsOf = (assignment_id: string, exercises_json: object[]) =>
    prisma.clientWorkoutAssignmentSnapshot.update({
      where: { assignment_id },
      data: { exercises_json },
    });
  const edits = (first: object[], over: object = {}) => {
    const none = { origins: {}, versions: [], last: null, note_by: null, kept_earlier: false };
    return { next: 9, first, ...none, ...over };
  };
  const store = (assignment: string, column: object) =>
    prisma.$executeRawUnsafe(
      `UPDATE "ClientWorkoutAssignmentSnapshot" SET "coach_edits_json" = $1::jsonb WHERE "assignment_id" = $2`,
      JSON.stringify(column),
      assignment,
    );

  beforeAll(async () => {
    const now = new Date('2026-10-14T18:00:00Z');
    jest.useFakeTimers({ now, doNotFake: [...REAL, ...CLOCK] });
    for (const id of [K, O, F, W]) await person(null, id === K ? 'America/New_York' : 'UTC', id);
    for (const id of [S, T]) {
      await person(K, LA, id);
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
        { provide: AuditService, useValue: new AuditService(prisma) },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .compile();
    app = module.createNestApplication({ logger: false });
    const strict = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(strict));
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
    jest.useRealTimers();
  });

  describe('every kind of plan', () => {
    it.each(['bulk_assign', 'package'] as const)('a program by %s, in week 2', async (source) => {
      const A = await person(K);
      const id = await delivered(A, K, source);
      const read = await get(K, A);
      expect(read).toMatchObject({
        week_start: '2026-10-12',
        today: '2026-10-14',
        can: ['save', 'later', 'undo', 'move', 'add'],
      });
      const program = { id, name: 'Strength base', week: 2, weeks: 2 };
      const day = { id: expect.any(String), name: 'Full body A', type: 'strength', program };
      const version = expect.stringMatching(/^[0-9a-f]{64}$/);
      const as = { can_change: true, version, note: null, kept_earlier: false, removed: [] };
      const both = { ...day, ...as, exercises: [shown(1, SQUAT), shown(2, PUSH)] };
      expect(read.days).toEqual([
        { ...both, day: '2026-10-12', program_day: 1, state: 'missed' },
        { ...both, day: '2026-10-14', program_day: 3, state: 'open' },
      ]);
      const first = (await days(A, '2026-10-11')).map((d) => [d.day, d.program.week]);
      expect(first).toEqual([
        ['2026-10-05', 1],
        ['2026-10-07', 1],
      ]);
    });

    it('the sign-up program: older ids with the key of our list, and seconds as its note says', async () => {
      const A = await person(K);
      const id = await signUp(A);
      const { days: week, ahead } = await get(K, A);
      const [d] = week;
      expect(ahead[0].keys).toEqual([SQUAT, d.exercises[1].key]);
      expect(d.program).toEqual({ id, name: 'Starter', week: 1, weeks: 4 });
      expect(d.exercises[0]).toEqual(shown(1, 'back-squat', { key: SQUAT }));
      expect(d.exercises[1]).toMatchObject({ exercise_external_id: 'plank', unit: 'seconds' });
      // A change of the sets that also writes the newer id of the same exercise is a change of the sets alone.
      const [squat, plank] = d.exercises;
      await store(d.id, edits([squat, plank, exercise(3, PUSH)]));
      await rowsOf(d.id, [{ ...squat, exercise_external_id: SQUAT, sets: 4 }, plank]);
      const [after] = await days(A);
      expect(after.exercises.map((e: any) => e.was)).toEqual([{ sets: 3 }, null]);
      expect(after.removed).toEqual([PUSH]);
    });

    it('a program of the former coach, a single workout and an old day without a copy', async () => {
      const A = await person(F);
      await delivered(A, F, 'bulk_assign');
      await prisma.user.update({ where: { id: A }, data: { coach_id: K } });
      const single = await planned(A, '2026-10-13', { client_note: 'Easy today' });
      const old = await planned(A, '2026-10-16', {}, false);
      // The coach renames the plans later and archives a row: only the day without a copy follows.
      const plans = { assignments: { some: { client_id: A } } };
      const later = { name: 'Renamed', type: 'mobility' as const };
      await prisma.workoutPlan.updateMany({ where: plans, data: later });
      const by = { where: { id: old } };
      const { workout_plan_id } = await prisma.clientWorkoutAssignment.findFirstOrThrow(by);
      const gone = { ...exercise(3, 'plank'), workout_plan_id, archived_at: new Date() };
      await prisma.workoutPlanExercise.create({ data: gone });
      const { days: read, ahead } = await get(K, A);
      expect(read.map((d: any) => [d.day.slice(8), d.program?.name, d.note])).toEqual([
        ['12', 'Strength base', null],
        ['13', undefined, 'Easy today'],
        ['14', 'Strength base', null],
        ['16', undefined, null],
      ]);
      const copy = { name: 'Full body A', type: 'strength' };
      expect(read[1]).toMatchObject({ id: single, ...copy, program: null, program_day: null });
      const both = [shown(1, SQUAT), shown(2, PUSH)];
      expect(read[3]).toMatchObject({ id: old, ...later, exercises: both, can_change: true });
      expect(ahead[1]).toMatchObject({ id: old, keys: [SQUAT, PUSH] });
      const [first, noted, same] = read.map((d: any) => d.version);
      expect([same === first, noted === first]).toEqual([true, false]);
    });

    it('a day of a program without a week number answers no week', async () => {
      const A = await person(K);
      const id = await delivered(A, K, 'bulk_assign');
      const where = { program_id: id };
      await prisma.workoutPlan.updateMany({ where, data: { week_index: null } });
      const program = { id, name: 'Strength base', week: null, weeks: 2 };
      expect((await days(A)).map((d) => d.program)).toEqual([program, program]);
    });

    it('a change on each kind of plan: the library, the plans and the days of another client stay to the byte', async () => {
      const [A, B] = [await person(K), await person(K)];
      const [program, plan] = [await programOf(K), await planOf(K)];
      for (const client_id of [A, B]) {
        for (const by of ['bulk_assign', 'package'] as const) {
          await delivered(client_id, K, by, program);
        }
        await signUp(client_id);
        await builder.assignPlan(K, plan, { client_id, scheduled_for: '2026-10-15T00:00:00Z' });
        await planned(client_id, '2026-10-16', {}, false);
      }
      const rest = async () => {
        const orderBy = { id: 'asc' as const };
        const days = { where: { client_id: B }, include: { snapshot: true }, orderBy };
        const plans = await prisma.workoutPlan.findMany({ include: { exercises: true }, orderBy });
        const programs = await prisma.workoutProgram.findMany({ orderBy });
        const theirs = await prisma.clientWorkoutAssignment.findMany(days);
        const seen = [await get(K, B), await builder.listMyAssignments(B)];
        return JSON.stringify([plans, programs, theirs, seen]);
      };
      const before = await rest();
      const week = await days(A);
      expect(week.length).toBe(7);
      for (const { version, note: _none, exercises, ...day } of week) {
        const [one, two] = exercises;
        const list = [{ from: two.order }, { from: one.order, sets: 7 }];
        const at = `${await app.getUrl()}/coach/clients/${A}/plan-days/${day.id}`;
        const headers = { authorization: `${K} coach`, 'idempotency-key': randomUUID() };
        const body = JSON.stringify({ version, exercises: list, note: 'Easy' });
        const type = { 'content-type': 'application/json' };
        const res = await fetch(at, { method: 'PUT', headers: { ...headers, ...type }, body });
        const now = (await res.json()).day;
        const sets = { was: { sets: 3 }, sets: 7, order: 4 };
        expect(now).toEqual({
          ...{ ...day, version: expect.any(String), note: 'Easy' },
          exercises: [
            { ...two, order: 3 },
            { ...one, ...sets },
          ],
        });
        expect((await days(A)).find((d) => d.id === day.id)).toEqual(now);
        const mine = (await builder.getMyAssignment(A, day.id)).exercises as any[];
        expect(mine.map((e) => [e.order, e.sets])).toEqual([
          [3, 3],
          [4, 7],
        ]);
      }
      expect(await rest()).toBe(before);
    });

    it('done, left out, missed and open; two workouts on one day; a finish that kept an earlier version', async () => {
      const A = await person(K);
      const done = await planned(A, '2026-10-12', { completed_at: new Date() });
      await planned(A, '2026-10-12', { skipped_at: new Date() });
      await planned(A, '2026-10-13');
      await planned(A, '2026-10-14');
      await store(done, edits([exercise(1, SQUAT)], { kept_earlier: true }));
      const read = (await days(A)).map((d) => [
        d.day.slice(8),
        d.state,
        d.can_change,
        d.kept_earlier,
      ]);
      expect(read.sort()).toEqual([
        ['12', 'done', false, true],
        ['12', 'left_out', false, false],
        ['13', 'missed', true, false],
        ['14', 'open', true, false],
      ]);
    });

    it('a set count of Roman shows what it was, swaps are counted; a damaged day is shown, not changed', async () => {
      const A = await person(K);
      const [id, twin] = [await planned(A, '2026-10-14'), await planned(A, '2026-10-15')];
      const applied_change = { exercises: [{ order: 1, sets_before: 3, sets_after: 4 }] };
      const by = { assignment_id: id, client_id: A, coach_id: K, status: 'approved' };
      const text = { severity: 'moderate', base_fingerprint: 'f', roman_text: 't', rule_key: 'r' };
      const rest = { rule_version: 1, signals: {}, proposed_change: {}, decided_at: new Date() };
      const data = { ...by, ...text, ...rest, applied_change };
      await prisma.workoutAdjustmentProposal.create({ data });
      const swaps = { sets: 4, alternative_external_ids: [PUSH, 'plank'] };
      await rowsOf(id, [exercise(1, SQUAT, swaps), exercise(2, PUSH)]);
      await rowsOf(twin, [exercise(2, SQUAT), exercise(2, PUSH)]);
      const [a, b] = await days(A);
      const more = { sets: 4, alternatives: 2, was: { sets: 3 } };
      expect(a.exercises).toEqual([shown(1, SQUAT, more), shown(2, PUSH)]);
      expect([a.can_change, b.can_change, b.exercises.length]).toEqual([true, false, 2]);
    });
  });

  describe('the days of the week and the days ahead', () => {
    it.each([
      [LA, '2026-10-12T07:00:00Z', '2026-10-19T07:00:00Z'],
      ['Asia/Tokyo', '2026-10-11T15:00:00Z', '2026-10-18T15:00:00Z'],
      ['Africa/Abidjan', '2026-10-12T00:00:00Z', '2026-10-19T00:00:00Z'], // UTC all year
      ['UTC', '2026-10-12T04:00:00Z', '2026-10-19T04:00:00Z'], // no zone of a person: K's New York
    ])('Monday to Sunday in %s, by local moment and by plain date', async (zone, from, to) => {
      const A = await person(K, zone);
      for (const at of [from, to]) {
        for (const ms of [-60_000, 60_000]) {
          await planned(A, new Date(Date.parse(at) + ms).toISOString());
        }
      }
      for (const day of ['11', '12', '18', '19']) await planned(A, `2026-10-${day}`);
      const week = ['2026-10-12', '2026-10-12', '2026-10-18', '2026-10-18'];
      for (const asked of [undefined, '2026-10-12', '2026-10-18']) {
        expect(await dates(A, asked)).toEqual(week);
      }
      expect(await dates(A, '2026-10-19')).toEqual(['2026-10-19', '2026-10-19']);
      expect(await dates(A, '2026-10-05')).toEqual(['2026-10-11', '2026-10-11']);
    });

    it('without a zone of the client the one of the coach who reads, and without that Pacific', async () => {
      const A = await person(K, 'UTC');
      await planned(A, '2026-10-12T05:00:00Z');
      expect(await dates(A)).toEqual(['2026-10-12']);
      await prisma.user.update({ where: { id: A }, data: { coach_id: O } });
      const [now, before] = [await get(O, A), await get(O, A, '2026-10-05')];
      expect([now.days, before.days[0].day]).toEqual([[], '2026-10-11']);
    });

    it('the week the clock changes ends at its own midnight, 25 hours into the Sunday', async () => {
      const A = await person(K);
      for (const at of ['2026-11-02T07:59:00Z', '2026-11-02T08:01:00Z']) await planned(A, at);
      expect(await get(K, A, '2026-11-01')).toMatchObject({
        ...{ week_start: '2026-10-26', today: '2026-10-14' },
      });
      expect(await dates(A, '2026-10-27')).toEqual(['2026-11-01']);
    });

    it('ahead names the exercises of the copy the client was given, not of the plan changed since', async () => {
      const A = await person(K);
      const id = await planned(A, '2026-10-15');
      const where = { workout_plan: { assignments: { some: { id } } } };
      const data = { exercise_external_id: 'plank' };
      expect(await prisma.workoutPlanExercise.updateMany({ where, data })).toEqual({ count: 2 });
      expect((await get(K, A)).ahead).toMatchObject([{ id, keys: [SQUAT, PUSH] }]);
    });

    it('ahead: open days from today on, by day, 200 at most, and whether there are more', async () => {
      const A = await person(K);
      const program_id = await delivered(A, K, 'bulk_assign');
      await planned(A, '2026-10-15', { completed_at: new Date() });
      await planned(A, '2026-10-15', { skipped_at: new Date() });
      await planned(A, '2026-10-14T06:59:00Z'); // 23:59 yesterday in Los Angeles
      const early = await planned(A, '2026-10-14T08:00:00Z'); // 01:00 today, before the clock of this test
      const late = await planned(A, '2026-10-16T06:00:00Z'); // 23:00 on the 15th in Los Angeles
      const next = await planned(A, '2026-10-16');
      expect((await dates(A)).map((d) => d.slice(8)).join(' ')).toBe('12 13 14 14 15 15 15 16');
      const read = await get(K, A, '2026-11-20');
      const own = { program_id: null, program_day: null, keys: [SQUAT, PUSH] };
      const today = { id: expect.any(String), day: '2026-10-14', program_id, program_day: 3 };
      expect([read.days, read.ahead_complete]).toEqual([[], true]);
      expect(read.ahead).toEqual([
        { ...today, keys: [SQUAT, PUSH] },
        { id: early, day: '2026-10-14', ...own },
        { id: late, day: '2026-10-15', ...own },
        { id: next, day: '2026-10-16', ...own },
      ]);

      const id = await planOf(K);
      const more = async (from: number, to: number) => {
        const plans = Array.from({ length: to - from }, (_, i) => ({
          ...{ id, week_index: 0, day_index: from + i },
        }));
        const start = '2026-10-17T00:00:00Z';
        await prisma.$transaction((tx) => builder.writePlanAssignmentsInTx(tx, K, A, plans, start));
        return get(K, A);
      };
      const full = await more(0, 196);
      expect([full.ahead.length, full.ahead_complete]).toEqual([200, true]);
      for (const over of [await more(196, 197), await more(197, 198)]) {
        expect([over.ahead.length, over.ahead_complete]).toEqual([200, false]);
        expect(over.ahead).toEqual(full.ahead);
      }
    });
  });

  describe('who may read', () => {
    it("the client's coach now and a sub-coach seated for the client; no one else, not even an owner", async () => {
      const A = await person(F);
      await planned(A, '2026-10-14', { client_note: 'Private words' }, false);
      await prisma.user.update({ where: { id: A }, data: { coach_id: K } });
      const seat = { head_coach_id: K, sub_coach_id: S, client_id: A };
      await prisma.subCoachAssignment.create({ data: seat });
      const mine = await person(W);
      const said = async (who: string, client: string, role?: string) => {
        const read = await get(who, client, undefined, role);
        return typeof read === 'number' ? read : read.days.length;
      };
      expect(await Promise.all([said(K, A), said(S, A), said(W, mine, 'owner')])).toEqual([
        1, 1, 0,
      ]);
      const no = [said(T, A), said(F, A), said(O, A), said(W, A, 'owner'), said(A, A, 'student')];
      no.push(said(K, A, 'student')); // the client's coach, but the login is no coach's any more
      expect(await Promise.all(no)).toEqual([403, 403, 403, 403, 403, 403]);
      expect(await said(K, randomUUID())).toBe(404);
      expect(await said(K, 'made-up')).toBe(400);

      const where = { action: 'coach.viewed_client_data', target_user_id: { in: [A, mine] } };
      const views = await prisma.auditLog.findMany({ where });
      expect(views.map((v) => v.actor_id).sort()).toEqual([K, S, W].sort());
      for (const v of views) {
        const who = {
          tenant_coach_id: v.actor_id,
          actor_role: v.actor_id === W ? 'owner' : 'coach',
        };
        const about = { target_type: 'user', target_id: v.target_user_id };
        expect(v).toMatchObject({ ...who, ...about, ip: '203.0.113.7', user_agent: 'node' });
        expect(v.metadata).toEqual({ view: 'plan_days' });
      }
    });

    it.each(['', '2026-02-30', '2026-W42-1', '2026-10-14T00:00:00Z'])(
      'a week that is no date (%s) is refused',
      async (week) => expect(await get(K, await person(K), week)).toBe(400),
    );
  });

  it('a client is sent a day byte for byte as before and what a coach changed, never a word of the column', async () => {
    const [A, plan, id, copy] = [1, 2, 3, 4].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    const at = new Date('2026-10-01T00:00:00Z');
    await person(K, LA, A);
    const own = { id: plan, coach_id: K, name: 'Full body A', type: 'strength' as const };
    await prisma.workoutPlan.create({ data: { ...own, created_at: at, updated_at: at } });
    const day = { id, workout_plan_id: plan, client_id: A, assigned_by_coach_id: K };
    const exercises_json = [exercise(1, SQUAT, { unit: 'reps', notes: 'Slow' })];
    const named = { id: copy, plan_name: 'Full body A', plan_type: 'strength' as const };
    const source = { source_plan_id: plan, source_version: 1, created_at: at };
    const snapshot = { create: { ...named, ...source, exercises_json } };
    await prisma.clientWorkoutAssignment.create({ data: { ...day, scheduled_for: at, snapshot } });
    const sent = async () => {
      const list = JSON.stringify(await builder.listMyAssignments(A));
      const one = JSON.stringify(await builder.getMyAssignment(A, id));
      expect(list).toBe(`{"items":[${one}],"nextCursor":null}`);
      return one.replaceAll(K, 'K');
    };
    const told = (changes: string) => CLIENT_DAY.replace(/}$/, `,"coach_changes":${changes}}`);
    expect(await sent()).toBe(told('null'));
    const version = { change_id: 'c', by: K, at: '', rows: exercises_json, note: 'SECRET' };
    const versions = [{ ...version, note_by: K }];
    expect(await store(id, edits(exercises_json, { versions, note_by: K }))).toBe(1);
    expect(await sent()).toBe(told('{"by":null,"note_by":"K","rows":[],"removed":[]}'));
  });

  it('the migration adds one empty column, goes back and comes again; no row rule changes and no row is lost', async () => {
    const run = async (file: string) => {
      const path = `../../prisma/migrations/20270502012900_snapshot_coach_edits/${file}`;
      const sql = readFileSync(join(__dirname, path), 'utf8').replace(/^\s*--.*$/gm, '');
      expect(sql).toContain(`SET LOCAL lock_timeout = '5s'`);
      const steps = sql.split(';').map((step) => step.trim());
      const inside = steps.filter((step) => step && step !== 'BEGIN' && step !== 'COMMIT');
      await prisma.$transaction(inside.map((step) => prisma.$executeRawUnsafe(step)));
    };
    const state = async () => ({
      rules: await prisma.$queryRaw`SELECT * FROM pg_policies ORDER BY tablename, policyname`,
      rows: await prisma.$queryRaw`SELECT count(*)::int AS n FROM "ClientWorkoutAssignmentSnapshot"`,
      column: await prisma.$queryRaw`SELECT data_type, is_nullable, column_default
        FROM information_schema.columns WHERE column_name = 'coach_edits_json'`,
    });
    const head = await state();
    expect(head.column).toEqual([{ data_type: 'jsonb', is_nullable: 'YES', column_default: null }]);
    await run('down.sql');
    expect(await state()).toEqual({ ...head, column: [] });
    await run('migration.sql');
    expect(await state()).toEqual(head);
    const filled = await prisma.$queryRaw`SELECT count("coach_edits_json")::int AS n
      FROM "ClientWorkoutAssignmentSnapshot"`;
    expect(filled).toEqual([{ n: 0 }]);
  });
});

/** The answer of server main 49e76621 for the day above. */
const ROWS =
  '[{"sets":3,"unit":"reps","notes":"Slow","order":1,"rest_seconds":90,"exercise_external_id":"seed:legs-001","reps_or_duration_seconds":10}]';
const CLIENT_DAY = [
  '{"id":"00000000-0000-4000-8000-000000000003","workout_plan_id":"00000000-0000-4000-8000-000000000002","client_id":"00000000-0000-4000-8000-000000000001","assigned_by_coach_id":"K","scheduled_for":"2026-10-01T00:00:00.000Z","completed_at":null,"post_rpe":null,"post_notes":null,"idempotency_key":null,"completion_payload":null,"started_at":null,"completion_idempotency_key":null,"approved_by_coach_at":null,"skipped_at":null,"client_note":null,"scheduled_time":null,"ai_draft_id":null,"snapshot":',
  `{"id":"00000000-0000-4000-8000-000000000004","assignment_id":"00000000-0000-4000-8000-000000000003","plan_name":"Full body A","plan_type":"strength","exercises_json":${ROWS},"source_plan_id":"00000000-0000-4000-8000-000000000002","source_version":1,"created_at":"2026-10-01T00:00:00.000Z"},"workout_plan":`,
  `{"id":"00000000-0000-4000-8000-000000000002","coach_id":"K","name":"Full body A","type":"strength","duration_estimate_minutes":null,"created_at":"2026-10-01T00:00:00.000Z","updated_at":"2026-10-01T00:00:00.000Z","archived_at":null,"program_id":null,"week_index":null,"day_index":null,"is_template":false,"version":1,"head_revision_id":null,"cloned_from_plan_id":null,"exercises":[]},"exercises":${ROWS},"snapshot_source":true,"roman_adjusted_sets":[]}`,
].join('');
