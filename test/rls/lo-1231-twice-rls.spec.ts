/**
 * LO probe (throwaway, growth-project-mobile#1231): "It never goes out twice" and "Nothing is applied twice", on the replayed
 * migration chain with the real approval service, materialisers and messaging. Fictional people.
 */
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { PrismaService } from '../../src/prisma.service';
import { AiApprovalService } from '../../src/ai/gateway/ai-approval.service';
import { CapabilityMaterializerRegistry } from '../../src/ai/gateway/materialisers/capability-materialiser.registry';
import { CoachMessageMaterializer } from '../../src/ai/gateway/materialisers/coach-message.materialiser';
import { EditWorkoutPlanMaterializer } from '../../src/ai/gateway/materialisers/edit-workout-plan.materialiser';
import { ROMAN_MESSAGE_SOURCE, CHECK_IN_SOURCE } from '../../src/ai/gateway/roman-message-draft';
import { checkInSent } from '../../src/ai/gateway/private-context.service';
import { ConsentScope } from '../../src/consent/consent.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { computeLockToken } from '../../src/workout-builder/lock-token.helper';
import { WorkoutBuilderAutosaveService } from '../../src/workout-builder/workout-builder-autosave.service';
import { WorkoutType } from '../../src/workout-builder/workout-builder.dto';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo-1231: CI=true but no TEST_DATABASE_URL; refusing to skip.');
jest.setTimeout(240_000);

