/**
 * FIX-DPRB-1 (b#1280 LS B1, OPERATOR RULING 7427352365), class-first: a DM push that waited (quiet hours, the burst
 * cap, a retry) is sent only while its message is still a live DM row, as space chat drops its own push once the
 * message is gone (src/community/space-push/space-push-still-due.ts, 'message-gone'). Every write that ends a DM row
 * before the send step reaches it sets deleted_at, and each drops the push:
 * - the author's delete (DELETE .../dms/:recipientId/messages/:messageId: CommunityDmsRepository.softDelete);
 * - a moderation removal, the two writes hideTarget makes for a 'message' target: the report queue's hide with no
 *   remover (CommunityMessagesRepository.softDelete) and a coach's removal (removeByCoach);
 * - the sender's account deletion (the erasure manifest's CommunityMessage rows, executeErasureManifest).
 * A live row's push is sent as before. A push that names no DM message (a post reply, a space message, space chat's
 * own push) reads none. The real chain: sendCommunityPush -> outbox -> drain -> Expo (mocked), as the B-TEST
 * (test/btest-ls-1280-b1-dm-held-push-after-delete.spec.ts) and test/ls-1192-held-community-ban.spec.ts.
 */
import { Expo } from 'expo-server-sdk';
import type { Prisma } from '@prisma/client';
import {
  ERASURE_MANIFEST,
  executeErasureManifest,
} from '../../../src/account-deletion/account-deletion.manifest';
import { CommunityDmsRepository } from '../../../src/community/dms/community-dms.repository';
import { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import {
  CommunityNotificationsService,
  type SendCommunityPushInput,
} from '../../../src/community/notifications/community-notifications.service';
import {
  COMMUNITY_PUSH_BODIES,
  COMMUNITY_PUSH_DEFAULTS,
  COMMUNITY_PUSH_TITLES,
} from '../../../src/community/notifications/community-notifications.types';
import { NotificationKind } from '../../../src/notifications/notification-kind';
import { NotificationsService } from '../../../src/notifications/notifications.service';
import type { ExpoPushClient } from '../../../src/notifications/push/expo-push-client';
import {
  asHeldPushSource,
  heldPushDropReason,
} from '../../../src/notifications/push/held-push-source';
import { PushDeliveryService } from '../../../src/notifications/push/push-delivery.service';
import { matches, pushOutboxWorld } from '../../utils/push-outbox-fake';
import { stub } from '../../utils/trial-fakes';

const READER = '0d7c3a52-6f1e-4b8a-9c2d-1e3f5a7b9c01';
const AUTHOR = '1e8d4b63-7a2f-4c9b-8d3e-2f4a6b8c0d12';
const COACH = '2f9e5c74-8b3a-4dac-9e4f-3a5b7c9d1e23';
const WORKSPACE = '3a0f6d85-9c4b-4ebd-8f5a-4b6c8d0e2f34';
const MESSAGE = '4b1a7e96-ad5c-4fce-9a6b-5c7d9e1f3a45';
const DEVICE = 'dprb-device';
const START = new Date('2026-10-07T06:00:00Z'); // 23:00 in Los Angeles: quiet hours, held to 08:00
const ENDED = new Date('2026-10-07T07:00:00Z'); // midnight there: the row ends while the push waits
const MORNING = new Date('2026-10-07T15:00:00Z'); // 08:00 there
const DM = NotificationKind.COMMUNITY_DM_RECEIVED;
const LINK = `tgp://community/dm/${AUTHOR}?workspace=${WORKSPACE}`;

type Where = Record<string, unknown>;
type MessageRow = Record<string, unknown> & { id: string; created_at: Date; sender_id: string };

function rig() {
  const clock = { at: START };
  const world = pushOutboxWorld({
    now: () => clock.at,
    tokens: { [READER]: DEVICE },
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
    body: 'See you Monday',
    visibility: 'active',
    deleted_at: null,
    removed_by_user_id: null,
    plan_context_type: null,
    parent_message_id: null,
  };
  const messages = [message];
  const byKey = (where: Where): MessageRow | null => {
    const key = (where.id_created_at ?? where) as { id?: string; created_at?: Date };
    return (
      messages.find(
        (m) =>
          m.id === key.id &&
          (!key.created_at || m.created_at.getTime() === key.created_at.getTime()),
      ) ?? null
    );
  };
  // The message table: every read and write the send, the three ending writes and the send step make.
  const communityMessage = {
    findFirst: jest.fn(
      async (args: { where?: Where }) => messages.find((m) => matches(m, args.where)) ?? null,
    ),
    findUnique: jest.fn(async (args: { where: Where }) => byKey(args.where)),
    update: jest.fn(async (args: { where: Where; data: Record<string, unknown> }) => {
      const row = byKey(args.where);
      if (!row) throw new Error('no such message');
      return Object.assign(row, args.data);
    }),
    updateMany: jest.fn(async (args: { where?: Where; data: Record<string, unknown> }) => {
      const hit = messages.filter((m) => matches(m, args.where));
      hit.forEach((m) => Object.assign(m, args.data));
      return { count: hit.length };
    }),
    deleteMany: jest.fn(async () => ({ count: 0 })),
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
      create: jest.fn(async ({ data }: { data: object }) => ({ id: 'dprb-notice', ...data })),
    },
  };
  jest.spyOn(Expo, 'isExpoPushToken').mockReturnValue(true);
  const send = jest.fn(async (out: unknown[]) =>
    out.map(() => ({ status: 'ok', id: 'dprb-ticket' })),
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
  const tx = stub<Prisma.TransactionClient>(db);
  const dms = new CommunityDmsRepository(
    stub<ConstructorParameters<typeof CommunityDmsRepository>[0]>(db),
  );
  const space = new CommunityMessagesRepository(
    stub<ConstructorParameters<typeof CommunityMessagesRepository>[0]>(db),
  );
  /** The push exactly as CommunityDmsService.send queues it for the recipient (community-dms.service.ts send). */
  const queue = (over: Partial<SendCommunityPushInput> = {}) =>
    community.sendCommunityPush({
      recipientId: READER,
      kind: DM,
      targetType: 'dm',
      targetId: MESSAGE,
      deepLink: LINK,
      otherUserId: AUTHOR,
      workspaceId: WORKSPACE,
      ...over,
    });
  const morning = async () => {
    clock.at = MORNING;
    jest.setSystemTime(MORNING);
    await delivery.drain();
  };
  return { world, db, tx, message, send, dms, space, queue, morning };
}

type Rig = ReturnType<typeof rig>;

/** Every way a DM row stops being live, by the write that ends it (each sets deleted_at). */
const ENDS: ReadonlyArray<readonly [string, (r: Rig) => Promise<unknown>]> = [
  [
    "the author deletes it (the DM DELETE's write, CommunityDmsRepository.softDelete)",
    (r) => r.dms.softDelete(r.message),
  ],
  [
    'a moderator hides it from the report queue (hideTarget with no remover: CommunityMessagesRepository.softDelete)',
    (r) => r.space.softDelete(r.message, r.tx),
  ],
  [
    'a coach removes it (hideTarget with a remover: CommunityMessagesRepository.removeByCoach)',
    (r) => r.space.removeByCoach(r.message, COACH, r.tx, false),
  ],
  [
    "its sender deletes their account (the erasure manifest's CommunityMessage rows)",
    (r) =>
      executeErasureManifest(
        stub<Prisma.TransactionClient>({
          coachMediaAsset: { findMany: jest.fn(async () => []) },
          $queryRaw: jest.fn(async () => []),
          $executeRaw: jest.fn(async () => 0),
          communityMessage: r.db.communityMessage,
        }),
        { userId: AUTHOR, email: 'unused', tombstoneEmail: 'unused', now: ENDED },
        ERASURE_MANIFEST.filter((e) => e.model === 'CommunityMessage'),
      ),
  ],
];

describe('FIX-DPRB-1: a DM push that waited is sent only while its message is a live DM row (LS B1, class-first)', () => {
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

  it('the DM push keeps its message for the send step: context.community names the DM message', async () => {
    const r = rig();
    await r.queue();
    expect(r.world.rows).toHaveLength(1);
    const context = r.world.rows[0].context ?? {};
    expect(context.community).toEqual({ workspaceId: WORKSPACE, dmMessageId: MESSAGE });
    expect(asHeldPushSource(context).community).toEqual({
      workspaceId: WORKSPACE,
      dmMessageId: MESSAGE,
    });
  });

  it('control: the DM row stays live: the push that waited reaches the device once at 08:00, as before', async () => {
    const r = rig();
    await r.queue();
    expect(r.world.rows[0].not_before).toEqual(MORNING);
    expect(r.send).not.toHaveBeenCalled();
    await r.morning();
    expect(r.send).toHaveBeenCalledTimes(1);
    expect(r.send.mock.calls[0][0]).toEqual([
      expect.objectContaining({
        to: DEVICE,
        title: COMMUNITY_PUSH_TITLES[DM],
        body: COMMUNITY_PUSH_BODIES[DM].privacyOn,
        data: {
          kind: DM,
          category: COMMUNITY_PUSH_DEFAULTS[DM].category,
          target_type: 'dm',
          target_id: MESSAGE,
          deepLink: LINK,
        },
      }),
    ]);
    expect(r.world.rows[0].status).toBe('sent');
  });

  it.each(ENDS)(
    '%s before 08:00: the push that waited is dropped, never sent',
    async (_how, end) => {
      const r = rig();
      await r.queue();
      expect(r.world.rows).toHaveLength(1);
      expect(r.world.rows[0].not_before).toEqual(MORNING);
      await end(r);
      expect(r.message.deleted_at).toBeInstanceOf(Date);
      await r.morning();
      expect(r.send).not.toHaveBeenCalled();
      expect(r.world.rows[0]).toMatchObject({ status: 'dropped', result_code: 'obsolete' });
    },
  );

  it.each([
    [NotificationKind.COMMUNITY_POST_REPLIED, 'post'],
    [NotificationKind.COMMUNITY_MESSAGE_RECEIVED, 'message'],
  ] as const)(
    'a %s push (target %s) names no DM message and is sent at 08:00 with no DM read',
    async (kind, targetType) => {
      const r = rig();
      await r.queue({ kind, targetType, targetId: 'dprb-target', deepLink: undefined });
      expect(r.world.rows[0].context?.community).toEqual({ workspaceId: WORKSPACE });
      r.db.communityMessage.findFirst.mockClear();
      await r.morning();
      expect(r.db.communityMessage.findFirst).not.toHaveBeenCalled();
      expect(r.send).toHaveBeenCalledTimes(1);
      expect(r.world.rows[0].status).toBe('sent');
    },
  );

  it("space chat's own push (context.spacePush) keeps no DM message, and the held-push check reads none", async () => {
    const r = rig();
    const source = asHeldPushSource({
      spacePush: {
        kind: 'reply',
        unread: 1,
        space: 'Morning crew',
        cohortId: 'dprb-space',
        messageId: MESSAGE,
        senderId: AUTHOR,
      },
    });
    expect(source).toEqual({});
    expect(
      await heldPushDropReason(
        stub<Parameters<typeof heldPushDropReason>[0]>(r.db),
        READER,
        source,
        MORNING,
      ),
    ).toBeNull();
    expect(r.db.communityMessage.findFirst).not.toHaveBeenCalled();
  });
});
