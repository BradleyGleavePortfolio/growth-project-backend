/**
 * S-MWB Programs — ProgramLibraryService + ProgramLibraryFeatureGuard.
 * Unit level with jest mocks: access rules, typed error codes, bulk-assign
 * per-client results (assigned / already_assigned / failed), idempotent
 * replay, and the package guards on archive / clear-day.
 */
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import {
  ProgramLibraryService,
  startDateToInstant,
} from '../../src/workout-builder/ls1448-b15.program-library.service';
import { ProgramLibraryFeatureGuard } from '../../src/workout-builder/program-library.controller';

/** Test seam: hand a hand-rolled fake to a constructor/method param of type T. */
function fake<T>(value: unknown): T {
  return value as T;
}

const COACH = { id: 'coach-1', role: 'coach', coach_id: null };
const MASTER = {
  id: 'master-1',
  coach_id: 'coach-1',
  owner_user_id: 'coach-1',
  visibility: 'owner_only',
  name: 'Intro package',
  description: null,
  goal_tag: 'intro',
  weeks: 4,
  days_per_week: 3,
  is_template: true,
  is_regime: false,
  regime_display_name: null,
  version: 3,
  archived_at: null as Date | null,
  updated_at: new Date('2026-10-01T00:00:00Z'),
};

// Loosely typed async mock: tests override return values per case.
function mk(value: unknown): jest.Mock<Promise<unknown>, unknown[]> {
  return jest.fn<Promise<unknown>, unknown[]>(async () => value);
}

function makePrisma(over: Record<string, unknown> = {}) {
  const tx = {
    $executeRaw: mk(1),
    $queryRaw: mk([{ id: 'master-1' }]),
    workoutProgram: {
      findFirst: mk({ ...MASTER }),
      findUnique: mk(null),
      findUniqueOrThrow: mk({ ...MASTER }),
      update: mk({}),
      updateMany: mk({ count: 1 }),
      findMany: mk([]),
    },
    workoutPlan: {
      count: mk(2),
      findFirst: mk(null),
      findMany: mk([]),
      update: mk({}),
      create: mk({}),
    },
    workoutPlanExercise: { createMany: mk({ count: 0 }) },
    workoutPlanRevision: { create: mk({}) },
    workoutProgramRevision: { findFirst: mk({ revision_index: 4 }), create: mk({}) },
    coachPackageContent: { count: mk(0), findMany: mk([]) },
    clinicProgramSet: { findMany: mk([]) },
    clientWorkoutAssignment: { deleteMany: mk({ count: 0 }), count: mk(0) },
  };
  const prisma = {
    user: { findUnique: mk(COACH), findMany: mk([]) },
    workoutProgram: {
      findFirst: mk({ ...MASTER }),
      findUniqueOrThrow: mk({ ...MASTER }),
      findMany: mk([]),
      updateMany: mk({ count: 1 }),
    },
    workoutPlan: {
      count: mk(2),
      groupBy: mk([]),
      findMany: mk([]),
    },
    coachPackageContent: { groupBy: mk([]), findMany: mk([]) },
    $queryRaw: mk([]),
    $transaction: jest.fn(async (fn: (t: typeof tx) => unknown) => fn(tx)),
    ...over,
  };
  return { prisma, tx };
}

function makeService(
  prisma: unknown,
  opts: {
    access?: (clientId: string) => void;
    deliver?: jest.Mock;
    headCoachId?: string | null;
    authorizedClientIds?: string[];
  } = {},
) {
  const access = async (_coach: string, clientId: string, _tx?: unknown) => opts.access?.(clientId);
  const workoutBuilder = {
    withIdempotency: jest.fn(async (_u: string, _r: string, _k: string, op: () => unknown) => op()),
    assertCanAccessClient: jest.fn(access),
    assertMayGiveTo: jest.fn(access),
  };
  const delivery = {
    deliverInTx:
      opts.deliver ??
      jest.fn(async (_tx: unknown, input: { clientId: string }) => ({
        program_id: `copy-${input.clientId}`,
        assignment_ids: ['a1', 'a2', 'a3'],
        first_assignment_id: 'a1',
        first_plan_id: 'p1',
        first_scheduled_for: '2026-10-05T12:00:00.000Z',
        last_scheduled_for: '2026-10-26T12:00:00.000Z',
        replayed: false,
      })),
  };
  const notifications = { createNotification: jest.fn(async () => null) };
  const subCoachScope = {
    getHeadCoachIdForSubCoach: jest.fn(async () => opts.headCoachId ?? null),
    getAuthorizedClientIds: jest.fn(async () => opts.authorizedClientIds ?? []),
  };
  const svc = new ProgramLibraryService(
    fake(prisma),
    fake(workoutBuilder),
    fake(delivery),
    fake(subCoachScope),
    fake(notifications),
  );
  return { svc, workoutBuilder, delivery, notifications, subCoachScope };
}

