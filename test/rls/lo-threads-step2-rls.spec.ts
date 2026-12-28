// Review seat LO, growth-project-backend#1475 step 2: answers whose first message is gone, live. Not for merging.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import type { CommunityImageStore } from '../../src/community/images/community-image-store';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import type { PlanContextService } from '../../src/community/plan-context/plan-context.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpacePushService } from '../../src/community/space-push/community-space-push.service';
import {
  communityTabUnread,
  CommunitySpaceReadsService,
  spaceUnreadCounts,
} from '../../src/community/space-reads/community-space-reads.service';
import { CommunityThreadsService } from '../../src/community/threads/community-threads.service';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
jest.setTimeout(600_000);

(DB_URL ? describe : describe.skip)('LO step 2 (live)', () => {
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
    access, repo, realtime, stub<PlanContextService>({}), safety,
    stub<CommunityNotificationsService>({ pushEnabled: () => false }),
    stub<CommunityImageStore>({}),
  );
  const threads = new CommunityThreadsService(db, access, safety, chat, repo);
  const activity = new CommunityActivityService(db, safety);
  const reads = new CommunitySpaceReadsService(db, access, safety);
  const quiet = new CommunityLeaveMuteService(db, access, safety, realtime);
  const rung = jest.fn((_p: { user_id: string }) => undefined);
  const push = new CommunitySpacePushService(
    db,
    stub<NotificationsService>({ sendPush: async (p: { user_id: string }) => rung(p) }),
    realtime,
  );

  const KEYS = ['C', 'D', 'K', 'M', 'B', 'J', 'H', 'E', 'F', 'G'] as const;
  type Key = (typeof KEYS)[number];
  const names = ['Cora Coach', 'Dan Coach', 'Kim Lund', 'Maya Moss', 'Ben Stone', 'Jordan Hart', 'Hal Pike', 'Eve Ash', 'Fay Oak', 'Gus Elm'];
  const id = Object.fromEntries(KEYS.map((k) => [k, randomUUID()])) as Record<Key, string>;
  const role = (k: Key) => (k === 'C' || k === 'D' ? 'coach' : 'student');
  const coachOf = (k: Key) => (role(k) === 'coach' ? null : id.C);
  const user = (k: Key) => stub<User>({ id: id[k], role: role(k), coach_id: coachOf(k) });
  const ws = randomUUID();
  const all = randomUUID();
  const two = randomUUID();
  const news = randomUUID();
  const log: string[] = [];
  const told = (s: string) => {
    log.push(s);
    process.stdout.write(`LO> ${s}\n`);
  };

  const send = (k: Key, space: string, words: string, to?: string, box?: boolean) =>
    chat
      .send(user(k), space, words, undefined, to, undefined, undefined, undefined, undefined,
        box === undefined ? undefined : { also_to_space: box })
      .then((r) => r.message.id);
  const list = (k: Key, q: object = {}) => threads.list(user(k), q);
  const newOf = async (k: Key, t: string) =>
    (await list(k)).threads.find((x) => x.thread_message_id === t)?.new_count;
  const channel = async (k: Key, s: string) =>
    (await chat.list(user(k), s, { view: 'channel' })).messages;
  const plain = async (k: Key, s: string) => (await chat.list(user(k), s, {})).messages;
  const act = (k: Key) => activity.list(user(k), { limit: '50' });
  const ringing = async (m: string) => {
    rung.mockClear();
    await push.messageStored(m);
    return rung.mock.calls.map(([p]) => KEYS.find((k) => id[k] === p.user_id)).sort();
  };
  const tab = (k: Key) =>
    communityTabUnread(db, id[k], [{ id: all, kind: 'chat' }, { id: news, kind: 'announcement' }]);
  const number = async (k: Key, s: string) => (await spaceUnreadCounts(db, id[k], [s])).get(s);

  beforeAll(async () => {
    process.env.FEATURE_COMMUNITY_SPACE_PUSH = 'true';
    process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
    for (const [i, k] of KEYS.entries())
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`lo-${id[k]}`}, ${names[i]}, ${role(k)}::"Role", ${coachOf(k)})`;
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${id.C}, 'LO workspace', ${`lo-${ws.slice(0, 8)}`}, now())`;
    for (const [s, name, kind] of [[all, 'Everyone', 'chat'], [two, 'Runners', 'chat'], [news, 'Announcements', 'announcement']] as const) {
      await prisma.communityCohort.create({
        data: { id: s, workspace_id: ws, name, kind, visibility: 'members', status: 'active', ...(kind === 'announcement' ? { posting_policy: 'coach' } : {}) },
      });
      for (const k of KEYS)
        if (role(k) === 'student')
          await prisma.communityMembership.create({
            data: { workspace_id: ws, cohort_id: s, user_id: id[k], role: 'student', status: 'active' },
          });
    }
  });
  beforeEach(async () => {
    await prisma.$executeRaw`DELETE FROM "community_messages"`;
    for (const t of ['community_thread_reads', 'community_thread_prefs', 'community_space_reads', 'community_activity_reads'])
      await prisma.$executeRawUnsafe(`DELETE FROM "${t}"`);
  });
  afterAll(async () => {
    await prisma.$disconnect();
  });


  const named = (k: Key, space: string, words: string, who: Key, to: string, box: boolean) =>
    chat
      .send(user(k), space, words, undefined, to, undefined, undefined, undefined,
        [{ user_id: id[who], start: 0, length: 4 }], { also_to_space: box })
      .then((r) => r.message.id);
  const HIDE: Array<[string, () => Promise<unknown>, () => Promise<unknown>]> = [
    ['blocked by the reader', () => prisma.userBlock.create({ data: { blocker_id: id.K, blocked_id: id.H } }), () => prisma.userBlock.deleteMany({})],
    ['who blocked the reader', () => prisma.userBlock.create({ data: { blocker_id: id.H, blocked_id: id.K } }), () => prisma.userBlock.deleteMany({})],
    ['banned', () => prisma.communityWorkspaceBan.create({ data: { workspace_id: ws, user_id: id.H, banned_by_id: id.C } }), () => prisma.communityWorkspaceBan.deleteMany({})],
    ['departed', () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.D } }), () => prisma.user.update({ where: { id: id.H }, data: { coach_id: id.C } })],
  ];

  it.each(HIDE)('A. first author %s: the channel tells no more than the same reply with the box on', async (who, hide, undo) => {
    const ask = await send('H', all, 'SECRETWORDS about a towel');
    const on = await named('M', all, '@Hal I have one', 'H', ask, true);
    const off = await named('M', all, '@Hal I have one', 'H', ask, false);
    const theirs = await send('H', all, 'OWNSECRET thanks', ask, false);
    const own = await send('K', all, 'Me too', ask, false);
    await hide();
    try {
      const rows = await channel('K', all);
      expect(rows.map((r) => r.id)).toEqual([own, off, on]);
      const text = JSON.stringify(rows);
      for (const word of ['SECRETWORDS', 'OWNSECRET', 'Hal Pike', theirs]) expect(text).not.toContain(word);
      const strip = (r: object) => ({ ...r, id: 0, created_at: 0, updated_at: 0, also_to_space: 0 });
      expect(strip(rows[1])).toEqual(strip(rows[2]));
      expect(rows[1].parent).toMatchObject({ gone: true, sender_name: null, snippet: null, title: null });
      told(`${who}: the person's id in the channel ${text.includes(id.H)}, with the box on alone ${JSON.stringify(rows[2]).includes(id.H)}; mentions ${JSON.stringify((rows[1] as { mentions?: unknown }).mentions).replace(id.H, '<id>')}`);
      expect(await list('K')).toEqual({ threads: [], next_before: null, new_threads: 0 });
      const act1 = JSON.stringify(await act('K'));
      for (const word of ['SECRETWORDS', 'OWNSECRET']) expect(act1).not.toContain(word);
      // The page of the thread says the same to this reader.
      const page = await threads.page(user('K'), ask, {});
      expect([page.root, page.replies.map((r) => r.id)]).toEqual([null, [on, off, own]]);
    } finally {
      await undo();
    }
    expect((await channel('K', all)).map((r) => r.id)).toEqual([on, ask]);
  });

  it('B. unread when the first message goes: which marks stay, and how they end', async () => {
    const ask = await send('K', all, 'Which mat?');
    const bens = await send('B', all, 'The green one', ask, false);
    await reads.markRead(user('B'), all, ask);
    const plainAnswer = await send('C', all, 'Bring it on Monday', ask, false);
    const mention = await named('C', all, '@Ben take two', 'B', ask, false);
    const state = async (k: Key) => ({ threads: (await list(k)).new_threads, activity: (await act(k)).unread_count, number: await number(k, all), tab: await tab(k) });
    told(`Ben before: ${JSON.stringify(await state('B'))}, rung for the answer ${JSON.stringify(await ringing(plainAnswer))}, for the mention ${JSON.stringify(await ringing(mention))}`);
    await chat.remove(user('K'), ask);
    told(`Ben after the first message went: ${JSON.stringify(await state('B'))}; channel holds ${(await channel('B', all)).length} answers`);
    expect((await channel('B', all)).map((r) => r.id)).toEqual([mention, plainAnswer, bens]);
    // The phone marks the newest row it drew, which now is a thread-only reply.
    await reads.markRead(user('B'), all, mention);
    told(`Ben after reading the channel: ${JSON.stringify(await state('B'))}`);
    expect((await reads.getRead(user('B'), all)).last_read_message_id).toBe(mention);
    await threads.markRead(user('B'), mention, { message_id: mention });
    told(`Ben after reading the thread: ${JSON.stringify(await state('B'))}`);
    expect((await act('B')).unread_count).toBe(0);
    await prisma.$executeRaw`DELETE FROM "community_thread_reads"`;
    expect((await act('B')).unread_count).toBe(1);
    await activity.markRead(user('B'), {});
    expect((await act('B')).unread_count).toBe(0);
    // The same with the box on, for comparison: the number of the space keeps it.
    const second = await send('K', all, 'And a towel?');
    await send('B', all, 'I have one', second, false);
    await reads.markRead(user('B'), all, second);
    await send('C', all, 'Bring two', second, true);
    const boxOn = await state('B');
    await chat.remove(user('K'), second);
    told(`box on, before ${JSON.stringify(boxOn)}, after the first message went ${JSON.stringify(await state('B'))}`);
    await reads.markRead(user('B'), all, (await channel('B', all))[0].id);
    // Nothing new can be sent to a thread whose first message is gone.
    await expect(send('M', all, 'Late', bens, false)).rejects.toMatchObject({ status: 404 });
    // A new message in the space counts as ever.
    await send('M', all, 'Good evening');
    expect(await number('B', all)).toBe(1);
  });

  it('C. a new reply under a person the reader blocked: in the channel, no number; with the box on as today', async () => {
    const ask = await send('H', all, 'Who is up for a swim?');
    await send('K', all, 'Me', ask, false);
    await prisma.userBlock.create({ data: { blocker_id: id.K, blocked_id: id.H } });
    try {
      await reads.markRead(user('K'), all, await send('M', all, 'Morning'));
      const off = await send('M', all, 'At eight', ask, false);
      const rungOff = await ringing(off);
      told(`box off under a blocked person: in Kim's channel ${(await channel('K', all)).some((r) => r.id === off)}, number ${await number('K', all)}, rings ${JSON.stringify(rungOff)}`);
      const on = await send('M', all, 'At nine', ask, true);
      told(`box on: number ${await number('K', all)}, rings ${JSON.stringify(await ringing(on))}`);
      expect(await number('K', all)).toBe(1);
    } finally {
      await prisma.userBlock.deleteMany({});
    }
  });

  it('D. a page of the channel in Announcements with few posts and many answers', async () => {
    await prisma.$executeRaw`
      WITH t AS (
        INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at")
        SELECT gen_random_uuid(), ${ws}::uuid, ${news}::uuid, 'cohort', ${id.C}, 'Post ' || n, now() - interval '60 days' + n * interval '2 days', now()
        FROM generate_series(1, 25) n RETURNING "id", "created_at")
      INSERT INTO "community_messages" ("id", "workspace_id", "cohort_id", "scope", "sender_id", "body", "created_at", "updated_at", "parent_message_id", "parent_message_at", "in_space")
      SELECT gen_random_uuid(), ${ws}::uuid, ${news}::uuid, 'cohort', (ARRAY[${id.K}, ${id.M}, ${id.B}, ${id.J}])[1 + n % 4], 'Reply ' || n,
        t."created_at" + n * interval '1 minute', now(), t."id", t."created_at", false
      FROM t CROSS JOIN generate_series(1, 200) n`;
    await prisma.$executeRawUnsafe('ANALYZE "community_messages"');
    const ms: number[] = [];
    let rows = 0;
    for (let i = 0; i < 12; i++) {
      const t = performance.now();
      rows = (await chat.list(user('K'), news, { view: 'channel', limit: '30' })).messages.length;
      ms.push(performance.now() - t);
    }
    ms.sort((a, b) => a - b);
    expect(rows).toBe(25);
    told(`25 posts, 5,000 answers in their threads alone: ${rows} rows, middle ${ms[6].toFixed(0)} ms, most ${ms[11].toFixed(0)} ms`);
  });
});
