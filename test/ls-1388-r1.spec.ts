import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Expo } from 'expo-server-sdk';
import { NotificationsService } from '../src/notifications/notifications.service';
import type { ExpoPushClient } from '../src/notifications/push/expo-push-client';
import { asHeldPushSource } from '../src/notifications/push/held-push-source';
import { PushDeliveryService } from '../src/notifications/push/push-delivery.service';
import type { PrismaService } from '../src/prisma.service';
import { versionText } from '../src/workout-builder/plan-day-edits';
import { PlanDaysService } from '../src/workout-builder/plan-days.service';
import { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { matches, pushOutboxWorld } from './utils/push-outbox-fake';
import { stub } from './utils/trial-fakes';

// By value and loaded in the case: new in this PR, so that the spec compiles before it.
const UPDATED = 'workout_updated';
const tellAll = (...args: unknown[]): Promise<void> =>
  jest.requireActual('../src/workout-builder/workout-change-notice').tellWorkoutChange(...args);

const [KIM, ANA] = ['coach-kim', 'client-ana'];
const WORDS = { title: 'Workout updated', body: 'Your coach updated your workout.' };
// What no notice may hold: the plan, an exercise, a note, a person, a day.
const PRIVATE = /marigold|saffron|quillfeather|kettle|legs-001|ana lee|kim|october|2026-10/i;
const exercise = (order: number, id: string, over: object = {}) => ({
  ...{ exercise_external_id: id, order, sets: 3, reps_or_duration_seconds: 10, unit: 'reps' },
  ...{ rest_seconds: 90, weight_lbs: null, superset_group_id: null, notes: null, ...over },
});
const ROWS = [exercise(1, 'seed:legs-001', { notes: 'Marigold tempo' }), exercise(2, 'kettle-row')];
/** An open workout of Ana's: a plain date (00:00 UTC) or a moment. */
const workout = (id: string, at: string, over: object = {}) => ({
  ...{ id, client_id: ANA, scheduled_for: new Date(at), workout_plan_id: 'p', client_note: null },
  ...{ completed_at: null, skipped_at: null, adjustment_proposals: [] },
  snapshot: {
    ...{ plan_name: 'Saffron legs', plan_type: 'strength' },
    ...{ exercises_json: ROWS as object[], coach_edits_json: null },
  },
  workout_plan: { name: 'Saffron legs', type: 'strength', program: null, exercises: [] },
  ...over,
});
const LA = 'America/Los_Angeles';
const NOON = '2026-10-14T19:00:00Z'; // Wednesday in Los Angeles
const NIGHT = '2026-10-15T05:00:00Z'; // 22:00 there
const MORNING = '2026-10-15T15:00:00Z'; // 08:00 there
const MINUTE = 60_000;

function gym(now: string, days: any[], zone = LA) {
  jest.setSystemTime(new Date(now));
  const own = { timezone: zone, timezone_updated_at: new Date('2026-01-01T00:00:00Z') };
  const world = pushOutboxWorld({ now: () => new Date(), prefs: { [ANA]: own } });
  world.tokens[ANA] = 'device-ana';
  const live = { deleted_at: null, deletion_scheduled_at: null };
  const ana: any = { ...live, id: ANA, role: 'student', coach_id: KIM, name: 'Ana Lee' };
  const locks: object[] = [];
  const inbox: any[] = [];
  const fits = (row: any, { OR, client, ...where }: any) =>
    matches(row, where) &&
    (!OR || OR.some((w: any) => matches(row, w))) &&
    (!client || matches(row.client_id === ANA ? ana : { ...live, role: 'student' }, client));
  const order = (a: any, b: any) => a.scheduled_for - b.scheduled_for || (a.id < b.id ? -1 : 1);
  const found = (where: any) => structuredClone(days.filter((d) => fits(d, where)).sort(order));
  const person = async ({ where }: any) =>
    where.id === ANA && matches(ana, where) ? { ...ana, expo_push_token: world.tokens[ANA] } : null;
  const db: any = {
    ...world.db,
    clientWorkoutAssignment: {
      findMany: jest.fn(async ({ where, take }: any) => found(where).slice(0, take)),
      findFirst: jest.fn(async ({ where }: any) => found(where)[0] ?? null),
      update: async ({ where, data }: any) =>
        Object.assign(
          days.find((d) => d.id === where.id),
          data,
        ),
    },
    user: { ...world.db.user, findUnique: person, findFirst: person },
    notification: {
      findFirst: async ({ where }: any) => inbox.find((row) => matches(row, where)) ?? null,
      create: jest.fn(async ({ data }: any) => inbox.push({ created_at: new Date(), ...data })),
    },
    dunningState: { findFirst: async () => locks[0] ?? null },
    $queryRaw: async (sql: TemplateStringsArray, ...values: any[]) => {
      if (sql.join().includes('FROM "ClientWorkoutAssignment"')) return []; // the lock of the row
      if (!sql.join().includes('UPDATE "ClientWorkoutAssignmentSnapshot"'))
        return world.db.$queryRaw(sql, ...values);
      const [rows, edits, id] = values;
      const { snapshot } = days.find((d) => d.id === id);
      if (rows) snapshot.exercises_json = JSON.parse(rows);
      return [Object.assign(snapshot, { coach_edits_json: JSON.parse(edits) })];
    },
    $transaction: async (work: (tx: any) => unknown) => work(db),
  };
  const prisma = stub<PrismaService>(db);
  const expo = jest.fn(async (all: any[]) => all.map((_m, i) => ({ status: 'ok', id: `t-${i}` })));
  const transport = stub<ExpoPushClient>({ send: expo, getReceipts: async () => ({}) });
  const outbox = new PushDeliveryService(stub(db), transport);
  outbox.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, outbox);
  const audit = { writeTx: async () => undefined };
  // With its notifier, as the module builds it (before this PR the fourth one is not read).
  const plan = Reflect.construct(PlanDaysService, [
    ...[prisma, new WorkoutBuilderService(prisma), audit, notifications],
  ]) as PlanDaysService;

  let keys = 0;
  const settled = async () => {
    for (let i = 0; i < 20; i++) await new Promise((next) => setImmediate(next));
  };
  const version = (id: string) => {
    const { snapshot, client_note } = days.find((d) => d.id === id);
    return versionText(snapshot.exercises_json, client_note);
  };
  const save = async (id: string, sent: object, key = `key-${++keys}`) => {
    const from = { ip: null, userAgent: null };
    const body = { version: version(id), ...sent };
    const caller = { id: KIM, role: 'coach' };
    const out = await plan.saveDay(caller, ANA, id, body, key, from).catch((e) => e.status);
    await settled();
    return out;
  };
  /** The first exercise gets `count` sets (3 is how the day was given), the other one stays. */
  const sets = (id: string, count: number, key?: string) => {
    const [first, second] = days.find((d) => d.id === id).snapshot.exercises_json;
    return save(
      id,
      { exercises: [{ from: first.order, sets: count }, { from: second.order }] },
      key,
    );
  };
  const at = (when: string | number) =>
    jest.setSystemTime(
      typeof when === 'number' ? new Date(now).getTime() + when * MINUTE : new Date(when),
    );
  return {
    ...{ db, days, ana, locks, inbox, world, notifications, prisma, save, sets, at },
    links: () => inbox.map((row) => row.deep_link.replace('tgp://workouts/', '')),
    /** The phone's lock screen after the worker's next pass: everything sent so far. */
    phone: async (when?: string | number): Promise<any[]> => {
      if (when !== undefined) at(when);
      await outbox.drain();
      return expo.mock.calls.flatMap(([all]) => all);
    },
  };
}

