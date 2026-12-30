// THREADS-BE, live on the replayed migration chain (20270502015400): the threads a person is in, the page of one
// thread, how far they read it, and a reply that stands in its thread alone. The real routes over the real services
// and SQL. The coach C runs the members-only spaces "all" (everyone) and "two" (K, M, H); K asks, M and B answer, J
// is a member who takes no part, H is the person one rule hides at a time; X is a client of another coach, D.
import { randomUUID } from 'crypto';
import { Prisma, PrismaClient, type User } from '@prisma/client';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import type { CommunityImageStore } from '../../src/community/images/community-image-store';
import { mintImageKey } from '../../src/community/images/community-image-store';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpacePushService } from '../../src/community/space-push/community-space-push.service';
import {
  CommunitySpaceReadsService,
  spaceUnreadCounts,
} from '../../src/community/space-reads/community-space-reads.service';
import { CommunityThreadsController } from '../../src/community/threads/community-threads.controller';
import { CommunityThreadsService } from '../../src/community/threads/community-threads.service';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-threads-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Key = 'C' | 'D' | 'K' | 'M' | 'B' | 'J' | 'H' | 'X';
const PEOPLE: Key[] = ['C', 'D', 'K', 'M', 'B', 'J', 'H', 'X']; // coaches first: clients reference them
const NAME: Record<Key, string> = {
  C: 'Cora Coach',
  D: 'Dan Coach',
  K: 'Kim Lund',
  M: 'Maya Moss',
  B: 'Ben Stone',
  J: 'Jordan Hart',
  H: 'Hal Pike',
  X: 'Xan Reed',
};
type Space = 'all' | 'two';
const MISSING = { status: 404, response: { code: 'community.message.not_found' } };
const BAD = { status: 400, response: { code: 'community.threads.invalid_query' } };

