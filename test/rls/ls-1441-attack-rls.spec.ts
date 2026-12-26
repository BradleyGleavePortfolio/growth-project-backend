// @ts-nocheck
/**
 * WORKOUT-GONE-BE on the replayed migration chain, over HTTP with the real services and the server's own error filter:
 * a workout that was taken out while somebody still has it open. Each answer is the one the phone gets.
 * Fictional people: Kim (head coach), Maya and Ann (Kim's clients), Lee (another coach). Cases carry the number of the
 * point they hold.
 * Runs in the rls-live-tests job. Gate: TEST_DATABASE_URL. No URL: skip, except under CI=true.
 */
import { randomUUID } from 'crypto';
import { ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { Prisma } from '@prisma/client';
import { AiApprovalService } from '../../src/ai/gateway/ai-approval.service';
import { AiGatewayController } from '../../src/ai/gateway/ai-gateway.controller';
import { AiGatewayService } from '../../src/ai/gateway/ai-gateway.service';
import { AssignWorkoutMaterializer } from '../../src/ai/gateway/materialisers/assign-workout.materialiser';
import { CapabilityMaterializerRegistry } from '../../src/ai/gateway/materialisers/capability-materialiser.registry';
import { EditWorkoutPlanMaterializer } from '../../src/ai/gateway/materialisers/edit-workout-plan.materialiser';
import { PrivateContextService } from '../../src/ai/gateway/private-context.service';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { PrismaService } from '../../src/prisma.service';
import { RomanRequiresCoachGuard } from '../../src/roman/roman-requires-coach';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryController } from '../../src/workout-builder/program-library.controller';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { WorkoutBuilderController } from '../../src/workout-builder/workout-builder.controller';
import { WorkoutType } from '../../src/workout-builder/workout-builder.dto';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('workout-gone-be-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const GONE = { status: 404, message: 'Workout plan not found' };
const DRAFT_GONE = { ...GONE, code: 'AI_LIVE_CREATE_PLAN_NOT_FOUND' };
const UNDO_GONE = { status: 409, code: 'copy_undo_gone' };
const ROUNDS = [1, 2, 3, 4, 5, 6];
const MONDAY = '2027-01-04T00:00:00.000Z';
const ROW = { exercise_external_id: 'plank', order: 1, sets: 3, reps_or_duration_seconds: 5 };
const HEAVY = { ...ROW, weight_lbs: 222 };

(DB_URL ? describe : describe.skip)('LS-1441 attack', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  type Try = { start: number; end: number; error?: string };
  const tries: Try[] = [];
  /** Counts the transactions the builder opens and what each one ended with. */
  const spied = new Proxy(prisma, {
    get(target, key) {
      if (key === '$transaction') {
        return async (...args: unknown[]) => {
          const one: Try = { start: performance.now(), end: 0 };
          tries.push(one);
          try {
            return await (target.$transaction as (...a: unknown[]) => Promise<unknown>)(...args);
          } catch (e) {
            const err = e as { code?: string; name: string; message: string };
            one.error = `${err.name}/${err.code ?? '-'}/${err.message.replace(/\s+/g, ' ').slice(-140)}`;
            throw e;
          } finally {
            one.end = performance.now();
          }
        };
      }
      const value = Reflect.get(target, key) as unknown;
      return typeof value === 'function' ? value.bind(target) : value;
    },
  }) as PrismaService;
  const builder = new WorkoutBuilderService(spied, undefined, scope);
  const delivery = new ProgramDeliveryService(prisma);
  const library = new ProgramLibraryService(prisma, builder, delivery, scope);
  const assign = new AssignWorkoutMaterializer(
    prisma,
    stub({ createNotification: async () => undefined }),
  );
  const approvals = new AiApprovalService(
    prisma,
    new AuditService(prisma),
    new CapabilityMaterializerRegistry([
      new EditWorkoutPlanMaterializer(prisma, scope, stub({ capture: () => undefined })),
      assign,
    ]),
  );
  const [KIM, LEE, MAYA, ANN]: string[] = Array.from({ length: 4 }, () => randomUUID());
  let app: INestApplication;
  let who: string = KIM;
  const out = (name: string, value: unknown) => process.stdout.write(`LS-OUT ${name} ${JSON.stringify(value)}\n`);
  const tally = (list: string[]) => list.reduce<Record<string, number>>((t, k) => ({ ...t, [k]: (t[k] ?? 0) + 1 }), {});
  const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
  const saveOf = (plan: string, weight: number, rows = 1) =>
    send('PUT', `workout-plans/${plan}/exercises`, { rows: Array.from({ length: rows }, (_, i) => ({ ...ROW, order: i + 1, weight_lbs: weight })) });
  const clear = async (program: string, week: number) => {
    const res = await fetch(`${await app.getUrl()}/v1/coach/programs/${program}/days/${week}/0`, { method: 'DELETE' });
    return { status: res.status, body: await res.json() } as Answer;
  };

  type Answer = { status: number; code?: string; message?: string; body: Record<string, any> };
  const send = async (method: string, path: string, body: object, key: string = randomUUID()) => {
    const headers = { 'content-type': 'application/json', 'idempotency-key': key };
    const at = `${await app.getUrl()}/${path}`;
    const res = await fetch(at, { method, headers, body: JSON.stringify(body) });
    const got = await res.json();
    const refusal = res.ok ? {} : { code: got.code, message: got.message };
    return { status: res.status, ...refusal, body: got } as Answer;
  };
  const patch = (plan: string, body: object) => send('PATCH', `workout-plans/${plan}`, body);
  const save = (plan: string, key?: string) =>
    send('PUT', `workout-plans/${plan}/exercises`, { rows: [HEAVY] }, key);
  const give = (plan: string, client_id: string, key?: string) =>
    send('POST', `workout-plans/${plan}/assignments`, { client_id, scheduled_for: MONDAY }, key);
  const weeks = (program: string, path: string, body: object) =>
    send('POST', `v1/coach/programs/${program}/weeks/${path}`, body);
  /** Week 1 over week 2, as the coach presses it. */
  const copy = (program: string) => weeks(program, '0/copy', { into: [1], if_filled: 'replace' });
  const undo = (program: string, version: number) => weeks(program, 'copy/undo', { version });
  const approve = (draft: string) =>
    send('PATCH', `ai/gateway/drafts/${draft}`, { decision: 'approved' });

  const at = async (program_id: string, week_index: number) => {
    const where = { program_id, week_index, day_index: 0, archived_at: null };
    return (await prisma.workoutPlan.findFirstOrThrow({ where })).id;
  };
  /** Two weeks of Kim's: a workout in week 1, and in week 2 one of its own or a copy of it (then `version` undoes it). */
  const program = async (second: 'own' | 'copied') => {
    const dto = { name: 'Strength base', weeks: 2, days_per_week: 4 };
    const { id } = await library.createProgram(KIM, dto, randomUUID());
    for (const [week, name] of ['Push', 'Own push'].slice(0, second === 'own' ? 2 : 1).entries()) {
      await library.setDay(KIM, id, week, 0, { source: 'blank', name }, randomUUID());
      await builder.setExercises(KIM, await at(id, week), [ROW]);
    }
    const version = second === 'copied' ? (await copy(id)).body.copy.version : 0;
    return { id, version, plan: await at(id, 1) };
  };
  /** A workout in Kim's list, outside a program. */
  const workout = async () => {
    const { id } = await builder.createPlan(KIM, { name: 'Legs', type: WorkoutType.strength });
    await builder.setExercises(KIM, id, [ROW]);
    return id;
  };
  const archive = (id: string) =>
    prisma.workoutPlan.update({ where: { id }, data: { archived_at: new Date() } });
  /** The workout with every exercise and every version it ever had. */
  const all = (id: string) =>
    prisma.workoutPlan.findUniqueOrThrow({
      where: { id },
      include: { exercises: { orderBy: { id: 'asc' } }, revisions: { orderBy: { id: 'asc' } } },
    });
  /** The same without what taking it out and bringing it back moves. */
  const content = async (id: string) => {
    const { archived_at: _a, updated_at: _u, ...rest } = await all(id);
    return rest;
  };
  const weights = async (workout_plan_id: string) =>
    (
      await prisma.workoutPlanExercise.findMany({ where: { workout_plan_id, archived_at: null } })
    ).map((e) => e.weight_lbs);
  const given = (workout_plan_id: string) =>
    prisma.clientWorkoutAssignment.count({ where: { workout_plan_id } });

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
  /** Runs `first`, then `second`, both waiting for one workout, and lets them go in that order. */
  const inOrder = async (
    plan: string,
    first: () => Promise<Answer>,
    second: () => Promise<Answer>,
  ) => {
    const run = await prisma.$transaction(
      async (tx) => {
        await tx.$queryRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${plan} FOR UPDATE`;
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
  /** Another write of this workout, which ends only after `step`. */
  const overtake = (id: string, step: () => Promise<unknown>) =>
    prisma.$transaction(
      async (tx) => {
        await tx.workoutPlan.update({ where: { id }, data: { updated_at: new Date() } });
        await step();
      },
      { timeout: 30_000 },
    );

  const draftOf = (capability: string, payload: Prisma.JsonObject) =>
    prisma.aiActionDraft.create({
      data: { capability, requester_id: KIM, tenant_coach_id: KIM, payload },
    });
  /** Roman's change of this workout, waiting for Kim's Apply. */
  const change = async (plan: string, op: Prisma.JsonObject, behind = 0) => {
    const { revision_index } = await prisma.workoutPlanRevision.findFirstOrThrow({
      where: { workout_plan_id: plan },
      orderBy: { revision_index: 'desc' },
    });
    const capability = 'draft.edit_workout_plan';
    const base = { target_plan_id: plan, base_revision_index: revision_index - behind };
    return draftOf(capability, { capability, ...base, diff: [op] });
  };
  const NEW_NAME = { kind: 'plan_meta', name: 'From the draft' };
  const draftNow = (id: string) => prisma.aiActionDraft.findUniqueOrThrow({ where: { id } });
  const told = (target_id: string) => prisma.auditLog.count({ where: { target_id } });

  beforeAll(async () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    process.env.FEATURE_MWB_AI_LIVE_CREATE = 'true';
    for (const id of [KIM, LEE, MAYA, ANN]) {
      const client = [MAYA, ANN].includes(id);
      const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
      const role = client ? ('student' as const) : ('coach' as const);
      await prisma.user.create({ data: { ...own, role, coach_id: client ? KIM : null } });
    }
    const pass = { canActivate: () => true };
    const login = (ctx: ExecutionContext) => {
      ctx.switchToHttp().getRequest().user = { id: who, role: 'coach' };
      return true;
    };
    const module = await Test.createTestingModule({
      controllers: [WorkoutBuilderController, ProgramLibraryController, AiGatewayController],
      providers: [
        { provide: WorkoutBuilderService, useValue: builder },
        { provide: ProgramLibraryService, useValue: library },
        { provide: AiApprovalService, useValue: approvals },
        { provide: AiGatewayService, useValue: {} },
        { provide: PrivateContextService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: login })
      .overrideGuard(RomanRequiresCoachGuard)
      .useValue(pass)
      .overrideGuard(ClientEntitlementGuard)
      .useValue(pass)
      .compile();
    app = module.createNestApplication({ logger: false });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
  });

  /** Each Save that said 200 is a version of its own, each other one left no trace, and the head is what the client sees. */
  const holds = async (plan: string, before: number, answers: { weight: number; a: Answer }[]) => {
    const now = await all(plan);
    const byIndex = [...now.revisions].sort((a, b) => a.revision_index - b.revision_index);
    const wrote = byIndex.slice(before).map((r) => (r.exercises_json as { weight_lbs: number }[])[0].weight_lbs);
    const said = answers.filter(({ a }) => a.status === 200).map(({ weight }) => weight);
    expect([...wrote].sort()).toEqual([...said].sort());
    const head = byIndex[byIndex.length - 1];
    expect(now.head_revision_id).toBe(head.id);
    expect(now.exercises.filter((e) => !e.archived_at).map((e) => e.weight_lbs)).toEqual(
      (head.exercises_json as { weight_lbs: number }[]).map((e) => e.weight_lbs),
    );
    expect(now.version).toBe(byIndex.length);
    return wrote;
  };

  it('LS-A eight workouts of one coach saved in the same instant, 40 rounds: never a 500', async () => {
    const plans = await Promise.all(Array.from({ length: 8 }, () => workout()));
    tries.length = 0;
    const said: string[] = [];
    let lost = 0;
    for (let round = 1; round <= 40; round += 1) {
      const answers = await Promise.all(plans.map((p, i) => saveOf(p, round * 10 + i, 8)));
      for (const [i, a] of answers.entries()) {
        said.push(`${a.status} ${a.message ?? ''}`);
        const live = await weights(plans[i]);
        if (a.status === 200 && live[0] !== round * 10 + i) lost += 1;
        if (a.status !== 200 && live[0] === round * 10 + i) lost += 1;
      }
    }
    out('A answers', tally(said));
    out('A tries', { saves: said.length, tries: tries.length, errors: tally(tries.flatMap((t) => (t.error ? [t.error] : []))) });
    expect(lost).toBe(0);
    expect(said.filter((s) => s.startsWith('5'))).toEqual([]);
  });

  it('LS-B four Saves and a new name on one workout within a few ms, 25 rounds: each 200 is one version, each 409 none, no name lost, two tries at most', async () => {
    const said: string[] = [];
    let most = 0;
    for (let round = 1; round <= 25; round += 1) {
      const plan = await workout();
      const before = (await all(plan)).revisions.length;
      tries.length = 0;
      const saves = [1, 2, 3, 4].map(async (n) => {
        await wait(Math.random() * 6);
        const weight = round * 10 + n;
        return { weight, a: await saveOf(plan, weight, 3) };
      });
      const renamed = wait(Math.random() * 6).then(() => patch(plan, { name: `Name ${round}` }));
      const answers = await Promise.all(saves);
      const name = await renamed;
      await holds(plan, before, answers);
      expect(name.status).toBe(200);
      expect((await all(plan)).name).toBe(`Name ${round}`);
      said.push(...answers.map(({ a }) => `${a.status} ${a.message ?? ''}`));
      most = Math.max(most, tries.length);
    }
    out('B answers', { ...tally(said), most_tries_for_four_saves: most });
    expect(said.filter((s) => s.startsWith('5'))).toEqual([]);
    expect(most).toBeLessThanOrEqual(8);
  });

  it('LS-C a cleared day, a new name and a second Save, both orders, six rounds each', async () => {
    const seen: string[] = [];
    for (const _ of ROUNDS) {
      const one = await program('own');
      const kept = await content(one.plan);
      const [cleared, late] = await inOrder(one.plan, () => clear(one.id, 1), () => save(one.plan));
      seen.push(`clear,save ${cleared.status},${late.status}`);
      expect(late).toMatchObject(GONE);
      expect(await content(one.plan)).toEqual(kept);

      const two = await program('own');
      const [first, after] = await inOrder(two.plan, () => save(two.plan), () => clear(two.id, 1));
      seen.push(`save,clear ${first.status},${after.status}`);
      expect(await weights(two.plan)).toEqual([222]);
      expect((await all(two.plan)).archived_at).not.toBeNull();

      const three = await workout();
      const [named, saved] = await inOrder(three, () => patch(three, { name: 'New' }), () => save(three));
      seen.push(`name,save ${named.status},${saved.status}`);
      expect([(await all(three)).name, await weights(three)]).toEqual(['New', [222]]);
      const four = await workout();
      const [saved4, named4] = await inOrder(four, () => save(four), () => patch(four, { name: 'New' }));
      seen.push(`save,name ${saved4.status},${named4.status}`);
      expect([(await all(four)).name, await weights(four)]).toEqual(['New', [222]]);

      const five = await workout();
      const n = (await all(five)).revisions.length;
      tries.length = 0;
      const [a, b] = await inOrder(five, () => saveOf(five, 1), () => saveOf(five, 2));
      seen.push(`save,save ${a.status},${b.status} tries ${tries.length}`);
      expect(await holds(five, n, [{ weight: 1, a }, { weight: 2, a: b }])).toEqual([1, 2]);
      // The second try begins after the first one is over: no lock is held between the two.
      const [x, y, z] = [...tries].sort((p, q) => p.start - q.start);
      expect(tries).toHaveLength(3);
      expect(z.start).toBeGreaterThanOrEqual(Math.max(x.error ? x.end : 0, y.error ? y.end : 0));
    }
    out('C', tally(seen));
  });

  it('LS-D an undo and a Save, and a copy and a Save, at random moments, 30 rounds each: never saved and gone, never a third try', async () => {
    const seen: string[] = [];
    let most = 0;
    for (let i = 0; i < 30; i += 1) {
      const made = await program('copied');
      const n = (await all(made.plan)).revisions.length;
      tries.length = 0;
      const [undone, saved] = await Promise.all([
        wait(Math.random() * 25).then(() => undo(made.id, made.version)),
        wait(Math.random() * 25).then(() => saveOf(made.plan, 222)),
      ]);
      most = Math.max(most, tries.length);
      await holds(made.plan, n, [{ weight: 222, a: saved }]);
      seen.push(`undo ${undone.status}, save ${saved.status}, gone ${(await all(made.plan)).archived_at !== null}`);
      const own = await program('own');
      const m = (await all(own.plan)).revisions.length;
      tries.length = 0;
      const [pressed, kept] = await Promise.all([
        wait(Math.random() * 25).then(() => copy(own.id)),
        wait(Math.random() * 25).then(() => saveOf(own.plan, 222)),
      ]);
      most = Math.max(most, tries.length);
      await holds(own.plan, m, [{ weight: 222, a: kept }]);
      seen.push(`copy ${pressed.status}, save ${kept.status}`);
    }
    out('D', { ...tally(seen), most_tries: most });
    expect(seen.filter((s) => / 5\d\d/.test(s))).toEqual([]);
    expect(seen.filter((s) => s.includes('undo 201, save 200'))).toEqual([]);
    expect(most).toBeLessThanOrEqual(2);
  });

  it('LS-E an undo whose program, version and coach do not belong together changes nothing', async () => {
    const one = await program('copied');
    const two = await program('own');
    await patch(two.plan, { name: 'Own push B' });
    const state = async () => [await all(one.plan), await all(two.plan)];
    const before = await state();
    const nobody = randomUUID();
    const seen: Record<string, unknown> = {};
    const put = (k: string, a: Answer) => (seen[k] = `${a.status} ${a.code ?? a.message ?? ''}`);
    put('version of another program', await undo(two.id, one.version));
    put('a version that is not the newest', await undo(one.id, one.version - 1));
    put('a version still to come', await undo(one.id, one.version + 1));
    put('a program that is not there', await undo(nobody, one.version));
    put('a workout id as the program', await undo(one.plan, one.version));
    who = LEE;
    try {
      put('another coach', await undo(one.id, one.version));
      put('another coach saves', await save(one.plan));
      put('another coach gives', await give(one.plan, MAYA));
      put('another coach empty patch', await patch(one.plan, {}));
      put('another coach names', await patch(one.plan, { name: 'Mine' }));
    } finally {
      who = KIM;
    }
    expect(await state()).toEqual(before);
    put('its own', await undo(one.id, one.version));
    put('its own, a second time', await undo(one.id, one.version));
    out('E', seen);
  });

  it('LS-F an empty PATCH on a workout of another coach, live or taken out, and on one that is not there', async () => {
    const theirs = await prisma.workoutPlan.create({ data: { coach_id: LEE, name: 'Secret of Lee', type: 'strength' } });
    const answers = [await patch(theirs.id, {}), await patch(theirs.id, { name: 'x' })];
    await archive(theirs.id);
    const row = await prisma.workoutPlan.findUnique({ where: { id: theirs.id } });
    answers.push(await patch(theirs.id, {}), await patch(randomUUID(), {}));
    out('F', answers.map((a) => [a.status, a.message, JSON.stringify(a.body).includes('Secret')]));
    expect(await prisma.workoutPlan.findUnique({ where: { id: theirs.id } })).toEqual(row);
    const mine = await workout();
    await patch(mine, { duration_estimate_minutes: 30 });
    const same = await patch(mine, {});
    const none = await patch(mine, { duration_estimate_minutes: null });
    out('F2', [same.status, same.body.duration_estimate_minutes, none.status, none.body.duration_estimate_minutes ?? null, none.message]);
  });

  it('LS-G KNOWN: an approval right behind an undo, a new name, a Save, and the next press', async () => {
    const seen: Record<string, unknown> = {};
    const twice = async (k: string, plan: string, first: () => Promise<Answer>) => {
      const draft = await change(plan, NEW_NAME);
      const [f, one] = await inOrder(plan, first, () => approve(draft.id));
      const two = await approve(draft.id);
      seen[k] = [f.status, `${one.status} ${one.code ?? one.body.error ?? ''}`, `${two.status} ${two.code ?? two.body.error ?? ''}`, (await all(plan)).name];
    };
    const made = await program('copied');
    await twice('undo', made.plan, () => undo(made.id, made.version));
    const named = await workout();
    await twice('name', named, () => patch(named, { name: 'By hand' }));
    const saved = await workout();
    await twice('save', saved, () => save(saved));
    out('G', seen);
  });

  it('LS-H a whole program given in the second of an undo, and one workout given to several', async () => {
    const seen: Record<string, unknown> = {};
    const made = await program('copied');
    const [undone, whole] = await inOrder(
      made.plan,
      () => undo(made.id, made.version),
      () => send('POST', `workout-programs/${made.id}/assignments`, { client_id: MAYA, start_date: MONDAY }),
    );
    seen.program = [undone.status, whole.status, whole.message, 'given', await given(made.plan)];
    const again = await program('copied');
    const [undone2, several] = await inOrder(
      again.plan,
      () => undo(again.id, again.version),
      () => send('POST', `workout-plans/${again.plan}/assignments/several`, { client_ids: [MAYA, ANN], scheduled_for: MONDAY }),
    );
    seen.several = [undone2.status, several.status, several.body, 'given', await given(again.plan)];
    out('H', seen);
    expect(await given(again.plan)).toBe(0);
  });

  it('LS-I a change of Roman that landed in the same second as a Save of the older page', async () => {
    const plan = await workout();
    const add = { kind: 'add_exercise', client_ref: 'new-1', exercise_external_id: 'squat', sets: 4, reps_or_duration_seconds: 8 };
    const draft = await change(plan, add);
    tries.length = 0;
    const [applied, saved] = await inOrder(plan, () => approve(draft.id), () => save(plan));
    const live = await prisma.workoutPlanExercise.findMany({ where: { workout_plan_id: plan, archived_at: null } });
    out('I', { approval: [applied.status, applied.body.error], save: saved.status, tries: tries.length, live: live.map((e) => e.exercise_external_id), versions: (await all(plan)).revisions.length });
  });

  it('LS-J under row security, as the coach: Save against undo, and a Save of another coach', async () => {
    const claims = (id: string) => JSON.stringify({ sub: id, role: 'authenticated' });
    const as = (id: string) =>
      new PrismaService({
        datasources: { db: { url: `${url}&options=${encodeURIComponent(`-c role=authenticated -c app.current_user_id=${id} -c app.current_user_role=coach -c request.jwt.claims=${claims(id)}`)}` } },
      });
    const mine = as(KIM);
    const theirs = as(LEE);
    const seen: string[] = [];
    try {
      const [{ role, bypass }] = await mine.$queryRaw<{ role: string; bypass: boolean }[]>`
        SELECT current_user::text AS role, (SELECT rolbypassrls OR rolsuper FROM pg_roles WHERE rolname = current_user) AS bypass`;
      seen.push(`role ${role} bypass ${bypass}`);
      const text = (e: unknown) => {
        const err = e as { status?: number; name: string; message: string };
        return `${err.status ?? 'raw'} ${err.name}: ${err.message.replace(/\s+/g, ' ').slice(-110)}`;
      };
      const saveAs = (db: PrismaService, id: string, plan: string) =>
        new WorkoutBuilderService(db, undefined, new SubCoachScopeService(db)).setExercises(id, plan, [HEAVY]).then(() => '200', text);
      const alone = await workout();
      seen.push(`alone ${await saveAs(mine, KIM, alone)} ${JSON.stringify(await weights(alone))}`);
      seen.push(`other coach ${await saveAs(theirs, LEE, alone)}`);
      for (const _ of ROUNDS) {
        const made = await program('copied');
        const before = await content(made.plan);
        const [undone, saved] = await inOrder(
          made.plan,
          () => undo(made.id, made.version),
          () => saveAs(mine, KIM, made.plan).then((s) => ({ status: Number(s.slice(0, 3)), body: { s } })),
        );
        seen.push(`undo,save ${undone.status},${saved.body.s}`);
        expect(await content(made.plan)).toEqual(before);
        const free = await workout();
        const [, second] = await inOrder(
          free,
          () => patch(free, { name: 'New' }),
          () => saveAs(mine, KIM, free).then((s) => ({ status: Number(s.slice(0, 3)), body: { s } })),
        );
        seen.push(`name,save ${second.body.s} ${JSON.stringify(await weights(free))}`);
      }
    } finally {
      out('J', tally(seen));
      await mine.$disconnect();
      await theirs.$disconnect();
    }
  });
});