const savedEnv = { ...process.env };
let log: string[];
beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'],
  });
  jest.spyOn(Expo, 'isExpoPushToken').mockReturnValue(true);
  log = [];
  for (const level of ['log', 'warn', 'error', 'debug'] as const) {
    jest
      .spyOn(Logger.prototype, level)
      .mockImplementation((...line) => void log.push(line.join(' ')));
  }
});
afterEach(() => {
  jest.restoreAllMocks();
  jest.useRealTimers();
  process.env = { ...savedEnv };
});

const TODAY = '2026-10-14T00:00:00Z';
const TOMORROW = '2026-10-15T00:00:00Z';


// LS lens, round 1 of growth-project-backend#1388. The harness above is the one of test/plan-days-tell-be.spec.ts.
// C1 is red at the reviewed head; every other case is green there and holds a line no case held (named in brackets).

it('C1 an exercise taken off and added again as it was, in one save: the day reads the same, nobody is told', async () => {
  const w = workout('w1', TODAY);
  w.snapshot.exercises_json = [exercise(1, 'seed:legs-001'), exercise(2, 'kettle-row', { rest_seconds: 60 })];
  const g = gym(NOON, [w]);
  const again = { exercise_external_id: 'kettle-row', sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60 };
  await g.save('w1', { exercises: [{ from: 1 }, again] });
  expect([g.links(), (await g.phone()).length]).toEqual([[], 0]);
});

