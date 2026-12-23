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
import { RegimesService } from '../../src/regimes/regimes.service';
import { RegimeRevisionRetentionService } from '../../src/regimes/regime-revision-retention.service';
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

(DB_URL ? describe : describe.skip)('COACH-REMOVES-READ', () => {
  const db = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const asked: string[] = [];
  const events: Array<{ query: string; params: string; duration: number }> = [];
  db.$on('query', (e) => { asked.push(e.query); events.push(e); });
  const wide = new PrismaClient({ datasources: { db: { url: (DB_URL || '').replace('connection_limit=1', 'connection_limit=6') } } });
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
    await wide.$disconnect();
  });

  const TABLES = /"(ClientWorkoutAssignment|WorkoutPlan|WorkoutProgram|NotificationPreferences|CoachProfile)"/;
  it('LS1 a refused reader: nothing of the client is asked for', async () => {
    const A = await person(K);
    await deliver(A, master(K));
    for (const by of [F, O, T, A]) {
      asked.length = 0;
      expect(await call(by, A)).toBe(403);
      expect(asked.filter((q) => TABLES.test(q))).toEqual([]);
    }
    await db.user.update({ where: { id: A }, data: { deleted_at: new Date() } });
    asked.length = 0;
    expect(await call(K, A)).toBe(404);
    expect(asked.filter((q) => TABLES.test(q))).toEqual([]);
  });

  it('LS2 a seat taken away, a client moved, a sub-coach moved: an open delegation opens nothing', async () => {
    const X = await coach(K);
    const s = await seat(X);
    const [A, B] = [await person(K), await person(K)];
    await delegate(A, X);
    await delegate(B, S);
    for (const c of [A, B]) {
      await deliver(c, master(K));
      await singles(c, S);
    }
    expect((await read(A, X)).programs[0].from).toBe('team');
    await db.teamSubCoachAssignment.update({ where: { id: s.id }, data: { archived_at: new Date() } });
    expect(await call(X, A)).toBe(403);
    expect((await read(B, S)).programs[0].from).toBe('team');
    await db.user.update({ where: { id: S }, data: { coach_id: O } });
    expect(await call(S, B)).toBe(403);
    await db.user.update({ where: { id: S }, data: { coach_id: K } });
    await db.user.update({ where: { id: B }, data: { coach_id: O } });
    expect([await call(K, B), await call(S, B), await call(X, B)]).toEqual([403, 403, 403]);
    const now = await read(B, O);
    expect(now.programs).toMatchObject([{ from: 'former_coach', library_program_id: null, left: 3 }]);
    expect(now.single_workouts.map((w: any) => w.from)).toEqual(Array(3).fill('former_coach'));
  });

  it('LS3 no text of another coach: renamed masters, regime names, notes, results, edits', async () => {
    const A = await person(F);
    const m = await master(F);
    const id = await deliver(A, m, F);
    await singles(A, F, [1, 3]);
    await builder.writeProgramAssignmentsInTx(db, F, m, A, noon(MONDAY));
    await db.user.update({ where: { id: A }, data: { coach_id: K } });
    // The former coach goes on with the own library after the move.
    await db.workoutProgram.update({ where: { id: m }, data: { name: SECRET, goal_tag: SECRET } });
    await db.workoutPlan.updateMany({ where: { coach_id: F }, data: { name: SECRET } });
    await db.workoutProgram.update({
      where: { id },
      data: { regime_display_name: SECRET, goal_tag: SECRET, delivery_key: SECRET, description: SECRET },
    });
    const all = await daysOf(A);
    for (const d of all)
      await mark(d.id, { client_note: SECRET, post_notes: SECRET, completion_payload: { a: SECRET } });
    const [firstDay] = all;
    await mark(firstDay.id, { completed_at: new Date(), started_at: new Date(), post_rpe: 9 });
    const seen = await read(A);
    expect(Object.keys(seen).sort()).toEqual(
      ['programs', 'programs_on_same_days', 'single_workouts', 'single_workouts_total'],
    );
    expect(Object.keys(seen.programs[0]).sort()).toEqual(
      ['done', 'first_on', 'from', 'id', 'last_on', 'left', 'library_program_id', 'missed', 'name', 'upcoming', 'workouts'],
    );
    expect(Object.keys(seen.single_workouts[0]).sort()).toEqual(['from', 'id', 'name', 'planned_on']);
    expect(JSON.stringify(seen)).not.toContain(F);
    expect(JSON.stringify(seen)).not.toContain(m);
    console.log('LS3', JSON.stringify(seen));
  });

  // ---- an oracle of its own: days by Intl, sums by hand
  let seedN = 20261223;
  const rnd = (n: number) => {
    seedN = (seedN * 1103515245 + 12345) % 2147483648;
    return Math.floor((seedN / 2147483648) * n);
  };
  const civil = (at: Date, tz: string) =>
    new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(at);
  const dayIn = (at: Date, tz: string) =>
    at.toISOString().endsWith('T00:00:00.000Z') ? at.toISOString().slice(0, 10) : civil(at, tz);
  const ZONES = ['Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Kolkata', 'Australia/Lord_Howe', 'America/New_York', 'Europe/London', 'America/St_Johns', 'Pacific/Auckland'];

  it('LS4 forty clients by chance against an oracle, then every row taken off', async () => {
    let checked = 0;
    for (let n = 0; n < 40; n++) {
      const tz = ZONES[n % ZONES.length];
      const now = new Date(Date.UTC(2026, 11, 20 + rnd(8), rnd(24), rnd(60), rnd(60)));
      jest.setSystemTime(now);
      const A = await person(K, tz);
      await delegate(A);
      const makers = [K, F, S];
      const ids: string[] = [];
      const origin = () => new Date(now.getTime() - rnd(12) * 86_400_000).toISOString().slice(0, 10);
      for (let p = rnd(5); p > 0; p--) {
        const by = makers[rnd(3)];
        const days = [...new Set(Array.from({ length: 1 + rnd(9) }, () => rnd(21)))].sort((a, b) => a - b);
        ids.push(rnd(4) === 0 ? await starter(A, [K, A][rnd(2)]) : await deliver(A, master(by, days), by, origin()));
      }
      for (let p = rnd(4); p > 0; p--) await singles(A, makers[rnd(3)], Array.from({ length: 1 + rnd(5) }, () => rnd(21)), origin());
      for (const d of await daysOf(A)) {
        const r = rnd(10);
        const at = new Date(d.scheduled_for);
        const k = rnd(4);
        if (k === 0) at.setUTCHours(0, 0, 0, 0);
        if (k === 1) at.setUTCHours(rnd(24), rnd(60), rnd(60), rnd(2));
        const data: any = { scheduled_for: at };
        if (r < 2) Object.assign(data, { started_at: at, completed_at: now });
        else if (r === 2) data.completed_at = now;
        else if (r === 3) data.started_at = now;
        else if (r < 6) data.skipped_at = now;
        await mark(d.id, data);
      }
      const rows = await db.clientWorkoutAssignment.findMany({
        where: { client_id: A },
        include: { snapshot: true, workout_plan: { include: { program: { include: { revisions: true } } } } },
      });
      for (const by of [K, S]) {
        const word = (id: string) => (id === by ? 'you' : id === K || id === S ? 'team' : 'former_coach');
        const today = civil(now, tz);
        const seen = await read(A, by);
        const open = rows.filter((r) => !r.completed_at && !r.started_at);
        const copies = [...new Set(open.map((r) => r.workout_plan.program).filter((p) => p && !p.is_template).map((p) => p!.id))];
        const want = copies.map((id) => {
          const all = rows.filter((r) => r.workout_plan.program_id === id);
          const p = all[0].workout_plan.program!;
          const on = all.map((r) => dayIn(r.scheduled_for, tz)).sort();
          const mine = open.filter((r) => r.workout_plan.program_id === id);
          const up = mine.filter((r) => dayIn(r.scheduled_for, tz) >= today);
          const signUp = p.revisions.some((v) => v.revision_index === 0 && 'materialised' in (v.structure_json as object));
          return {
            row: {
              id, name: p.name,
              library_program_id: p.cloned_from_id && p.owner_user_id === by ? p.cloned_from_id : null,
              from: signUp ? 'sign_up' : word(mine[0].assigned_by_coach_id),
              first_on: on[0], last_on: on[on.length - 1], workouts: all.length,
              done: all.filter((r) => r.completed_at).length, left: mine.length,
              missed: mine.filter((r) => dayIn(r.scheduled_for, tz) < today && !r.skipped_at).length,
              upcoming: up.length,
            },
            next: up.map((r) => dayIn(r.scheduled_for, tz)).sort()[0] ?? '9999',
            days: new Set(up.map((r) => dayIn(r.scheduled_for, tz))),
          };
        });
        const byId = (a: any, b: any) => a.id.localeCompare(b.id);
        expect([...seen.programs].sort(byId)).toEqual(want.map((w) => w.row).sort(byId));
        const nexts = seen.programs.map((p: any) => want.find((w) => w.row.id === p.id)!.next);
        expect(nexts).toEqual([...nexts].sort());
        expect(seen.programs_on_same_days).toBe(
          want.filter((w) => want.some((v) => v !== w && [...w.days].some((d) => v.days.has(d)))).length,
        );
        const single = open.filter((r) => !r.workout_plan.program || r.workout_plan.program.is_template);
        expect(seen.single_workouts_total).toBe(single.length);
        const wantSingles = single.map((r) => ({ id: r.id, name: r.snapshot!.plan_name, from: word(r.assigned_by_coach_id), planned_on: dayIn(r.scheduled_for, tz) }));
        expect([...seen.single_workouts].sort(byId)).toEqual(wantSingles.sort(byId));
        const on = dates(seen);
        const ahead = on.filter((d) => d >= today);
        expect(on).toEqual([...[...ahead].sort(), ...on.filter((d) => d < today).sort().reverse()]);
        checked++;
      }
      const seen = await read(A);
      for (const p of seen.programs)
        expect(await call(K, A, { program_id: p.id })).toEqual({ removed: p.left, kept: p.workouts - p.left });
      if (seen.single_workouts_total)
        expect(await call(K, A, { workout_ids: idsOf(seen.single_workouts) })).toEqual({ removed: seen.single_workouts_total, kept: 0 });
      expect(await read(A)).toEqual(NOTHING);
    }
    console.log('LS4 answers checked', checked);
  }, 240_000);

  it('LS5 a removal while the list is read: never an error, never half a number', async () => {
    const odd: any[] = [];
    let seenBoth = 0;
    for (let n = 0; n < 25; n++) {
      const A = await person(K, 'America/New_York');
      const ids = [await deliver(A, master(K, Array.from({ length: 60 }, (_, i) => i))), await deliver(A, master(F, [1, 2, 3, 4]), F)];
      await singles(A, F, Array.from({ length: 60 }, (_, i) => i));
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const take = async () => {
        await wait(rnd(25));
        await wide.clientWorkoutAssignment.deleteMany({ where: { client_id: A, completed_at: null, started_at: null } });
      };
      const [, ...answers] = await Promise.all([take(), call(K, A), call(K, A), call(K, A), call(K, A)]);
      for (const a of answers as any[]) {
        if (typeof a === 'number') { odd.push(a); continue; }
        const full = a.programs.length === 2 && a.single_workouts_total === 60;
        const none = a.programs.length === 0 && a.single_workouts_total === 0;
        if (!full && !none) odd.push(JSON.stringify(a).slice(0, 300));
        if (full && a.programs.some((p: any) => p.left !== p.workouts)) odd.push(a);
        seenBoth += none ? 1 : 0;
      }
      expect(ids).toHaveLength(2);
    }
    console.log('LS5 odd', odd.length, JSON.stringify(odd.slice(0, 3)), 'empty answers', seenBoth);
    expect(odd).toEqual([]);
  }, 240_000);

  it('LS6 a starter made from the own set of this coach, and the next coach', async () => {
    const A = await person(K);
    const m = await master(K);
    const id = await starter(A, K);
    await db.workoutProgram.update({ where: { id }, data: { cloned_from_id: m } });
    expect((await read(A)).programs).toMatchObject([{ from: 'sign_up', library_program_id: m }]);
    await db.user.update({ where: { id: A }, data: { coach_id: O } });
    expect((await read(A, O)).programs).toMatchObject([{ from: 'sign_up', library_program_id: null }]);
  });

  it('LS7 a day of the copy of one client given to another client', async () => {
    const [A, B] = [await person(K), await person(K)];
    const id = await deliver(A, master(K));
    const [d] = await daysOf(A);
    await builder.assignPlan(K, d.workout_plan_id, { client_id: B, scheduled_for: noon('2026-12-26') } as any, randomUUID());
    const b = await read(B);
    expect(b.programs).toMatchObject([{ id, workouts: 1, left: 1 }]);
    expect((await read(A)).programs).toMatchObject([{ id, workouts: 3, left: 3 }]);
    expect(await call(K, B, { program_id: id })).toEqual({ removed: 1, kept: 0 });
    expect((await read(A)).programs).toMatchObject([{ id, workouts: 3, left: 3 }]);
  });

  it('LS8 NOTE a starter copy made a named regime and renamed three times keeps its word', async () => {
    const A = await person(K);
    const id = await starter(A, K);
    const regimes = new RegimesService(prisma, new RegimeRevisionRetentionService(prisma));
    await regimes.promoteFromProgram(K, id, 'One');
    for (const n of ['Two', 'Three', 'Four']) await regimes.updateRegime(K, id, n);
    console.log('LS8 after three renames of a promoted copy:', (await read(A)).programs[0].from);
  });

  it('LS9 how many questions without a zone', async () => {
    const count = async (client: string, by: string) => {
      asked.length = 0;
      await read(client, by);
      return asked.filter((q) => q.startsWith('SELECT')).length;
    };
    const withZone = await person(K, 'America/New_York');
    const without = await person(K);
    await delegate(withZone);
    await delegate(without);
    const direct1 = await person(O);
    const direct2 = await person(O, 'America/New_York');
    for (const c of [withZone, without, direct1, direct2]) await deliver(c, master(K));
    console.log('LS9', JSON.stringify({ K: [await count(withZone, K), await count(without, K)], S: [await count(withZone, S), await count(without, S)], O: [await count(direct2, O), await count(direct1, O)] }));
    const E = await person(K);
    console.log('LS9 empty plan', await count(E, K));
  });

  it('LS11 an owner account with clients and a team reads as a coach does', async () => {
    const W1 = randomUUID();
    await db.user.create({ data: { id: W1, supabase_id: W1, email: `${W1}@example.test`, name: SECRET, role: 'owner' } });
    const sub = await coach(W1);
    await db.teamSubCoachAssignment.create({ data: { head_coach_id: W1, sub_coach_id: sub } });
    const A = await person(W1);
    await deliver(A, master(W1), W1);
    await singles(A, sub);
    const seen = await read(A, W1);
    expect([seen.programs[0].from, seen.programs[0].library_program_id === null, seen.single_workouts[0].from]).toEqual(['you', false, 'team']);
  });

  it('LS12 a seat of somebody who is no coach any more is not the team, as SubCoachScopeService says', async () => {
    const X = await coach(K);
    await seat(X);
    const A = await person(K);
    await singles(A, X, [3]);
    expect((await read(A)).single_workouts[0].from).toBe('team');
    await db.user.update({ where: { id: X }, data: { role: 'student' } });
    expect(await scope.getHeadCoachIdForSubCoach(X)).toBeNull();
    expect((await read(A)).single_workouts[0].from).toBe('former_coach');
  });

  it('LS13 a day of a copy that the coach gives again: one row, one word, the same count as the removal', async () => {
    const A = await person(K);
    await delegate(A);
    const id = await deliver(A, master(K), S);
    const [d] = await daysOf(A);
    await builder.assignPlan(K, d.workout_plan_id, { client_id: A, scheduled_for: noon('2026-12-30') } as any, randomUUID());
    const seen = await read(A);
    console.log('LS13', JSON.stringify(seen));
    expect(seen.programs).toMatchObject([{ id, workouts: 4, left: 4, last_on: '2026-12-30' }]);
    expect(await call(K, A, { program_id: id })).toEqual({ removed: 4, kept: 0 });
  });

  it('LS14 the order inside a day with planned times on plain dates', async () => {
    const A = await person(K);
    const p = await plan(K);
    const out: string[] = [];
    for (let i = 0; i < 6; i++)
      for (const scheduled_time of ['18:00', '07:00']) {
        const w: any = await builder.assignPlan(K, p, { client_id: A, scheduled_for: `2026-12-2${4 + i}T00:00:00Z`, scheduled_time } as any, randomUUID());
        out.push(w.id);
      }
    const times = new Map((await daysOf(A)).map((d) => [d.id, d.scheduled_time]));
    console.log('LS14', JSON.stringify((await read(A)).single_workouts.map((w: any) => [w.planned_on, times.get(w.id)])));
    expect(out).toHaveLength(12);
  });

  it('LS10 slow: a full server, one client with four programs of 26 full weeks, 300 single workouts and a long past', async () => {
    const H = await coach(null);
    const run = (sql: string) => wide.$executeRawUnsafe(sql);
    // 2,500 other clients, each with a copy of 40 days (100,000 workouts), a third of them finished.
    await run(`INSERT INTO "User" (id, supabase_id, email, name, role, coach_id, updated_at)
      SELECT 'ls-c-'||g, 'ls-c-'||g, 'ls-c-'||g||'@example.test', 'c', 'student', '${H}', now() FROM generate_series(1,2500) g`).catch(async () =>
      run(`INSERT INTO "User" (id, supabase_id, email, name, role, coach_id)
      SELECT 'ls-c-'||g, 'ls-c-'||g, 'ls-c-'||g||'@example.test', 'c', 'student', '${H}' FROM generate_series(1,2500) g`));
    await run(`INSERT INTO "WorkoutProgram" (id, coach_id, owner_user_id, name, weeks, days_per_week, is_template, client_id, updated_at)
      SELECT 'ls-p-'||g, '${H}', '${H}', 'p', 10, 4, false, 'ls-c-'||g, now() FROM generate_series(1,2500) g`);
    await run(`INSERT INTO "WorkoutProgramRevision" (id, program_id, revision_index, structure_json, author_id, author_kind, cause)
      SELECT 'ls-r-'||g, 'ls-p-'||g, 0, '{"weeks":10}', '${H}', 'coach', 'clone' FROM generate_series(1,2500) g`);
    await run(`INSERT INTO "WorkoutPlan" (id, coach_id, name, type, program_id, week_index, day_index, is_template, updated_at)
      SELECT 'ls-w-'||g||'-'||d, '${H}', 'w', 'strength', 'ls-p-'||g, d/4, d%4, false, now() FROM generate_series(1,2500) g, generate_series(0,39) d`);
    await run(`INSERT INTO "ClientWorkoutAssignment" (id, workout_plan_id, client_id, assigned_by_coach_id, scheduled_for, completed_at)
      SELECT 'ls-a-'||g||'-'||d, 'ls-w-'||g||'-'||d, 'ls-c-'||g, '${H}', timestamp '2026-11-20 12:00' + d * interval '1 day', CASE WHEN d%3=0 THEN now() END FROM generate_series(1,2500) g, generate_series(0,39) d`);
    await run(`INSERT INTO "ClientWorkoutAssignmentSnapshot" (id, assignment_id, plan_name, plan_type, exercises_json, source_plan_id, source_version)
      SELECT 'ls-s-'||g||'-'||d, 'ls-a-'||g||'-'||d, 'w', 'strength', '[]', 'ls-w-'||g||'-'||d, 1 FROM generate_series(1,2500) g, generate_series(0,39) d`).catch((e) => console.log('snapshots', String(e).slice(0, 300)));
    const A = await person(K, 'America/New_York');
    const long = await master(K, Array.from({ length: 182 }, (_, i) => i));
    for (const day of [21, 22, 23, 24]) await deliver(A, long, K, `2026-12-${day}`);
    await singles(A, K, Array.from({ length: 300 }, (_, i) => i), '2026-12-23');
    await singles(A, K, Array.from({ length: 700 }, (_, i) => i), '2024-12-23');
    await run('ANALYZE');
    const times: number[] = [];
    let answer: any;
    for (let i = 0; i < 6; i++) {
      const t0 = performance.now();
      events.length = 0;
      answer = await call(K, A);
      times.push(Math.round(performance.now() - t0));
    }
    console.log('LS10 ms', times, 'sql', JSON.stringify(events.map((e) => [e.query.match(/FROM "public"."(\w+)"/)?.[1], e.duration])), 'totals', answer.programs.map((p: any) => p.workouts), answer.single_workouts_total, answer.programs_on_same_days);
    const main = events.find((e) => /FROM "public"."ClientWorkoutAssignment"/.test(e.query))!;
    const params = JSON.parse(main.params);
    const text = main.query.replace(/\$(\d+)/g, (_, i) => { const v = params[Number(i) - 1]; return typeof v === 'string' ? `'${v}'` : String(v); });
    const plan2 = await wide.$queryRawUnsafe<any[]>(`EXPLAIN (ANALYZE, BUFFERS) ${text}`);
    console.log('LS10 SQL', text);
    console.log('LS10 PLAN\n' + plan2.map((r) => r['QUERY PLAN']).join('\n'));
    const small = await person(K, 'America/New_York');
    await deliver(small, master(K));
    events.length = 0;
    const t1 = performance.now();
    await call(K, small);
    console.log('LS10 a small client ms', Math.round(performance.now() - t1), JSON.stringify(events.map((e) => e.duration)));
    expect(Math.max(...times)).toBeLessThan(2000);
  }, 280_000);
});
