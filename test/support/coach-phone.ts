// A coach's phone on the real push stack: the real NotificationsService and the real push outbox over
// push-outbox-fake, so a spec reads the message that would go to the push provider, not a mock call.
import type { ExpoPushMessage } from 'expo-server-sdk';
import { NotificationsService } from '../../src/notifications/notifications.service';
import {
  type ExpoPushClient,
  PushDeliveryService,
} from '../../src/notifications/push/push-delivery.service';
import type { PrismaService } from '../../src/prisma.service';
import { fakeOf } from '../ai-egress/ai-egress.fakes';
import { pushOutboxWorld } from '../utils/push-outbox-fake';

export const PHONE_TOKEN = 'ExponentPushToken[abcdefghijklmnopqrstuv]';
export const NY_AFTERNOON = new Date('2026-06-02T19:00:00Z'); // 15:00 New York
export const NY_NIGHT = new Date('2026-06-02T03:00:00Z'); // 23:00 New York, in quiet hours

const ok: ExpoPushClient['send'] = async (messages) =>
  messages.map((_, i) => ({ status: 'ok' as const, id: `ticket-${i}` }));

/** What the caller started and did not wait for has run after this. */
export async function settle(): Promise<void> {
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
}

/** `clients`: the ids this coach has now (the push worker asks again before it sends). */
export function coachPhone(o: {
  coachId: string;
  clients: string[];
  at?: Date;
  prefs?: Record<string, unknown>;
  token?: string | null;
  provider?: ExpoPushClient['send'];
}) {
  const at = o.at ?? NY_AFTERNOON;
  const w = pushOutboxWorld({
    now: () => at,
    tokens: { [o.coachId]: o.token === undefined ? PHONE_TOKEN : o.token },
    prefs: {
      [o.coachId]: { timezone: 'America/New_York', timezone_updated_at: at, ...o.prefs },
    },
  });
  const none = { findFirst: async () => null, findMany: async () => [] };
  const db = {
    ...w.db,
    user: {
      ...w.db.user,
      findUnique: async ({ where }: { where: { id: string } }) => ({
        id: where.id,
        role: 'coach',
        coach_id: null,
        expo_push_token: w.tokens[where.id] ?? null,
      }),
      findMany: async () => o.clients.map((id) => ({ id })),
    },
    coachingSession: { ...w.db.coachingSession, ...none },
    teamSubCoachAssignment: none,
    subCoachAssignment: none,
  };
  class Clocked extends PushDeliveryService {
    protected now(): Date {
      return at;
    }
  }
  const send = jest.fn(o.provider ?? ok);
  const prisma = fakeOf<PrismaService>(db);
  const delivery: PushDeliveryService = new Clocked(prisma, {
    send,
    getReceipts: jest.fn(async () => ({})),
  });
  delivery.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, delivery);
  return {
    notifications,
    delivery,
    outbox: w.rows,
    /** Every message handed to the push provider so far, after one pass of the push worker. */
    messages: async (): Promise<ExpoPushMessage[]> => {
      await settle();
      await delivery.drain();
      return send.mock.calls.flatMap(([messages]) => messages);
    },
  };
}
export type CoachPhone = ReturnType<typeof coachPhone>;

/** FLAG-PUSH-BE: the whole phone notice about a flagged client, and nothing else in it. */
export function expectFlagNotice(messages: ExpoPushMessage[], clientId: string): void {
  expect(messages).toEqual([
    {
      to: PHONE_TOKEN,
      title: 'Client update',
      body: 'There is a new update about a client. Open the app to see it.',
      data: {
        kind: 'coach_alert',
        // The page the note in Notifications opens (flaggedClientPayload).
        actionScreen: 'ClientConsultation',
        actionParams: { clientId },
        deepLink: `tgp://coach/clients/${clientId}`,
      },
      sound: 'default',
      channelId: expect.any(String),
      priority: 'high',
    },
  ]);
  // No health word, no answer and no reason, anywhere in what leaves the server.
  expect(JSON.stringify(messages)).not.toMatch(
    /health|screening|flag|extra care|safety|urgent|onboarding|heart|chest|pregnan|injur|medic|doctor|condition|answer|review/i,
  );
}
