// FIX-CPSB-2, fix round 2 on b#1271 COMMUNITY-PUBLIC-SPACES-BE (OPERATOR RULING 7427467986; the class of ruling
// 7420874394). Class-first, tests first: red at the round's merge of the two round-2 B-TEST branches, before the fix.
// The class: every coach-facing read that names a person shows someone who is in a public space only by its link,
// and is none of the coach's own (his client, his team), as members see them: a first name, no email, and never
// found by a surname. The coach's own people, and anyone in the space by a row the link did not write, keep what main
// shows. One table: each row is a read a link joiner reaches (the roster for the coach and for the platform owner,
// the coach inbox, the rows the AI triage reads, the review list, Search People for the coach and for the platform
// owner, the Command Center queue and its alert page, the Remove answer). Reads a link joiner does not reach, or that
// already name members as members see them, are listed in the fix round (FIX ROUND 2, class list).
// A and B coach; C is A's client, X is B's client, S has no coach; T has no coach and is on A's team (an active
// co-coach row in A's clients space Q); C, X, S and T join A's public space P by its link. N has no coach and holds a
// row in P that the link did not write. O is the platform owner. Each of C, X, S, T and N posts in P, sends a message
// there, is reported there (by N), and has a photo safety alert there: the space copy written to A (rule D).
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import type { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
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
import { CommunitySearchController } from '../../src/community/search/community-search.controller';
import { CommunitySearchRepository } from '../../src/community/search/community-search.repository';
import { CommunitySearchService } from '../../src/community/search/community-search.service';
import { SearchIndexerService } from '../../src/community/search/search-indexer.service';
import type { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import type { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-link-joiner-coach-reads-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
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
// What the space's coach (and the platform owner) is shown of each person in P: in full, or as members see them.
const FULL = { C: true, X: false, S: false, T: true, N: true } as const;
type Poster = keyof typeof FULL;
const POSTERS = Object.keys(FULL) as Poster[];
const first = (k: Key) => NAME[k].split(' ')[0]!;
const last = (k: Key) => NAME[k].split(' ')[1]!;
const shown = (k: Poster) => (FULL[k] ? NAME[k] : first(k));

/** What one read shows of each person in P: the name, and the email where the read carries one. */
type Seen = Partial<Record<string, { name: string; email?: string | null }>>;

(DB_URL ? describe : describe.skip)(
  'FIX-CPSB-2: every coach read that names a person shows a public-space link joiner as members see them',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const safety = new CommunitySafetyService(db);
    const realtime = stub<CommunityRealtimeService>({
      broadcastCommunityEvent: async () => undefined,
    });
    const invites = new CommunityPublicInvitesController(
      new CommunityPublicInvitesService(
        db,
        access,
        new CommunityLeaveMuteService(db, access, safety, realtime),
      ),
    );
    const roster = new CommunityCohortMembersService(
      access,
      new CommunityCohortMembersRepository(db),
      safety,
    );
    const inboxRepo = new CommunityCoachInboxRepository(db);
    const inbox = new CommunityCoachInboxService(access, inboxRepo);
    const review = new CommunityModerationService(
      access,
      new CommunityModerationRepository(db),
      new CommunityMessagesRepository(db),
      new CommunityPostsRepository(db),
      realtime,
      stub<CommunityNotificationsService>({}),
      db,
      stub<VoiceUploadProvider>({}),
    );
    const searchRepo = new CommunitySearchRepository(db);
    const search = new CommunitySearchController(
      new CommunitySearchService(
        searchRepo,
        access,
        stub<AnalyticsService>({ capture: () => undefined }),
        safety,
      ),
      new SearchIndexerService(searchRepo),
      access,
      db,
    );
    const center = new CommandCenterService(
      db,
      stub<AdminPtmService>({}),
      new CoachAlertsService(db),
      new SubCoachScopeService(db),
    );
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const ws = { A: randomUUID(), B: randomUUID() };
    const space = { P: randomUUID(), Q: randomUUID(), QB: randomUUID() };
    const run = randomUUID().slice(0, 8);
    const mail = (k: Key) => `cpsb2-${k}-${id[k]}`;
    const user = (k: Key) =>
      stub<User>({
        id: id[k],
        role: ROLE(k),
        coach_id: COACH[k] ? id[COACH[k] as 'A' | 'B'] : null,
      });
    const req = (k: Key) =>
      stub<Parameters<CommunityPublicInvitesController['join']>[0]>({ user: user(k) });
    const who = (userId: string | null) => PEOPLE.find((k) => id[k] === userId) ?? String(userId);
    const alertOf: Partial<Record<Poster, string>> = {};

    /** One entry per person; a person a read names twice in two ways shows both, so the row fails. */
    const seenBy = (rows: Array<[string | null, string, (string | null)?]>): Seen => {
      const out: Seen = {};
      for (const [userId, name, email] of rows) {
        const k = who(userId);
        const one = email === undefined ? { name } : { name, email };
        const had = out[k];
        out[k] =
          had && JSON.stringify(had) !== JSON.stringify(one)
            ? { name: `${had.name} | ${name}` }
            : one;
      }
      return out;
    };
    const people = async (viewer: Key, q: string): Promise<Record<string, string>> => {
      const g = (await search.query(stub<AuthedRequest>({ user: user(viewer) }), ws.A, {
        q,
        view: 'groups',
      })) as unknown as { people: Array<{ id: string; name: string }> };
      return Object.fromEntries(g.people.map((p) => [who(p.id), p.name]));
    };
    const inP = (seen: Seen): Seen =>
      Object.fromEntries(POSTERS.filter((k) => seen[k]).map((k) => [k, seen[k]]));

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        const coach = COACH[k] ? id[COACH[k] as 'A' | 'B'] : null;
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
          VALUES (${id[k]}, ${randomUUID()}, ${mail(k)}, ${NAME[k]}, ${ROLE(k)}::"Role", ${coach})`;
      }
      for (const c of ['A', 'B'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
          VALUES (${ws[c]}::uuid, ${id[c]}, 'Link joiner reads workspace', ${`cpsb2-${run}-${c}`}, now())`;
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
      const token = (await invites.link(req('A'), space.P)).invite.token;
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
        // The space copy of a photo safety alert, as the space chat writes it to the space's coach (rule D).
        alertOf[k] = (
          await prisma.coachAlert.create({
            data: {
              coach_id: id.A,
              client_id: id[k],
              alert_type: 'community_photo_safety',
              severity: 'critical',
              message: 'Urgent safety alert in one of your spaces. Open TGP to see details.',
              payload: { space_id: space.P },
            },
            select: { id: true },
          })
        ).id;
      }
      // X's own coach gets the resident copy (no space): control for rule D.
      await prisma.coachAlert.create({
        data: {
          coach_id: id.B,
          client_id: id.X,
          alert_type: 'community_photo_safety',
          severity: 'critical',
          message: 'Urgent safety alert. Open TGP to see details.',
        },
      });
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    const rosterOf = async (viewer: Key): Promise<Seen> =>
      seenBy(
        (await roster.list(user(viewer), space.P, {})).members.map(
          (m) => [m.user_id, m.display_name, m.email] as [string, string, string | null],
        ),
      );
    const searchOf = async (viewer: Key): Promise<Seen> => {
      const found: Array<[string, string]> = [];
      for (const k of POSTERS) {
        const name = (await people(viewer, first(k)))[k];
        if (name !== undefined) found.push([id[k], name]);
      }
      return seenBy(found);
    };
    const READS: Array<[string, boolean, () => Promise<Seen>]> = [
      ['the roster (GET cohorts/:id/members), the coach', true, () => rosterOf('A')],
      ['the roster, the platform owner', true, () => rosterOf('O')],
      [
        'the coach inbox (GET me/coach-inbox)',
        false,
        async () =>
          seenBy(
            (await inbox.list(user('A'), {})).items
              .filter((i) => i.cohort_id === space.P)
              .map((i) => [i.author_user_id, i.author_display_name]),
          ),
      ],
      [
        'the rows the AI triage summarises',
        false,
        async () => {
          const ask = {
            cohortIds: await inboxRepo.coachedCohortIds(id.A),
            limit: 50,
            after: null,
            viewerId: id.A,
          };
          return seenBy([
            ...(await inboxRepo.unansweredMessages(ask))
              .filter((m) => m.cohort_id === space.P)
              .map((m) => [m.sender_id, m.sender.name ?? ''] as [string, string]),
            ...(await inboxRepo.unansweredPosts(ask))
              .filter((p) => p.cohort_id === space.P)
              .map((p) => [p.author_id, p.author.name ?? ''] as [string, string]),
          ]);
        },
      ],
      [
        'the review list (GET moderation/flagged)',
        false,
        async () =>
          seenBy(
            (await review.listFlagged(user('A'), {})).items
              .filter((i) => i.workspace_id === ws.A)
              .map((i) => [i.author_user_id, i.author_name ?? '']),
          ),
      ],
      ['Search, People (view=groups), the coach', false, () => searchOf('A')],
      ['Search, People (view=groups), the platform owner', false, () => searchOf('O')],
      [
        'the Command Center queue (GET coach/command-center/action-queue)',
        false,
        async () =>
          seenBy(
            (await center.getActionQueue(id.A, {})).items
              .filter((i) => i.space_id === space.P)
              .map((i) => [i.client_id, i.client_name]),
          ),
      ],
      [
        'the Command Center alert page (GET .../action-queue/:alertId)',
        false,
        async () => {
          const rows: Array<[string, string]> = [];
          for (const k of POSTERS) {
            const alert = await center.getSafetyAlert(alertOf[k]!, id.A);
            rows.push([alert.client_id, alert.client_name]);
          }
          return seenBy(rows);
        },
      ],
      // Last (its describe runs last too): it removes each of them from P.
      [
        'the Remove answer (DELETE cohorts/:id/members/:userId)',
        true,
        async () => {
          const rows: Array<[string, string, string | null]> = [];
          for (const k of POSTERS) {
            const { member } = await roster.remove(user('A'), space.P, id[k]);
            rows.push([member.user_id, member.display_name, member.email]);
          }
          return seenBy(rows);
        },
      ],
    ];

    describe('Search: never found by a surname the coach is not shown', () => {
      it.each(['A', 'O'] as const)(
        "%s: X's and S's surnames find nobody; C's, T's and N's find them in full, as main",
        async (viewer) => {
          const found: Record<string, Record<string, string>> = {};
          for (const k of POSTERS) found[k] = await people(viewer, last(k));
          expect(found).toEqual(
            Object.fromEntries(POSTERS.map((k) => [k, FULL[k] ? { [k]: NAME[k] } : {}])),
          );
        },
      );

      it("control: a member (C, A's client) is shown X by first name and finds nobody by X's surname, as main", async () => {
        expect(await people('C', first('X'))).toEqual({ X: first('X') });
        expect(await people('C', last('X'))).toEqual({});
      });
    });

    describe('Command Center: rule D control', () => {
      it("B, X's own coach, reads X's resident copy (no space) with the full name, as main", async () => {
        const items = (await center.getActionQueue(id.B, {})).items.filter(
          (i) => i.client_id === id.X,
        );
        expect(items.map((i) => [i.client_name, i.space_id ?? null])).toEqual([[NAME.X, null]]);
      });
    });

    describe('the class, one row per read', () => {
      it.each(READS)(
        "%s: X and S (in P only by its link, none of the coach's own) by first name and no email; C, T and N as main shows",
        async (_read, withEmail, read) => {
          const want = Object.fromEntries(
            POSTERS.map((k) => [
              k,
              withEmail ? { name: shown(k), email: FULL[k] ? mail(k) : null } : { name: shown(k) },
            ]),
          );
          expect(inP(await read())).toEqual(want);
        },
      );
    });
  },
);
