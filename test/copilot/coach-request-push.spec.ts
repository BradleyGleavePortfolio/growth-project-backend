/**
 * COACH-REQUEST-PUSH-BE (#ALM-E233): a client sends a request, and the coach's phone rings once, with words that say
 * nothing of it, and opens the drafts. Driven for real over in-memory tables: CopilotService.send, NotificationsService
 * and the push outbox worker (Expo mocked). Only Date is faked. Made-up people. The live cases are in
 * test/rls/coach-request-push.spec.ts.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { Expo } from 'expo-server-sdk';
import { CopilotModule } from '../../src/copilot/copilot.module';
import { CopilotService } from '../../src/copilot/copilot.service';
import { NotificationsModule } from '../../src/notifications/notifications.module';
import { NotificationsService } from '../../src/notifications/notifications.service';
import type { ExpoPushClient } from '../../src/notifications/push/expo-push-client';
import { asHeldPushSource } from '../../src/notifications/push/held-push-source';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import type { PrismaService } from '../../src/prisma.service';
import { egressWithGrants } from '../ai-egress/ai-egress.fakes';
import { PICKED_21_TO_8 } from '../utils/picked-hours';
import { matches, pushOutboxWorld } from '../utils/push-outbox-fake';
import { stub } from '../utils/trial-fakes';

const [KIM, LEE, MAYA, BEN] = ['coach-kim', 'coach-lee', 'client-maya', 'client-ben'];
const KIND = 'coach_request_waiting';
const LINK = 'tgp://coach/roman-drafts';
const WORDS = {
  title: 'Client request',
  body: 'A client is waiting for your answer. Open the app to see it.',
};
// What no push, row or log line may hold: a person, what is asked for, why.
const PRIVATE = /maya|ben|kim|marigold|saffron|kcal|2100|knee|client-|coach-kim/i;
const LA = 'America/Los_Angeles';
const NOON = '2026-10-14T19:00:00Z';
const NIGHT = '2026-10-15T06:00:00Z'; // 23:00 in Los Angeles
const SEVEN = '2026-10-15T14:00:00Z'; // 07:00 there
const EIGHT = '2026-10-15T15:00:00Z'; // 08:00 there
const MINUTE = 60_000;
const WEEK = 7 * 24 * 60 * MINUTE;

type Draft = Record<string, any> & { id: string; status: string; created_at: Date };

/** Coach Kim, who picked quiet hours, with two clients, each of whom gets suggestions from Roman and taps Send. */
function studio(now: string, prefs: Record<string, unknown> | null = {}) {
  jest.setSystemTime(new Date(now));
  const own = {
    ...PICKED_21_TO_8,
    timezone: LA,
    timezone_updated_at: new Date('2026-01-01T00:00:00Z'),
    ...prefs,
  };
  const world = pushOutboxWorld({
    now: () => new Date(),
    prefs: prefs ? { [KIM]: own, [LEE]: own } : {},
  });
  Object.assign(world.tokens, { [KIM]: 'device-kim', [LEE]: 'device-lee' });
  const person = (id: string, role: string, coach_id: string | null): Record<string, any> => ({
    ...{ id, role, coach_id, deleted_at: null, deletion_scheduled_at: null, name: 'Marigold' },
  });
  const people = [
    ...[person(KIM, 'coach', null), person(LEE, 'coach', null)],
    ...[person(MAYA, 'student', KIM), person(BEN, 'student', KIM)],
  ];
  const drafts: Draft[] = [];
  const fits = (row: Draft, { requester, id, OR, ...where }: any): boolean =>
    matches(row, where) &&
    (id === undefined ||
      (typeof id === 'string' ? row.id === id : !(id.not === row.id || id.lt <= row.id))) &&
    (!OR || OR.some((w: any) => fits(row, w))) &&
    (!requester ||
      people.some((one) => one.id === row.requester_id && matches(one, requester.is ?? requester)));
  const find = jest.fn(async ({ where }: any) => drafts.find((d) => fits(d, where)) ?? null);
  const db: any = {
    ...world.db,
    aiActionDraft: {
      findFirst: find,
      updateMany: async ({ where, data }: any) => {
        const hit = drafts.filter((d) => fits(d, where));
        hit.forEach((d) => Object.assign(d, data));
        return { count: hit.length };
      },
    },
    user: {
      ...world.db.user,
      findUnique: async ({ where }: any) => {
        const one = people.find((p) => p.id === where.id);
        return one ? { ...one, expo_push_token: world.tokens[one.id] ?? null } : null;
      },
    },
    notification: { create: jest.fn(), findFirst: async () => null },
  };
  const prisma = stub<PrismaService>(db);
  const expo = jest.fn(async (all: any[]) => all.map((_m, i) => ({ status: 'ok', id: `t-${i}` })));
  const transport = stub<ExpoPushClient>({ send: expo, getReceipts: async () => ({}) });
  const outbox = new PushDeliveryService(stub(db), transport);
  outbox.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, outbox);
  const { egress, reader } = egressWithGrants([MAYA, BEN]);
  // With its notifier, as the module builds it (before this PR the third one is not read).
  const copilot = Reflect.construct(CopilotService, [
    ...[prisma, egress, notifications],
  ]) as CopilotService;

  let ids = 0;
  /** Roman suggested something to this client; nothing is sent yet. */
  const suggest = (client: string, kind = 'move_session', over: object = {}) => {
    const id = `d${++ids}`;
    drafts.push({
      ...{ id, capability: 'client_path_change', status: 'suggested', tenant_coach_id: null },
      ...{ requester_id: client, subject_user_id: client, decision_note: null, decided_at: null },
      ...{ payload: { kind, workout: 'Saffron legs', to_kcal: 2100 }, rationale: 'A sore knee.' },
      ...{ created_at: new Date(), expires_at: new Date(Date.now() + WEEK), ...over },
    });
    return id;
  };
  const caller = (client: string) => {
    const { id, role, coach_id } = people.find((p) => p.id === client)!;
    return { id, role, coach_id };
  };
  const send = (client: string, id: string) =>
    copilot.send(caller(client), id).then(
      (out) => out.status,
      (e) => e.status ?? e,
    );
  const at = (when: string | number) =>
    jest.setSystemTime(
      typeof when === 'number' ? new Date(now).getTime() + when * MINUTE : new Date(when),
    );
  return {
    ...{ db, world, people, drafts, outbox, notifications, reader, find, suggest, send, at },
    /** A new suggestion, sent at once. */
    ask: async (client: string, kind?: string) => {
      const id = suggest(client, kind);
      expect(await send(client, id)).toBe('pending');
      return id;
    },
    answer: (id: string, status = 'approved') =>
      Object.assign(drafts.find((d) => d.id === id)!, { status }),
    person: (id: string) => people.find((p) => p.id === id)!,
    /** Every message handed to the phones so far, after the worker's pass at `when`. */
    phones: async (when?: string | number): Promise<any[]> => {
      if (when !== undefined) at(when);
      await outbox.drain();
      return expo.mock.calls.flatMap(([all]) => all);
    },
  };
}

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
});

