/**
 * COACH-REMOVES-ANY: the coach who looks after a client today takes any not started work off that
 * client's plan, whoever put it there, and a workout the client finishes afterwards still counts.
 * The real services over the replayed migration chain, the new route over HTTP with the API's own
 * validation pipe; only the login is a stand-in. Fictional people, a new client for every case:
 * head coaches K, F (the former coach) and O, and S, a sub-coach seated on K's team.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import {
  ConflictException,
  ExecutionContext,
  HttpException,
  INestApplication,
} from '@nestjs/common';
import { NotFoundException, Type, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { CoachService } from '../../src/coach/coach.service';
import { writeProgramTree } from '../../src/onboarding/program-writer';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderModule } from '../../src/workout-builder/workout-builder.module';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-removes-any: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)('COACH-REMOVES-ANY', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const drip = jest.fn(async () => undefined);
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, stub({ onContentCompleted: drip }), scope);
  const delivery = new ProgramDeliveryService(prisma);
  const library = new ProgramLibraryService(prisma, builder, delivery, scope);

  /** The planned-workouts route as WorkoutBuilderModule registers it, on a real server. */
  let app: Promise<INestApplication> | undefined;
  const server = async () => {
    const listed = (kind: string) =>
      (Reflect.getMetadata(kind, WorkoutBuilderModule) as Type[]).filter((c) =>
        c.name?.startsWith('PlannedWorkouts'),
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
        { provide: ProgramLibraryService, useValue: library },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .compile();
    const nest = module.createNestApplication({ logger: false });
    const strict = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    nest.useGlobalPipes(new ValidationPipe(strict));
    await nest.listen(0, '127.0.0.1');
    return nest;
  };
  /** POST remove: the two numbers, or the status of a refusal. */
  const remove = async (
    by: string,
    who: string,
    body: object,
    key: string = randomUUID(),
    as = 'coach',
  ) => {
    const at = await (await (app ??= server())).getUrl();
    const url = `${at}/coach/clients/${who}/planned-workouts/remove`;
    const headers = { 'content-type': 'application/json', authorization: `${by} ${as}` };
    if (key) Object.assign(headers, { 'idempotency-key': key });
    const res = await fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
    return res.status === 200 ? res.json() : res.status;
  };
  const took = (removed: number, kept = 0) => ({ removed, kept });

  const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const [K, F, O, S] = Array.from({ length: 4 }, () => randomUUID());
  const person = async (coach_id: string | null, id = randomUUID()) => {
    const role = [K, F, O, S].includes(id) ? ('coach' as const) : ('student' as const);
    const email = `${id}@example.test`;
    const data = { id, supabase_id: id, email, name: 'Live person', role, coach_id };
    return (await prisma.user.create({ data })).id;
  };
  const delegate = (client_id: string) =>
    prisma.subCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S, client_id } });
  const plan = async (coach_id: string, day: object = {}) => {
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const own = { coach_id, name: 'Push', type: 'strength' as const, ...day };
    const plan = await prisma.workoutPlan.create({
      data: { ...own, exercises: { create: bench } },
    });
    return plan.id;
  };
  /** A library program of `owner` in the tenant of `coach_id`: day 1, day 3 and day 1 of week 2. */
  const master = async (coach_id = K, owner_user_id = coach_id) => {
    const data = { coach_id, owner_user_id, name: 'Strength base', weeks: 2, days_per_week: 2 };
    const { id: program_id } = await prisma.workoutProgram.create({ data });
    for (const day of [0, 2, 7]) {
      const at = { week_index: Math.floor(day / 7), day_index: day % 7 };
      await plan(coach_id, { program_id, ...at, is_template: true });
    }
    return program_id;
  };
  const START = '2026-12-21T12:00:00Z';
  const deliver = async (clientId: string, masterProgramId: string, by = K, bought = false) => {
    const team = by === S;
    const { program_id } = await delivery.deliver({
      masterProgramId,
      clientId,
      source: bought ? 'package' : 'bulk_assign',
      tenantCoachId: team ? K : by,
      actingUserId: by,
      authorKind: team ? 'sub_coach' : 'coach',
      startAt: new Date(START),
      deliveryKey: randomUUID(),
    });
    return program_id;
  };
  /** The starter program sign-up writes, owned by the coach or by a client without one. */
  const starter = (clientId: string, owner: string) =>
    prisma.$transaction(async (tx) => {
      const day = { name: 'Starter', type: 'strength', week_index: 0 };
      const plans = [0, 2, 7].map((day_index) => ({ data: { ...day, day_index }, exercises: [] }));
      const own = { tenantCoachId: owner, ownerUserId: owner, clientId, isTemplate: false };
      const rest = {
        name: 'Starter',
        weeks: 2,
        daysPerWeek: 3,
        revisionMeta: { materialised: {} },
      };
      const { id } = await writeProgramTree(tx, stub({ ...own, ...rest, plans }));
      await builder.writeProgramAssignmentsInTx(tx, owner, id, clientId, START);
      return id;
    });
  /** Single workouts of a coach; an approved AI program writes the same rows. */
  const singles = async (client: string, coach: string, n = 3) => {
    const id = await plan(coach);
    const plans = Array.from({ length: n }, (_, day_index) => ({ id, week_index: 0, day_index }));
    await prisma.$transaction((tx) =>
      builder.writePlanAssignmentsInTx(tx, coach, client, plans, START),
    );
    return '';
  };

  /** The days of a program put on the plan as they are, without a copy. */
  const direct = async (client: string, id: string) => {
    await prisma.$transaction((tx) =>
      builder.writeProgramAssignmentsInTx(tx, K, id, client, START),
    );
    return '';
  };

  const daysOf = (client_id: string) =>
    prisma.clientWorkoutAssignment.findMany({
      where: { client_id },
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
      include: { snapshot: true },
    });
  const finish = (client: string, day: string, idempotency_key = randomUUID(), more = {}) => {
    const dto = { idempotency_key, post_rpe: 7, post_notes: 'Felt good', ...more };
    return builder.completeAssignment(client, day, dto);
  };
  const logged = (user_id: string) =>
    prisma.workoutSession.findMany({ where: { user_id }, include: { exercises: true } });
  /** The client's own log of a workout, as POST /workouts stores it. */
  const log = (user_id: string, plan_assignment_id: string) => {
    const set = { exercise_name: 'Bench', muscle_group: 'chest' as const, sets_completed: 3 };
    const session = { user_id, workout_name: 'Push', workout_type: 'strength' };
    const exercises = { create: { ...set, plan_assignment_id } };
    return prisma.workoutSession.create({ data: { ...session, date: new Date(START), exercises } });
  };
  const removals = (target_user_id: string) =>
    prisma.auditLog.findMany({
      where: { target_user_id, action: 'coach.planned_workouts_removed' },
      orderBy: { created_at: 'asc' },
    });
  const archived = async (id: string) =>
    (await prisma.workoutProgram.findUniqueOrThrow({ where: { id } })).archived_at !== null;
  /** Every program but this client's own copies, and every plan: a removal never touches one. */
  const others = async (client: string) => [
    await prisma.workoutProgram.findMany({
      where: { OR: [{ client_id: null }, { client_id: { not: client } }] },
      orderBy: { id: 'asc' },
    }),
    await prisma.workoutPlan.findMany({ orderBy: { id: 'asc' } }),
  ];
  const refusal = (e: HttpException) =>
    (e.getResponse() as { code?: string }).code ?? e.getStatus();

  beforeAll(async () => {
    for (const id of [K, F, O]) await person(null, id);
    await person(K, S);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
  }, 30_000);
  beforeEach(() => drip.mockClear());
  afterAll(async () => {
    await (await app)?.close();
    await prisma.$disconnect();
  });

  describe('Remove on Programs, History and clients (unassignClient), as it is today', () => {
    it('takes the open days of every run of the program, keeps finished and started ones, leaves the program', async () => {
      const [A, m] = [await person(K), await master()];
      const copies = [await deliver(A, m), await deliver(A, m, K, true)];
      const [first, second] = await daysOf(A);
      await finish(A, first.id);
      const begun = { started_at: new Date(START) };
      await prisma.clientWorkoutAssignment.update({ where: { id: second.id }, data: begun });
      const before = await others(A);
      const answer = { program_id: m, client_id: A, removed_workouts: 4, kept_workouts: 2 };
      expect(await library.unassignClient(K, m, A)).toEqual(answer);
      expect((await daysOf(A)).map((d) => d.id).sort()).toEqual([first.id, second.id].sort());
      expect(await Promise.all(copies.map(archived))).toEqual([true, true]);
      expect(await others(A)).toEqual(before);
      expect(await library.unassignClient(K, m, A).catch(refusal)).toBe('program_not_assigned');
    });

    it('archives a copy without a day left too, so the client leaves the list of the program', async () => {
      const [A, m] = [await person(K), await master()];
      const copy = await deliver(A, m);
      await prisma.clientWorkoutAssignment.deleteMany({ where: { client_id: A } });
      expect(await library.unassignClient(K, m, A)).toMatchObject({ removed_workouts: 0 });
      expect(await archived(copy)).toBe(true);
    });

    it("another coach's program is not in the library; a former coach is refused", async () => {
      const [A, m] = [await person(K), await master(F)];
      await deliver(A, m, F);
      expect(await library.unassignClient(K, m, A).catch(refusal)).toBe('program_not_found');
      expect(await library.unassignClient(F, m, A).catch(refusal)).toBe(403);
      expect(await daysOf(A)).toHaveLength(3);
    });
  });

  const KINDS: Array<[string, (client: string) => Promise<string>, string?]> = [
    ['a program of the own library', async (A) => deliver(A, await master())],
    ['a program from a package', async (A) => deliver(A, await master(), K, true)],
    ['the starter program from sign-up', (A) => starter(A, K)],
    ["a starter program under the client's own id", (A) => starter(A, A)],
    ["a former coach's program", async (A) => deliver(A, await master(F), F)],
    ["the head coach's program, by the sub-coach", async (A) => deliver(A, await master()), S],
    ["a sub-coach's program, by the head coach", async (A) => deliver(A, await master(K, S), S)],
    ['an approved AI program (single workouts)', (A) => singles(A, K)],
    ["a former coach's single workouts", (A) => singles(A, F)],
    ['library days assigned directly', async (A) => direct(A, await master())],
  ];
  it.each(KINDS)(
    '%s comes off; the finished day, its rating, its note and its sets stay',
    async (_kind, put, by = K) => {
      const A = await person(K);
      await delegate(A);
      const program_id = await put(A);
      const [first, ...open] = await daysOf(A);
      await log(A, first.id);
      await finish(A, first.id, undefined, { started_at: START });
      const before = [(await daysOf(A)).slice(0, 1), await logged(A), await others(A)];
      // A single workout finished meanwhile is kept, and the answer says so.
      const what = program_id ? { program_id } : { workout_ids: [first, ...open].map((d) => d.id) };
      expect(await remove(by, A, what)).toEqual(took(2, 1));
      expect([await daysOf(A), await logged(A), await others(A)]).toEqual(before);
      if (program_id) expect(await archived(program_id)).toBe(true);
    },
  );

  describe('who may, and what is refused', () => {
    it('a former coach, another coach and a sub-coach without the client: 403; a deleted client: 404', async () => {
      const A = await person(K);
      const what = { program_id: await deliver(A, await master(F), F) };
      for (const by of [F, O, S]) expect(await remove(by, A, what)).toBe(403);
      const { id } = await delegate(A);
      expect(await remove(S, A, { workout_ids: [(await daysOf(A))[0].id] })).toEqual(took(1));
      const ended = { unassigned_at: new Date() };
      await prisma.subCoachAssignment.update({ where: { id }, data: ended });
      expect(await remove(S, A, what)).toBe(403);
      expect(await remove(K, A, what, undefined, 'student')).toBe(403);
      await prisma.user.update({ where: { id: A }, data: { deleted_at: new Date() } });
      expect(await remove(K, A, what)).toBe(404);
      expect(await daysOf(A)).toHaveLength(2);
    });

    it('200 workouts go in one request; 201, none, both, a word and a missing key are 400', async () => {
      const A = await person(K);
      await singles(A, K, 201);
      const ids = (await daysOf(A)).map((d) => d.id);
      const one = { workout_ids: ids.slice(0, 1) };
      const lists = [
        { workout_ids: ids },
        { workout_ids: [] },
        { workout_ids: ['all'] },
        { workout_ids: 'all' },
      ];
      const rest = [{}, { program_id: 'all' }, { program_id: randomUUID(), ...one }];
      for (const body of [...lists, ...rest]) {
        expect(await remove(K, A, body)).toBe(400);
      }
      expect(await remove(K, A, one, '')).toBe(400);
      expect(await daysOf(A)).toHaveLength(201);
      expect(await remove(K, A, { workout_ids: ids.slice(1) })).toEqual(took(200));
    });

    it("what is not on this client's plan answers 0 and 0 and changes nothing", async () => {
      const [A, B, m] = [await person(K), await person(K), await master()];
      const empty = await deliver(B, m);
      await prisma.clientWorkoutAssignment.deleteMany({ where: { client_id: B } });
      const theirs = await deliver(B, m);
      await direct(A, m);
      const all = async () => [await others(A), await daysOf(A), await daysOf(B)];
      const before = await all();
      for (const program_id of [theirs, empty, m, randomUUID()]) {
        expect(await remove(K, A, { program_id })).toEqual(took(0));
      }
      expect(await remove(K, A, { workout_ids: [(await daysOf(B))[0].id] })).toEqual(took(0));
      expect(await all()).toEqual(before);
      expect(await removals(A)).toEqual([]);
    });

    it('a copy with days of two clients goes on for the other one, on both routes', async () => {
      const [A, B, m] = [await person(K), await person(K), await master()];
      const id = await deliver(A, m);
      await prisma.workoutProgram.update({ where: { id }, data: { client_id: null } });
      await direct(B, id);
      const theirs = await daysOf(B);
      expect(await remove(K, A, { program_id: id })).toEqual(took(3));
      await direct(A, id);
      expect(await library.unassignClient(K, m, A)).toMatchObject({ removed_workouts: 3 });
      expect(await daysOf(B)).toEqual(theirs);
      expect(await archived(id)).toBe(false);
      expect(await remove(K, B, { program_id: id })).toEqual(took(3));
      expect(await archived(id)).toBe(true);
    });
  });

  describe('the same request again, and at the same moment', () => {
    it('one key answers the first numbers and removes no more; another target, client, coach or key is a new request', async () => {
      const A = await person(K);
      const program_id = await deliver(A, await master());
      const [day] = await daysOf(A);
      const key = randomUUID();
      const other = { program_id: await deliver(A, await master()) };
      for (let i = 0; i < 2; i++) {
        expect(await remove(K, A, { program_id }, key)).toEqual(took(3));
        if (i === 0) await finish(A, day.id);
      }
      expect(await remove(K, A, { program_id })).toEqual(took(0, 1));
      expect(await remove(K, A, other, key)).toEqual(took(3));
      const B = await person(K);
      expect(await remove(K, B, { program_id }, key)).toEqual(took(0));
      await delegate(A);
      expect(await remove(S, A, { program_id }, key)).toEqual(took(0, 1));
    });

    it('a double tap: with one key one removal, with two keys the second finds nothing left', async () => {
      const A = await person(K);
      const [one, two] = [await deliver(A, await master()), await deliver(A, await master())];
      const tap = (what: object, key?: string) => remove(K, A, what, key);
      await singles(A, K);
      const loose = await prisma.clientWorkoutAssignment.findMany({
        where: { client_id: A, workout_plan: { program_id: null } },
      });
      for (const what of [{ program_id: one }, { workout_ids: loose.map((d) => d.id) }]) {
        const key = randomUUID();
        expect(await Promise.all([tap(what, key), tap(what, key)])).toEqual([took(3), took(3)]);
      }
      expect(await removals(A)).toHaveLength(2);
      const both = await Promise.all([tap({ program_id: two }), tap({ program_id: two })]);
      expect(both).toEqual(expect.arrayContaining([took(3), took(0)]));
    });

    it('a removal, on both routes, and an assign of the same program to the same client wait for each other', async () => {
      const [A, m] = [await person(K), await master()];
      const program_id = await deliver(A, m);
      await deliver(A, m);
      const routes = [
        () => remove(K, A, { program_id }),
        () => library.unassignClient(K, m, A),
        () => library.bulkAssign(K, m, { client_ids: [A], start_date: '2026-12-22' }, randomUUID()),
      ];
      for (const run of routes) {
        let done = false;
        const { removing } = await prisma.$transaction(async (tx) => {
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(${0x4d574241}::int4, hashtext(${`${m}:${A}`}))`;
          const removing = run().then(() => (done = true));
          await sleep(500);
          expect(done).toBe(false);
          return { removing };
        });
        expect(await removing).toBe(true);
      }
      expect(await daysOf(A)).toHaveLength(3);
    });
  });

  describe('the audit row', () => {
    it('holds ids and times only, for both routes', async () => {
      const [A, m] = [await person(K), await master()];
      await deliver(A, m);
      const [first, second, third] = await daysOf(A);
      await finish(A, first.id);
      const data = { scheduled_time: '17:30', client_note: 'Slow down' };
      await prisma.clientWorkoutAssignment.update({ where: { id: second.id }, data });
      const by = { assigned_by_coach_id: K, ai_draft_id: null };
      const row = (
        { id, workout_plan_id, scheduled_for }: typeof first,
        scheduled_time?: string,
      ) => ({
        ...{ id, workout_plan_id, ...by, scheduled_time: scheduled_time ?? null, version: 1 },
        scheduled_for: scheduled_for.toISOString(),
      });
      const key = randomUUID();
      await remove(K, A, { workout_ids: [second.id] }, key);
      await library.unassignClient(K, m, A);
      const [one, two] = await removals(A);
      expect([one.actor_id, one.target_type, one.target_id]).toEqual([K, 'user', A]);
      expect(one.tenant_coach_id).toBe(K);
      const asked = { key, workout_ids: [second.id] };
      expect(one.metadata).toEqual({ asked, ...took(1), days: [row(second, '17:30')] });
      expect(two.metadata).toEqual({ asked: null, ...took(1, 1), days: [row(third)] });
    });

    it('without it nothing is removed', async () => {
      const [A, m] = [await person(K), await master()];
      await deliver(A, m);
      const broken = jest.spyOn(AuditService, 'buildRow');
      broken.mockReturnValue({ action: 'x', actor_id: 'nobody' });
      await expect(library.unassignClient(K, m, A)).rejects.toThrow();
      broken.mockRestore();
      expect(await daysOf(A)).toHaveLength(3);
    });
  });

  describe('the finish of a workout that was taken off', () => {
    const takenOff = async () => {
      const [A, m, earlier] = [await person(K), await master(), await master()];
      await deliver(A, earlier);
      await library.unassignClient(K, earlier, A);
      await deliver(A, m);
      const { id } = (await daysOf(A))[1];
      const data = { scheduled_time: '17:30', ai_draft_id: `draft-${A}` };
      await prisma.clientWorkoutAssignment.update({ where: { id }, data });
      const day = (await daysOf(A))[1];
      expect(await library.unassignClient(K, m, A)).toMatchObject({ removed_workouts: 3 });
      return { A, day };
    };

    it('open on the phone at the removal: it counts, and everything goes on as after any finish', async () => {
      const { A, day } = await takenOff();
      const key = randomUUID();
      const sent = { started_at: START, completion_payload: { exercises: [{ name: 'Bench' }] } };
      const answer = await finish(A, day.id, key, sent);
      const [{ snapshot, ...back }, ...more] = await daysOf(A);
      const { snapshot: shown, ...planned } = day;
      expect([answer, more]).toEqual([back, []]);
      expect(back).toEqual({
        ...{ ...planned, ...sent, post_rpe: 7, post_notes: 'Felt good' },
        ...{ started_at: new Date(START), completed_at: expect.any(Date) },
        completion_idempotency_key: key,
      });
      const frozen = (s: typeof snapshot) => [s?.plan_name, s?.exercises_json];
      expect(frozen(snapshot)).toEqual(frozen(shown));
      const plans = ['workout_plan', 'workout_program'].map((assetType) => [
        { buyerUserId: A, assetType, assetId: day.workout_plan_id },
      ]);
      expect(drip.mock.calls).toEqual(plans);
    });

    it.each(KINDS)('%s: a day a coach changed comes back as it stood', async (_kind, put) => {
      const A = await person(K);
      const copy = await put(A);
      const [{ id }, other] = await daysOf(A);
      const count = { sets: 5, reps_or_duration_seconds: 40, unit: 'seconds', rest_seconds: 0 };
      const row = { exercise_external_id: 'row', order: 3, ...count, weight_lbs: 20 };
      const stood = { ...row, superset_group_id: 'g' };
      const words = { notes: 'Private', alternative_external_ids: ['Private'] };
      const data = { exercises_json: [{ ...stood, ...words }], coach_edits_json: ['Private'] };
      await prisma.clientWorkoutAssignmentSnapshot.update({ where: { assignment_id: id }, data });
      expect(await remove(K, A, { workout_ids: [id, other.id] })).toEqual(took(2));
      const [{ metadata }] = await removals(A);
      const { days } = stub<{ days: Array<{ id: string; rows?: object[] }> }>(metadata);
      const kept = [days.find((d) => d.id === id), days.find((d) => d.id === other.id)];
      const given = other.snapshot?.exercises_json;
      const none = { notes: undefined, alternative_external_ids: undefined };
      const bare = stub<object[]>(given).map((r) => ({ ...r, ...none }));
      expect(kept.map((d) => d?.rows)).toEqual([[stood], copy ? undefined : bare]);
      expect(JSON.stringify(metadata)).not.toContain('Private');
      for (const day of [id, other.id]) await finish(A, day);
      const back = (await daysOf(A)).filter((d) => d.completed_at);
      expect(back.map((d) => d.snapshot?.exercises_json)).toEqual([
        [{ ...stood, notes: null }],
        given,
      ]);
    });

    const BENCH = { exercise_external_id: 'bench', order: 1, sets: 3, reps_or_duration_seconds: 8 };
    const HOLD = { reps_or_duration_seconds: 60, unit: 'seconds' as const };
    const PLANK = { ...BENCH, ...HOLD, exercise_external_id: 'plank', order: 2 };
    const SQUAT = { ...BENCH, exercise_external_id: 'squat', sets: 5 };
    const [SINGLE, LIBRARY, COPY] = [undefined, true, false];
    /** One planned day, bench and plank: a single workout, a library day or a day of the client's own copy. */
    const given = async (is_template?: boolean) => {
      const A = await person(K);
      const own = { coach_id: K, owner_user_id: K, name: 'Base', weeks: 1, days_per_week: 1 };
      const program = async (data: typeof own & { is_template: boolean }) => ({
        ...{ week_index: 0, day_index: 0 },
        program_id: (await prisma.workoutProgram.create({ data })).id,
      });
      const day = is_template === undefined ? {} : await program({ ...own, is_template });
      const planId = await plan(K, day);
      const words = { notes: 'Slow', alternative_external_ids: ['push-up'] };
      await builder.setExercises(K, planId, [{ ...BENCH, ...words }, PLANK]);
      const { id } = await builder.assignPlan(K, planId, { client_id: A, scheduled_for: START });
      const off = async () => expect(await remove(K, A, { workout_ids: [id] })).toEqual(took(1));
      return { A, id, planId, off, edit: () => builder.setExercises(K, planId, [SQUAT]) };
    };

    it('its plan is gone: not found, each time, and nothing is written or removed', async () => {
      const { A, id, planId, off } = await given();
      await off();
      await log(A, id);
      await prisma.workoutPlan.delete({ where: { id: planId } });
      const before = [await logged(A), await removals(A)];
      for (let i = 0; i < 2; i++) {
        const refused = { status: 404, message: 'Assignment not found' };
        await expect(finish(A, id)).rejects.toMatchObject(refused);
      }
      expect([await logged(A), await removals(A)]).toEqual(before);
      expect([await daysOf(A), drip.mock.calls]).toEqual([[], []]);
    });

    it.each<[string, boolean | undefined, boolean, boolean]>([
      ['a single workout edited, then taken off', SINGLE, true, true],
      ['a single workout taken off, then edited', SINGLE, false, true],
      ['a library day edited, then taken off', LIBRARY, true, true],
      ['a library day taken off, then edited', LIBRARY, false, true],
      ["a day of the client's own copy edited, then taken off", COPY, true, true],
      ["a day of the client's own copy taken off, then edited", COPY, false, false],
    ])('%s: what it shows', async (_what, kind, editFirst, trained) => {
      const { A, id, off, edit } = await given(kind);
      for (const step of editFirst ? [edit, off] : [off, edit]) await step();
      const [{ metadata }] = await removals(A);
      const { days } = stub<{ days: Array<{ version: number; rows?: object[] }> }>(metadata);
      const rows = trained ? [BENCH, PLANK] : undefined;
      expect(days).toMatchObject([{ version: 2, ...(rows && { rows }) }]);
      expect(days[0].rows?.length).toBe(rows?.length);
      await finish(A, id);
      const [{ snapshot }] = await daysOf(A);
      expect(snapshot).toMatchObject({
        exercises_json: rows ?? [SQUAT],
        source_version: trained ? 2 : 3,
      });
    });

    it.each([
      ['a single workout', SINGLE],
      ['a library day', LIBRARY],
      ["a day of the client's own copy", COPY],
    ])('%s nobody edited keeps its notes and swap choices', async (_what, kind) => {
      const { A, id, off } = await given(kind);
      const [{ snapshot }] = await daysOf(A);
      const shown = { notes: 'Slow', alternative_external_ids: ['push-up'] };
      expect(snapshot?.exercises_json).toMatchObject([{ ...BENCH, ...shown }, PLANK]);
      await off();
      await finish(A, id);
      const [back] = await daysOf(A);
      const { exercises_json, source_version } = snapshot!;
      expect(back.snapshot).toMatchObject({ exercises_json, source_version });
    });

    it('the day and its exercises, or neither: refused once, the same finish brings both', async () => {
      const [{ A, day }, key] = [await takenOff(), randomUUID()];
      const copy = stub<{ writeAssignmentSnapshot(): Promise<void> }>(builder);
      const broken = jest.spyOn(copy, 'writeAssignmentSnapshot');
      broken.mockRejectedValueOnce(new Error('no copy'));
      await expect(finish(A, day.id, key)).rejects.toThrow('no copy');
      broken.mockRestore();
      expect([await daysOf(A), drip.mock.calls]).toEqual([[], []]);
      await finish(A, day.id, key);
      const back = (await daysOf(A)).map((d) => [d.id, d.snapshot?.exercises_json]);
      expect(back).toEqual([[day.id, day.snapshot?.exercises_json]]);
    });

    it('sent two weeks later, and sent again: one workout, the same answer; another key is a conflict', async () => {
      const { A, day } = await takenOff();
      const created_at = new Date(Date.now() - 14 * 864e5);
      await prisma.auditLog.updateMany({ where: { target_user_id: A }, data: { created_at } });
      const key = randomUUID();
      const first = await finish(A, day.id, key);
      expect(await finish(A, day.id, key)).toEqual(first);
      await expect(finish(A, day.id)).rejects.toBeInstanceOf(ConflictException);
      expect(await daysOf(A)).toHaveLength(1);
      expect(drip).toHaveBeenCalledTimes(2);
    });

    it('sent twice at the same moment: one workout, the same answer; with another key a conflict', async () => {
      const [{ A, day }, other] = [await takenOff(), await takenOff()];
      const key = randomUUID();
      const [x, y] = await Promise.all([finish(A, day.id, key), finish(A, day.id, key)]);
      expect(x).toEqual(y);
      expect(await daysOf(A)).toHaveLength(1);
      expect(drip).toHaveBeenCalledTimes(2);
      const both = await Promise.allSettled([1, 2].map(() => finish(other.A, other.day.id)));
      const lost = both.filter((r) => r.status === 'rejected');
      expect(lost).toEqual([{ status: 'rejected', reason: expect.any(ConflictException) }]);
    });

    it("another client's workout is not found; opening, moving or skipping it brings nothing back", async () => {
      const [{ A, day }, B] = [await takenOff(), await person(K)];
      const tries = [
        () => finish(B, day.id),
        () => finish(A, randomUUID()),
        () => builder.getMyAssignment(A, day.id),
        () => builder.updateAssignment(A, day.id, { skip: true }),
        () => builder.updateAssignment(A, day.id, { scheduled_for: new Date().toISOString() }),
      ];
      for (const attempt of tries)
        await expect(attempt()).rejects.toBeInstanceOf(NotFoundException);
      expect([await daysOf(A), await daysOf(B)]).toEqual([[], []]);
    });

    it.each([
      ['the finish first', 1],
      ['the removal first', 0],
    ])('at the same moment as the removal, %s: it counts', async (_order, kept) => {
      const [A, m] = [await person(K), await master()];
      await deliver(A, m);
      const [day] = await daysOf(A);
      const race = [() => library.unassignClient(K, m, A), () => finish(A, day.id)];
      if (kept) race.reverse();
      // Both wait for the day's row, in this order.
      const { both } = await prisma.$transaction(async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${day.id} FOR UPDATE`;
        const first = race[0]();
        await sleep(300);
        const second = race[1]();
        await sleep(300);
        return { both: Promise.all([first, second]) };
      });
      expect((await both)[kept]).toMatchObject({ removed_workouts: 3 - kept, kept_workouts: kept });
      expect(drip).toHaveBeenCalledTimes(2);
      const left = await daysOf(A);
      expect(left).toMatchObject([{ id: day.id, post_rpe: 7, snapshot: { plan_name: 'Push' } }]);
    });
  });

  it('a new coach takes both old programs off and assigns another: the week shows the new one', async () => {
    const A = await person(K);
    const old = [await starter(A, F), await deliver(A, await master(F), F)];
    await finish(A, (await daysOf(A))[0].id);
    for (const program_id of old) await remove(K, A, { program_id });
    const start = { client_ids: [A], start_date: '2026-12-22' };
    await library.bulkAssign(K, await master(), start, randomUUID());
    const file = new CoachService(prisma, stub({ write: async () => undefined }));
    const week = await file.getClientWeek(K, A, 'coach', {}, new Date('2026-12-22T20:00:00Z'));
    const days = week.assignments.map((d) => `${d.day} ${d.completed_at ? 'done' : 'open'}`);
    expect(days).toEqual(['2026-12-21 done', '2026-12-22 open', '2026-12-24 open']);
    expect((await builder.listMyAssignments(A)).items).toHaveLength(4);
  });
});
