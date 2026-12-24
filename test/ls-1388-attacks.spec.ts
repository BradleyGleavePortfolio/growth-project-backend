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

const show = (what: string, value: unknown) => process.stdout.write(`ATTACK ${what}: ${JSON.stringify(value)}\n`);
const numbers = (g: any, id: string) => g.days.find((d: any) => d.id === id).snapshot.exercises_json.map((r: any) => r.order);

it('A1 an exercise taken off and added again as it was, in one save: the day reads the same, so nobody is told', async () => {
  const plain = [exercise(1, 'seed:legs-001'), exercise(2, 'kettle-row', { rest_seconds: 60 })];
  const w = workout('w1', TODAY);
  w.snapshot.exercises_json = plain;
  const g = gym(NOON, [w]);
  const out: any = await g.save('w1', {
    exercises: [{ from: 1 }, { exercise_external_id: 'kettle-row', sets: 3, reps_or_duration_seconds: 10, unit: 'reps', rest_seconds: 60 }],
  });
  show('A1 changed, rows, pushes, status', [out.changed, g.links(), (await g.phone()).length, g.world.rows.map((r: any) => r.status), numbers(g, 'w1')]);
  expect([g.links(), (await g.phone()).length]).toEqual([[], 0]);
});

it('A2 changed 07:55, back 07:57, changed again 08:03: the client hears of the last one', async () => {
  const g = gym('2026-10-15T14:55:00Z', [workout('w1', TOMORROW)]);
  await g.sets('w1', 4);
  g.at(2);
  await g.sets('w1', 3);
  const at8 = (await g.phone(MORNING)).length;
  g.at(8);
  await g.sets('w1', 5);
  show('A2 rows, pushes at 08:00, pushes at 08:03', [g.links(), at8, (await g.phone()).length]);
  expect((await g.phone()).length).toBe(1);
});

it('A3 held over night, sent 08:00, changed again 08:02: a second push two minutes later', async () => {
  const g = gym(NIGHT, [workout('w1', TOMORROW)]);
  await g.sets('w1', 4);
  const first = (await g.phone(MORNING)).length;
  g.at('2026-10-15T15:02:00Z');
  await g.sets('w1', 5);
  show('A3 pushes at 08:00, at 08:02, rows', [first, (await g.phone()).length, g.links()]);
  expect((await g.phone()).length).toBe(1);
});

it('A5 another coach over night, and A6 a context with wrong fields', async () => {
  const g = gym(NIGHT, [workout('w1', TOMORROW)]);
  await g.sets('w1', 4);
  g.ana.coach_id = 'coach-new';
  show('A5 pushes with a new coach', (await g.phone(MORNING)).length);
  for (const bad of [{ assignmentId: 5, was: 'a'.repeat(64) }, { assignmentId: 'w1', was: 'A'.repeat(64) }, [], 'w1']) {
    const h = gym(NIGHT, [workout('w1', TOMORROW)]);
    await h.sets('w1', 4);
    h.world.rows[0].context = { workoutUpdated: bad } as any;
    await h.sets('w1', 3); // put back
    show('A6 pushes for a day put back, wrong context', [bad, (await h.phone(MORNING)).length]);
  }
  expect(log.join('\n')).not.toMatch(PRIVATE);
});

it('A7 moments of the day ahead of and behind UTC, over the midnight between the save and the sending', async () => {
  // Auckland: UTC+13 in October. Wed 22:00 there = Wed 09:00Z; Thu 08:00 = Wed 19:00Z.
  for (const [zone, save, wednesday, thursday, morning] of [
    ['Pacific/Auckland', '2026-10-14T09:00:00Z', '2026-10-14T10:30:00Z', '2026-10-14T17:00:00Z', '2026-10-14T19:00:00Z'],
    ['Pacific/Honolulu', '2026-10-15T08:00:00Z', '2026-10-15T09:30:00Z', '2026-10-16T06:00:00Z', '2026-10-15T18:00:00Z'],
  ]) {
    const got: any[] = [];
    for (const at of [wednesday, thursday]) {
      const g = gym(save, [workout('w1', at)], zone);
      await g.sets('w1', 4);
      got.push([g.links().length, (await g.phone(new Date(new Date(morning).getTime() - 60000).toISOString())).length, (await g.phone(morning)).length]);
    }
    show(`A7 ${zone} [row, 07:59, 08:00] for tonight's and tomorrow's`, got);
    expect(got).toEqual([[1, 0, 0], [1, 0, 1]]);
  }
});

it("A8 a plain date that sorts before a moment of the evening before: the evening's day counts", async () => {
  // Los Angeles: Wed 18:00 = Thu 01:00Z, after the plain Thursday (Thu 00:00Z).
  const g = gym(NOON, [workout('thu', TOMORROW), workout('wed', '2026-10-15T01:00:00Z')]);
  await g.sets('thu', 4);
  const thu = g.links();
  await g.sets('wed', 4);
  show('A8 told for Thursday, then for Wednesday', [thu, g.links()]);
  expect([thu, g.links()]).toEqual([[], ['wed']]);
});

