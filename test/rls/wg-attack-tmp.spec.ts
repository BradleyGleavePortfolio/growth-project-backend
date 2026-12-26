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

(DB_URL ? describe : describe.skip)('ATTACK: a workout that was taken out', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const scope = new SubCoachScopeService(prisma);
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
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
      ctx.switchToHttp().getRequest().user = { id: KIM, role: 'coach' };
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


  const say = (what: string, ends: string[]) => {
    const n: Record<string, number> = {};
    for (const e of ends) n[e] = (n[e] ?? 0) + 1;
    process.stdout.write(`\nWGA> ${what}: ${JSON.stringify(n)}\n`);
  };
  const soon = <T,>(f: () => Promise<T>, most = 40) =>
    new Promise<T>((ok, no) => setTimeout(() => f().then(ok, no), Math.random() * most));
  const word = (a: Answer) => `${a.status}${a.status < 300 ? '' : ` ${a.code ?? a.message}`}`;
  const MANY = Array.from({ length: 60 });

  it('a: save and undo at random moments', async () => {
    const ends: string[] = [];
    for (const _ of MANY) {
      const p = await program('copied');
      const [u, s1] = await Promise.all([soon(() => undo(p.id, p.version)), soon(() => save(p.plan))]);
      const w = await weights(p.plan);
      ends.push(`undo ${word(u)} / save ${word(s1)} / weight ${w}`);
    }
    say('a save+undo', ends);
    expect(ends.join().includes('500')).toBe(false);
  }, 300_000);
  it('b: save, copy, rename, empty patch and give at random moments', async () => {
    const ends: string[] = [];
    for (const _ of MANY) {
      const p = await program('own');
      const [c, s1, r, e, g] = await Promise.all([
        soon(() => copy(p.id)), soon(() => save(p.plan)), soon(() => patch(p.plan, { name: 'New' })),
        soon(() => patch(p.plan, {})), soon(() => give(p.plan, ANN)),
      ]);
      const rows = await given(p.plan);
      if ((g.status === 201) !== (rows === 1)) ends.push('GIVE DOES NOT MATCH ROWS');
      ends.push(...[`copy ${word(c)}`, `save ${word(s1)}`, `rename ${word(r)}`, `empty ${word(e)}`, `give ${word(g)}`]);
      const row = await all(p.plan);
      const w = (await weights(p.plan))[0];
      if ((s1.status === 200) !== (w === 222)) ends.push(`SAVE ${word(s1)} BUT WEIGHT ${w}`);
      if ((r.status === 200) !== (row.name === 'New')) ends.push(`RENAME ${word(r)} BUT ${row.name}`);
    }
    say('b five at once', ends);
  }, 300_000);
  it('c: five saves of one workout at once', async () => {
    const ends: string[] = [];
    for (const _ of MANY.slice(0, 20)) {
      const plan = await workout();
      const got = await Promise.all(Array.from({ length: 5 }, () => soon(() => save(plan), 5)));
      ends.push(...got.map(word));
      const live = await weights(plan);
      const n = await prisma.workoutPlanRevision.count({ where: { workout_plan_id: plan } });
      if (live.length !== 1 || n !== 2 + got.filter((g) => g.status === 200).length) ends.push(`ROWS ${live.length} REVISIONS ${n}`);
    }
    say('c five saves', ends);
  }, 300_000);
  it("d: Roman's change and an undo in the same second, then once more", async () => {
    const ends: string[] = [];
    for (const _ of ROUNDS) {
      const p = await program('copied');
      const draft = await change(p.plan, NEW_NAME);
      const [u, a] = await inOrder(p.plan, () => undo(p.id, p.version), () => approve(draft.id));
      const again = await approve(draft.id);
      ends.push(`undo ${word(u)} / first ${word(a)} ${a.body.error} / second ${word(again)} / draft ${(await draftNow(draft.id)).status}`);
    }
    say('d approve+undo', ends);
  }, 300_000);
  it('e: the same key twice at once, and after the workout is gone', async () => {
    const ends: string[] = [];
    for (const _ of MANY.slice(0, 20)) {
      const p = await program('copied');
      const key = randomUUID();
      const [one, two] = await Promise.all([save(p.plan, key), save(p.plan, key)]);
      ends.push(`one ${word(one)} two ${word(two)}`);
      await archive(p.plan);
      ends.push(`same key after ${word(await save(p.plan, key))}`, `new key after ${word(await save(p.plan))}`);
    }
    say('e keys', ends);
  }, 300_000);
  it('f: a delete and a give at random moments', async () => {
    const ends: string[] = [];
    for (const _ of MANY) {
      const plan = await workout();
      const [d, g] = await Promise.all([soon(() => send('DELETE', `workout-plans/${plan}`, {}), 10), soon(() => give(plan, ANN), 10)]);
      const day = await prisma.clientWorkoutAssignment.findFirst({ where: { workout_plan_id: plan }, include: { snapshot: true } });
      ends.push(`delete ${word(d)} give ${word(g)} row ${day ? `yes, frozen ${(day.snapshot?.exercises_json as unknown[]).length}` : 'none'}`);
    }
    say('f delete+give', ends);
  }, 300_000);
});
