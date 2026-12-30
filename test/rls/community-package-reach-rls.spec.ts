// COMMUNITY-PACKAGE-REACH-BE (203-D62): the number behind S2_v3_packages' "{n} clients get access now" is how
// many different clients of this coach a package space would open to for a set of his packages, counted with
// the package part of app.community_can_access. Live Postgres, the whole migration chain: for every package
// set, the route's count equals the number of X's clients the rule lets into a real package space linked to
// the same packages, person by person. X, Y coaches. X's clients: A (P1, no end), B (P1 and P2: counts once),
// C (P1 ended), D (P1 failed renewal in its grace), E (P1 under its Day-10 lock), F (P1 not entitled),
// G (P1, banned from X's community), H (P1, ban lifted; banned in Y's only), J (P2 only), L (no purchase).
// K moved to Y but still holds a live P1. Z is Y's client with Y's package. All switches on (FEATURE_DUNNING_V2).
import { randomUUID } from 'crypto';
import { HttpException } from '@nestjs/common';
import { PrismaClient, type User } from '@prisma/client';
import { CommunityCohortWriteRepository } from '../../src/community/cohorts/community-cohort-write.repository';
import { CommunityAccessService } from '../../src/community/community-access.service';
import type { PrismaService } from '../../src/prisma.service';
import { stub } from '../utils/trial-fakes';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

// The route's service arrives in the build commit after this spec; loading it at run time keeps the tests-only
// commit compiling (the tsc hook) while the suite fails on the missing route.
type ReachService = new (
  prisma: PrismaService,
  access: CommunityAccessService,
  packages: CommunityCohortWriteRepository,
) => {
  reach(user: User, workspaceId: string, raw: unknown): Promise<{ client_count: number }>;
};
// eslint-disable-next-line @typescript-eslint/no-require-imports
const built = (): { CommunityPackageReachService: ReachService } =>
  require('../../src/community/cohorts/community-package-reach.service');

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error(
    'community-package-reach-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.',
  );
}