describe('startDateToInstant', () => {
  it('anchors a calendar date at 12:00 UTC', () => {
    expect(startDateToInstant('2026-10-05').toISOString()).toBe('2026-10-05T12:00:00.000Z');
  });
  it('rejects an impossible date with invalid_start_date', () => {
    expect(() => startDateToInstant('2026-02-30')).toThrow(
      expect.objectContaining({
        response: expect.objectContaining({ code: 'invalid_start_date' }),
      }),
    );
  });
});

describe('ProgramLibraryFeatureGuard', () => {
  const prev = process.env.FEATURE_MWB_TEMPLATES;
  afterEach(() => {
    if (prev === undefined) delete process.env.FEATURE_MWB_TEMPLATES;
    else process.env.FEATURE_MWB_TEMPLATES = prev;
  });
  it('404s with programs_unavailable while FEATURE_MWB_TEMPLATES is off', () => {
    delete process.env.FEATURE_MWB_TEMPLATES;
    expect(() => new ProgramLibraryFeatureGuard().canActivate()).toThrow(NotFoundException);
    try {
      new ProgramLibraryFeatureGuard().canActivate();
    } catch (e) {
      expect((e as NotFoundException).getResponse()).toMatchObject({
        code: 'programs_unavailable',
      });
    }
  });
  it('passes when the flag is exactly true', () => {
    process.env.FEATURE_MWB_TEMPLATES = 'true';
    expect(new ProgramLibraryFeatureGuard().canActivate()).toBe(true);
  });
});

describe('ProgramLibraryService access', () => {
  it('refuses a client-role caller with coach_role_required', async () => {
    const { prisma } = makePrisma();
    prisma.user.findUnique.mockResolvedValueOnce({ id: 'u', role: 'student', coach_id: 'coach-1' });
    const { svc } = makeService(prisma);
    await expect(svc.getProgram('u', 'master-1')).rejects.toMatchObject({
      response: { code: 'coach_role_required' },
    });
  });

  it('a program outside the readable set is program_not_found (never leaks existence)', async () => {
    const { prisma } = makePrisma();
    prisma.workoutProgram.findFirst.mockResolvedValueOnce(null);
    const { svc } = makeService(prisma);
    await expect(svc.getProgram('coach-1', 'other')).rejects.toMatchObject({
      response: { code: 'program_not_found' },
    });
    const where = fake<[{ where: Record<string, unknown> }]>(
      prisma.workoutProgram.findFirst.mock.calls[0],
    )[0].where;
    expect(where).toMatchObject({ id: 'other', coach_id: 'coach-1', is_template: true });
  });
});