describe('one Send, one ring', () => {
  it.each(['move_session', 'set_calorie_target', 'a_kind_of_later'])(
    '%s: the coach of the client, the fixed words, the link to the drafts, no row in Notifications',
    async (kind) => {
      const s = studio(NOON);
      await s.ask(MAYA, kind);
      const data = { actionScreen: 'NotificationCenter', deepLink: LINK, kind: KIND };
      expect(await s.phones()).toEqual([
        expect.objectContaining({ ...WORDS, data, channelId: 'system', to: 'device-kim' }),
      ]);
      const [{ user_id, ...row }, ...more] = s.world.rows;
      expect([user_id, more]).toEqual([KIM, []]);
      expect(s.db.notification.create).not.toHaveBeenCalled();
      expect(JSON.stringify([row.title, row.body, row.data, row.context, log])).not.toMatch(
        PRIVATE,
      );
    },
  );

  it('a second tap, and the same Send twice at one moment: one ring', async () => {
    const s = studio(NOON);
    const id = await s.ask(MAYA);
    s.at(2);
    expect(await s.send(MAYA, id)).toBe('pending');
    expect(await s.phones()).toHaveLength(1);

    const both = studio(NOON);
    const twice = both.suggest(MAYA);
    const sent = await Promise.all([both.send(MAYA, twice), both.send(MAYA, twice)]);
    expect(sent).toEqual(['pending', 'pending']);
    expect(both.world.rows).toHaveLength(1);
  });

  it('a Send that is refused rings nobody', async () => {
    const s = studio(NOON);
    expect(await s.send(MAYA, s.suggest(MAYA, undefined, { expires_at: new Date(NOON) }))).toBe(
      409,
    );
    expect(await s.send(MAYA, s.suggest(BEN))).toBe(404);
    s.reader.revoke(MAYA);
    expect(await s.send(MAYA, s.suggest(MAYA))).toBe(403);
    s.person(BEN).coach_id = null;
    expect(await s.send(BEN, s.suggest(BEN))).toBe(403);
    expect(s.world.rows).toEqual([]);
  });

  it('the queue fails, the read before it fails, the notices throw: Send answers, the request waits', async () => {
    const queue = studio(NOON);
    queue.db.pushOutbox.create.mockRejectedValueOnce(new Error('marigold down'));
    await queue.ask(MAYA);
    const read = studio(NOON);
    read.find.mockRejectedValueOnce(new Error('marigold down'));
    await read.ask(MAYA);
    const notices = studio(NOON);
    jest.spyOn(notices.notifications, 'sendPush').mockRejectedValueOnce(new Error('marigold down'));
    await notices.ask(MAYA);
    for (const s of [queue, read, notices]) {
      expect(s.drafts[0]).toMatchObject({ status: 'pending', tenant_coach_id: KIM });
    }
    expect(log.length).toBeGreaterThanOrEqual(3);
    // sendPush names the person it could not reach by their id, as for every kind; nothing else may stand there.
    expect(log.join().split(`user=${KIM} `).join('')).not.toMatch(PRIVATE);
  });

  it('Nest hands the notices to Send (a missing one would leave that place empty without a word)', () => {
    expect(Reflect.getMetadata('design:paramtypes', CopilotService)[2]).toBe(NotificationsService);
    expect(Reflect.getMetadata('imports', CopilotModule)).toContain(NotificationsModule);
  });
});

