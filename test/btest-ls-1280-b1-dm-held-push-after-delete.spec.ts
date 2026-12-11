/**
 * B-TEST LS-1280 B1 (b#1280 @ f3c366ca): a DM push that waited is still sent after its author deleted the message.
 * The DM send queues the recipient's push (src/community/dms/community-dms.service.ts send: sendCommunityPush, kind
 * community_dm_received, target the message). In the recipient's quiet hours it waits in the outbox for 08:00. The new
 * DELETE .../dms/:recipientId/messages/:messageId (remove: softDelete) takes the message out of both people's chat, but
 * what waited is sent all the same: the send step asks a block and a ban only
 * (src/notifications/push/held-push-source.ts heldPushDropReason), never whether the message is still there. Space chat
 * drops such a push (src/community/space-push/space-push-still-due.ts: 'message-gone').
 * The real chain: sendCommunityPush -> outbox -> drain -> Expo (mocked), as test/ls-1192-held-community-ban.spec.ts;
 * the delete is the route's own write (CommunityDmsRepository.softDelete).
 */
import { Expo } from 'expo-server-sdk';
import { CommunityDmsRepository } from '../src/community/dms/community-dms.repository';
import { CommunityNotificationsService } from '../src/community/notifications/community-notifications.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { NotificationsService } from '../src/notifications/notifications.service';
import type { ExpoPushClient } from '../src/notifications/push/expo-push-client';
import { PushDeliveryService } from '../src/notifications/push/push-delivery.service';
import { matches, pushOutboxWorld } from './utils/push-outbox-fake';
import { stub } from './utils/trial-fakes';

const READER = 'btest-reader';
const AUTHOR = 'btest-author';
const WORKSPACE = 'btest-workspace';
const MESSAGE = 'btest-dm-message';
const START = new Date('2026-10-07T06:00:00Z'); // 23:00 in Los Angeles: quiet hours, held to 08:00
const MORNING = new Date('2026-10-07T15:00:00Z'); // 08:00 there

type Where = Record<string, unknown>;
type MessageRow = Record<string, unknown> & { id: string; created_at: Date };

