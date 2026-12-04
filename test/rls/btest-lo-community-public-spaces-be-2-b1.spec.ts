// B-TEST LO-COMMUNITY-PUBLIC-SPACES-BE-2 B1 (b#1271, round 2, LO lens): the coach's Search page (GET
// /community/workspaces/:id/search?view=groups, PEOPLE) names a person who is in his public space only by its link
// in full, and finds them by a surname he is not shown. The roster at the same head shows them by first name with no
// email (LS B1 + C1, OPERATOR RULING 7420874394; onlyByLink). Search must name each person as the roster does.
// Red at a3a967c986f5d5c830344e4b8784a15b4b479f2c: community-search.service.ts:237 everySpace and :308 full = () => true
// hand the coach and the platform owner every stored full name.
// A coaches W (public space P, clients space Q). B coaches W2. C is A's client, X is B's client, S has no coach;
// C, X and S join P by its link. O is the platform owner.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityCohortMembersRepository } from '../../src/community/cohorts/community-cohort-members.repository';
import { CommunityCohortMembersService } from '../../src/community/cohorts/community-cohort-members.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityPublicInvitesController } from '../../src/community/public-spaces/community-public-invites.controller';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { CommunitySearchController } from '../../src/community/search/community-search.controller';
import { CommunitySearchRepository } from '../../src/community/search/community-search.repository';
import { CommunitySearchService } from '../../src/community/search/community-search.service';
import { SearchIndexerService } from '../../src/community/search/search-indexer.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'btest-lo-community-public-spaces-be-2-b1: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'A' | 'B' | 'O' | 'C' | 'X' | 'S';
const PEOPLE: Key[] = ['A', 'B', 'O', 'C', 'X', 'S']; // coaches first: clients reference them
const COACH: Partial<Record<Key, 'A' | 'B'>> = { C: 'A', X: 'B' };
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : k === 'O' ? 'owner' : 'student');
const NAME: Record<Key, string> = {
  A: 'Ada Coachley',
  B: 'Ben Coachman',
  O: 'Owen Platform',
  C: 'Cora Ownclient',
  X: 'Xavi Otherclient',
  S: 'Sol Nocoach',
};
const BY_LINK: Array<'C' | 'X' | 'S'> = ['C', 'X', 'S'];
const first = (k: Key) => NAME[k].split(' ')[0];
const last = (k: Key) => NAME[k].split(' ')[1];

interface Groups {
  people: Array<{ id: string; name: string }>;
}

(DB_URL ? describe : describe.skip)(
  'B-TEST LO-1271R2 B1: the coach Search page names a public-space link joiner as the roster does',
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
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const ws = { A: randomUUID(), B: randomUUID() };
    const space = { P: randomUUID(), Q: randomUUID() };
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
    const people = async (viewer: Key, q: string): Promise<Record<string, string>> => {
      const g = (await search.query(stub<AuthedRequest>({ user: user(viewer) }), ws.A, {
        q,
        view: 'groups',
      })) as unknown as Groups;
      return Object.fromEntries(g.people.map((p) => [who(p.id), p.name]));
    };

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        const coach = COACH[k] ? id[COACH[k] as 'A' | 'B'] : null;
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
          VALUES (${id[k]}, ${randomUUID()}, ${`lo1271r2-${k}-${id[k]}`}, ${NAME[k]}, ${ROLE(k)}::"Role", ${coach})`;
      }
      for (const c of ['A', 'B'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
          VALUES (${ws[c]}::uuid, ${id[c]}, 'Search link joiner workspace', ${`lo1271r2-${run}-${c}`}, now())`;
      }
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "archived_at", "updated_at")
        VALUES (${space.P}::uuid, ${ws.A}::uuid, 'Open run club', 'chat', 'all', 'public', 'active', NULL, now()),
               (${space.Q}::uuid, ${ws.A}::uuid, 'Clients corner', 'chat', 'all', 'clients', 'active', NULL, now())`;
      const token = (await invites.link(req('A'), space.P)).invite.token;
      for (const k of BY_LINK) await invites.join(req(k), token);
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    it.each(['A', 'O'] as const)(
      '%s finds each person of the public space by the name the roster shows (a link joiner: first name only)',
      async (viewer) => {
        const shown = Object.fromEntries(
          (await roster.list(user(viewer), space.P, {})).members.map((m) => [
            who(m.user_id),
            m.display_name,
          ]),
        );
        // The roster at this head: his own client in full, the two link joiners by first name.
        expect([shown.C, shown.X, shown.S]).toEqual([NAME.C, first('X'), first('S')]);
        const found: Record<string, string | undefined> = {};
        for (const k of BY_LINK) found[k] = (await people(viewer, first(k)))[k];
        expect(found).toEqual({ C: shown.C, X: shown.X, S: shown.S });
      },
    );

    it.each(['A', 'O'] as const)(
      "%s: a link joiner's surname, which the roster does not show, finds nobody",
      async (viewer) => {
        expect(await people(viewer, last('S'))).toEqual({});
        expect(await people(viewer, last('X'))).toEqual({});
        // Control: his own client's surname still finds her, in full, as the roster shows her.
        expect(await people(viewer, last('C'))).toEqual({ C: NAME.C });
      },
    );
  },
);
