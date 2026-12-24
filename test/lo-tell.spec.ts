/**
 * PLAN-DAYS-TELL-BE: a coach changed the workout the client does next, and the client hears it once, calmly, never at
 * night, and not at all when the day has been put back. Driven for real over in-memory tables: PlanDaysService.saveDay,
 * NotificationsService (row and push), the push outbox worker (Expo mocked) and the pages that make a client's copy of a
 * program. Only Date is faked. Made-up people and words. The live cases are in test/rls/plan-days-tell-be.spec.ts.
 */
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

import { devicePushTap, rowTap } from './utils/phone-link-routes';
const TODAY = '2026-10-14T00:00:00Z';
const TOMORROW = '2026-10-15T00:00:00Z';
const [A, B] = ['11111111-1111-4111-8111-111111111111', '22222222-2222-4222-8222-222222222222'];
const landing = (x: unknown) => JSON.stringify(x);

it('LO1 noon, then twice more within the hour: a row and a push each, the day was another one each time', async () => {
  const g = gym(NOON, [workout(A, TODAY)]);
  const seen: number[][] = [];
  for (const [minute, count] of [[0, 4], [20, 5], [50, 6]] as const) {
    g.at(minute);
    await g.sets(A, count);
    seen.push([g.inbox.length, (await g.phone()).length]);
  }
  expect(seen).toEqual([[1, 1], [2, 2], [3, 3]]);
});

it('LO2 the two taps, by the phone of today: where the push lands and where the row lands', async () => {
  const g = gym(NOON, [workout(A, TODAY)]);
  await g.sets(A, 4);
  const [push] = await g.phone();
  const [row] = g.inbox;
  console.log(`● LO2 push ${landing(devicePushTap('student', push.data))} row ${landing(rowTap('student', row))}`);
  expect(devicePushTap('student', push.data)).toMatchObject({ screen: 'WorkoutMain' });
  expect(rowTap('student', row)).toMatchObject({ screen: 'WorkoutAssignmentDetail', params: { assignmentId: A } });
});

it("LO3 today's was missed: tomorrow's changed at 22:10 is told neither then nor after midnight", async () => {
  const g = gym('2026-10-15T05:10:00Z', [workout(A, TODAY), workout(B, TOMORROW)]);
  await g.sets(B, 4);
  expect([g.links(), (await g.phone(MORNING)).length]).toEqual([[], 0]);
});

it('LO4 an exercise taken out and the same one added again: a row, though the day reads the same; no push', async () => {
  const g = gym(NOON, [workout(A, TODAY)]);
  const [first] = g.days[0].snapshot.exercises_json;
  await g.save(A, { exercises: [{ from: first.order }, { exercise_external_id: 'kettle-row', sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 90 }] });
  console.log(`● LO4 rows ${g.inbox.length} pushes ${(await g.phone()).length}`);
  expect([g.inbox.length, (await g.phone()).length]).toEqual([1, 0]);
});

it('LO5 swapped at 22:10 and swapped back at 22:40, as the phone sends it: with swap choices of its own, and without', async () => {
  const out: number[] = [];
  for (const swaps of [[], ['seed:push-003']]) {
    const rows = [exercise(1, 'seed:legs-001', { notes: 'Marigold tempo', weight_lbs: 135, alternative_external_ids: swaps }), exercise(2, 'kettle-row')];
    const day = workout(A, TOMORROW);
    day.snapshot.exercises_json = rows;
    const g = gym(NIGHT, [day]);
    const order = () => g.days[0].snapshot.exercises_json.map((r: any) => r.order);
    const [a, b] = order();
    await g.save(A, { exercises: [{ from: a, exercise_external_id: 'seed:push-003' }, { from: b }] });
    g.at(30);
    const [c, d] = order();
    await g.save(A, { exercises: [{ from: c, exercise_external_id: 'seed:legs-001', weight_lbs: 135, notes: 'Marigold tempo' }, { from: d }] });
    out.push((await g.phone(MORNING)).length);
  }
  console.log(`● LO5 pushes without swap choices ${out[0]}, with ${out[1]}`);
  expect(out).toEqual([0, 1]);
});

it('LO6 Mute all on, three changes in one night: rows', async () => {
  const g = gym(NIGHT, [workout(A, TOMORROW)]);
  g.world.prefs[ANA].muted = true;
  for (const [i, n] of [4, 5, 3].entries()) {
    g.at(30 * i);
    await g.sets(A, n);
  }
  console.log(`● LO6 rows ${g.inbox.length} outbox ${g.world.rows.length} pushes ${(await g.phone(MORNING)).length}`);
  expect([g.world.rows.length, (await g.phone(MORNING)).length]).toEqual([0, 0]);
});

it('LO7 just finishing: the finish lands between the change and the send; then the next one counts', async () => {
  const g = gym(NOON, [workout(A, TODAY), workout(B, TOMORROW)]);
  await g.sets(A, 4);
  g.days[0].completed_at = new Date();
  expect([g.links(), (await g.phone()).length]).toEqual([[A], 0]);
  g.at(3);
  expect(await g.sets(A, 5)).toBe(409);
  await g.sets(B, 4);
  expect([g.links(), (await g.phone()).length]).toEqual([[A, B], 1]);
});

it('LO8 held over night, then a change five minutes after it came', async () => {
  const g = gym(NIGHT, [workout(A, TOMORROW)]);
  await g.sets(A, 4);
  g.at('2026-10-15T14:59:00Z');
  await g.sets(A, 5);
  expect((await g.phone(MORNING)).length).toBe(1);
  g.at('2026-10-15T15:05:00Z');
  await g.sets(A, 6);
  console.log(`● LO8 rows ${g.inbox.length} pushes by 08:05 ${(await g.phone()).length}`);
  expect(g.inbox.length).toBe(2);
});

it('LO9 a workout with a clock time and one with a plain date: the earlier DAY counts, whatever stands first in the list', async () => {
  // 18:00 on the 14th in Los Angeles is 01:00Z on the 15th, after the plain date of the 15th.
  const g = gym(NOON, [workout(A, TOMORROW), workout(B, '2026-10-15T01:00:00Z')]);
  await g.sets(A, 4);
  expect(g.links()).toEqual([]);
  await g.sets(B, 4);
  expect(g.links()).toEqual([B]);
});

it('LO10 the save does not wait for the notice', async () => {
  const g = gym(NOON, [workout(A, TODAY)]);
  let open: () => void = () => undefined;
  const real = g.db.notification.findFirst;
  g.db.notification.findFirst = async (q: any) => (await new Promise<void>((next) => (open = next)), real(q));
  const saved = await Promise.race([g.sets(A, 4), new Promise((r) => setImmediate(() => setImmediate(() => setTimeoutReal(() => r('waits'), 1500))))]);
  open();
  expect(saved).toMatchObject({ changed: [A] });
});
const setTimeoutReal = (jest.requireActual('timers') as typeof import('timers')).setTimeout;