describe('ProgramLibraryService edits', () => {
  it('updateProgram: stale expected_version is program_version_conflict', async () => {
    const { prisma } = makePrisma();
    const { svc } = makeService(prisma);
    await expect(
      svc.updateProgram('coach-1', 'master-1', { expected_version: 2, name: 'x' }, 'k'),
    ).rejects.toMatchObject({ response: { code: 'program_version_conflict' } });
  });

  it('updateProgram: shortening below a filled week is program_days_out_of_range', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutPlan.count.mockResolvedValueOnce(2);
    const { svc } = makeService(prisma);
    await expect(
      svc.updateProgram('coach-1', 'master-1', { expected_version: 3, weeks: 2 }, 'k'),
    ).rejects.toMatchObject({ response: { code: 'program_days_out_of_range' } });
  });

  it("updateProgram: a team member cannot edit someone else's program (program_read_only)", async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutProgram.findFirst.mockResolvedValueOnce({
      ...MASTER,
      owner_user_id: 'head-coach',
      visibility: 'tenant_shared',
    });
    const { svc } = makeService(prisma);
    await expect(
      svc.updateProgram('coach-1', 'master-1', { expected_version: 3 }, 'k'),
    ).rejects.toBeInstanceOf(ForbiddenException);
  });

  it('setDay: an occupied slot is program_day_filled', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutPlan.findFirst.mockResolvedValueOnce({ id: 'plan-x' });
    const { svc } = makeService(prisma);
    await expect(
      svc.setDay('coach-1', 'master-1', 0, 0, { source: 'blank' }, 'k'),
    ).rejects.toMatchObject({
      response: { code: 'program_day_filled' },
    });
  });

  it('setDay: a week outside the program is program_day_out_of_range', async () => {
    const { prisma } = makePrisma();
    const { svc } = makeService(prisma);
    await expect(
      svc.setDay('coach-1', 'master-1', 4, 0, { source: 'blank' }, 'k'),
    ).rejects.toMatchObject({
      response: { code: 'program_day_out_of_range' },
    });
  });

  it('setDay blank: writes the day plan (tenant coach_id, slot) + revision and bumps the program revision', async () => {
    const { prisma, tx } = makePrisma();
    const { svc } = makeService(prisma);
    await svc.setDay('coach-1', 'master-1', 1, 3, { source: 'blank', type: 'mobility' }, 'k');
    expect(tx.workoutPlan.create).toHaveBeenCalledWith({
      data: expect.objectContaining({
        coach_id: 'coach-1',
        program_id: 'master-1',
        week_index: 1,
        day_index: 3,
        is_template: true,
        type: 'mobility',
        name: 'Week 2, Day 4',
      }),
    });
    expect(tx.workoutPlanRevision.create).toHaveBeenCalled();
    expect(tx.workoutProgramRevision.create).toHaveBeenCalledWith({
      data: expect.objectContaining({ revision_index: 5, cause: 'manual_edit' }),
    });
    expect(tx.workoutProgram.update).toHaveBeenCalledWith(
      expect.objectContaining({ data: expect.objectContaining({ version: { increment: 1 } }) }),
    );
  });

  it('clearDay: the last workout of a program a package delivers cannot be cleared', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutPlan.findFirst.mockResolvedValueOnce({ id: 'plan-1' });
    tx.workoutPlan.count.mockResolvedValueOnce(1);
    tx.coachPackageContent.count.mockResolvedValueOnce(1);
    const { svc } = makeService(prisma);
    await expect(svc.clearDay('coach-1', 'master-1', 0, 0)).rejects.toMatchObject({
      response: { code: 'program_in_package_needs_a_day' },
    });
    expect(tx.workoutPlan.update).not.toHaveBeenCalled();
  });

  it('archiveProgram: refused while a live package delivers it, naming the package', async () => {
    const { prisma, tx } = makePrisma();
    tx.coachPackageContent.findMany.mockResolvedValueOnce([{ package: { name: 'Partner intro' } }]);
    const { svc } = makeService(prisma);
    await expect(svc.archiveProgram('coach-1', 'master-1')).rejects.toMatchObject({
      response: { code: 'program_in_package', message: expect.stringContaining('Partner intro') },
    });
    expect(tx.workoutProgram.updateMany).not.toHaveBeenCalled();
    expect(prisma.workoutProgram.updateMany).not.toHaveBeenCalled();
  });

  it('C-640-9 archiveProgram: takes the master row lock, then reads packages and archives in the SAME transaction', async () => {
    const { prisma, tx } = makePrisma();
    const order: string[] = [];
    tx.$queryRaw.mockImplementationOnce(async () => {
      order.push('lock');
      return [{ id: 'master-1' }];
    });
    tx.coachPackageContent.findMany.mockImplementationOnce(async () => {
      order.push('packages');
      return [];
    });
    tx.workoutProgram.updateMany.mockImplementationOnce(async () => {
      order.push('archive');
      return { count: 1 };
    });
    const { svc } = makeService(prisma);
    await svc.archiveProgram('coach-1', 'master-1');
    expect(order).toEqual(['lock', 'packages', 'archive']);
    const lockSql = fake<string[]>(tx.$queryRaw.mock.calls[0][0]).join('?');
    expect(lockSql).toMatch(/FOR UPDATE/);
    expect(prisma.workoutProgram.updateMany).not.toHaveBeenCalled();
  });
});

