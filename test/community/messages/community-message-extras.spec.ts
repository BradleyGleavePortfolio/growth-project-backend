/**
 * CHAT-REACTIONS-READ-BE: a space message read (the page and by id) says its reactions (`reactions`, the tap's own
 * shape), how many replies it has (`reply_count`) and when the last one came (`last_reply_at`).
 *
 * The heart is privacy: nobody learns anything about a person who is blocked (either way), banned or gone through a
 * number. So each number here is read next to what the same reader may see: the tap's own answer for reactions, the
 * replies the page itself lists for replies.
 *
 * Real services on the in-memory community double (the SQL rules on Postgres: test/rls/community-message-extras-rls).
 */
import { NotFoundException } from '@nestjs/common';
import type { User } from '@prisma/client';
import { CommunityAccessService } from '../../../src/community/community-access.service';
import { CommunityMessagesRepository } from '../../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../../src/community/plan-context/plan-context.service';
import { CommunityPostsRepository } from '../../../src/community/posts/community-posts.repository';
import { CommunityReactionsRepository } from '../../../src/community/reactions/community-reactions.repository';
import { CommunityReactionsService } from '../../../src/community/reactions/community-reactions.service';
import type { CommunityRealtimeService } from '../../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../../src/prisma.service';
import { type AccessRule, type AccessWorld, accessWorld } from '../access/member-content-fixture';
import type { InMemoryPrisma } from '../safety/in-memory-prisma';

/** The double stands in for its interface here and nowhere else. */
function stub<T>(v: unknown): T {
  return v as T;
}

const LIKE = '👍';
const STRONG = '💪';
const NOTHING = { reactions: [], reply_count: 0, last_reply_at: null };
const HIDDEN: AccessRule[] = [
  'blocked by the viewer',
  'has blocked the viewer',
  'banned from the community',
  'departed (moved to another coach)',
];

interface Extras {
  reactions?: Array<{ emoji: string; count: number; reacted_by_me: boolean }>;
  reply_count?: number;
  last_reply_at?: string | null;
}
const extrasIn = (m: object): Extras => {
  const { reactions, reply_count, last_reply_at } = m as Extras;
  return { reactions, reply_count, last_reply_at };
};

/** The same store, with every read it is asked for written down. */
function counted(db: InMemoryPrisma): { db: InMemoryPrisma; reads: string[] } {
  const reads: string[] = [];
  const watch = new Proxy(db, {
    get: (target, name: string) => {
      const value = Reflect.get(target, name) as unknown;
      if (name === '$queryRaw')
        return (...args: Parameters<InMemoryPrisma['$queryRaw']>) => {
          reads.push(name);
          return target.$queryRaw(...args);
        };
      if (name in target.tables === false && typeof value !== 'object') return value;
      return new Proxy(value as Record<string, (args?: unknown) => unknown>, {
        get: (delegate, method: string) =>
          typeof delegate[method] === 'function'
            ? (args?: unknown) => {
                reads.push(`${name}.${method}`);
                return delegate[method](args);
              }
            : delegate[method],
      });
    },
  });
  return { db: watch, reads };
}

function chatOn(db: InMemoryPrisma): CommunityMessagesService {
  const prisma = stub<PrismaService>(db);
  return new CommunityMessagesService(
    new CommunityAccessService(prisma),
    new CommunityMessagesRepository(prisma),
    stub<CommunityRealtimeService>({ broadcastCommunityEvent: async () => undefined }),
    stub<PlanContextService>({ validate: async () => null }),
    new CommunitySafetyService(prisma),
    stub<CommunityNotificationsService>({ pushEnabled: () => false }),
  );
}

