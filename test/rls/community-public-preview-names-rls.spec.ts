// FIX-1285-1 (OPERATOR RULING 7453251120, LS-1285 B1), live on the replayed migration chain: a stranger with a coach's
// public space link never reads the full name, or the surname, of anyone his community knows, in a coach post, the
// space name or its description; and PATCH never makes a space public (409, public from creation only).
// Coach A. "cli" is open to A's clients (no rows needed); "oth" is a members space; "pub" was created public.
// C is A's client with no row anywhere (read "cli"); O has a row in "oth"; X's row in "oth" is removed; P bought A's
// package once (expired) and is nobody's client; F was A's client, wrote in "cli", and has moved on (no coach, no
// row); S is in no part of A's community (the control: a name nobody there has stays, the honest limit).
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import type { JwksVerifierService } from '../../src/auth/jwks.service';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityPublicInvitesController } from '../../src/community/public-spaces/community-public-invites.controller';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import { CommunityPublicPreviewController } from '../../src/community/public-spaces/community-public-preview.controller';
import {
  A_MEMBER,
  CommunityPublicPreviewService,
  type PublicSpacePreview,
} from '../../src/community/public-spaces/community-public-preview.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { SpaceLandingController } from '../../src/invite-landing/space-landing.controller';
import type { PrismaService } from '../../src/prisma.service';
import { LoginThrottleResetService } from '../../src/throttler/login-throttle-reset.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-public-preview-names-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'A' | 'C' | 'O' | 'X' | 'P' | 'F' | 'S';
type Space = 'cli' | 'cli2' | 'oth' | 'pub';
const PEOPLE: Key[] = ['A', 'C', 'O', 'X', 'P', 'F', 'S'];