(DB_URL ? describe : describe.skip)('LO-1231: twice', () => {
  // The runner's URL has a pool of one connection, on which nothing can overlap: here each of two servers has ten.
  const wide = DB_URL.replace(/connection_limit=\d+/, 'connection_limit=10');
  const prisma = new PrismaService({ datasources: { db: { url: wide } } });
  const second = new PrismaService({ datasources: { db: { url: wide } } });
  const holder = new PrismaService({ datasources: { db: { url: wide } } });
  const quiet = async () => undefined;
  const scope = new SubCoachScopeService(prisma);
  const serverOn = (db: PrismaService) => {
    const messaging = new MessagingService(db, stub({ pingChat: quiet }), stub({ capture: quiet }), stub({ emit: quiet }), stub({ emit: quiet }), stub({ write: quiet }), stub({ invalidateForUser: quiet }));
    return new AiApprovalService(db, stub({ write: quiet }), new CapabilityMaterializerRegistry([
      new CoachMessageMaterializer(db, messaging), new EditWorkoutPlanMaterializer(db, new SubCoachScopeService(db), stub({ capture: () => undefined }))]),
      stub({ grantedScopesByClient: async (_c: string, ids: string[]) => new Map(ids.map((id) => [id, new Set([ConsentScope.FITNESS_HABITS_PROGRESS])])) }));
  };
  const servers = [serverOn(prisma), serverOn(second)];
  let turn = 0;
  const builder = new WorkoutBuilderService(prisma, undefined, scope);
  const autosave = new WorkoutBuilderAutosaveService(prisma, builder, stub({ capture: () => undefined, createNotification: async () => ({}) }), scope);
  const [K, A] = [randomUUID(), randomUUID()];
  const decide = (draftId: string, decision: 'approved' | 'rejected' = 'approved', more: object = {}) =>
    servers[(turn += 1) % 2].decide({ draftId, decider: { id: K, role: 'coach' }, decision, ...more } as Parameters<AiApprovalService['decide']>[0]);
  /** What the phone would read: the status and the name of the answer. */
  const said = (r: PromiseSettledResult<unknown>) => {
    if (r.status === 'fulfilled') return '200';
    if (!(r.reason instanceof HttpException)) return `500 ${String(r.reason).slice(0, 60)}`;
    const body = r.reason.getResponse() as { error?: string; message?: string };
    return `${r.reason.getStatus()} ${body.message ?? body.error}`;
  };
  const letter = (text = 'Proud of you.', extra: object[] = []) => prisma.aiActionDraft.create({ data: {
    capability: 'draft.coach_message', requester_id: K, tenant_coach_id: K, subject_user_id: A, rationale: text,
    payload: { clientId: A, body: text }, provenance: [{ source: ROMAN_MESSAGE_SOURCE, count: 1 }, ...extra] } });
  const sent = (id: string) => prisma.coachMessage.count({ where: { ai_draft_id: id } });
  const all = () => prisma.coachMessage.count({ where: { client_id: A } });
  const head = async (id: string) => {
    const plan = await prisma.workoutPlan.findUniqueOrThrow({ where: { id } });
    const at = await prisma.workoutPlanRevision.findUniqueOrThrow({ where: { id: plan.head_revision_id ?? '' } });
    return { at, index: at.revision_index, token: computeLockToken(id, plan.version, at.id) };
  };
  const workout = async () => {
    const { id } = await builder.createPlan(K, { name: 'Lower A', type: WorkoutType.strength, duration_estimate_minutes: 45 });
    const h = await head(id);
    await autosave.applyAutosave(id, { userId: K }, { base_revision_index: h.index, lock_token: h.token, cause: 'autosave', ops: [
      { op: 'upsert_exercise', payload: { exercise_external_id: 'seed:legs-001', order: 1, sets: 3, reps_or_duration_seconds: 5 } }] } as never);
    return id;
  };
  const change = async (plan: string) => {
    const h = await head(plan);
    const capability = 'draft.edit_workout_plan';
    const diff = [{ kind: 'add_exercise', exercise_external_id: 'plank', sets: 3, reps_or_duration_seconds: 30, client_ref: randomUUID() }];
    return prisma.aiActionDraft.create({ data: { capability, requester_id: K, tenant_coach_id: K, payload: { capability, target_plan_id: plan, base_revision_index: h.index, diff } } });
  };
  const applied = async (plan: string) => ({
    ai: await prisma.workoutPlanRevision.count({ where: { workout_plan_id: plan, cause: 'ai_apply' } }),
    planks: await prisma.workoutPlanExercise.count({ where: { workout_plan_id: plan, archived_at: null, exercise_external_id: 'plank' } }),
  });

  beforeAll(async () => {
    process.env.FEATURE_MWB_AUTOSAVE_UNDO = 'true';
    process.env.FEATURE_MWB_AI_LIVE_CREATE = 'true';
    process.env.MWB_AUTOSAVE_LOCK_TOKEN_SECRET = 'lo-1231-test-secret-0123456789';
    for (const [id, role, coach_id] of [[K, 'coach', null], [A, 'student', K]] as const) {
      await prisma.user.create({ data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Live person', role, coach_id } });
    }
  });
  afterAll(() => Promise.all([prisma, second, holder].map((c) => c.$disconnect())));
  /** Holds `lock` for as long as `during` takes. */
  const whileHeld = async (lock: string, during: () => Promise<void>) => {
    await holder.$transaction(async (tx) => { await tx.$executeRawUnsafe(lock); await during(); }, { timeout: 60_000, maxWait: 20_000 });
  };
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

  it('P0 two servers really overlap', async () => {
    const [a, b] = await Promise.all([prisma, second].map((c) => c.$queryRaw<{ pid: number; n: string }[]>`SELECT pg_backend_pid() AS pid, pg_sleep(0.2)::text AS n`));
    expect(a[0].pid).not.toBe(b[0].pid);
  });

  it('H1 the first Send is held in the middle of its insert; a second Send comes; then both end: one message', async () => {
    const d = await letter('Held.');
    let first!: Promise<PromiseSettledResult<unknown>[]>;
    let during: string[] = [];
    await whileHeld('LOCK TABLE "CoachMessage" IN SHARE MODE', async () => {
      first = Promise.allSettled([decide(d.id)]);
      await wait(400);
      during = (await Promise.allSettled([decide(d.id), decide(d.id, 'rejected')])).map(said);
    });
    const end = (await first).map(said);
    const then = (await Promise.allSettled([decide(d.id)])).map(said);
    console.log(`LOSEEN held message ${JSON.stringify({ during, end, then })}`);
    expect([await sent(d.id), then]).toEqual([1, ['403 Draft already approved']]);
  });

  it('H2 the first Apply is held in the middle of its transaction; a second Apply comes; then both end: applied once', async () => {
    const plan = await workout();
    const d = await change(plan);
    let first!: Promise<PromiseSettledResult<unknown>[]>;
    let next!: Promise<PromiseSettledResult<unknown>[]>;
    let no!: Promise<PromiseSettledResult<unknown>[]>;
    await whileHeld(`SELECT id FROM "WorkoutPlan" WHERE id = '${plan}' FOR NO KEY UPDATE`, async () => {
      first = Promise.allSettled([decide(d.id)]);
      await wait(400);
      next = Promise.allSettled([decide(d.id)]);
      await wait(400);
      no = Promise.allSettled([decide(d.id, 'rejected')]);
      await wait(400);
    });
    const end = [...(await first), ...(await next), ...(await no)].map(said);
    const then = (await Promise.allSettled([decide(d.id)])).map(said);
    console.log(`LOSEEN held workout ${JSON.stringify({ end, then })}`);
    expect([await applied(plan), then]).toEqual([{ ai: 1, planks: 1 }, ['403 Draft already approved']]);
  });


  it('M1 a message: Send, then Send again: one message, and the second answer is "Draft already approved"', async () => {
    const d = await letter();
    await decide(d.id);
    const again = await Promise.allSettled([decide(d.id)]);
    expect([again.map(said), await sent(d.id)]).toEqual([['403 Draft already approved'], 1]);
  });

  it('M2 a message: two and three Sends at one moment, 25 rounds: always one message', async () => {
    const seen = new Set<string>();
    const wrong: string[] = [];
    for (let i = 0; i < 25; i++) {
      const d = await letter(`Round ${i}.`);
      const got = (await Promise.allSettled(Array.from({ length: 2 + (i % 2) }, () => decide(d.id)))).map(said);
      got.forEach((g) => seen.add(g));
      const last = (await Promise.allSettled([decide(d.id)])).map(said)[0];
      if ((await sent(d.id)) !== 1 || last !== '403 Draft already approved') wrong.push(`${i}: ${got.join(' + ')} then ${last}, messages ${await sent(d.id)}`);
    }
    console.log(`LOSEEN message ${JSON.stringify([...seen])}`);
    expect(wrong).toEqual([]);
  });

  it('M3 a message that was stored while the server lost its own answer, or died before it wrote that down: never a second one', async () => {
    const out: unknown[] = [];
    for (const claimed of [new Date(), null]) {
      const d = await letter('Stored.');
      await prisma.coachMessage.create({ data: { coach_id: K, client_id: A, sender_id: K, body: 'Stored.', ai_draft_id: d.id } });
      await prisma.aiActionDraft.update({ where: { id: d.id }, data: { materialised_at: claimed } });
      const before = await all();
      const got = [];
      for (let i = 0; i < 2; i++) got.push(...(await Promise.allSettled([decide(d.id)])).map(said).map((g) => g.slice(0, 40)));
      out.push([await sent(d.id), (await all()) - before, got]);
    }
    console.log(`LOSEEN stored ${JSON.stringify(out)}`);
    expect(out.map((o) => (o as unknown[]).slice(0, 2))).toEqual([[1, 0], [1, 0]]);
  });

  it('M4 a check-in reply the coach edited: two Sends at one moment, then once more: one message with the coach\'s words', async () => {
    const wrong: string[] = [];
    for (let i = 0; i < 10; i++) {
      const checkIn = await prisma.checkIn.create({ data: { user_id: A, coach_id: K, date: new Date(Date.UTC(2026, 9, 1 + i)), notes: 'Fine.', mood: 3, soreness: 1 } as never });
      const d = await letter('Roman.', [{ source: CHECK_IN_SOURCE, ref: checkIn.id, hash: checkInSent(checkIn).hash, count: 1 }]);
      const got = (await Promise.allSettled([1, 2].map(() => decide(d.id, 'approved', { editedPayload: { body: 'My words.' } })))).map(said);
      const row = await prisma.coachMessage.findMany({ where: { ai_draft_id: d.id } });
      if (row.length !== 1 || row[0].body !== 'My words.') wrong.push(`${i}: ${got.join(' + ')} rows ${row.length} ${row[0]?.body}`);
    }
    expect(wrong).toEqual([]);
  });

  it('M5 Send and Not now at one moment: rejected means nothing went, sent means approved', async () => {
    const wrong: string[] = [];
    for (let i = 0; i < 20; i++) {
      const d = await letter(`Both ${i}.`);
      await Promise.allSettled([decide(d.id), decide(d.id, 'rejected')]);
      const { status } = await prisma.aiActionDraft.findUniqueOrThrow({ where: { id: d.id } });
      const n = await sent(d.id);
      if ((status === 'rejected' && n !== 0) || (status === 'approved' && n !== 1) || status === 'pending') wrong.push(`${status} with ${n}`);
    }
    expect(wrong).toEqual([]);
  });

  it('W1 a workout: Apply, then Apply again, then Discard: one version, one plank, "already approved" both times', async () => {
    const plan = await workout();
    const d = await change(plan);
    await decide(d.id, 'approved', { acceptedChangeIds: ['c0'] });
    const again = await Promise.allSettled([decide(d.id, 'approved', { acceptedChangeIds: ['c0'] })]);
    const no = await Promise.allSettled([decide(d.id, 'rejected')]);
    expect([[...again, ...no].map(said), await applied(plan)]).toEqual([['403 Draft already approved', '403 Draft already approved'], { ai: 1, planks: 1 }]);
  });

  it('W2 a workout: two and three Applies at one moment, 25 rounds: always applied once', async () => {
    const seen = new Set<string>();
    const wrong: string[] = [];
    for (let i = 0; i < 25; i++) {
      const plan = await workout();
      const d = await change(plan);
      const got = (await Promise.allSettled(Array.from({ length: 2 + (i % 2) }, () => decide(d.id, 'approved', { acceptedChangeIds: ['c0'] })))).map(said);
      got.forEach((g) => seen.add(g));
      const now = await applied(plan);
      const last = (await Promise.allSettled([decide(d.id, 'approved', { acceptedChangeIds: ['c0'] })])).map(said)[0];
      const after = await applied(plan);
      if (now.ai !== 1 || now.planks !== 1 || after.ai !== 1 || after.planks !== 1) wrong.push(`${i}: ${got.join(' + ')} then ${last}: ${JSON.stringify([now, after])}`);
      seen.add(`then ${last}`);
    }
    console.log(`LOSEEN workout ${JSON.stringify([...seen])}`);
    expect(wrong).toEqual([]);
  });

  it('W3 the server died after the workout was written: the next Apply changes nothing more', async () => {
    const out: unknown[] = [];
    for (const ref of [true, false]) {
      const plan = await workout();
      const d = await change(plan);
      await decide(d.id);
      await prisma.aiActionDraft.update({ where: { id: d.id }, data: { status: 'pending', decided_at: null, decided_by_id: null, ...(ref ? {} : { materialised_ref: null }) } });
      const got = (await Promise.allSettled([decide(d.id)])).map(said);
      out.push([ref, got[0], await applied(plan)]);
    }
    console.log(`LOSEEN died ${JSON.stringify(out)}`);
    expect(out.map((o) => (o as unknown[])[2])).toEqual([{ ai: 1, planks: 1 }, { ai: 1, planks: 1 }]);
  });
});