describe('not too often', () => {
  it('the same client within 10 minutes: silent while the first waits, a ring once it is answered', async () => {
    const s = studio(NOON);
    const first = await s.ask(MAYA);
    expect(await s.phones()).toHaveLength(1);
    s.at(5);
    const second = await s.ask(MAYA, 'set_calorie_target');
    expect(await s.phones()).toHaveLength(1);
    s.answer(first);
    s.answer(second, 'rejected');
    s.at(8);
    await s.ask(MAYA);
    expect(await s.phones()).toHaveLength(2);
  });

  it('the same client after 11 minutes rings again, and so does one whose first request ran out', async () => {
    const s = studio(NOON);
    await s.ask(MAYA);
    await s.phones();
    s.at(11);
    await s.ask(MAYA);
    expect(await s.phones()).toHaveLength(2);
    Object.assign(s.drafts[1], { expires_at: new Date() });
    s.at(14);
    await s.ask(MAYA);
    expect(await s.phones()).toHaveLength(3);
  });

  it('another client always rings; two in the same minute are one ring', async () => {
    const s = studio(NOON);
    await s.ask(MAYA);
    await s.phones();
    s.at(5);
    await s.ask(BEN);
    expect(await s.phones()).toHaveLength(2);

    const minute = studio(NOON);
    await minute.ask(MAYA);
    await minute.phones();
    minute.at(0.5);
    await minute.ask(BEN);
    expect(await minute.phones()).toHaveLength(1);
  });

  it('two requests of one client at the very same moment do not silence each other', async () => {
    const s = studio(NOON);
    const two = [s.suggest(MAYA), s.suggest(MAYA, 'set_calorie_target')];
    await Promise.all(two.map((id) => s.send(MAYA, id)));
    expect(s.drafts.map((d) => d.status)).toEqual(['pending', 'pending']);
    expect(await s.phones()).toHaveLength(1);
  });

  it('a new coach rings at once, although the old one still has a request of the same client', async () => {
    const s = studio(NOON);
    await s.ask(MAYA);
    s.person(MAYA).coach_id = LEE;
    s.at(3);
    await s.ask(MAYA);
    expect((await s.phones()).map((m) => m.to)).toEqual(['device-lee']);
  });
});

