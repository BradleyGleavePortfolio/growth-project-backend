// COMMUNITY-GUARDS-BE: the coach of a community is the person whose id it carries AND whose role may coach today
// (coach or owner). Live on the replayed migration chain, with the real services, for the nine kinds of people a
// community knows:
//  - while the role stands, each of them hears exactly what the table below says, the answers of before this rule;
//  - once the platform owner has taken the coach's role away, that person is answered as somebody from outside, and
//    the other eight keep every answer but one: a direct chat with that person is closed to both sides;
//  - when the role is given back, every answer is the first one again.
import { randomUUID } from 'crypto';
import { PrismaClient, type Role, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import { COMMUNITY_BROADCAST_EVENTS } from '../../src/community/community-events';
import { CommunityActivityService } from '../../src/community/activity/community-activity.service';
import { CommunityChallengesRepository } from '../../src/community/challenges/community-challenges.repository';
import { CommunityChallengesService } from '../../src/community/challenges/community-challenges.service';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import { CommunityDmsRepository } from '../../src/community/dms/community-dms.repository';
import { CommunityDmsService } from '../../src/community/dms/community-dms.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityMessagesService } from '../../src/community/messages/community-messages.service';
import { mentionable, mentionsFor } from '../../src/community/messages/community-message-mentions';
import { CommunityModerationRepository } from '../../src/community/moderation/community-moderation.repository';
import { CommunityModerationService } from '../../src/community/moderation/community-moderation.service';
import { CommunityPostsRepository } from '../../src/community/posts/community-posts.repository';
import { CommunityPostsService } from '../../src/community/posts/community-posts.service';
import { CommunityReactionsRepository } from '../../src/community/reactions/community-reactions.repository';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import { CommunityPublicPreviewService } from '../../src/community/public-spaces/community-public-preview.service';
import { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySpacePushService } from '../../src/community/space-push/community-space-push.service';
import { CommunityVoiceRepository } from '../../src/community/voice/community-voice.repository';
import { CommunityVoiceService } from '../../src/community/voice/community-voice.service';
import { mintVoiceKey } from '../../src/community/voice/voice-storage-key';
import type { PrismaService } from '../../src/prisma.service';
import { insertLiveUsers } from '../community/_support/community-live-seed';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('community-coach-role-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

/** The nine kinds of people, coaches first: clients reference them. */
const PEOPLE = {
  coach: ['coach', null],
  anotherCoach: ['coach', null],
  platformOwner: ['owner', null],
  teamMember: ['coach', null],
  client: ['student', 'coach'],
  movedClient: ['student', 'anotherCoach'],
  bannedClient: ['student', 'coach'],
  linkPerson: ['student', null],
  leftClient: ['student', 'coach'],
} as const satisfies Record<string, readonly [Role, string | null]>;
type Key = keyof typeof PEOPLE;
const KEYS = Object.keys(PEOPLE) as Key[];

/** What another coach hears here because that community is their own. */
const THEIRS = "reads the reports on a client's message in another community";
const QUESTIONS = [
  'has the community on the first page',
  'opens the community',
  'reads its spaces',
  'opens a space',
  'reads the chat',
  'writes in the chat',
  'writes where only the coach writes',
  'reads the open space',
  'answers the coach in the open space',
  'answers the coach there by voice',
  "reads the client's message there by its id",
  'reads the Hall',
  'writes in the Hall',
  'reads the direct chats',
  'reads the direct chat',
  'writes in the direct chat',
  'reads the activity',
  'reads the reports',
  "reports a client's win",
  THEIRS,
  'changes a space',
  'names the community',
  'makes a challenge',
  'asks who a High alert rings',
] as const;
type Row = Array<number | string>;

(DB_URL ? describe : describe.skip)(
  'the coach of a community: the id and a role that may coach',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const silent = stub<CommunityRealtimeService>({
      broadcastCommunityEvent: async () => undefined,
    });
    const noPush = stub<ConstructorParameters<typeof CommunityMessagesService>[5]>({
      pushEnabled: () => false,
      sendCommunityPush: async () => undefined,
    });
    const messages = new CommunityMessagesRepository(db);
    const community = new CommunityService(db, new CommunityRepository(db), safety);
    const chat = new CommunityMessagesService(access, messages, silent, stub({}), safety, noPush);
    const posts = new CommunityPostsService(
      access,
      new CommunityPostsRepository(db),
      messages,
      silent,
      noPush,
      safety,
      new CommunityReactionsRepository(db),
    );
    const dms = new CommunityDmsService(
      access,
      new CommunityDmsRepository(db),
      silent,
      noPush,
      safety,
    );
    const reports = new CommunityModerationRepository(db);
    const moderation = new CommunityModerationService(
      access,
      reports,
      messages,
      new CommunityPostsRepository(db),
      silent,
      noPush,
      db,
      stub({}),
    );
    const activity = new CommunityActivityService(db, safety);
    const spaces = new CommunityCohortWriteService(
      access,
      new CommunityCohortWriteRepository(db),
      safety,
    );
    const challenges = new CommunityChallengesService(
      access,
      new CommunityChallengesRepository(db),
      moderation,
      silent,
      noPush,
      safety,
    );
    const push = new CommunitySpacePushService(db, stub({}), silent);
    const voice = new CommunityVoiceService(
      access,
      new CommunityVoiceRepository(db),
      stub({
        bucket: () => 'voice-notes',
        ttlSeconds: () => 600,
        statObject: async () => ({ state: 'present', size: 1000, contentType: 'audio/mp4' }),
        createSignedDownload: async () => 'https://voice.test/note',
      }),
      silent,
      stub({ capture: () => undefined }),
      safety,
    );
    const invites = new CommunityPublicInvitesService(
      db,
      access,
      new CommunityLeaveMuteService(db, access, safety, silent),
    );

    const run = randomUUID().slice(0, 8);
    const id = Object.fromEntries(KEYS.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const WS = randomUUID();
    /** The community of another coach, with an open space the client writes in too. */
    const ELSEWHERE = { ws: randomUUID(), open: randomUUID() };
    const space = {
      every: randomUUID(),
      news: randomUUID(),
      open: randomUUID(),
      inner: randomUUID(),
    };
    const token = randomUUID().replace(/-/g, '').slice(0, 22);
    const word = { open: '', client: '', named: '', win: '' };
    const nameOf = new Map<string, string>(KEYS.map((k) => [id[k], k]));

    /** The person as the sign-in guard hands them on: read from the database at every request. */
    const person = (k: Key): Promise<User> =>
      prisma.user.findUniqueOrThrow({ where: { id: id[k] } });
    const setRole = (k: Key, role: Role) =>
      prisma.user.update({ where: { id: id[k] }, data: { role } });
    const outcome = async (ask: () => Promise<unknown>): Promise<number | string> => {
      try {
        const said = await ask();
        return typeof said === 'string' ? said : 200;
      } catch (err) {
        const status = (err as { status?: unknown }).status;
        if (typeof status !== 'number') throw err;
        return status;
      }
    };

    /** What one person hears on every question. The direct chat is the client's with the coach. */
    const ask = async (k: Key): Promise<Row> => {
      const u = await person(k);
      const other = k === 'coach' ? id.client : id.coach;
      const answers: Record<(typeof QUESTIONS)[number], () => Promise<unknown>> = {
        'has the community on the first page': async () =>
          (await community.getMe(u)).workspace_id === WS ? 'yes' : 'no',
        'opens the community': () => community.getWorkspace(u, WS),
        'reads its spaces': async () =>
          (await community.getCohorts(u)).cohorts
            .filter((c) => c.workspace_id === WS)
            .map((c) => c.name)
            .sort()
            .join(' ') || 'none',
        'opens a space': () => community.getCohort(u, space.every),
        'reads the chat': () => chat.list(u, space.every, {}),
        'writes in the chat': () => chat.send(u, space.every, 'Morning'),
        'writes where only the coach writes': () => chat.send(u, space.news, 'This week'),
        'reads the open space': () => chat.list(u, space.open, {}),
        'answers the coach in the open space': () =>
          chat.send(u, space.open, 'Thanks', undefined, word.open),
        'answers the coach there by voice': () =>
          voice.create(u, WS, {
            storage_key: mintVoiceKey(u.id, 'm4a'),
            cohort_id: space.open,
            parent_message_id: word.open,
            duration_ms: 4000,
            bytes: 1000,
            mime_type: 'audio/mp4',
          }),
        "reads the client's message there by its id": () => chat.getOne(u, word.client),
        'reads the Hall': () => posts.list(u, WS, {}),
        'writes in the Hall': () => posts.create(u, WS, { title: 'Hello', body: 'Hello all' }),
        'reads the direct chats': async () =>
          (await dms.listThreads(u, WS, {})).threads
            .map((t) => nameOf.get(t.other_user_id))
            .sort()
            .join(' ') || 'none',
        'reads the direct chat': () => dms.listThread(u, WS, other, {}),
        'writes in the direct chat': () => dms.send(u, WS, other, 'A question'),
        'reads the activity': () => activity.list(u, { workspace_id: WS }),
        'reads the reports': () => moderation.listQueue(u, WS, stub({})),
        "reports a client's win": () => moderation.report(u, 'win', word.win, 'other', undefined),
        [THEIRS]: async () =>
          `${(await moderation.listQueue(u, ELSEWHERE.ws, stub({}))).items.length} there`,
        'changes a space': () => spaces.update(u, space.inner, { capacity: 20 }),
        'names the community': () => community.renameWorkspace(u, WS, 'Community'),
        'makes a challenge': () => challenges.create(u, WS, { title: 'Steps' }),
        'asks who a High alert rings': () =>
          push.highAlertPreview(u.id, { id: space.every, workspace_id: WS }, null),
      };
      const row: Row = [];
      for (const q of QUESTIONS) row.push(await outcome(answers[q]));
      return row;
    };
    const table = async () => {
      const out = {} as Record<Key, Row>;
      for (const k of KEYS) out[k] = await ask(k);
      return out;
    };

    const ALL = 'Everyone Inner News Open';
    // One line for each kind of person, in the order of QUESTIONS: the answers of before this rule.
    // prettier-ignore
    const TODAY: Record<Key, Row> = {
    coach: ['yes', 200, ALL, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 'client leftClient movedClient', 200, 200, 200, 200, 200, '1 there', 200, 200, 200, 200],
    anotherCoach: ['no', 403, 'none', 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 403, 404, '1 there', 404, 403, 404, 403],
    platformOwner: ['no', 200, ALL, 200, 200, 200, 200, 200, 200, 200, 200, 200, 200, 404, 404, 404, 404, 200, 200, '1 there', 200, 403, 200, 403],
    teamMember: ['no', 200, 'none', 200, 200, 200, 404, 404, 404, 404, 404, 200, 200, 'none', 404, 404, 200, 403, 404, 403, 403, 403, 403, 403],
    client: ['yes', 200, 'Everyone News Open', 200, 200, 200, 403, 200, 200, 200, 200, 200, 200, 'coach', 200, 200, 200, 403, 200, 403, 404, 403, 403, 403],
    movedClient: ['no', 403, 'none', 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 'coach', 200, 200, 404, 403, 404, 403, 404, 403, 404, 403],
    bannedClient: ['no', 403, 'none', 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 404, 403, 200, 403, 404, 403, 404, 403],
    linkPerson: ['no', 403, 'Open', 404, 404, 404, 404, 200, 200, 200, 200, 404, 404, 404, 404, 404, 200, 403, 404, 403, 404, 403, 404, 403],
    leftClient: ['yes', 200, 'none', 200, 200, 200, 403, 404, 404, 404, 404, 200, 200, 'coach', 200, 200, 200, 403, 200, 403, 404, 403, 403, 403],
  };
    const direct = [
      'reads the direct chats',
      'reads the direct chat',
      'writes in the direct chat',
    ] as const;
    /** The same answers, with the direct chat with the coach closed. */
    const noDirectChat = (row: Row, list: number | string): Row =>
      row.map((said, i) => {
        const at = direct.findIndex((q) => q === QUESTIONS[i]);
        return at < 0 ? said : at === 0 ? list : 404;
      });

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      process.env.FEATURE_COMMUNITY_MENTIONS = 'true';
      process.env.VOICE_KEY_SIGNING_SECRET ||= 'community-coach-role-rls';
      await insertLiveUsers(
        prisma,
        KEYS.map((k) => {
          const [role, coach] = PEOPLE[k];
          return [id[k], role, `Person ${k}`, coach && id[coach as Key]] as const;
        }),
      );
      await prisma.communityWorkspace.create({
        data: { id: WS, coach_id: id.coach, name: 'Community', slug: `role-${run}` },
      });
      const make = (key: keyof typeof space, name: string, more: object) =>
        prisma.communityCohort.create({
          data: { id: space[key], workspace_id: WS, name, status: 'active', ...more },
        });
      await make('every', 'Everyone', { visibility: 'clients' });
      await make('news', 'News', {
        visibility: 'clients',
        kind: 'announcement',
        posting_policy: 'coach',
      });
      await make('open', 'Open', {
        visibility: 'public',
        kind: 'announcement',
        posting_policy: 'coach',
      });
      await make('inner', 'Inner', { visibility: 'members' });
      const seat = (
        k: Key,
        at: keyof typeof space,
        role: 'coach' | 'student',
        status: 'active' | 'removed' = 'active',
      ) =>
        prisma.communityMembership.create({
          data: { workspace_id: WS, cohort_id: space[at], user_id: id[k], role, status },
        });
      await seat('teamMember', 'every', 'coach');
      await seat('teamMember', 'inner', 'coach');
      await seat('client', 'every', 'student');
      await seat('movedClient', 'every', 'student');
      await seat('bannedClient', 'every', 'student', 'removed');
      await seat('leftClient', 'every', 'student');
      for (const k of ['client', 'linkPerson'] as const) await seat(k, 'open', 'student');
      await prisma.communityWorkspaceBan.create({
        data: { workspace_id: WS, user_id: id.bannedClient, banned_by_id: id.coach },
      });
      for (const s of [space.every, space.news])
        await prisma.communitySpaceRead.create({
          data: { cohort_id: s, user_id: id.leftClient, left_at: new Date() },
        });
      const coach = await person('coach');
      await chat.send(coach, space.news, 'The plan for this week');
      word.open = (await chat.send(coach, space.open, 'Welcome')).message.id;
      const thanks = await chat.send(
        await person('client'),
        space.open,
        'Thank you',
        undefined,
        word.open,
      );
      word.client = thanks.message.id;
      const names = [{ user_id: id.coach, start: 0, length: '@Person coach'.length }];
      const none = undefined;
      const hello = await chat.send(
        await person('client'),
        space.every,
        '@Person coach hello',
        none,
        none,
        none,
        none,
        none,
        names,
      );
      word.named = hello.message.id;
      await prisma.communitySpaceInvite.create({ data: { cohort_id: space.open, token } });
      word.win = (
        await prisma.communityWin.create({
          data: { user_id: id.client, coach_id: id.coach, title: 'First 5k', description: 'Done' },
        })
      ).id;
      await prisma.communityWorkspace.create({
        data: {
          id: ELSEWHERE.ws,
          coach_id: id.anotherCoach,
          name: 'Elsewhere',
          slug: `role-${run}-2`,
        },
      });
      await prisma.communityCohort.create({
        data: {
          id: ELSEWHERE.open,
          workspace_id: ELSEWHERE.ws,
          name: 'Open',
          status: 'active',
          visibility: 'public',
        },
      });
      await prisma.communityMembership.create({
        data: {
          workspace_id: ELSEWHERE.ws,
          cohort_id: ELSEWHERE.open,
          user_id: id.client,
          role: 'student',
          status: 'active',
        },
      });
      const there = await chat.send(await person('client'), ELSEWHERE.open, 'Hello');
      await moderation.report(
        await person('anotherCoach'),
        'message',
        there.message.id,
        'other',
        undefined,
      );
      // Each direct chat was there before: the moved client's from when that person was still a client here.
      await prisma.user.update({ where: { id: id.movedClient }, data: { coach_id: id.coach } });
      for (const k of ['client', 'movedClient', 'leftClient'] as const)
        await dms.send(coach, WS, id[k], 'Welcome');
      await prisma.user.update({
        where: { id: id.movedClient },
        data: { coach_id: id.anotherCoach },
      });
    }, 60_000);
    afterAll(() => prisma.$disconnect());

    /** Whom the server itself names or calls, by kind of person. */
    const reached = async () => {
      const heard: string[] = [];
      const live = new CommunityRealtimeService(
        stub({ getClient: () => ({}) }),
        stub({ capture: () => undefined }),
        db,
      );
      Reflect.set(live, 'sendPrivate', async (_client: unknown, channel: string) =>
        heard.push(channel),
      );
      const calls = async (
        audience: Parameters<CommunityRealtimeService['broadcastCommunityEvent']>[0],
      ) => {
        heard.length = 0;
        process.env.FEATURE_COMMUNITY_REALTIME = 'true';
        await live.broadcastCommunityEvent(
          audience,
          COMMUNITY_BROADCAST_EVENTS.moderationActionCreated,
          { actionId: WS, wsId: WS, targetType: 'message', targetId: word.open, action: 'dismiss' },
          { distinctId: id.client, channelKind: 'moderation' },
        );
        delete process.env.FEATURE_COMMUNITY_REALTIME;
        return KEYS.filter((k) => heard.some((channel) => channel.endsWith(id[k])));
      };
      const named = await mentionable(prisma, space.every, id.client, Object.values(id));
      const page = new CommunityPublicPreviewService(
        db,
        stub({ verify: async () => ({ sub: `community-live-${id.coach}` }) }),
      );
      return {
        'the open page knows its coach': (await page.find(token, 'Bearer x'))?.viewer?.is_coach,
        'a ping for the space': await calls({ workspaceId: WS, cohortId: space.every }),
        'a ping for the coach': await calls({ coachOf: WS }),
        'a name typed with @': KEYS.filter((k) => named.some((p) => p.id === id[k])),
        'the reports on a client in other communities': (
          await reports.listForRuleDReader({
            viewerId: id.coach,
            workspaceId: null,
            status: null,
            limit: 10,
            newestFirst: true,
          })
        ).length,
        'the names under a message':
          (await mentionsFor(db, id.client, WS, [word.named])).get(word.named)?.length ?? 0,
      };
    };

    it('while the role stands: every kind of person hears what they heard before', async () => {
      expect(await table()).toEqual(TODAY);
      expect(await reached()).toEqual({
        'the open page knows its coach': true,
        'a ping for the space': ['coach', 'teamMember', 'client', 'leftClient'],
        'a ping for the coach': ['coach'],
        'a name typed with @': ['coach', 'teamMember'],
        'the reports on a client in other communities': 1,
        'the names under a message': 1,
      });
    }, 60_000);

    describe('once the role was taken away', () => {
      beforeAll(() => setRole('coach', 'student'));

      it('that person is answered as another coach is, and nobody else loses anything but the direct chat', async () => {
        const now = await table();
        const outside = TODAY.anotherCoach.map((said, i) => (QUESTIONS[i] === THEIRS ? 403 : said));
        expect(now).toEqual({
          ...TODAY,
          coach: outside,
          client: noDirectChat(TODAY.client, 'none'),
          leftClient: noDirectChat(TODAY.leftClient, 'none'),
          movedClient: noDirectChat(TODAY.movedClient, 404),
        });
      }, 60_000);

      it('no ping goes to that person and nobody can call them by name; the others as before', async () => {
        expect(await reached()).toEqual({
          'the open page knows its coach': false,
          'a ping for the space': ['teamMember', 'client', 'leftClient'],
          'a ping for the coach': [],
          'a name typed with @': ['teamMember'],
          'the reports on a client in other communities': 0,
          'the names under a message': 0,
        });
      });

      it('the link of the open space there answers that person as a link that opens nothing, and nothing is written', async () => {
        await expect(invites.join(await person('coach'), token)).rejects.toMatchObject({
          status: 404,
          response: { code: 'community.space.invite_not_found' },
        });
        const where = { cohort_id: space.open, user_id: id.coach };
        expect([
          await prisma.communityMembership.count({ where }),
          await prisma.communitySpaceInviteJoin.count({ where }),
        ]).toEqual([0, 0]);
        // Whoever came in by it before stays in, and the link goes on for them.
        expect(await invites.join(await person('linkPerson'), token)).toMatchObject({
          cohort_id: space.open,
          joined_now: false,
        });
      });

      it('a report on what that person wrote is taken, and nobody can ban them from the community that carries their id', async () => {
        const [client, owner] = [await person('client'), await person('platformOwner')];
        const { item } = await moderation.report(client, 'message', word.open, 'other', undefined);
        const ban = moderation.act(owner, item.id, 'ban', undefined);
        await expect(ban).rejects.toMatchObject({
          status: 403,
          response: { code: 'community.moderation.cannot_ban_coach' },
        });
      });
    });

    it('when the role is given back, every answer is the first one again', async () => {
      await setRole('coach', 'coach');
      expect(await table()).toEqual(TODAY);
    }, 60_000);
  },
);
