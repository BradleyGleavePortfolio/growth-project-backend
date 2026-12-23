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

(DB_URL ? describe : describe.skip)('LO-1382 probes', () => {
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

  void [ConsentScope, consent];

  const DAY_MS = 86_400_000;
  /** Same numbers every run: a small seeded random. */
  const random = (seed: number) => () => {
    seed = (seed * 1664525 + 1013904223) % 4294967296;
    return seed / 4294967296;
  };
  /** Independent reading of the rules, from raw rows alone: a day is UTC midnight as written, else local. */
  const localDay = (at: Date, zone: string) =>
    at.getTime() % DAY_MS === 0
      ? at.toISOString().slice(0, 10)
      : new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(at);

  type Raw = {
    id: string; at: Date; completed_at: Date | null; started_at: Date | null; skipped_at: Date | null;
    by: string; program_id: string | null; is_template: boolean | null; pname: string | null; name: string;
    owner: string | null; signup: boolean;
  };
  const rawDays = (client: string) => db.$queryRawUnsafe<Raw[]>(`
    SELECT a.id, a.scheduled_for AS at, a.completed_at, a.started_at, a.skipped_at, a.assigned_by_coach_id AS by,
      p.program_id, g.is_template, g.name AS pname, COALESCE(s.plan_name, p.name) AS name, g.owner_user_id AS owner,
      EXISTS (SELECT 1 FROM "WorkoutProgramRevision" r WHERE r.program_id = g.id AND r.revision_index = 0
        AND r.structure_json ? 'materialised') AS signup
    FROM "ClientWorkoutAssignment" a JOIN "WorkoutPlan" p ON p.id = a.workout_plan_id
    LEFT JOIN "WorkoutProgram" g ON g.id = p.program_id
    LEFT JOIN "ClientWorkoutAssignmentSnapshot" s ON s.assignment_id = a.id
    WHERE a.client_id = $1`, client);

  const expected = async (client: string, zone: string, me: string, team: string[]) => {
    const today = localDay(new Date(), zone);
    const rows = (await rawDays(client)).map((r) => ({ ...r, on: localDay(r.at, zone) }));
    const open = (r: Raw) => !r.completed_at && !r.started_at;
    const word = (by: string) => (by === me ? 'you' : team.includes(by) ? 'team' : 'former_coach');
    const mine = rows.filter((r) => r.program_id && r.is_template === false);
    const ids = [...new Set(mine.filter(open).map((r) => r.program_id as string))];
    const programs = ids.map((id) => {
      const all = mine.filter((r) => r.program_id === id);
      const left = all.filter(open);
      const on = all.map((r) => r.on).sort();
      const ahead = left.filter((r) => r.on >= today);
      return {
        id, name: all[0].pname, from: all[0].signup ? 'sign_up' : word(all[0].by),
        first_on: on[0], last_on: on[on.length - 1], workouts: all.length,
        done: all.filter((r) => r.completed_at).length, left: left.length,
        missed: left.filter((r) => r.on < today && !r.skipped_at).length, upcoming: ahead.length,
        ahead: ahead.map((r) => r.on),
      };
    });
    const same = programs.filter((p) =>
      programs.some((q) => q !== p && q.ahead.some((d) => p.ahead.includes(d)))).length;
    const single = rows.filter((r) => open(r) && !(r.program_id && r.is_template === false));
    return { programs, same, single, today };
  };

  const compare = async (client: string, zone: string, by: string, team: string[]) => {
    const seen = await read(client, by);
    const want = await expected(client, zone, by, team);
    const key = (p: any) => p.id;
    const sorted = (list: any[]) => [...list].sort((a, b) => key(a).localeCompare(key(b)));
    expect(sorted(seen.programs.map(({ library_program_id: _l, ...p }: any) => p))).toEqual(
      sorted(want.programs.map(({ ahead: _a, ...p }) => p)));
    const next = seen.programs.map((p: any) => want.programs.find((q) => q.id === p.id)!.ahead.sort()[0] ?? '9999');
    expect(next).toEqual([...next].sort());
    expect(seen.programs_on_same_days).toBe(want.same);
    expect(seen.single_workouts_total).toBe(want.single.length);
    expect(sorted(seen.single_workouts)).toEqual(sorted(want.single.map((r) => ({
      id: r.id, name: r.name, planned_on: r.on, from: r.by === by ? 'you' : team.includes(r.by) ? 'team' : 'former_coach' }))));
    const on: string[] = dates(seen);
    const up = on.filter((d) => d >= want.today);
    expect(on).toEqual([...[...up].sort(), ...on.filter((d) => d < want.today).sort().reverse()]);
    return seen;
  };

  const ZONES = ['America/New_York', 'Pacific/Honolulu', 'Asia/Tokyo', 'Pacific/Auckland', 'Europe/London', 'Asia/Kolkata'];
  it.each(Array.from({ length: 45 }, (_, i) => i))('random plan %i: read, remove each, read again', async (seed) => {
    const roll = random(seed + 1);
    const n = (max: number) => Math.floor(roll() * max);
    const zone = ZONES[n(ZONES.length)];
    const A = await person(K, zone);
    await delegate(A);
    const by = roll() < 0.5 ? K : S;
    const team = [K, S, T].filter((c) => c !== by);
    const days = () => Array.from({ length: 1 + n(6) }, () => n(20)).filter((d, i, all) => all.indexOf(d) === i);
    const first = () => `2026-12-${String(8 + n(18)).padStart(2, '0')}`;
    for (let i = n(4); i > 0; i--) {
      const maker = [K, S, F, O, T][n(5)];
      await deliver(A, master(maker, days()), maker, first(), roll() < 0.3 ? 'package' : 'bulk_assign');
    }
    if (roll() < 0.6) await starter(A, roll() < 0.5 ? K : A);
    if (roll() < 0.4) await direct(A);
    for (let i = n(3); i > 0; i--) await singles(A, [K, S, F, O][n(4)], days(), first());
    for (const { id } of await daysOf(A)) {
      const r = roll();
      const at = new Date();
      if (r < 0.2) await mark(id, { completed_at: at, started_at: at });
      else if (r < 0.3) await mark(id, { started_at: at });
      else if (r < 0.4) await mark(id, { skipped_at: at });
      else if (r < 0.6) {
        const day = Date.UTC(2026, 11, 20 + n(8));
        await mark(id, { scheduled_for: new Date(day + (roll() < 0.4 ? 0 : 1 + n(DAY_MS - 1))) });
      }
    }
    jest.setSystemTime(new Date(Date.UTC(2026, 11, 23, n(24), n(60))));
    let seen = await compare(A, zone, by, team);
    let guard = 0;
    while (seen.programs.length > 0) {
      if (guard++ > 10) throw new Error('a program does not leave the list');
      const p = seen.programs[n(seen.programs.length)];
      expect(await call(by, A, { program_id: p.id })).toEqual({ removed: p.left, kept: p.workouts - p.left });
      const after = await compare(A, zone, by, team);
      const rest = (list: any) => list.filter((x: any) => x.id !== p.id);
      expect(after.programs).toEqual(rest(seen.programs));
      expect(after.single_workouts).toEqual(seen.single_workouts);
      seen = after;
    }
    if (seen.single_workouts.length > 0) {
      const one = seen.single_workouts[0].id;
      expect(await call(by, A, { workout_ids: [one] })).toEqual({ removed: 1, kept: 0 });
      seen = await compare(A, zone, by, team);
      if (seen.single_workouts.length > 0)
        expect(await call(by, A, { workout_ids: idsOf(seen.single_workouts) })).toEqual({ removed: seen.single_workouts_total, kept: 0 });
    }
    expect(await read(A, by)).toEqual(NOTHING);
  });

  it('PROBE questions for an empty plan, for single workouts only', async () => {
    const A = await person(K, 'America/New_York');
    const count = async () => {
      asked.length = 0;
      await read(A);
      return asked.filter((q) => q.startsWith('SELECT')).length;
    };
    const none = await count();
    await singles(A, K);
    const alone = await count();
    const B = await person(K);
    asked.length = 0;
    await read(B);
    const noZone = asked.filter((q) => q.startsWith('SELECT')).length;
    process.stdout.write(`LOPROBE questions none=${none} singles=${alone} empty-no-zone=${noZone}\n`);
  });

  it('PROBE a copy of the sub-coach that the head coach gave one more day of', async () => {
    const A = await person(K);
    await delegate(A);
    const id = await deliver(A, master(S), S, '2026-12-28');
    const [{ workout_plan_id }] = await daysOf(A);
    await builder.assignPlan(K, workout_plan_id, { client_id: A, scheduled_for: '2026-12-24T12:00:00Z' } as any, randomUUID());
    const seen = await read(A);
    const [mine] = await daysOf(A);
    await mark(mine.id, { completed_at: new Date() });
    const after = await read(A);
    process.stdout.write(`LOPROBE mixed ${JSON.stringify([id, seen.programs, after.programs])}\n`);
  });

  it('PROBE two single workouts on one day with planned times', async () => {
    const A = await person(K);
    await singles(A, K, [3, 3]);
    const [one, two] = await daysOf(A);
    await mark(one.id, { scheduled_time: '18:00' });
    await mark(two.id, { scheduled_time: '07:00' });
    const seen = await read(A);
    process.stdout.write(`LOPROBE times first=${seen.single_workouts[0].id === one.id ? '18:00' : '07:00'}\n`);
  });

  it('PROBE the finish of a removed day, then read', async () => {
    const A = await person(K);
    const id = await deliver(A, master(F), F, '2026-12-22');
    const all = await daysOf(A);
    expect(await call(K, A, { program_id: id })).toEqual({ removed: 3, kept: 0 });
    await builder.completeAssignment(A, all[1].id, { idempotency_key: randomUUID() } as any);
    expect(await read(A)).toEqual(NOTHING);
    // The coach gives an own program now; the old one stays away.
    await deliver(A, master(K), K, '2026-12-28');
    const seen = await read(A);
    expect(seen.programs).toHaveLength(1);
    expect(seen.programs[0]).toMatchObject({ from: 'you', done: 0, left: 3 });
  });

  it('PROBE an owner account that coaches the client itself, and one that does not', async () => {
    const boss = randomUUID();
    const own = { id: boss, supabase_id: boss, email: `${boss}@example.test`, name: SECRET };
    await db.user.create({ data: { ...own, role: 'owner' } });
    const [A, B] = [await person(boss), await person(K)];
    await singles(A, boss);
    const mine = await read(A, boss);
    process.stdout.write(`LOPROBE owner own=${JSON.stringify(mine.single_workouts.map((w: any) => w.from))} other=${await call(boss, B)}\n`);
  });

  it('PROBE a coach who left the team, and a delegation that ended', async () => {
    const A = await person(K);
    const E = await coach(K); // no seat ever, one delegation, closed again
    const { id } = await delegate(await person(K), E);
    await singles(A, E, [3]);
    const before = (await read(A)).single_workouts[0].from;
    await db.subCoachAssignment.update({ where: { id }, data: { unassigned_at: new Date() } });
    const after = (await read(A)).single_workouts[0].from;
    const rule = await scope.getHeadCoachIdForSubCoach(E);
    process.stdout.write(`LOPROBE delegation before=${before} after=${after} scope=${rule === K}\n`);
    expect([before, after, rule]).toEqual(['team', 'former_coach', null]);
  });

  it('WALK a coach takes over a client with a starter, an old program and three single workouts', async () => {
    const show = (what: string, a: any) => process.stdout.write(`LOWALK ${what} ${JSON.stringify(a)}\n`);
    const at = (iso: string) => jest.setSystemTime(new Date(iso));
    const A = await person(null, 'America/New_York');
    const [old, now] = [await coach(null), await coach(null)];
    at('2026-12-20T18:00:00Z');
    const start = await starter(A, A);
    await db.user.update({ where: { id: A }, data: { coach_id: old } });
    const given = await deliver(A, master(old, [0, 2, 4, 7, 9, 11, 14]), old, '2026-12-14');
    await singles(A, old, [0, 3, 6], MONDAY);
    const copyDays = (await daysOf(A)).filter((d) => d.assigned_by_coach_id === old);
    const inCopy = await db.clientWorkoutAssignment.findMany({
      where: { client_id: A, workout_plan: { program_id: given } }, orderBy: { scheduled_for: 'asc' } });
    expect(copyDays).toHaveLength(10);
    const finish = (id: string) => builder.completeAssignment(A, id, { idempotency_key: randomUUID(), post_rpe: 7 } as any);
    for (const i of [0, 1]) await finish(inCopy[i].id);
    at('2026-12-21T18:00:00Z');
    await builder.updateAssignment(A, inCopy[3].id, { skip: true } as any); // the client leaves one out
    expect((await call(old, A)).programs).toHaveLength(2);
    at('2026-12-23T18:00:00Z');
    await db.user.update({ where: { id: A }, data: { coach_id: now } });
    expect(await call(old, A)).toBe(403);
    const seen = await read(A, now);
    show('new coach reads', seen);
    for (const p of seen.programs) {
      const answer = await call(now, A, { program_id: p.id });
      show(`remove ${p.name}`, answer);
      expect(answer).toEqual({ removed: p.left, kept: p.workouts - p.left });
      show('reads', await read(A, now));
    }
    const list = (await read(A, now)).single_workouts;
    show('remove singles', await call(now, A, { workout_ids: idsOf(list) }));
    expect(await read(A, now)).toEqual(NOTHING);
    await finish(inCopy[4].id); // the phone was without signal: the removed day comes back, finished
    expect(await read(A, now)).toEqual(NOTHING);
    await deliver(A, master(now), now, '2026-12-28');
    const own = await read(A, now);
    show('own program', own);
    expect(own.programs).toMatchObject([{ from: 'you', left: 3, upcoming: 3, done: 0 }]);
    void start;
  });
});
