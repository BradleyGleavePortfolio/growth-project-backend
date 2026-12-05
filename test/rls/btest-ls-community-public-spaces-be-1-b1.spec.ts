// B-TEST LS-COMMUNITY-PUBLIC-SPACES-BE-1 B1 (b#1271): a person who joins a coach's public space by link and is
// not that coach's client or team (another coach's client, or someone with no coach) must not hand the coach
// their email address through the space's roster. Before b#1271 only the coach's own clients and team could hold
// a row in a space (assign scope), so the roster's coach view showed every row's email. The join route lets
// anyone signed in take a row, and the coach view still shows their email (community-cohort-members.service.ts
// memberView, through list() and the DELETE response). Live on the replayed migration chain; the real join route,
// the real roster list and the real remove. Control: the coach's own client keeps the email the coach sees today.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityCohortMembersRepository } from '../../src/community/cohorts/community-cohort-members.repository';
import { CommunityCohortMembersService } from '../../src/community/cohorts/community-cohort-members.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityPublicInvitesController } from '../../src/community/public-spaces/community-public-invites.controller';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'btest-ls-community-public-spaces-be-1-b1: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

// A and B coach; C is A's client; X is B's client; S has no coach.
type Key = 'A' | 'B' | 'C' | 'X' | 'S';
const PEOPLE: Key[] = ['A', 'B', 'C', 'X', 'S'];
const COACH: Record<Key, 'A' | 'B' | null> = { A: null, B: null, C: 'A', X: 'B', S: null };
const ROLE = (k: Key) => (k === 'A' || k === 'B' ? 'coach' : 'student');

(DB_URL ? describe : describe.skip)(
  'B-TEST LS-COMMUNITY-PUBLIC-SPACES-BE-1 B1: who joined by link',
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
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const ws = randomUUID();
    const pub = randomUUID();
    const run = randomUUID().slice(0, 8);
    const token = `lsb1${randomUUID().replace(/-/g, '').slice(0, 18)}`;
    const mail = (k: Key) => `lsb1-${k}-${id[k]}`;
    const user = (k: Key) =>
      stub<User>({
        id: id[k],
        role: ROLE(k),
        coach_id: COACH[k] ? id[COACH[k] as 'A' | 'B'] : null,
      });
    const emailOf = async (k: Key) => {
      const { members } = await roster.list(user('A'), pub, {});
      const row = members.find((m) => m.user_id === id[k]);
      if (!row) throw new Error(`${k} is not on the roster`);
      return row.email;
    };

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
      VALUES (${id[k]}, ${randomUUID()}, ${mail(k)}, ${`Person ${k} Surname`}, ${ROLE(k)}::"Role", ${COACH[k] ? id[COACH[k] as 'A' | 'B'] : null})`;
      }
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
    VALUES (${ws}::uuid, ${id.A}, 'Public workspace', ${`lsb1-${run}`}, now())`;
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "archived_at", "updated_at")
    VALUES (${pub}::uuid, ${ws}::uuid, 'Open training talk', 'chat', 'all', 'public', 'active', NULL, now())`;
      // The link the coach mints (the token shape the migration's CHECK allows), written as the service's mint writes it.
      await prisma.$executeRaw`INSERT INTO "community_space_invites" ("cohort_id", "token") VALUES (${pub}::uuid, ${token})`;
      for (const k of ['C', 'X', 'S'] as const) {
        await invites.join(
          stub<Parameters<CommunityPublicInvitesController['join']>[0]>({ user: user(k) }),
          token,
        );
      }
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    it("the coach's roster shows the email of the coach's own client, and not of people who joined by link and are not the coach's", async () => {
      expect(await emailOf('C')).toBe(mail('C')); // control: A's client, as before b#1271
      expect({ X: await emailOf('X'), S: await emailOf('S') }).toEqual({ X: null, S: null });
    });

    it('removing someone who joined by link does not hand the coach their email in the response', async () => {
      const { member } = await roster.remove(user('A'), pub, id.S);
      expect(member.user_id).toBe(id.S); // control: the remove went through
      expect(member.email).toBeNull();
    });
  },
);
