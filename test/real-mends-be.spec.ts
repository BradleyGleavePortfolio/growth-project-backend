// REAL-MENDS: the bell shows no mail receipts, and the automatic nudge says the first name, starts with a
// capital letter and never comes before the client's own rhythm of check-ins is over.
import { NotificationKind } from '../src/notifications/notification-kind';
import { NotificationsService } from '../src/notifications/notifications.service';
import { nudgeCopyFor } from '../src/notifications/nudges/copy';
import { NudgeDetectorService } from '../src/notifications/nudges/nudge-detector.service';
import { NudgeEngineService } from '../src/notifications/nudges/nudge-engine.service';
import { NudgeTriggerType } from '../src/notifications/nudges/nudge.types';
import { givenPieces } from '../src/packages/given-pieces';
import { whereMatches } from './utils/notification-where';
import { stub } from './utils/trial-fakes';

type Args<T extends abstract new (...args: never[]) => unknown> = ConstructorParameters<T>;

describe('the bell', () => {
  it('neither counts nor lists the receipt of a mail, old rows too, and the record stays', async () => {
    const row = (id: string, kind: string, channel: string) => ({
      ...{ id, kind, channel, user_id: 'dana', deep_link: null, payload: null },
      ...{ read_at: null, inbox_hidden: false, created_at: new Date() },
    });
    const stored = [
      row('receipt', NotificationKind.COACH_DIGEST, 'email'),
      row('old receipt', NotificationKind.CLIENT_DIGEST, 'email'),
      row('draft sent by the coach', NotificationKind.BUILD_WEEK_DAY_UNLOCKED, 'email'),
      row('sale', NotificationKind.COACH_NEW_PURCHASE, 'inapp'),
    ];
    const hits = (a: { where: unknown }) => stored.filter((r) => whereMatches(r, a.where));
    const prisma = {
      user: { findUnique: async () => ({ role: 'student' }) },
      notification: {
        findMany: async (a: { where: unknown }) => hits(a),
        count: async (a: { where: unknown }) => hits(a).length,
      },
    };
    const inbox = new NotificationsService(stub<Args<typeof NotificationsService>[0]>(prisma));
    const list = await inbox.listNotifications('dana', {});
    const shown = ['draft sent by the coach', 'sale'];
    expect(list.items.map((n) => n.id)).toEqual(shown);
    expect([list.unreadCount, await inbox.getUnreadCount('dana')]).toEqual([2, 2]);
    expect(stored).toHaveLength(4);
  });
});

describe('the words of the automatic nudge', () => {
  it.each(Object.values(NudgeTriggerType))('%s starts with a capital letter without a name', (t) => {
    expect(nudgeCopyFor(t).body).toMatch(/^[A-Z]/);
    expect(nudgeCopyFor(t, { first_name: 'Ruth' }).body).toMatch(/^Ruth, [a-z]/);
  });

  it.each([
    ['Ruth Meyer', "Ruth, your space is here when you're ready."],
    ['ruth@rig.test', "Your space is here when you're ready."],
    [null, "Your space is here when you're ready."],
  ])('stored name %s: the nudge, also one that waited for the morning', async (name, words) => {
    const sent: string[] = [];
    const waiting = { trigger_type: NudgeTriggerType.MISSED_CHECKIN, signal_key: 'k' };
    const prisma = {
      user: { findUnique: async () => ({ name, email: 'ruth@rig.test' }) },
      nudgeLog: {
        ...{ create: async () => ({ id: 'log' }), update: async () => ({}) },
        findFirst: async () => null,
        findMany: async () => [{ id: 'log-2', user_id: 'ruth', ...waiting }],
      },
    };
    const notifications = {
      getPreferences: async () => ({ timezone: 'America/Los_Angeles' }),
      createNotification: async (n: { body: string }) => sent.push(n.body),
      pushToUser: async (_id: string, _title: string, body: string) => {
        sent.push(body);
        return { delivered: true };
      },
    };
    const engine = new NudgeEngineService(
      stub<Args<typeof NudgeEngineService>[0]>(prisma),
      stub<Args<typeof NudgeEngineService>[1]>(notifications),
    );
    const noon = new Date('2027-01-04T20:00:00Z');
    await engine.process({ user_id: 'ruth', ...waiting }, noon);
    await engine.reprocessDeferred(noon);
    expect(sent).toHaveLength(4);
    for (const body of sent) expect(body.startsWith(words)).toBe(true);
  });
});

