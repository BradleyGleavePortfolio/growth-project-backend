/**
 * COMMUNITY-MENTIONS-BE (agent 203; 203-D62, #203-E124; it feeds S2_c11_activity): the parts of mentions that need no
 * database. Who may be mentioned and who reads a mention now are SQL rules, proved live in
 * test/rls/community-mentions-rls.spec.ts. Here: the send body's field (its shape and cap, 400 before any read), the
 * route handing it on, the edit route refusing it; the mention push (its priority, Mute low and Mute all, the words,
 * the Expo fields, the outbox row read back, the push switches, the re-plan at sending) and the Activity page's
 * `mentions` switch. FEATURE_COMMUNITY_MENTIONS is off unless a case turns it on.
 */
import 'reflect-metadata';
import { BadRequestException, ValidationPipe } from '@nestjs/common';
import type { User } from '@prisma/client';
import { CommunityActivityService } from '../../../src/community/activity/community-activity.service';
import { CreateMessageDto, EditMessageDto } from '../../../src/community/dto/community-message.dto';
import { CommunityMessagesController } from '../../../src/community/messages/community-messages.controller';
import type { CommunityMessagesService } from '../../../src/community/messages/community-messages.service';
import type { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import type { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import { CommunitySpacePushService } from '../../../src/community/space-push/community-space-push.service';
import {
  asSpacePushContext,
  planSpacePush,
  spacePushExpoFields,
  type SpacePushContext,
  type SpacePushReader,
} from '../../../src/community/space-push/space-push-policy';
import { spacePushDropReason } from '../../../src/community/space-push/space-push-still-due';
import { NotificationKind } from '../../../src/notifications/notification-kind';
import type { NotificationsService } from '../../../src/notifications/notifications.service';
import { lockScreenCopy, type PushContext } from '../../../src/notifications/push/lock-screen-copy';
import {
  notificationPrefsPrefix,
  pushAllowedByPreferences,
} from '../../../src/notifications/push/push-preferences';
import type { PrismaService } from '../../../src/prisma.service';
import { stub } from '../../utils/trial-fakes';

const K = NotificationKind.COMMUNITY_MESSAGE_RECEIVED;
const S = 'sam';
const ON = () => void (process.env.FEATURE_COMMUNITY_MENTIONS = 'true');
const was = {
  mentions: process.env.FEATURE_COMMUNITY_MENTIONS,
  push: process.env.FEATURE_COMMUNITY_SPACE_PUSH,
};
const restore = (name: string, v: string | undefined) => {
  if (v === undefined) delete process.env[name];
  else process.env[name] = v;
};
beforeEach(() => {
  delete process.env.FEATURE_COMMUNITY_MENTIONS;
  process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
});
afterAll(() => {
  restore('FEATURE_COMMUNITY_MENTIONS', was.mentions);
  restore('FEATURE_COMMUNITY_SPACE_PUSH', was.push);
});

describe('COMMUNITY-MENTIONS-BE: the send body', () => {
  // The route's pipe, as main.ts sets it for every route.
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const check = (dto: typeof CreateMessageDto | typeof EditMessageDto, value: object) =>
    pipe.transform(value, { type: 'body', metatype: dto }).then(
      (v: object) => v,
      (e: unknown) => (e instanceof BadRequestException ? 400 : e),
    );
  const ids = (n: number) => Array.from({ length: n }, (_, i) => `user-${i}`);
  // R1: a place is { user_id, start, length } in UTF-16 code units on the body as stored.
  const at = (user_id: string, start = 3, length = 6) => ({ user_id, start, length });
  const places = (n: number) => ids(n).map((id) => at(id));

  it('mentions: up to 20 places { user_id, start, length } on the space message and thread reply POST, replacing mentioned_user_ids (now refused); leaving it out is fine', async () => {
    expect(
      await check(CreateMessageDto, { body: 'hi @Riley', mentions: places(20) }),
    ).toMatchObject({
      mentions: places(20),
    });
    expect(
      await check(CreateMessageDto, {
        body: 'thanks',
        parent_message_id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
        mentions: [at('user-1'), at('user-1'), at('user-2', -1, 0), at('x'.repeat(65), 9999, 2)],
      }),
    ).toMatchObject({
      // A duplicate, an overlap, a place outside the body or a person who cannot be named is no 400: the send drops it.
      mentions: [at('user-1'), at('user-1'), at('user-2', -1, 0), at('x'.repeat(65), 9999, 2)],
    });
    expect(await check(CreateMessageDto, { body: 'hi', mentions: [] })).toMatchObject({
      mentions: [],
    });
    expect(await check(CreateMessageDto, { body: 'hi' })).not.toHaveProperty('mentions');
    expect(await check(CreateMessageDto, { body: 'hi', mentioned_user_ids: ['user-1'] })).toBe(400);
  });

  it('a body the field cannot be is 400 before any read: 21 places, not a list, a place that is not exactly { user_id, start, length }, a start or length that is not a whole number', async () => {
    for (const bad of [
      places(21),
      'user-1',
      { a: at('user-1') },
      ['user-1'],
      [7],
      [null],
      [{ user_id: 'user-1', start: 3 }],
      [{ start: 3, length: 6 }],
      [{ ...at('user-1'), name: 'Riley' }],
      [{ user_id: 7, start: 3, length: 6 }],
      [at('user-1', 1.5)],
      [at('user-1', 3, 2.5)],
      [{ user_id: 'user-1', start: '3', length: 6 }],
      [{ user_id: 'user-1', start: 3, length: null }],
    ]) {
      expect(await check(CreateMessageDto, { body: 'hi', mentions: bad })).toBe(400);
      expect(await check(EditMessageDto, { body: 'hi', mentions: bad })).toBe(400);
    }
  });

  it('an edit carries mentions for the new body, by the same shape and cap; an edit with no mentions field (an older build) is still taken', async () => {
    expect(
      await check(EditMessageDto, { body: 'fixed @Riley', mentions: [at('user-1', 6, 6)] }),
    ).toMatchObject({ body: 'fixed @Riley', mentions: [at('user-1', 6, 6)] });
    expect(await check(EditMessageDto, { body: 'fixed', mentions: [] })).toMatchObject({
      mentions: [],
    });
    expect(await check(EditMessageDto, { body: 'fixed', mentions: places(20) })).toMatchObject({
      mentions: places(20),
    });
    expect(await check(EditMessageDto, { body: 'fixed' })).not.toHaveProperty('mentions');
  });

  it('the POST hands the places to the send, after the Idempotency-Key (one route for a message and a thread reply); the PATCH hands them to the edit', async () => {
    const send = jest.fn(async (..._args: unknown[]) => ({}));
    const edit = jest.fn(async (..._args: unknown[]) => ({}));
    const routes = new CommunityMessagesController(stub<CommunityMessagesService>({ send, edit }));
    const named = [at('riley', 3, 6)];
    const body = Object.assign(new CreateMessageDto(), {
      body: 'hi @Riley',
      parent_message_id: '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d',
      mentions: named,
    });
    const req = stub<Parameters<CommunityMessagesController['send']>[0]>({ user: { id: S } });
    const key = '0a1b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4e';
    await routes.send(req, 'space-1', body, key);
    const args: unknown[] = send.mock.calls[0];
    expect(args.slice(0, 5)).toEqual([
      { id: S },
      'space-1',
      'hi @Riley',
      undefined,
      body.parent_message_id,
    ]);
    expect(args[7]).toBe(key);
    expect(args[8]).toEqual(named);
    await routes.send(req, 'space-1', Object.assign(new CreateMessageDto(), { body: 'plain' }));
    const plain: unknown[] = send.mock.calls[1];
    expect(plain[8]).toBeUndefined();
    const fixed = Object.assign(new EditMessageDto(), { body: 'hey @Riley', mentions: named });
    await routes.edit(req, 'message-1', fixed);
    expect(edit.mock.calls[0]).toEqual([{ id: S }, 'message-1', 'hey @Riley', named]);
    await routes.edit(req, 'message-1', Object.assign(new EditMessageDto(), { body: 'hey' }));
    expect(edit.mock.calls[1]).toEqual([{ id: S }, 'message-1', 'hey', undefined]);
  });
});

describe('COMMUNITY-MENTIONS-BE: the mention push', () => {
  const reader = (userId: string, effectiveMode: SpacePushReader['effectiveMode'], unread = 1) => ({
    userId,
    effectiveMode,
    unread,
  });
  const readers = [
    reader(S, 'all'),
    reader('ana', 'all', 4),
    reader('low', 'mute_low', 2),
    reader('off', 'mute_all', 2),
    reader('bo', 'all', 3),
  ];
  // Built as a value, so this file compiles before and after the field exists.
  const message = (
    mentioned: string[],
    extra: Partial<{ repliedToId: string; highAlert: boolean }> = {},
  ) => {
    const m = {
      senderId: S,
      repliedToId: null as string | null,
      highAlert: false,
      mentioned,
      ...extra,
    };
    return m;
  };
  const kinds = (pushes: Array<{ userId: string; kind: string }>) =>
    Object.fromEntries(pushes.map((p) => [p.userId, p.kind]));

  it('a mention rings for each person named who reads the space: on All and on Mute low; never on Mute all, never the sender', () => {
    expect(kinds(planSpacePush(message(['ana', 'low', 'off', S]), readers))).toEqual({
      ana: 'mention',
      low: 'mention',
      bo: 'unread',
    });
  });

  it('priority: a High alert beats a mention, a mention beats a reply (one push each)', () => {
    expect(kinds(planSpacePush(message(['ana'], { repliedToId: 'ana' }), readers))).toMatchObject({
      ana: 'mention',
    });
    expect(kinds(planSpacePush(message(['ana'], { highAlert: true }), readers))).toMatchObject({
      ana: 'high_alert',
      low: 'high_alert',
    });
    const pushes = planSpacePush(message(['ana', 'ana'], { repliedToId: 'ana' }), readers);
    expect(pushes.filter((p) => p.userId === 'ana')).toHaveLength(1);
  });

  it('a mentioned id that is not a reader now (a block either way, left the space, no access: readers() removed them) gets nothing', () => {
    expect(kinds(planSpacePush(message(['gone']), readers))).not.toHaveProperty('gone');
  });

  it('the words: "{name} mentioned you in {space}" under the space name (S2_c11_activity), never the text; "Someone" when no name is stored', () => {
    const ctx = stub<PushContext>({
      spacePush: { kind: 'mention', unread: 0, space: 'Everyone', cohortId: 'c1', from: 'Riley' },
    });
    expect(lockScreenCopy(K, 'the message text', ctx)).toEqual({
      title: 'Everyone',
      body: 'Riley mentioned you in Everyone',
    });
    const nameless = stub<PushContext>({
      spacePush: { kind: 'mention', unread: 0, space: 'Everyone', cohortId: 'c1' },
    });
    expect(lockScreenCopy(K, 'the message text', nameless).body).toBe(
      'Someone mentioned you in Everyone',
    );
    expect(JSON.stringify(lockScreenCopy(K, 'secret words', ctx))).not.toContain('secret');
  });

  it('it rings like a reply (sound, active, never collapsed into the unread count) and the outbox row reads back with its name', () => {
    const p = stub<SpacePushContext>({ kind: 'mention', unread: 9, space: 'Team', cohortId: 'c1' });
    expect(spacePushExpoFields(p)).toEqual({ sound: 'default', interruptionLevel: 'active' });
    const row = {
      kind: 'mention',
      unread: 0,
      space: 'Team',
      cohortId: 'c1',
      messageId: 'm1',
      senderId: S,
    };
    expect(asSpacePushContext({ ...row, from: ' Riley ' })).toEqual({
      spacePush: { ...row, from: 'Riley' },
    });
    expect(asSpacePushContext({ ...row, from: '  ' })).toEqual({ spacePush: row });
  });

  it('turned off by the person: Mute all notifications or community pushes off stops it; nothing else lets it through', () => {
    const ctx = {
      spacePush: { kind: 'mention', unread: 0, space: 'Team', cohortId: 'c1', from: 'Riley' },
    };
    expect(pushAllowedByPreferences({}, K, ctx)).toBe(true);
    expect(pushAllowedByPreferences({ muted: true }, K, ctx)).toBe(false);
    expect(
      pushAllowedByPreferences({ [`${notificationPrefsPrefix(K)}_push`]: false }, K, ctx),
    ).toBe(false);
  });
});

describe('COMMUNITY-MENTIONS-BE: messageStored', () => {
  const sendPush = jest.fn().mockResolvedValue(null);
  const mention = { findMany: jest.fn(), findFirst: jest.fn(), count: jest.fn() };
  const prisma = {
    communityMessage: { findFirst: jest.fn(), count: jest.fn() },
    communityCohort: { findUnique: jest.fn(), findUniqueOrThrow: jest.fn(), findMany: jest.fn() },
    communityWorkspaceBan: { findFirst: jest.fn() },
    user: { findUnique: jest.fn() },
    communityWorkspace: { findUnique: jest.fn() },
    userBlock: { findMany: jest.fn() },
    communitySpaceRead: { findMany: jest.fn() },
    communityThreadPref: { findMany: jest.fn() },
    communityMessageMention: mention,
    $queryRaw: jest.fn(),
  };
  const svc = new CommunitySpacePushService(
    stub<PrismaService>(prisma),
    stub<NotificationsService>({ sendPush }),
    stub<CommunityRealtimeService>({ onSpaceMessageStored: jest.fn() }),
  );
  const MSG = {
    id: 'm1',
    workspace_id: 'w',
    cohort_id: 'c1',
    sender_id: S,
    parent_message_id: null,
    high_alert: false,
  };
  // readersNow: the sender, ana (named), bo, cy (named, blocks the sender), dee (named, left the space).
  const readersNow = [{ id: S }, { id: 'ana' }, { id: 'bo' }, { id: 'cy' }, { id: 'dee' }];
  const stored = (ids: string[]) => {
    const rows = ids.map((user_id) => ({ user_id, message_id: 'm1' }));
    mention.findMany.mockResolvedValue(rows);
    mention.findFirst.mockImplementation(
      async (a: { where: { user_id?: string } }) =>
        rows.find((r) => r.user_id === a.where.user_id) ?? null,
    );
    mention.count.mockResolvedValue(rows.length);
  };
  const pushes = () =>
    sendPush.mock.calls.map(
      (
        c: Array<{ user_id: string; deep_link: string; context: { spacePush: SpacePushContext } }>,
      ) => c[0],
    );

  beforeEach(() => {
    jest.clearAllMocks();
    prisma.communityMessage.findFirst.mockReset().mockResolvedValue(MSG);
    prisma.communityCohort.findUnique.mockResolvedValue({ name: 'Everyone' });
    prisma.communityCohort.findUniqueOrThrow.mockResolvedValue({ kind: 'chat' }); // a chat space defaults to Mute low
    prisma.communityCohort.findMany.mockResolvedValue([]); // no space open to all clients: first names
    prisma.communityWorkspaceBan.findFirst.mockResolvedValue(null);
    prisma.user.findUnique.mockResolvedValue({ name: 'Sam Rivers' });
    prisma.userBlock.findMany.mockResolvedValue([{ blocker_id: 'cy', blocked_id: S }]);
    prisma.communitySpaceRead.findMany.mockResolvedValue([
      { user_id: 'bo', notify_mode: 'all', silenced_until: null, left_at: null },
      { user_id: 'dee', notify_mode: 'all', silenced_until: null, left_at: new Date() },
    ]);
    prisma.communityThreadPref.findMany.mockResolvedValue([]);
    prisma.$queryRaw
      .mockReset()
      .mockResolvedValueOnce(readersNow)
      .mockResolvedValue([{ c: 'c1', n: 2 }]);
    stored(['ana', 'cy', 'dee', 'nobody']);
  });

  it('one push to each person named who reads the space now, naming the sender as they see them, opening the space at the message', async () => {
    ON();
    await svc.messageStored('m1');
    expect(
      mention.findMany.mock.calls.length + mention.findFirst.mock.calls.length,
    ).toBeGreaterThan(0);
    const ana = pushes().filter((p) => p.user_id === 'ana');
    expect(ana).toEqual([
      expect.objectContaining({
        deep_link: 'tgp://community/cohorts/c1?message=m1',
        dedupe_key: 'space-push:m1:ana',
        context: {
          spacePush: {
            kind: 'mention',
            unread: 0,
            space: 'Everyone',
            cohortId: 'c1',
            messageId: 'm1',
            senderId: S,
            from: 'Sam',
          },
        },
      }),
    ]);
    // bo (not named, on All) keeps the unread notification; never the sender.
    expect(pushes().find((p) => p.user_id === 'bo')).toMatchObject({
      context: { spacePush: { kind: 'unread' } },
    });
    expect(pushes().find((p) => p.user_id === S)).toBeUndefined();
    expect(JSON.stringify(pushes())).not.toContain('Rivers');
  });

  it('tripwire: nobody in a block with the sender, who left the space or who cannot read it is pushed, named or not', async () => {
    ON();
    await svc.messageStored('m1');
    const to = pushes().map((p) => p.user_id);
    for (const hidden of ['cy', 'dee', 'nobody']) expect(to).not.toContain(hidden);
  });

  it('tripwire: a person named who set the space to Mute all (or a silence) is not pushed; on Mute low they are', async () => {
    ON();
    prisma.communitySpaceRead.findMany.mockResolvedValue([
      { user_id: 'ana', notify_mode: 'mute_all', silenced_until: null, left_at: null },
    ]);
    await svc.messageStored('m1');
    expect(pushes().find((p) => p.user_id === 'ana')).toBeUndefined();
    jest.clearAllMocks();
    prisma.$queryRaw
      .mockReset()
      .mockResolvedValueOnce(readersNow)
      .mockResolvedValue([{ c: 'c1', n: 2 }]);
    prisma.communitySpaceRead.findMany.mockResolvedValue([
      {
        user_id: 'ana',
        notify_mode: 'all',
        silenced_until: new Date(Date.now() + 3600_000),
        left_at: null,
      },
    ]);
    await svc.messageStored('m1');
    expect(pushes().find((p) => p.user_id === 'ana')).toBeUndefined();
    jest.clearAllMocks();
    prisma.$queryRaw
      .mockReset()
      .mockResolvedValueOnce(readersNow)
      .mockResolvedValue([{ c: 'c1', n: 2 }]);
    prisma.communitySpaceRead.findMany.mockResolvedValue([]); // a chat space: Mute low by default
    await svc.messageStored('m1');
    expect(pushes().find((p) => p.user_id === 'ana')).toMatchObject({
      context: { spacePush: { kind: 'mention' } },
    });
  });

  it('a reply in a thread the person named muted or left pushes nothing to them (LEAVE-MUTE-PUSH)', async () => {
    ON();
    prisma.communityMessage.findFirst
      .mockReset()
      .mockResolvedValueOnce({ ...MSG, parent_message_id: 'p1' })
      .mockResolvedValueOnce({ sender_id: 'bo' });
    prisma.communityThreadPref.findMany.mockResolvedValue([{ user_id: 'ana' }]);
    await svc.messageStored('m1');
    expect(pushes().find((p) => p.user_id === 'ana')).toBeUndefined();
  });

  it('with FEATURE_COMMUNITY_MENTIONS off the table is not read and the pushes are as before', async () => {
    await svc.messageStored('m1');
    expect(mention.findMany).not.toHaveBeenCalled();
    expect(mention.findFirst).not.toHaveBeenCalled();
    expect(mention.count).not.toHaveBeenCalled();
    expect(JSON.stringify(pushes())).not.toContain('"mention"');
  });

  it('with the space push off nothing is pushed, mentions included', async () => {
    ON();
    process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'false';
    await svc.messageStored('m1');
    expect(sendPush).not.toHaveBeenCalled();
  });
});

describe('COMMUNITY-MENTIONS-BE: a waiting mention push is planned again at sending', () => {
  const NOW = new Date('2026-12-04T18:00:00Z');
  const p = stub<SpacePushContext>({
    kind: 'mention',
    unread: 0,
    space: 'Everyone',
    cohortId: 'c1',
    messageId: 'm1',
    senderId: S,
    from: 'Sam',
  });
  const world = (
    o: { named?: boolean; mode?: string; left?: boolean; blocks?: number; open?: boolean } = {},
  ) => {
    const named = o.named ?? true;
    const row = { user_id: 'ana', message_id: 'm1' };
    const db = {
      communityMessage: {
        findFirst: jest.fn(async () => ({
          workspace_id: 'w',
          parent_message_id: null,
          high_alert: false,
        })),
      },
      communityMessageMention: {
        findMany: jest.fn(async () => (named ? [row] : [])),
        findFirst: jest.fn(async () => (named ? row : null)),
        count: jest.fn(async () => (named ? 1 : 0)),
      },
      userBlock: { count: jest.fn(async () => o.blocks ?? 0) },
      communitySpaceRead: {
        findFirst: jest.fn(async () => ({
          notify_mode: o.mode ?? 'mute_low',
          silenced_until: null,
          left_at: o.left ? new Date() : null,
        })),
      },
      communityCohort: { findUnique: jest.fn(async () => ({ kind: 'chat' })) },
      communityThreadPref: { findFirst: jest.fn(async () => null) },
      $queryRaw: jest.fn(async (sql: TemplateStringsArray) =>
        sql.join('?').includes('community_author_stays')
          ? [{ n: 0 }]
          : o.open === false
            ? []
            : [{ k: 'c1:ana' }],
      ),
    };
    return { db, why: () => spacePushDropReason(stub<PrismaService>(db), 'ana', p, NOW) };
  };

  it('still due: the person is named, reads the space and is on Mute low', async () => {
    ON();
    expect(await world().why()).toBeNull();
  });

  it('tripwire: Mute all since, a block since, left since or lost access since drops it', async () => {
    ON();
    expect(await world({ mode: 'mute_all' }).why()).toBe('not-planned');
    expect(await world({ blocks: 1 }).why()).toBe('blocked');
    expect(await world({ left: true }).why()).toBe('left-space');
    expect(await world({ open: false }).why()).toBe('no-access');
  });

  it('the mention gone (or FEATURE_COMMUNITY_MENTIONS off since) drops it', async () => {
    ON();
    expect(await world({ named: false }).why()).toBe('not-planned');
    delete process.env.FEATURE_COMMUNITY_MENTIONS;
    expect(await world().why()).toBe('not-planned');
  });
});

describe('COMMUNITY-MENTIONS-BE: the Activity page says whether the Mentions filter is served', () => {
  const svc = () =>
    new CommunityActivityService(
      stub<PrismaService>({
        $queryRaw: jest.fn(async () => []),
        user: { findMany: jest.fn(async () => []) },
      }),
      stub<CommunitySafetyService>({ filterBlocked: async <T>(_v: string, rows: T[]) => rows }),
    );
  const OLIVE = stub<User>({ id: 'user-olive', role: 'student' });

  it('`mentions` is true with FEATURE_COMMUNITY_MENTIONS on (the phone shows the Mentions chip) and false when off', async () => {
    expect(await svc().list(OLIVE, {})).toMatchObject({ mentions: false });
    ON();
    expect(await svc().list(OLIVE, { filter: 'mentions' })).toMatchObject({
      filter: 'mentions',
      mentions: true,
    });
  });
});
