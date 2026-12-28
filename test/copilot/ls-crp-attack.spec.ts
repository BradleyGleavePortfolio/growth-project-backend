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

/** Coach Kim with two clients, each of whom gets suggestions from Roman and taps Send. */
function studio(now: string, prefs: Record<string, unknown> | null = {}) {
  jest.setSystemTime(new Date(now));
  const own = { timezone: LA, timezone_updated_at: new Date('2026-01-01T00:00:00Z'), ...prefs };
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


describe('LS attack', () => {
  it('archived in the night: rings?', async () => {
    const s = studio(NIGHT);
    await s.ask(MAYA);
    Object.assign(s.person(MAYA), { archived_at: new Date() });
    expect(await s.phones(EIGHT)).toEqual([]);
  });
  it('archived client sends by day: rings?', async () => {
    const s = studio(NOON);
    Object.assign(s.person(MAYA), { archived_at: new Date() });
    await s.ask(MAYA);
    expect(await s.phones()).toEqual([]);
  });
  it('mended filter (archived_at null) would hold: the fake honours it', async () => {
    const s = studio(NIGHT);
    expect(matches({ ...s.person(MAYA), archived_at: null }, { archived_at: null })).toBe(true);
  });
  it('moved away and back in the night: rings', async () => {
    const s = studio(NIGHT);
    await s.ask(MAYA);
    s.person(MAYA).coach_id = LEE;
    s.person(MAYA).coach_id = KIM;
    expect(await s.phones(EIGHT)).toHaveLength(1);
  });
  it('deletion scheduled in the night: none', async () => {
    const s = studio(NIGHT);
    await s.ask(MAYA);
    Object.assign(s.person(MAYA), { deletion_scheduled_at: new Date() });
    expect(await s.phones(EIGHT)).toEqual([]);
  });
  it('the first of two at one moment is answered first, both orders of ids', async () => {
    for (const rev of [false, true]) {
      const s = studio(NOON);
      const two = [s.suggest(MAYA), s.suggest(MAYA, 'set_calorie_target')];
      if (rev) two.reverse();
      const spy = jest.spyOn(s.notifications, 'sendPush');
      for (const id of two) await s.send(MAYA, id);
      expect(spy.mock.calls.length).toBeGreaterThanOrEqual(1);
      expect(await s.phones()).toHaveLength(1);
    }
  });
  it('a chain: one every 9 minutes, all waiting', async () => {
    const s = studio(NOON);
    let rings = 0;
    for (let i = 0; i < 6; i++) { s.at(i * 9); await s.ask(MAYA); rings = (await s.phones()).length; }
    console.info(`chain rings=${rings} of 6`);
  });
  it('the ring fails once, the next Send inside ten minutes', async () => {
    const s = studio(NOON);
    s.db.pushOutbox.create.mockRejectedValueOnce(new Error('x'));
    await s.ask(MAYA);
    s.at(5);
    await s.ask(MAYA);
    console.info(`after a lost ring: rows=${s.world.rows.length}`);
  });
  it('read fails three passes, then ok: one ring, attempts not used up', async () => {
    const s = studio(NIGHT);
    await s.ask(MAYA);
    for (let i = 0; i < 5; i++) {
      s.find.mockRejectedValueOnce(new Error('down'));
      expect(await s.phones(new Date(new Date(EIGHT).getTime() + i * MINUTE).toISOString())).toEqual([]);
    }
    expect(await s.phones('2026-10-15T15:05:00Z')).toHaveLength(1);
    expect(await s.phones('2026-10-15T15:06:00Z')).toHaveLength(1);
  });
  it('read fails late at night edge: still quiet, no ring at 21:00', async () => {
    const s = studio('2026-10-15T03:59:00Z'); // 20:59
    s.suggest(MAYA);
    await s.send(MAYA, 'd1');
    s.find.mockRejectedValueOnce(new Error('down'));
    expect(await s.phones()).toEqual([]);
    expect(await s.phones('2026-10-15T04:00:30Z')).toEqual([]);
    expect(await s.phones(EIGHT)).toHaveLength(1);
  });
  it('an unknown field of the stored reason by an older or newer server', () => {
    for (const v of [1, 'true', {}, [], null, false]) expect(asHeldPushSource({ clientRequest: v })).toEqual({});
  });
  it('a refused Send after a sent one, someone else id, no coach: rows', async () => {
    const s = studio(NOON);
    const id = s.suggest(MAYA);
    expect(await s.send(BEN, id)).toBe(404);
    expect(s.world.rows).toEqual([]);
    expect(s.drafts[0].status).toBe('suggested');
  });
  it('log lines and row when the worker drops, holds and fails', async () => {
    const s = studio(NIGHT);
    await s.ask(MAYA);
    s.find.mockRejectedValueOnce(new Error('marigold'));
    await s.phones(EIGHT);
    s.answer('d1');
    await s.phones('2026-10-15T15:01:00Z');
    expect(log.join('|')).not.toMatch(/maya|marigold|saffron|knee|client-/i);
    console.info(log.join('\n'));
  });
});
