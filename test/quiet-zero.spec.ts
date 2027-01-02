/**
 * QUIET-ZERO (owner #DYN-E121): nobody has quiet hours unless they picked them in the app. The real
 * NotificationsService and the real push outbox over the in-memory outbox; Expo is mocked.
 *
 * Red on the server before: every push of the night (21:00-08:00) waited for 08:00, whatever the person had picked.
 */
import { Logger } from '@nestjs/common';
import type { ExpoPushClient } from '../src/notifications/push/push-delivery.service';
import { PushDeliveryService } from '../src/notifications/push/push-delivery.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { CoachAlertEmitter } from '../src/notifications/emitters/coach-alert.emitter';
import { MessageReceivedEmitter } from '../src/notifications/emitters/message-received.emitter';
import { clockWindowEnd } from '../src/notifications/local-time';
import { briefSendTime } from '../src/coach/brief/coach-brief.scheduler';
import { pushOutboxWorld } from './utils/push-outbox-fake';

const LA = 'America/Los_Angeles';
const ME = 'u-1';
const NIGHT = new Date('2026-06-03T06:00:00Z'); // 23:00 in Los Angeles, June 2
const MORNING = new Date('2026-06-03T15:00:00Z'); // 08:00 there, June 3
const ZONE = { timezone: LA, timezone_updated_at: NIGHT };
const PICKED = {
  ...ZONE,
  quiet_hours_enabled: true,
  quiet_hours_start: '22:00',
  quiet_hours_end: '06:30',
};
const PICKED_END = new Date('2026-06-03T13:30:00Z'); // 06:30 there

function world(prefs: Record<string, unknown> | null, at = NIGHT) {
  const clock = { at };
  const w = pushOutboxWorld({
    now: () => clock.at,
    tokens: { [ME]: 'ExponentPushToken[quietzero000000000001]' },
    prefs: prefs ? { [ME]: { ...prefs } } : {},
  });
  const sent: string[] = [];
  const client = {
    send: jest.fn(async (m: Array<{ body?: string }>) =>
      m.map((x) => {
        sent.push(String(x.body));
        return { status: 'ok' as const, id: `t-${sent.length}` };
      }),
    ),
    getReceipts: jest.fn(async () => ({})),
  } as unknown as ExpoPushClient;
  class Clocked extends PushDeliveryService {
    protected now(): Date {
      return new Date(clock.at.getTime());
    }
  }
  const inbox: Array<Record<string, unknown>> = [];
  const db = Object.assign(Object.create(w.db), {
    notification: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async (a: { data: Record<string, unknown> }) => {
        inbox.push(a.data);
        return { id: `n-${inbox.length}`, ...a.data };
      }),
    },
    userBlock: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
      count: jest.fn(async () => 0),
    },
  });
  const save = (data: object) => Object.assign((w.prefs[ME] ??= {}), data);
  db.notificationPreferences = {
    ...w.db.notificationPreferences,
    update: jest.fn(async (a: { data: object }) => save(a.data)),
    upsert: jest.fn(async (a: { update: object }) => save(a.update)),
  };
  db.$transaction = jest.fn(async (fn: (tx: unknown) => Promise<unknown>) => fn(db));
  const delivery = new Clocked(db, client);
  delivery.autoDrain = false;
  const svc = new NotificationsService(db, undefined, undefined, delivery);
  /** The minute job at this moment. */
  const sweepAt = async (d: Date) => {
    clock.at = d;
    await delivery.sweep();
    return sent.length;
  };
  return { ...w, clock, svc, sent, inbox, sweepAt };
}

const message = (svc: NotificationsService) =>
  new MessageReceivedEmitter(svc).emit(ME, {
    senderName: 'Coach K',
    threadId: 't-1',
    senderId: 'c-1',
  });
const push = (svc: NotificationsService, kind: string, over: Record<string, unknown> = {}) =>
  svc.sendPush({ user_id: ME, kind, body: 'Body', deep_link: 'tgp://x', ...over } as never);

