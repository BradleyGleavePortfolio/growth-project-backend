/** LO round 2 attacks on approve of 56 days, over a real database. All data is made up. */
import { randomUUID } from 'crypto';
import { type Prisma, PrismaClient } from '@prisma/client';
import type { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import { WorkoutProgramPrompt } from '../../src/ai/prompts/workout-program.prompt';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../../src/prisma.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const IDS = ['barbell-back-squat', 'dumbbell-row', 'lat-pulldown', 'leg-press', 'plank'];
const PROGRAM = WorkoutProgramPrompt.validate({
  summary: 'A block.', weeks: 8, days_per_week: 7, coach_notes: 'Go.',
  days: Array.from({ length: 56 }, (_, i) => ({
    week: Math.floor(i / 7) + 1, day: (i % 7) + 1, name: `Day ${(i % 7) + 1}`, type: 'strength', duration_estimate_minutes: 60,
    exercises: IDS.map((id, j) => ({ exercise_external_id: id, name: id, order: j + 1, sets: 4, reps_or_duration_seconds: 8, unit: 'reps', rest_seconds: 120, notes: 'Stay tall' })),
  })),
});
const note = (s: string) => process.stdout.write(`LO2 ${s}\n`);

(DB_URL ? describe : describe.skip)('LO round 2: approve of 56 days', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] });
  const other = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  let statements: string[] = [];
  beforeAll(() => {
    (db as unknown as { $on: (e: 'query', f: (q: { query: string }) => void) => void }).$on('query', (q) => statements.push(q.query));
  });
  afterEach(() => jest.restoreAllMocks());
  afterAll(async () => { await db.$disconnect(); await other.$disconnect(); });

  async function scene() {
    const prisma = cast<PrismaService>(db);
    const workouts = new WorkoutBuilderService(prisma);
    const svc = new CoachAIService(prisma, cast<CoachAIStateService>({ isReady: () => true }), cast<AnthropicAdapter>({}),
      cast<ClientContextService>({}), cast<MealPlansService>({}), workouts);
    const [coach, client] = [randomUUID(), randomUUID()];
    for (const [id, role, coach_id] of [[coach, 'coach', null], [client, 'student', coach]] as const)
      await other.user.create({ data: { id, supabase_id: randomUUID(), email: `${id}@example.test`, name: 'Made up', role, coach_id } });
    await other.userProfile.create({ data: { user_id: client } });
    const old = await other.workoutPlan.create({ data: { coach_id: coach, name: 'Old', type: 'strength', duration_estimate_minutes: 30 } });
    const today = await other.clientWorkoutAssignment.create({ data: { workout_plan_id: old.id, client_id: client, assigned_by_coach_id: coach, scheduled_for: new Date() } });
    const draft = await other.aIDraft.create({ data: { coachId: coach, clientId: client, type: 'WORKOUT_PROGRAM', status: 'DRAFT', inputContext: {},
      generatedPayload: cast<Prisma.InputJsonValue>(PROGRAM), modelUsed: 'test', promptVersion: WorkoutProgramPrompt.version, tokensIn: 0, tokensOut: 0, costCents: 0 } });
    const state = async () => ({
      draft: await other.aIDraft.findUniqueOrThrow({ where: { id: draft.id }, select: { status: true, approvedAsId: true } }),
      days: await other.clientWorkoutAssignment.count({ where: { client_id: client, id: { not: today.id } } }),
      copies: await other.clientWorkoutAssignmentSnapshot.count({ where: { assignment: { client_id: client } } }),
      plans: await other.workoutPlan.count({ where: { coach_id: coach, id: { not: old.id } } }),
      visiblePlans: await other.workoutPlan.count({ where: { coach_id: coach, id: { not: old.id }, archived_at: null } }),
    });
    return { workouts, svc, coach, client, old, today, draft, state };
  }

  it('counts the statements: all of approve, and those inside the calendar transaction', async () => {
    const s = await scene();
    let inside = 0;
    const write = s.workouts.writePlanAssignmentsInTx.bind(s.workouts);
    jest.spyOn(s.workouts, 'writePlanAssignmentsInTx').mockImplementation(async (...a) => {
      const from = statements.length;
      const rows = await write(...a);
      await new Promise((r) => setTimeout(r, 50));
      inside = statements.length - from;
      return rows;
    });
    statements = [];
    const from = Date.now();
    await s.svc.approveDraft(s.coach, s.draft.id);
    note(`approve ${Date.now() - from} ms, statements ${statements.length}, inside the calendar transaction ${inside}`);
    expect(await s.state()).toMatchObject({ days: 56, copies: 56 });
  }, 60_000);

  it.each(['a thrown error at day 30', 'the connection of the transaction is killed at day 30'])('%s: nothing on the calendar, the draft is free, and a second yes works', async (how) => {
    const s = await scene();
    const snap = s.workouts.writeAssignmentSnapshot.bind(s.workouts);
    let n = 0;
    const spy = jest.spyOn(s.workouts, 'writeAssignmentSnapshot').mockImplementation(async (tx, ...rest) => {
      n += 1;
      if (n === 30) {
        if (how.startsWith('a thrown')) throw new Error('made up fault');
        const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
        await other.$executeRaw`SELECT pg_terminate_backend(${pid}::int4)`;
      }
      return snap(tx, ...rest);
    });
    const err = await s.svc.approveDraft(s.coach, s.draft.id).then(() => null, (e: Error) => e);
    const after = await s.state();
    note(`${how}: ${err?.constructor.name} ${JSON.stringify(after)}`);
    expect(err).not.toBeNull();
    expect(after).toMatchObject({ draft: { status: 'DRAFT', approvedAsId: null }, days: 0, copies: 0 });
    spy.mockRestore();
    const again = await s.svc.approveDraft(s.coach, s.draft.id);
    const end = await s.state();
    note(`second yes: ${JSON.stringify(end)}`);
    expect(again).toMatchObject({ assigned_count: 56 });
    expect(end).toMatchObject({ days: 56, copies: 56 });
  }, 60_000);

  it('two yeses at once and one after: one calendar', async () => {
    const s = await scene();
    const both = await Promise.allSettled([s.svc.approveDraft(s.coach, s.draft.id), s.svc.approveDraft(s.coach, s.draft.id)]);
    note(`two at once: ${both.map((r) => (r.status === 'fulfilled' ? `ok ${(r.value as { assigned_count?: number }).assigned_count}` : `${r.reason?.status} ${r.reason?.message}`)).join(' | ')}`);
    const third = await s.svc.approveDraft(s.coach, s.draft.id);
    expect(third).toMatchObject({ status: 'APPROVED', assigned_count: 56 });
    expect(await s.state()).toMatchObject({ days: 56, copies: 56, plans: 56 });
  }, 60_000);

  it('while the calendar is written and not yet saved: what waits', async () => {
    const s = await scene();
    let release = () => {};
    const held = new Promise<void>((r) => { release = r; });
    let ready: (pid: number) => void = () => {};
    const written = new Promise<number>((r) => { ready = r; });
    const write = s.workouts.writePlanAssignmentsInTx.bind(s.workouts);
    jest.spyOn(s.workouts, 'writePlanAssignmentsInTx').mockImplementation(async (tx, ...rest) => {
      const rows = await write(tx, ...rest);
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      ready(pid);
      await held;
      return rows;
    });
    const approving = s.svc.approveDraft(s.coach, s.draft.id);
    const pid = await written;
    const locks = await other.$queryRaw<Array<{ rel: string; mode: string }>>`
      SELECT c.relname AS rel, l.mode FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = ${pid}::int4 AND c.relkind = 'r' ORDER BY 1, 2`;
    note(`table locks: ${locks.map((l) => `${l.rel}:${l.mode}`).join(' ')}`);
    const probe = async (name: string, run: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      const from = Date.now();
      const out = await other.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL lock_timeout = '700ms'`);
        await run(tx);
      }).then(() => 'goes', (e: Error) => (/lock timeout|55P03/.test(e.message) ? 'WAITS' : `ERROR ${e.message.slice(-160)}`));
      note(`probe ${name}: ${out} ${Date.now() - from} ms`);
      return [name, out] as const;
    };
    const results = Object.fromEntries([
      await probe('client starts and finishes the workout of today', async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${s.today.id} FOR UPDATE`;
        await tx.clientWorkoutAssignment.update({ where: { id: s.today.id }, data: { started_at: new Date(), completed_at: new Date() } });
      }),
      await probe('client saves the profile', async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "UserProfile" WHERE "user_id" = ${s.client} FOR UPDATE`;
        await tx.userProfile.update({ where: { user_id: s.client }, data: { height_cm: 180 } });
        await tx.user.update({ where: { id: s.client }, data: { name: 'New name' } });
      }),
      await probe('client logs a meal and a check of the row with FOR SHARE', async (tx) => {
        await tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${s.client} FOR SHARE`;
      }),
      await probe('coach gives another workout to the client', async (tx) => {
        await tx.clientWorkoutAssignment.create({ data: { workout_plan_id: s.old.id, client_id: s.client, assigned_by_coach_id: s.coach, scheduled_for: new Date() } });
      }),
      await probe('coach saves the own name', (tx) => tx.user.update({ where: { id: s.coach }, data: { name: 'Coach new' } })),
      await probe('client reads the calendar', (tx) => tx.clientWorkoutAssignment.findMany({ where: { client_id: s.client } })),
      await probe('account deletion takes the client row FOR UPDATE', (tx) => tx.$queryRaw`SELECT "id" FROM "User" WHERE "id" = ${s.client} FOR UPDATE`),
    ]);
    release();
    await approving;
    for (const [name, out] of Object.entries(results)) expect([name, out]).toEqual([name, name.startsWith('account deletion') ? 'WAITS' : 'goes']);
  }, 60_000);
});
