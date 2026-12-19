/**
 * DM-PARITY-REPLY-BE (owner 203-D67, #ALM-E56: "DM's should be as close to spaces as possible"), DM-PARITY plan row
 * 5 (reply quote) and row 8 (own delete), the server half for S3 (client to client DMs) and S4 (the coach's community
 * DMs). Built as space chat is built (src/community/messages/community-messages.service.ts):
 *   - a DM reply stores the quoted message (parent_message_id, parent_message_at) and every DM answer carries `parent`
 *     in the phone's ParentSchema shape, key for key (mobile src/components/community/space-chat/spaceChatApi.ts:
 *     id, gone, kind, sender_name, snippet, voice_duration_ms), as chatOf builds it for a space row;
 *   - the parent is a live message of the same DM (replyParent / liveParent: a missing, deleted or other place's
 *     message is the message 404); a reply to a reply joins the first message's thread (one level);
 *   - each person deletes their own DM message (remove / softDelete: deleted_at set, removed_by stays null), which
 *     drops from both lists; a moderation removal (removed_by set) still lists as its placeholder (listThread's
 *     rule); the other person's delete is 403 community.message.not_author; both people get one ids-only ping;
 *   - dark: with FEATURE_COMMUNITY_DM unset every DM route, the new DELETE too, answers 503 COMMUNITY_DISABLED_BODY.
 * Runs on the in-memory Prisma double through the KT-2 access fixture (test/community/access/member-content-fixture.ts)
 * and a small Nest app for the routes. Compiles at main's types: the new service method and fields are reached loosely.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import * as http from 'http';
import type { AddressInfo } from 'net';
import { INestApplication, ValidationPipe } from '@nestjs/common';
import type { ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { User } from '@prisma/client';
import { accessWorld } from './community/access/member-content-fixture';
import type { AccessWorld } from './community/access/member-content-fixture';
import { CommunityAccessService } from '../src/community/community-access.service';
import { CommunityDmsService } from '../src/community/dms/community-dms.service';
import { CommunityDmsRepository } from '../src/community/dms/community-dms.repository';
import { CommunityDmsController } from '../src/community/dms/community-dms.controller';
import { CommunityFeatureFlagGuard } from '../src/community/community-feature-flag.guard';
import { CommunityDmEnabledGuard } from '../src/community/community-write-flag.guard';
import { COMMUNITY_BROADCAST_EVENTS } from '../src/community/community-events';
import { COMMUNITY_DISABLED_BODY } from '../src/community/dto/disabled-response.dto';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';
import { CommunityMessagesController } from '../src/community/messages/community-messages.controller';
import type { PrismaService } from '../src/prisma.service';
import type { CommunityRealtimeService } from '../src/community/realtime/community-realtime.service';
import type { CommunityNotificationsService } from '../src/community/notifications/community-notifications.service';

function loose<T>(v: unknown): T {
  return v as T;
}

/** The phone's ParentSchema keys (spaceChatApi.ts), sorted. */
const PARENT_KEYS = ['gone', 'id', 'kind', 'sender_name', 'snippet', 'voice_duration_ms'];
/** A DM message as main answers it, plus `parent`. */
const MESSAGE_KEYS = [
  'body',
  'created_at',
  'deleted',
  'id',
  'parent',
  'recipient_user_id',
  'sender_user_id',
  'thread_id',
];
const NOT_FOUND = { error: 'not_found', code: 'community.message.not_found' };
const NOT_AUTHOR = { error: 'forbidden', code: 'community.message.not_author' };
const GONE = { gone: true, kind: null, sender_name: null, snippet: null, voice_duration_ms: null };

type Row = Record<string, any>;
type Answer = { message: Row; crisis_flag?: true };

interface World {
  w: AccessWorld;
  svc: CommunityDmsService;
  pings: jest.Mock;
  /** sendCommunityPush (the DM push), never called by a delete. */
  pushes: jest.Mock;
  /** A third member of the community, outside the viewer and control's thread. */
  third: User;
}