it('A9 two workouts of the first day changed at night: each its own push', async () => {
  const g = gym(NIGHT, [workout('w1', TOMORROW), workout('w2', '2026-10-15T17:00:00Z')]);
  await g.sets('w1', 4);
  await g.sets('w2', 4);
  show('A9 rows, waiting, pushes 08:00', [g.links(), g.world.rows.length, (await g.phone(MORNING)).length]);
  expect([g.links(), g.world.rows.length]).toEqual([['w1', 'w2'], 2]);
});

it('A10 put back by hand: weight to a digit, another exercise and back, note with spaces, next week', async () => {
  const heavy = () => {
    const w = workout('w1', TOMORROW);
    w.snapshot.exercises_json = [exercise(1, 'seed:legs-001', { weight_lbs: 22.0462, alternative_external_ids: ['seed:push-003'] }), exercise(2, 'kettle-row')];
    return w;
  };
  const run = async (steps: ((g: any) => Promise<unknown>)[], when = MORNING) => {
    const g = gym(NIGHT, [heavy()]);
    for (const s of steps) await s(g);
    return (await g.phone(when)).length;
  };
  const row = (g: any, over: object) => {
    const [a, b] = numbers(g, 'w1');
    return g.save('w1', { exercises: [{ from: a, ...over }, { from: b }] });
  };
  show('A10 weight 25 then 22.0462', await run([(g) => row(g, { weight_lbs: 25 }), (g) => row(g, { weight_lbs: 22.0462 })]));
  show('A10 weight 25 then 22', await run([(g) => row(g, { weight_lbs: 25 }), (g) => row(g, { weight_lbs: 22 })]));
  show('A10 other exercise and back', await run([(g) => row(g, { exercise_external_id: 'plank' }), (g) => row(g, { exercise_external_id: 'seed:legs-001', weight_lbs: 22.0462 })]));
  show('A10 order turned and back', await run([
    (g) => { const [a, b] = numbers(g, 'w1'); return g.save('w1', { exercises: [{ from: b }, { from: a }] }); },
    (g) => { const [b, a] = numbers(g, 'w1'); return g.save('w1', { exercises: [{ from: a }, { from: b }] }); },
  ]));
  show('A10 note on and off', await run([(g) => g.save('w1', { note: 'Saffron' }), (g) => g.save('w1', { note: null })]));
  show('A10 moved a week on, sent in the morning', await run([(g) => row(g, { sets: 5 }), async (g) => { g.days[0].scheduled_for = new Date('2026-10-22T00:00:00Z'); }]));
});

it('A11 reads of a save with 200 open days, and every line written anywhere', async () => {
  const many = Array.from({ length: 200 }, (_, i) => workout(`d${i}`, new Date(Date.UTC(2026, 9, 14 + i)).toISOString()));
  const g = gym(NOON, many);
  const calls: Record<string, number> = {};
  for (const [model, fns] of Object.entries(g.db) as any) {
    if (typeof fns !== 'object') continue;
    for (const [fn, real] of Object.entries(fns) as any) {
      if (typeof real !== 'function') continue;
      fns[fn] = (...a: any[]) => ((calls[`${model}.${fn}`] = (calls[`${model}.${fn}`] ?? 0) + 1), real(...a));
    }
  }
  await g.sets('d0', 4);
  show('A11 calls of one save that tells, 200 open days', calls);
  await g.phone();
  const text = JSON.stringify([g.inbox, g.world.rows, log]);
  show('A11 row, outbox, log', [g.inbox, g.world.rows.map(({ id: _i, ...r }: any) => r), log]);
  expect(text).not.toMatch(PRIVATE);
});

it('A12 every way in loads the notices', () => {
  for (const first of [
    'workout-builder/plan-days.service', 'workout-builder/workout-builder.service', 'workout-builder/workout-change-notice',
    'notifications/push/held-push-source', 'notifications/push/push-delivery.service', 'engagement/workout-reminder-due', 'workout-builder/plan-day-edits',
  ]) {
    jest.isolateModules(() => {
      require(`../src/${first}`);
      const { PlanDaysService: P } = require('../src/workout-builder/plan-days.service');
      const { NotificationsService: N } = require('../src/notifications/notifications.service');
      const { workoutChangeStillDue } = require('../src/workout-builder/workout-change-notice');
      expect([first, Reflect.getMetadata('design:paramtypes', P)[3] === N, typeof workoutChangeStillDue]).toEqual([first, true, 'function']);
    });
  }
});

it('A13 a notice that hangs does not hold the save', async () => {
  const g = gym(NOON, [workout('w1', TODAY)]);
  g.db.notification.create.mockImplementationOnce(() => new Promise(() => undefined));
  expect(await g.sets('w1', 4)).toMatchObject({ changed: ['w1'] });
});
