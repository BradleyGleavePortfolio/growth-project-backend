/**
 * CHALLENGE-LIFE-BE: two challenges finished in the same minute are two lines in Notifications and two messages. The
 * core writes one line a minute per kind (NotificationsService.createNotification), so the second one had its push but
 * no line. The same finish told twice stays one of each.
 */
import { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import { NotificationKind } from '../../../src/notifications/notification-kind';
import { NotificationsService } from '../../../src/notifications/notifications.service';
import { stub } from '../safety/crisis-text-world';

type Row = { payload: { idempotency_key: string; target_id: string } };

describe('CHALLENGE-LIFE-BE: two finishes in one minute', () => {
  const saved = process.env.FEATURE_COMMUNITY_PUSH;
  afterEach(() => {
    if (saved === undefined) delete process.env.FEATURE_COMMUNITY_PUSH;
    else process.env.FEATURE_COMMUNITY_PUSH = saved;
  });

  it('each challenge gets its line and its message, and a repeat gets neither', async () => {
    process.env.FEATURE_COMMUNITY_PUSH = 'true';
    const rows: Row[] = [];
    const prisma = {
      notificationPreferences: { findUnique: async () => null },
      notification: {
        findFirst: async (a: { where: { payload: { equals: string } } }) =>
          rows.find((r) => r.payload.idempotency_key === a.where.payload.equals) ?? null,
        create: async ({ data }: { data: Row }) => {
          rows.push(data);
          return data;
        },
      },
      user: { findUnique: async () => ({ expo_push_token: 'token' }) },
    };
    const core = new NotificationsService(
      stub<ConstructorParameters<typeof NotificationsService>[0]>(prisma),
    );
    const push = jest
      .spyOn(core, 'pushToUser')
      .mockImplementation(async () => ({ delivered: true, code: 'delivered' }));
    const community = new CommunityNotificationsService(
      core,
      stub<ConstructorParameters<typeof CommunityNotificationsService>[1]>(prisma),
      stub<ConstructorParameters<typeof CommunityNotificationsService>[2]>({ capture: jest.fn() }),
    );
    const finish = (id: string) =>
      community.sendCommunityPush({
        recipientId: 'kim-two-finishes',
        kind: NotificationKind.COMMUNITY_CHALLENGE_MILESTONE,
        targetType: 'challenge',
        targetId: id,
        deepLink: `tgp://community/challenges/${id}`,
      });

    for (const id of ['october', 'steps', 'october']) await finish(id);

    expect(rows.map((r) => r.payload.target_id)).toEqual(['october', 'steps']);
    expect(push).toHaveBeenCalledTimes(2);
  });
});