function rig() {
  const clock = { at: START };
  const world = pushOutboxWorld({
    now: () => clock.at,
    tokens: { [READER]: 'btest-device' },
    prefs: {
      [READER]: { muted: false, timezone: 'America/Los_Angeles', timezone_updated_at: START },
    },
  });
  const message: MessageRow = {
    id: MESSAGE,
    created_at: new Date('2026-10-07T05:59:00Z'),
    workspace_id: WORKSPACE,
    cohort_id: null,
    scope: 'dm',
    kind: 'text',
    dm_key: `${WORKSPACE}:${[AUTHOR, READER].sort().join(':')}`,
    sender_id: AUTHOR,
    recipient_user_id: READER,
    body: 'Late words',
    visibility: 'active',
    deleted_at: null,
    removed_by_user_id: null,
    plan_context_type: null,
    parent_message_id: null,
  };
  const messages = [message];
  const byKey = (where: Where): MessageRow | null => {
    const key = (where.id_created_at ?? where) as { id?: string };
    return messages.find((m) => m.id === key.id) ?? null;
  };
  // The message table: whichever read the send step makes of the message (by id, live or not) answers the stored row.
  const communityMessage = {
    findFirst: jest.fn(
      async (args: { where?: Where }) => messages.find((m) => matches(m, args.where)) ?? null,
    ),
    findMany: jest.fn(async (args: { where?: Where }) =>
      messages.filter((m) => matches(m, args.where)),
    ),
    count: jest.fn(
      async (args: { where?: Where }) => messages.filter((m) => matches(m, args.where)).length,
    ),
    findUnique: jest.fn(async (args: { where: Where }) => byKey(args.where)),
    update: jest.fn(async (args: { where: Where; data: Record<string, unknown> }) => {
      const row = byKey(args.where);
      if (!row) throw new Error('no such message');
      return Object.assign(row, args.data);
    }),
  };
  const db = {
    ...world.db,
    communityMessage,
    communityWorkspaceBan: {
      findFirst: jest.fn(async () => null),
      findMany: jest.fn(async () => []),
    },
    userBlock: { findFirst: jest.fn(async () => null), count: jest.fn(async () => 0) },
    notification: {
      findFirst: jest.fn(async () => null),
      create: jest.fn(async ({ data }: { data: object }) => ({ id: 'btest-notice', ...data })),
    },
  };
  jest.spyOn(Expo, 'isExpoPushToken').mockReturnValue(true);
  const send = jest.fn(async (out: unknown[]) =>
    out.map(() => ({ status: 'ok', id: 'btest-ticket' })),
  );
  class Clocked extends PushDeliveryService {
    protected now(): Date {
      return clock.at;
    }
  }
  const delivery = new Clocked(
    stub<ConstructorParameters<typeof PushDeliveryService>[0]>(db),
    stub<ExpoPushClient>({ send, getReceipts: jest.fn(async () => ({})) }),
  );
  delivery.autoDrain = false;
  const notifications = new NotificationsService(
    stub<ConstructorParameters<typeof NotificationsService>[0]>(db),
    undefined,
    undefined,
    delivery,
  );
  const community = new CommunityNotificationsService(
    notifications,
    stub<ConstructorParameters<typeof CommunityNotificationsService>[1]>(db),
    stub<ConstructorParameters<typeof CommunityNotificationsService>[2]>({ capture: jest.fn() }),
  );
  const dms = new CommunityDmsRepository(
    stub<ConstructorParameters<typeof CommunityDmsRepository>[0]>(db),
  );
  /** The push exactly as CommunityDmsService.send queues it for the recipient. */
  const queue = () =>
    community.sendCommunityPush({
      recipientId: READER,
      kind: NotificationKind.COMMUNITY_DM_RECEIVED,
      targetType: 'dm',
      targetId: MESSAGE,
      deepLink: `tgp://community/dm/${AUTHOR}?workspace=${WORKSPACE}`,
      otherUserId: AUTHOR,
      workspaceId: WORKSPACE,
    });
  const morning = async () => {
    clock.at = MORNING;
    jest.setSystemTime(MORNING);
    await delivery.drain();
  };
  return { world, message, send, dms, queue, morning };
}

describe('B-TEST LS-1280 B1: a DM push held for quiet hours and the author deleting the message', () => {
  const oldFlag = process.env.FEATURE_COMMUNITY_PUSH;
  beforeEach(() => {
    process.env.FEATURE_COMMUNITY_PUSH = 'true';
    jest.useFakeTimers({
      doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
    });
    jest.setSystemTime(START);
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    if (oldFlag === undefined) delete process.env.FEATURE_COMMUNITY_PUSH;
    else process.env.FEATURE_COMMUNITY_PUSH = oldFlag;
  });

  it('control: sent at 23:00 and left alone, the push reaches the device once at 08:00', async () => {
    const r = rig();
    await r.queue();
    expect(r.world.rows).toHaveLength(1);
    expect(r.world.rows[0].not_before).toEqual(MORNING);
    expect(r.send).not.toHaveBeenCalled();
    await r.morning();
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(r.world.rows[0].status).toBe('sent');
  });

  it('B1: sent at 23:00, deleted by its author before 08:00: the push that waited is dropped, never sent', async () => {
    const r = rig();
    await r.queue();
    expect(r.world.rows).toHaveLength(1);
    expect(r.world.rows[0].not_before).toEqual(MORNING);
    // The author takes the message back: the DELETE route's own write (remove -> softDelete).
    await r.dms.softDelete(r.message);
    expect(r.message.deleted_at).toBeInstanceOf(Date);
    await r.morning();
    expect(r.send).not.toHaveBeenCalled();
    expect(r.world.rows[0].status).toBe('dropped');
  });
});
