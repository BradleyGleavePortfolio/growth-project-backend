/**
 * COMMUNITY-PACKAGE-REACH-BE (203-D62): GET /community/workspaces/:workspaceId/package-reach answers the
 * number behind S2_v3_packages' total line, how many different clients of this coach a package space would
 * open to for a set of his packages. Unit level, no database: who may ask (only the workspace's own coach),
 * the same 404, 403 and 400 bodies create answers for the same inputs, how the ids are read, the one count
 * query, the response shape, and the route's guards. The live table is test/rls/community-package-reach-rls.spec.ts.
 */
import 'reflect-metadata';
import { HttpException, RequestMethod } from '@nestjs/common';
import { GUARDS_METADATA, METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import type { User } from '@prisma/client';
import { JwtAuthGuard } from '../../../src/auth/auth.guard';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { liveAccessWhere } from '../../../src/checkout/dunning-v2/dunning-grace';
import { ROLES_KEY } from '../../../src/common/decorators/roles.decorator';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import { CommunityFeatureFlagGuard } from '../../../src/community/community-feature-flag.guard';
import type { PrismaService } from '../../../src/prisma.service';
import type { CommunityAccessService } from '../../../src/community/community-access.service';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import type { CommunityCohortWriteRepository } from '../../../src/community/cohorts/community-cohort-write.repository';

// The route's two files arrive in the build commit after this spec; loading them at run time keeps the
// tests-only commit compiling (the tsc hook) while every test here fails on the missing route.
interface Reach {
  reach(user: User, workspaceId: string, raw: unknown): Promise<{ client_count: number }>;
}
type ReachService = new (
  prisma: PrismaService,
  access: CommunityAccessService,
  packages: CommunityCohortWriteRepository,
) => Reach;
type ReachController = (new (service: Reach) => {
  reach(req: unknown, workspaceId: string, raw: unknown): Promise<unknown>;
}) & {
  prototype: { reach: object };
};
const built = (): {
  CommunityPackageReachService: ReachService;
  CommunityPackageReachController: ReachController;
} => ({
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...require('../../../src/community/cohorts/community-package-reach.service'),
  // eslint-disable-next-line @typescript-eslint/no-require-imports
  ...require('../../../src/community/cohorts/community-package-reach.controller'),
});

const WS_A = '11111111-1111-1111-1111-111111111111';
const WS_GONE = '99999999-9999-9999-9999-999999999999';
const NOW = new Date('2026-12-01T12:00:00.000Z');

const coachA = { id: 'coach-a', role: 'coach' } as unknown as User;
const coachB = { id: 'coach-b', role: 'coach' } as unknown as User;
const owner = { id: 'platform-owner', role: 'owner' } as unknown as User;
const client = { id: 'client-1', role: 'student' } as unknown as User;

async function denial(p: Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
  throw new Error('expected the call to be denied');
}

describe('COMMUNITY-PACKAGE-REACH-BE: how many clients a package space would open to', () => {
  let access: { findWorkspace: jest.Mock; isWorkspaceCoach: jest.Mock };
  let packages: { coachPackageCount: jest.Mock };
  let prisma: { user: { count: jest.Mock } };
  let reach: Reach;
  let create: CommunityCohortWriteService;

  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate'] });
    access = {
      findWorkspace: jest.fn(async (id: string) =>
        id === WS_A ? { id: WS_A, coach_id: coachA.id } : null,
      ),
      isWorkspaceCoach: jest.fn(
        async (id: string, userId: string) => id === WS_A && userId === coachA.id,
      ),
    };
    // p1..p50 are coach A's live packages; anything else (another coach's, archived, switched off, unknown) is not.
    packages = {
      coachPackageCount: jest.fn(async (coachId: string, ids: string[]) =>
        coachId === coachA.id ? ids.filter((id) => /^p([1-9]|[1-4][0-9]|50)$/.test(id)).length : 0,
      ),
    };
    prisma = { user: { count: jest.fn(async () => 36) } };
    reach = new (built().CommunityPackageReachService)(
      prisma as unknown as PrismaService,
      access as unknown as CommunityAccessService,
      packages as unknown as CommunityCohortWriteRepository,
    );
    // The create route, on the same doubles, for the bodies it answers.
    create = new CommunityCohortWriteService(
      access as unknown as CommunityAccessService,
      {
        ...packages,
        nameTakenInWorkspace: jest.fn(async () => false),
        create: jest.fn(),
      } as unknown as CommunityCohortWriteRepository,
      safetyWithBlocks(),
    );
  });
  afterEach(() => jest.useRealTimers());

  describe('who may ask', () => {
    it('the workspace coach gets the number, and only the number', async () => {
      const res = await reach.reach(coachA, WS_A, 'p1,p2');
      expect(res).toEqual({ client_count: 36 });
      expect(Object.keys(res)).toEqual(['client_count']);
    });

    it('an unknown workspace answers the 404 create answers, before anything else is read', async () => {
      const got = await denial(reach.reach(coachA, WS_GONE, 'p1'));
      expect(got).toEqual(await denial(create.create(coachA, WS_GONE, { name: 'Space' })));
      expect(got.status).toBe(404);
      expect(packages.coachPackageCount).not.toHaveBeenCalled();
      expect(prisma.user.count).not.toHaveBeenCalled();
    });

    it.each([
      ['another coach', coachB],
      ['a client', client],
      ['the platform owner who is not this coach (coach only, the row)', owner],
    ])('%s gets the 403 create gives another coach, and no count', async (_who, user) => {
      const got = await denial(reach.reach(user, WS_A, 'p1'));
      expect(got).toEqual(await denial(create.create(coachB, WS_A, { name: 'Space' })));
      expect(got.status).toBe(403);
      expect(packages.coachPackageCount).not.toHaveBeenCalled();
      expect(prisma.user.count).not.toHaveBeenCalled();
    });
  });

  describe('which packages', () => {
    const fifty = Array.from({ length: 50 }, (_, i) => `p${i + 1}`);
    it.each<[string, unknown]>([
      ['no package_ids', undefined],
      ['an empty value', ''],
      ['only commas', ' , ,'],
      ['an empty list', []],
      ["another coach's, archived, switched-off or unknown id", 'pY'],
      ['one live and one not', 'p1,pY'],
      ['51 ids', [...fifty, 'p51'].join(',')],
      ['a nested query object', { a: 'p1' }],
      ['a non-string in the list', ['p1', 5]],
    ])(
      "%s: the 400 create answers for a package space with another coach's package, and no count",
      async (_case, raw) => {
        const got = await denial(reach.reach(coachA, WS_A, raw));
        expect(got).toEqual(
          await denial(
            create.create(coachA, WS_A, {
              name: 'Space',
              visibility: 'package',
              package_ids: ['pY'],
            }),
          ),
        );
        expect(got.status).toBe(400);
        expect(prisma.user.count).not.toHaveBeenCalled();
      },
    );

    it.each<[string, unknown, string[]]>([
      ['comma list', 'p1,p2', ['p1', 'p2']],
      ['spaces around ids', ' p1 , p2 ', ['p1', 'p2']],
      ['repeated keys', ['p1', 'p2,p3'], ['p1', 'p2', 'p3']],
      ['a repeat counts once', 'p1,p1,p2', ['p1', 'p2']],
      ['fifty ids', fifty.join(','), fifty],
    ])("%s: checks exactly %p as the coach's live packages", async (_case, raw, ids) => {
      await expect(reach.reach(coachA, WS_A, raw)).resolves.toEqual({ client_count: 36 });
      expect(packages.coachPackageCount).toHaveBeenCalledWith(coachA.id, ids);
    });
  });

  describe('the count', () => {
    it("one user count: the coach's clients, no live ban in this workspace, a live purchase of a picked package", async () => {
      await reach.reach(coachA, WS_A, 'p2,p1');
      expect(prisma.user.count).toHaveBeenCalledTimes(1);
      expect(prisma.user.count).toHaveBeenCalledWith({
        where: {
          coach_id: coachA.id,
          community_workspace_bans: { none: { workspace_id: WS_A, lifted_at: null } },
          purchases_as_client: {
            some: {
              coach_user_id: coachA.id,
              package_id: { in: ['p2', 'p1'] },
              ...liveAccessWhere(NOW),
            },
          },
        },
      });
    });

    it('zero is an answer', async () => {
      prisma.user.count.mockResolvedValueOnce(0);
      await expect(reach.reach(coachA, WS_A, 'p1')).resolves.toEqual({ client_count: 0 });
    });
  });

  describe('the route', () => {
    it('GET /community/workspaces/:workspaceId/package-reach, behind the community switch, for coaches', () => {
      const { CommunityPackageReachController } = built();
      const handler = CommunityPackageReachController.prototype.reach;
      expect(Reflect.getMetadata(PATH_METADATA, CommunityPackageReachController)).toBe('community');
      expect(Reflect.getMetadata(PATH_METADATA, handler)).toBe(
        'workspaces/:workspaceId/package-reach',
      );
      expect(Reflect.getMetadata(METHOD_METADATA, handler)).toBe(RequestMethod.GET);
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        JwtAuthGuard,
        RolesGuard,
        CommunityFeatureFlagGuard,
      ]);
      expect(Reflect.getMetadata(ROLES_KEY, handler)).toEqual(['coach', 'owner']);
    });

    it('hands the signed-in person, the workspace and the raw package_ids to the service', async () => {
      const service = { reach: jest.fn(async () => ({ client_count: 2 })) };
      const controller = new (built().CommunityPackageReachController)(service);
      await expect(controller.reach({ user: coachA }, WS_A, 'p1,p2')).resolves.toEqual({
        client_count: 2,
      });
      expect(service.reach).toHaveBeenCalledWith(coachA, WS_A, 'p1,p2');
    });

    it('a workspace id that is not a uuid never reaches the service', async () => {
      const service = { reach: jest.fn() };
      const controller = new (built().CommunityPackageReachController)(service);
      await expect(controller.reach({ user: coachA }, 'not-a-uuid', 'p1')).rejects.toThrow();
      expect(service.reach).not.toHaveBeenCalled();
    });

    it('the community module serves it', () => {
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { CommunityModule } = require('../../../src/community/community.module');
      const { CommunityPackageReachController, CommunityPackageReachService } = built();
      expect(Reflect.getMetadata('controllers', CommunityModule)).toContain(
        CommunityPackageReachController,
      );
      expect(Reflect.getMetadata('providers', CommunityModule)).toContain(
        CommunityPackageReachService,
      );
    });
  });
});
