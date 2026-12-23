jest.mock('../../src/workout-builder/planned-workouts-read.service', () => jest.requireActual('../../src/workout-builder/ls-m11'));
/**
 * COACH-REMOVES-READ-BE: GET /coach/clients/:clientId/planned-workouts, what is planned for a client and who made it,
 * and the POST beside it that takes it off. The real services over the replayed migration chain, both routes over HTTP
 * as WorkoutBuilderModule registers them, behind the real login guard (the token is the person's id). Fictional people,
 * a new client for every case: head coaches K, F (the former coach) and O; S and T, seated on K's team. The clock:
 * Wednesday 2026-12-23 18:00 UTC; a client without a zone reads in Los Angeles time. Every private text is SECRET.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { INestApplication, Type } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { AuditService } from '../../src/audit/audit.service';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { ConsentScope, ConsentService } from '../../src/consent/consent.service';
import { writeProgramTree } from '../../src/onboarding/program-writer';
import { PrismaService } from '../../src/prisma.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderModule } from '../../src/workout-builder/workout-builder.module';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('planned-workouts-read-be: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const RUNNING = (
  'setTimeout clearTimeout setInterval clearInterval setImmediate clearImmediate ' +
  'nextTick queueMicrotask performance hrtime'
).split(' ') as FakeableAPI[];
const SECRET = 'Private words';
/** One for the login, two for who may read, one for the zone, seven for the plan. */
const QUESTIONS = 11;
const NONE = { single_workouts_total: 0, programs_on_same_days: 0 };
const NOTHING = { programs: [], single_workouts: [], ...NONE };

