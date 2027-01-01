/**
 * Unit tests for CommunityCohortMembersService (v1-6 coach cohort admin).
 *
 * Mocks CommunityAccessService + CommunityCohortMembersRepository (no DB).
 * Covers: coach-vs-member roster views (sanitization), idempotent assign,
 * email/user_id XOR, OWNER-coach removal protection, cross-cohort 403, and the
 * non-member 404 (non-leak) on read.
 */
import {
  BadRequestException,
  ForbiddenException,
  HttpException,
  NotFoundException,
} from '@nestjs/common';
import type { User } from '@prisma/client';
import { CommunityCohortMembersService } from '../../../src/community/cohorts/community-cohort-members.service';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import { withPictures } from '../../utils/pictures-stub';
import type { MembershipWithUser } from '../../../src/community/cohorts/community-cohort-members.repository';
import type { AssignMemberDto } from '../../../src/community/cohorts/community-cohort-members.dto';

const WS_A = '11111111-1111-1111-1111-111111111111';
const WS_B = '22222222-2222-2222-2222-222222222222';
const COHORT_A = '33333333-3333-3333-3333-333333333333';

const coachA = { id: 'cccccccc-0000-0000-0000-00000000000a', role: 'coach' } as unknown as User;
const coachB = { id: 'cccccccc-0000-0000-0000-00000000000b', role: 'coach' } as unknown as User;
const student = { id: 'aaaaaaaa-0000-0000-0000-000000000001', role: 'student' } as unknown as User;

function membership(over: Partial<MembershipWithUser> = {}): MembershipWithUser {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: 'dddddddd-0000-0000-0000-000000000001',
    workspace_id: WS_A,
    cohort_id: COHORT_A,
    user_id: 'aaaaaaaa-0000-0000-0000-000000000001',
    role: 'student',
    status: 'active',
    dm_enabled: null,
    notify_level: 'digest',
    joined_at: now,
    last_read_message_at: null,
    created_at: now,
    updated_at: now,
    removed_at: null,
    user: {
      id: 'aaaaaaaa-0000-0000-0000-000000000001',
      name: 'Jane Client',
      email: 'jane@example.com',
    },
    ...over,
  } as MembershipWithUser;
}

async function denial(p: Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    await p;
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
  throw new Error('expected the call to be denied');
}

