// FIX-CPSB-1, fix round 1 on b#1271 COMMUNITY-PUBLIC-SPACES-BE (OPERATOR RULING 7420874394). Tests first, red at the
// round's merge of the two B-TEST branches and main.
// LS B1 + LS C1 as one class: every coach view that names a person (the space's roster with its Remove answer, the
// coach inbox, the rows the AI triage reads, the review queue) shows someone who is in a public space only by its link
// and is not the coach's own (his client or his team) as members see them: a first name and no email. The coach's own
// people, and anyone in the space by a row the link did not write, keep what main shows. The poster's own coach (rule
// D) keeps his own client's full name.
// LO B1: coach and owner accounts get 403 on the join route, and nothing is written (CONTRACT route 3).
// A and B coach; C is A's client, X is B's client, S has no coach; T has no coach and is on A's team (an active
// co-coach row in A's clients space Q; B runs QB); C, X, S and T join A's public space P by its link. N has no coach
// and holds a row in P that the link did not write (the coach's side, before b#1271). O is the platform owner.
import { randomUUID } from 'crypto';
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityCohortMembersRepository } from '../../src/community/cohorts/community-cohort-members.repository';
import { CommunityCohortMembersService } from '../../src/community/cohorts/community-cohort-members.service';
import { CommunityCoachInboxRepository } from '../../src/community/inbox/community-coach-inbox.repository';
import { CommunityCoachInboxService } from '../../src/community/inbox/community-coach-inbox.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityMessagesRepository } from '../../src/community/messages/community-messages.repository';
import { CommunityModerationRepository } from '../../src/community/moderation/community-moderation.repository';
import { CommunityModerationService } from '../../src/community/moderation/community-moderation.service';
import type { CommunityNotificationsService } from '../../src/community/notifications/community-notifications.service';
import { CommunityPostsRepository } from '../../src/community/posts/community-posts.repository';
import { CommunityPublicInvitesController } from '../../src/community/public-spaces/community-public-invites.controller';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-link-joiner-coach-views-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'A' | 'B' | 'O' | 'C' | 'X' | 'S' | 'T' | 'N';
const PEOPLE: Key[] = ['A', 'B', 'O', 'C', 'X', 'S', 'T', 'N']; // coaches first: clients reference them
const COACH: Partial<Record<Key, 'A' | 'B'>> = { C: 'A', X: 'B' };
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : k === 'O' ? 'owner' : 'student');
const NAME: Record<Key, string> = {
  A: 'Ada Coachley',
  B: 'Ben Coachman',
  O: 'Owen Platform',
  C: 'Cora Ownclient',
  X: 'Xavi Otherclient',
  S: 'Sol Nocoach',
  T: 'Tess Teamrow',
  N: 'Nell Beforelink',
};
const BY_LINK: Key[] = ['C', 'X', 'S', 'T'];
// What the space's coach (and the platform owner) is shown of each poster in P: in full, or as members see them.
const FULL: Record<'C' | 'X' | 'S' | 'T' | 'N', boolean> = {
  C: true,
  X: false,
  S: false,
  T: true,
  N: true,
};
const POSTERS = Object.keys(FULL) as Array<keyof typeof FULL>;
const first = (k: Key) => NAME[k].split(' ')[0];
const shown = (k: keyof typeof FULL) => (FULL[k] ? NAME[k] : first(k));