describe('S-MWB-3 B-640-11: consultation masters stay live and keep a day', () => {
  const CONSULTATION_SET = {
    programs: {
      strength_foundations: {
        program_id: 'master-1',
        cohort_id: 'cohort-1',
        name: 'Intro package',
      },
      mobility_reset: { program_id: 'master-2', cohort_id: 'cohort-2', name: 'Mobility' },
    },
  };

  it('archiveProgram: refused with program_in_clinic_set while an active consultation set uses the master', async () => {
    const { prisma, tx } = makePrisma();
    tx.clinicProgramSet.findMany.mockResolvedValueOnce([CONSULTATION_SET]);
    const { svc } = makeService(prisma);
    await expect(svc.archiveProgram('coach-1', 'master-1')).rejects.toMatchObject({
      status: 409,
      response: {
        code: 'program_in_clinic_set',
        message: expect.stringContaining('contact support'),
      },
    });
    expect(tx.workoutProgram.updateMany).not.toHaveBeenCalled();
    expect(tx.clinicProgramSet.findMany).toHaveBeenCalledWith({
      where: { coach_id: { in: ['coach-1'] }, active: true },
      select: { programs: true },
    });
  });

  it('archiveProgram: the set check runs under the master row lock, before the archive write', async () => {
    const { prisma, tx } = makePrisma();
    const order: string[] = [];
    tx.$queryRaw.mockImplementationOnce(async () => {
      order.push('lock');
      return [{ id: 'master-1', coach_id: 'coach-1', owner_user_id: 'coach-1' }];
    });
    tx.clinicProgramSet.findMany.mockImplementationOnce(async () => {
      order.push('consultation_sets');
      return [{ programs: { other: { program_id: 'master-9' } } }];
    });
    tx.workoutProgram.updateMany.mockImplementationOnce(async () => {
      order.push('archive');
      return { count: 1 };
    });
    const { svc } = makeService(prisma);
    await svc.archiveProgram('coach-1', 'master-1');
    expect(order).toEqual(['lock', 'consultation_sets', 'archive']);
  });

  it('archiveProgram: an inactive (superseded) set does not block, and a malformed programs value is ignored', async () => {
    const { prisma, tx } = makePrisma();
    // The query asks for active sets only; a set returned with junk JSON never matches.
    tx.clinicProgramSet.findMany.mockResolvedValueOnce([
      { programs: null },
      { programs: ['master-1'] },
    ]);
    const { svc } = makeService(prisma);
    await svc.archiveProgram('coach-1', 'master-1');
    expect(tx.workoutProgram.updateMany).toHaveBeenCalled();
  });

  it('clearDay: the last workout of a consultation master cannot be cleared (program_in_clinic_set_needs_a_day)', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutPlan.findFirst.mockResolvedValueOnce({ id: 'plan-1' });
    tx.workoutPlan.count.mockResolvedValueOnce(1);
    tx.coachPackageContent.count.mockResolvedValueOnce(0);
    tx.clinicProgramSet.findMany.mockResolvedValueOnce([CONSULTATION_SET]);
    const { svc } = makeService(prisma);
    await expect(svc.clearDay('coach-1', 'master-1', 0, 0)).rejects.toMatchObject({
      status: 409,
      response: { code: 'program_in_clinic_set_needs_a_day' },
    });
    expect(tx.workoutPlan.update).not.toHaveBeenCalled();
  });

  it('clearDay: a consultation master with other days left can lose one', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutPlan.findFirst.mockResolvedValueOnce({ id: 'plan-1' });
    tx.workoutPlan.count.mockResolvedValueOnce(3);
    tx.clinicProgramSet.findMany.mockResolvedValue([CONSULTATION_SET]);
    const { svc } = makeService(prisma);
    await svc.clearDay('coach-1', 'master-1', 0, 0);
    expect(tx.workoutPlan.update).toHaveBeenCalledWith({
      where: { id: 'plan-1' },
      data: { archived_at: expect.any(Date) },
    });
  });

  it('C-640-5: clearDay takes the grid lock, then the master row lock, BEFORE counting the remaining days', async () => {
    const { prisma, tx } = makePrisma();
    const order: string[] = [];
    tx.$executeRaw.mockImplementationOnce(async () => {
      order.push('grid_lock');
      return 1;
    });
    tx.workoutPlan.findFirst.mockResolvedValueOnce({ id: 'plan-1' });
    tx.$queryRaw.mockImplementationOnce(async () => {
      order.push('row_lock');
      return [{ id: 'master-1', coach_id: 'coach-1', owner_user_id: 'coach-1' }];
    });
    tx.workoutPlan.count.mockImplementationOnce(async () => {
      order.push('count');
      return 2;
    });
    const { svc } = makeService(prisma);
    await svc.clearDay('coach-1', 'master-1', 0, 0);
    expect(order).toEqual(['grid_lock', 'row_lock', 'count']);
    const rowLockSql = fake<string[]>(tx.$queryRaw.mock.calls[0][0]).join('?');
    expect(rowLockSql).toMatch(/FROM "WorkoutProgram"[\s\S]*FOR UPDATE/);
  });
});