(DB_URL ? describe : describe.skip)(
  'FIX-1285-1: a public space link never names anyone the coach’s community knows',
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
    const spaces = new CommunityCohortWriteService(access, new CommunityCohortWriteRepository(db));
    const service = new CommunityPublicPreviewService(db, stub<JwksVerifierService>({}));
    const misses = new LoginThrottleResetService(undefined);
    const json = new CommunityPublicPreviewController(service, misses);
    const web = new SpaceLandingController(service, misses);
    const run = randomUUID().slice(0, 8);
    const ids = <K extends string>(list: readonly K[]) =>
      Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<K, string>;
    const id = ids(PEOPLE);
    const ws = randomUUID();
    const space = ids(['cli', 'cli2', 'oth', 'pub'] as const);
    const pkg = randomUUID();
    // Unusual surnames on purpose: any of these in an answer is a leak.
    const LAST: Record<Key, string> = {
      A: `Coachwell${run}`,
      C: `Nairovska${run}`,
      O: `Otherspacer${run}`,
      X: `Removedson${run}`,
      P: `Packagebury${run}`,
      F: `Formerlyn${run}`,
      S: `Strangerfeld${run}`,
    };
    const FIRST: Record<Key, string> = {
      A: 'Avery',
      C: 'Priya',
      O: 'Dana',
      X: 'Rowan',
      P: 'Jules',
      F: 'Kit',
      S: 'Jordan',
    };
    const full = (k: Key) => `${FIRST[k]} ${LAST[k]}`;
    const ip = { headers: { 'fly-client-ip': `203.0.113.${Math.floor(Math.random() * 200) + 1}` } };
    const coach = stub<User>({ id: id.A, role: 'coach', coach_id: null });
    const tokenOf = async (s: Space) =>
      (
        await invites.link(
          stub<Parameters<CommunityPublicInvitesController['link']>[0]>({ user: coach }),
          space[s],
        )
      ).invite.token;
    const view = async (s: Space) => {
      const t = await tokenOf(s);
      const data = (await json.get(t, undefined, ip)) as PublicSpacePreview;
      const out = { body: '' };
      const res = {
        status: () => res,
        setHeader: () => undefined,
        send(b: string) {
          out.body = b;
          return res;
        },
      };
      await web.page(t, stub<Parameters<SpaceLandingController['page']>[1]>(res), 'iPhone', ip);
      return { data, text: JSON.stringify(data), page: out.body };
    };
    let clock = Date.now() - 60 * 60 * 1000;
    const post = (s: Space, body: string, sender: Key = 'A') =>
      prisma.communityMessage.create({
        data: {
          workspace_id: ws,
          cohort_id: space[s],
          scope: 'cohort',
          sender_id: id[sender],
          body,
          created_at: new Date((clock += 60_000)),
        },
      });
    const visibilityOf = async (s: Space) =>
      (await prisma.communityCohort.findUniqueOrThrow({ where: { id: space[s] } })).visibility;

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      for (const k of PEOPLE) {
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`names-${id[k]}`}, ${full(k)}, ${k === 'A' ? 'coach' : 'student'}::"Role", ${k === 'C' ? id.A : null})`;
      }
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${id.A}, 'Names workspace', ${`names-${run}`}, now())`;
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "description", "kind", "posting_policy", "visibility", "status", "updated_at")
      VALUES (${space.cli}::uuid, ${ws}::uuid, 'All clients', NULL, 'chat', 'all', 'clients', 'active', now()),
             (${space.cli2}::uuid, ${ws}::uuid, 'Clients too', NULL, 'chat', 'all', 'clients', 'active', now()),
             (${space.oth}::uuid, ${ws}::uuid, 'Small group', NULL, 'chat', 'all', 'members', 'active', now()),
             (${space.pub}::uuid, ${ws}::uuid, ${`Team ${full('O')}`}, ${`Coached with ${full('X')} and ${full('S')}.`}, 'chat', 'all', 'public', 'active', now())`;
      for (const [k, status] of [
        ['O', 'active'],
        ['X', 'removed'],
      ] as const) {
        await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "joined_at", "updated_at")
        VALUES (${randomUUID()}::uuid, ${ws}::uuid, ${space.oth}::uuid, ${id[k]}, 'student', ${status}::"CommunityMembershipStatus", now(), now())`;
      }
      await prisma.$executeRaw`INSERT INTO "CoachPackage" ("id", "coach_id", "name", "amount_cents", "is_active", "published_at", "created_at", "updated_at")
      VALUES (${pkg}, ${id.A}, 'Names package', 1000, true, now(), now(), now())`;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "ClientPurchase" ("id", "client_user_id", "coach_user_id", "package_id", "amount_cents", "stripe_checkout_session_id",
         "idempotency_key", "status", "entitlement_active", "updated_at")
       VALUES ($1, $2, $3, $4, 1000, $1, $1, 'expired', false, now())`,
        `names-${run}-P`,
        id.P,
        id.A,
        pkg,
      );
      // F wrote in "cli" while A's client, then moved on (no coach now; never had a row).
      await post('cli', 'Thanks coach, see you around.', 'F');
      await post(
        'cli',
        `Huge week for ${full('C')}, and @${full('C')} again. Welcome back ${full('F')} and ${full('P')}.`,
      );
      await post(
        'pub',
        `Welcome ${full('O')} and @${full('O')}; good to see ${full('X')}. Say hi to ${full('S')}.`,
      );
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
    });

    it('a clients space made public (a direct write: PATCH refuses) names none of its readers without a row', async () => {
      await prisma.$executeRaw`UPDATE "community_cohorts" SET "visibility" = 'public' WHERE "id" = ${space.cli}::uuid`;
      const got = await view('cli');
      expect(got.data.posts[0].text).toBe(
        `Huge week for ${A_MEMBER}, and ${A_MEMBER} again. Welcome back ${A_MEMBER} and ${A_MEMBER}.`,
      );
      for (const k of ['C', 'F', 'P'] as const) {
        expect(got.text).not.toContain(LAST[k]);
        expect(got.page).not.toContain(LAST[k]);
      }
    });

    it('PATCH to public on a clients space answers 409 and writes nothing; a public space takes the same PATCH', async () => {
      const refused = await spaces.update(coach, space.cli2, { visibility: 'public' }).then(
        () => null,
        (e: { status?: number; getResponse?: () => unknown }) => ({
          status: e.status,
          body: e.getResponse?.(),
        }),
      );
      expect(refused).toEqual({
        status: 409,
        body: { error: 'conflict', code: 'community.space.public_on_create_only' },
      });
      expect(await visibilityOf('cli2')).toBe('clients');
      const kept = await spaces.update(coach, space.pub, { visibility: 'public' });
      expect(kept.cohort.visibility).toBe('public');
    });

    it('a space created public: a member of another space in full and by "@", a removed member, in a post, the name and the description', async () => {
      const got = await view('pub');
      expect(got.data.posts[0].text).toBe(
        `Welcome ${A_MEMBER} and ${A_MEMBER}; good to see ${A_MEMBER}. Say hi to ${full('S')}.`,
      );
      expect(got.data.space.name).toBe(`Team ${A_MEMBER}`);
      expect(got.data.space.description).toBe(`Coached with ${A_MEMBER} and ${full('S')}.`);
      for (const k of ['O', 'X'] as const) {
        expect(got.text).not.toContain(LAST[k]);
        expect(got.page).not.toContain(LAST[k]);
      }
      // The control: S is nobody in A's community, so S's name stays (the honest limit).
      expect(got.text).toContain(LAST.S);
    });
  },
);
