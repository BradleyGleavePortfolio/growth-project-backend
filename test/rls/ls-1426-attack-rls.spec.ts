import { randomUUID } from 'crypto';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { EditWorkoutPlanMaterializer } from '../../src/ai/gateway/materialisers/edit-workout-plan.materialiser';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryController } from '../../src/workout-builder/program-library.controller';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('program-week-copy-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Row = Record<string, unknown>;
type Day = [week: number, day: number, name: string, exercises?: number];
const range = (from: number, to: number) =>
  Array.from({ length: to - from + 1 }, (_, i) => from + i);
const GONE = { status: 409, code: 'copy_undo_gone' };
/** Kim's week 1: four workouts. */
const FOUR: Day[] = [0, 2, 4, 5].map((day) => [0, day, `Week 1, Day ${day + 1}`]);

(DB_URL ? describe : describe.skip)('LS attack on COPY-WEEK', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const log = [{ emit: 'event' as const, level: 'query' as const }];
  const prisma = new PrismaService({ datasources: { db: { url } }, log });
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const delivery = new ProgramDeliveryService(prisma);
  const library = new ProgramLibraryService(prisma, builder, delivery, scope);
  const quiet = { capture: () => undefined };
  const autosave = new WorkoutBuilderAutosaveService(prisma, builder, stub(quiet), scope);
  const [KIM, TEAM]: string[] = [randomUUID(), randomUUID()];
  let app: INestApplication;
  let queries = 0;

  const call = async (
    program: string,
    path: string,
    body: object,
    key: string,
    who: string = KIM,
  ) => {
    const headers = {
      'content-type': 'application/json',
      authorization: who,
      'idempotency-key': key,
    };
    const at = `${await app.getUrl()}/v1/coach/programs/${program}/weeks/${path}`;
    const res = await fetch(at, { method: 'POST', headers, body: JSON.stringify(body) });
    const { copy, code } = await res.json();
    return { status: res.status, ...(copy && { copy }), ...(code && { code }) };
  };
  const copy = (
    program: string,
    into: number[],
    if_filled = 'replace',
    key: string = randomUUID(),
    week = 0,
  ) => call(program, `${week}/copy`, { into, if_filled }, key);
  const undo = (program: string, version: number) =>
    call(program, 'copy/undo', { version }, randomUUID());

  const person = async (coach_id: string | null, id: string = randomUUID()) => {
    const role = [KIM, TEAM].includes(id) ? ('coach' as const) : ('student' as const);
    const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
    await prisma.user.create({ data: { ...own, role, coach_id } });
    return id;
  };
  /** A program of Kim's with these workouts, each as a save of the builder leaves it. */
  const program = async (weeks: number, days: Day[]) => {
    const dto = { name: 'Strength base', weeks, days_per_week: 4 };
    const { id } = await library.createProgram(KIM, dto, randomUUID());
    for (const [week, day, name, many = 3] of days) {
      await library.setDay(KIM, id, week, day, { source: 'blank', name }, randomUUID());
      const rows = range(1, many).map((order) => ({
        ...{ exercise_external_id: `seed:legs-00${1 + (order % 3)}`, order, sets: 3 },
        ...{
          reps_or_duration_seconds: 8,
          weight_lbs: 100 + order,
          rest_seconds: 60,
          notes: 'Slow.',
        },
        superset_group_id: order < 3 ? 'pair' : undefined,
      }));
      await builder.setExercises(KIM, await at(id, week, day), rows);
    }
    return id;
  };
  const daysOf = (program_id: string) =>
    prisma.workoutPlan.findMany({
      where: { program_id, archived_at: null },
      orderBy: [{ week_index: 'asc' }, { day_index: 'asc' }],
      include: { exercises: { where: { archived_at: null }, orderBy: { order: 'asc' } } },
    });
  const at = async (program_id: string, week_index: number, day_index: number) => {
    const where = { program_id, week_index, day_index, archived_at: null };
    return (await prisma.workoutPlan.findFirstOrThrow({ where })).id;
  };
  /** The whole grid down to each exercise, without the clock of the row. */
  const grid = async (id: string) =>
    (await daysOf(id)).map(({ updated_at: _clock, ...day }) => day);
  const slots = async (id: string) =>
    (await daysOf(id)).map((d) => `${d.week_index}:${d.day_index}`);
  const versionOf = async (id: string) =>
    (await prisma.workoutProgram.findUniqueOrThrow({ where: { id } })).version;
  const history = (program_id: string) =>
    prisma.workoutProgramRevision.count({ where: { program_id } });
  /** What the client has: each day, its frozen text and the copy it points to. */
  const has = (client_id: string) =>
    prisma.clientWorkoutAssignment.findMany({
      where: { client_id },
      orderBy: { scheduled_for: 'asc' },
      include: { snapshot: true, workout_plan: { include: { exercises: true } } },
    });
  const give = (id: string, client_ids: string[]) =>
    library.bulkAssign(KIM, id, { client_ids, start_date: '2027-01-04' }, randomUUID());

  /** The save the builder sends, with the state it was opened in. */
  const opened = async (planId: string) => {
    const plan = await prisma.workoutPlan.findUniqueOrThrow({ where: { id: planId } });
    const head = String(plan.head_revision_id);
    const { revision_index } = await prisma.workoutPlanRevision.findUniqueOrThrow({
      where: { id: head },
    });
    const ops = [{ op: 'plan_meta', meta: { name: 'Saved by Kim' } }];
    const lock_token = computeLockToken(planId, plan.version, head);
    const batch = { base_revision_index: revision_index, lock_token, cause: 'autosave', ops };
    return () => answer(autosave.applyAutosave(planId, { userId: KIM }, batch));
  };
  const answer = (sent: Promise<unknown>) =>
    sent.then(
      () => 200,
      (e: { getStatus?: () => number }) => e.getStatus?.() ?? String(e),
    );
  /** Until this many calls wait for a lock. */
  const waiting = async (n: number) => {
    for (let i = 0; i < 200; i += 1) {
      const [{ now }] = await prisma.$queryRaw<{ now: number }[]>`
        SELECT count(*)::int AS now FROM pg_stat_activity
        WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (now >= n) return;
      await new Promise((done) => setTimeout(done, 25));
    }
    throw new Error(`fewer than ${n} are waiting`);
  };
  /** Does `work` in a transaction of its own that ends only when `press`, sent after it, waits for it. */
  const meets = async <T>(
    work: (tx: Prisma.TransactionClient) => Promise<unknown>,
    press: () => Promise<T>,
  ) => {
    const { sent } = await prisma.$transaction(
      async (tx) => {
        await work(tx);
        const sent = press();
        await waiting(1);
        return { sent };
      },
      { timeout: 30_000 },
    );
    return sent;
  };
  /** Runs `first`, then `second`, both waiting for one row, and lets them go in that order. */
  const inOrder = async <A, B>(
    planId: string,
    first: () => Promise<A>,
    second: () => Promise<B>,
  ) => {
    const run = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${planId} FOR UPDATE`;
        const one = first();
        await waiting(1);
        const two = second();
        await waiting(2);
        return { one, two };
      },
      { timeout: 30_000 },
    );
    return [await run.one, await run.two] as const;
  };

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.FEATURE_MWB_AI_LIVE_CREATE = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET ??= 'copy-week-live-test-0123456789abcdef';
    stub<{ $on: (e: string, f: () => void) => void }>(prisma).$on('query', () => (queries += 1));
    await person(null, KIM);
    await person(KIM, TEAM);
    await prisma.teamSubCoachAssignment.create({
      data: { head_coach_id: KIM, sub_coach_id: TEAM },
    });
    const login = (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      req.user = { id: req.headers.authorization, role: 'coach' };
      return true;
    };
    const module = await Test.createTestingModule({
      controllers: [ProgramLibraryController],
      providers: [{ provide: ProgramLibraryService, useValue: library }],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
  });


  const say = (name: string, what: unknown) => process.stdout.write(`\nLSX ${name}: ${JSON.stringify(what)}\n`);
  /** One transaction as the API role, signed in as `who` (as in workout-plan-program-tenant-rls). */
  const asUser = <T>(who: string, fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', 'coach', true)`);
      await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: who, role: 'authenticated' }));
      return fn(tx);
    });
  const plant = (who: string, program_id: string, structure: object) =>
    asUser(who, (tx) =>
      tx.$executeRawUnsafe(
        `INSERT INTO public."WorkoutProgramRevision" ("id","program_id","revision_index","structure_json","author_id","author_kind","cause")
         VALUES ($1, $2, 99, $3::jsonb, $4, 'coach', 'manual_edit')`,
        randomUUID(), program_id, JSON.stringify(structure), who));
  const doubles = async (id: string) => {
    const s = await slots(id);
    return s.length - new Set(s).size;
  };
  const other = async () => {
    const id = randomUUID();
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role: 'coach', coach_id: null } });
    return id;
  };

  it('row layer A: a team member who may only read cannot take out the head coach\'s workouts through an undo of an own program', async () => {
    const shared = await program(2, FOUR);
    await prisma.workoutProgram.update({ where: { id: shared }, data: { visibility: 'tenant_shared' } });
    expect((await copy(shared, [1])).status).toBe(201);
    const before = await grid(shared);
    const theirs = before.filter((d) => d.week_index === 1).map((d) => d.id);
    const { id: own, version } = await library.createProgram(TEAM, { name: 'Own', weeks: 1, days_per_week: 1 }, randomUUID());
    expect(await plant(TEAM, own, { days: [], copy: { made: theirs, replaced: [] } })).toBe(1);
    const res = await call(own, 'copy/undo', { version }, randomUUID(), TEAM);
    say('row layer A', { res, before: before.length, after: (await grid(shared)).length });
    expect(await grid(shared)).toEqual(before);
  });

  it('row layer B: a coach of another business cannot bring back a workout that Kim took out', async () => {
    const id = await program(1, FOUR);
    const out = await at(id, 0, 0);
    await library.clearDay(KIM, id, 0, 0);
    const before = await grid(id);
    const bob = await other();
    const { id: own } = await library.createProgram(bob, { name: 'Own', weeks: 2, days_per_week: 1 }, randomUUID());
    await library.setDay(bob, own, 0, 0, { source: 'blank' }, randomUUID());
    const made = (await call(own, '0/copy', { into: [1], if_filled: 'replace' }, randomUUID(), bob)).copy;
    const days = (await daysOf(own)).map((d) => ({ plan_id: d.id }));
    expect(await plant(bob, own, { days, copy: { made: [days[1].plan_id], replaced: [out] } })).toBe(1);
    const res = await call(own, 'copy/undo', { version: made.version }, randomUUID(), bob);
    say('row layer B', { res, before: before.length, after: (await grid(id)).length });
    expect(await grid(id)).toEqual(before);
  });

  it('explicit save against undo, both orders', async () => {
    const row = { exercise_external_id: 'plank', order: 1, sets: 3, reps_or_duration_seconds: 5, weight_lbs: 222 };
    for (const saveFirst of [true, false]) {
      const id = await program(2, FOUR);
      const { copy: made } = await copy(id, [1]);
      const plan = await at(id, 1, 0);
      const save = () => answer(builder.setExercises(KIM, plan, [row]));
      const back = () => undo(id, made.version);
      const got = saveFirst ? await inOrder(plan, save, back) : await inOrder(plan, back, save);
      const row1 = await prisma.workoutPlan.findUniqueOrThrow({ where: { id: plan }, include: { exercises: { where: { archived_at: null } } } });
      const heavy = row1.exercises.some((e) => e.weight_lbs === 222);
      say('explicit save', { saveFirst, got, live: !row1.archived_at, heavy, again: saveFirst ? null : await save() });
      expect(heavy && !!row1.archived_at).toBe(false);
      expect(row1.archived_at === null).toBe(saveFirst);
    }
  });

  it('undo twice at once: one of them does it', async () => {
    const id = await program(2, [...FOUR, [1, 0, 'Own push']]);
    const before = await grid(id);
    const { copy: made } = await copy(id, [1]);
    const lines = await history(id);
    const two = await Promise.all([undo(id, made.version), undo(id, made.version), undo(id, made.version)]);
    say('undo at once', two);
    expect(two.map((r) => r.status).sort()).toEqual([201, 409, 409]);
    expect([await grid(id), await history(id)]).toEqual([before, lines + 1]);
  });

  it('copy and undo against every other write of the program in the same second', async () => {
    const seen: Record<string, Record<string, number>> = {};
    const writes: Record<string, (id: string) => Promise<unknown>> = {
      clearSource: (id) => answer(library.clearDay(KIM, id, 0, 0)),
      clearTarget: (id) => answer(library.clearDay(KIM, id, 1, 0)),
      fill: (id) => answer(library.setDay(KIM, id, 1, 6, { source: 'blank' }, randomUUID())),
      copyDay: (id) => answer(library.setDay(KIM, id, 1, 6, { source: 'copy_day', from_week_index: 0, from_day_index: 2 }, randomUUID())),
      archive: (id) => answer(library.archiveProgram(KIM, id)),
      oldRoute: async (id) => answer(builder.archivePlan(KIM, await at(id, 1, 0).catch(() => randomUUID()))),
      renameProgram: async (id) => answer(library.updateProgram(KIM, id, { expected_version: await versionOf(id), name: 'Else' }, randomUUID())),
      nameSource: async (id) => (await opened(await at(id, 0, 0)))(),
      nameTarget: async (id) => (await opened(await at(id, 1, 0)))(),
      duplicate: (id) => answer(library.duplicateProgram(KIM, id, {}, randomUUID())),
    };
    for (const [name, write] of Object.entries(writes)) {
      for (const what of ['copy', 'undo']) {
        const ids: string[] = [];
        for (let i = 0; i < 6; i += 1) ids.push(await program(2, [...FOUR, [1, 0, 'Own push']]));
        for (const id of ids) {
          const made = what === 'undo' ? (await copy(id, [1])).copy : null;
          const [a, b] = await Promise.all([made ? undo(id, made.version) : copy(id, [1]), write(id)]);
          const k = `${what} ${a.status}${a.code ? ` ${a.code}` : ''} | ${name} ${b}`;
          (seen[name] ??= {})[k] = (seen[name][k] ?? 0) + 1;
          expect([name, what, await doubles(id)]).toEqual([name, what, 0]);
        }
      }
      say(`pairs ${name}`, seen[name]);
    }
    const bad = Object.values(seen).flatMap((r) => Object.keys(r)).filter((k) => /(^| )(500|Error|Prisma)/.test(k));
    say('pairs bad', bad);
    expect(bad).toEqual([]);
  }, 240_000);

  it('the same key with another body: the first answer, nothing written', async () => {
    const id = await program(4, FOUR);
    const key = randomUUID();
    const first = await copy(id, [1], 'replace', key);
    const lines = await history(id);
    const second = await copy(id, [2, 3], 'keep', key);
    say('same key', { first, second });
    expect([second, await history(id), (await slots(id)).length]).toEqual([first, lines, 8]);
    const fromOther = await copy(id, [2], 'keep', key, 1);
    expect(fromOther.status).toBe(201);
  });

  it('both ends of 52 weeks, and a refused body with the same key can be put right', async () => {
    const id = await program(52, [[51, 6, 'Week 52, Day 7']]);
    const key = randomUUID();
    expect(await copy(id, [52], 'replace', key, 51)).toMatchObject({ status: 400, code: 'program_day_out_of_range' });
    const res = await copy(id, range(0, 50), 'replace', key, 51);
    expect(res).toMatchObject({ status: 201, copy: { copied: 51, weeks: 51 } });
    const all = await daysOf(id);
    expect([all[0].name, all[50].name, all[51].name]).toEqual(['Week 1, Day 7', 'Week 51, Day 7', 'Week 52, Day 7']);
    expect((await undo(id, res.copy.version)).status).toBe(201);
    expect(await slots(id)).toEqual(['51:6']);
  });

  it('a copied workout that was given to Maya stays as Maya has it after the undo', async () => {
    const id = await program(2, FOUR);
    const { copy: made } = await copy(id, [1]);
    const plan = await at(id, 1, 0);
    const maya = await person(KIM);
    const given = await builder.assignPlan(KIM, plan, { client_id: maya, scheduled_for: '2027-01-04' }, randomUUID());
    const shown = async () => {
      const a = (await builder.getMyAssignment(maya, given.id)) as unknown as { workout_plan: Row };
      const { archived_at: _a, updated_at: _u, ...plan } = a.workout_plan;
      return JSON.parse(JSON.stringify({ ...a, workout_plan: plan }));
    };
    const [one, list] = [await shown(), (await builder.listMyAssignments(maya)).items.length];
    const back = await undo(id, made.version);
    say('given', { back, keys: Object.keys(one).length });
    expect(await shown()).toEqual(one);
    expect((await builder.listMyAssignments(maya)).items.length).toBe(list);
  });

  it('a change of another day after the copy stays, and an open replaced workout saves again after the undo', async () => {
    const id = await program(2, [...FOUR, [1, 0, 'Own push']]);
    const own = await at(id, 1, 0);
    const save = await opened(own);
    const { copy: made } = await copy(id, [1]);
    expect(await save()).toBe(404);
    await builder.updatePlan(KIM, await at(id, 0, 0), { name: 'Source later' });
    const back = await undo(id, made.version);
    const after = await save();
    say('another day', { back, after, names: (await daysOf(id)).map((d) => d.name) });
    expect(back.status).toBe(201);
    expect((await daysOf(id))[0].name).toBe('Source later');
    expect(after).toBe(200);
  });

  it('a swap list, a note and a taken out exercise: only what is live is copied, with its swaps', async () => {
    const id = await program(2, [[0, 0, 'Push']]);
    const plan = await at(id, 0, 0);
    const row = { exercise_external_id: 'plank', order: 1, sets: 3, reps_or_duration_seconds: 45, unit: 'seconds' as const, alternative_external_ids: ['seed:legs-002'] };
    await builder.setExercises(KIM, plan, [row]);
    await prisma.workoutPlan.update({ where: { id: plan }, data: { day_note: 'Bring a towel.' } });
    expect((await copy(id, [1])).status).toBe(201);
    const made = (await daysOf(id))[1];
    expect(made.exercises).toHaveLength(1);
    expect(made).toMatchObject({ day_note: 'Bring a towel.', exercises: [{ unit: 'seconds', reps_or_duration_seconds: 45, alternative_external_ids: ['seed:legs-002'] }] });
    const total = await prisma.workoutPlanExercise.count({ where: { workout_plan_id: made.id } });
    expect(total).toBe(1);
  });
  it('which workouts could be named: the days a client was given have both clocks the same too', async () => {
    const id = await program(2, FOUR);
    const maya = await person(KIM);
    await give(id, [maya]);
    const plans = (await has(maya)).map((a) => a.workout_plan);
    say('client copies', plans.map((p) => [p.version, Number(p.created_at) === Number(p.updated_at)]));
    expect(plans).toHaveLength(4);
  });

  it('a very big week: seven days of forty exercises into 51 weeks', async () => {
    const id = await program(52, range(0, 6).map((day): Day => [0, day, `Day ${day}`, 40]));
    const start = Date.now();
    const res = await copy(id, range(1, 51));
    const mid = Date.now();
    const back = await undo(id, res.copy.version);
    say('big', { status: res.status, back: back.status, copy_ms: mid - start, undo_ms: Date.now() - mid });
    expect([res.status, back.status]).toEqual([201, 201]);
  }, 60_000);
});