async function world(): Promise<World> {
  const w = await accessWorld();
  // keyedWrite takes a transaction lock first; the double has no SQL for it.
  Object.assign(w.db, { $executeRaw: async () => 0 });
  const prisma = loose<PrismaService>(w.db);
  const pings = jest.fn(async () => undefined);
  const realtime = {
    channels: {
      cohort: () => 'cohort',
      workspace: () => 'workspace',
      user: () => 'user',
      moderation: () => 'moderation',
    },
    cohortShard: () => 0,
    broadcastCommunityEvent: pings,
  };
  const pushes = jest.fn(async () => undefined);
  const push = { pushEnabled: () => false, sendCommunityPush: pushes };
  const svc = new CommunityDmsService(
    new CommunityAccessService(prisma),
    new CommunityDmsRepository(prisma),
    loose<CommunityRealtimeService>(realtime),
    loose<CommunityNotificationsService>(push),
    w.safety,
  );
  return { w, svc, pings, pushes, third: w.member('Third Member') };
}

/** A service method by name, so this file compiles before the method exists (red, not a type error). */
function call(s: World, name: string): (...args: unknown[]) => Promise<Answer> {
  const fn = loose<Record<string, unknown>>(s.svc)[name];
  if (typeof fn !== 'function') {
    return async () => {
      throw new Error(`CommunityDmsService.${name} does not exist yet`);
    };
  }
  return (...args) => (fn as (...a: unknown[]) => Promise<Answer>).apply(s.svc, args);
}

const keyOf = (s: World, a: User, b: User) => CommunityDmsRepository.dmKey(s.w.wsId, a.id, b.id);

function seedDm(s: World, from: User, to: User, body: string | null, extra: Row = {}): Row {
  return s.w.db.seed('communityMessage', {
    workspace_id: s.w.wsId,
    scope: 'dm',
    kind: 'text',
    dm_key: keyOf(s, from, to),
    sender_id: from.id,
    recipient_user_id: to.id,
    body,
    visibility: 'active',
    parent_message_id: null,
    parent_message_at: null,
    removed_by_user_id: null,
    ...extra,
  });
}

const row = (s: World, id: string): Row | undefined =>
  s.w.db.table('communityMessage').find((r) => r.id === id);
const send = (
  s: World,
  from: User,
  to: User,
  body: string,
  key: string | null,
  parentId?: string,
) => call(s, 'send')(from, s.w.wsId, to.id, body, key, parentId);
const remove = (s: World, user: User, other: User, messageId: string) =>
  call(s, 'remove')(user, s.w.wsId, other.id, messageId);
const list = async (s: World, user: User, other: User): Promise<Row[]> =>
  loose<{ messages: Row[] }>(await s.svc.listThread(user, s.w.wsId, other.id, {})).messages;
const threadRows = (s: World, a: User, b: User) =>
  s.w.db.table('communityMessage').filter((r) => r.dm_key === keyOf(s, a, b)).length;

