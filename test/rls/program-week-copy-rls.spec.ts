/**
 * COPY-WEEK-BE on the replayed migration chain with the real services, both routes over HTTP: a coach copies a whole
 * week of a program into other weeks in one step, and takes that step back. Fictional people: Kim (head coach), a coach
 * on Kim's team, clients of Kim (Maya is on the program already). Cases carry the number of the point they hold.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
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

(DB_URL ? describe : describe.skip)('COPY-WEEK: a whole week in one step, and back', () => {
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

  it('points 1 and 9: four workouts into weeks 2 to 12 are 44 workouts and one line; Maya sees no change, the next client gets all', async () => {
    const id = await program(12, FOUR);
    const [maya, next] = [await person(KIM), await person(KIM)];
    await give(id, [maya]);
    const before = await has(maya);
    expect(before).toHaveLength(4);
    const [version, lines] = [await versionOf(id), await history(id)];
    const pressed = await copy(id, range(1, 11));
    const counts = { version: version + 1, weeks: 11, copied: 44, replaced: 0, kept: 0 };
    expect(pressed).toEqual({ status: 201, copy: counts });
    expect([await versionOf(id), await history(id)]).toEqual([version + 1, lines + 1]);
    const all = await daysOf(id);
    expect(all).toHaveLength(48);
    expect(all[47]).toMatchObject({ name: 'Week 12, Day 6', week_index: 11, day_index: 5 });
    const text = (d: (typeof all)[number]) =>
      d.exercises.map(({ id: _i, workout_plan_id: _p, superset_group_id, ...e }) => ({
        ...e,
        pair: !!superset_group_id,
      }));
    for (const d of all) expect(text(d)).toEqual(text(all[0]));
    // A group for each copy, the old one, and none.
    // One group for each copy, the old one, and none.
    expect(new Set(all.flatMap((d) => d.exercises.map((e) => e.superset_group_id))).size).toBe(
      44 + 2,
    );
    await give(id, [next]);
    expect(await has(next)).toHaveLength(48);
    expect((await undo(id, version + 1)).status).toBe(201);
    expect(await has(maya)).toEqual(before);
    expect(await has(next)).toHaveLength(48);
  });

  it('point 1: a step that fails in the middle leaves the program as it was', async () => {
    const id = await program(3, [...FOUR, [1, 0, 'Own push']]);
    const [before, lines] = [await grid(id), await history(id)];
    await prisma.$executeRawUnsafe(
      `ALTER TABLE "WorkoutPlanRevision" ADD CONSTRAINT "copy_week_stop" CHECK ("cause" <> 'clone') NOT VALID`,
    );
    try {
      expect((await copy(id, [1, 2])).status).toBe(500);
    } finally {
      await prisma.$executeRawUnsafe(
        `ALTER TABLE "WorkoutPlanRevision" DROP CONSTRAINT "copy_week_stop"`,
      );
    }
    expect([await grid(id), await history(id)]).toEqual([before, lines]);
    expect((await copy(id, [1, 2])).status).toBe(201);
  });

  it('points 3, 6 and 7: "keep" and "replace" on a week with two own workouts; undo brings back what stood there, once', async () => {
    const id = await program(5, [...FOUR, [4, 0, 'Own push'], [4, 2, 'Own pull', 5]]);
    const before = await grid(id);
    const kept = await copy(id, [4], 'keep');
    expect(kept.copy).toMatchObject({ copied: 2, replaced: 0, kept: 2 });
    expect((await daysOf(id)).slice(4).map((d) => d.name)).toEqual([
      'Own push',
      'Own pull',
      'Week 5, Day 5',
      'Week 5, Day 6',
    ]);
    expect((await undo(id, kept.copy.version)).status).toBe(201);
    expect(await grid(id)).toEqual(before);
    const put = await copy(id, [4]);
    expect(put.copy).toMatchObject({ copied: 4, replaced: 2, kept: 0 });
    expect((await daysOf(id)).slice(4).map((d) => d.name)).toEqual(
      [1, 3, 5, 6].map((d) => `Week 5, Day ${d}`),
    );
    expect((await undo(id, put.copy.version)).status).toBe(201);
    expect(await grid(id)).toEqual(before);
    const lines = await history(id);
    expect(await undo(id, put.copy.version)).toEqual(GONE);
    expect([await grid(id), await history(id)]).toEqual([before, lines]);
  });

  it('point 6: a changed weight, a new name and a renamed program each refuse the undo, and stay', async () => {
    const id = await program(3, FOUR);
    const first = await copy(id, [1, 2]);
    const plan = await at(id, 2, 0);
    const row = {
      exercise_external_id: 'plank',
      order: 1,
      sets: 3,
      reps_or_duration_seconds: 5,
      weight_lbs: 222,
    };
    await builder.setExercises(KIM, plan, [row]);
    expect(await undo(id, first.copy.version)).toEqual(GONE);
    expect((await daysOf(id)).find((d) => d.id === plan)?.exercises).toMatchObject([
      { weight_lbs: 222 },
    ]);
    const second = await copy(id, [1]);
    await builder.updatePlan(KIM, await at(id, 1, 0), { name: 'Renamed by Kim' });
    expect(await undo(id, second.copy.version)).toEqual(GONE);
    const third = await copy(id, [1]);
    const { version } = third.copy;
    await library.updateProgram(
      KIM,
      id,
      { expected_version: version, name: 'New name' },
      randomUUID(),
    );
    for (const v of [version, version + 1]) expect(await undo(id, v)).toEqual(GONE);
    expect(await slots(id)).toHaveLength(12);
  });

  it('point 8: a copy that was only opened can be undone; a save that comes afterwards is refused', async () => {
    const id = await program(2, FOUR);
    const { copy: made } = await copy(id, [1]);
    const plan = await at(id, 1, 0);
    await builder.getPlan(KIM, plan);
    const save = await opened(plan);
    expect((await undo(id, made.version)).status).toBe(201);
    expect(await save()).toBe(404);
    const row = { exercise_external_id: 'plank', order: 1, sets: 3, reps_or_duration_seconds: 5 };
    expect(await answer(builder.setExercises(KIM, plan, [row]))).toBe(404);
    expect(await answer(builder.updatePlan(KIM, plan, { name: 'Too late' }))).toBe(404);
    const gone = await prisma.workoutPlan.findUniqueOrThrow({ where: { id: plan } });
    expect(gone).toMatchObject({ version: 1, name: 'Week 2, Day 1' });
  });

  it.each(['autosave', 'rename'])(
    'point 8: a save (%s) and the undo in the same second: the first wins, nothing is saved and gone',
    async (kind) => {
      for (const saveFirst of [true, false]) {
        const id = await program(2, FOUR);
        const { copy: made } = await copy(id, [1]);
        const plan = await at(id, 1, 0);
        const auto = await opened(plan);
        const rename = () => answer(builder.updatePlan(KIM, plan, { name: 'Saved by Kim' }));
        const save = kind === 'autosave' ? auto : rename;
        const back = () => undo(id, made.version);
        if (saveFirst) {
          const [saved, undone] = await inOrder(plan, save, back);
          expect([saved, undone]).toEqual([200, GONE]);
          expect((await daysOf(id)).find((d) => d.id === plan)?.name).toBe('Saved by Kim');
        } else {
          const [undone, saved] = await inOrder(plan, back, save);
          expect(undone.status).toBe(201);
          expect([404, 409]).toContain(saved);
          expect(await save()).toBe(404);
          const gone = await prisma.workoutPlan.findUniqueOrThrow({ where: { id: plan } });
          expect(gone).toMatchObject({ version: 1, name: 'Week 2, Day 1' });
        }
      }
    },
  );

  it('point 8: a save on the way while "replace" takes that day out: undo brings the day back with the save in it', async () => {
    const id = await program(2, [...FOUR, [1, 0, 'Own push']]);
    const plan = await at(id, 1, 0);
    const [saved, pressed] = await inOrder(plan, await opened(plan), () => copy(id, [1]));
    expect([saved, pressed.status]).toEqual([200, 201]);
    expect((await undo(id, pressed.copy.version)).status).toBe(201);
    expect(await grid(id)).toHaveLength(5);
    expect((await daysOf(id))[4]).toMatchObject({ id: plan, name: 'Saved by Kim' });
  });

  it('point 8: a draft of Ask AI that waits for a replaced day is refused when it is approved', async () => {
    const id = await program(2, [...FOUR, [1, 0, 'Own push']]);
    const target_plan_id = await at(id, 1, 0);
    const capability = 'draft.edit_workout_plan';
    const diff = [{ kind: 'plan_meta', name: 'From the draft' }];
    const { revision_index: base_revision_index } =
      await prisma.workoutPlanRevision.findFirstOrThrow({
        where: { workout_plan_id: target_plan_id },
        orderBy: { revision_index: 'desc' },
      });
    const payload = { capability, target_plan_id, base_revision_index, diff };
    const own = { capability, requester_id: KIM, tenant_coach_id: KIM, payload };
    const draft = await prisma.aiActionDraft.create({ data: own });
    expect((await copy(id, [1])).status).toBe(201);
    const apply = new EditWorkoutPlanMaterializer(prisma, scope, stub(quiet)).materialize(
      stub(draft),
    );
    await expect(apply).rejects.toMatchObject({ code: 'AI_LIVE_CREATE_PLAN_NOT_FOUND' });
    const old = await prisma.workoutPlan.findUniqueOrThrow({ where: { id: target_plan_id } });
    expect(old.name).toBe('Own push');
  });

  it('point 1: two copies at once, a copy and a filled day, a copy and a shorter program: no place holds two workouts, none lies past the end', async () => {
    const id = await program(4, FOUR);
    const two = await Promise.all([copy(id, [1, 2]), copy(id, [1, 2])]);
    expect(two.map((r) => r.copy?.replaced).sort()).toEqual([0, 8]);
    expect(await slots(id)).toEqual(range(0, 2).flatMap((w) => FOUR.map(([, d]) => `${w}:${d}`)));
    const [filled, pressed] = await Promise.all([
      answer(library.setDay(KIM, id, 3, 0, { source: 'blank' }, randomUUID())),
      copy(id, [3]),
    ]);
    expect([200, 409]).toContain(filled);
    expect(pressed).toMatchObject({
      status: 201,
      copy: { copied: 4, replaced: filled === 200 ? 1 : 0 },
    });
    expect((await slots(id)).filter((s) => s.startsWith('3:'))).toHaveLength(4);
    const short = await program(3, FOUR);
    const expected_version = await versionOf(short);
    const [cut, wide] = await Promise.all([
      answer(library.updateProgram(KIM, short, { expected_version, weeks: 2 }, randomUUID())),
      copy(short, [2]),
    ]);
    expect([
      [200, 400],
      [409, 201],
    ]).toContainEqual([cut, wide.status]);
    expect(await slots(short)).toHaveLength(cut === 200 ? 4 : 8);
  });

  it('point 1: a copy waits for a day that is being filled, and a copy and an undo for a line that is being written into the history', async () => {
    const id = await program(2, FOUR);
    const plan = { coach_id: KIM, program_id: id, name: 'Own push', type: 'strength' as const };
    const fill = async (tx: Prisma.TransactionClient) => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(${0x4d574247}::int4, hashtext(${id}))`;
      await tx.workoutPlan.create({ data: { ...plan, week_index: 1, day_index: 0 } });
    };
    const first = await meets(fill, () => copy(id, [1], 'keep'));
    expect(first).toMatchObject({ status: 201, copy: { copied: 3, kept: 1 } });
    // The rename of a regime (regimes.service.ts) knows the program's row lock alone.
    const line = { author_id: KIM, author_kind: 'coach', cause: 'manual_edit', structure_json: {} };
    const rename = async (tx: Prisma.TransactionClient) => {
      await tx.$queryRaw`SELECT "id" FROM "WorkoutProgram" WHERE "id" = ${id} FOR UPDATE`;
      const revision_index = await tx.workoutProgramRevision.count({ where: { program_id: id } });
      await tx.workoutProgramRevision.create({ data: { ...line, program_id: id, revision_index } });
    };
    const lines = await history(id);
    const second = await meets(rename, () => copy(id, [1]));
    expect([second.status, await history(id)]).toEqual([201, lines + 2]);
    expect(await meets(rename, () => undo(id, second.copy.version))).toEqual(GONE);
  });

  it('points 6 and 7: the same press with a new key is a second copy, and undo takes back that one alone', async () => {
    const id = await program(2, [
      [0, 0, 'Push'],
      [0, 2, 'Empty', 0],
    ]);
    await prisma.workoutPlanExercise.updateMany({
      where: { workout_plan: { program_id: id }, order: 1 },
      data: { exercise_external_id: 'no-longer-in-the-list' },
    });
    const first = await copy(id, [1]);
    const once = await grid(id);
    expect(once.map((d) => d.exercises.length)).toEqual([3, 0, 3, 0]);
    expect(once[2].exercises[0].exercise_external_id).toBe('no-longer-in-the-list');
    const second = await copy(id, [1]);
    expect(second.copy).toMatchObject({ copied: 2, replaced: 2 });
    expect(await undo(id, first.copy.version)).toEqual(GONE);
    expect((await undo(id, second.copy.version)).status).toBe(201);
    expect(await grid(id)).toEqual(once);
    for (const v of [0, 1, 2]) expect(await undo(id, first.copy.version + v)).toEqual(GONE);
    expect(await grid(id)).toEqual(once);
  });

  it('point 1: the same key again gives the first answer and writes nothing', async () => {
    const id = await program(2, FOUR);
    const key = randomUUID();
    const first = await copy(id, [1], 'replace', key);
    expect(first.status).toBe(201);
    const after = [await grid(id), await history(id)];
    expect(await copy(id, [1], 'replace', key)).toEqual(first);
    expect([await grid(id), await history(id)]).toEqual(after);
  });

  it('points 1 and 9: 50 clients who get the program while a week is copied have the old or the new one, whole', async () => {
    const id = await program(3, FOUR);
    const clients: string[] = [];
    for (let i = 0; i < 50; i += 1) clients.push(await person(KIM));
    const [given, pressed] = await Promise.all([give(id, clients), copy(id, [1, 2])]);
    expect([given.summary.assigned, pressed.status]).toEqual([50, 201]);
    for (const r of given.results) expect([4, 12]).toContain(r.workouts);
  });

  it('point 5: a program in a package always has its days for whoever reads it, and keeps one after an undo', async () => {
    const id = await program(2, [FOUR[0], [1, 0, 'Own push']]);
    const pack = await prisma.coachPackage.create({
      data: { coach_id: KIM, name: 'Partner intro', amount_cents: 100, billing_type: 'one_time' },
    });
    const holds = {
      asset_type: 'workout_program' as const,
      asset_id: id,
      cadence_kind: 'immediate' as const,
    };
    await prisma.coachPackageContent.create({
      data: { ...holds, package_id: pack.id, display_order: 0, cadence_payload: {} },
    });
    const seen = new Set<number>();
    let reading = true;
    const reader = (async () => {
      while (reading) seen.add((await slots(id)).length);
    })();
    try {
      for (let i = 0; i < 5; i += 1) {
        const { copy: made } = await copy(id, [1]);
        expect((await undo(id, made.version)).status).toBe(201);
      }
    } finally {
      reading = false;
      await reader;
    }
    expect([...seen]).toEqual([2]);
    const one = await program(2, [FOUR[0]]);
    await prisma.coachPackageContent.create({
      data: { ...holds, asset_id: one, package_id: pack.id, display_order: 1, cadence_payload: {} },
    });
    const { copy: made } = await copy(one, [1]);
    await builder.archivePlan(KIM, await at(one, 0, 0));
    expect(await undo(one, made.version)).toEqual(GONE);
    expect(await slots(one)).toEqual(['1:0']);
  });

  it('point 10: a member of the team reads the shared program and may not copy or undo', async () => {
    const id = await program(2, FOUR);
    await prisma.workoutProgram.update({ where: { id }, data: { visibility: 'tenant_shared' } });
    const no = { status: 403, code: 'program_read_only' };
    expect(await call(id, '0/copy', { into: [1], if_filled: 'keep' }, randomUUID(), TEAM)).toEqual(
      no,
    );
    expect(await call(id, 'copy/undo', { version: 1 }, randomUUID(), TEAM)).toEqual(no);
    expect(await slots(id)).toHaveLength(4);
  });

  it('point 11: seven days of twelve exercises into 51 weeks, and back, each under 5 seconds with few queries', async () => {
    const id = await program(
      52,
      range(0, 6).map((day): Day => [0, day, `Day ${day}`, 12]),
    );
    const timed = async (press: () => Promise<Row>) => {
      const [from, start] = [queries, Date.now()];
      const res = await press();
      const [ms, many] = [Date.now() - start, queries - from];
      expect(res.status).toBe(201);
      expect(ms).toBeLessThan(5000);
      return { ms, many };
    };
    const there = await timed(() => copy(id, range(1, 51)));
    expect(
      await prisma.workoutPlanExercise.count({ where: { workout_plan: { program_id: id } } }),
    ).toBe(52 * 84);
    const again = await timed(() => copy(id, range(1, 51)));
    const back = await timed(async () => undo(id, await versionOf(id)));
    // eslint-disable-next-line no-console
    console.log(`COPY-WEEK point 11: ${JSON.stringify({ there, again, back })}`);
    for (const { many } of [there, again, back]) expect(many).toBeLessThan(60);
    expect(await slots(id)).toHaveLength(364);
  });
});