(DB_URL ? describe : describe.skip)('BREAK m11', () => {
  const db = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const asked: string[] = [];
  db.$on('query', (e) => asked.push(e.query));
  const prisma = stub<PrismaService>(db);
  const scope = new SubCoachScopeService(prisma);
  const consent = new ConsentService(prisma, new AuditService(prisma), scope);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const delivery = new ProgramDeliveryService(prisma);
  let app: INestApplication;

  const call = async (by: string | null, client: string, off?: object) => {
    const url = `${await app.getUrl()}/coach/clients/${client}/planned-workouts`;
    const headers = {
      'content-type': 'application/json',
      'idempotency-key': randomUUID(),
      ...(by && { authorization: `Bearer ${by}` }),
    };
    const res = off
      ? await fetch(`${url}/remove`, { method: 'POST', headers, body: JSON.stringify(off) })
      : await fetch(url, { headers });
    return res.ok ? res.json() : res.status;
  };

  const [K, F, O, S, T]: string[] = Array.from({ length: 5 }, () => randomUUID());
  const person = async (coach_id: string | null, zone?: string, coach?: string) => {
    const id = coach ?? randomUUID();
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: SECRET, coach_id };
    await db.user.create({ data: { ...own, role: coach ? 'coach' : 'student' } });
    const prefs = { user_id: id, timezone: zone, timezone_updated_at: new Date() };
    if (zone) await db.notificationPreferences.create({ data: prefs });
    return id;
  };
  const coach = (head: string | null, id: string = randomUUID(), zone?: string) =>
    person(head, zone, id);
  const seat = (sub_coach_id: string, archived_at: Date | null = null) =>
    db.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id, archived_at } });
  const delegate = (client_id: string, sub_coach_id = S) =>
    db.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id, client_id } });

  const plan = async (coach_id: string, over: object = {}) => {
    const set = { exercise_external_id: SECRET, order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const own = { coach_id, name: 'Push', type: 'strength' as const, ...over };
    const exercises = { create: { ...set, notes: SECRET } };
    return (await db.workoutPlan.create({ data: { ...own, exercises } })).id;
  };
  const headOf = (by: string) => (by === S || by === T ? K : by);
  /** A library program of `by`, a workout on each of these days (0 is its first). */
  const master = async (by: string, days = [0, 2, 7], visibility = 'owner_only') => {
    const own = { coach_id: headOf(by), owner_user_id: by, visibility, name: 'Strength base' };
    const data = { ...own, description: SECRET, weeks: 26, days_per_week: 3 };
    const { id: program_id } = await db.workoutProgram.create({ data });
    for (const day of days) {
      const at = { week_index: Math.floor(day / 7), day_index: day % 7 };
      await plan(headOf(by), { program_id, ...at, is_template: true });
    }
    return program_id;
  };
  const noon = (day: string) => `${day}T12:00:00Z`;
  const MONDAY = '2026-12-21';
  /** The program on the client's plan, as a coach gives it or a package brings it: the id of the copy. */
  const deliver = async (
    clientId: string,
    program: string | Promise<string>,
    by = K,
    first = MONDAY,
    source: 'bulk_assign' | 'package' = 'bulk_assign',
  ) => {
    const who = { clientId, actingUserId: by, tenantCoachId: headOf(by) };
    const authorKind = headOf(by) === by ? ('coach' as const) : ('sub_coach' as const);
    const what = { masterProgramId: await program, startAt: new Date(noon(first)), source };
    return (await delivery.deliver({ ...who, authorKind, ...what, deliveryKey: randomUUID() }))
      .program_id;
  };
  /** The starter program as sign-up writes it, under the coach or a client without one. */
  const starter = async (clientId: string, owner: string) => {
    const day = { name: 'Starter', type: 'strength', week_index: 0 };
    const plans = [0, 2, 7].map((day_index) => ({ data: { ...day, day_index }, exercises: [] }));
    const own = { tenantCoachId: owner, ownerUserId: owner, clientId, isTemplate: false };
    const rest = { name: 'Starter', description: SECRET, weeks: 2, daysPerWeek: 3 };
    const revisionMeta = { materialised: { client_id: clientId } };
    const { id } = await writeProgramTree(db, stub({ ...own, ...rest, plans, revisionMeta }));
    await builder.writeProgramAssignmentsInTx(db, owner, id, clientId, noon(MONDAY));
    return id;
  };
  /** Single workouts of a coach on these days; an approved AI program writes the same rows. */
  const singles = async (client: string, by: string, days = [0, 2, 7], first = MONDAY) => {
    const id = await plan(headOf(by));
    const plans = days.map((day_index) => ({ id, week_index: 0, day_index }));
    await builder.writePlanAssignmentsInTx(db, by, client, plans, noon(first));
    return null;
  };
  /** The days of a library program put on the plan as they are, without a copy. */
  const direct = async (client: string) => {
    await builder.writeProgramAssignmentsInTx(db, K, await master(K), client, noon(MONDAY));
    return null;
  };
  const daysOf = (client_id: string) =>
    db.clientWorkoutAssignment.findMany({
      where: { client_id },
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
    });
  const mark = (id: string, data: object) =>
    db.clientWorkoutAssignment.update({ where: { id }, data });

  /** The answer, after a check that no private text and no other id is in it. */
  const read = async (client: string, by = K) => {
    const answer = await call(by, client);
    if (typeof answer === 'number') throw new Error(`the read answered ${answer}`);
    const json = JSON.stringify(answer);
    expect(json).not.toContain(SECRET);
    const library = answer.programs.filter((p: any) => p.library_program_id);
    const rows = [answer.programs, answer.single_workouts, library].flat();
    expect(json.match(/[0-9a-f-]{36}/g) ?? []).toHaveLength(rows.length);
    return answer;
  };
  const dates = (answer: any): string[] => answer.single_workouts.map((w: any) => w.planned_on);
  const idsOf = (rows: Array<{ id: string }>) => rows.map((r) => r.id);

  beforeAll(async () => {
    const now = new Date('2026-12-23T18:00:00Z');
    jest.useFakeTimers({ now, doNotFake: RUNNING });
    for (const id of [K, F, O]) await coach(null, id);
    for (const id of [S, T]) await seat(await coach(K, id));
    const listed = (kind: string) =>
      (Reflect.getMetadata(kind, WorkoutBuilderModule) as Type[]).filter((c) =>
        c.name?.startsWith('PlannedWorkouts'),
      );
    const library = new ProgramLibraryService(prisma, builder, delivery, scope);
    const module = await Test.createTestingModule({
      controllers: listed('controllers'),
      providers: [
        ...listed('providers'),
        { provide: PrismaService, useValue: prisma },
        { provide: WorkoutBuilderService, useValue: builder },
        { provide: ProgramLibraryService, useValue: library },
        { provide: JwksVerifierService, useValue: { verify: async (sub: string) => ({ sub }) } },
        { provide: PtmService, useValue: { emit: () => undefined } },
      ],
    }).compile();
    app = module.createNestApplication({ logger: false });
    await app.listen(0, '127.0.0.1');
  }, 30_000);
  beforeEach(() => jest.setSystemTime(new Date('2026-12-23T18:00:00Z')));
  afterAll(async () => {
    await app?.close();
    await db.$disconnect();
  });

  type Put = (client: string) => Promise<string | null>;
  /** What it is, who made it, whether the caller may open it in the library, who asks (none: K). */
  const KINDS: Array<[string, string, boolean, Put, string?]> = [
    ['a program of the own library', 'you', true, (A) => deliver(A, master(K))],
    ['a program from a package', 'you', true, (A) => deliver(A, master(K), K, MONDAY, 'package')],
    ['the starter program from sign-up', 'sign_up', false, (A) => starter(A, K)],
    ["a starter program under the client's own id", 'sign_up', false, (A) => starter(A, A)],
    ["a former coach's program", 'former_coach', false, (A) => deliver(A, master(F), F)],
    ["the head coach's program, by the sub-coach", 'team', false, (A) => deliver(A, master(K)), S],
    ["a sub-coach's program, by the head coach", 'team', false, (A) => deliver(A, master(S), S)],
    ['an approved AI program (single workouts)', 'you', false, (A) => singles(A, K)],
    ["a former coach's single workouts", 'former_coach', false, (A) => singles(A, F)],
    ['library days assigned directly', 'you', false, (A) => direct(A)],
  ];
  it.each(KINDS)(
    '%s is from "%s", and the removal takes and keeps what the read counts',
    async (_kind, from, opens, put, by = K) => {
      const A = await person(K);
      await delegate(A);
      const id = await put(A);
      const [first, second, third] = await daysOf(A);
      await mark(first.id, { completed_at: new Date() });
      const seen = await read(A, by);
      if (id) {
        const copy = await db.workoutProgram.findUniqueOrThrow({ where: { id } });
        const library_program_id = opens ? copy.cloned_from_id : null;
        const what = { id, name: copy.name, library_program_id };
        const when = { first_on: '2026-12-21', last_on: '2026-12-28' };
        const count = { workouts: 3, done: 1, left: 2, missed: 0, upcoming: 2 };
        expect(seen).toEqual({ ...NOTHING, programs: [{ ...what, from, ...when, ...count }] });
        expect(await call(by, A, { program_id: id })).toEqual({ removed: 2, kept: 1 });
      } else {
        const single_workouts = [
          { id: second.id, name: 'Push', from, planned_on: '2026-12-23' },
          { id: third.id, name: 'Push', from, planned_on: '2026-12-28' },
        ];
        expect(seen).toEqual({ ...NOTHING, single_workouts, single_workouts_total: 2 });
        const workout_ids = idsOf(seen.single_workouts);
        expect(await call(by, A, { workout_ids })).toEqual({ removed: 2, kept: 0 });
      }
      expect(await read(A, by)).toEqual(NOTHING);
    },
  );

  it("the client's coach and a sub-coach with the client, no one else; done is a number for both", async () => {
    const A = await person(K);
    await deliver(A, master(F), F);
    await db.userProfile.create({ data: { user_id: A, date_of_birth: new Date('1990-01-01') } });
    expect(await call(S, A)).toBe(403);
    const { id } = await delegate(A);
    // The one rule of who sees results (ConsentService) says yes to whoever may read this.
    const shares = (by: string) =>
      consent.coachCanAccess(by, A, ConsentScope.FITNESS_WORKOUTS, 'coach');
    for (const by of [K, S]) {
      expect((await read(A, by)).programs).toMatchObject([{ done: 0, left: 3 }]);
      expect(await shares(by)).toBe(true);
    }
    for (const by of [F, O, T]) expect([await call(by, A), await shares(by)]).toEqual([403, false]);
    expect([await call(A, A), await call(null, A)]).toEqual([403, 401]);
    await db.subCoachAssignment.update({ where: { id }, data: { unassigned_at: new Date() } });
    expect([await call(S, A), await shares(S)]).toEqual([403, false]);
    await db.user.update({ where: { id: A }, data: { deleted_at: new Date() } });
    expect([await call(K, A), await call(K, randomUUID())]).toEqual([404, 404]);
  });

  it('"team" is who is on the team today, by the one rule of the team', async () => {
    const [D, X, B, M] = [await coach(K), await coach(K), await coach(K), await coach(O)];
    const A = await person(K);
    await delegate(A);
    for (const sub of [D, X]) await delegate(await person(K), sub);
    await seat(X, new Date()); // taken off the team, the client still in their name
    await seat(M); // a seat left behind by a coach who is with another head coach now
    const made = [K, S, T, D, X, B, M, F];
    for (const [i, by] of made.entries()) await singles(A, by, [i], '2026-12-24');
    const words = async (by: string) => (await read(A, by)).single_workouts.map((w: any) => w.from);
    const gone = Array(4).fill('former_coach');
    expect(await words(K)).toEqual(['you', 'team', 'team', 'team', ...gone]);
    expect(await words(S)).toEqual(['team', 'you', 'team', 'team', ...gone]);
    const heads = made.slice(1).map((by) => scope.getHeadCoachIdForSubCoach(by));
    expect((await Promise.all(heads)).map((head) => head === K)).toEqual(
      (await words(K)).slice(1).map((word: string) => word === 'team'),
    );
  });

  it('library_program_id: only a program the caller may open in the library', async () => {
    const A = await person(K);
    await delegate(A);
    const [own, shared] = [await master(S), await master(T, undefined, 'tenant_shared')];
    await deliver(A, own, S, '2026-12-24');
    await deliver(A, shared, T, '2026-12-25');
    const library = async (by: string) =>
      (await read(A, by)).programs.map((p: any) => p.library_program_id);
    expect(await library(S)).toEqual([own, shared]);
    expect(await library(K)).toEqual([null, shared]);
  });

  it('finished, started, missed, skipped and later days: each counted once, the next first', async () => {
    const A = await person(K);
    // From Monday 12-14: finished, started, missed, skipped; today, skipped ahead, finished ahead, New Year.
    const days = [0, 1, 2, 3, 9, 10, 11, 18];
    const id = await deliver(A, master(K, days), K, '2026-12-14');
    await singles(A, K, days, '2026-12-14');
    const skipped = { skipped_at: new Date() };
    const begun = { started_at: new Date() };
    const done = { ...begun, completed_at: new Date() };
    const lived = [done, begun, {}, skipped, {}, skipped, done, {}];
    const all = await daysOf(A);
    for (const [i, day] of all.entries()) await mark(day.id, lived[Math.floor(i / 2)]);

    const seen = await read(A);
    const count = { workouts: 8, done: 2, left: 5, missed: 1, upcoming: 3 };
    const when = { first_on: '2026-12-14', last_on: '2027-01-01' };
    expect(seen.programs).toMatchObject([{ id, ...when, ...count }]);
    const ahead = ['2026-12-23', '2026-12-24', '2027-01-01'];
    expect(dates(seen)).toEqual([...ahead, '2026-12-17', '2026-12-16']);
    expect(seen.single_workouts_total).toBe(5);
    expect(await call(K, A, { program_id: id })).toEqual({ removed: 5, kept: 3 });
    const workout_ids = idsOf(seen.single_workouts);
    expect(await call(K, A, { workout_ids })).toEqual({ removed: 5, kept: 0 });
    expect(await read(A)).toEqual(NOTHING);
  });

  it('the program due next comes first, one with only days gone by last; within a day the earlier one', async () => {
    const A = await person(K);
    const past = await deliver(A, master(K, [0]), K, '2026-12-14');
    const later = await deliver(A, master(K, [0, 9]), K, '2026-12-15');
    const next = await deliver(A, master(K, [0, 7]), K, '2026-12-16');
    expect(idsOf((await read(A)).programs)).toEqual([next, later, past]);
    await singles(A, K, [3, 3]);
    const [evening, noonish] = (await read(A)).single_workouts;
    await mark(evening.id, { scheduled_for: new Date('2026-12-24T22:00:00Z') });
    expect(idsOf((await read(A)).single_workouts)).toEqual([noonish.id, evening.id]);
  });

  it("a copy another client is on too (an old one): each client's own days", async () => {
    const [A, B] = [await person(K), await person(K)];
    const id = await deliver(A, master(K));
    const [{ workout_plan_id, scheduled_for }] = await daysOf(A);
    const own = { workout_plan_id, scheduled_for, client_id: B, assigned_by_coach_id: K };
    const { id: day } = await db.clientWorkoutAssignment.create({ data: own });
    expect((await read(A)).programs).toMatchObject([{ id, workouts: 3, left: 3 }]);
    const count = { workouts: 1, left: 1, missed: 1, last_on: '2026-12-21' };
    expect((await read(B)).programs).toMatchObject([{ id, ...count }]);
    await mark(day, { completed_at: new Date() }); // the copy still has open days, but none for B
    expect(await read(B)).toEqual(NOTHING);
    expect(await call(K, B, { program_id: id })).toEqual({ removed: 0, kept: 1 });
  });

  it('0, 1, 200 and 201 single workouts: 200 at most, and always how many there are', async () => {
    const A = await person(K);
    expect(await read(A)).toEqual(NOTHING);
    const count = (seen: any) => [seen.single_workouts.length, seen.single_workouts_total];
    await singles(A, K, [0], '2026-12-22');
    const [{ workout_plan_id: id }] = await daysOf(A);
    await db.workoutPlan.update({ where: { id }, data: { name: 'Renamed later' } });
    const one = await read(A);
    expect([...count(one), one.single_workouts[0].name]).toEqual([1, 1, 'Push']);
    const ahead = Array.from({ length: 199 }, (_, i) => i);
    await singles(A, K, ahead, '2026-12-23');
    expect(count(await read(A))).toEqual([200, 200]);
    await singles(A, K, [199], '2026-12-23');
    const seen = await read(A);
    expect(count(seen)).toEqual([200, 201]);
    expect(dates(seen)).not.toContain('2026-12-22');
    const workout_ids = idsOf(seen.single_workouts);
    expect(await call(K, A, { workout_ids })).toEqual({ removed: 200, kept: 0 });
    expect(count(await read(A))).toEqual([1, 1]);
  });

  const TWO = { first: MONDAY, days: [0, 7] };
  it.each([
    ['two on the same days', [TWO, TWO], 2],
    ['three on the same days', [TWO, TWO, TWO], 3],
    ['two of three', [TWO, TWO, { first: MONDAY, days: [0, 8] }], 2],
    ['one starts on the last day of the other', [TWO, { first: '2026-12-28', days: [0, 7] }], 2],
    ['one starts the day after the other ends', [TWO, { first: '2026-12-29', days: [0, 7] }], 0],
    ['only a day gone by is the same', [TWO, { first: MONDAY, days: [0, 8] }], 0],
  ])('programs_on_same_days: %s', async (_name, given, expected) => {
    const A = await person(K);
    await singles(A, K, [0, 7, 8]); // a single workout beside a program is not a second program
    for (const { first, days } of given) await deliver(A, master(K, days), K, first);
    const seen = await read(A);
    expect([seen.programs.length, seen.programs_on_same_days]).toEqual([given.length, expected]);
    const program = { workout_plan: { program_id: seen.programs[0].id } };
    const completed_at = new Date();
    await db.clientWorkoutAssignment.updateMany({ where: program, data: { completed_at } });
    expect((await read(A)).programs_on_same_days).toBe(expected === 3 ? 2 : 0);
  });

  it.each([
    ['Pacific/Honolulu', '2026-12-24T09:59:00Z', '2026-12-24T10:01:00Z'],
    ['Asia/Tokyo', '2026-12-23T14:59:00Z', '2026-12-23T15:01:00Z'],
  ])('a client in %s: one minute before midnight and one after', async (zone, before, after) => {
    const A = await person(K, zone);
    // Plain dates (00:00 UTC) are that day as written; the moments fall on the 23rd and the 24th.
    const at = ['2026-12-23', '2026-12-24', before, after].map((day) => new Date(day));
    await deliver(A, master(K, [0, 1, 2, 3]));
    await singles(A, K, [10, 11, 12, 13]);
    for (const [i, { id }] of (await daysOf(A)).entries())
      await mark(id, { scheduled_for: at[i % 4] });
    const seen = async (now: string) => {
      jest.setSystemTime(new Date(now));
      const answer = await read(A);
      const [{ first_on, last_on, missed, upcoming }] = answer.programs;
      expect([first_on, last_on]).toEqual(['2026-12-23', '2026-12-24']);
      return [missed, upcoming, ...dates(answer).map((day) => Number(day.slice(8)))];
    };
    expect(await seen(before)).toEqual([0, 4, 23, 23, 24, 24]);
    expect(await seen(after)).toEqual([2, 2, 24, 24, 23, 23]);
  });

  it('a client without a zone reads in that of the coach who asks, and in Los Angeles time without one', async () => {
    const [B, C] = [await coach(null, undefined, 'Asia/Tokyo'), await coach(null)];
    const missed = async (by: string) => {
      const A = await person(by);
      await deliver(A, master(by, [0]), by, '2026-12-23');
      return (await read(A, by)).programs[0].missed;
    };
    jest.setSystemTime(new Date('2026-12-23T15:01:00Z'));
    expect([await missed(B), await missed(C)]).toEqual([1, 0]);
  });

  it('asks the database the same number of questions for any plan', async () => {
    const questions = async (client: string) => {
      asked.length = 0;
      const answer = await read(client);
      return [answer, asked.filter((q) => q.startsWith('SELECT')).length];
    };
    const [A, B] = [await person(K, 'America/New_York'), await person(K, 'America/New_York')];
    await deliver(A, master(K));
    await singles(A, K, [3]);
    const weeks = Array.from({ length: 26 }, (_, week) => [0, 2, 4].map((day) => week * 7 + day));
    const long = await master(K, weeks.flat());
    for (const day of [21, 22, 23, 24]) await deliver(B, long, K, `2026-12-${day}`);
    const many = Array.from({ length: 300 }, (_, i) => i);
    await singles(B, F, many, '2026-12-23');
    const [, few] = await questions(A);
    const [answer, most] = await questions(B);
    expect(answer.programs.map((p: any) => p.workouts)).toEqual([78, 78, 78, 78]);
    expect([answer.single_workouts_total, answer.programs_on_same_days]).toEqual([300, 4]);
    expect([few, most]).toEqual([QUESTIONS, QUESTIONS]);
  });
});