describe("the client's own rhythm of check-ins", () => {
  const scan = async (days: string[], now: string) => {
    const dates = days.map((d) => new Date(d)).sort((a, b) => +b - +a);
    const rows = dates.map((date) => ({ user_id: 'ruth', date, logged_at: date }));
    const detector = new NudgeDetectorService(
      stub<Args<typeof NudgeDetectorService>[0]>({
        user: {
          findMany: async ({ where }: { where: { profile?: unknown } }) =>
            where.profile ? [] : [{ id: 'ruth', name: 'Ruth' }],
        },
        checkIn: {
          groupBy: async () => [
            { user_id: 'ruth', _max: { date: dates[0], logged_at: dates[0] } },
          ],
          findMany: async () => rows,
        },
        notification: { groupBy: async () => [] },
        notificationPreferences: { findMany: async () => [] },
        coachSubscription: { findMany: async () => [] },
        clientPurchase: { findMany: async () => [] },
      }),
    );
    return (await detector.scanAll(new Date(now))).map((c) => c.trigger_type);
  };
  const { MISSED_CHECKIN, STREAK_BROKEN, INACTIVE } = NudgeTriggerType;
  const december = (...days: number[]) =>
    days.map((d) => `2026-12-${String(d).padStart(2, '0')}`);
  const DAILY = december(20, 21, 22, 23, 24, 25, 26, 27, 28);
  // Mondays, Wednesdays and Fridays; the last one is Friday the 18th.
  const THREE_A_WEEK = december(2, 4, 7, 9, 11, 14, 16, 18);
  const SUNDAYS = december(6, 13, 20);

  it.each([
    ['every day, the next day is not over', DAILY, '2026-12-29T20:00:00Z', []],
    ['every day, one whole day without', DAILY, '2026-12-30T20:00:00Z', [STREAK_BROKEN, MISSED_CHECKIN]],
    ['every day, one whole day without, but it is 7 in the morning: the 8 o\'clock scan decides', DAILY, '2026-12-30T15:00:00Z', []],
    ['three a week, the Monday is not over', THREE_A_WEEK, '2026-12-21T20:00:00Z', []],
    ['three a week, the Monday went by', THREE_A_WEEK, '2026-12-22T20:00:00Z', [MISSED_CHECKIN]],
    ['every Sunday, the Thursday between', SUNDAYS, '2026-12-24T20:00:00Z', []],
    ['every Sunday, the next Sunday is not over', SUNDAYS, '2026-12-27T20:00:00Z', []],
    ['every Sunday, the Sunday went by', SUNDAYS, '2026-12-28T20:00:00Z', [INACTIVE]],
    ['one check-in so far', december(20), '2026-12-22T20:00:00Z', [MISSED_CHECKIN]],
    ['daily with one holiday of 8 days', december(10, 18, 19, 20, 21, 22, 23), '2026-12-25T20:00:00Z', [MISSED_CHECKIN]],
  ])('%s', async (_who, days, now, nudges) => {
    expect(await scan(days, now)).toEqual(nudges);
  });
});

describe('what the coach reads of a package that is still to come', () => {
  it('a program chosen for "Right away" that follows the gentle one says its day; the rest stays as it was', async () => {
    const soon = new Date(Date.now() + 40 * 86_400_000);
    const day = new Intl.DateTimeFormat('en-US', {
      ...{ timeZone: 'America/New_York', month: 'short', day: 'numeric' },
    }).format(soon);
    const drop = (id: string, title: string | null, cadence_kind: string, fire_at: Date | null) => ({
      ...{ id, client_purchase_id: 'p', status: 'pending', asset_type: 'workout_program', asset_id: 'a' },
      ...{ display_title: title, cadence_kind, fire_at, client_purchase: { client_user_id: 'tess' } },
    });
    const prisma = {
      scheduledDrop: {
        findMany: async () => [
          drop('moved', 'Knee friendly', 'immediate', soon),
          drop('this minute', null, 'immediate', new Date(0)),
          drop('day 6', 'Check-in', 'relative_to_purchase', soon),
        ],
      },
      notificationPreferences: {
        findUnique: async () => ({ timezone: 'America/New_York', timezone_updated_at: new Date(0) }),
      },
    };
    const pieces = await givenPieces(stub<Parameters<typeof givenPieces>[0]>(prisma), ['p']);
    expect(pieces('p').coming).toEqual([`Knee friendly on ${day}`, 'program', 'Check-in']);
  });
});
