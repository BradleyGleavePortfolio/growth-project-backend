/** LS-1411 round 2: attack on the approve of 56 days over a real database. All data is made up. */
import * as net from 'net';
import { randomUUID } from 'crypto';
import { type Prisma, PrismaClient } from '@prisma/client';
import type { AnthropicAdapter } from '../../src/ai/adapters/anthropic.adapter';
import { CoachAIService } from '../../src/ai/coach/coach-ai.service';
import type { CoachAIStateService } from '../../src/ai/coach/coach-ai-state.service';
import type { ClientContextService } from '../../src/ai/context/client-context.service';
import {
  PROGRAM_TRAINING_DAYS_MAX,
  WorkoutProgramPrompt,
} from '../../src/ai/prompts/workout-program.prompt';
import type { MealPlansService } from '../../src/meal-plans/meal-plans.service';
import type { PrismaService } from '../../src/prisma.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'ai-long-program-approve-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

const EXERCISES = [
  ['barbell-back-squat', 'Barbell Back Squat'],
  ['dumbbell-row', 'Dumbbell Row'],
  ['lat-pulldown', 'Lat Pulldown'],
  ['leg-press', 'Leg Press'],
  ['plank', 'Plank'],
] as const;
const PROGRAM = WorkoutProgramPrompt.validate({
  summary: 'A block that builds strength.',
  weeks: 8,
  days_per_week: 7,
  coach_notes: 'Add weight when every set is done.',
  days: Array.from({ length: 56 }, (_, i) => ({
    week: Math.floor(i / 7) + 1,
    day: (i % 7) + 1,
    name: `Day ${(i % 7) + 1}`,
    type: 'strength',
    duration_estimate_minutes: 60,
    exercises: EXERCISES.map(([exercise_external_id, name], j) => ({
      exercise_external_id,
      name,
      order: j + 1,
      sets: 4,
      reps_or_duration_seconds: 8,
      unit: 'reps',
      rest_seconds: 120,
      notes: 'Stay tall',
    })),
  })),
});


type Db = PrismaClient;
const say = (name: string, what: object) => process.stdout.write(`LS1411R2 ${name} ${JSON.stringify(what)}\n`);
const withPool = (raw: string, limit: number, port?: number, host?: string) => {
  const url = new URL(raw);
  url.search = `connection_limit=${limit}`;
  if (port) url.port = String(port);
  if (host) url.hostname = host;
  return url.toString();
};
/** A database that stands `rtt` milliseconds away: every byte waits half of it on each way. */
async function farAway(raw: string, rtt: number) {
  const at = new URL(raw);
  const sockets = new Set<net.Socket>();
  const server = net.createServer((near) => {
    const far = net.connect(Number(at.port || 5432), 'localhost');
    for (const [from, to] of [[near, far], [far, near]]) {
      sockets.add(from);
      from.setNoDelay(true);
      from.on('data', (bytes) => void setTimeout(() => to.writable && to.write(bytes), rtt / 2));
      from.on('error', () => to.destroy());
      from.on('close', () => to.destroy());
    }
  });
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('no port');
  return {
    port: address.port,
    close: () => {
      for (const s of sockets) s.destroy();
      return new Promise<void>((done) => server.close(() => done()));
    },
  };
}