describe('ProgramLibraryService.bulkAssign', () => {
  const dto = { client_ids: ['c-ok', 'c-foreign', 'c-busy'], start_date: '2026-10-05' };

  it('returns one result per client: assigned, not_your_client, already_assigned', async () => {
    const { prisma, tx } = makePrisma();
    // c-busy already has a live copy with unfinished workouts.
    tx.workoutProgram.findFirst.mockImplementation(async (...args: unknown[]) => {
      const where = (args[0] as { where: { OR?: Array<{ client_id?: string }> } }).where;
      const ids = (where.OR ?? []).map((o) => o.client_id);
      return ids.includes('c-busy') ? { id: 'copy-busy' } : null;
    });
    const { svc, delivery, notifications } = makeService(prisma, {
      access: (clientId) => {
        if (clientId === 'c-foreign')
          throw new ForbiddenException('Client does not belong to this coach');
      },
    });
    const res = await svc.bulkAssign(
      'coach-1',
      'master-1',
      dto,
      '11111111-1111-4111-8111-111111111111',
    );
    expect(res.results.map((r) => [r.client_id, r.status, r.code])).toEqual([
      ['c-ok', 'assigned', undefined],
      ['c-foreign', 'failed', 'not_your_client'],
      ['c-busy', 'already_assigned', 'program_already_assigned'],
    ]);
    expect(res.summary).toEqual({ total: 3, assigned: 1, already_assigned: 1, failed: 1 });
    expect(delivery.deliverInTx).toHaveBeenCalledTimes(1);
    const call = fake<[unknown, Record<string, unknown>]>(delivery.deliverInTx.mock.calls[0])[1];
    expect(call).toMatchObject({
      masterProgramId: 'master-1',
      tenantCoachId: 'coach-1',
      clientId: 'c-ok',
      deliveryKey:
        'bulk:coach-1:master-1:2026-10-05:once:11111111-1111-4111-8111-111111111111:c-ok',
      source: 'bulk_assign',
    });
    expect((call.startAt as Date).toISOString()).toBe('2026-10-05T12:00:00.000Z');
    expect(notifications.createNotification).toHaveBeenCalledTimes(1);
  });

  it('a replay of the same key reports assigned (replayed) and sends no second push', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutProgram.findUnique.mockResolvedValue({ id: 'copy-c-ok' });
    const deliver = jest.fn(async () => ({
      program_id: 'copy-c-ok',
      assignment_ids: ['a1'],
      first_assignment_id: 'a1',
      first_plan_id: 'p1',
      first_scheduled_for: 'x',
      last_scheduled_for: 'y',
      replayed: true,
    }));
    const { svc, notifications } = makeService(prisma, { deliver });
    const res = await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c-ok'], start_date: '2026-10-05' },
      'k',
    );
    expect(res.results[0]).toMatchObject({ status: 'assigned', replayed: true });
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it('an unexpected per-client error is isolated, reported with a support reference, and the batch continues', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutProgram.findFirst.mockResolvedValue(null); // no client has an active copy
    const deliver = jest
      .fn()
      .mockRejectedValueOnce(new Error('db down'))
      .mockResolvedValueOnce({
        program_id: 'copy-2',
        assignment_ids: ['a'],
        first_assignment_id: 'a',
        first_plan_id: 'p',
        first_scheduled_for: 'x',
        last_scheduled_for: 'y',
        replayed: false,
      });
    const { svc } = makeService(prisma, { deliver });
    const res = await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c1', 'c2'], start_date: '2026-10-05' },
      'k',
    );
    expect(res.results[0]).toMatchObject({ status: 'failed', code: 'assign_failed' });
    expect(res.results[0].message).toMatch(/reference [0-9a-f-]{36}/);
    expect(res.results[1]).toMatchObject({ status: 'assigned' });
  });

  it('refuses an archived or empty program before touching any client', async () => {
    const { prisma } = makePrisma();
    prisma.workoutProgram.findFirst.mockResolvedValueOnce({ ...MASTER, archived_at: new Date() });
    const { svc, delivery } = makeService(prisma);
    await expect(svc.bulkAssign('coach-1', 'master-1', dto, 'k')).rejects.toMatchObject({
      response: { code: 'program_archived' },
    });
    prisma.workoutPlan.count.mockResolvedValueOnce(0);
    await expect(svc.bulkAssign('coach-1', 'master-1', dto, 'k')).rejects.toMatchObject({
      response: { code: 'program_empty' },
    });
    expect(delivery.deliverInTx).not.toHaveBeenCalled();
  });
});

