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

(DB_URL ? describe : describe.skip)('LO ATTACK: Kim with two phones, and an assistant', () => {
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
  const [KIM, LEE, MAYA, ANN, DAN]: string[] = Array.from({ length: 5 }, () => randomUUID());
  let app: INestApplication;

  type Answer = { status: number; code?: string; message?: string; body: Record<string, any> };
  let who = '';
  const send = async (method: string, path: string, body: object, key: string = randomUUID()) => {
    const headers = { 'x-who': who || KIM, 'content-type': 'application/json', 'idempotency-key': key };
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
    for (const id of [KIM, LEE, MAYA, ANN, DAN]) {
      const client = [MAYA, ANN].includes(id);
      const own = { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person' };
      const role = client ? ('student' as const) : ('coach' as const);
      await prisma.user.create({ data: { ...own, role, coach_id: client ? KIM : null } });
    }
    const pass = { canActivate: () => true };
    const login = (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      req.user = { id: req.headers['x-who'] ?? KIM, role: 'coach' };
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

  const CURED = process.env.LO_CURE === '1';
  const NOT_HERE = CURED ? 409 : 500;
  const rowWith = (weight: number) => ({ ...ROW, weight_lbs: weight });
  const saveW = (plan: string, weight: number) =>
    send('PUT', `workout-plans/${plan}/exercises`, { rows: [rowWith(weight)] });
  const several = (plan: string, client_ids: string[]) =>
    send('POST', `workout-plans/${plan}/assignments/several`, { client_ids, scheduled_for: MONDAY });
  const say = (what: string, value: unknown) =>
    process.stdout.write(`LO-TABLE ${what}: ${JSON.stringify(value)}\n`);
  const short = (a: Answer) => {
    const error = typeof a.body?.error === 'string' ? a.body.error : undefined;
    const results = (a.body?.results as { status: string; code?: string }[] | undefined)?.map(
      (r) => r.code ?? r.status,
    );
    return [a.status, a.code ?? error ?? results ?? (a.status > 299 ? a.message : 'ok')].join(' ');
  };
  const giveDraft = (plan: string, clientId = MAYA) =>
    draftOf('draft.assign_workout', { workoutPlanId: plan, clientId, scheduledFor: MONDAY });

  type Press = (plan: string) => Promise<{ go: () => Promise<Answer>; draft?: string }>;
  const PRESSES: Record<string, Press> = {
    'Save': async (p) => ({ go: () => saveW(p, 222) }),
    'new name': async (p) => ({ go: () => patch(p, { name: 'Typed' }) }),
    'give one': async (p) => ({ go: () => give(p, ANN) }),
    'give several': async (p) => ({ go: () => several(p, [ANN, MAYA]) }),
    'approve change': async (p) => {
      const d = await change(p, NEW_NAME);
      return { go: () => approve(d.id), draft: d.id };
    },
    'approve gift': async (p) => {
      const d = await giveDraft(p);
      return { go: () => approve(d.id), draft: d.id };
    },
  };

  describe.each(Object.keys(PRESSES))('%s', (name) => {
    it.each(['undo', 'copy'] as const)('behind a %s that takes the workout out', async (how) => {
      for (const _ of [1, 2, 3]) {
        const { id, version, plan } = await program(how === 'undo' ? 'copied' : 'own');
        const press = await PRESSES[name](plan);
        const before = await content(plan);
        const [took, one] = await inOrder(plan, () => (how === 'undo' ? undo(id, version) : copy(id)), press.go);
        const n = await given(plan);
        const now = await all(plan);
        say(`${name} behind ${how}`, { took: short(took), press: short(one), given: n, gone: !!now.archived_at });
        expect(took.status).toBe(201);
        expect(now.archived_at).toBeInstanceOf(Date);
        // Whatever the answer: nothing is written into it.
        expect(await content(plan)).toEqual(before);
        const expected = name === 'approve change' ? [NOT_HERE] : name === 'give several' ? [201, 404] : name.includes('gi') ? [404, 201] : [404];
        expect(expected).toContain(one.status);
        // A gift that says yes is there once, one that says no is not there.
        if (name === 'give one' || name === 'approve gift') expect(n).toBe(one.status < 300 ? 1 : 0);
        if (how === 'undo') expect(n).toBe(0);
        if (press.draft && one.status >= 300) {
          expect((await draftNow(press.draft)).status).toBe('pending');
          const again = await approve(press.draft);
          expect(again).toMatchObject(DRAFT_GONE);
          if (name === 'approve change') expect(await told(press.draft)).toBe(CURED ? 0 : 1);
          expect((await send('PATCH', `ai/gateway/drafts/${press.draft}`, { decision: 'rejected' })).status).toBe(200);
        }
      }
    });

    it.each(['undo', 'copy'] as const)('before a %s', async (how) => {
      for (const _ of [1, 2, 3]) {
        const { id, version, plan } = await program(how === 'undo' ? 'copied' : 'own');
        const press = await PRESSES[name](plan);
        const [one, took] = await inOrder(plan, press.go, () => (how === 'undo' ? undo(id, version) : copy(id)));
        const now = await all(plan);
        const n = await given(plan);
        say(`${name} before ${how}`, { press: short(one), took: short(took), given: n, gone: !!now.archived_at });
        expect(one.status).toBeLessThan(300);
        const gift = name.includes('gi');
        const said = (one.body.results as { status: string }[] | undefined)?.filter((r) => r.status === 'assigned').length;
        if (gift) expect(n).toBe(said ?? 1);
        if (gift) expect(n).toBeGreaterThan(0);
        if (how === 'undo' && !gift) {
          expect(took).toMatchObject(UNDO_GONE);
          expect(now.archived_at).toBeNull();
        } else expect(took.status).toBe(201);
        // Who was given it keeps it, with its frozen exercises.
        if (gift) {
          const rows = await prisma.clientWorkoutAssignment.findMany({ where: { workout_plan_id: plan }, include: { snapshot: true } });
          for (const r of rows) expect(r.snapshot?.exercises_json).toMatchObject([ROW]);
        }
        if (how === 'copy' && !gift) {
          // What was typed is not lost: the undo of the copy brings it back.
          expect((await undo(id, took.body.copy.version)).status).toBe(201);
          const back = await all(plan);
          expect(back.archived_at).toBeNull();
          expect(name === 'Save' ? await weights(plan) : back.name).toEqual(
            name === 'Save' ? [222] : name === 'new name' ? 'Typed' : 'From the draft',
          );
        }
      }
    });
  });

  it('a workout that is there again is never told to be gone, and the copy that was undone always is', async () => {
    const { id, plan } = await program('own');
    for (const _ of [1, 2, 3]) {
      const { version } = (await copy(id)).body.copy;
      const made = await at(id, 1);
      const draft = await change(plan, { kind: 'plan_meta', name: `Name ${version}` });
      for (const p of [saveW(plan, 1), patch(plan, {}), give(plan, ANN), approve(draft.id)]) expect((await p).status).toBe(404);
      expect((await undo(id, version)).status).toBe(201);
      const there = [await patch(plan, {}), await give(plan, ANN), await approve(draft.id), await saveW(plan, 111)];
      expect(there.map((a) => a.status)).toEqual([200, 201, 200, 200]);
      const out = [await patch(made, {}), await give(made, ANN), await saveW(made, 1)];
      for (const a of out) expect(a).toMatchObject(GONE);
    }
    expect(await given(plan)).toBe(3);
  });

  it('two phones save one workout in the same second: both answers are true, and the first one stands in the history', async () => {
    for (const _ of [1, 2, 3]) {
      const plan = await workout();
      const [one, two] = await inOrder(plan, () => saveW(plan, 111), () => saveW(plan, 222));
      const { revisions } = await all(plan);
      const kept = revisions
        .sort((a, b) => a.revision_index - b.revision_index)
        .map((r) => (r.exercises_json as { weight_lbs: number | null }[]).map((e) => e.weight_lbs));
      say('two Saves', { one: short(one), two: short(two), live: await weights(plan), kept });
      expect([one.status, two.status]).toEqual([200, 200]);
      expect(await weights(plan)).toEqual([222]);
      expect(kept.slice(-2)).toEqual([[111], [222]]);
    }
  });

  it('a Save behind an approval in the same second, and an approval behind a Save', async () => {
    for (const _ of [1, 2, 3]) {
      const a = await workout();
      const first = await change(a, NEW_NAME);
      const [ok, saved] = await inOrder(a, () => approve(first.id), () => saveW(a, 222));
      const b = await workout();
      const second = await change(b, NEW_NAME);
      const [kept, late] = await inOrder(b, () => saveW(b, 222), () => approve(second.id));
      say('Save and approval', { approve: short(ok), save: short(saved), name: (await all(a)).name, save2: short(kept), approve2: short(late), again: short(await approve(second.id)) });
      expect([ok.status, saved.status, kept.status, late.status]).toEqual([200, 200, 200, NOT_HERE]);
      expect((await all(a)).name).toBe('From the draft');
      expect(await weights(b)).toEqual([222]);
    }
  });

  it('an assistant: what each press on a workout of the head coach answers, live and gone', async () => {
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: KIM, sub_coach_id: DAN } });
    await prisma.subCoachAssignment.create({ data: { head_coach_id: KIM, sub_coach_id: DAN, client_id: ANN } });
    const { id, plan } = await program('own');
    const gift = await giveDraft(plan, ANN);
    const presses = async () => [
      short(await saveW(plan, 5)), short(await patch(plan, {})), short(await patch(plan, { name: 'Dan' })),
      short(await give(plan, ANN)), short(await approve(gift.id)),
    ];
    const before = await content(plan);
    who = DAN;
    const live = await presses();
    who = '';
    await copy(id);
    who = DAN;
    const gone = await presses();
    who = '';
    say('assistant', { live, gone });
    expect(await content(plan)).toEqual(before);
    expect(await given(plan)).toBe(0);
  });

  it('a whole program given to one client in the second of the undo', async () => {
    const { id, version, plan } = await program('copied');
    const [undone, got] = await inOrder(plan, () => undo(id, version), async () => {
      const res = await builder.assignProgramToClient(KIM, id, { client_id: ANN, start_date: MONDAY }, randomUUID()).then(
        (r) => ({ status: 201, body: { n: r.assignments.length } }), (e: Error) => ({ status: 500, message: e.message, body: {} }));
      return res as Answer;
    });
    say('whole program behind undo', { undone: short(undone), got, givenOfTheUndone: await given(plan) });
    expect(undone.status).toBe(201);
  });

  it('all presses at once with an undo, 25 rounds: every answer matches the rows, no 500 but the known one', async () => {
    const seen: Record<string, number> = {};
    for (let i = 0; i < 25; i += 1) {
      const { id, version, plan } = await program('copied');
      const draft = await change(plan, { kind: 'plan_meta', name: 'Roman' });
      const gift = await giveDraft(plan);
      const later = <T>(f: () => Promise<T>) => new Promise<T>((ok, no) => setTimeout(() => f().then(ok, no), Math.random() * 25));
      const [u, s, e, g, d, a] = await Promise.all([
        later(() => undo(id, version)), later(() => saveW(plan, 222)), later(() => patch(plan, {})),
        later(() => give(plan, ANN)), later(() => approve(gift.id)), later(() => approve(draft.id)),
      ]);
      const key = [u, s, e, g, d, a].map((x) => x.status).join('/');
      seen[key] = (seen[key] ?? 0) + 1;
      const now = await all(plan);
      expect(!!now.archived_at).toBe(u.status === 201);
      expect([200, 404, 409]).toContain(s.status);
      expect([200, 404]).toContain(e.status);
      expect([201, 404]).toContain(g.status);
      expect([200, 404]).toContain(d.status);
      expect([200, 404, 409, NOT_HERE]).toContain(a.status);
      expect(await given(plan)).toBe((g.status === 201 ? 1 : 0) + (d.status === 200 ? 1 : 0));
      if (s.status === 200) expect(await weights(plan)).toEqual([222]);
      if (s.status === 200 || a.status === 200) expect(u.status).toBe(409);
      if (u.status === 201) expect(now.revisions).toHaveLength(1);
    }
    say('all at once undo/save/empty/give/gift/change', seen);
  });
});