describe('DM-PARITY-REPLY-BE: a DM reply quotes its parent as space chat does (row 5)', () => {
  let s: World;
  beforeEach(async () => {
    s = await world();
  });

  it("a reply stores the parent and every answer carries `parent` in the phone's ParentSchema shape, key for key", async () => {
    const { viewer, control } = s.w;
    const first = seedDm(s, viewer, control, 'Leg day at six?');
    const sent = await send(s, control, viewer, 'Yes, see you there', null, first.id);

    expect(Object.keys(sent.message).sort()).toEqual(MESSAGE_KEYS);
    expect(Object.keys(sent.message.parent).sort()).toEqual(PARENT_KEYS);
    expect(sent.message.parent).toEqual({
      id: first.id,
      gone: false,
      kind: 'text',
      sender_name: 'Viewer',
      snippet: 'Leg day at six?',
      voice_duration_ms: null,
    });
    const stored = row(s, sent.message.id);
    expect(stored?.parent_message_id).toBe(first.id);
    expect(stored?.parent_message_at).toEqual(first.created_at);

    for (const [me, other] of [
      [viewer, control],
      [control, viewer],
    ]) {
      const listed = await list(s, me, other);
      const reply = listed.find((m) => m.id === sent.message.id);
      expect(Object.keys(reply ?? {}).sort()).toEqual(MESSAGE_KEYS);
      expect(reply?.parent).toEqual(sent.message.parent);
      const top = listed.find((m) => m.id === first.id);
      expect(Object.keys(top ?? {}).sort()).toEqual(MESSAGE_KEYS);
      expect(top?.parent).toBeNull();
    }
  });

  it('a message with no parent answers `parent: null`, and a send with five arguments still works', async () => {
    const { viewer, control } = s.w;
    const sent = await call(s, 'send')(viewer, s.w.wsId, control.id, 'Morning!', null);
    expect(Object.keys(sent.message).sort()).toEqual(MESSAGE_KEYS);
    expect(sent.message.parent).toBeNull();
    expect(row(s, sent.message.id)?.parent_message_id ?? null).toBeNull();
  });

  // The crisis-text world (test/community/safety/crisis-text-world.ts) doubles the DM repository with main's three
  // send methods only: a DM that answers nothing must read nothing new, on the send, its replay and the page.
  it('a send, its keyed replay and a page with no reply read no quote: no parent or name lookup, as before this row', async () => {
    const { viewer, control } = s.w;
    seedDm(s, viewer, control, 'Plain words');
    const quotes = jest.spyOn(CommunityDmsRepository.prototype, 'quoteParents');
    const names = jest.spyOn(CommunityDmsRepository.prototype, 'namesOf');
    try {
      const key = randomUUID();
      const sent = await send(s, control, viewer, 'Plain answer', key);
      const again = await send(s, control, viewer, 'Plain answer', key);
      expect([sent.message.parent, again.message.parent]).toEqual([null, null]);
      for (const [me, other] of [
        [viewer, control],
        [control, viewer],
      ]) {
        expect((await list(s, me, other)).map((m) => m.parent)).toEqual([null, null]);
      }
      expect(quotes).not.toHaveBeenCalled();
      expect(names).not.toHaveBeenCalled();
    } finally {
      quotes.mockRestore();
      names.mockRestore();
    }
  });

  it('the snippet is the first 120 characters (code points) of the parent, as QUOTE_CHARS in space', async () => {
    const { viewer, control } = s.w;
    const first = seedDm(s, viewer, control, '\u{1F4AA}'.repeat(130));
    const sent = await send(s, control, viewer, 'Strong', null, first.id);
    expect(sent.message.parent.snippet).toBe('\u{1F4AA}'.repeat(120));
    expect(Array.from(sent.message.parent.snippet as string)).toHaveLength(120);
  });

  it("the parent's sender is named by the space rule (memberName): the first name, where no space open to all clients shows full names", async () => {
    const { viewer, control, coach } = s.w;
    const fromCoach = seedDm(s, coach, viewer, 'Check in tonight');
    const sent = await send(s, viewer, coach, 'Will do', null, fromCoach.id);
    expect(sent.message.parent.sender_name).toBe('Coach');
    const mine = seedDm(s, control, viewer, 'From me');
    const own = await send(s, control, viewer, 'And me again', null, mine.id);
    expect(own.message.parent.sender_name).toBe('Control');
  });

  it("a reply to a reply joins the first message's thread (one level), as replyParent", async () => {
    const { viewer, control } = s.w;
    const first = seedDm(s, viewer, control, 'Plan for Friday');
    const one = await send(s, control, viewer, 'Reply one', null, first.id);
    const two = await send(s, viewer, control, 'Reply two', null, one.message.id);
    expect(row(s, two.message.id)?.parent_message_id).toBe(first.id);
    expect(two.message.parent).toMatchObject({ id: first.id, snippet: 'Plan for Friday' });
  });

  it('a parent outside this DM (another DM, a space message, an unknown id) is the message 404, and nothing is stored', async () => {
    const { viewer, control } = s.w;
    const elsewhere = seedDm(s, viewer, s.third, 'Other thread words');
    const inSpace = s.w.db.seed('communityMessage', {
      workspace_id: s.w.wsId,
      cohort_id: s.w.cohortId,
      scope: 'cohort',
      kind: 'text',
      sender_id: control.id,
      body: 'Space words',
      visibility: 'active',
    });
    const before = threadRows(s, viewer, control);
    for (const parent of [elsewhere.id, inSpace.id as string, randomUUID()]) {
      await expect(send(s, viewer, control, 'Hello', null, parent)).rejects.toMatchObject({
        status: 404,
        response: NOT_FOUND,
      });
    }
    expect(threadRows(s, viewer, control)).toBe(before);
  });

  it('a deleted parent (by its author, or removed by the coach) is the message 404', async () => {
    const { viewer, control, coach } = s.w;
    const deleted = seedDm(s, viewer, control, 'Gone soon', {
      deleted_at: new Date(),
      visibility: 'hidden',
    });
    const removed = seedDm(s, control, viewer, null, {
      deleted_at: new Date(),
      visibility: 'hidden',
      removed_by_user_id: coach.id,
    });
    for (const parent of [deleted.id, removed.id]) {
      await expect(send(s, viewer, control, 'Hello', null, parent)).rejects.toMatchObject({
        status: 404,
        response: NOT_FOUND,
      });
    }
  });

  it('a parent deleted after the reply, or no longer stored, reads `gone` and nothing else (no words, name or length)', async () => {
    const { viewer, control } = s.w;
    const first = seedDm(s, viewer, control, 'Private words');
    const second = seedDm(s, viewer, control, 'More private words');
    const a = await send(s, control, viewer, 'Reply A', null, first.id);
    const b = await send(s, control, viewer, 'Reply B', null, second.id);
    Object.assign(row(s, first.id) ?? {}, { deleted_at: new Date(), visibility: 'hidden' });
    s.w.db.tables.communityMessage = s.w.db
      .table('communityMessage')
      .filter((r) => r.id !== second.id);
    const listed = await list(s, viewer, control);
    expect(listed.find((m) => m.id === a.message.id)?.parent).toEqual({ id: first.id, ...GONE });
    expect(listed.find((m) => m.id === b.message.id)?.parent).toEqual({ id: second.id, ...GONE });
    expect(JSON.stringify(listed)).not.toContain('private words');
  });

  it('a resend under the same Idempotency-Key replays only with the same parent; another parent or none is 409', async () => {
    const { viewer, control } = s.w;
    const first = seedDm(s, viewer, control, 'First');
    const second = seedDm(s, viewer, control, 'Second');
    const key = randomUUID();
    const one = await send(s, control, viewer, 'Yes', key, first.id);
    const again = await send(s, control, viewer, 'Yes', key, first.id);
    expect(again.message.id).toBe(one.message.id);
    expect(again.message.parent).toEqual(one.message.parent);
    expect(s.pings).toHaveBeenCalledTimes(1);
    for (const parent of [second.id, undefined]) {
      await expect(send(s, control, viewer, 'Yes', key, parent)).rejects.toMatchObject({
        status: 409,
      });
    }
  });

  it('a block refuses the reply before the parent is looked up (as every DM read)', async () => {
    const { viewer, control } = s.w;
    const first = seedDm(s, viewer, control, 'Before the block');
    await s.w.safety.block(viewer, control.id);
    await expect(send(s, control, viewer, 'Hi', null, first.id)).rejects.toMatchObject({
      status: 403,
      response: { code: 'community.dm.blocked_by_them' },
    });
  });
});