describe('CommunityCohortMembersService', () => {
  let access: {
    findCohort: jest.Mock;
    findWorkspace: jest.Mock;
    isWorkspaceCoach: jest.Mock;
    canAccessCohort: jest.Mock;
    peopleInSpace: jest.Mock;
    fullNamesFor: jest.Mock;
  };
  let repo: {
    people: jest.Mock;
    packageAccess: jest.Mock;
    findMembership: jest.Mock;
    findUserByEmail: jest.Mock;
    findUserById: jest.Mock;
    upsertMembership: jest.Mock;
    liftWorkspaceBan: jest.Mock;
    removeMembership: jest.Mock;
  };
  let service: CommunityCohortMembersService;

  beforeEach(() => {
    access = {
      findCohort: jest.fn(),
      findWorkspace: jest.fn().mockResolvedValue({ id: WS_A, coach_id: coachA.id }),
      isWorkspaceCoach: jest.fn(),
      canAccessCohort: jest.fn(),
      peopleInSpace: jest.fn(async (_cohortId: string, rows: unknown[]) => rows),
      fullNamesFor: jest.fn().mockResolvedValue(() => false),
    };
    repo = {
      people: jest.fn(),
      packageAccess: jest.fn(),
      findMembership: jest.fn(),
      findUserByEmail: jest.fn(),
      findUserById: jest.fn(),
      upsertMembership: jest.fn(),
      liftWorkspaceBan: jest.fn().mockResolvedValue(false),
      removeMembership: jest.fn(),
    };
    service = new CommunityCohortMembersService(access as never, repo as never, safetyWithBlocks());
  });

  describe('list (roster)', () => {
    // C6-BVIS: the roster is everyone the rule lets in; a client of a clients space has no row.
    const jane = {
      id: 'aaaaaaaa-0000-0000-0000-000000000001',
      name: 'Jane Client',
      email: 'jane@example.com',
      row: membership(),
    };
    const sam = {
      id: 'aaaaaaaa-0000-0000-0000-000000000002',
      name: 'Sam Client',
      email: 'sam@example.com',
      row: null,
    };
    const space = (visibility = 'clients') => ({ id: COHORT_A, workspace_id: WS_A, visibility });

    it('gives a coach every person the rule lets in, row or not', async () => {
      access.findCohort.mockResolvedValue(space());
      access.isWorkspaceCoach.mockResolvedValue(true);
      repo.people.mockResolvedValue([jane, sam]);

      const res = await service.list(coachA, COHORT_A, {} as never);
      expect(res.members.map((m) => [m.id, m.status, m.email, m.role, m.access?.reason])).toEqual([
        [jane.row.id, 'active', 'jane@example.com', 'student', 'client'],
        [null, 'active', 'sam@example.com', 'student', 'client'],
      ]);
    });

    it('k04: names the package and its end for a client of a package space; the coach is the coach', async () => {
      const coach = { id: coachA.id, name: 'Coach A', email: 'a@example.com', row: null };
      access.findCohort.mockResolvedValue(space('package'));
      access.isWorkspaceCoach.mockResolvedValue(true);
      repo.people.mockResolvedValue([sam, coach]);
      repo.packageAccess.mockResolvedValue(
        new Map([[sam.id, { package_id: 'pkg-1', until: new Date('2026-12-09T00:00:00.000Z') }]]),
      );

      const res = await service.list(coachA, COHORT_A, {});
      expect(res.members.map((m) => [m.role, m.access])).toEqual([
        ['student', { reason: 'package', package_id: 'pkg-1', until: '2026-12-09T00:00:00.000Z' }],
        ['coach', { reason: 'coach', package_id: null, until: null }],
      ]);
      expect(repo.packageAccess).toHaveBeenCalledWith(COHORT_A, coachA.id, [sam.id, coachA.id]);
    });

    it('PROFILE-PICTURE-BE: each person has their picture or null, for a member as for the coach', async () => {
      const face = 'https://s.test/sam';
      const { service: shown, linksFor } = withPictures(service, { [sam.id]: face });
      access.findCohort.mockResolvedValue(space());
      access.canAccessCohort.mockResolvedValue(true);
      repo.people.mockResolvedValue([jane, sam]);
      for (const [viewer, isCoach] of [
        [student, false],
        [coachA, true],
      ] as const) {
        access.isWorkspaceCoach.mockResolvedValue(isCoach);
        const res = await shown.list(viewer, COHORT_A, {});
        expect(res.members.map((m) => m.avatar_url)).toEqual([null, face]);
        expect(linksFor).toHaveBeenLastCalledWith(viewer.id, [jane.id, sam.id], true);
      }
    });

    // The one rule (fullNamesFor) names each person on the roster, whatever the kind of space.
    it.each(['clients', 'package', 'members', 'public'])(
      'sanitizes the roster for a non-coach the rule lets in (no PII/status): %s space',
      async (visibility) => {
        access.findCohort.mockResolvedValue(space(visibility));
        access.isWorkspaceCoach.mockResolvedValue(false);
        access.canAccessCohort.mockResolvedValue(true);
        access.fullNamesFor.mockResolvedValue(
          (s: string, p: string) => s === COHORT_A && p === sam.id,
        );
        repo.people.mockResolvedValue([jane, sam]);

        const res = await service.list(student, COHORT_A, {} as never);
        const rest = { status: null, email: null, joined_at: null, access: null };
        expect(res.members).toEqual([
          expect.objectContaining({ display_name: 'Jane', ...rest }),
          expect.objectContaining({ display_name: 'Sam Client', ...rest }),
        ]);
        expect(access.fullNamesFor).toHaveBeenCalledWith(student.id, WS_A, [
          [COHORT_A, jane.id],
          [COHORT_A, sam.id],
        ]);
      },
    );

    it('404s a reader the rule keeps out (non-leak)', async () => {
      access.findCohort.mockResolvedValue(space());
      access.isWorkspaceCoach.mockResolvedValue(false);
      access.canAccessCohort.mockResolvedValue(false);
      await expect(service.list(student, COHORT_A, {})).rejects.toBeInstanceOf(NotFoundException);
      expect(repo.people).not.toHaveBeenCalled();
    });

    it('404s an unknown cohort', async () => {
      access.findCohort.mockResolvedValue(null);
      await expect(service.list(coachA, COHORT_A, {} as never)).rejects.toBeInstanceOf(
        NotFoundException,
      );
    });

    it('pages by person: a full page gives a cursor that starts after its last person', async () => {
      access.findCohort.mockResolvedValue(space());
      access.isWorkspaceCoach.mockResolvedValue(true);
      repo.people.mockResolvedValue([jane, sam]);
      const first = await service.list(coachA, COHORT_A, { limit: '1' });
      expect(first.members.map((m) => m.user_id)).toEqual([jane.id]);
      const next = await service.list(coachA, COHORT_A, {
        limit: '1',
        cursor: first.next_cursor ?? undefined,
      });
      expect(next.members.map((m) => m.user_id)).toEqual([sam.id]);
    });
  });

  describe('assign', () => {
    beforeEach(() => {
      access.findCohort.mockResolvedValue({ id: COHORT_A, workspace_id: WS_A });
      access.isWorkspaceCoach.mockResolvedValue(true);
    });

    it('assigns a known user_id as an active student (idempotent upsert)', async () => {
      repo.findUserById.mockResolvedValue({
        id: 'aaaaaaaa-0000-0000-0000-000000000001',
        name: 'Jane Client',
        email: 'jane@example.com',
      });
      repo.upsertMembership.mockResolvedValue(membership());
      const res = await service.assign(coachA, COHORT_A, {
        user_id: 'aaaaaaaa-0000-0000-0000-000000000001',
        role: 'student',
      } as never);
      expect(res.member.user_id).toBe('aaaaaaaa-0000-0000-0000-000000000001');
      expect(repo.upsertMembership).toHaveBeenCalledWith(
        expect.objectContaining({ status: 'active', role: 'student' }),
      );
    });

    it('maps co_coach to the assistant Prisma role', async () => {
      repo.findUserById.mockResolvedValue({
        id: 'eeeeeeee-0000-0000-0000-0000000000f2',
        name: 'Asst',
        email: 'a@x.com',
      });
      repo.upsertMembership.mockResolvedValue(
        membership({ role: 'assistant', user_id: 'eeeeeeee-0000-0000-0000-0000000000f2' }),
      );
      const res = await service.assign(coachA, COHORT_A, {
        user_id: 'eeeeeeee-0000-0000-0000-0000000000f2',
        role: 'co_coach',
      } as never);
      expect(repo.upsertMembership).toHaveBeenCalledWith(
        expect.objectContaining({ role: 'assistant' }),
      );
      expect(res.member.role).toBe('co_coach');
    });

    it('adds a person by email as active at once, the same act as by id (no accept step exists)', async () => {
      repo.findUserByEmail.mockResolvedValue({
        id: 'aaaaaaaa-0000-0000-0000-000000000001',
        name: 'Jane Client',
        email: 'jane@example.com',
      });
      repo.upsertMembership.mockResolvedValue(membership());
      const res = await service.assign(coachA, COHORT_A, {
        email: 'jane@example.com',
        role: 'student',
      } as never);
      expect(repo.upsertMembership).toHaveBeenCalledWith(
        expect.objectContaining({
          userId: 'aaaaaaaa-0000-0000-0000-000000000001',
          status: 'active',
          joinedAt: expect.any(Date),
        }),
      );
      expect(repo.upsertMembership).not.toHaveBeenCalledWith(
        expect.objectContaining({ status: 'invited' }),
      );
      expect(repo.liftWorkspaceBan).toHaveBeenCalledWith(
        WS_A,
        'aaaaaaaa-0000-0000-0000-000000000001',
        coachA.id,
      );
      expect(res.member.status).toBe('active');
    });

    it('400s when neither user_id nor email is supplied', async () => {
      await expect(
        service.assign(coachA, COHORT_A, { role: 'student' } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('400s when BOTH user_id and email are supplied (XOR)', async () => {
      await expect(
        service.assign(coachA, COHORT_A, {
          user_id: 'aaaaaaaa-0000-0000-0000-000000000001',
          email: 'jane@example.com',
          role: 'student',
        } as never),
      ).rejects.toBeInstanceOf(BadRequestException);
    });

    it('404s when the email maps to no platform user', async () => {
      repo.findUserByEmail.mockResolvedValue(null);
      await expect(
        service.assign(coachA, COHORT_A, {
          email: 'ghost@example.com',
          role: 'student',
        } as never),
      ).rejects.toBeInstanceOf(NotFoundException);
    });

    describe('target authorization (B-AUTHZ-1)', () => {
      const OWN_CLIENT = 'aaaaaaaa-0000-0000-0000-000000000001';
      const FOREIGN_CLIENT = 'bbbbbbbb-0000-0000-0000-0000000000f1';
      const users = [
        { id: OWN_CLIENT, name: 'Jane Client', email: 'jane@example.com', coachId: coachA.id },
        {
          id: FOREIGN_CLIENT,
          name: 'Other Coach Client',
          email: 'other@example.com',
          coachId: coachB.id,
        },
      ];
      // Emulates the repository's scoped lookup: with a scope only the
      // workspace coach's own clients resolve; without one, anybody does.
      const scopedLookup =
        (key: 'id' | 'email') =>
        async (value: string, scope?: { workspaceId: string; coachId: string } | null) => {
          const u = users.find((x) => x[key] === value);
          if (!u || (scope && u.coachId !== scope.coachId)) return null;
          return { id: u.id, name: u.name, email: u.email };
        };

      beforeEach(() => {
        repo.findUserById.mockImplementation(scopedLookup('id'));
        repo.findUserByEmail.mockImplementation(scopedLookup('email'));
      });

      it("refuses another coach's client by user_id: coded 404, no data, no membership or ban change", async () => {
        const err = await service
          .assign(coachA, COHORT_A, { user_id: FOREIGN_CLIENT, role: 'student' })
          .then(
            () => null,
            (e: unknown) => e,
          );
        expect(err).toBeInstanceOf(NotFoundException);
        expect(err instanceof NotFoundException ? err.getResponse() : null).toEqual({
          error: 'not_found',
          code: 'community.cohort.user_not_found',
        });
        expect(
          JSON.stringify(err instanceof NotFoundException ? err.getResponse() : {}),
        ).not.toContain('other@example.com');
        expect(repo.findUserById).toHaveBeenCalledWith(FOREIGN_CLIENT, {
          workspaceId: WS_A,
          coachId: coachA.id,
        });
        expect(repo.liftWorkspaceBan).not.toHaveBeenCalled();
        expect(repo.upsertMembership).not.toHaveBeenCalled();
      });

      it("refuses another coach's client by email the same way", async () => {
        await expect(
          service.assign(coachA, COHORT_A, { email: 'other@example.com', role: 'student' }),
        ).rejects.toMatchObject({
          response: { code: 'community.cohort.user_not_found' },
        });
        expect(repo.findUserByEmail).toHaveBeenCalledWith('other@example.com', {
          workspaceId: WS_A,
          coachId: coachA.id,
        });
        expect(repo.liftWorkspaceBan).not.toHaveBeenCalled();
        expect(repo.upsertMembership).not.toHaveBeenCalled();
      });

      it("still assigns the coach's own client", async () => {
        repo.upsertMembership.mockResolvedValue(membership());
        const res = await service.assign(coachA, COHORT_A, {
          user_id: OWN_CLIENT,
          role: 'student',
        });
        expect(res.member.user_id).toBe(OWN_CLIENT);
        expect(repo.upsertMembership).toHaveBeenCalledWith(
          expect.objectContaining({ userId: OWN_CLIENT, status: 'active' }),
        );
      });

      it('lets the platform owner override the roster scope', async () => {
        const platformOwner: User = { ...coachA, role: 'owner' };
        repo.upsertMembership.mockResolvedValue(membership({ user_id: FOREIGN_CLIENT }));
        await service.assign(platformOwner, COHORT_A, { user_id: FOREIGN_CLIENT, role: 'student' });
        expect(repo.findUserById).toHaveBeenCalledWith(FOREIGN_CLIENT, null);
        expect(repo.upsertMembership).toHaveBeenCalledWith(
          expect.objectContaining({ userId: FOREIGN_CLIENT }),
        );
      });
    });

    const body: AssignMemberDto = {
      user_id: 'aaaaaaaa-0000-0000-0000-000000000001',
      role: 'student',
    };

    it('SPACE-404-CLASS: no such space, another coach, a removed co-coach: the same 404 status and body', async () => {
      access.findCohort.mockResolvedValue(null);
      const absent = await denial(service.assign(coachB, COHORT_A, body));
      expect(absent).toEqual({
        status: 404,
        body: { error: 'not_found', code: 'community.cohort.not_found' },
      });
      access.findCohort.mockResolvedValue({ id: COHORT_A, workspace_id: WS_B });
      access.isWorkspaceCoach.mockResolvedValue(false);
      access.canAccessCohort.mockResolvedValue(false);
      expect(await denial(service.assign(coachB, COHORT_A, body))).toEqual(absent);
      expect(repo.upsertMembership).not.toHaveBeenCalled();
    });

    it('SPACE-404-CLASS: a coach who can read the space but not manage it keeps the 403', async () => {
      access.findCohort.mockResolvedValue({ id: COHORT_A, workspace_id: WS_B });
      access.isWorkspaceCoach.mockResolvedValue(false);
      access.canAccessCohort.mockResolvedValue(true);
      expect(await denial(service.assign(coachB, COHORT_A, body))).toEqual({
        status: 403,
        body: { error: 'forbidden', code: 'community.cohort.not_coach' },
      });
      expect(repo.upsertMembership).not.toHaveBeenCalled();
    });
  });

  describe('remove', () => {
    beforeEach(() => {
      access.findCohort.mockResolvedValue({ id: COHORT_A, workspace_id: WS_A });
      access.isWorkspaceCoach.mockResolvedValue(true);
    });

    it('soft-removes a student member', async () => {
      repo.findMembership.mockResolvedValue(membership());
      repo.removeMembership.mockResolvedValue(
        membership({ status: 'removed', removed_at: new Date() }),
      );
      const res = await service.remove(coachA, COHORT_A, 'aaaaaaaa-0000-0000-0000-000000000001');
      expect(res.member.status).toBe('removed');
      expect(repo.removeMembership).toHaveBeenCalledWith(
        COHORT_A,
        'aaaaaaaa-0000-0000-0000-000000000001',
      );
      expect(repo.upsertMembership).not.toHaveBeenCalled(); // removing never writes a row back
    });

    it('403s removing the owning coach role (protect owner)', async () => {
      repo.findMembership.mockResolvedValue(
        membership({ role: 'coach', user_id: 'cccccccc-0000-0000-0000-00000000000a' }),
      );
      await expect(
        service.remove(coachA, COHORT_A, 'cccccccc-0000-0000-0000-00000000000a'),
      ).rejects.toBeInstanceOf(ForbiddenException);
      expect(repo.removeMembership).not.toHaveBeenCalled();
    });

    it('is idempotent when the member is already removed', async () => {
      repo.findMembership.mockResolvedValue(membership({ status: 'removed' }));
      const res = await service.remove(coachA, COHORT_A, 'aaaaaaaa-0000-0000-0000-000000000001');
      expect(res.member.status).toBe('removed');
      expect(repo.removeMembership).not.toHaveBeenCalled();
    });

    it('404s an unknown membership and writes nothing (no row is created to hold the removal)', async () => {
      repo.findMembership.mockResolvedValue(null);
      await expect(service.remove(coachA, COHORT_A, 'nobody')).rejects.toBeInstanceOf(
        NotFoundException,
      );
      expect(repo.upsertMembership).not.toHaveBeenCalled();
      expect(repo.removeMembership).not.toHaveBeenCalled();
    });

    const who = 'aaaaaaaa-0000-0000-0000-000000000001';

    it('SPACE-404-CLASS: no such space, another coach, a removed co-coach: the same 404 status and body', async () => {
      access.findCohort.mockResolvedValue(null);
      const absent = await denial(service.remove(coachB, COHORT_A, who));
      expect(absent).toEqual({
        status: 404,
        body: { error: 'not_found', code: 'community.cohort.not_found' },
      });
      access.findCohort.mockResolvedValue({ id: COHORT_A, workspace_id: WS_B });
      access.isWorkspaceCoach.mockResolvedValue(false);
      access.canAccessCohort.mockResolvedValue(false);
      expect(await denial(service.remove(coachB, COHORT_A, who))).toEqual(absent);
      expect(repo.removeMembership).not.toHaveBeenCalled();
    });

    it('SPACE-404-CLASS: a coach who can read the space but not manage it keeps the 403', async () => {
      access.findCohort.mockResolvedValue({ id: COHORT_A, workspace_id: WS_B });
      access.isWorkspaceCoach.mockResolvedValue(false);
      access.canAccessCohort.mockResolvedValue(true);
      await expect(service.remove(coachB, COHORT_A, who)).rejects.toBeInstanceOf(
        ForbiddenException,
      );
      expect(repo.removeMembership).not.toHaveBeenCalled();
    });
  });
});
