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

(DB_URL ? describe : describe.skip)('WORKOUT-GONE: a workout that was taken out', () => {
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

  it('point 1: a change with nothing in it answers the live workout as it is, and 404 on one that was taken out', async () => {
    const plan = await workout();
    const before = await all(plan);
    const same = await patch(plan, {});
    expect(same.status).toBe(200);
    expect(same.body).toEqual(JSON.parse(JSON.stringify(await builder.getPlan(KIM, plan))));
    expect(same.body.exercises).toHaveLength(1);
    expect(await all(plan)).toEqual(before);
    expect((await patch(plan, { name: 'Legs B' })).body.name).toBe('Legs B');
    await archive(plan);
    expect(await patch(plan, {})).toMatchObject(GONE);
    expect(await patch(plan, { name: 'Too late' })).toMatchObject(GONE);
  });

  it('point 2: an explicit Save behind an undo in the same second is refused as gone, six times', async () => {
    for (const _ of ROUNDS) {
      const { id, version, plan } = await program('copied');
      const before = await content(plan);
      const [undone, saved] = await inOrder(
        plan,
        () => undo(id, version),
        () => save(plan),
      );
      expect(undone.status).toBe(201);
      expect(saved).toMatchObject(GONE);
      expect(await content(plan)).toEqual(before);
    }
  });

  it('point 2: an explicit Save behind a copy with "replace" in the same second is refused as gone, and goes in after the undo, six times', async () => {
    for (const _ of ROUNDS) {
      const { id, plan } = await program('own');
      const before = await content(plan);
      const [pressed, saved] = await inOrder(
        plan,
        () => copy(id),
        () => save(plan),
      );
      expect(pressed.status).toBe(201);
      expect(saved).toMatchObject(GONE);
      expect((await undo(id, pressed.body.copy.version)).status).toBe(201);
      expect(await content(plan)).toEqual(before);
      expect((await save(plan)).status).toBe(200);
      expect(await weights(plan)).toEqual([222]);
    }
  });

  it('point 2: an explicit Save behind the undo that brings its workout back is saved, six times', async () => {
    for (const _ of ROUNDS) {
      const { id, plan } = await program('own');
      const { version } = (await copy(id)).body.copy;
      const [undone, saved] = await inOrder(
        plan,
        () => undo(id, version),
        () => save(plan),
      );
      expect([undone.status, saved.status]).toEqual([201, 200]);
      expect(await at(id, 1)).toBe(plan);
      expect(await weights(plan)).toEqual([222]);
    }
  });

  it('point 2: an explicit Save that comes first stands, with an undo and with a copy, six times each', async () => {
    for (const _ of ROUNDS) {
      const made = await program('copied');
      const [saved, undone] = await inOrder(
        made.plan,
        () => save(made.plan),
        () => undo(made.id, made.version),
      );
      expect(saved.status).toBe(200);
      expect(undone).toMatchObject(UNDO_GONE);
      expect(await weights(await at(made.id, 1))).toEqual([222]);
      const own = await program('own');
      const [kept, pressed] = await inOrder(
        own.plan,
        () => save(own.plan),
        () => copy(own.id),
      );
      expect([kept.status, pressed.status]).toEqual([200, 201]);
      expect((await undo(own.id, pressed.body.copy.version)).status).toBe(201);
      expect(await at(own.id, 1)).toBe(own.plan);
      expect(await weights(own.plan)).toEqual([222]);
    }
  });

  it('point 2: an explicit Save and an undo, or a copy, sent at once end in one of these ways and never in a 500, six times each', async () => {
    for (const _ of ROUNDS) {
      const made = await program('copied');
      const [undone, saved] = await Promise.all([undo(made.id, made.version), save(made.plan)]);
      expect([
        [201, 404],
        [409, 200],
      ]).toContainEqual([undone.status, saved.status]);
      const own = await program('own');
      const [pressed, kept] = await Promise.all([copy(own.id), save(own.plan)]);
      expect(pressed.status).toBe(201);
      expect([200, 404]).toContain(kept.status);
      expect(await weights(own.plan)).toEqual([kept.status === 200 ? 222 : null]);
    }
  });

  it('point 2: an explicit Save that is overtaken twice answers 409 with the sentence of the autosave, and the same press goes in afterwards, six times', async () => {
    for (const _ of ROUNDS) {
      const plan = await workout();
      const before = await content(plan);
      const key = randomUUID();
      const run = await prisma.$transaction(
        async (tx) => {
          await tx.workoutPlan.update({ where: { id: plan }, data: { updated_at: new Date() } });
          const saved = save(plan, key);
          await waiting(1);
          // Has its turn before the second try of the save, and ends once that one waits for it.
          const second = overtake(plan, () => waiting(1)).catch((e: Error) => e.message);
          await waiting(2);
          return { saved, second };
        },
        { timeout: 30_000 },
      );
      expect(await run.saved).toMatchObject({ status: 409, message: 'autosave_conflict_retry' });
      expect(await run.second).toBeUndefined();
      expect(await content(plan)).toEqual(before);
      expect((await save(plan, key)).status).toBe(200);
      expect(await weights(plan)).toEqual([222]);
    }
  });

  it("point 3: Roman's change of a workout that was taken out is refused with its own code, writes nothing, and can be applied once the workout is back", async () => {
    const { id, plan } = await program('own');
    const draft = await change(plan, NEW_NAME);
    const { version } = (await copy(id)).body.copy;
    const before = await all(plan);
    expect(await approve(draft.id)).toMatchObject(DRAFT_GONE);
    expect(await approve(draft.id)).toMatchObject(DRAFT_GONE);
    expect(await draftNow(draft.id)).toEqual(draft);
    expect(await all(plan)).toEqual(before);
    expect(await told(draft.id)).toBe(0);
    expect((await undo(id, version)).status).toBe(201);
    expect((await approve(draft.id)).status).toBe(200);
    expect((await all(plan)).name).toBe('From the draft');
  });

  it('point 3: other failures of an approval keep their answer', async () => {
    const plan = await workout();
    const broken = await change(plan, { kind: 'remove_exercise', client_ref: 'nobody' });
    const failed = await approve(broken.id);
    expect([failed.status, failed.body.error]).toEqual([500, 'AI_MATERIALISATION_FAILED']);
    expect(await told(broken.id)).toBe(1);
    const old = await approve((await change(plan, NEW_NAME, 1)).id);
    expect([old.status, old.body.error]).toEqual([409, 'gateway_concurrent_edit_retry']);
  });

  it.each(['another program of Kim', "another coach's row in this program"])(
    'point 4: an undo never touches a workout of %s, named in the history by mistake',
    async (whose) => {
      const elsewhere = (await program('own')).id;
      const row = (program_id: string, day_index: number, archived_at: Date | null) => {
        const clock = new Date();
        const place = whose.startsWith('another coach')
          ? { coach_id: LEE, program_id }
          : { coach_id: KIM, program_id: elsewhere };
        const own = { name: 'Not of this copy', type: 'strength' as const, archived_at };
        const clocks = { created_at: clock, updated_at: clock };
        return prisma.workoutPlan.create({
          data: { ...own, ...place, ...clocks, week_index: 1, day_index },
        });
      };
      /** The history says that the copy made, or took out, this workout too. */
      const named = async (program_id: string, list: 'made' | 'replaced', plan: string) => {
        const { id, structure_json } = await prisma.workoutProgramRevision.findFirstOrThrow({
          where: { program_id },
          orderBy: { revision_index: 'desc' },
        });
        const kept = structure_json as { copy: Record<'made' | 'replaced', string[]> };
        kept.copy[list].push(plan);
        await prisma.workoutProgramRevision.update({
          where: { id },
          data: { structure_json: kept },
        });
      };

      const one = await program('own');
      const first = (await copy(one.id)).body.copy.version;
      const out = await row(one.id, 5, new Date());
      await named(one.id, 'replaced', out.id);
      expect((await undo(one.id, first)).status).toBe(201);
      expect(await prisma.workoutPlan.findUnique({ where: { id: out.id } })).toEqual(out);
      expect(await at(one.id, 1)).toBe(one.plan);

      const two = await program('copied');
      const live = await row(two.id, 5, null);
      await named(two.id, 'made', live.id);
      expect(await undo(two.id, two.version)).toMatchObject(UNDO_GONE);
      expect(await prisma.workoutPlan.findUnique({ where: { id: live.id } })).toEqual(live);
      expect(await at(two.id, 1)).toBe(two.plan);
    },
  );

  it('point 5: a workout that was taken out is not given to one client, with the answer that several get; who has it keeps it', async () => {
    const plan = await workout();
    const key = randomUUID();
    const first = await give(plan, MAYA, key);
    expect(first.status).toBe(201);
    const has = async () =>
      (await builder.listMyAssignments(MAYA)).items.map((a) => {
        const { id, exercises } = a as { id: string; exercises: unknown };
        return { id, exercises };
      });
    const before = await has();
    expect(before).toMatchObject([{ id: first.body.id, exercises: [ROW] }]);
    await send('DELETE', `workout-plans/${plan}`, {});
    const to = { client_ids: [ANN], scheduled_for: MONDAY };
    const several = await send('POST', `workout-plans/${plan}/assignments/several`, to);
    const one = await give(plan, ANN);
    expect(one).toMatchObject(GONE);
    expect([one.status, one.code, one.message]).toEqual([
      several.status,
      several.code,
      several.message,
    ]);
    expect(await given(plan)).toBe(1);
    expect(await has()).toEqual(before);
    // The press whose answer was lost: Maya has it, so the coach reads that and no refusal.
    expect(await give(plan, MAYA, key)).toEqual(first);
    const done = await builder.completeAssignment(MAYA, first.body.id, {
      idempotency_key: randomUUID(),
    });
    expect(done?.completed_at).toBeInstanceOf(Date);
  });

  it.each(['by the coach', 'by a draft that the coach approves'])(
    'point 5: a workout given %s in the second of the undo that takes it out reaches nobody, six times',
    async (how) => {
      for (const _ of ROUNDS) {
        const { id, version, plan } = await program('copied');
        const payload = { workoutPlanId: plan, clientId: MAYA, scheduledFor: MONDAY };
        const draft = await draftOf('draft.assign_workout', payload);
        const [undone, one] = await inOrder(
          plan,
          () => undo(id, version),
          () => (how === 'by the coach' ? give(plan, MAYA) : approve(draft.id)),
        );
        expect(undone.status).toBe(201);
        expect(one).toMatchObject(how === 'by the coach' ? GONE : DRAFT_GONE);
        expect(await given(plan)).toBe(0);
      }
    },
  );

  it('point 5: a draft that gives it to one client is refused too, writes nothing, and one that gave it before is not refused', async () => {
    const plan = await workout();
    const payload = { workoutPlanId: plan, clientId: MAYA, scheduledFor: MONDAY };
    const before = await draftOf('draft.assign_workout', payload);
    const { ref } = await assign.materialize(before);
    const late = await draftOf('draft.assign_workout', { ...payload, clientId: ANN });
    await archive(plan);
    expect(await approve(late.id)).toMatchObject(DRAFT_GONE);
    expect(await draftNow(late.id)).toEqual(late);
    expect([await given(plan), await told(late.id)]).toEqual([1, 0]);
    expect(await assign.materialize(before)).toEqual({ status: 'already_materialised', ref });
  });

  it('point 6: a package that was sold still brings its workout after the coach took it out of the list', async () => {
    const plan = await workout();
    await archive(plan);
    const resolver = new WorkoutAssetResolver(builder, new ResolverSubCoachScope(scope), delivery);
    const sold = { clientId: MAYA, coachId: KIM, assetId: plan, scheduledDropId: randomUUID() };
    const { materialisedRef } = await resolver.materialise(sold);
    const day = await prisma.clientWorkoutAssignment.findUniqueOrThrow({
      where: { id: materialisedRef },
      include: { snapshot: true },
    });
    expect(day).toMatchObject({ workout_plan_id: plan, client_id: MAYA });
    expect(day.snapshot?.exercises_json).toMatchObject([ROW]);
  });
});
