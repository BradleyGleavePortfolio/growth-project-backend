/**
 * B-TEST LO-COMMUNITY-PUBLIC-SPACES-BE-1 B1 (growth-project-backend#1271).
 *
 * CONTRACT 7359887564, route 3 (POST /community/spaces/:token/join): "Who: a signed-in client (role student) ...
 * Coach and owner accounts get 403 from the role gate." The default the lane took says the same: coach accounts do
 * not join other coaches' public spaces in v1.
 *
 * The route carries @Roles('student'), but RolesGuard's hierarchy lets a coach through any route that allows
 * student (roleSatisfies: "Coach inherits student permissions") and lets the owner through every route ("Owner is
 * a total bypass"), and CommunityPublicInvitesService.join() never looks at user.role. So a coach or owner account
 * gets 200 and an active 'student' membership row plus a join row: a coach who taps his own link to try it is
 * counted in "{n} people joined from this link", and a coach who joins another coach's space gets a row in a
 * space his own list never shows (findCohortsForUser lists a coach only his own workspaces' spaces).
 *
 * This runs the route the way Nest does (RolesGuard on the real handler metadata, then the controller and the
 * real service) against a recorded transaction, so it needs no database. Red at the head: the coach and owner
 * cases pass the gate and write both rows. Green once a coach or owner is refused with 403 before any write,
 * wherever the check lives (the role gate or the service).
 */
import 'reflect-metadata';
import { ForbiddenException, type ExecutionContext } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import type { User } from '@prisma/client';
import { RolesGuard } from '../../../src/auth/roles.guard';
import { CommunityPublicInvitesController } from '../../../src/community/public-spaces/community-public-invites.controller';
import {
  CommunityPublicInvitesService,
  mintInviteToken,
} from '../../../src/community/public-spaces/community-public-invites.service';

const SPACE = {
  id: '11111111-1111-4111-8111-111111111111',
  workspace_id: '22222222-2222-4222-8222-222222222222',
};

type Outcome = { ok: unknown } | { error: unknown };

/** One call of POST /community/spaces/:token/join by an account of `role`, through the role gate. */
async function joinAs(role: 'student' | 'coach' | 'owner') {
  const writes: string[] = [];
  const sql = (strings: TemplateStringsArray) => strings.join('?');
  const tx = {
    $queryRaw: jest.fn(async (strings: TemplateStringsArray) => {
      const text = sql(strings);
      if (text.includes('FROM "community_space_invites"')) return [SPACE];
      if (text.includes('INSERT INTO "community_memberships"')) {
        writes.push('community_memberships');
        return [{ joined_at: new Date('2026-12-03T03:00:00.000Z') }];
      }
      return [];
    }),
    $executeRaw: jest.fn(async (strings: TemplateStringsArray) => {
      if (sql(strings).includes('INSERT INTO "community_space_invite_joins"')) {
        writes.push('community_space_invite_joins');
      }
      return 1;
    }),
    communityWorkspaceBan: { findFirst: jest.fn(async () => null) },
    communityMembership: { findUniqueOrThrow: jest.fn() },
    communitySpaceRead: { findUnique: jest.fn(async () => null) },
  };
  const prisma = { $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)) };
  const leaveMute = { join: jest.fn(async () => undefined) };
  const controller = new CommunityPublicInvitesController(
    new CommunityPublicInvitesService(prisma as never, {} as never, leaveMute as never),
  );

  const req = { user: { id: `${role}-account`, role } as unknown as User };
  const ctx = {
    getHandler: () => CommunityPublicInvitesController.prototype.join,
    getClass: () => CommunityPublicInvitesController,
    switchToHttp: () => ({ getRequest: () => req }),
  } as unknown as ExecutionContext;

  const outcome: Outcome = await (async () => {
    new RolesGuard(new Reflector()).canActivate(ctx);
    return controller.join(req as never, mintInviteToken());
  })().then(
    (ok) => ({ ok }),
    (error: unknown) => ({ error }),
  );
  return { outcome, writes, leaveMute };
}

describe('B-TEST LO-COMMUNITY-PUBLIC-SPACES-BE-1 B1: the join route refuses coach and owner accounts', () => {
  it('control: a client account (role student) passes the gate and joins', async () => {
    const r = await joinAs('student');
    expect(r.outcome).toEqual({
      ok: expect.objectContaining({ cohort_id: SPACE.id, joined_now: true }),
    });
    expect(r.writes).toEqual(['community_memberships', 'community_space_invite_joins']);
  });

  it.each(['coach', 'owner'] as const)(
    'a %s account gets 403 and no membership or join row is written (CONTRACT route 3)',
    async (role) => {
      const r = await joinAs(role);
      expect(r.outcome).toEqual({ error: expect.any(ForbiddenException) });
      expect(r.writes).toEqual([]);
      expect(r.leaveMute.join).not.toHaveBeenCalled();
    },
  );
});