beforeAll(() => {
  for (const level of ['warn', 'error', 'log'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterAll(() => jest.restoreAllMocks());

describe('nothing picked: every push goes at once', () => {
  it.each([
    [
      'the stored 22:00 to 06:00 that nobody chose',
      { ...ZONE, quiet_hours_start: '22:00', quiet_hours_end: '06:00' },
    ],
    ['quiet hours off', { ...PICKED, quiet_hours_enabled: false }],
  ])('a coach message at 11 pm rings at 11 pm (%s)', async (_name, prefs) => {
    const w = world(prefs);
    await message(w.svc);
    expect(w.rows).toMatchObject([{ not_before: NIGHT, deferred_reason: null }]);
    expect(await w.sweepAt(NIGHT)).toBe(1);
  });

  it('a push of the other path (pushToUser) at 11 pm goes at 11 pm', async () => {
    const w = world(ZONE);
    await w.svc.pushToUser(ME, 'Title', 'Body', { kind: 'message_received' });
    expect(await w.sweepAt(NIGHT)).toBe(1);
  });
});

describe('picked quiet hours: only the sound waits, until their own end', () => {
  it('the inbox row is there at once, the push at 6:30 am and not before', async () => {
    const w = world(PICKED);
    await message(w.svc);
    expect(w.inbox.filter((n) => n.channel === 'inapp')).toHaveLength(1);
    expect(w.rows).toMatchObject([{ not_before: PICKED_END, deferred_reason: 'quiet_hours' }]);
    expect(await w.sweepAt(new Date(PICKED_END.getTime() - 60_000))).toBe(0);
    expect(await w.sweepAt(PICKED_END)).toBe(1);
  });

  it('a push at 9:30 pm, before their start, goes at once', async () => {
    const at = new Date('2026-06-03T04:30:00Z');
    const w = world(PICKED, at);
    await message(w.svc);
    expect(await w.sweepAt(at)).toBe(1);
  });

  it('hours in the middle of the day hold too', async () => {
    const noon = new Date('2026-06-02T19:10:00Z'); // 12:10
    const w = world({ ...PICKED, quiet_hours_start: '12:00', quiet_hours_end: '13:15' }, noon);
    await message(w.svc);
    expect(w.rows[0].not_before).toEqual(new Date('2026-06-02T20:15:00Z'));
  });

  it('picked while a push waited for another reason: read again when it goes', async () => {
    const w = world(ZONE);
    await message(w.svc);
    Object.assign(w.prefs[ME], PICKED);
    expect(await w.sweepAt(NIGHT)).toBe(0);
    expect(w.rows).toMatchObject([
      { status: 'pending', not_before: PICKED_END, deferred_reason: 'quiet_hours', attempts: 0 },
    ]);
  });

  it('moved away from now while a push waits: it rings, and so does the next message', async () => {
    const w = world(PICKED);
    await message(w.svc);
    await w.svc.updatePreferences(ME, {
      quiet_hours_enabled: true,
      quiet_hours_start: '01:00',
      quiet_hours_end: '06:00',
    });
    expect(await w.sweepAt(new Date(NIGHT.getTime() + 60_000))).toBe(1);
    w.clock.at = new Date(NIGHT.getTime() + 180_000); // past the minute in which two of one chat ring once
    await message(w.svc);
    expect(await w.sweepAt(w.clock.at)).toBe(2);
  });

  it('moved, and still around now: it waits for the new end', async () => {
    const w = world(PICKED);
    await message(w.svc);
    await w.svc.updatePreferences(ME, {
      quiet_hours_enabled: true,
      quiet_hours_start: '22:00',
      quiet_hours_end: '05:30',
    });
    expect(await w.sweepAt(NIGHT)).toBe(0);
    expect(w.rows[0]).toMatchObject({ deferred_reason: 'quiet_hours', attempts: 0 });
    expect(await w.sweepAt(new Date(PICKED_END.getTime() - 60 * 60_000))).toBe(1);
  });

  it('a person who lands in another zone hears it at their end there', async () => {
    const w = world(PICKED);
    await message(w.svc);
    w.clock.at = new Date('2026-06-03T10:40:00Z'); // 06:40 in New York, 03:40 in Los Angeles
    await w.svc.setTimeZone(ME, 'America/New_York');
    expect(await w.sweepAt(w.clock.at)).toBe(1);
  });

  it('the reminder an hour before a session, an urgent alert and a session soon after their end still ring', async () => {
    const w = world(PICKED);
    await push(w.svc, NotificationKind.BOOKING_REMINDER_1H);
    await push(w.svc, NotificationKind.COACH_ALERT, { urgent: true, dedupe_key: 'a' });
    await push(w.svc, NotificationKind.BOOKING_CANCELLED, {
      dedupe_key: 'b',
      context: { scheduledAt: '2026-06-03T15:00:00Z' }, // 08:00, within two hours of 06:30
    });
    await push(w.svc, NotificationKind.BOOKING_CANCELLED, {
      dedupe_key: 'c',
      context: { scheduledAt: '2026-06-03T23:00:00Z' }, // 16:00: it can wait
    });
    expect(w.rows.map((r) => r.deferred_reason)).toEqual([null, null, null, 'quiet_hours']);
  });
});

describe('reminders TGP makes up keep to 8 am to 9 pm, as their own schedule', () => {
  it.each([
    NotificationKind.NUDGE_MISSED_CHECKIN,
    NotificationKind.NUDGE_INACTIVE,
    NotificationKind.TRIAL_ENDING,
    NotificationKind.DUNNING_BLOCKER,
  ])('%s at 11 pm waits for 8 am, with nothing picked', async (kind) => {
    const w = world(ZONE);
    await push(w.svc, kind);
    expect(w.rows).toMatchObject([{ not_before: MORNING, deferred_reason: 'daytime' }]);
    expect(await w.sweepAt(new Date(NIGHT.getTime() + 60_000))).toBe(0); // the sweep leaves it
    expect(w.rows[0].not_before).toEqual(MORNING);
    expect(await w.sweepAt(MORNING)).toBe(1);
  });

  it('a coach alert of the nightly run waits for 8 am, a critical safety alert does not', async () => {
    const w = world(ZONE);
    const alerts = new CoachAlertEmitter(w.svc);
    const base = { coachId: ME, message: 'm', clientUserId: 'x' };
    await alerts.emit({
      ...base,
      alertId: '1',
      alertType: 'risk_red_transition',
      severity: 'warning',
    } as never);
    await alerts.emit({
      ...base,
      alertId: '2',
      alertType: 'community_text_safety',
      severity: 'critical',
    } as never);
    expect(w.rows.map((r) => r.deferred_reason)).toEqual(['daytime', null]);
  });

  it('with quiet hours picked it goes at the first moment that fits both', async () => {
    const late = { ...PICKED, quiet_hours_end: '10:00' };
    const w = world(late);
    await push(w.svc, NotificationKind.NUDGE_INACTIVE);
    expect(w.rows[0].not_before).toEqual(new Date('2026-06-03T17:00:00Z')); // 10:00
  });

  it('hours over the whole day leave no such moment: their own end decides', async () => {
    const w = world({ ...PICKED, quiet_hours_start: '07:00', quiet_hours_end: '22:00' }, MORNING);
    await push(w.svc, NotificationKind.NUDGE_INACTIVE);
    const end = new Date('2026-06-04T05:00:00Z'); // 22:00
    expect(w.rows[0].not_before).toEqual(end);
    expect(await w.sweepAt(end)).toBe(1);
  });
});

describe('pushes the server before is holding tonight', () => {
  it('go with the first run of the minute job, one with hours picked stays', async () => {
    const held = {
      kind: 'message_received',
      status: 'pending',
      not_before: MORNING,
      deferred_reason: 'quiet_hours',
    };
    for (const [prefs, n] of [
      [ZONE, 1],
      [null, 1],
      [PICKED, 0],
    ] as const) {
      const w = world(prefs);
      await w.db.pushOutbox.create({
        data: {
          ...held,
          user_id: ME,
          collapse_key: 'k',
          title: 'T',
          body: 'B',
          data: {},
          time_zone: LA,
        },
      });
      expect(await w.sweepAt(NIGHT)).toBe(n);
    }
  });

  it('one of a message older than 24 hours rings no more; the message stays in the app', async () => {
    const w = world(ZONE);
    const ages = { fresh: 23 * 60 + 59, old: 24 * 60 + 1 };
    for (const [collapse_key, minutes] of Object.entries(ages)) {
      const created_at = new Date(NIGHT.getTime() - minutes * 60_000);
      await w.db.pushOutbox.create({
        data: {
          ...{ user_id: ME, kind: 'message_received', title: 'T', body: 'B', data: {} },
          ...{ collapse_key, created_at, not_before: MORNING, deferred_reason: 'quiet_hours' },
        },
      });
    }
    expect(await w.sweepAt(NIGHT)).toBe(1);
    expect(w.rows.map((r) => [r.collapse_key, r.status])).toEqual([
      ['fresh', 'sent'],
      ['old', 'dropped'],
    ]);
  });
});

describe('GET and PATCH /notifications/preferences', () => {
  const prefsWorld = (saved: Record<string, unknown> | null) => {
    let row = saved ? { user_id: ME, ...saved } : null;
    const table = {
      findUnique: jest.fn(async () => row),
      update: jest.fn(async (a: { data: object }) => (row = { user_id: ME, ...row, ...a.data })),
    };
    const db: Record<string, unknown> = {
      notificationPreferences: table,
      user: { findUnique: jest.fn(async () => ({ role: 'client' })) },
      $transaction: jest.fn(
        async (fn: (tx: unknown) => Promise<unknown>): Promise<unknown> => fn(db),
      ),
    };
    return { svc: new NotificationsService(db as never), row: () => row };
  };
  const off = { quiet_hours_enabled: false, quiet_hours_start: '22:00', quiet_hours_end: '06:00' };
  const code = (p: Promise<unknown>) =>
    p.then(
      () => 'saved',
      (e) => [e.getStatus(), e.getResponse().code, e.getResponse().message],
    );

  it('nobody has quiet hours before they pick some', async () => {
    expect(await prefsWorld(null).svc.getPreferences(ME)).toMatchObject({
      quiet_hours_enabled: false,
    });
  });

  it('on with both times, off alone', async () => {
    const w = prefsWorld(off);
    await w.svc.updatePreferences(ME, {
      quiet_hours_enabled: true,
      quiet_hours_start: '21:30',
      quiet_hours_end: '07:15',
    });
    expect(w.row()).toMatchObject({
      quiet_hours_enabled: true,
      quiet_hours_start: '21:30',
      quiet_hours_end: '07:15',
    });
    await w.svc.updatePreferences(ME, { quiet_hours_enabled: false });
    expect(w.row()).toMatchObject({ quiet_hours_enabled: false, quiet_hours_start: '21:30' });
  });

  it('an app that does not know the field turns nothing on', async () => {
    const w = prefsWorld(off);
    await w.svc.updatePreferences(ME, {
      quiet_hours_start: '20:00',
      quiet_hours_end: '20:00',
      muted: false,
    });
    expect(w.row()).toMatchObject({ quiet_hours_enabled: false });
  });

  it('the same start and end, or on without both times, is refused with a plain sentence', async () => {
    const same = [400, 'QUIET_HOURS_SAME', 'Pick two different times for your quiet hours.'];
    const w = prefsWorld(off);
    const on = { quiet_hours_enabled: true, quiet_hours_start: '22:00' };
    expect(await code(w.svc.updatePreferences(ME, { ...on, quiet_hours_end: '22:00' }))).toEqual(
      same,
    );
    expect(await code(w.svc.updatePreferences(ME, on))).toEqual([
      400,
      'QUIET_HOURS_TIMES_MISSING',
      'Pick a start and an end for your quiet hours.',
    ]);
    expect(w.row()).toMatchObject(off);
    const set = prefsWorld({ ...off, quiet_hours_enabled: true });
    expect(await code(set.svc.updatePreferences(ME, { quiet_hours_end: '22:00' }))).toEqual(same);
  });
});

describe('the clock of the person', () => {
  const end = (now: string, start: string, stop: string, tz = LA) =>
    clockWindowEnd(new Date(now), tz, start, stop)?.toISOString() ?? null;

  it('over midnight, from both sides, and outside', () => {
    expect(end('2026-06-03T06:00:00Z', '22:00', '06:30')).toBe('2026-06-03T13:30:00.000Z');
    expect(end('2026-06-03T08:00:30Z', '22:00', '06:30')).toBe('2026-06-03T13:30:00.000Z');
    expect(end('2026-06-03T13:30:00Z', '22:00', '06:30')).toBeNull();
    expect(end('2026-06-03T04:59:59Z', '22:00', '06:30')).toBeNull();
  });

  it('in the nights the clocks change it is still their own end', () => {
    // March 14, 2027: 2:00 becomes 3:00 in Los Angeles; the night is an hour shorter.
    expect(end('2027-03-14T07:00:00Z', '22:00', '07:00')).toBe('2027-03-14T14:00:00.000Z');
    expect(end('2027-03-14T07:00:00Z', '22:00', '02:30')).toBe('2027-03-14T10:00:00.000Z'); // 2:30 does not exist
    // November 7, 2027: 2:00 becomes 1:00; the night is an hour longer.
    expect(end('2027-11-07T06:00:00Z', '22:00', '07:00')).toBe('2027-11-07T15:00:00.000Z');
    // Half-hour change (Lord Howe Island, April 4, 2027).
    expect(end('2027-04-03T12:00:00Z', '22:00', '07:00', 'Australia/Lord_Howe')).toBe(
      '2027-04-03T20:30:00.000Z',
    );
  });
});

describe("the coach's brief", () => {
  it.each([
    ['06:30', '06:30'],
    ['22:15', '22:15'],
    ['08:00', '08:00'],
    ['05:00', '08:00'], // the column's default: nobody picked it
  ])('a saved %s goes at %s', (saved, goes) => expect(briefSendTime(saved)).toBe(goes));
});