(DB_URL ? describe : describe.skip)('THREADS-BE: threads, their page and their line (live)', () => {
  const statements: string[] = [];
  const prisma = new PrismaClient({
    datasources: { db: { url: DB_URL } },
    log: [{ emit: 'event', level: 'query' }],
  });
  prisma.$on('query', (e: { query: string }) => void statements.push(e.query));
  const db = stub<PrismaService>(prisma);
  const access = new CommunityAccessService(db);
  const safety = new CommunitySafetyService(db);
  const repo = new CommunityMessagesRepository(db);
  const realtime = stub<CommunityRealtimeService>({
    broadcastCommunityEvent: async () => undefined,
    onSpaceMessageStored: () => undefined,
  });
  const chat = new CommunityMessagesService(
    access,
    repo,
    realtime,
    stub<PlanContextService>({}),
    safety,
    stub<CommunityNotificationsService>({ pushEnabled: () => false }),
    stub<CommunityImageStore>({
      check: async () => ({ result: 'ok', size: 2048 }),
      publish: async () => undefined,
      createSignedDownload: async () => null,
    }),
  );
  const routes = new CommunityThreadsController(
    new CommunityThreadsService(db, access, safety, chat, repo),
  );
  const activity = new CommunityActivityService(db, safety);
  const reads = new CommunitySpaceReadsService(db, access, safety);
  const quiet = new CommunityLeaveMuteService(db, access, safety, realtime);
  const rung = jest.fn((_push: { user_id: string }) => undefined);
  const push = new CommunitySpacePushService(
    db,
    stub<NotificationsService>({ sendPush: async (p: { user_id: string }) => rung(p) }),
    realtime,
  );

  const ids = <T extends string>(list: readonly T[]) =>
    Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<T, string>;
  const id = ids(PEOPLE);
  const sub = ids(PEOPLE);
  const space = ids(['all', 'two'] as const);
  const ws = randomUUID();
  const run = randomUUID().slice(0, 8);
  const role = (k: Key) => (k === 'C' || k === 'D' ? 'coach' : 'student');
  const coachOf = (k: Key) => (role(k) === 'coach' ? null : k === 'X' ? id.D : id.C);
  const user = (k: Key) => stub<User>({ id: id[k], role: role(k), coach_id: coachOf(k) });
  const req = (k: Key) =>
    stub<Parameters<CommunityThreadsController['list']>[0]>({ user: user(k) });

  // Every written row is a second after the one before, from an hour ago; a route's own send comes after them all.
  let tick = 0;
  let t0 = Date.now() - 3600_000;
  const at = () => new Date(t0 + 1000 * ++tick);
  const say = async (
    k: Key,
    words: string,
    o: { to?: string; at?: Space; alone?: boolean; when?: Date } = {},
  ): Promise<string> => {
    const root = o.to
      ? await prisma.communityMessage.findFirstOrThrow({
          where: { id: o.to },
          select: { created_at: true, cohort_id: true },
        })
      : null;
    const m = await prisma.communityMessage.create({
      data: {
        workspace_id: ws,
        cohort_id: root?.cohort_id ?? space[o.at ?? 'all'],
        scope: 'cohort',
        sender_id: id[k],
        body: words,
        created_at: o.when ?? at(),
        ...(root ? { parent_message_id: o.to, parent_message_at: root.created_at } : {}),
        ...(o.alone ? { in_space: false } : {}),
      },
    });
    return m.id;
  };
  const list = (k: Key, q: Record<string, string> = {}) => routes.list(req(k), q);
  const row = async (k: Key, thread: string) =>
    (await list(k)).threads.find((t) => t.thread_message_id === thread);
  const page = (k: Key, m: string, q: Record<string, string> = {}) => routes.replies(req(k), m, q);
  const shown = async (k: Key, m: string) => (await page(k, m)).replies.map((r) => r.id);
  const mark = (k: Key, m: string, upTo: string) =>
    routes.markRead(req(k), m, { message_id: upTo });
  const timeOf = async (m: string) =>
    (await prisma.communityMessage.findFirstOrThrow({ where: { id: m } })).created_at.toISOString();
  const lines = () => prisma.communityThreadRead.count();
  const number = async (k: Key, s: Space = 'all') =>
    (await spaceUnreadCounts(db, id[k], [space[s]])).get(space[s]);
  const unread = async (k: Key) =>
    (await activity.list(user(k), { limit: '50' })).items.filter((i) => i.unread).map((i) => i.id);
  const reply = (k: Key, words: string, to: string, also?: boolean, key?: string) =>
    chat
      .send(user(k), space.all, words, undefined, to, undefined, undefined, key, undefined, {
        also_to_space: also,
      })
      .then((r) => r.message);
  const as = <T>(k: Key, query: (tx: Prisma.TransactionClient) => Promise<T>, dbRole: string) =>
    prisma.$transaction(async (tx: Prisma.TransactionClient) => {
      await tx.$executeRawUnsafe(`SET LOCAL ROLE ${dbRole}`);
      await tx.$executeRawUnsafe(
        `SELECT set_config('request.jwt.claims', $1, true)`,
        JSON.stringify({ sub: sub[k], role: dbRole }),
      );
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, id[k]);
      await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_role', $1, true)`, role(k));
      return query(tx);
    });
  const refusedBy = (work: Promise<unknown>): Promise<string> =>
    work.then(
      () => 'no error',
      (e: { code?: string; meta?: { code?: string } }) =>
        String(e.code === 'P2010' ? e.meta?.code : e.code),
    );

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
    for (const k of PEOPLE) {
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${sub[k]}, ${`threads-${id[k]}`}, ${NAME[k]}, ${role(k)}::"Role", ${coachOf(k)})`;
    }
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${id.C}, 'Threads workspace', ${`threads-${run}`}, now())`;
    for (const [s, members] of [
      ['all', ['K', 'M', 'B', 'J', 'H']],
      ['two', ['K', 'M', 'H']],
    ] as const) {
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "status", "updated_at")
        VALUES (${space[s]}::uuid, ${ws}::uuid, ${`Threads ${s}`}, 'members'::"CommunitySpaceVisibility", 'active', now())`;
      for (const k of members) {
        await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
          VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${space[s]}::uuid, ${id[k]}, 'student', 'active', now())`;
      }
    }
  });
  beforeEach(async () => {
    // Each case starts with empty spaces, no line and no setting.
    await prisma.$executeRaw`DELETE FROM "community_messages" WHERE "workspace_id" = ${ws}::uuid`;
    await prisma.$executeRaw`DELETE FROM "community_thread_reads"`;
    await prisma.$executeRaw`DELETE FROM "community_thread_prefs"`;
    await prisma.$executeRaw`DELETE FROM "community_space_reads"`;
    await prisma.$executeRaw`DELETE FROM "community_activity_reads"`;
    t0 = Date.now() - 3600_000;
    rung.mockClear();
  });
  afterAll(async () => {
    delete process.env.FEATURE_COMMUNITY_SPACE_PUSH;
    await prisma.$disconnect();
  });

  /** H is hidden from K by one rule at a time; the second function undoes it. */
  const RULES: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    [
      'blocked by the reader',
      () => prisma.userBlock.create({ data: { blocker_id: id.K, blocked_id: id.H } }),
      () => prisma.userBlock.deleteMany({ where: { blocker_id: id.K } }),
    ],
    [
      'who has blocked the reader',
      () => prisma.userBlock.create({ data: { blocker_id: id.H, blocked_id: id.K } }),
      () => prisma.userBlock.deleteMany({ where: { blocker_id: id.H } }),
    ],
    [
      'banned from the community',
      () =>
        prisma.communityWorkspaceBan.create({
          data: { workspace_id: ws, user_id: id.H, banned_by_id: id.C },
        }),
      () => prisma.communityWorkspaceBan.deleteMany({ where: { user_id: id.H } }),
    ],
    [
      'who left for another coach',
      () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.D } }),
      () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.C } }),
    ],
  ];

  // ── the threads I am in ─────────────────────────────────────────────────

  it('Kim asks, Maya and Ben answer: all three are in the thread, Jordan is not', async () => {
    const ask = await say('K', 'Who trains on Sunday?');
    const maya = await say('M', 'Me', { to: ask });
    const ben = await say('B', 'Me too', { to: ask });
    await say('J', 'A message without an answer');
    const stored = await prisma.communityMessage.findFirstOrThrow({ where: { id: ben } });
    const person = (k: Key, name: string) => ({
      id: id[k],
      name,
      is_coach: false,
      avatar_url: null,
    });
    expect(await list('K')).toEqual({
      threads: [
        {
          thread_message_id: ask,
          workspace_id: ws,
          space: { id: space.all, name: 'Threads all', kind: 'chat' },
          author: person('K', 'Kim'),
          kind: 'text',
          title: null,
          excerpt: 'Who trains on Sunday?',
          reply_count: 2,
          last_reply_at: stored.created_at.toISOString(),
          last_reply_author: person('B', 'Ben'),
          new_count: 2,
          first_new_id: maya,
          muted: false,
        },
      ],
      next_before: null,
      new_threads: 1,
    });
    // Maya answered before Ben, so his answer is new to her; to Ben, Maya's came before he was in it.
    expect(await row('M', ask)).toMatchObject({ reply_count: 2, new_count: 1, first_new_id: ben });
    expect(await row('B', ask)).toMatchObject({ reply_count: 2, new_count: 0, first_new_id: null });
    expect(await list('J')).toEqual({ threads: [], next_before: null, new_threads: 0 });
  });

  it('who follows a thread is in it, and only the replies since then are new', async () => {
    const ask = await say('K', 'Anyone for a swim?');
    await say('M', 'Yes', { to: ask });
    await quiet.setThread(user('J'), space.all, ask, 'muted');
    expect(await row('J', ask)).toBeUndefined(); // muting is not taking part
    await quiet.clearThread(user('J'), space.all, ask, 'muted');
    expect(await row('J', ask)).toMatchObject({ reply_count: 1, new_count: 0 });
    const later = await say('B', 'Me too', { to: ask, when: new Date(Date.now() + 1000) });
    expect(await row('J', ask)).toMatchObject({ new_count: 1, first_new_id: later });
  });

  it('the newest reply is first, and a page of one walks every thread once, two of the same instant too', async () => {
    const when = at();
    const asks: string[] = [];
    for (const words of ['one', 'two', 'three', 'four']) asks.push(await say('K', words));
    await say('M', 'to three', { to: asks[2] });
    for (const i of [0, 3]) await say('M', 'same instant', { to: asks[i], when });
    await say('B', 'to two', { to: asks[1] });
    const whole = (await list('K')).threads.map((t) => t.thread_message_id);
    expect(whole.slice(0, 2)).toEqual([asks[1], asks[2]]);
    expect(new Set(whole.slice(2))).toEqual(new Set([asks[0], asks[3]]));
    const walked: string[] = [];
    let before: string | null = null;
    do {
      const got = await list('K', { limit: '1', ...(before ? { before } : {}) });
      expect(got.new_threads).toBe(4); // of all threads, on every page, an empty one too
      walked.push(...got.threads.map((t) => t.thread_message_id));
      before = got.next_before;
    } while (before);
    expect(walked).toEqual(whole);
  });

  it('two threads with new replies: 2; one read: 1; a muted one never counts, nor one in a space on Mute all', async () => {
    const [a, b] = [await say('K', 'First'), await say('K', 'Second', { at: 'two' })];
    const inA = await say('M', 'to first', { to: a });
    await say('M', 'to second', { to: b });
    expect((await list('K')).new_threads).toBe(2);
    await mark('K', a, inA);
    expect(await row('K', a)).toMatchObject({ new_count: 0, first_new_id: null });
    expect((await list('K')).new_threads).toBe(1);
    await quiet.setThread(user('K'), space.two, b, 'muted');
    expect(await row('K', b)).toMatchObject({ muted: true, new_count: 0, reply_count: 1 });
    expect((await list('K')).new_threads).toBe(0);
    await say('B', 'one more', { to: a });
    expect((await list('K')).new_threads).toBe(1);
    await reads.setNotify(user('K'), space.all, { notify_mode: 'mute_all' });
    expect((await list('K')).new_threads).toBe(0);
    expect(await row('K', a)).toMatchObject({ new_count: 1, muted: false }); // its row keeps its number
  });

  it('a thread I left and a space I left are out; my own reply follows the thread again', async () => {
    const [a, b] = [await say('K', 'First'), await say('K', 'Second', { at: 'two' })];
    await say('M', 'to first', { to: a });
    await say('M', 'to second', { to: b });
    await quiet.setThread(user('K'), space.all, a, 'left');
    await quiet.leave(user('K'), space.two);
    expect(await list('K')).toEqual({ threads: [], next_before: null, new_threads: 0 });
    await reply('K', 'Back again', a, false);
    expect((await list('K')).threads.map((t) => t.thread_message_id)).toEqual([a]);
  });

  it('a reply its author deleted or the coach removed counts nowhere and is not the last', async () => {
    const ask = await say('K', 'Who has the key?');
    const stays = await say('B', 'I do', { to: ask });
    const [deleted, removed] = [
      await say('M', 'Me', { to: ask }),
      await say('M', 'No', { to: ask }),
    ];
    expect(await row('K', ask)).toMatchObject({ reply_count: 3, new_count: 3 });
    await chat.remove(user('M'), deleted);
    await chat.remove(user('C'), removed);
    expect(await row('K', ask)).toMatchObject({
      reply_count: 1,
      new_count: 1,
      first_new_id: stays,
      last_reply_author: { id: id.B },
    });
    await chat.remove(user('B'), stays);
    expect(await list('K')).toMatchObject({ threads: [], new_threads: 0 });
  });

  it('joining a space again reads its threads up to then, as it reads the space', async () => {
    const ask = await say('K', 'Before I go', { at: 'two' });
    const first = await say('M', 'Bye', { to: ask });
    await mark('K', ask, first);
    await quiet.leave(user('K'), space.two);
    await say('M', 'While you are away', { to: ask });
    await say('M', 'In the thread only', { to: ask, alone: true });
    await quiet.join(user('K'), space.two);
    expect(await row('K', ask)).toMatchObject({ reply_count: 3, new_count: 0 });
    await say('M', 'Welcome back', { to: ask, when: new Date(Date.now() + 1000) });
    expect(await row('K', ask)).toMatchObject({ new_count: 1 });
  });

  it('who comes back by a link after the coach removed them has nothing new from the time away', async () => {
    const link = new CommunityPublicInvitesService(db, access, quiet);
    const token = randomUUID().replace(/-/g, '').slice(0, 22);
    const seat = { cohort_id: space.two, user_id: id.K };
    const open = (visibility: 'public' | 'members') =>
      prisma.communityCohort.update({ where: { id: space.two }, data: { visibility } });
    const ask = await say('K', 'Before I go', { at: 'two' });
    const first = await say('M', 'Bye', { to: ask });
    await mark('K', ask, first);
    await open('public');
    await prisma.communitySpaceInvite.create({ data: { cohort_id: space.two, token } });
    try {
      await prisma.communityMembership.updateMany({ where: seat, data: { status: 'removed' } });
      await say('M', 'While you are away', { to: ask });
      await say('M', 'In the thread only', { to: ask, alone: true });
      expect(await link.join(user('K'), token)).toMatchObject({ joined_now: true });
      expect(await number('K', 'two')).toBe(0);
      expect(await row('K', ask)).toMatchObject({ reply_count: 3, new_count: 0 });
      expect(await list('K')).toMatchObject({ new_threads: 0 });
      await say('M', 'Welcome back', { to: ask, when: new Date(Date.now() + 1000) });
      expect(await row('K', ask)).toMatchObject({ new_count: 1 });
    } finally {
      await prisma.communityMembership.updateMany({ where: seat, data: { status: 'active' } });
      await prisma.communitySpaceInvite.deleteMany({ where: { cohort_id: space.two } });
      await open('members');
    }
  });

  it.each(RULES)(
    'someone %s: their replies are not counted, not listed and not the last; their own thread keeps the rest',
    async (_who, hide, undo) => {
      const ask = await say('K', 'Who is in?');
      const maya = await say('M', 'Me', { to: ask });
      const theirs = await say('H', 'Me too', { to: ask });
      const only = await say('K', 'Nobody else?');
      await say('H', 'Only me', { to: only });
      const hals = await say('H', 'My own question');
      const mine = await say('K', 'My answer', { to: hals });
      const after = await say('M', 'Mine too', { to: hals });
      expect((await list('K')).new_threads).toBe(3);
      expect(await row('K', ask)).toMatchObject({ reply_count: 2, new_count: 2 });
      expect((await list('K')).threads).toHaveLength(3);
      await hide();
      try {
        const got = await list('K');
        expect(got.threads.map((t) => t.thread_message_id)).toEqual([ask]);
        expect(got.threads[0]).toMatchObject({
          reply_count: 1,
          new_count: 1,
          last_reply_author: { id: id.M },
        });
        expect(got.new_threads).toBe(1);
        const open = await page('K', ask);
        expect(open.replies.map((r) => r.id)).toEqual([maya]);
        expect(open.reply_count).toBe(1);
        // Their first message is gone; the answers that still stand are shown, from their own id too.
        for (const from of [hals, mine])
          expect(await page('K', from)).toMatchObject({
            thread_message_id: hals,
            root: null,
            reply_count: 2,
            replies: [{ id: mine, parent: { id: hals, gone: true } }, { id: after }],
          });
        await expect(page('K', theirs)).rejects.toMatchObject(MISSING);
        await expect(mark('K', ask, theirs)).rejects.toMatchObject(MISSING);
        await expect(mark('K', hals, hals)).rejects.toMatchObject(MISSING);
        expect(await lines()).toBe(0);
      } finally {
        await undo();
      }
      expect(await row('K', ask)).toMatchObject({ reply_count: 2, new_count: 2 });
      expect((await list('K')).threads).toHaveLength(3);
      expect(await shown('K', ask)).toEqual([maya, theirs]);
    },
  );

  // ── the page of one thread ──────────────────────────────────────────────

  it('the page holds the first message and its replies, oldest first, each the very row the chat shows', async () => {
    const ask = await say('K', 'How was it?');
    const first = await reply('M', 'Great', ask, true);
    const alone = await reply('B', 'Hard', ask, false);
    const taken = await reply('H', 'Off topic', ask);
    await chat.remove(user('C'), taken.id);
    const own = await reply('M', 'Typo', ask);
    await chat.remove(user('M'), own.id);
    await prisma.communityResponse.create({
      data: {
        workspace_id: ws,
        target_type: 'message',
        target_id: first.id,
        user_id: id.K,
        response_kind: '👍',
      },
    });
    const got = await page('K', ask);
    const inChat = new Map(
      (await chat.list(user('K'), space.all, {})).messages.map((m) => [m.id, m]),
    );
    expect(got).toEqual({
      thread_message_id: ask,
      space: { id: space.all, name: 'Threads all', kind: 'chat' },
      root: inChat.get(ask),
      replies: [first.id, alone.id, taken.id].map((r) => inChat.get(r)),
      reply_count: 2,
      next_after: null,
    });
    expect(got.replies[0].reactions).toHaveLength(1);
    expect(got.replies.map((r) => r.also_to_space)).toEqual([undefined, false, undefined]);
    expect(got.replies[2]).toMatchObject({ deleted: true, removed_by: { role: 'coach' } });
    // A reply's id opens the same thread.
    expect(await page('K', alone.id)).toEqual(got);
    await expect(page('K', own.id)).rejects.toMatchObject(MISSING);
  });

  it('a reply quotes the title of the announcement it answers, in the chat and in its thread; none is null', async () => {
    const post = await say('C', 'Bring your own bottle');
    await prisma.communityMessage.updateMany({
      where: { id: post },
      data: { title: 'Week 3 starts Monday' },
    });
    const answer = await say('K', 'I am in', { to: post });
    const quote = async () => {
      const [inThread] = (await page('M', post)).replies;
      const inChat = (await chat.list(user('M'), space.all, {})).messages[0];
      expect([inThread.id, inThread]).toEqual([answer, inChat]);
      return inThread.parent;
    };
    expect(await quote()).toMatchObject({
      title: 'Week 3 starts Monday',
      snippet: 'Bring your own bottle',
    });
    await prisma.communityMessage.updateMany({ where: { id: post }, data: { title: null } });
    expect(await quote()).toMatchObject({ gone: false, title: null });
    await prisma.communityMessage.updateMany({ where: { id: post }, data: { title: 'Week 4' } });
    await chat.remove(user('C'), post);
    expect(await quote()).toMatchObject({ gone: true, title: null, snippet: null });
  });

  it('a page of one walks every reply once, two of the same instant too', async () => {
    const ask = await say('K', 'Count with me');
    const when = at();
    for (const k of ['M', 'B', 'H'] as const) await say(k, 'same instant', { to: ask, when });
    await say('M', 'last', { to: ask });
    const whole = await shown('K', ask);
    expect(whole).toHaveLength(4);
    const walked: string[] = [];
    let after: string | null = null;
    do {
      const got = await page('K', ask, { limit: '1', ...(after ? { after } : {}) });
      expect(got.root?.id).toBe(ask);
      expect(got.reply_count).toBe(4);
      walked.push(...got.replies.map((r) => r.id));
      after = got.next_after;
    } while (after);
    expect(walked).toEqual(whole);
  });

  it('a first message that is deleted or removed: null, with the replies that still stand; none left: 404', async () => {
    for (const by of ['K', 'C'] as const) {
      const ask = await say('K', 'Never mind');
      const maya = await say('M', 'Too late', { to: ask });
      await chat.remove(user(by), ask);
      expect(await page('B', ask)).toMatchObject({
        root: null,
        reply_count: 1,
        replies: [{ id: maya, body: 'Too late' }],
      });
      expect((await list('M')).threads).toEqual([]);
      await chat.remove(user('M'), maya);
      await expect(page('B', ask)).rejects.toMatchObject(MISSING);
    }
    const quietOne = await say('K', 'No answer yet');
    expect(await page('B', quietOne)).toMatchObject({ replies: [], reply_count: 0 });
  });

  // ── how far I read ──────────────────────────────────────────────────────

  it('the line moves forward, never back, and is of this person and this thread only', async () => {
    const ask = await say('K', 'Ready?');
    const one = await say('M', 'one', { to: ask });
    const two = await say('B', 'two', { to: ask });
    const other = await say('K', 'Another');
    const elsewhere = await say('M', 'elsewhere', { to: other });
    const line = { thread_message_id: ask, last_read_at: await timeOf(two) };
    expect(await mark('K', one, two)).toEqual(line); // a reply's id names its thread
    expect(await mark('K', ask, one)).toEqual(line);
    expect(await mark('K', ask, ask)).toEqual(line);
    expect(await row('K', ask)).toMatchObject({ new_count: 0 });
    expect(await row('K', other)).toMatchObject({ new_count: 1 });
    expect(await row('M', ask)).toMatchObject({ new_count: 1 });
    const deleted = await say('B', 'three', { to: ask });
    await chat.remove(user('B'), deleted);
    for (const m of [elsewhere, other, deleted, randomUUID()])
      await expect(mark('K', ask, m)).rejects.toMatchObject(MISSING);
    expect(await lines()).toBe(1);
  });

  it('on the first day no thread is new once its space was read; then the line in the thread decides', async () => {
    const ask = await say('K', 'An old thread');
    const old = await say('M', 'An old answer', { to: ask });
    expect(await row('K', ask)).toMatchObject({ new_count: 1 });
    await reads.markRead(user('K'), space.all, old);
    expect(await list('K')).toMatchObject({ threads: [{ new_count: 0 }], new_threads: 0 });
    const fresh = await say('B', 'A new answer', { to: ask });
    expect(await row('K', ask)).toMatchObject({ new_count: 1, first_new_id: fresh });
    await mark('K', ask, old);
    await reads.markRead(user('K'), space.all, fresh);
    expect(await row('K', ask)).toMatchObject({ new_count: 1 });
    await mark('K', ask, fresh);
    expect(await row('K', ask)).toMatchObject({ new_count: 0 });
  });

  it('the first line in a thread never stands behind what the line of the space covered', async () => {
    const ask = await say('K', 'An old thread');
    const [one, two, three] = [
      await say('M', 'one', { to: ask }),
      await say('B', 'two', { to: ask }),
      await say('M', 'three', { to: ask }),
    ];
    await reads.markRead(user('K'), space.all, two);
    expect(await row('K', ask)).toMatchObject({ new_count: 1, first_new_id: three });
    expect(await mark('K', ask, one)).toEqual({
      thread_message_id: ask,
      last_read_at: await timeOf(two),
    });
    expect(await row('K', ask)).toMatchObject({ new_count: 1, first_new_id: three });
    // Nobody else's line is read for it: Ben has read nothing in the space, so his goes to the message alone.
    expect(await mark('B', ask, one)).toMatchObject({ last_read_at: await timeOf(one) });
    // A line that is there moves only by a mark in the thread.
    await reads.markRead(user('K'), space.all, three);
    await mark('K', ask, one);
    expect(await row('K', ask)).toMatchObject({ new_count: 1, first_new_id: three });
  });

  it('it stops before an unread reply that was sent to the thread alone, and only before one that counts for the reader', async () => {
    const ask = await say('K', 'Where do we meet?');
    const one = await say('M', 'one', { to: ask });
    const early = await say('M', 'For Kim', { to: ask, alone: true });
    const two = await say('M', 'two', { to: ask });
    const bens = await say('B', 'Ben answers', { to: ask });
    const mine = await say('K', 'My own words', { to: ask, alone: true });
    const hals = await say('H', 'From Hal', { to: ask, alone: true });
    const last = await say('M', 'last', { to: ask });
    const fresh = { last_read_at: await timeOf(last) };
    for (const k of ['K', 'B', 'M', 'J'] as const) await reads.markRead(user(k), space.all, last);
    const block = { blocker_id: id.K, blocked_id: id.H };
    await prisma.userBlock.create({ data: block });
    try {
      // Kim asked, so Maya's first reply for the thread alone is unread: the line stops before it.
      await mark('K', ask, one);
      expect(await row('K', ask)).toMatchObject({ first_new_id: early });
      // Past it, Kim's own words and those of a person Kim blocked stop nothing.
      await prisma.communityThreadRead.deleteMany({});
      expect(await mark('K', ask, two)).toMatchObject(fresh);
      expect(await row('K', ask)).toMatchObject({ new_count: 0, first_new_id: null });
    } finally {
      await prisma.userBlock.deleteMany({ where: block });
    }
    // Ben is in the thread since Ben's answer: what stood there before never counted, Hal's reply after it does.
    await mark('B', ask, one);
    expect(await row('B', ask)).toMatchObject({ first_new_id: mine });
    await prisma.communityThreadRead.deleteMany({});
    await mark('B', ask, hals);
    expect(await row('B', ask)).toMatchObject({ new_count: 0 });
    // In a muted thread nothing is new, and what stands there never counts once it is followed again.
    await prisma.communityThreadRead.deleteMany({});
    await quiet.setThread(user('B'), space.all, ask, 'muted');
    expect(await mark('B', ask, one)).toMatchObject(fresh);
    // Jordan takes no part: nothing counts there.
    expect(await mark('J', ask, bens)).toMatchObject(fresh);
  });

  // ── "Also send to Everyone" ─────────────────────────────────────────────

  it('a reply sent to its thread alone: not in the channel view, in the plain page and the thread, new there only', async () => {
    const ask = await say('K', 'Where do we meet?');
    await reads.markRead(user('K'), space.all, ask);
    const alone = await reply('M', 'At the gate', ask, false);
    expect(alone.also_to_space).toBe(false);
    const channel = async () =>
      (await chat.list(user('K'), space.all, { view: 'channel' })).messages.map((m) => m.id);
    const plain = async () => (await chat.list(user('K'), space.all, {})).messages.map((m) => m.id);
    expect(await channel()).toEqual([ask]);
    expect(await plain()).toEqual([alone.id, ask]);
    expect(await shown('K', ask)).toEqual([alone.id]);
    expect(await number('K')).toBe(0);
    expect(await row('K', ask)).toMatchObject({ new_count: 1 });
    expect(await unread('K')).toEqual([alone.id]);
    // Reading the space does not read it, in the thread or in Activity; reading the thread does, in both.
    const later = await say('B', 'Good morning', { when: new Date(Date.now() + 1000) });
    expect(await number('K')).toBe(1);
    await reads.markRead(user('K'), space.all, later);
    expect(await row('K', ask)).toMatchObject({ new_count: 1 });
    expect(await unread('K')).toEqual([alone.id]);
    await mark('K', ask, alone.id);
    expect(await row('K', ask)).toMatchObject({ new_count: 0 });
    expect(await unread('K')).toEqual([]);
    expect((await activity.list(user('K'), {})).unread_count).toBe(0);
    // One that was also sent stands in both, and counts in both.
    const both = await reply('M', 'At nine', ask, true);
    expect(await channel()).toContain(both.id);
    expect(await row('K', ask)).toMatchObject({ new_count: 1, reply_count: 2 });
  });

  const channel = async (k: Key, q: { before?: string; limit?: string } = {}) =>
    chat.list(user(k), space.all, { view: 'channel', ...q });
  const inChannel = async (k: Key) => (await channel(k)).messages.map((m) => m.id);

  it.each([
    ['its author deletes', 'K', false],
    ['the coach removes', 'C', true],
  ] as const)(
    'when %s the first message, a reply sent to the thread alone stands in the channel, or no page would lead to it',
    async (_who, by, placeholder) => {
      const before = await say('B', 'Good morning');
      const ask = await say('K', 'Where do we meet?');
      const gate = await say('M', 'At the gate', { to: ask, alone: true });
      const door = await say('B', 'At the door', { to: ask, alone: true });
      const both = await say('M', 'At nine', { to: ask });
      const other = await say('K', 'Another thread');
      await say('M', 'Stays there', { to: other, alone: true });
      expect(await inChannel('B')).toEqual([other, both, ask, before]);
      await chat.remove(user(by), ask);
      expect((await list('M')).threads.map((t) => t.thread_message_id)).toEqual([other]);
      const now = [other, both, door, gate, ...(placeholder ? [ask] : []), before];
      expect(await inChannel('B')).toEqual(now);
      expect((await channel('B')).messages[3]).toMatchObject({
        id: gate,
        body: 'At the gate',
        also_to_space: false,
        parent: { id: ask, gone: true },
      });
      // A page of one walks them all once.
      const walked: string[] = [];
      let from: string | null = null;
      do {
        const got = await channel('B', { limit: '1', ...(from ? { before: from } : {}) });
        walked.push(...got.messages.map((m) => m.id));
        from = got.next_before;
      } while (from);
      expect(walked).toEqual(now);
      // Older than everything else on the page, they stand on it still.
      await chat.remove(user('B'), before);
      now.pop();
      expect(await inChannel('B')).toEqual(now);
      // One that is itself deleted or removed leaves nothing behind.
      await chat.remove(user('M'), gate);
      await chat.remove(user('C'), door);
      expect(await inChannel('B')).toEqual(now.filter((m) => m !== gate && m !== door));
    },
  );

  it.each(RULES)(
    'the same while the first message is by someone %s, for as long as that is so',
    async (_who, hide, undo) => {
      const hals = await say('H', 'Who has a towel?');
      const mine = await say('M', 'I do', { to: hals, alone: true });
      const theirs = await say('H', 'Thank you', { to: hals, alone: true });
      expect(await inChannel('K')).toEqual([hals]);
      await hide();
      try {
        expect(await inChannel('K')).toEqual([mine]);
      } finally {
        await undo();
      }
      expect(await inChannel('K')).toEqual([hals]);
      expect(await shown('K', hals)).toEqual([mine, theirs]);
    },
  );

  it('a send without the field is what it was: in every view and in the number of the space, and no new key', async () => {
    const ask = await say('K', 'As today');
    const { message: sent } = await chat.send(user('M'), space.all, 'Yes', undefined, ask);
    expect(sent).not.toHaveProperty('also_to_space');
    expect(await number('K')).toBe(1);
    for (const q of [{}, { view: 'channel' as const }]) {
      const [top, first] = (await chat.list(user('K'), space.all, q)).messages;
      expect([top.id, first.id]).toEqual([sent.id, ask]);
      for (const m of [top, first]) expect(m).not.toHaveProperty('also_to_space');
    }
    const kept = await prisma.communityMessage.findFirstOrThrow({ where: { id: sent.id } });
    expect(kept.in_space).toBe(true);
  });

  it('a photo takes the field as a text does; a first message with it is 400 and writes nothing', async () => {
    process.env.FEATURE_COMMUNITY_IMAGES = 'true';
    try {
      const ask = await say('K', 'Show me');
      const image = { key: mintImageKey(id.M, space.all), width: 10, height: 10 };
      const { message } = await chat.send(
        user('M'),
        space.all,
        '',
        undefined,
        ask,
        image,
        undefined,
        null,
        undefined,
        { also_to_space: false },
      );
      expect(message).toMatchObject({ kind: 'image', also_to_space: false });
      const before = await prisma.communityMessage.count();
      for (const also_to_space of [true, false])
        await expect(
          chat.send(
            user('M'),
            space.all,
            'First',
            undefined,
            undefined,
            undefined,
            undefined,
            null,
            undefined,
            { also_to_space },
          ),
        ).rejects.toMatchObject({ status: 400 });
      expect(await prisma.communityMessage.count()).toBe(before);
      expect(
        await refusedBy(
          prisma.$executeRaw`UPDATE "community_messages" SET "in_space" = false WHERE "id" = ${ask}::uuid`,
        ),
      ).toBe('23514'); // the check: a first message always stands in its space
    } finally {
      delete process.env.FEATURE_COMMUNITY_IMAGES;
    }
  });

  it('a resend with its key answers the first reply; the same key with the box changed is 409', async () => {
    const ask = await say('K', 'Once');
    const key = randomUUID();
    const sent = await reply('M', 'Only once', ask, false, key);
    expect((await reply('M', 'Only once', ask, false, key)).id).toBe(sent.id);
    for (const other of [true, undefined])
      await expect(reply('M', 'Only once', ask, other, key)).rejects.toMatchObject({ status: 409 });
    expect(await shown('K', ask)).toEqual([sent.id]);
  });

  it('a reply sent to its thread alone rings the person replied to, and nobody as news of the space', async () => {
    const ask = await say('K', 'Ring me', { when: new Date() }); // after they joined, so it is unread for the others
    for (const k of ['K', 'M', 'B', 'J'] as const)
      await reads.setNotify(user(k), space.all, { notify_mode: 'all' });
    const ringing = async (m: string) => {
      rung.mockClear();
      await push.messageStored(m);
      return rung.mock.calls.map(([p]) => p.user_id).sort();
    };
    const alone = await say('M', 'Quietly', { to: ask, alone: true, when: new Date() });
    expect(await ringing(alone)).toEqual([id.K]);
    const both = await say('M', 'For all', { to: ask, when: new Date() });
    expect(await ringing(both)).toEqual([id.K, id.B, id.J].sort());
    await quiet.setThread(user('K'), space.all, ask, 'muted');
    expect(await ringing(await say('M', 'Shh', { to: ask, alone: true }))).toEqual([]);
  });

  // ── who may ask, and what ───────────────────────────────────────────────

  it('a person outside reads 404 on every route, as for a thread that does not exist', async () => {
    const ask = await say('K', 'Members only');
    const maya = await say('M', 'Yes', { to: ask });
    const nowhere = randomUUID();
    const ban = { workspace_id: ws, user_id: id.B };
    await prisma.communityWorkspaceBan.create({ data: { ...ban, banned_by_id: id.C } });
    try {
      for (const k of ['X', 'D', 'B'] as const) {
        for (const m of [ask, maya, nowhere]) {
          await expect(page(k, m)).rejects.toMatchObject(MISSING);
          await expect(mark(k, m, maya)).rejects.toMatchObject(MISSING);
        }
        await expect(list(k, { workspace_id: ws })).rejects.toMatchObject({ status: 404 });
        expect((await list(k)).threads).toEqual([]);
      }
    } finally {
      await prisma.communityWorkspaceBan.deleteMany({ where: ban });
    }
    expect((await list('K', { workspace_id: ws })).threads).toHaveLength(1);
    expect(await lines()).toBe(0);
  });

  it('a query or a body that is not the contract is 400 before anything is read', async () => {
    const ask = await say('K', 'Contract');
    const wrong = (...q: Record<string, string>[]) => q;
    for (const q of wrong(
      { limit: '0' },
      { limit: '51' },
      { before: 'x' },
      { workspace_id: 'x' },
      { z: '1' },
    ))
      await expect(list('K', q)).rejects.toMatchObject(BAD);
    for (const q of wrong({ limit: '0' }, { limit: '101' }, { after: 'x' }, { before: 'x' }))
      await expect(page('K', ask, q)).rejects.toMatchObject(BAD);
    for (const b of [{}, { message_id: 'x' }, { message_id: ask, z: 1 }])
      await expect(routes.markRead(req('K'), ask, b)).rejects.toMatchObject(BAD);
  });

  it('row security: my line is mine alone, and nobody writes one directly', async () => {
    const ask = await say('K', 'Mine');
    await mark('K', ask, await say('M', 'Yes', { to: ask }));
    const count = (k: Key, dbRole = 'authenticated') =>
      as(
        k,
        (tx) =>
          tx.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS "n" FROM "community_thread_reads"`,
        dbRole,
      ).then((r) => r[0].n);
    expect(await count('K')).toBe(1);
    for (const k of ['M', 'C', 'X'] as const) expect(await count(k)).toBe(0);
    expect(await refusedBy(count('K', 'anon'))).toBe('42501');
    const change = (sql: Prisma.Sql) => as('K', (tx) => tx.$executeRaw(sql), 'authenticated');
    expect(
      await refusedBy(
        change(Prisma.sql`INSERT INTO "community_thread_reads" ("user_id", "thread_message_id", "cohort_id", "last_read_at")
          VALUES (${id.K}, ${randomUUID()}::uuid, ${space.all}::uuid, now())`),
      ),
    ).toBe('42501');
    expect(
      await change(Prisma.sql`UPDATE "community_thread_reads" SET "last_read_at" = now()`),
    ).toBe(0);
    expect(await change(Prisma.sql`DELETE FROM "community_thread_reads"`)).toBe(0);
    const [table] = await prisma.$queryRaw<{ on: boolean; forced: boolean }[]>`
      SELECT "relrowsecurity" AS "on", "relforcerowsecurity" AS "forced" FROM pg_class
      WHERE "oid" = '"community_thread_reads"'::regclass`;
    expect(table).toEqual({ on: true, forced: true });
  });

  it('two hundred threads: right numbers, and as many statements for a page of 50 as for one of 5', async () => {
    await prisma.$executeRaw`
      WITH t AS (
        INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at")
        SELECT gen_random_uuid(), ${ws}::uuid, ${space.all}::uuid, 'cohort', CASE WHEN n % 2 = 0 THEN ${id.K} ELSE ${id.M} END,
          'Thread ' || n, now() - interval '50 minutes' + n * interval '1 second', now()
        FROM generate_series(1, 200) n RETURNING "id", "created_at")
      INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at",
        "parent_message_id", "parent_message_at")
      SELECT gen_random_uuid(), ${ws}::uuid, ${space.all}::uuid, 'cohort',
        (ARRAY[${id.K}, ${id.M}, ${id.B}, ${id.H}])[1 + n % 4], 'Reply ' || n, t."created_at" + n * interval '1 minute', now(),
        t."id", t."created_at"
      FROM t CROSS JOIN generate_series(0, 9) n`;
    const sent = async (limit: number) => {
      statements.length = 0;
      const got = await list('K', { limit: String(limit) });
      // The client tells of a statement after its answer: ask one more and wait until that one has come.
      await prisma.$queryRaw`SELECT 'end of list'`;
      while (!statements.some((s) => s.includes('end of list')))
        await new Promise((r) => setTimeout(r, 5));
      expect(got.threads).toHaveLength(limit);
      expect(got.new_threads).toBe(200);
      for (const t of got.threads) expect(t).toMatchObject({ reply_count: 10, new_count: 7 });
      // The client also asks `SELECT 1` by itself, every 15 seconds, to see that its connection stands.
      return statements.filter((s) => s !== 'SELECT 1').length;
    };
    await sent(5); // the connection's own first statements
    const five = await sent(5);
    expect(await sent(50)).toBe(five);
  });
});