describe('at night', () => {
  /** Three requests at 23:00 and after; nothing rings until 8. */
  const three = async () => {
    const s = studio(NIGHT);
    const ids = [await s.ask(MAYA)];
    s.at(2);
    ids.push(await s.ask(BEN));
    s.at(30);
    ids.push(await s.ask(MAYA));
    expect(await s.phones()).toEqual([]);
    return { ...s, ids };
  };

  it('three requests: one ring at 8', async () => {
    const s = await three();
    expect(await s.phones('2026-10-15T14:59:00Z')).toEqual([]);
    expect(await s.phones(EIGHT)).toEqual([
      expect.objectContaining({ ...WORDS, to: 'device-kim' }),
    ]);
  });

  it('all answered at 7: none; one left: one', async () => {
    const all = await three();
    all.at(SEVEN);
    all.ids.forEach((id) => all.answer(id));
    expect(await all.phones(EIGHT)).toEqual([]);
    expect(all.world.rows.map((r) => [r.status, r.result_code])).toEqual([['dropped', 'obsolete']]);

    const two = await three();
    two.at(SEVEN);
    two.answer(two.ids[0]);
    two.answer(two.ids[2], 'rejected');
    expect(await two.phones(EIGHT)).toHaveLength(1);
  });

  it.each<[string, (s: ReturnType<typeof studio>) => void]>([
    ['moved to another coach', (s) => Object.assign(s.person(MAYA), { coach_id: LEE })],
    ['deleted the account', (s) => Object.assign(s.person(MAYA), { deleted_at: new Date() })],
    ['let the request run out', (s) => Object.assign(s.drafts[0], { expires_at: new Date(SEVEN) })],
  ])('the client %s: none', async (_what, change) => {
    const s = studio(NIGHT);
    await s.ask(MAYA);
    change(s);
    expect(await s.phones(EIGHT)).toEqual([]);
    expect(s.world.rows[0].status).toBe('dropped');
  });

  it('a request that nobody sent, or that waits for another coach, is no reason to ring', async () => {
    const s = studio(NIGHT);
    s.answer(await s.ask(MAYA));
    s.suggest(BEN);
    s.suggest(BEN, undefined, { status: 'pending', tenant_coach_id: LEE });
    s.suggest(BEN, undefined, {
      ...{ status: 'pending', tenant_coach_id: KIM, capability: 'draft.coach_message' },
    });
    expect(await s.phones(EIGHT)).toEqual([]);
  });

  it('the read fails at 8: it waits and rings a minute later', async () => {
    const s = studio(NIGHT);
    await s.ask(MAYA);
    s.find.mockRejectedValueOnce(new Error('down'));
    expect(await s.phones(EIGHT)).toEqual([]);
    expect(s.world.rows[0]).toMatchObject({ status: 'pending', deferred_reason: 'source_unread' });
    expect(await s.phones('2026-10-15T15:01:00Z')).toHaveLength(1);
  });

  it('a coach whose time zone is not known gets it at once', async () => {
    const s = studio(NIGHT, null);
    await s.ask(MAYA);
    expect(await s.phones()).toHaveLength(1);
  });

  it('the stored reason is read back, and only as it was written', () => {
    expect(asHeldPushSource({ clientRequest: true })).toEqual({ clientRequest: true });
    expect(asHeldPushSource({ clientRequest: 'yes' })).toEqual({});
  });
});

describe('the switches', () => {
  it('"Mute all" on: none, also when it is turned on in the night', async () => {
    const s = studio(NOON, { muted: true });
    await s.ask(MAYA);
    expect([s.world.rows, await s.phones()]).toEqual([[], []]);
    const night = studio(NIGHT);
    await night.ask(MAYA);
    night.world.prefs[KIM].muted = true;
    expect(await night.phones(EIGHT)).toEqual([]);
  });

  it('coach alerts, messages and the digest off, "Mute all" off: sent', async () => {
    const off = { coach_alert_push: false, message_push: false, digest_push: false, muted: false };
    const s = studio(NOON, off);
    await s.ask(MAYA);
    expect(await s.phones()).toHaveLength(1);
  });

  it('a coach with no saved settings: sent', async () => {
    const s = studio(NOON, null);
    await s.ask(MAYA);
    expect(await s.phones()).toHaveLength(1);
  });
});
