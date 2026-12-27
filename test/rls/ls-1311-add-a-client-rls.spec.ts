// Review seat LS on mobile#1311 (never merged): what the server does after "Add a client", read with the real services.
// X coaches P (bought the package), U (no package), B (banned), K (blocked by X), V (removed from the public space).
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { isBannedFromWorkspace, recordWorkspaceBan } from '../../src/community/community-ban';
import { CommunityCohortMembersRepository } from '../../src/community/cohorts/community-cohort-members.repository';
import { CommunityCohortMembersService } from '../../src/community/cohorts/community-cohort-members.service';
import { CommunityLeaveMuteService } from '../../src/community/leave-mute/community-leave-mute.service';
import { CommunityPublicInvitesService } from '../../src/community/public-spaces/community-public-invites.service';
import type { CommunityRealtimeService } from '../../src/community/realtime/community-realtime.service';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('ls-1311: CI=true but no TEST_DATABASE_URL; refusing to skip.');
type Key = 'X' | 'P' | 'U' | 'B' | 'K' | 'V';
const PEOPLE: Key[] = ['X', 'P', 'U', 'B', 'K', 'V'];

(DB_URL ? describe : describe.skip)('mobile#1311: after Add a client', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const db = stub<PrismaService>(prisma);
  const access = new CommunityAccessService(db);
  const safety = new CommunitySafetyService(db);
  const leaveMute = new CommunityLeaveMuteService(db, access, safety, stub<CommunityRealtimeService>({ broadcastCommunityEvent: async () => undefined }));
  const invites = new CommunityPublicInvitesService(db, access, leaveMute);
  const roster = new CommunityCohortMembersService(access, new CommunityCohortMembersRepository(db), safety);
  const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
  const ws = randomUUID();
  const space = { pkg: randomUUID(), cli: randomUUID(), other: randomUUID(), pub: randomUUID() };
  const run = randomUUID().slice(0, 8);
  const pkg = `pkg-ls-${run}`;
  const user = (k: Key) => stub<User>({ id: id[k], role: k === 'X' ? 'coach' : 'student', coach_id: k === 'X' ? null : id.X });
  const who = async (s: keyof typeof space) =>
    (await roster.list(user('X'), space[s], {})).members.map((m) => PEOPLE.find((k) => id[k] === m.user_id) ?? '?').sort().join('');
  const add = (s: keyof typeof space, k: Key) => roster.assign(user('X'), space[s], { user_id: id[k], role: 'student' });
  const reads = (s: keyof typeof space, k: Key) => access.canAccessCohort({ id: space[s], workspace_id: ws }, user(k));

  beforeAll(async () => {
    for (const k of PEOPLE) {
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`ls1311-${id[k]}`}, ${`Person ${k}`}, ${k === 'X' ? 'coach' : 'student'}::"Role", ${k === 'X' ? null : id.X})`;
    }
    await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${id.X}, 'LS workspace', ${`ls1311-${run}`}, now())`;
    for (const [s, v] of [['pkg', 'package'], ['cli', 'clients'], ['other', 'clients'], ['pub', 'public']] as const) {
      await prisma.$executeRawUnsafe(`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "kind", "posting_policy", "visibility", "status", "updated_at")
        VALUES ($1::uuid, $2::uuid, $3, 'chat', 'all', $4::"CommunitySpaceVisibility", 'active', now())`, space[s], ws, `LS ${s} ${run}`, v);
    }
    await prisma.$executeRaw`INSERT INTO "CoachPackage" ("id", "coach_id", "name", "amount_cents", "updated_at") VALUES (${pkg}, ${id.X}, 'LS package', 1000, now())`;
    await prisma.$executeRaw`INSERT INTO "community_cohort_packages" ("cohort_id", "package_id") VALUES (${space.pkg}::uuid, ${pkg})`;
    await prisma.$executeRawUnsafe(`INSERT INTO "ClientPurchase" ("id", "client_user_id", "coach_user_id", "package_id", "amount_cents", "stripe_checkout_session_id",
      "idempotency_key", "status", "entitlement_active", "access_expires_at", "updated_at") VALUES ($1, $2, $3, $4, 1000, $1, $1, 'active', true, NULL, now())`, `cp-ls-${run}`, id.P, id.X, pkg);
  });
  afterAll(() => prisma.$disconnect());

  it('1. a client who HOLDS the package and left: the add answers, the list still lacks them; opening the space to all clients brings the others in, not them', async () => {
    expect(await who('pkg')).toBe('PX');
    await leaveMute.leave(user('P'), space.pkg);
    expect(await who('pkg')).toBe('X');
    expect((await add('pkg', 'P')).member.status).toBe('active');
    expect(await who('pkg')).toBe('X'); // the phone reads this: inside = false, visibility 'package'
    expect(await reads('pkg', 'P')).toBe(true); // they hold the package: it opens the space to them already
    expect((await leaveMute.leftMembers(user('X'), space.pkg)).left.map((l) => l.user_id)).toEqual([id.P]); // the server says who left
    await prisma.$executeRaw`UPDATE "community_cohorts" SET "visibility" = 'clients' WHERE "id" = ${space.pkg}::uuid`; // what the line suggests
    expect(await who('pkg')).toBe('BKUVX'); // everybody without the package is in, P is not
    await prisma.$executeRaw`UPDATE "community_cohorts" SET "visibility" = 'package' WHERE "id" = ${space.pkg}::uuid`;
    await leaveMute.join(user('P'), space.pkg);
    expect(await who('pkg')).toBe('PX'); // only their own Join did it
  });

  it('2. a banned client: an add to a package space they have no package for says nothing is open, and ends the ban of the whole community', async () => {
    expect(await reads('other', 'B')).toBe(true);
    await prisma.$transaction((tx) => recordWorkspaceBan(tx as never, { workspaceId: ws, userId: id.B, bannedById: id.X, moderationActionId: null, at: new Date() }));
    expect([await reads('cli', 'B'), await reads('other', 'B')]).toEqual([false, false]);
    expect(await who('cli')).toBe('KPUVX');
    await add('pkg', 'B');
    expect(await who('pkg')).toBe('PX'); // inside = false: "not in yet"
    expect(await isBannedFromWorkspace(db, ws, id.B)).toBe(false);
    expect([await reads('cli', 'B'), await reads('other', 'B')]).toEqual([true, true]);
  });

  it('3. a client the coach blocked still reads the space and is still on the server\'s list for the coach', async () => {
    await add('cli', 'K');
    await safety.block(user('X'), id.K);
    expect(await reads('cli', 'K')).toBe(true);
    expect((await who('cli')).includes('K')).toBe(true);
    expect((await roster.remove(user('X'), space.cli, id.K)).member.status).toBe('removed');
    expect(await reads('cli', 'K')).toBe(false);
  });

  it('4. a public space: someone the coach removed is in again with the same link', async () => {
    const { token } = (await invites.link(user('X'), space.pub)).invite;
    await invites.join(user('V'), token);
    await roster.remove(user('X'), space.pub, id.V);
    expect(await reads('pub', 'V')).toBe(false);
    await invites.join(user('V'), token);
    expect(await reads('pub', 'V')).toBe(true);
  });
});