describe('CHAT-REACTIONS-READ-BE: reactions and replies on a space message read', () => {
  let w: AccessWorld;
  let taps: CommunityReactionsService;

  beforeEach(async () => {
    w = await accessWorld();
    const prisma = stub<PrismaService>(w.db);
    taps = new CommunityReactionsService(
      new CommunityAccessService(prisma),
      new CommunityReactionsRepository(prisma),
      new CommunityMessagesRepository(prisma),
      new CommunityPostsRepository(prisma),
      stub<CommunityRealtimeService>({ broadcastCommunityEvent: async () => undefined }),
      w.safety,
    );
  });

  const say = async (who: User, words: string, to?: string) =>
    (await w.messages.send(who, w.cohortId, words, undefined, to)).message;
  const page = async (who: User) => (await w.messages.list(who, w.cohortId, {})).messages;
  const inPage = async (who: User, id: string) => {
    const row = (await page(who)).find((m) => m.id === id);
    if (!row) throw new Error('the message is not on the page');
    return extrasIn(row);
  };
  const byId = async (who: User, id: string) =>
    extrasIn((await w.messages.getOne(who, id)).message);
  const like = (who: User, id: string, emoji = LIKE) => taps.react(who, 'message', id, emoji);

  /** What the page and the read by id say, which is always the same. */
  const read = async (who: User, id: string) => {
    const [listed, single] = [await inPage(who, id), await byId(who, id)];
    expect(single).toEqual(listed);
    return listed;
  };

  it('two Likes, one of them mine: the page and the message by id say so; another reader has none of their own', async () => {
    const m = await say(w.coach, 'Leg day tomorrow');
    await like(w.control, m.id);
    await like(w.viewer, m.id);
    expect((await read(w.viewer, m.id)).reactions).toEqual([
      { emoji: LIKE, count: 2, reacted_by_me: true },
    ]);
    expect((await read(w.coach, m.id)).reactions).toEqual([
      { emoji: LIKE, count: 2, reacted_by_me: false },
    ]);
  });

  it('several reactions keep the order in which they first came, as in the answer of a tap', async () => {
    const m = await say(w.coach, 'New plan is up');
    await like(w.control, m.id, STRONG);
    await like(w.viewer, m.id, LIKE);
    const tap = await like(w.member('Third Member'), m.id, STRONG);
    expect(tap.reactions.map((r) => [r.emoji, r.count])).toEqual([
      [STRONG, 2],
      [LIKE, 1],
    ]);
    expect((await read(w.viewer, m.id)).reactions).toEqual([
      { emoji: STRONG, count: 2, reacted_by_me: false },
      { emoji: LIKE, count: 1, reacted_by_me: true },
    ]);
  });

  it('a message nobody reacted to or answered reads no reactions, 0 replies and no time', async () => {
    const m = await say(w.coach, 'Quiet one');
    expect(await read(w.viewer, m.id)).toEqual(NOTHING);
  });

  it.each(HIDDEN)(
    'someone %s: neither their Like nor their reply is counted, and the number is the one a tap answers',
    async (rule) => {
      const hidden = w.member('Hidden Member');
      const m = await say(w.coach, 'Who trained today?');
      await like(w.control, m.id);
      await like(hidden, m.id);
      await like(hidden, m.id, STRONG);
      const kept = await say(w.control, 'Me', m.id);
      const last = await say(hidden, 'Me too', m.id);

      const before = await like(w.viewer, m.id);
      expect(await read(w.viewer, m.id)).toEqual({
        reactions: before.reactions,
        reply_count: 2,
        last_reply_at: last.created_at,
      });
      expect(before.reactions).toEqual([
        { emoji: LIKE, count: 3, reacted_by_me: true },
        { emoji: STRONG, count: 1, reacted_by_me: false },
      ]);

      await w.apply(rule, hidden);
      const after = await like(w.viewer, m.id);
      // Not a zero either: a reaction only the hidden person chose is not there at all.
      expect(after.reactions).toEqual([{ emoji: LIKE, count: 2, reacted_by_me: true }]);
      expect(await read(w.viewer, m.id)).toEqual({
        reactions: after.reactions,
        reply_count: 1,
        last_reply_at: kept.created_at,
      });
    },
  );

  it.each(HIDDEN)(
    'when the only Like and the only reply are from someone %s, the message reads as if nobody had been there',
    async (rule) => {
      const hidden = w.member('Hidden Member');
      const m = await say(w.coach, 'Rest day');
      await like(hidden, m.id);
      await say(hidden, 'Finally', m.id);
      expect((await read(w.viewer, m.id)).reply_count).toBe(1);
      await w.apply(rule, hidden);
      expect(await read(w.viewer, m.id)).toEqual(NOTHING);
    },
  );

  it('a block hides the two people from each other only: everyone else still counts both', async () => {
    const hidden = w.member('Hidden Member');
    const m = await say(w.coach, 'Weekend plans?');
    await like(hidden, m.id);
    await say(hidden, 'A long run', m.id);
    await w.safety.block(w.viewer, hidden.id);
    expect(await read(w.viewer, m.id)).toEqual(NOTHING);
    expect(await read(w.control, m.id)).toMatchObject({
      reactions: [{ emoji: LIKE, count: 1, reacted_by_me: false }],
      reply_count: 1,
    });
    await w.safety.unblock(w.viewer, hidden.id);
    expect((await read(w.viewer, m.id)).reply_count).toBe(1);
  });

  it('four replies, one deleted by its author, one removed by the coach, one from a blocked person: one counts, with its time', async () => {
    const blocked = w.member('Blocked Member');
    const m = await say(w.coach, 'How did it go?');
    const kept = await say(w.control, 'Great', m.id);
    const own = await say(w.control, 'Typo', m.id);
    const removed = await say(w.control, 'Off topic', m.id);
    const theirs = await say(blocked, 'So so', m.id);
    expect(await read(w.viewer, m.id)).toMatchObject({
      reply_count: 4,
      last_reply_at: theirs.created_at,
    });
    await w.messages.remove(w.control, own.id);
    await w.messages.remove(w.coach, removed.id);
    await w.safety.block(w.viewer, blocked.id);
    expect(await read(w.viewer, m.id)).toMatchObject({
      reply_count: 1,
      last_reply_at: kept.created_at,
    });
    // The number is what the reader finds when they open the thread.
    const live = (await page(w.viewer)).filter((r) => r.parent_message_id === m.id && !r.deleted);
    expect(live.map((r) => r.id)).toEqual([kept.id]);
  });

  it('a reply reads 0 replies of its own (an answer to it joins the first message), and its own reactions', async () => {
    const m = await say(w.coach, 'Check in, please');
    const reply = await say(w.control, 'Done', m.id);
    const second = await say(w.viewer, 'Well done', reply.id); // joins the thread of m
    await like(w.viewer, reply.id);
    // A row that answers the reply itself, as no send writes it: still no replies under a reply.
    w.db.seed('communityMessage', {
      workspace_id: w.wsId,
      cohort_id: w.cohortId,
      scope: 'cohort',
      kind: 'text',
      sender_id: w.control.id,
      parent_message_id: reply.id,
      body: 'x',
    });
    expect(await read(w.viewer, reply.id)).toEqual({
      reactions: [{ emoji: LIKE, count: 1, reacted_by_me: true }],
      reply_count: 0,
      last_reply_at: null,
    });
    expect(await read(w.viewer, m.id)).toEqual({
      reactions: [],
      reply_count: 2,
      last_reply_at: second.created_at,
    });
  });

  it('only real chat replies of this space count: no post comment, no row of another space or of a direct chat', async () => {
    const m = await say(w.coach, 'Hello');
    const kept = await say(w.control, 'Hi', m.id);
    const row = {
      workspace_id: w.wsId,
      cohort_id: w.cohortId,
      scope: 'cohort',
      kind: 'text',
      sender_id: w.control.id,
      parent_message_id: m.id,
      body: 'x',
    };
    const elsewhere = w.db.seed('communityCohort', { workspace_id: w.wsId, name: 'Other' });
    w.db.seed('communityMessage', { ...row, plan_context_type: 'community_post_comment' });
    w.db.seed('communityMessage', { ...row, cohort_id: elsewhere.id });
    w.db.seed('communityMessage', { ...row, scope: 'dm' });
    // A reaction on a post or a comment that carries the same id is not this message's.
    for (const target_type of ['post', 'comment'])
      w.db.seed('communityResponse', {
        workspace_id: w.wsId,
        target_type,
        target_id: m.id,
        user_id: w.control.id,
        response_kind: LIKE,
      });
    expect(await read(w.viewer, m.id)).toEqual({
      reactions: [],
      reply_count: 1,
      last_reply_at: kept.created_at,
    });
  });

  it('a deleted message and a removed one read no reactions, 0 replies and no time', async () => {
    const own = await say(w.control, 'My words');
    const taken = await say(w.control, 'Other words');
    for (const m of [own, taken]) {
      await like(w.viewer, m.id);
      await say(w.viewer, 'Yes', m.id);
    }
    await w.messages.remove(w.control, own.id);
    await w.messages.remove(w.coach, taken.id);
    // The author's own delete leaves the page; by id it answers that it is deleted.
    expect((await page(w.viewer)).map((m) => m.id)).not.toContain(own.id);
    expect(await byId(w.viewer, own.id)).toEqual(NOTHING);
    // A coach's removal keeps its place on the page, without a count.
    const [placeholder] = (await page(w.viewer)).filter((m) => m.id === taken.id);
    expect(placeholder).toMatchObject({ deleted: true, body: null, ...NOTHING });
    expect(await byId(w.viewer, taken.id)).toEqual(NOTHING);
  });

  // The answer of an edit, the third write: the live spec (its SQL needs Postgres).
  it('the answers of a send and of both deletes stay as they are: none of the three keys', async () => {
    const sent = await say(w.viewer, 'First');
    const deleted = (await w.messages.remove(w.viewer, sent.id)).message;
    const removed = (await w.messages.remove(w.coach, (await say(w.viewer, 'Second')).id)).message;
    for (const answer of [sent, deleted, removed])
      for (const key of ['reactions', 'reply_count', 'last_reply_at'])
        expect(answer).not.toHaveProperty(key);
  });

  it('a client of another coach gets the same 404 for the page and the message, and no count is read for them', async () => {
    const m = await say(w.coach, 'Members only');
    await like(w.control, m.id);
    const stranger = stub<User>(
      w.db.seed('user', {
        role: 'student',
        name: 'Not Here',
        deleted_at: null,
        coach_id: w.db.seed('user', { role: 'coach', name: 'Coach Two', coach_id: null }).id,
      }),
    );
    const watch = counted(w.db);
    const chat = chatOn(watch.db);
    for (const ask of [chat.list(stranger, w.cohortId, {}), chat.getOne(stranger, m.id)]) {
      const error = await ask.then(
        () => null,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(NotFoundException);
      expect((error as NotFoundException).getResponse()).toEqual({
        error: 'not_found',
        code: 'community.message.not_found',
      });
    }
    expect(watch.reads).not.toEqual([]);
    expect(watch.reads.filter((r) => /communityResponse|groupBy/.test(r))).toEqual([]);
  });

  it('the coach who may read only their own client\u2019s row in a public space gets it without the three keys', async () => {
    const coach = stub<User>(
      w.db.seed('user', { role: 'coach', name: 'Coach Two', deleted_at: null, coach_id: null }),
    );
    const guest = w.member('Guest Member');
    const m = await say(guest, 'Hello from the public space');
    await like(w.control, m.id);
    await say(w.control, 'Welcome', m.id);
    const ofCoach = await say(w.coach, 'Open house on Friday');
    await like(guest, ofCoach.id);
    await say(guest, 'I will be there', ofCoach.id);
    const space = w.db.table('communityCohort').find((c) => c.id === w.cohortId);
    Object.assign(space ?? {}, { visibility: 'public' });
    w.db.table('communityMembership').forEach((s) => {
      if (s.user_id === guest.id) s.role = 'member'; // a public space's member keeps their own coach
    });
    Object.assign(guest, { coach_id: coach.id });
    const row = (await w.messages.getOne(coach, m.id)).message;
    expect(row.body).toBe('Hello from the public space');
    for (const key of ['reactions', 'reply_count', 'last_reply_at'])
      expect(row).not.toHaveProperty(key);
    // The space's own members read both.
    expect(await byId(w.viewer, m.id)).toMatchObject({
      reactions: [{ emoji: LIKE, count: 1, reacted_by_me: false }],
      reply_count: 1,
    });
    // In a public space a guest, another coach's client, has not left: what they do there counts.
    expect(await read(w.viewer, ofCoach.id)).toMatchObject({
      reactions: [{ emoji: LIKE, count: 1, reacted_by_me: false }],
      reply_count: 1,
    });
  });

  it('a page of 50 makes the same number of database reads as a page of 5, and the order and the cursor are kept', async () => {
    const people = [w.control, w.member('Third Member'), w.member('Fourth Member')];
    const sent: string[] = [];
    for (let i = 0; i < 26; i += 1) {
      const m = await say(w.coach, `Message ${i}`);
      const reply = await say(people[i % 3], `Reply ${i}`, m.id);
      sent.push(m.id, reply.id);
      for (const p of people) await like(p, m.id);
      await like(w.viewer, reply.id);
    }
    const blocked = w.member('Blocked Member');
    await like(blocked, sent[50]);
    await w.safety.block(w.viewer, blocked.id);
    const newestFirst = [...sent].reverse();
    const readsOf = async (limit: number) => {
      const watch = counted(w.db);
      const res = await chatOn(watch.db).list(w.viewer, w.cohortId, { limit: String(limit) });
      expect(res.messages.map((m) => m.id)).toEqual(newestFirst.slice(0, limit));
      expect(res.next_before).toBe(res.messages[limit - 1].created_at);
      const [reply, first] = res.messages;
      expect(extrasIn(first)).toMatchObject({
        reactions: [{ emoji: LIKE, count: 3, reacted_by_me: false }],
        reply_count: 1,
        last_reply_at: reply.created_at,
      });
      return watch.reads;
    };
    const [five, fifty] = [await readsOf(5), await readsOf(50)];
    expect(fifty).toEqual(five);
    // The reactions and the replies are one read each, whatever the page holds.
    expect(fifty.filter((r) => r === 'communityResponse.findMany')).toHaveLength(1);
    expect(fifty.filter((r) => r === 'communityMessage.groupBy')).toHaveLength(1);
  });

  it('a page without a live message asks for neither reactions nor replies', async () => {
    const m = await say(w.control, 'Gone soon');
    await w.messages.remove(w.coach, m.id);
    const watch = counted(w.db);
    expect((await chatOn(watch.db).list(w.viewer, w.cohortId, {})).messages).toHaveLength(1);
    expect(watch.reads.filter((r) => /communityResponse|groupBy/.test(r))).toEqual([]);
  });
});