describe('DM-PARITY-REPLY-BE: each person deletes their own DM message, as space chat does (row 8)', () => {
  let s: World;
  beforeEach(async () => {
    s = await world();
  });

  it('the author deletes: the row drops from both lists, one ids-only ping to both people, a second delete is a no-op', async () => {
    const { viewer, control } = s.w;
    const kept = seedDm(s, control, viewer, 'Kept words');
    const mine = seedDm(s, viewer, control, 'Typo words', {
      parent_message_id: kept.id,
      parent_message_at: kept.created_at,
    });

    const res = await remove(s, viewer, control, mine.id);
    expect(Object.keys(res.message).sort()).toEqual(MESSAGE_KEYS);
    expect(res.message).toMatchObject({ id: mine.id, deleted: true, body: null, parent: null });
    const stored = row(s, mine.id);
    expect(stored?.deleted_at).toBeInstanceOf(Date);
    expect(stored?.visibility).toBe('hidden');
    expect(stored?.removed_by_user_id ?? null).toBeNull();

    for (const [me, other] of [
      [viewer, control],
      [control, viewer],
    ]) {
      const ids = (await list(s, me, other)).map((m) => m.id);
      expect(ids).not.toContain(mine.id);
      expect(ids).toContain(kept.id);
    }

    expect(s.pings).toHaveBeenCalledTimes(1);
    const [audience, event, payload, meta] = s.pings.mock.calls[0] as unknown as [
      { people: string[] },
      string,
      Row,
      Row,
    ];
    expect([...audience.people].sort()).toEqual([viewer.id, control.id].sort());
    expect(event).toBe(COMMUNITY_BROADCAST_EVENTS.messageCreated);
    expect(payload).toEqual({
      id: mine.id,
      cohortId: keyOf(s, viewer, control),
      authorId: viewer.id,
      createdAt: (mine.created_at as Date).toISOString(),
    });
    expect(meta).toMatchObject({ channelKind: 'user' });
    expect(JSON.stringify(s.pings.mock.calls)).not.toContain('Typo words');

    const again = await remove(s, viewer, control, mine.id);
    expect(again.message).toMatchObject({ id: mine.id, deleted: true, body: null });
    expect(s.pings).toHaveBeenCalledTimes(1);
  });

  it("after the author's delete the other person sees what the CONTRACT names: the message left out, a reply's quote `gone`", async () => {
    const { viewer, control } = s.w;
    const mine = seedDm(s, viewer, control, 'Words to take back');
    const reply = await send(s, control, viewer, 'Answering that', null, mine.id);
    expect(reply.message.parent).toMatchObject({ id: mine.id, gone: false });

    await remove(s, viewer, control, mine.id);
    for (const [me, other] of [
      [control, viewer],
      [viewer, control],
    ]) {
      const listed = await list(s, me, other);
      expect(listed.map((m) => m.id)).toEqual([reply.message.id]);
      expect(listed[0].parent).toEqual({ id: mine.id, ...GONE });
      expect(JSON.stringify(listed)).not.toContain('take back');
    }
    await expect(send(s, control, viewer, 'Again', null, mine.id)).rejects.toMatchObject({
      status: 404,
      response: NOT_FOUND,
    });
  });

  // The DM push service (sendCommunityPush) is the one path that writes a push and its notification row.
  it('a delete pushes nobody (the CONTRACT: the ids-only ping alone, no push, no notification row)', async () => {
    const { viewer, control } = s.w;
    const sent = await send(s, viewer, control, 'Pushed once', null);
    expect([s.pushes.mock.calls.length, s.pings.mock.calls.length]).toEqual([1, 1]);
    await remove(s, viewer, control, sent.message.id);
    expect([s.pushes.mock.calls.length, s.pings.mock.calls.length]).toEqual([1, 2]);
  });

  it('the other person in the thread may not delete it: 403 community.message.not_author, the row unchanged', async () => {
    const { viewer, control } = s.w;
    const mine = seedDm(s, viewer, control, 'Mine to delete');
    await expect(remove(s, control, viewer, mine.id)).rejects.toMatchObject({
      status: 403,
      response: NOT_AUTHOR,
    });
    expect(row(s, mine.id)?.deleted_at ?? null).toBeNull();
    expect(s.pings).not.toHaveBeenCalled();
  });

  it('a message outside the named thread is the message 404: a third person, another DM, a space message, an unknown id', async () => {
    const { viewer, control } = s.w;
    const mine = seedDm(s, viewer, control, 'In the A-B thread');
    const elsewhere = seedDm(s, viewer, s.third, 'Other thread');
    const inSpace = s.w.db.seed('communityMessage', {
      workspace_id: s.w.wsId,
      cohort_id: s.w.cohortId,
      scope: 'cohort',
      kind: 'text',
      sender_id: viewer.id,
      body: 'Space words',
      visibility: 'active',
    });
    const cases: Array<[User, User, string]> = [
      [s.third, control, mine.id],
      [s.third, viewer, mine.id],
      [viewer, control, elsewhere.id],
      [viewer, control, inSpace.id as string],
      [viewer, control, randomUUID()],
    ];
    for (const [user, other, id] of cases) {
      await expect(remove(s, user, other, id)).rejects.toMatchObject({
        status: 404,
        response: NOT_FOUND,
      });
    }
    expect(row(s, mine.id)?.deleted_at ?? null).toBeNull();
    expect(row(s, inSpace.id as string)?.deleted_at ?? null).toBeNull();
  });

  it('a block refuses the delete first (403 blocked_by_you), as every DM route', async () => {
    const { viewer, control } = s.w;
    const mine = seedDm(s, viewer, control, 'Mine');
    await s.w.safety.block(viewer, control.id);
    await expect(remove(s, viewer, control, mine.id)).rejects.toMatchObject({
      status: 403,
      response: { code: 'community.dm.blocked_by_you' },
    });
    expect(row(s, mine.id)?.deleted_at ?? null).toBeNull();
  });

  it('a page holds only listed rows and quotes a parent beyond it (KT-10): an author-deleted row never shortens a page', async () => {
    const { viewer, control } = s.w;
    const oldest = seedDm(s, viewer, control, 'Oldest words');
    const reply = seedDm(s, control, viewer, 'Answer', {
      parent_message_id: oldest.id,
      parent_message_at: oldest.created_at,
    });
    seedDm(s, viewer, control, 'Taken back', { deleted_at: new Date(), visibility: 'hidden' });
    const newest = seedDm(s, viewer, control, 'Newest');
    const page = async (q: { before?: string; limit?: string }) =>
      loose<{ messages: Row[] }>(await s.svc.listThread(control, s.w.wsId, viewer.id, q)).messages;

    const one = await page({ limit: '2' });
    expect(one.map((m) => m.id)).toEqual([newest.id, reply.id]);
    expect(one[1].parent).toEqual({
      id: oldest.id,
      gone: false,
      kind: 'text',
      sender_name: 'Viewer',
      snippet: 'Oldest words',
      voice_duration_ms: null,
    });
    const two = await page({ limit: '2', before: one[1].created_at as string });
    expect(two.map((m) => m.id)).toEqual([oldest.id]);
  });

  it("a moderation removal (removed_by set, words erased) still lists for both people as its placeholder, as space's listThread", async () => {
    const { viewer, control, coach } = s.w;
    const removed = seedDm(s, control, viewer, null, {
      deleted_at: new Date(),
      visibility: 'hidden',
      removed_by_user_id: coach.id,
    });
    const authorDeleted = seedDm(s, viewer, control, 'Deleted by me', {
      deleted_at: new Date(),
      visibility: 'hidden',
    });
    for (const [me, other] of [
      [viewer, control],
      [control, viewer],
    ]) {
      const listed = await list(s, me, other);
      expect(listed.find((m) => m.id === removed.id)).toMatchObject({
        deleted: true,
        body: null,
        parent: null,
      });
      expect(listed.map((m) => m.id)).not.toContain(authorDeleted.id);
    }
  });
});

