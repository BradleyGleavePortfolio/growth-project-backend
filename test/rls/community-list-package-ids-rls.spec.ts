// COACH-LIST-PACKAGE-IDS-BE (#203-D73): GET /community/cohorts rows carry package_ids with the rule GET
// /community/cohorts/:cohortId already has: the space's package ids ([] when it has none) to the coach of its
// community and to the owner role, null to everyone else. The real services on Postgres (the unit cases, with the
// query shape: test/community/cohorts/coach-list-package-ids.spec.ts).
// X, Y coach; W has the owner role; I is X's client with an active row in pkg and cli and a live purchase of pa.
// X's community: pkg (package space; packages pa and pb), cli (clients space; none). Y's: ypkg (package space; pq).
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityRepository } from '../../src/community/community.repository';
import { CommunityService } from '../../src/community/community.service';
import type { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-list-package-ids-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'X' | 'Y' | 'W' | 'I';
type Space = 'pkg' | 'cli' | 'ypkg';
const PEOPLE: Key[] = ['X', 'Y', 'W', 'I']; // coaches first: the client references X
const ROLE: Record<Key, string> = { X: 'coach', Y: 'coach', W: 'owner', I: 'student' };
const COACH_OF: Record<Space, 'X' | 'Y'> = { pkg: 'X', cli: 'X', ypkg: 'Y' };
const VISIBILITY: Record<Space, string> = { pkg: 'package', cli: 'clients', ypkg: 'package' };
const PACKAGES: Record<Space, string[]> = { pkg: ['pa', 'pb'], cli: [], ypkg: ['pq'] };
const packageIds = (row: object) => (row as { package_ids?: string[] | null }).package_ids;

(DB_URL ? describe : describe.skip)(
  'the space list carries package ids to the coach of the space and the owner role only',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const community = new CommunityService(
      db,
      new CommunityRepository(db),
      stub<CommunitySafetyService>({}),
    );
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const ws = { X: randomUUID(), Y: randomUUID() };
    const space: Record<Space, string> = {
      pkg: randomUUID(),
      cli: randomUUID(),
      ypkg: randomUUID(),
    };
    const name = Object.fromEntries(Object.entries(space).map(([s, v]) => [v, s]));
    const run = randomUUID().slice(0, 8);
    const pkg = (p: string) => `${p}-${run}`;
    const expected = (s: Space) => PACKAGES[s].map(pkg).sort();
    const user = (k: Key) =>
      stub<User>({ id: id[k], role: ROLE[k], coach_id: k === 'I' ? id.X : null });
    // Each seeded space the person lists, by name: its package ids (sorted), or null.
    const listed = async (k: Key, includeLeft = false) =>
      Object.fromEntries(
        (await community.getCohorts(user(k), includeLeft)).cohorts
          .filter((r) => name[r.id])
          .map((r) => {
            const ids = packageIds(r);
            return [name[r.id], ids === undefined ? 'absent' : ids && [...ids].sort()];
          }),
      );

    beforeAll(async () => {
      for (const k of PEOPLE) {
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
          VALUES (${id[k]}, ${randomUUID()}, ${`list-pkg-${id[k]}`}, 'RLS person', ${ROLE[k]}::"Role",
            ${k === 'I' ? id.X : null})`;
      }
      for (const c of ['X', 'Y'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
          VALUES (${ws[c]}::uuid, ${id[c]}, 'RLS workspace', ${`list-pkg-${run}-${c}`}, now())`;
      }
      for (const s of ['pkg', 'cli', 'ypkg'] as const) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "updated_at")
           VALUES ($1::uuid, $2::uuid, $3, $4::"CommunitySpaceVisibility", now())`,
          space[s],
          ws[COACH_OF[s]],
          `RLS ${s}`,
          VISIBILITY[s],
        );
        for (const p of PACKAGES[s]) {
          await prisma.$executeRaw`INSERT INTO "CoachPackage" ("id", "coach_id", "name", "amount_cents", "updated_at")
            VALUES (${pkg(p)}, ${id[COACH_OF[s]]}, 'RLS package', 1000, now())`;
          await prisma.$executeRaw`INSERT INTO "community_cohort_packages" ("cohort_id", "package_id")
            VALUES (${space[s]}::uuid, ${pkg(p)})`;
        }
      }
      for (const s of ['pkg', 'cli'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_memberships" ("id", "workspace_id", "cohort_id", "user_id", "role", "status", "updated_at")
          VALUES (${randomUUID()}::uuid, ${ws.X}::uuid, ${space[s]}::uuid, ${id.I}, 'student', 'active', now())`;
      }
      await prisma.$executeRaw`INSERT INTO "ClientPurchase" ("id", "client_user_id", "coach_user_id", "package_id", "amount_cents",
          "stripe_checkout_session_id", "idempotency_key", "status", "entitlement_active", "updated_at")
        VALUES (${`cp-${run}`}, ${id.I}, ${id.X}, ${pkg('pa')}, 1000, ${`cp-${run}`}, ${`cp-${run}`}, 'active', true, now())`;
    });
    afterAll(() => prisma.$disconnect());

    it('the coach of the space: the package space gives its two packages, the clients space []', async () => {
      expect(await listed('X')).toEqual({ pkg: expected('pkg'), cli: [] });
    });

    it('the owner role: every space with its own package ids', async () => {
      expect(await listed('W')).toEqual({
        pkg: expected('pkg'),
        cli: [],
        ypkg: expected('ypkg'),
      });
    });

    it('a member of the space: null on every row (control: she lists both spaces)', async () => {
      expect(await listed('I')).toEqual({ pkg: null, cli: null });
    });

    it('another coach: never lists the space; his own space carries his ids', async () => {
      expect(await listed('Y')).toEqual({ ypkg: expected('ypkg') });
    });

    it('the same answer as GET /community/cohorts/:cohortId for every person and listed space', async () => {
      for (const k of PEOPLE) {
        const rows = (await community.getCohorts(user(k))).cohorts.filter((r) => name[r.id]);
        expect(rows.length).toBeGreaterThan(0);
        for (const r of rows) {
          const one = await community.getCohort(user(k), r.id);
          expect([k, name[r.id], packageIds(r)]).toEqual([k, name[r.id], one.package_ids]);
        }
      }
    });

    it('?include_left=1 follows the same rule (the member left cli)', async () => {
      await prisma.communitySpaceRead.create({
        data: { user_id: id.I, cohort_id: space.cli, left_at: new Date() },
      });
      expect(await listed('I')).toEqual({ pkg: null }); // control: cli drops out of her list
      expect(await listed('I', true)).toEqual({ pkg: null, cli: null });
      expect(await listed('X', true)).toEqual({ pkg: expected('pkg'), cli: [] });
      expect(await listed('W', true)).toEqual({
        pkg: expected('pkg'),
        cli: [],
        ypkg: expected('ypkg'),
      });
      expect(await listed('Y', true)).toEqual({ ypkg: expected('ypkg') });
    });
  },
);