(DB_URL ? describe : describe.skip)('LS-1411-r2: approve of 56 days', () => {
  const db: Db = new PrismaClient({ datasources: { db: { url: withPool(DB_URL || 'postgresql://localhost/x', 5) } } });
  const other: Db = new PrismaClient({ datasources: { db: { url: withPool(DB_URL || 'postgresql://localhost/x', 5) } } });
  afterEach(() => jest.restoreAllMocks());
  afterAll(() => Promise.all([db.$disconnect(), other.$disconnect()]));

  const server = (on: Db) => {
    const prisma = cast<PrismaService>(on);
    const workouts = new WorkoutBuilderService(prisma);
    const push = jest.spyOn(workouts, 'notifyProgramAssigned');
    const svc = new CoachAIService(
      prisma,
      cast<CoachAIStateService>({ isReady: () => true }),
      cast<AnthropicAdapter>({}),
      cast<ClientContextService>({}),
      cast<MealPlansService>({}),
      workouts,
    );
    return { svc, workouts, push };
  };
  const ready = async () => {
    const [coach, client] = [randomUUID(), randomUUID()];
    for (const [id, role, coach_id] of [[coach, 'coach', null], [client, 'student', coach]] as const) {
      await db.user.create({
        data: { id, supabase_id: randomUUID(), email: `${id}@example.test`, name: 'Made up', role, coach_id },
      });
    }
    const draft = await db.aIDraft.create({
      data: {
        coachId: coach,
        clientId: client,
        type: 'WORKOUT_PROGRAM',
        status: 'DRAFT',
        inputContext: {},
        generatedPayload: cast<Prisma.InputJsonValue>(PROGRAM),
        modelUsed: 'test',
        promptVersion: WorkoutProgramPrompt.version,
        tokensIn: 0,
        tokensOut: 0,
        costCents: 0,
      },
    });
    return { coach, client, draft: draft.id };
  };
  const state = async (p: { coach: string; client: string; draft: string }) => {
    const row = await db.aIDraft.findUniqueOrThrow({ where: { id: p.draft } });
    return {
      status: row.status,
      as: row.approvedAsId === null ? null : 'set',
      calendar: await db.clientWorkoutAssignment.count({ where: { client_id: p.client } }),
      days: new Set((await db.clientWorkoutAssignment.findMany({ where: { client_id: p.client } })).map((a) => String(a.scheduled_for))).size,
      copies: await db.clientWorkoutAssignmentSnapshot.count({ where: { assignment: { client_id: p.client } } }),
      library: await db.workoutPlan.count({ where: { coach_id: p.coach } }),
    };
  };
  const DONE = { status: 'APPROVED', as: 'set', calendar: 56, days: 56, copies: 56 };
  const NOTHING = { status: 'DRAFT', as: null, calendar: 0, days: 0, copies: 0 };
  const ended = (call: Promise<unknown>) =>
    call.then(
      (v) => ({ ok: true, count: (v as { assigned_count?: number }).assigned_count, code: '' }),
      (e: { code?: string; message?: string; status?: number }) => ({ ok: false, count: 0, code: String(e.status ?? e.code ?? e.message).slice(0, 80) }),
    );

  it.each([0, 2, 5, 10, 20])('a database %i ms away: how long, how many statements', async (rtt) => {
    const line = await farAway(DB_URL, rtt);
    const far = new PrismaClient({
      datasources: { db: { url: withPool(DB_URL, 5, line.port, '127.0.0.1') } },
      log: [{ emit: 'event', level: 'query' }],
    });
    let statements = 0;
    far.$on('query', () => void (statements += 1));
    try {
      const p = await ready();
      const { svc, workouts } = server(far);
      await far.user.count();
      let [calendarMs, inside] = [0, 0];
      const write = workouts.writePlanAssignmentsInTx.bind(workouts);
      jest.spyOn(workouts, 'writePlanAssignmentsInTx').mockImplementation(async (...args) => {
        const [from, first] = [Date.now(), statements];
        const rows = await write(...args);
        [calendarMs, inside] = [Date.now() - from, statements - first];
        return rows;
      });
      statements = 0;
      const from = Date.now();
      const got = await ended(svc.approveDraft(p.coach, p.draft));
      say(`away ${rtt} ms`, { approveMs: Date.now() - from, calendarMs, statements, inside, got });
      expect(got).toMatchObject({ ok: true, count: 56 });
      expect(await state(p)).toMatchObject(DONE);
      expect(calendarMs).toBeLessThan(30_000);
    } finally {
      await far.$disconnect();
      await line.close();
    }
  }, 120_000);

  it.each(['the 30th plan', 'the 30th copy', 'the database cuts the line at the 30th copy'])(
    'a fault in the middle (%s): nothing on the calendar, the draft can be approved again',
    async (where) => {
      const p = await ready();
      const { svc, workouts, push } = server(db);
      let n = 0;
      if (where === 'the 30th plan') {
        const make = workouts.createPlan.bind(workouts);
        jest.spyOn(workouts, 'createPlan').mockImplementation(async (...args) => {
          if (++n === 30) throw new Error('made up fault');
          return make(...args);
        });
      } else {
        const copy = workouts.writeAssignmentSnapshot.bind(workouts);
        jest.spyOn(workouts, 'writeAssignmentSnapshot').mockImplementation(async (tx, ...rest) => {
          if (++n === 30) {
            if (where === 'the 30th copy') throw new Error('made up fault');
            const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
            await other.$queryRaw`SELECT pg_terminate_backend(${pid}::int)`;
          }
          return copy(tx, ...rest);
        });
      }
      const first = await ended(svc.approveDraft(p.coach, p.draft));
      const between = await state(p);
      const pushed = push.mock.calls.length;
      const second = await ended(svc.approveDraft(p.coach, p.draft));
      const last = await state(p);
      say(`fault | ${where}`, { first, between, pushed, second, last });
      expect(first.ok).toBe(false);
      expect(between).toMatchObject(NOTHING);
      expect(pushed).toBe(0);
      expect(second).toMatchObject({ ok: true, count: 56 });
      expect(last).toMatchObject(DONE);
      expect(push).toHaveBeenCalledTimes(1);
    },
    60_000,
  );

  it.each([
    [6_000, true],
    [31_000, false],
  ])('the calendar held up for %i ms', async (ms, comes) => {
    const p = await ready();
    const { svc, workouts } = server(db);
    const copy = workouts.writeAssignmentSnapshot.bind(workouts);
    let n = 0;
    jest.spyOn(workouts, 'writeAssignmentSnapshot').mockImplementation(async (...args) => {
      if (++n === 30) await new Promise((go) => setTimeout(go, ms));
      return copy(...args);
    });
    const got = await ended(svc.approveDraft(p.coach, p.draft));
    const now = await state(p);
    say(`held ${ms}`, { got, now });
    expect(got.ok).toBe(comes);
    expect(now).toMatchObject(comes ? DONE : NOTHING);
    if (!comes) {
      expect(await ended(svc.approveDraft(p.coach, p.draft))).toMatchObject({ ok: true, count: 56 });
      expect(await state(p)).toMatchObject(DONE);
    }
  }, 90_000);

  it('eight approves on two servers at once, one more while the calendar is written, one after: one calendar', async () => {
    const p = await ready();
    const [one, two] = [server(db), server(other)];
    const during: Array<Promise<unknown>> = [];
    for (const s of [one, two]) {
      const write = s.workouts.writePlanAssignmentsInTx.bind(s.workouts);
      jest.spyOn(s.workouts, 'writePlanAssignmentsInTx').mockImplementation(async (...args) => {
        const rows = await write(...args);
        during.push(ended(two.svc.approveDraft(p.coach, p.draft)));
        await during[during.length - 1];
        return rows;
      });
    }
    const got = await Promise.all(
      Array.from({ length: 8 }, (_, i) => ended((i % 2 ? one : two).svc.approveDraft(p.coach, p.draft))),
    );
    const late = await ended(two.svc.approveDraft(p.coach, p.draft));
    const now = await state(p);
    say('two servers', { got, during: await Promise.all(during), late, now });
    expect(got.filter((g) => g.ok)).toHaveLength(1);
    expect(during).toHaveLength(1);
    expect(late).toMatchObject({ ok: true, count: 56 });
    expect(now).toEqual({ ...DONE, library: 56 });
    expect(one.push.mock.calls.length + two.push.mock.calls.length).toBe(1);
  }, 60_000);

  it('what waits while the calendar is written', async () => {
    const p = await ready();
    const { svc, workouts } = server(db);
    const old = await db.workoutPlan.create({ data: { coach_id: p.coach, name: 'Before', type: 'strength' } });
    const today = await db.clientWorkoutAssignment.create({
      data: { workout_plan_id: old.id, client_id: p.client, assigned_by_coach_id: p.coach, scheduled_for: new Date() },
    });
    const say2: Record<string, string> = {};
    const attempt = async (name: string, act: (tx: Prisma.TransactionClient) => Promise<unknown>) => {
      const from = Date.now();
      say2[name] = await other
        .$transaction(async (tx) => {
          await tx.$executeRaw`SET LOCAL lock_timeout = '700ms'`;
          await act(tx);
        })
        .then(() => (Date.now() - from < 600 ? 'goes on' : 'slow'), (e: Error) => (/55P03|lock timeout/.test(e.message) ? 'WAITS' : `other: ${e.message.slice(-160)}`));
    };
    let locks: unknown;
    const write = workouts.writePlanAssignmentsInTx.bind(workouts);
    jest.spyOn(workouts, 'writePlanAssignmentsInTx').mockImplementation(async (tx, ...rest) => {
      const rows = await write(tx, ...rest);
      const [{ pid }] = await tx.$queryRaw<Array<{ pid: number }>>`SELECT pg_backend_pid() AS pid`;
      locks = await other.$queryRaw`SELECT DISTINCT c.relname::text AS t, l.mode::text AS m FROM pg_locks l JOIN pg_class c ON c.oid = l.relation WHERE l.pid = ${pid}::int AND c.relkind = 'r' ORDER BY 1, 2`;
      await attempt('the client reads the calendar', (o) => o.clientWorkoutAssignment.findMany({ where: { client_id: p.client }, include: { snapshot: true } }));
      await attempt('the client starts the workout of today', (o) => o.clientWorkoutAssignment.update({ where: { id: today.id }, data: { started_at: new Date() } }));
      await attempt('the client finishes it', (o) => o.clientWorkoutAssignment.update({ where: { id: today.id }, data: { completed_at: new Date(), post_rpe: 7 } }));
      await attempt('the client logs a weight', (o) => o.weightLog.create({ data: { user_id: p.client, date: new Date(), weight_lbs: 180 } }));
      await attempt('the client changes the name', (o) => o.user.update({ where: { id: p.client }, data: { name: 'New' } }));
      await attempt('the coach gives one more workout', (o) => o.clientWorkoutAssignment.create({ data: { workout_plan_id: old.id, client_id: p.client, assigned_by_coach_id: p.coach, scheduled_for: new Date() } }));
      await attempt('a draft is stored for the client (FOR SHARE)', (o) => o.$queryRaw`SELECT id FROM "User" WHERE id = ${p.client} FOR SHARE`);
      await attempt('the client moves to another coach (coach_id)', (o) => o.user.update({ where: { id: p.client }, data: { coach_id: null } }).then(() => o.user.update({ where: { id: p.client }, data: { coach_id: p.coach } })));
      await attempt('a new email address of the client', (o) => o.user.update({ where: { id: p.client }, data: { email: `${randomUUID()}@example.test` } }));
      await attempt('the account of the client is deleted (FOR UPDATE)', (o) => o.$queryRaw`SELECT id FROM "User" WHERE id = ${p.client} FOR UPDATE`);
      await attempt('the coach pairs the extension (FOR UPDATE)', (o) => o.$queryRaw`SELECT id FROM "User" WHERE id = ${p.coach} FOR UPDATE`);
      await attempt('the coach edits one of the new workouts (FOR UPDATE)', (o) => o.$queryRaw`SELECT id FROM "WorkoutPlan" WHERE id = ${rest[2][0].id} FOR UPDATE`);
      await attempt('the coach edits an older workout (FOR UPDATE)', (o) => o.$queryRaw`SELECT id FROM "WorkoutPlan" WHERE id = ${old.id} FOR UPDATE`);
      return rows;
    });
    const got = await ended(svc.approveDraft(p.coach, p.draft));
    say('locks', { got, waits: say2, locks: cast<object>(locks) });
    expect(got.ok).toBe(true);
    for (const name of Object.keys(say2).filter((k) => k.startsWith('the client') && !k.includes('deleted'))) {
      expect([name, say2[name]]).toEqual([name, 'goes on']);
    }
  }, 60_000);
});