describe('DM-PARITY-REPLY-BE: the DM rule and the community come first on a reply and on a delete, a case per refusal', () => {
  type Who = { caller: User; other: User; ws: string };
  const membershipOf = (s: World, u: User): Row => {
    const m = s.w.db.table('communityMembership').find((r) => r.user_id === u.id);
    if (!m) throw new Error('no membership');
    return m;
  };
  /** A second community of the same coach where the viewer and control are members too. */
  const annex = (s: World): string => {
    const ws = s.w.db.seed('communityWorkspace', {
      coach_id: s.w.coach.id,
      name: 'Annex',
      dm_enabled_default: true,
      archived_at: null,
    }).id as string;
    const cohort = s.w.db.seed('communityCohort', { workspace_id: ws, name: 'Annex space' })
      .id as string;
    for (const u of [s.w.viewer, s.w.control]) {
      s.w.db.seed('communityMembership', {
        workspace_id: ws,
        cohort_id: cohort,
        user_id: u.id,
        status: 'active',
        role: 'student',
        dm_enabled: null,
        removed_at: null,
      });
    }
    return ws;
  };
  const REFUSALS: Array<[string, (s: World) => Promise<Partial<Who> | void>, number, string]> = [
    [
      'the caller blocked the other person',
      async (s) => {
        await s.w.safety.block(s.w.viewer, s.w.control.id);
      },
      403,
      'community.dm.blocked_by_you',
    ],
    [
      'the other person blocked the caller',
      async (s) => {
        await s.w.safety.block(s.w.control, s.w.viewer.id);
      },
      403,
      'community.dm.blocked_by_them',
    ],
    [
      'the other person is banned from the community',
      (s) => s.w.apply('banned from the community', s.w.control),
      404,
      'community.dm.not_found',
    ],
    [
      'the caller is banned from the community',
      (s) => s.w.apply('banned from the community', s.w.viewer),
      404,
      'community.dm.not_found',
    ],
    [
      'the other person moved to another coach',
      (s) => s.w.apply('departed (moved to another coach)', s.w.control),
      404,
      'community.dm.not_found',
    ],
    [
      'the other person was removed from the community',
      async (s) => {
        Object.assign(membershipOf(s, s.w.control), { status: 'removed', removed_at: new Date() });
      },
      404,
      'community.dm.not_found',
    ],
    [
      'the other person turned DMs off',
      async (s) => {
        membershipOf(s, s.w.control).dm_enabled = false;
      },
      403,
      'community.dm.disabled',
    ],
    [
      'the caller turned DMs off',
      async (s) => {
        membershipOf(s, s.w.viewer).dm_enabled = false;
      },
      403,
      'community.dm.disabled',
    ],
    [
      'a person outside the community',
      async (s) => ({ caller: s.w.db.seed('user', { role: 'student', name: 'Out Side' }) as User }),
      404,
      'community.dm.not_found',
    ],
    [
      'oneself as the other person',
      async (s) => ({ other: s.w.viewer }),
      404,
      'community.dm.not_found',
    ],
    ['an unknown community id', async () => ({ ws: randomUUID() }), 404, 'community.dm.not_found'],
    [
      "another community of the same two people: the message is not of that community's DM",
      async (s) => ({ ws: annex(s) }),
      404,
      'community.message.not_found',
    ],
  ];

  /** Each refusal on a fresh world: the answer, and that nothing was written or pinged. */
  async function refusals(
    act: (s: World, who: Who, mine: Row, theirs: Row) => Promise<unknown>,
  ): Promise<Record<string, unknown>> {
    const got: Record<string, unknown> = {};
    for (const [label, set] of REFUSALS) {
      const s = await world();
      const mine = seedDm(s, s.w.viewer, s.w.control, 'Mine');
      const theirs = seedDm(s, s.w.control, s.w.viewer, 'Theirs');
      const who = { caller: s.w.viewer, other: s.w.control, ws: s.w.wsId, ...(await set(s)) };
      const rows = s.w.db.table('communityMessage').length;
      const err = await act(s, who, mine, theirs).then(
        () => null,
        (e: { status?: number; response?: { code?: string } }) => e,
      );
      got[label] = [
        err?.status,
        err?.response?.code,
        s.w.db.table('communityMessage').length - rows,
        row(s, mine.id)?.deleted_at ?? null,
        s.pings.mock.calls.length,
      ];
    }
    return got;
  }
  const expected = () =>
    Object.fromEntries(
      REFUSALS.map(([label, , status, code]) => [label, [status, code, 0, null, 0]]),
    );

  it('DELETE: every refusal answers before the message is read or changed, and pings nobody', async () => {
    const got = await refusals((s, who, mine) =>
      call(s, 'remove')(who.caller, who.ws, who.other.id, mine.id),
    );
    expect(got).toEqual(expected());
  });

  it('a reply: every refusal answers before the quoted message is read, stores nothing and pings nobody', async () => {
    const got = await refusals((s, who, _mine, theirs) =>
      call(s, 'send')(who.caller, who.ws, who.other.id, 'Answer', null, theirs.id),
    );
    expect(got).toEqual(expected());
  });
});