(DB_URL ? describe : describe.skip)(
  'FIX-CPSB-1: coach views show a person in a public space only by its link as members see them',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const realtime = stub<CommunityRealtimeService>({
      broadcastCommunityEvent: async () => undefined,
    });
    const leaveMute = new CommunityLeaveMuteService(db, access, safety, realtime);
    const invites = new CommunityPublicInvitesController(
      new CommunityPublicInvitesService(db, access, leaveMute),
    );
    const roster = new CommunityCohortMembersService(
      access,
      new CommunityCohortMembersRepository(db),
      safety,
    );
    const inboxRepo = new CommunityCoachInboxRepository(db);
    const inbox = new CommunityCoachInboxService(access, inboxRepo);
    const queue = new CommunityModerationService(
      access,
      new CommunityModerationRepository(db),
      new CommunityMessagesRepository(db),
      new CommunityPostsRepository(db),
      realtime,
      stub<CommunityNotificationsService>({}),
      db,
      stub<VoiceUploadProvider>({}),
    );
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const ws = { A: randomUUID(), B: randomUUID() };
    const space = { P: randomUUID(), Q: randomUUID(), QB: randomUUID() };
    const run = randomUUID().slice(0, 8);
    const mail = (k: Key) => `cpsb1-${k}-${id[k]}`;
    const user = (k: Key) =>
      stub<User>({
        id: id[k],
        role: ROLE(k),
        coach_id: COACH[k] ? id[COACH[k] as 'A' | 'B'] : null,
      });
    const req = (k: Key) =>
      stub<Parameters<CommunityPublicInvitesController['join']>[0]>({ user: user(k) });
    const who = (userId: string | null) => PEOPLE.find((k) => id[k] === userId) ?? userId;
    const posts: Partial<Record<Key, string>> = {};
    let token = '';

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        const coach = COACH[k] ? id[COACH[k] as 'A' | 'B'] : null;
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
          VALUES (${id[k]}, ${randomUUID()}, ${mail(k)}, ${NAME[k]}, ${ROLE(k)}::"Role", ${coach})`;
      }
      for (const c of ['A', 'B'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
          VALUES (${ws[c]}::uuid, ${id[c]}, 'Link joiner workspace', ${`cpsb1-${run}-${c}`}, now())`;
      }
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "archived_at", "updated_at")
        VALUES (${space.P}::uuid, ${ws.A}::uuid, 'Open run club', 'chat', 'all', 'public', 'active', NULL, now()),
               (${space.Q}::uuid, ${ws.A}::uuid, 'Clients corner', 'chat', 'all', 'clients', 'active', NULL, now()),
               (${space.QB}::uuid, ${ws.B}::uuid, 'B clients corner', 'chat', 'all', 'clients', 'active', NULL, now())`;
      for (const [k, s, role] of [
        ['T', 'Q', 'assistant'],
        ['N', 'P', 'student'],
      ] as const) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4, $5::"CommunityMembershipRole", 'active', now())`,
          randomUUID(),
          ws.A,
          space[s],
          id[k],
          role,
        );
      }
      token = (await invites.link(req('A'), space.P)).invite.token;
      for (const k of BY_LINK) await invites.join(req(k), token);
      for (const k of POSTERS) {
        const post = await prisma.communityPost.create({
          data: {
            workspace_id: ws.A,
            cohort_id: space.P,
            author_id: id[k],
            scope: 'cohort',
            body: `a post of ${k}`,
          },
        });
        posts[k] = post.id;
        await prisma.communityMessage.create({
          data: {
            workspace_id: ws.A,
            cohort_id: space.P,
            scope: 'cohort',
            kind: 'text',
            sender_id: id[k],
            body: `a message of ${k}`,
          },
        });
        await prisma.communityModerationAction.create({
          data: {
            workspace_id: ws.A,
            target_type: 'post',
            target_id: post.id,
            reason: 'spam',
            reported_by_id: id.N,
          },
        });
      }
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    describe('LS B1 + C1: the roster (coach view)', () => {
      type Seen = { name: string; email: string | null };
      const seen = async (viewer: Key): Promise<Record<string, Seen>> =>
        Object.fromEntries(
          (await roster.list(user(viewer), space.P, {})).members.map((m) => [
            who(m.user_id),
            { name: m.display_name, email: m.email },
          ]),
        );
      const want = Object.fromEntries([
        ['A', { name: NAME.A, email: mail('A') }],
        ...POSTERS.map((k) => [k, { name: shown(k), email: FULL[k] ? mail(k) : null }]),
      ]);

      it('the coach sees his own people (and N, whose row the link did not write) in full; X and S by first name, no email', async () => {
        expect(await seen('A')).toEqual(want);
      });

      it('the platform owner is shown the same as the coach', async () => {
        expect(await seen('O')).toEqual(want);
      });

      it('control: a member (S) reads first names and no email for everyone, as before', async () => {
        const all = await seen('S');
        expect(Object.values(all).every((m) => m.email === null)).toBe(true);
        expect(all.C).toEqual({ name: first('C'), email: null });
      });

      it('refusal kept: another coach gets 404 on the roster, like a space that does not exist', async () => {
        await expect(roster.list(user('B'), space.P, {})).rejects.toBeInstanceOf(NotFoundException);
      });
    });

    describe('LS B1 + C1 siblings: the coach inbox, the AI triage rows and the review queue', () => {
      it('the inbox names each poster in P to the coach as the rule says', async () => {
        const items = (await inbox.list(user('A'), {})).items.filter(
          (i) => i.cohort_id === space.P,
        );
        const names = Object.fromEntries(
          items.map((i) => [who(i.author_user_id), i.author_display_name]),
        );
        expect(names).toEqual(Object.fromEntries(POSTERS.map((k) => [k, shown(k)])));
      });

      it("rule D: the poster's own coach (B) still sees his own client's full name", async () => {
        const items = (await inbox.list(user('B'), {})).items.filter(
          (i) => i.cohort_id === space.P,
        );
        expect(items.length).toBeGreaterThan(0);
        expect(
          new Set(items.map((i) => [who(i.author_user_id), i.author_display_name].join(' = '))),
        ).toEqual(new Set([`X = ${NAME.X}`]));
      });

      it('the rows the AI triage summarises (no voice) carry the same names', async () => {
        const cohortIds = await inboxRepo.coachedCohortIds(id.A);
        const ask = { cohortIds, limit: 50, after: null, viewerId: id.A };
        const chat = (await inboxRepo.unansweredMessages(ask)).filter(
          (m) => m.cohort_id === space.P,
        );
        const wall = (await inboxRepo.unansweredPosts(ask)).filter((p) => p.cohort_id === space.P);
        const want = Object.fromEntries(POSTERS.map((k) => [k, shown(k)]));
        expect(Object.fromEntries(chat.map((m) => [who(m.sender_id), m.sender.name]))).toEqual(
          want,
        );
        expect(Object.fromEntries(wall.map((p) => [who(p.author_id), p.author.name]))).toEqual(
          want,
        );
      });

      it('the review queue names each reported author to the coach as the rule says', async () => {
        const items = (await queue.listFlagged(user('A'), {})).items.filter(
          (i) => i.workspace_id === ws.A,
        );
        expect(
          Object.fromEntries(items.map((i) => [who(i.author_user_id), i.author_name])),
        ).toEqual(Object.fromEntries(POSTERS.map((k) => [k, shown(k)])));
      });

      it("rule D: the poster's own coach reads his client's report with the full name", async () => {
        const items = (await queue.listFlagged(user('B'), { read_only: '1' })).items.filter(
          (i) => i.target_id === posts.X,
        );
        expect(items.map((i) => [i.author_name, i.can_act])).toEqual([[NAME.X, false]]);
      });
    });

    describe('LS B1 + C1: the Remove answer', () => {
      it.each([
        ['X', { name: first('X'), email: null }],
        ['C', { name: NAME.C, email: mail('C') }],
      ] as const)('removing %s answers with what the roster shows of them', async (k, view) => {
        const { member } = await roster.remove(user('A'), space.P, id[k]);
        expect({
          user: who(member.user_id),
          status: member.status,
          ...{ name: member.display_name, email: member.email },
        }).toEqual({
          user: k,
          status: 'removed',
          ...view,
        });
      });
    });

    describe('LO B1: coach and owner accounts get 403 on the join route, and nothing is written', () => {
      const rowsOf = async (k: Key) => [
        await prisma.communityMembership.count({ where: { cohort_id: space.P, user_id: id[k] } }),
        await prisma.communitySpaceInviteJoin.count({
          where: { cohort_id: space.P, user_id: id[k] },
        }),
      ];

      it.each(['A', 'B', 'O'] as const)("%s gets 403 with the role gate's answer", async (k) => {
        const before = (await invites.link(req('A'), space.P)).invite.joined_count;
        const answer = await invites.join(req(k), token).then(
          () => 'joined',
          (e: unknown) => (e instanceof ForbiddenException ? e.getResponse() : String(e)),
        );
        expect(answer).toEqual(new ForbiddenException('Insufficient role').getResponse());
        expect(await rowsOf(k)).toEqual([0, 0]);
        expect((await invites.link(req('A'), space.P)).invite.joined_count).toBe(before);
      });

      it('control: a client account still joins with the same link', async () => {
        await expect(invites.join(req('X'), token)).resolves.toMatchObject({ cohort_id: space.P });
      });
    });
  },
);
