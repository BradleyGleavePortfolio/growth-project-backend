// CHAT-REACTIONS-READ-BE, live on the replayed migration chain: the reactions and the replies a space message reads
// with, asked of the real SQL (community_responses, the grouped reply read, app.community_author_stays,
// app.community_author_unbanned, UserBlock). The coach C runs the members-only space S; V reads it, K is the control
// and H the person one rule hides at a time; X is a client of another coach. For the reactions the number on the page
// is always the number the tap answers; for the replies it is the number of live replies the page shows that reader.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import { CommunityPostsRepository } from '../../src/community/posts/community-posts.repository';
import { CommunityReactionsRepository } from '../../src/community/reactions/community-reactions.repository';
import { CommunityReactionsService } from '../../src/community/reactions/community-reactions.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-message-extras-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'C' | 'D' | 'V' | 'K' | 'H' | 'X';
const PEOPLE: Key[] = ['C', 'D', 'V', 'K', 'H', 'X']; // coaches first: clients reference them
const COACH: Partial<Record<Key, Key>> = { V: 'C', K: 'C', H: 'C', X: 'D' };
const LIKE = '👍';
const STRONG = '💪';

(DB_URL ? describe : describe.skip)(
  'CHAT-REACTIONS-READ-BE: reactions and replies on a message read (live)',
  () => {
    const statements: string[] = [];
    const prisma = new PrismaClient({
      datasources: { db: { url: DB_URL } },
      log: [{ emit: 'event', level: 'query' }],
    });
    prisma.$on('query', (e: { query: string }) => void statements.push(e.query));
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const messages = new CommunityMessagesRepository(db);
    const realtime = stub<CommunityRealtimeService>({
      broadcastCommunityEvent: async () => undefined,
    });
    const chat = new CommunityMessagesService(
      access,
      messages,
      realtime,
      stub<PlanContextService>({}),
      safety,
      stub<CommunityNotificationsService>({ pushEnabled: () => false }),
    );
    const taps = new CommunityReactionsService(
      access,
      new CommunityReactionsRepository(db),
      messages,
      new CommunityPostsRepository(db),
      realtime,
      safety,
    );
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const ws = randomUUID();
    const space = randomUUID();
    const run = randomUUID().slice(0, 8);
    const role = (k: Key) => (k === 'C' || k === 'D' ? 'coach' : 'student');
    const coachOf = (k: Key) => (COACH[k] ? id[COACH[k] as Key] : null);
    const user = (k: Key) => stub<User>({ id: id[k], role: role(k), coach_id: coachOf(k) });
    const say = async (k: Key, words: string, to?: string) =>
      (await chat.send(user(k), space, words, undefined, to)).message;
    const like = (k: Key, m: string, emoji = LIKE) => taps.react(user(k), 'message', m, emoji);
    const read = async (k: Key, m: string) => {
      const listed = (await chat.list(user(k), space, {})).messages.find((r) => r.id === m);
      const single = (await chat.getOne(user(k), m)).message;
      const of = (r: typeof single | undefined) => ({
        reactions: r?.reactions,
        reply_count: r?.reply_count,
        last_reply_at: r?.last_reply_at,
      });
      expect(of(single)).toEqual(of(listed));
      return of(single);
    };

    beforeAll(async () => {
      for (const k of PEOPLE) {
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`extras-${id[k]}`}, ${`Extras ${k}`}, ${role(k)}::"Role", ${coachOf(k)})`;
      }
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${id.C}, 'Extras workspace', ${`extras-${run}`}, now())`;
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
      VALUES (${space}::uuid, ${ws}::uuid, 'Extras space', 'members'::"CommunitySpaceVisibility", 'active', now())`;
      for (const k of ['V', 'K', 'H'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
        VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${space}::uuid, ${id[k]}, 'student', 'active', now())`;
      }
    });
    afterAll(() => prisma.$disconnect());

    const RULES: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
      [
        'blocked by the reader',
        () => prisma.userBlock.create({ data: { blocker_id: id.V, blocked_id: id.H } }),
        () => prisma.userBlock.deleteMany({ where: { blocker_id: id.V, blocked_id: id.H } }),
      ],
      [
        'who has blocked the reader',
        () => prisma.userBlock.create({ data: { blocker_id: id.H, blocked_id: id.V } }),
        () => prisma.userBlock.deleteMany({ where: { blocker_id: id.H, blocked_id: id.V } }),
      ],
      [
        'banned from the community',
        () =>
          prisma.communityWorkspaceBan.create({
            data: { workspace_id: ws, user_id: id.H, banned_by_id: id.C },
          }),
        () =>
          prisma.communityWorkspaceBan.deleteMany({ where: { workspace_id: ws, user_id: id.H } }),
      ],
      [
        'who left for another coach',
        () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.D } }),
        () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.C } }),
      ],
    ];

    it.each(RULES)(
      'someone %s: neither reactions nor replies count, exactly as in the tap; undone, both are back',
      async (_who, hide, undo) => {
        const m = await say('C', 'Who trained today?');
        await like('K', m.id);
        await like('H', m.id);
        await like('H', m.id, STRONG);
        const kept = await say('K', 'Me', m.id);
        const last = await say('H', 'Me too', m.id);
        const before = await like('V', m.id);
        const full = {
          reactions: before.reactions,
          reply_count: 2,
          last_reply_at: last.created_at,
        };
        expect(before.reactions).toEqual([
          { emoji: LIKE, count: 3, reacted_by_me: true },
          { emoji: STRONG, count: 1, reacted_by_me: false },
        ]);
        expect(await read('V', m.id)).toEqual(full);
        await hide();
        try {
          const after = await like('V', m.id);
          expect(after.reactions).toEqual([{ emoji: LIKE, count: 2, reacted_by_me: true }]);
          expect(await read('V', m.id)).toEqual({
            reactions: after.reactions,
            reply_count: 1,
            last_reply_at: kept.created_at,
          });
        } finally {
          await undo();
        }
        expect(await read('V', m.id)).toEqual(full);
      },
    );

    it('a deleted and a removed reply do not count; a deleted message reads nothing', async () => {
      const m = await say('C', 'How did it go?');
      const kept = await say('K', 'Great', m.id);
      const own = await say('K', 'Typo', m.id);
      const taken = await say('H', 'Off topic', m.id);
      await like('V', m.id);
      expect((await read('V', m.id)).reply_count).toBe(3);
      await chat.remove(user('K'), own.id);
      await chat.remove(user('C'), taken.id);
      expect(await read('V', m.id)).toEqual({
        reactions: [{ emoji: LIKE, count: 1, reacted_by_me: true }],
        reply_count: 1,
        last_reply_at: kept.created_at,
      });
      expect(await read('V', taken.id)).toEqual({
        reactions: [],
        reply_count: 0,
        last_reply_at: null,
      });
      await chat.remove(user('C'), m.id);
      expect((await chat.getOne(user('V'), m.id)).message).toMatchObject({
        deleted: true,
        reactions: [],
        reply_count: 0,
        last_reply_at: null,
      });
    });

    it('the answer of an edit stays as it is: none of the three keys', async () => {
      const m = await say('V', 'First words');
      await like('K', m.id);
      const { message } = await chat.edit(user('V'), m.id, 'Second words');
      expect(message.body).toBe('Second words');
      for (const key of ['reactions', 'reply_count', 'last_reply_at'])
        expect(message).not.toHaveProperty(key);
      expect((await read('V', m.id)).reactions).toHaveLength(1);
    });

    it('a client of another coach reads 404 for the page and for the message', async () => {
      const m = await say('C', 'Members only');
      const gone = { status: 404, response: { code: 'community.message.not_found' } };
      await expect(chat.list(user('X'), space, {})).rejects.toMatchObject(gone);
      await expect(chat.getOne(user('X'), m.id)).rejects.toMatchObject(gone);
    });

    it('a page of 50 sends the database as many statements as a page of 5', async () => {
      for (let i = 0; i < 25; i += 1) {
        const m = await say('C', `Message ${i}`);
        const reply = await say('K', `Reply ${i}`, m.id);
        await like('K', m.id);
        await like('H', reply.id);
      }
      const sent = async (limit: number) => {
        statements.length = 0;
        expect((await chat.list(user('V'), space, { limit: String(limit) })).messages).toHaveLength(
          limit,
        );
        return statements.length;
      };
      await sent(5); // the connection's own first statements
      const five = await sent(5);
      expect(five).toBeGreaterThan(0);
      expect(await sent(50)).toBe(five);
    });
  },
);
