/**
 * FIX-1285-1 (OPERATOR RULING 7453251120 item 6, LS-1285 B1 path (a)): in v1 a space is public from creation only.
 * A clients or package space needs no membership row, so switching one to public would put its posts, which name
 * the coach's clients in full, behind a link anyone can open. PATCH /community/cohorts/:cohortId with visibility
 * 'public' on a space not stored 'public' answers 409 community.space.public_on_create_only before any write; an
 * already public space and POST 'public' are unchanged.
 */
import { HttpException } from '@nestjs/common';
import { safetyWithBlocks } from '../safety/safety-test-helpers';
import type { User } from '@prisma/client';
import type { CohortWithPackages } from '../../../src/community/cohorts/community-cohort-write.repository';
import { CommunityCohortWriteService } from '../../../src/community/cohorts/community-cohort-write.service';
import type {
  SpaceVisibility,
  UpdateCohortDto,
} from '../../../src/community/cohorts/community-cohort.dto';

const WS = '11111111-1111-1111-1111-111111111111';
const SPACE = '33333333-3333-3333-3333-333333333333';
const coach = { id: 'coach-a', role: 'coach' } as unknown as User;

function space(visibility: SpaceVisibility): CohortWithPackages {
  const now = new Date('2026-01-01T00:00:00.000Z');
  return {
    id: SPACE,
    workspace_id: WS,
    name: 'Everyone',
    description: null,
    status: 'active',
    starts_at: null,
    ends_at: null,
    capacity: null,
    sort_order: 0,
    kind: 'chat',
    posting_policy: 'all',
    visibility,
    parent_id: null,
    packages: visibility === 'package' ? [{ package_id: 'own-1' }] : [],
    created_at: now,
    updated_at: now,
    archived_at: null,
    is_default_space: false,
    replies_enabled: true,
  } as CohortWithPackages;
}

function setup(stored: SpaceVisibility) {
  const access = {
    findWorkspace: jest.fn(async () => ({ id: WS, coach_id: coach.id })),
    findCohort: jest.fn(),
    isWorkspaceCoach: jest.fn(async () => true),
    canAccessCohort: jest.fn(async () => true),
  };
  const repo = {
    create: jest.fn(async (i: { access: { visibility: SpaceVisibility } }) =>
      space(i.access.visibility),
    ),
    findById: jest.fn(async () => space(stored)),
    nameTakenInWorkspace: jest.fn(async () => false),
    update: jest.fn(async (_id: string, i: { access?: { visibility: SpaceVisibility } }) =>
      space(i.access?.visibility ?? stored),
    ),
    archive: jest.fn(),
    coachPackageCount: jest.fn(async (_c: string, ids: string[]) => ids.length),
  };
  return {
    repo,
    service: new CommunityCohortWriteService(access as never, repo as never, safetyWithBlocks()),
  };
}

async function outcome(p: Promise<unknown>): Promise<{ status: number; body: unknown }> {
  try {
    await p;
    return { status: 200, body: null };
  } catch (e) {
    if (e instanceof HttpException) return { status: e.getStatus(), body: e.getResponse() };
    throw e;
  }
}

const REFUSED = { error: 'conflict', code: 'community.space.public_on_create_only' };

describe('FIX-1285-1: a space is public from creation only (PATCH to public answers 409)', () => {
  const CASES: Array<[SpaceVisibility, UpdateCohortDto, number]> = [
    ['clients', { visibility: 'public' }, 409],
    ['package', { visibility: 'public' }, 409],
    ['members', { visibility: 'public' }, 409],
    ['clients', { visibility: 'public', name: 'Open to all' }, 409],
    ['public', { visibility: 'public' }, 200],
    ['public', { name: 'Renamed' }, 200],
    ['clients', { visibility: 'members' }, 200],
  ];
  it.each(CASES)('PATCH a %s space with %j -> %i', async (stored, body, status) => {
    const { repo, service } = setup(stored);
    const got = await outcome(service.update(coach, SPACE, body));
    expect(got.status).toBe(status);
    if (status === 409) {
      expect(got.body).toEqual(REFUSED);
      expect(repo.update).not.toHaveBeenCalled();
    } else {
      expect(repo.update).toHaveBeenCalledTimes(1);
    }
  });

  it('POST with visibility public still makes a public space', async () => {
    const { repo, service } = setup('members');
    const made = await service.create(coach, WS, { name: 'Open door', visibility: 'public' });
    expect(made.cohort.visibility).toBe('public');
    expect(repo.create).toHaveBeenCalledWith(
      expect.objectContaining({ access: { visibility: 'public', packageIds: [] } }),
    );
  });
});