describe('DM-PARITY-REPLY-BE: the routes, and the dark path (FEATURE_COMMUNITY_DM unset answers 503)', () => {
  const FLAGS = ['FEATURE_COMMUNITY_API', 'FEATURE_COMMUNITY_DM'] as const;
  const saved: Record<string, string | undefined> = {};
  const user = { id: randomUUID(), role: 'student' };
  const ws = randomUUID();
  const rid = randomUUID();
  const mid = randomUUID();
  let app: INestApplication;
  let stub: Record<string, jest.Mock>;

  beforeAll(async () => {
    for (const f of FLAGS) saved[f] = process.env[f];
    stub = {
      listThreads: jest.fn(async () => ({ threads: [] })),
      openThread: jest.fn(async () => ({ ok: 'open' })),
      listThread: jest.fn(async () => ({ messages: [] })),
      send: jest.fn(async () => ({ ok: 'sent' })),
      remove: jest.fn(async () => ({ ok: 'removed' })),
    };
    const mod = await Test.createTestingModule({
      controllers: [CommunityDmsController],
      providers: [
        { provide: CommunityDmsService, useValue: stub },
        CommunityFeatureFlagGuard,
        CommunityDmEnabledGuard,
        Reflector,
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          ctx.switchToHttp().getRequest().user = user;
          return true;
        },
      })
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    await app.listen(0, '127.0.0.1');
  });
  afterAll(async () => {
    for (const f of FLAGS) {
      if (saved[f] === undefined) delete process.env[f];
      else process.env[f] = saved[f];
    }
    await app?.close();
  });
  beforeEach(() => {
    for (const m of Object.values(stub)) m.mockClear();
    process.env.FEATURE_COMMUNITY_API = 'true';
    process.env.FEATURE_COMMUNITY_DM = 'true';
  });

  function hit(
    method: string,
    path: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }> {
    const { port } = app.getHttpServer().address() as AddressInfo;
    const data = body === undefined ? undefined : JSON.stringify(body);
    return new Promise((resolve, reject) => {
      const req = http.request(
        {
          host: '127.0.0.1',
          port,
          method,
          path,
          headers: data
            ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(data) }
            : {},
        },
        (res) => {
          let raw = '';
          res.on('data', (c) => (raw += c));
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, body: raw ? JSON.parse(raw) : null }),
          );
        },
      );
      req.on('error', reject);
      if (data) req.write(data);
      req.end();
    });
  }

  const base = `/community/workspaces/${ws}/dms`;
  const routes: Array<[string, string, unknown?]> = [
    ['GET', base],
    ['POST', base, { recipient_user_id: rid }],
    ['GET', `${base}/${rid}/messages`],
    ['POST', `${base}/${rid}/messages`, { body: 'Hi', parent_message_id: mid }],
    ['DELETE', `${base}/${rid}/messages/${mid}`],
  ];

  it('DMs off (FEATURE_COMMUNITY_DM unset): every DM route, the DELETE too, answers 503 COMMUNITY_DISABLED_BODY and reaches nothing', async () => {
    delete process.env.FEATURE_COMMUNITY_DM;
    const got: Record<string, unknown> = {};
    for (const [method, path, body] of routes) {
      const res = await hit(method, path, body);
      got[`${method} ${path}`] = [res.status, res.body];
    }
    expect(got).toEqual(
      Object.fromEntries(
        routes.map(([method, path]) => [`${method} ${path}`, [503, COMMUNITY_DISABLED_BODY]]),
      ),
    );
    for (const m of Object.values(stub)) expect(m).not.toHaveBeenCalled();
  });

  it('DMs on: DELETE .../dms/:recipientId/messages/:messageId reaches remove(user, workspace, recipient, message)', async () => {
    const res = await hit('DELETE', `${base}/${rid}/messages/${mid}`);
    expect(res).toEqual({ status: 200, body: { ok: 'removed' } });
    expect(stub.remove).toHaveBeenCalledTimes(1);
    expect(stub.remove.mock.calls[0]).toEqual([
      expect.objectContaining({ id: user.id }),
      ws,
      rid,
      mid,
    ]);
  });

  it('the DELETE carries the guards, in order, and the roles of every DM route, and the space delete throttle', () => {
    const dm = loose<Record<string, object>>(CommunityDmsController.prototype);
    const space = loose<Record<string, object>>(CommunityMessagesController.prototype);
    const meta = (key: string, handler: object): unknown => Reflect.getMetadata(key, handler);
    expect(meta('__guards__', dm.remove)).toEqual([
      JwtAuthGuard,
      RolesGuard,
      CommunityFeatureFlagGuard,
      CommunityDmEnabledGuard,
    ]);
    expect(meta('__guards__', dm.remove)).toEqual(meta('__guards__', dm.send));
    expect(meta(ROLES_KEY, dm.remove)).toEqual(meta(ROLES_KEY, dm.send));
    for (const key of ['THROTTLER:LIMITdefault', 'THROTTLER:TTLdefault']) {
      expect(meta(key, dm.remove)).toEqual(meta(key, space.remove));
    }
  });

  it('DMs on: a message id that is not a uuid is 400 before anything is read', async () => {
    const res = await hit('DELETE', `${base}/${rid}/messages/not-a-message`);
    expect(res.status).toBe(400);
    expect(stub.remove).not.toHaveBeenCalled();
  });

  it('DMs on: POST passes parent_message_id as the sixth argument; none passes nothing; a non-uuid parent is 400', async () => {
    const withParent = await hit('POST', `${base}/${rid}/messages`, {
      body: 'Hi',
      parent_message_id: mid,
    });
    expect(withParent.status).toBe(201);
    expect(stub.send.mock.calls[0]).toEqual([
      expect.objectContaining({ id: user.id }),
      ws,
      rid,
      'Hi',
      null,
      mid,
    ]);

    stub.send.mockClear();
    expect((await hit('POST', `${base}/${rid}/messages`, { body: 'Hi' })).status).toBe(201);
    expect(stub.send.mock.calls[0][5]).toBeUndefined();

    stub.send.mockClear();
    const bad = await hit('POST', `${base}/${rid}/messages`, {
      body: 'Hi',
      parent_message_id: 'not-a-message',
    });
    expect(bad.status).toBe(400);
    expect(stub.send).not.toHaveBeenCalled();
  });
});