it('two workouts of the first day changed at night: one waiting push does not hide the other [the collapse key]', async () => {
  const g = gym(NIGHT, [workout('w1', TOMORROW), workout('w2', '2026-10-15T17:00:00Z')]);
  await g.sets('w1', 4);
  await g.sets('w2', 4);
  expect([g.links(), (await g.phone(MORNING)).length]).toEqual([['w1', 'w2'], 2]);
});

it("the first day is the client's, not the first row: a plain Thursday sorts before Wednesday evening [the sort]", async () => {
  const g = gym(NOON, [workout('thu', TOMORROW), workout('wed', '2026-10-15T01:00:00Z')]);
  await g.sets('thu', 4);
  expect(g.links()).toEqual([]);
  await g.sets('wed', 4);
  expect(g.links()).toEqual(['wed']);
});

it.each([
  ['Pacific/Auckland', '2026-10-14T09:00:00Z', '2026-10-14T10:30:00Z', '2026-10-14T17:00:00Z', '2026-10-14T19:00:00Z'],
  ['Pacific/Honolulu', '2026-10-15T08:00:00Z', '2026-10-15T09:30:00Z', '2026-10-16T06:00:00Z', '2026-10-15T18:00:00Z'],
])("%s: at 08:00 there a workout of last evening is over, today's is not [the worker's zone]", async (zone, save, last, today, morning) => {
  for (const [at, sent] of [[last, 0], [today, 1]] as const) {
    const g = gym(save, [workout('w1', at)], zone);
    await g.sets('w1', 4);
    expect([at, g.links().length, (await g.phone(morning)).length]).toEqual([at, 1, sent]);
  }
});

it('the save does not wait for a notice that hangs [void]', async () => {
  const g = gym(NOON, [workout('w1', TODAY)]);
  g.db.notification.create.mockImplementationOnce(() => new Promise(() => undefined));
  expect(await g.sets('w1', 4)).toMatchObject({ changed: ['w1'] });
});

it('swap choices and a superset are part of the day the client reads [both in dayText]', () => {
  const { dayText } = jest.requireActual('../src/workout-builder/plan-day-edits');
  const rows: any[] = [exercise(1, 'seed:legs-001'), exercise(2, 'kettle-row')];
  const swaps = rows.map((r) => ({ ...r, alternative_external_ids: ['seed:push-003'] }));
  const pair = rows.map((r) => ({ ...r, superset_group_id: 'g' }));
  expect(new Set([rows, swaps, pair].map((r) => dayText(r, null))).size).toBe(3);
});

it('a client whose saved switches are the defaults hears it [NO_COLUMN_KINDS]', async () => {
  const g = gym(NOON, [workout('w1', TODAY)]);
  Object.assign(g.world.prefs[ANA], { digest_push: false, digest_inapp: false, muted: false });
  await g.sets('w1', 4);
  expect([g.links(), (await g.phone()).length]).toEqual([['w1'], 1]);
});
