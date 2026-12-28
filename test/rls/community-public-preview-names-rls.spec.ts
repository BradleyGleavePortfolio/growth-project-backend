// FIX-1285-1 (OPERATOR RULING 7453251120), live on the replayed migration chain: PATCH never makes a space public
// (409, public from creation only), and a space created public takes the same PATCH.
// Coach A. "cli2" is open to A's clients; "pub" was created public.
import { randomUUID } from 'crypto';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityAccessService } from '../../src/community/community-access.service';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../src/community/cohorts/community-cohort-write.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { CommunitySafetyService } from '../../src/community/safety/community-safety.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-public-preview-names-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Space = 'cli2' | 'pub';

(DB_URL ? describe : describe.skip)(
  'FIX-1285-1: PATCH never makes a space public (public from creation only)',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const access = new CommunityAccessService(db);
    const spaces = new CommunityCohortWriteService(
      access,
      new CommunityCohortWriteRepository(db),
      new CommunitySafetyService(db),
    );
    const run = randomUUID().slice(0, 8);
    const ids = <K extends string>(list: readonly K[]) =>
      Object.fromEntries(list.map((k) => [k, randomUUID()])) as Record<K, string>;
    const coachId = randomUUID();
    const ws = randomUUID();
    const space = ids(['cli2', 'pub'] as const);
    const coach = stub<User>({ id: coachId, role: 'coach', coach_id: null });
    const visibilityOf = async (s: Space) =>
      (await prisma.communityCohort.findUniqueOrThrow({ where: { id: space[s] } })).visibility;

    beforeAll(async () => {
      process.env.FEATURE_COMMUNITY_API = 'true';
      await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
      VALUES (${coachId}, ${randomUUID()}, ${`names-${coachId}`}, ${`Avery Coachwell${run}`}, 'coach'::"Role", NULL)`;
      await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
      VALUES (${ws}::uuid, ${coachId}, 'Names workspace', ${`names-${run}`}, now())`;
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "description", "kind", "posting_policy", "visibility", "status", "updated_at")
      VALUES (${space.cli2}::uuid, ${ws}::uuid, 'Clients too', NULL, 'chat', 'all', 'clients', 'active', now()),
             (${space.pub}::uuid, ${ws}::uuid, 'Team space', NULL, 'chat', 'all', 'public', 'active', now())`;
    });
    afterAll(async () => {
      delete process.env.FEATURE_COMMUNITY_API;
      await prisma.$disconnect();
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
  },
);
