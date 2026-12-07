// B-TEST LS-1271R2 B1 (b#1271, round 2): the coach's community search (GET /community/workspaces/:id/search with
// view=groups, the phone's Search page) names every person of every space he reads by the full stored name and
// matches the term on it (community-search.service.ts peopleHits: `everySpace ? () => true`). A public space takes
// anyone signed in by its link, so a person who is in it only by the link, and is none of the coach's own, reaches
// the coach (and the platform owner) by full name there, and is found by a surname no coach view shows any more.
// The fix round's rule (OPERATOR RULING 7420874394, LS B1 + LS C1 as one class): every coach view shows such a
// person as members see them, a first name. Live on the replayed migration chain: the real join route and the real
// search service. Controls: the coach's own client who joined by the link, and a person whose row the link did not
// write, keep the full name and are found by surname, as main shows.
// A and B coach; C is A's client, X is B's client, S has no coach; C, X and S join A's public space P by its link.
// N has no coach and holds a row in P that the link did not write. O is the platform owner. A also runs Q, a space
// open to all his clients, so his client C reads the community's search as a member.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityPublicInvitesController } from '../../src/community/public-spaces/community-public-invites.controller';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySearchRepository } from '../../src/community/search/community-search.repository';
import { CommunitySearchService } from '../../src/community/search/community-search.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'btest-ls-community-public-spaces-be-2-b1: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'A' | 'B' | 'O' | 'C' | 'X' | 'S' | 'N';
const PEOPLE: Key[] = ['A', 'B', 'O', 'C', 'X', 'S', 'N']; // coaches first: clients reference them
const COACH: Partial<Record<Key, 'A' | 'B'>> = { C: 'A', X: 'B' };
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : k === 'O' ? 'owner' : 'student');
const NAME: Record<Key, string> = {
  A: 'Ada Coachley',
  B: 'Ben Coachman',
  O: 'Owen Platform',
  C: 'Cora Ownclient',
  X: 'Xavi Otherclient',
  S: 'Sol Nocoach',
  N: 'Nell Beforelink',
};
const BY_LINK: Key[] = ['C', 'X', 'S'];
const first = (k: Key) => NAME[k].split(' ')[0];
const surname = (k: Key) => NAME[k].split(' ')[1];

(DB_URL ? describe : describe.skip)(
  'B-TEST LS-1271R2 B1: the coach search names a person in a public space only by its link as members see them',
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
    const search = new CommunitySearchService(
      new CommunitySearchRepository(db),
      access,
      stub<AnalyticsService>({ capture: () => undefined }),
      safety,
    );
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const ws = randomUUID();
    const space = randomUUID();
    const clientsSpace = randomUUID();
    const run = randomUUID().slice(0, 8);
    const user = (k: Key) =>
      stub<User>({
        id: id[k],
        role: ROLE(k),
        coach_id: COACH[k] ? id[COACH[k] as 'A' | 'B'] : null,
      });
    const req = (k: Key) =>
      stub<Parameters<CommunityPublicInvitesController['join']>[0]>({ user: user(k) });
    const who = (userId: string) => PEOPLE.find((k) => id[k] === userId) ?? userId;
    /** The People group of the viewer's search for `term` in A's community: who is found, under which name. */
    const found = async (viewer: Key, term: string): Promise<Record<string, string>> =>
      Object.fromEntries(
        (await search.searchGroups(user(viewer), ws, { q: term, view: 'groups' })).people.map(
          (p) => [who(p.id), p.name],
        ),
      );

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        const coach = COACH[k] ? id[COACH[k] as 'A' | 'B'] : null;
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
          VALUES (${id[k]}, ${randomUUID()}, ${`lsr2b1-${k}-${id[k]}`}, ${NAME[k]}, ${ROLE(k)}::"Role", ${coach})`;
      }
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${ws}::uuid, ${id.A}, 'Link joiner search workspace', ${`lsr2b1-${run}`}, now())`;
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "archived_at", "updated_at")
        VALUES (${space}::uuid, ${ws}::uuid, 'Open run club', 'chat', 'all', 'public', 'active', NULL, now()),
               (${clientsSpace}::uuid, ${ws}::uuid, 'Clients corner', 'chat', 'all', 'clients', 'active', NULL, now())`;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
          VALUES ($1::uuid, $2::uuid, $3::uuid, $4, 'student'::"CommunityMembershipRole", 'active', now())`,
        randomUUID(),
        ws,
        space,
        id.N,
      );
      const { token } = (await invites.link(req('A'), space)).invite;
      for (const k of BY_LINK) await invites.join(req(k), token);
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    it.each(['A', 'O'] as const)(
      '%s (the coach, the platform owner) finds X and S by first name and is shown the first name only',
      async (viewer) => {
        expect(await found(viewer, first('X'))).toEqual({ X: first('X') });
        expect(await found(viewer, first('S'))).toEqual({ S: first('S') });
      },
    );

    it.each(['A', 'O'] as const)(
      '%s never finds X or S by a surname no coach view shows',
      async (viewer) => {
        expect(await found(viewer, surname('X'))).toEqual({});
        expect(await found(viewer, surname('S'))).toEqual({});
      },
    );

    it("control: the coach's own client who joined by the link (C), and N whose row the link did not write, read in full and are found by surname", async () => {
      expect(await found('A', first('C'))).toEqual({ C: NAME.C });
      expect(await found('A', surname('C'))).toEqual({ C: NAME.C });
      expect(await found('A', surname('N'))).toEqual({ N: NAME.N });
    });

    it('control: a member (C) reads first names only of X, as before', async () => {
      expect(await found('C', first('X'))).toEqual({ X: first('X') });
      expect(await found('C', surname('X'))).toEqual({});
    });
  },
);
