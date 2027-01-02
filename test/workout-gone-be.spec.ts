/**
 * WORKOUT-GONE-BE without a database: how often an explicit Save is tried, and what each other refusal of an approval
 * still answers. The answers on a real database are in test/rls/workout-gone-be-rls.spec.ts.
 */
import { ConflictException, NotFoundException } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { AiApprovalService } from '../src/ai/gateway/ai-approval.service';
import { LiveCreateMaterialiseError } from '../src/ai/gateway/materialisers/__shared/live-create.shared';
import { CapabilityMaterializerRegistry } from '../src/ai/gateway/materialisers/capability-materialiser.registry';
import { WorkoutBuilderService } from '../src/workout-builder/workout-builder.service';
import { stub } from './utils/trial-fakes';

const COACH = 'coach-1';
const PLAN = 'plan-1';
const SAVED = [{ id: 'row-1' }];
const db = (code: string, message: string) =>
  new Prisma.PrismaClientKnownRequestError(message, { code, clientVersion: 'test' });

describe('WORKOUT-GONE point 2: an explicit Save that loses to another write', () => {
  const raw = db('P2010', 'Raw query failed. Code: `40001`. Message: `could not serialize access`');
  const deadlock = db('P2010', 'Raw query failed. Code: `40P01`. Message: `deadlock detected`');
  const typed = db('P2034', 'Transaction failed due to a write conflict or a deadlock.');

  /** A Save whose tries end like this, in this order. */
  const save = async (...ends: (Error | typeof SAVED)[]) => {
    const left = [...ends];
    const tries = jest.fn(async () => {
      const end = left.shift();
      if (end instanceof Error) throw end;
      return end;
    });
    const ledger = {
      create: jest.fn(async () => ({ id: 'claim-1' })),
      updateMany: jest.fn(async () => ({ count: 1 })),
      deleteMany: jest.fn(async () => ({ count: 1 })),
    };
    const prisma = {
      user: { findUnique: async () => ({ role: 'coach' }) },
      workoutPlan: { findUnique: async () => ({ id: PLAN, coach_id: COACH, program_id: null }) },
      workoutBuilderIdempotencyKey: ledger,
      $transaction: tries,
    };
    const answer = await new WorkoutBuilderService(stub(prisma))
      .setExercises(COACH, PLAN, [], 'key-1')
      .catch((e: Error) => e);
    return { answer, tries: tries.mock.calls.length, ledger };
  };

  it.each([
    ['a raw query', raw],
    ['a deadlock', deadlock],
    ['a typed query', typed],
  ])('is tried once more after a conflict in %s, and is saved', async (_name, conflict) => {
    const { answer, tries, ledger } = await save(conflict, SAVED);
    expect([answer, tries]).toEqual([SAVED, 2]);
    expect(ledger.updateMany).toHaveBeenCalledTimes(1);
    expect(ledger.deleteMany).not.toHaveBeenCalled();
  });

  it('answers 409 with the sentence of the autosave when it loses twice, and lets go of its key', async () => {
    const { answer, tries, ledger } = await save(raw, typed, SAVED);
    expect(tries).toBe(2);
    expect(answer).toBeInstanceOf(ConflictException);
    expect((answer as ConflictException).message).toBe('autosave_conflict_retry');
    expect(ledger.deleteMany).toHaveBeenCalledTimes(1);
  });

  it('answers 404 when the second try finds the workout gone', async () => {
    const gone = new NotFoundException('Workout plan not found');
    const { answer, tries } = await save(raw, gone, SAVED);
    expect([answer, tries]).toEqual([gone, 2]);
  });

  it.each([
    ['a refusal', new NotFoundException('Workout plan not found')],
    ['another failure of a raw query', db('P2010', 'Raw query failed. Code: `42P01`.')],
    ['another failure of a typed query', db('P2002', 'Unique constraint failed')],
    ['a failure of another kind', new Error('Can not reach the server. Code 40001 in the text')],
  ])('is not tried again after %s', async (_name, failure) => {
    const { answer, tries } = await save(failure, SAVED);
    expect([answer, tries]).toEqual([failure, 1]);
  });
});

describe('WORKOUT-GONE point 3: what a refused approval answers', () => {
  const draft = {
    id: 'draft-1',
    capability: 'draft.edit_workout_plan',
    status: 'pending',
    requester_id: 'somebody-else',
    tenant_coach_id: COACH,
    subject_user_id: null,
    payload: {},
    rationale: null,
    provenance: null,
    expires_at: null,
  };
  const approve = async (failure: Error) => {
    process.env.FEATURE_MWB_AI_LIVE_CREATE = 'true';
    const flips = jest.fn();
    const told = jest.fn(async () => undefined);
    const aiActionDraft = { findUnique: async () => draft, updateMany: flips };
    const materialiser = {
      capability: draft.capability,
      canHandle: () => true,
      materialize: async () => {
        throw failure;
      },
    };
    const approvals = new AiApprovalService(
      stub({ aiActionDraft, $transaction: flips }),
      stub({ write: told }),
      new CapabilityMaterializerRegistry([stub(materialiser)]),
    );
    const decider = { id: COACH, role: 'coach' };
    const answer = await approvals
      .decide({ draftId: draft.id, decider, decision: 'approved' })
      .catch((e: Error) => e);
    expect(flips).not.toHaveBeenCalled();
    return {
      status: (answer as ConflictException).getStatus(),
      body: (answer as ConflictException).getResponse(),
      told: told.mock.calls.length,
    };
  };

  it('a workout that is gone: 404 with its own code, and no failure in the books', async () => {
    const code = 'AI_LIVE_CREATE_PLAN_NOT_FOUND';
    expect(await approve(new LiveCreateMaterialiseError(code, 'internal text'))).toEqual({
      status: 404,
      body: { code, message: 'Workout plan not found' },
      told: 0,
    });
  });

  it.each(['AI_LIVE_CREATE_PLAN_NO_HEAD', 'AI_LIVE_CREATE_DIFF_INVALID'])(
    '%s: 500 as before, and in the books',
    async (code) => {
      const { capability } = draft;
      expect(await approve(new LiveCreateMaterialiseError(code, 'why'))).toEqual({
        status: 500,
        body: { error: 'AI_MATERIALISATION_FAILED', capability, reason: 'why' },
        told: 1,
      });
    },
  );
});
