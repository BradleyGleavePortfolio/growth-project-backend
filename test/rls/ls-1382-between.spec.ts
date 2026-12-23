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

  it.each(['ClientWorkoutAssignmentSnapshot', 'WorkoutPlan', 'WorkoutProgram', 'WorkoutProgramRevision'])(
    'LS15 the days are taken off after the read saw them and before it asks for "%s"',
    async (table) => {
      const A = await person(K, 'America/New_York');
      const id = await deliver(A, master(K, [0, 1, 2, 3, 4]));
      await deliver(A, master(F, [2, 3]), F);
      await singles(A, F, [1, 2, 3]);
      const before = await read(A);
      let going: Promise<any> = Promise.resolve();
      await wide.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe(`LOCK TABLE "${table}" IN ACCESS EXCLUSIVE MODE`);
          going = call(K, A);
          await new Promise((r) => setTimeout(r, 1500)); // the read stands at the locked table now
          const waits: any[] = await tx.$queryRawUnsafe(`SELECT count(*)::int AS n FROM pg_locks WHERE NOT granted`);
          const taken = await tx.clientWorkoutAssignment.deleteMany({ where: { client_id: A, completed_at: null, started_at: null } });
          await tx.workoutProgram.updateMany({ where: { id }, data: { archived_at: new Date() } });
          console.log('LS15', table, 'waiting', waits[0].n, 'taken', taken.count);
        },
        { timeout: 20_000 },
      );
      const during = await going;
      console.log('LS15', table, JSON.stringify(during).slice(0, 700));
      expect(typeof during).toBe('object');
      const whole = JSON.stringify(during) === JSON.stringify(before);
      const empty = JSON.stringify(during) === JSON.stringify(NOTHING);
      expect([whole, empty]).toContain(true);
      expect(await read(A)).toEqual(NOTHING);
      expect(await call(K, A, { program_id: id })).toEqual({ removed: 0, kept: 0 });
    },
    60_000,
  );
});