describe('S-MWB-2 fix round: actor scope, deleted clients, assignee paging', () => {
  it('C13 A1 parity: a coach row with a bare coach_id but no team membership is the head of its own library (never a phantom sub-coach of that tenant)', async () => {
    const { prisma } = makePrisma();
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'coach-x',
      role: 'coach',
      coach_id: 'other-head',
    });
    const { svc, subCoachScope } = makeService(prisma, { headCoachId: null });
    await expect(svc.resolveActor('coach-x')).resolves.toEqual({
      id: 'coach-x',
      tenantId: 'coach-x',
      authorKind: 'coach',
    });
    expect(subCoachScope.getHeadCoachIdForSubCoach).toHaveBeenCalledWith('coach-x');
  });

  it('a real team member resolves to the head coach tenant as sub_coach', async () => {
    const { prisma } = makePrisma();
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'sub-1',
      role: 'coach',
      coach_id: 'head-1',
    });
    const { svc } = makeService(prisma, { headCoachId: 'head-1' });
    await expect(svc.resolveActor('sub-1')).resolves.toEqual({
      id: 'sub-1',
      tenantId: 'head-1',
      authorKind: 'sub_coach',
    });
  });

  it('B-640-2 listAssignees: a sub-coach only gets clients delegated to them (DB filter on the copies AND on the assignment rows)', async () => {
    const { prisma } = makePrisma();
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'sub-1',
      role: 'coach',
      coach_id: 'head-1',
    });
    prisma.workoutProgram.findFirst.mockResolvedValueOnce({
      ...MASTER,
      coach_id: 'head-1',
      owner_user_id: 'head-1',
      visibility: 'tenant_shared',
    });
    prisma.workoutProgram.findMany.mockResolvedValueOnce([
      {
        id: 'copy-a',
        created_at: new Date('2026-10-02T10:00:00Z'),
        plans: [
          {
            assignments: [
              {
                client_id: 'c-mine',
                scheduled_for: new Date('2026-10-05T12:00:00Z'),
                completed_at: null,
              },
            ],
          },
        ],
      },
    ]);
    prisma.user.findMany.mockResolvedValueOnce([{ id: 'c-mine', name: 'Mine' }]);
    const { svc } = makeService(prisma, { headCoachId: 'head-1', authorizedClientIds: ['c-mine'] });
    const res = await svc.listAssignees('sub-1', 'master-1');
    expect(res.items.map((i) => i.client_id)).toEqual(['c-mine']);
    const args = fake<{
      where: {
        coach_id: string;
        plans: { some: { assignments: { some: Record<string, unknown> } } };
      };
      select: { plans: { select: { assignments: { where: Record<string, unknown> } } } };
    }>(prisma.workoutProgram.findMany.mock.calls[0][0]);
    expect(args.where.coach_id).toBe('head-1');
    const scope = { client: { deleted_at: null }, client_id: { in: ['c-mine'] } };
    expect(args.where.plans.some.assignments.some).toEqual(scope);
    expect(args.select.plans.select.assignments.where).toEqual(scope);
  });

  it('B-640-2: a sub-coach with no delegated clients sees no assignees and no tenant-wide count', async () => {
    const { prisma } = makePrisma();
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'sub-1',
      role: 'coach',
      coach_id: 'head-1',
    });
    prisma.workoutProgram.findFirst.mockResolvedValueOnce({
      ...MASTER,
      coach_id: 'head-1',
      visibility: 'tenant_shared',
    });
    const { svc } = makeService(prisma, { headCoachId: 'head-1', authorizedClientIds: [] });
    await expect(svc.listAssignees('sub-1', 'master-1')).resolves.toEqual({
      items: [],
      next_cursor: null,
    });
    expect(prisma.workoutProgram.findMany).not.toHaveBeenCalled();
  });

  it("B-640-3 + B-640-2 assigned_count: excludes deleted accounts, and is scoped to a sub-coach's clients", async () => {
    const { prisma } = makePrisma();
    prisma.user.findUnique.mockResolvedValueOnce({
      id: 'sub-1',
      role: 'coach',
      coach_id: 'head-1',
    });
    prisma.workoutProgram.findMany.mockResolvedValueOnce([
      { ...MASTER, coach_id: 'head-1', owner_user_id: 'sub-1' },
    ]);
    const { svc } = makeService(prisma, { headCoachId: 'head-1', authorizedClientIds: ['c-mine'] });
    await svc.listPrograms('sub-1', {});
    // Tagged-template call: (strings, ...values); the scope is a nested fragment.
    const sqlCall = prisma.$queryRaw.mock.calls.find((c) =>
      fake<string[]>(c[0]).join('?').includes('cloned_from_id'),
    );
    expect(sqlCall).toBeTruthy();
    expect(fake<string[]>(sqlCall?.[0]).join('?')).toMatch(/u\."deleted_at" IS NULL/);
    const fragments = (sqlCall ?? []).slice(1).map((v) => fake<{ values?: unknown[] }>(v));
    expect(fragments.some((f) => f.values?.includes('c-mine'))).toBe(true);
  });

  it('B-640-3 bulkAssign: a deleted (tombstoned) client is refused per client, never copied', async () => {
    const { prisma } = makePrisma();
    const { svc, delivery } = makeService(prisma, {
      // What assertCanAccessClient says of an account with deleted_at.
      access: () => {
        throw new NotFoundException('Client not found');
      },
    });
    const res = await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c-gone'], start_date: '2026-10-05' },
      'k',
    );
    expect(res.results[0]).toMatchObject({ status: 'failed', code: 'client_not_found' });
    expect(delivery.deliverInTx).not.toHaveBeenCalled();
  });

  it("ARCHIVED-NO-GIVE-BE 3 and 5: a client is looked at inside the copy's transaction, with the row held, in no more statements", async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutProgram.findFirst.mockResolvedValue(null);
    const { svc, workoutBuilder, delivery } = makeService(prisma, {
      access: (clientId) => {
        if (clientId === 'c-archived') throw new ForbiddenException('refused');
      },
    });
    const client_ids = ['c-archived', 'c-ok'];
    const res = await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids, start_date: '2026-10-05' },
      'k',
    );
    expect(res.results.map((r) => [r.client_id, r.status, r.code])).toEqual([
      ['c-archived', 'failed', 'not_your_client'],
      ['c-ok', 'assigned', undefined],
    ]);
    const sql = tx.$executeRaw.mock.calls.map(([words, ...values]) => [
      fake<string[]>(words).join('?'),
      values,
    ]);
    const lock = [expect.stringContaining('pg_advisory_xact_lock'), expect.anything()];
    const row = 'SELECT 1 FROM "User" WHERE "id" = ? FOR SHARE';
    expect(sql).toEqual(client_ids.flatMap((id) => [lock, [row, [id]]]));
    expect(workoutBuilder.assertMayGiveTo.mock.calls).toEqual(
      client_ids.map((id) => ['coach-1', id, tx]),
    );
    const look = workoutBuilder.assertMayGiveTo.mock.invocationCallOrder;
    expect(tx.$executeRaw.mock.invocationCallOrder[1]).toBeLessThan(look[0]);
    expect(look[1]).toBeLessThan(delivery.deliverInTx.mock.invocationCallOrder[0]);
    // Outside the transaction only the coach is read: the look of its own at a deleted client is gone.
    expect(prisma.user.findUnique).toHaveBeenCalledTimes(1);
  });

  it('C-640-8: the same Idempotency-Key used for two different programs makes two distinct delivery keys', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutProgram.findFirst.mockResolvedValue(null);
    const { svc, delivery } = makeService(prisma);
    await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c1'], start_date: '2026-10-05' },
      'same',
    );
    prisma.workoutProgram.findFirst.mockResolvedValueOnce({ ...MASTER, id: 'master-2' });
    await svc.bulkAssign(
      'coach-1',
      'master-2',
      { client_ids: ['c1'], start_date: '2026-10-05' },
      'same',
    );
    const keys = delivery.deliverInTx.mock.calls.map(
      (c) => fake<[unknown, { deliveryKey: string }]>(c)[1].deliveryKey,
    );
    expect(keys).toEqual([
      'bulk:coach-1:master-1:2026-10-05:once:same:c1',
      'bulk:coach-1:master-2:2026-10-05:once:same:c1',
    ]);
  });

  it('C-640-8: the same key with a different start date is a new intent, not a replay of the old date', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutProgram.findFirst.mockResolvedValue(null);
    const { svc, delivery } = makeService(prisma);
    await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c1'], start_date: '2026-10-05' },
      'same',
    );
    await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c1'], start_date: '2026-10-12', allow_repeat: true },
      'same',
    );
    const keys = delivery.deliverInTx.mock.calls.map(
      (c) => fake<[unknown, { deliveryKey: string }]>(c)[1].deliveryKey,
    );
    expect(keys[0]).not.toBe(keys[1]);
    expect(keys[1]).toBe('bulk:coach-1:master-1:2026-10-12:repeat:same:c1');
  });

  it('C2-C0: the planned time reaches the delivery and is part of the intent; no time keeps the key as it was', async () => {
    const { prisma, tx } = makePrisma();
    tx.workoutProgram.findFirst.mockResolvedValue(null);
    const { svc, delivery } = makeService(prisma);
    await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c1'], start_date: '2026-10-05' },
      'same',
    );
    await svc.bulkAssign(
      'coach-1',
      'master-1',
      { client_ids: ['c1'], start_date: '2026-10-05', scheduled_time: '18:00' },
      'same',
    );
    const calls = delivery.deliverInTx.mock.calls.map(
      (c) => fake<[unknown, { deliveryKey: string; scheduledTime: string | null }]>(c)[1],
    );
    expect(calls.map((c) => [c.deliveryKey, c.scheduledTime])).toEqual([
      ['bulk:coach-1:master-1:2026-10-05:once:same:c1', null],
      ['bulk:coach-1:master-1:2026-10-05:once@18:00:same:c1', '18:00'],
    ]);
  });

  it('C-640-10 listAssignees: pages over copies (limit + next_cursor) and never lists a deleted account', async () => {
    const { prisma } = makePrisma();
    const copy = (id: string, at: string, client: string) => ({
      id,
      created_at: new Date(at),
      plans: [
        { assignments: [{ client_id: client, scheduled_for: new Date(at), completed_at: null }] },
      ],
    });
    prisma.workoutProgram.findMany.mockResolvedValueOnce([
      copy('copy-2', '2026-10-02T10:00:00Z', 'c2'),
      copy('copy-1', '2026-10-01T10:00:00Z', 'c1'),
    ]);
    prisma.user.findMany.mockResolvedValueOnce([{ id: 'c2', name: 'Two' }]);
    const { svc } = makeService(prisma);
    const page = await svc.listAssignees('coach-1', 'master-1', { limit: 1 });
    expect(page.items.map((i) => i.client_id)).toEqual(['c2']);
    expect(page.next_cursor).toEqual(expect.any(String));
    const args = fake<{ take: number; where: Record<string, unknown> }>(
      prisma.workoutProgram.findMany.mock.calls[0][0],
    );
    expect(args.take).toBe(2);
    expect(prisma.user.findMany).toHaveBeenCalledWith(
      expect.objectContaining({ where: { id: { in: ['c2'] }, deleted_at: null } }),
    );
    // Second page: the cursor narrows the copy query.
    prisma.workoutProgram.findMany.mockResolvedValueOnce([]);
    await svc.listAssignees('coach-1', 'master-1', { limit: 1, cursor: page.next_cursor });
    const second = fake<{ where: { OR?: unknown[] } }>(
      prisma.workoutProgram.findMany.mock.calls[1][0],
    );
    expect(second.where.OR).toHaveLength(2);
  });

  it("HIST-2 (owner 4): a client who moved to another coach leaves the head coach's assignee list and assigned count", async () => {
    const { prisma } = makePrisma();
    const { svc } = makeService(prisma);
    await svc.listAssignees('coach-1', 'master-1');
    const args = fake<{
      where: { coach_id: string; plans: { some: { assignments: { some: unknown } } } };
      select: { plans: { select: { assignments: { where: unknown } } } };
    }>(prisma.workoutProgram.findMany.mock.calls[0][0]);
    // The client's coach now must be the head coach or a sub-coach on their team.
    const scope = {
      client: {
        deleted_at: null,
        OR: [
          { coach_id: 'coach-1' },
          {
            coach: {
              sub_coach_assignments_as_sub: {
                some: { head_coach_id: 'coach-1', archived_at: null },
              },
            },
          },
        ],
      },
    };
    expect(args.where.coach_id).toBe('coach-1');
    expect(args.where.plans.some.assignments.some).toEqual(scope);
    expect(args.select.plans.select.assignments.where).toEqual(scope);

    prisma.workoutProgram.findMany.mockResolvedValueOnce([{ ...MASTER }]);
    await svc.listPrograms('coach-1', {});
    const sqlCall = prisma.$queryRaw.mock.calls.find((c) =>
      fake<string[]>(c[0]).join('?').includes('cloned_from_id'),
    );
    const fragments = (sqlCall ?? [])
      .slice(1)
      .map((v) => fake<{ strings?: string[]; values?: unknown[] }>(v));
    const tenant = fragments.find((f) => f.strings?.join('?').includes('TeamSubCoachAssignment'));
    expect(tenant?.strings?.join('?')).toMatch(
      /u\."coach_id" = \?.*"TeamSubCoachAssignment" t.*t\."sub_coach_id" = u\."coach_id"/s,
    );
    expect(tenant?.values).toEqual(['coach-1', 'coach-1']);
  });
});