type Key = 'X' | 'Y' | 'A' | 'B' | 'C' | 'D' | 'E' | 'F' | 'G' | 'H' | 'J' | 'K' | 'L' | 'Z';
type Pkg = 'P1' | 'P2' | 'P3' | 'P4' | 'PY';
const PEOPLE: Key[] = ['X', 'Y', 'A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'K', 'L', 'Z']; // coaches first
const COACH: Record<Key, 'X' | 'Y' | null> = {
  X: null,
  Y: null,
  A: 'X',
  B: 'X',
  C: 'X',
  D: 'X',
  E: 'X',
  F: 'X',
  G: 'X',
  H: 'X',
  J: 'X',
  K: 'Y',
  L: 'X',
  Z: 'Y',
};
const X_CLIENTS: Key[] = ['A', 'B', 'C', 'D', 'E', 'F', 'G', 'H', 'J', 'L'];
// Who the space opens to, for each package set the coach can pick.
const OPEN: Array<[Pkg[], Key[]]> = [
  [['P1'], ['A', 'B', 'D', 'H']],
  [['P2'], ['B', 'J']],
  [
    ['P1', 'P2'],
    ['A', 'B', 'D', 'H', 'J'],
  ],
];
const DAY = `interval '1 day'`;

(DB_URL ? describe : describe.skip)(
  'COMMUNITY-PACKAGE-REACH-BE: the clients a package space would open to',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const db = stub<PrismaService>(prisma);
    const reach = new (built().CommunityPackageReachService)(
      db,
      new CommunityAccessService(db),
      new CommunityCohortWriteRepository(db),
    );
    const run = randomUUID().slice(0, 8);
    const id = Object.fromEntries(PEOPLE.map((k) => [k, randomUUID()])) as Record<Key, string>;
    const pkg = Object.fromEntries(
      (['P1', 'P2', 'P3', 'P4', 'PY'] as Pkg[]).map((p) => [p, `${p}-${run}`]),
    ) as Record<Pkg, string>;
    const ws = { X: randomUUID(), Y: randomUUID() };
    const user = (k: Key) =>
      ({ id: id[k], role: COACH[k] ? 'student' : 'coach' }) as unknown as User;
    const ids = (ps: Pkg[]) => ps.map((p) => pkg[p]).join(',');
    const before = process.env.FEATURE_DUNNING_V2;

    const purchase = async (
      k: Key,
      p: Pkg,
      opts: {
        status?: string;
        entitled?: boolean;
        ends?: string | null;
        dunning?: 'grace' | 'locked';
        from?: Key;
      } = {},
    ) => {
      const row = `cp-${run}-${k}-${p}`;
      await prisma.$executeRawUnsafe(
        `INSERT INTO "ClientPurchase" ("id", "client_user_id", "coach_user_id", "package_id", "amount_cents", "stripe_checkout_session_id",
         "idempotency_key", "status", "entitlement_active", "access_expires_at", "updated_at")
       VALUES ($1, $2, $3, $4, 1000, $1, $1, $5, $6, ${opts.ends ?? 'NULL'}, now())`,
        row,
        id[k],
        id[opts.from ?? 'X'],
        pkg[p],
        opts.status ?? 'active',
        opts.entitled ?? true,
      );
      if (opts.dunning) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "DunningState" ("id", "purchase_id", "status", "locked_out_at", "updated_at")
         VALUES ($1, $2, 'active', ${opts.dunning === 'locked' ? 'now()' : 'NULL'}, now())`,
          randomUUID(),
          row,
        );
      }
    };
    const ban = (k: Key, w: 'X' | 'Y', lifted: boolean) =>
      prisma.$executeRawUnsafe(
        `INSERT INTO "community_workspace_bans" ("id", "workspace_id", "user_id", "lifted_at") VALUES ($1::uuid, $2::uuid, $3, ${lifted ? 'now()' : 'NULL'})`,
        randomUUID(),
        ws[w],
        id[k],
      );
    // A real package space of X's linked to `ps`: who app.community_can_access lets in.
    const spaceFor = async (ps: Pkg[]) => {
      const space = randomUUID();
      await prisma.$executeRaw`INSERT INTO "community_cohorts" ("id", "workspace_id", "name", "visibility", "updated_at")
      VALUES (${space}::uuid, ${ws.X}::uuid, ${`Reach ${run} ${ps.join('+')}`}, 'package'::"CommunitySpaceVisibility", now())`;
      for (const p of ps) {
        await prisma.$executeRaw`INSERT INTO "community_cohort_packages" ("cohort_id", "package_id") VALUES (${space}::uuid, ${pkg[p]})`;
      }
      return space;
    };
    const ruleLetsIn = async (space: string, k: Key) =>
      (
        await prisma.$queryRaw<
          { ok: boolean }[]
        >`SELECT app.community_can_access(${space}::uuid, ${id[k]}) AS "ok"`
      )[0].ok;
    const denial = async (p: Promise<unknown>) => {
      try {
        await p;
      } catch (e) {
        if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
        throw e;
      }
      throw new Error('expected the call to be denied');
    };

    beforeAll(async () => {
      process.env.FEATURE_DUNNING_V2 = 'true';
      for (const k of PEOPLE) {
        await prisma.$executeRaw`INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
        VALUES (${id[k]}, ${randomUUID()}, ${`package-reach-${id[k]}`}, 'Reach person', ${COACH[k] ? 'student' : 'coach'}::"Role",
                ${COACH[k] ? id[COACH[k] as Key] : null})`;
      }
      for (const c of ['X', 'Y'] as const) {
        await prisma.$executeRaw`INSERT INTO "community_workspaces" ("id", "coach_id", "name", "slug", "updated_at")
        VALUES (${ws[c]}::uuid, ${id[c]}, 'Reach workspace', ${`package-reach-${run}-${c}`}, now())`;
      }
      const pkgs: Array<[Pkg, 'X' | 'Y', string]> = [
        ['P1', 'X', ''],
        ['P2', 'X', ''],
        ['P3', 'X', 'archived'],
        ['P4', 'X', 'off'],
        ['PY', 'Y', ''],
      ];
      for (const [p, c, state] of pkgs) {
        await prisma.$executeRawUnsafe(
          `INSERT INTO "CoachPackage" ("id", "coach_id", "name", "amount_cents", "is_active", "archived_at", "updated_at")
         VALUES ($1, $2, 'Reach package', 1000, $3, ${state === 'archived' ? 'now()' : 'NULL'}, now())`,
          pkg[p],
          id[c],
          state !== 'off',
        );
      }
      await purchase('A', 'P1');
      await purchase('B', 'P1', { ends: `(now() AT TIME ZONE 'UTC') + 30 * ${DAY}` });
      await purchase('B', 'P2');
      await purchase('C', 'P1', { ends: `(now() AT TIME ZONE 'UTC') - ${DAY}` });
      await purchase('D', 'P1', {
        status: 'past_due',
        ends: `(now() AT TIME ZONE 'UTC') - ${DAY}`,
        dunning: 'grace',
      });
      await purchase('E', 'P1', {
        status: 'past_due',
        ends: `(now() AT TIME ZONE 'UTC') + 2 * ${DAY}`,
        dunning: 'locked',
      });
      await purchase('F', 'P1', { entitled: false });
      await purchase('G', 'P1');
      await ban('G', 'X', false);
      await purchase('H', 'P1');
      await ban('H', 'X', true);
      await ban('H', 'Y', false);
      await purchase('J', 'P2');
      await purchase('K', 'P1');
      await purchase('Z', 'PY', { from: 'Y' });
    });
    afterAll(async () => {
      if (before === undefined) delete process.env.FEATURE_DUNNING_V2;
      else process.env.FEATURE_DUNNING_V2 = before;
      await prisma.$disconnect();
    });

    it.each(OPEN)(
      'packages %p: the count is the clients the rule lets into such a space, each once',
      async (ps, open) => {
        const space = await spaceFor(ps);
        const ruled: Key[] = [];
        for (const k of [...X_CLIENTS, 'K', 'Z'] as Key[])
          if (await ruleLetsIn(space, k)) ruled.push(k);
        expect(ruled).toEqual(open); // the fixture reads as the rule reads it
        expect(await reach.reach(user('X'), ws.X, ids(ps))).toEqual({ client_count: open.length });
      },
    );

    it("a package picked twice, or both of a client's packages, still counts her once", async () => {
      expect(await reach.reach(user('X'), ws.X, `${pkg.P1},${pkg.P1}`)).toEqual({
        client_count: 4,
      });
      expect(await reach.reach(user('X'), ws.X, [pkg.P2, pkg.P1])).toEqual({ client_count: 5 });
    });

    it("another coach's, an archived or a switched-off package is the create route's 400, and nothing is counted", async () => {
      for (const p of ['PY', 'P3', 'P4'] as Pkg[]) {
        expect(await denial(reach.reach(user('X'), ws.X, ids(['P1', p])))).toEqual({
          status: 400,
          body: { error: 'bad_request', code: 'community.cohort.invalid_packages' },
        });
      }
    });

    it("another coach, or a client, cannot read X's number; Y cannot count with X's packages in his own community", async () => {
      const forbidden = {
        status: 403,
        body: { error: 'forbidden', code: 'community.cohort.not_coach' },
      };
      expect(await denial(reach.reach(user('Y'), ws.X, ids(['P1'])))).toEqual(forbidden);
      expect(await denial(reach.reach(user('A'), ws.X, ids(['P1'])))).toEqual(forbidden);
      expect(await denial(reach.reach(user('Y'), ws.Y, ids(['P1'])))).toEqual({
        status: 400,
        body: { error: 'bad_request', code: 'community.cohort.invalid_packages' },
      });
      expect(await reach.reach(user('Y'), ws.Y, ids(['PY']))).toEqual({ client_count: 1 });
    });
  },
);
