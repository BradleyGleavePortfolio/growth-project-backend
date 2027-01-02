/**
 * PLAN-DAYS-TELL-BE: a coach changed the workout the client does next, and the client hears it once, calmly, never at
 * night, and not at all when the day has been put back. Driven for real over in-memory tables: PlanDaysService.saveDay,
 * NotificationsService (row and push), the push outbox worker (Expo mocked) and the pages that make a client's copy of a
 * program. Only Date is faked. Made-up people and words. The live cases are in test/rls/plan-days-tell-be.spec.ts.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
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
import { devicePushTap, rowTap } from './utils/phone-link-routes';
import { PICKED_21_TO_8 } from './utils/picked-hours';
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
  const own = {
    timezone: zone,
    timezone_updated_at: new Date('2026-01-01T00:00:00Z'),
    ...PICKED_21_TO_8,
  };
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
    dunningState: { findFirst: async () => locks[0] ?? null, findMany: async () => [] },
    clientPurchase: { findMany: async () => [] }, // no other live package
    $queryRaw: async (sql: TemplateStringsArray, ...values: any[]) => {
      if (sql.join().includes('FROM "ClientWorkoutAssignment"')) return []; // the lock of the row
      if (!sql.join().includes('UPDATE "ClientWorkoutAssignmentSnapshot"'))
        return world.db.$queryRaw(sql, ...values);
      const [writes, id] = values;
      const copy = (day: string) => days.find((d) => d.id === day).snapshot;
      for (const { id: day, rows, edits } of JSON.parse(writes)) {
        Object.assign(copy(day), { coach_edits_json: edits }, rows && { exercises_json: rows });
      }
      return [copy(id)];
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
  const undo = async (change_id: string, ids: string[], key: string) => {
    const [caller, from] = [
      { id: KIM, role: 'coach' },
      { ip: null, userAgent: null },
    ];
    const out = await stub<any>(plan).undo(caller, ANA, { change_id, ids }, key, from);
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
    ...{ db, days, ana, locks, inbox, world, notifications, prisma, save, sets, undo, at },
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

const YESTERDAY = '2026-10-13T00:00:00Z';
const TODAY = '2026-10-14T00:00:00Z';
const TOMORROW = '2026-10-15T00:00:00Z';

it("today's workout at noon: one row, one push, the approved words, a tap that opens it, nothing of the plan", async () => {
  const g = gym(NOON, [workout('w1', TODAY)]);
  expect(await g.sets('w1', 4)).toMatchObject({ changed: ['w1'], stayed: [] });
  const [link, one] = ['tgp://workouts/w1', { user_id: ANA, kind: UPDATED }];
  const row = { ...one, body: WORDS.body, deep_link: link, payload: { title: WORDS.title } };
  expect(g.inbox).toEqual([{ ...row, channel: 'inapp', created_at: new Date(NOON) }]);
  const data = { actionScreen: 'NotificationCenter', deepLink: link, kind: UPDATED };
  expect(await g.phone()).toEqual([
    expect.objectContaining({ ...WORDS, data, channelId: 'client-bot', to: 'device-ana' }),
  ]);
  const [{ context, ...held }] = g.world.rows;
  expect(context).toEqual({
    workoutUpdated: { assignmentId: 'w1', was: expect.stringMatching(/^[0-9a-f]{64}$/) },
  });
  const words = [
    held.title,
    held.body,
    held.data,
    held.collapse_key,
    context,
    g.inbox[0].payload,
    log,
  ];
  expect(JSON.stringify(words)).not.toMatch(PRIVATE);
});

it('on the phone a tap on the push and one on the row in Notifications open that very workout', async () => {
  const assignmentId = randomUUID();
  const g = gym(NOON, [workout(assignmentId, TODAY)]);
  await g.sets(assignmentId, 4);
  const [push] = await g.phone();
  const it = { root: 'MoreTab', screen: 'WorkoutAssignmentDetail', params: { assignmentId } };
  expect([devicePushTap('student', push.data), rowTap('student', g.inbox[0])]).toEqual([it, it]);
});

it('Nest hands the notices to the save (a load circle would leave that place empty without a word)', () => {
  const types = Reflect.getMetadata('design:paramtypes', PlanDaysService);
  expect(types[3]).toBe(NotificationsService);
  expect(Reflect.getMetadata('design:paramtypes', WorkoutBuilderService)).toContain(
    NotificationsService,
  );
});

describe('which workout: only one on the first day, from today on, that has an open one', () => {
  const done = { completed_at: new Date(NOON) };
  const left = { skipped_at: new Date(NOON) };
  const missed = () => workout('w0', '2026-10-13T00:00:00Z');
  it.each<[string, any[], string, boolean]>([
    ["tomorrow's, today's is open", [workout('w1', TODAY), workout('w2', TOMORROW)], 'w2', false],
    ["tomorrow's, today's done", [workout('w1', TODAY, done), workout('w2', TOMORROW)], 'w2', true],
    [
      "tomorrow's, today's left out",
      [workout('w1', TODAY, left), workout('w2', TOMORROW)],
      'w2',
      true,
    ],
    ['a missed day', [missed()], 'w0', false],
    ['the next one, a missed day behind it', [missed(), workout('w2', TOMORROW)], 'w2', true],
    [
      'the later one of two',
      [workout('w1', TODAY), workout('w2', '2026-10-15T01:00:00Z')],
      'w2',
      true,
    ],
  ])('%s', async (_what, days, changed, told) => {
    const g = gym(NOON, days);
    expect(await g.sets(changed, 4)).toMatchObject({ changed: [changed] });
    expect([g.links(), (await g.phone()).length]).toEqual([told ? [changed] : [], Number(told)]);
  });

  it('many in one change: one notice, for the earlier one of the day that counts, and one read', async () => {
    const weeks = Array.from({ length: 15 }, (_, i) => new Date(Date.UTC(2026, 9, 20 + 7 * i)));
    const days = weeks.map((day, i) => workout(`t${i}`, day.toISOString()));
    const g = gym(NOON, [workout('second', '2026-10-20T17:00:00Z'), ...days]);
    const was = new Map(g.days.map((d: any) => [d.id, 'a'.repeat(64)]));
    await tellAll(g.prisma, g.notifications, { clientId: ANA, zone: LA, was });
    expect([g.links(), g.db.clientWorkoutAssignment.findMany.mock.calls.length]).toEqual([
      ['t0'],
      1,
    ]);
    await tellAll(g.prisma, undefined, { clientId: ANA, zone: LA, was });
  });

  // 14 October ends at 11:00 UTC in Auckland and at 10:00 UTC on the 15th in Honolulu.
  it.each([
    ['Pacific/Auckland', '2026-10-14T10:30:00Z', '2026-10-14T11:30:00Z'],
    ['Pacific/Honolulu', '2026-10-15T09:30:00Z', '2026-10-15T10:30:00Z'],
  ])(
    '%s: the day is the one that stands there, up to its midnight',
    async (zone, before, after) => {
      for (const [now, told] of [
        [before, ['w14']],
        [after, ['w15']],
      ] as const) {
        const g = gym(now, [workout('w14', TODAY), workout('w15', TOMORROW)], zone);
        await g.sets('w14', 4);
        await g.sets('w15', 4);
        expect([now, g.links()]).toEqual([now, told]);
      }
    },
  );
});

describe('only a save that wrote tells, and the save never waits for the notice or fails with it', () => {
  it('the same key again, a refused save and one that changes nothing tell nobody', async () => {
    const g = gym(NOON, [workout('w1', TODAY)]);
    const first = await g.sets('w1', 4, 'same');
    // Sent, and older than ten minutes: neither rule hides a second notice from here on.
    expect((await g.phone()).length).toBe(1);
    g.at(11);
    expect(await g.save('w1', { note: 'Other words' }, 'same')).toEqual(first);
    expect(await g.save('w1', { version: 'old', note: 'Saffron' })).toBe(409);
    expect(await g.sets('w1', 4)).toMatchObject({ changed: [] });
    g.ana.coach_id = 'coach-other';
    expect(await g.save('w1', { note: 'Saffron' })).toBe(403);
    expect([g.links(), (await g.phone()).length]).toEqual([['w1'], 1]);
  });

  it.each([
    ['this day', 'w1', []],
    ['this day and a later one', 'w0', ['w1']],
  ])(
    'taken off and added again as it was, in one save, on %s: it reads the same, nobody is told, also when it is taken back',
    async (_what, id, also) => {
      const g = gym(NOON, [workout('w0', YESTERDAY), workout('w1', TODAY)]);
      const { order: _order, ...again } = exercise(2, 'kettle-row');
      const { weight_lbs: _w, superset_group_id: _g, ...row } = again;
      const sent = { exercises: [{ from: 1 }, row], ...(also.length ? { also } : {}) };
      expect(await g.save(id, sent, 'c1')).toMatchObject({ changed: [id], stayed: also });
      expect(await g.undo('c1', [id], 'undo')).toEqual({ back: [id], stayed: [] });
      expect([g.links(), (await g.phone()).length]).toEqual([[], 0]);
    },
  );

  it('one save for many days: one notice, for the workout the client does next, and none for the same key again', async () => {
    const days = [workout('w0', YESTERDAY), workout('w2', TOMORROW), workout('w1', TODAY)];
    const g = gym(NOON, days);
    const sent = { exercises: [{ from: 1, sets: 4 }, { from: 2 }], also: ['w2', 'gone', 'w1'] };
    const first = await g.save('w0', sent, 'same');
    expect(first).toMatchObject({ changed: ['w0', 'w2', 'w1'], stayed: ['gone'] });
    const { dayText } = jest.requireActual('../src/workout-builder/plan-day-edits');
    expect(g.world.rows.map((push) => push.context)).toEqual([
      { workoutUpdated: { assignmentId: 'w1', was: dayText(ROWS, null) } },
    ]);
    expect([g.links(), (await g.phone()).length]).toEqual([['w1'], 1]);
    g.at(11);
    expect(await g.save('w0', sent, 'same')).toEqual(first);
    // Today's keeps its own number of sets, so tomorrow's change is not told.
    g.at(22);
    const [one, two] = g.days[2].snapshot.exercises_json;
    await g.save('w1', { exercises: [{ from: one.order, sets: 5 }, { from: two.order }] });
    g.at(44);
    const more = await g.save('w0', {
      exercises: [{ from: 3, sets: 6 }, { from: 4 }],
      also: ['w1', 'w2'],
    });
    expect(more).toMatchObject({ changed: ['w0', 'w2'], stayed: ['w1'] });
    expect([g.links(), (await g.phone()).length]).toEqual([['w1', 'w1'], 2]);
  });

  it('a change taken back: at once nothing is sent; later one notice for one tap, and none for the same key again', async () => {
    const g = gym(NOON, [workout('w2', TOMORROW), workout('w1', TODAY)]);
    const [ids, both] = [['w2', 'gone', 'w1'], { back: ['w2', 'w1'], stayed: ['gone'] }];
    const sent = { exercises: [{ from: 1, sets: 4 }, { from: 2 }], also: ['w1'] };
    await g.save('w2', sent, 'first');
    expect(await g.undo('first', ids, 'undo')).toEqual(both);
    expect([g.links(), await g.phone()]).toEqual([['w1'], []]);
    g.at(20);
    const again = { ...sent, exercises: [{ from: 5, sets: 4 }, { from: 6 }] };
    await g.save('w2', again, 'second');
    expect((await g.phone()).length).toBe(1);
    for (const [minute, change, reads] of [
      [40, 'second', 2], // the days, and the open ones for the notice
      [60, 'second', 1],
      [80, 'first', 1], // no day has this change as its latest one any more
    ] as const) {
      g.at(minute);
      const read = g.db.clientWorkoutAssignment.findMany.mockClear();
      const out = await g.undo(change, ids, `undo ${change}`);
      expect(out).toEqual(change === 'second' ? both : { back: [], stayed: ids });
      expect([minute, read.mock.calls.length]).toEqual([minute, reads]);
      expect([minute, g.links().length, (await g.phone()).length]).toEqual([minute, 3, 2]);
    }
  });

  it('the note alone is a change', async () => {
    const g = gym(NOON, [workout('w1', TODAY)]);
    await g.save('w1', { note: 'Saffron, go slow' });
    expect([g.links(), (await g.phone()).length]).toEqual([['w1'], 1]);
  });

  it('a notice that fails: the save is answered, no push without its row, and the log has no word of it', async () => {
    const g = gym(NOON, [workout('w1', TODAY)]);
    g.db.notification.create.mockRejectedValueOnce(new TypeError('Quillfeather for Ana Lee'));
    expect(await g.sets('w1', 4)).toMatchObject({ changed: ['w1'] });
    expect(await g.phone()).toEqual([]);
    expect(log.join('\n')).toContain(`kind=${UPDATED} error=TypeError`);
    expect(log.join('\n')).not.toMatch(PRIVATE);
  });
});

it('one in ten minutes for one workout; another workout has its own', async () => {
  const g = gym(NOON, [workout('w1', TODAY), workout('w2', '2026-10-15T01:00:00Z')]);
  const told: number[] = [];
  for (const [minute, id, count] of [
    [0, 'w1', 4],
    [5, 'w2', 4],
    [9, 'w1', 5],
    [11, 'w1', 6],
  ] as const) {
    g.at(minute);
    await g.sets(id, count);
    told.push(g.inbox.length, (await g.phone()).length);
  }
  expect(told).toEqual([1, 1, 2, 2, 2, 2, 3, 3]);
});

describe('at night, with quiet hours picked until 08:00: held, and asked again when it goes', () => {
  it.each<[string, number[], number]>([
    ['three changes', [4, 5, 6], 1],
    ['the second and the third put back', [4, 5, 4], 1],
    ['all put back', [4, 5, 3], 0],
  ])('22:00, 22:30 and 23:00, %s', async (_what, counts, sent) => {
    const g = gym(NIGHT, [workout('w1', TOMORROW)]);
    for (const [i, count] of counts.entries()) {
      g.at(30 * i);
      await g.sets('w1', count);
      expect(await g.phone()).toEqual([]);
    }
    expect([g.inbox.length, g.world.rows.length]).toEqual([1, 1]);
    expect((await g.phone('2026-10-15T14:59:00Z')).length).toBe(0);
    expect((await g.phone(MORNING)).length).toBe(sent);
    expect(g.inbox.length).toBe(1);
  });

  type Gym = ReturnType<typeof gym>;
  const w1 = (g: Gym) => g.days[0];
  it.each<[string, (g: Gym) => unknown, number]>([
    ['nothing else happens', () => undefined, 1],
    ['put back in part', async (g) => (await g.save('w1', { note: 'Hi' })) && g.sets('w1', 3), 1],
    ['finished', (g) => (w1(g).completed_at = new Date()), 0],
    ['left out', (g) => (w1(g).skipped_at = new Date()), 0],
    ['moved to a later day', (g) => (w1(g).scheduled_for = new Date('2026-10-17T00:00:00Z')), 1],
    ['moved to a day that is over', (g) => (w1(g).scheduled_for = new Date(TODAY)), 0],
    ['taken off the plan', (g) => g.days.pop(), 0],
    ["no longer this client's", (g) => (w1(g).client_id = 'client-other'), 0],
    ['the client has no coach now', (g) => (g.ana.coach_id = null), 1],
    ['the client deleted', (g) => (g.ana.deleted_at = new Date()), 0],
    ['the client asked to be deleted', (g) => (g.ana.deletion_scheduled_at = new Date()), 0],
    ['the client became a coach', (g) => (g.ana.role = 'coach'), 0],
    ['locked out for a payment', (g) => g.locks.push({ id: 'lock' }), 0],
    ['Mute all on', (g) => (g.world.prefs[ANA].muted = true), 0],
  ])('%s', async (_what, meanwhile, sent) => {
    process.env.FEATURE_DUNNING_V2 = 'true';
    const g = gym(NIGHT, [workout('w1', TOMORROW)]);
    await g.sets('w1', 4);
    await meanwhile(g);
    expect((await g.phone(MORNING)).length).toBe(sent);
    expect([g.inbox.length, g.world.rows[0].status]).toEqual([1, sent ? 'sent' : 'dropped']);
  });

  it('the lockout counts only while its switch is on', async () => {
    delete process.env.FEATURE_DUNNING_V2;
    const g = gym(NIGHT, [workout('w1', TOMORROW)]);
    g.locks.push({ id: 'lock' });
    await g.sets('w1', 4);
    expect((await g.phone(MORNING)).length).toBe(1);
  });

  it("changed at 22:00, but the workout was that day's: the row, no push the morning after", async () => {
    const g = gym(NIGHT, [workout('w1', TODAY)]);
    await g.sets('w1', 4);
    expect([g.links(), await g.phone(MORNING)]).toEqual([['w1'], []]);
  });

  it('a read that fails once is no answer: the push waits and goes on the next pass', async () => {
    const g = gym(NIGHT, [workout('w1', TOMORROW)]);
    await g.sets('w1', 4);
    g.db.clientWorkoutAssignment.findFirst.mockRejectedValueOnce(new Error('gone'));
    expect(await g.phone(MORNING)).toEqual([]);
    expect(g.world.rows[0].status).toBe('pending');
    expect((await g.phone('2026-10-15T15:30:00Z')).length).toBe(1);
  });
});

it('what the push kept is read back strictly: an id and 64 hex characters, or nothing', () => {
  const [assignmentId, was] = ['w1', 'a'.repeat(64)];
  const read = (workoutUpdated: unknown) => asHeldPushSource({ workoutUpdated });
  expect(read({ assignmentId, was })).toEqual({ workoutUpdated: { assignmentId, was } });
  for (const kept of [{ assignmentId }, { was }, { assignmentId, was: `${was}a` }, 'w1', null]) {
    expect(read(kept)).toEqual({});
  }
});

it.each([
  ['Mute all on', { muted: true }, 0],
  ['Workout reminders off', { workout_reminder_push: false, workout_reminder_inapp: false }, 1],
])('%s: the row stays', async (_what, prefs, pushes) => {
  const g = gym(NOON, [workout('w1', TODAY)]);
  Object.assign(g.world.prefs[ANA], prefs);
  await g.sets('w1', 4);
  expect([g.links(), (await g.phone()).length]).toEqual([['w1'], pushes]);
});

it.each([
  ['Strength foundations (copy)', 'Strength foundations'],
  ['Strength foundations (copy) (copy)', 'Strength foundations'],
  ['Strength foundations (copy) (copy) (copy)', 'Strength foundations'],
  ['Strength foundations (Copy)', 'Strength foundations (Copy)'],
  ['Strength (copy) foundations', 'Strength (copy) foundations'],
  ['Strength foundations', 'Strength foundations'],
  ['(copy)', '(copy)'],
  [' (copy)', ' (copy)'],
])('the name a client reads of %j is %j', (name, read) => {
  expect(jest.requireActual('../src/workout-builder/program-name').nameForClient(name)).toBe(read);
});
