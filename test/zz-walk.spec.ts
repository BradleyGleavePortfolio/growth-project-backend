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

const TODAY = '2026-10-14T00:00:00Z';
const TOMORROW = '2026-10-15T00:00:00Z';

it('the walk', async () => {
  const out: string[] = [];
  const done = { completed_at: new Date('2026-10-15T01:05:00Z') };
  const FRI = '2026-10-16T00:00:00Z';
  const g = gym('2026-10-15T04:40:00Z', [workout('wed', TODAY, done), workout('thu', TOMORROW), workout('fri', FRI)]);
  let [rows, pushes] = [0, 0];
  const step = async (at: string, what: string, act: () => Promise<any> | any) => {
    g.at(at);
    const answer = await act();
    const sent = await g.phone();
    const r = g.inbox.slice(rows).map((x: any) => `${x.payload.title} / ${x.body} -> ${x.deep_link}`);
    const p = sent.slice(pushes).map((x: any) => `${x.title} / ${x.body} -> ${x.data.actionScreen} ${x.data.deepLink}`);
    [rows, pushes] = [g.inbox.length, sent.length];
    const says = answer?.changed ? `changed ${JSON.stringify(answer.changed)}` : JSON.stringify(answer ?? null);
    out.push(`${at} | ${what} | ${says} | row: ${r.join('; ') || '-'} | push: ${p.join('; ') || '-'} | waiting: ${g.world.rows.filter((x: any) => x.status === 'pending').length} dropped: ${g.world.rows.filter((x: any) => x.status === 'dropped').length}`);
  };
  const sets = (id: string, n: number, key?: string) => () => g.sets(id, n, key);
  await step('2026-10-15T04:40:00Z', '21:40 Wed fri 4 sets', sets('fri', 4));
  await step('2026-10-15T05:10:00Z', '22:10 thu 4 sets', sets('thu', 4, 'k1'));
  await step('2026-10-15T05:14:00Z', '22:14 same save again', () => g.save('thu', { version: 'x' }, 'k1'));
  await step('2026-10-15T05:25:00Z', '22:25 thu 5 sets', sets('thu', 5));
  await step('2026-10-15T05:40:00Z', '22:40 thu back to 3', sets('thu', 3));
  await step('2026-10-15T14:59:00Z', '07:59 Thu', () => null);
  await step('2026-10-15T15:00:00Z', '08:00 Thu', () => null);
  await step('2026-10-15T15:20:00Z', '08:20 thu 4 sets', sets('thu', 4));
  await step('2026-10-15T15:26:00Z', '08:26 thu note', () => g.save('thu', { note: 'Go slow' }));
  await step('2026-10-15T15:32:00Z', '08:32 thu 5 sets', sets('thu', 5));
  await step('2026-10-15T15:40:00Z', '08:40 fri 5 sets, thu still open', sets('fri', 5));
  await step('2026-10-15T16:50:00Z', '09:50 thu finished', () => void (g.days[1].completed_at = new Date()));
  await step('2026-10-15T16:55:00Z', '09:55 fri 6 sets', sets('fri', 6));
  await step('2026-10-16T05:10:00Z', '22:10 Thu fri 4 sets', sets('fri', 4));
  await step('2026-10-16T15:00:00Z', '08:00 Fri', () => null);
  await new Promise((next) => process.stdout.write(out.map((l) => `\n● WALK ${l}`).join('') + '\n', () => next(null)));
});
