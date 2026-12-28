import { HttpException } from '@nestjs/common';
import { AiGatewayConfig } from '../src/ai/gateway/ai-gateway.config';
import type { AiGatewayRequest, AiGatewayService } from '../src/ai/gateway/ai-gateway.service';
import { WorkoutBuilderAiService } from '../src/ai/gateway/workout-builder/workout-builder-ai.service';
import type { WorkoutBuilderStatusService } from '../src/ai/gateway/workout-builder/workout-builder-status.service';
import type { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import type { PrismaService } from '../src/prisma.service';
import type { SubCoachScopeService } from '../src/sub-coach/sub-coach-scope.service';
import { fakeOf } from './ai-egress/ai-egress.fakes';

// ROMAN-COUNTS-BE: what a coach reads when the workout builder has no answer names Roman; the codes stay.

const plan = { id: 'p1', coach_id: 'sam', version: 1, head_revision_id: 'r1', archived_at: null };
const head = { revision_index: 0, exercises_json: [], plan_meta_json: { name: 'Upper' } };

/** What a coach is answered when the provider fails, under these settings. */
async function answer(env: Record<string, string>) {
  Object.assign(process.env, env);
  const prisma = {
    workoutPlan: { findUnique: async () => plan },
    workoutPlanRevision: { findUnique: async () => head },
  };
  const invoke = async ({ resolveProposedAction }: AiGatewayRequest) => {
    const failed = { provider: 'anthropic', model: 'none', text: '', enabled: false } as const;
    const estimates = { promptTokenEstimate: 0, responseTokenEstimate: 0 };
    return resolveProposedAction?.({ ...failed, ...estimates }, { providerFailed: true });
  };
  const service = new WorkoutBuilderAiService(
    fakeOf<PrismaService>(prisma),
    fakeOf<AiGatewayService>({ invoke }),
    new AiGatewayConfig(),
    fakeOf<SubCoachScopeService>({ getHeadCoachIdForSubCoach: async () => null }),
    fakeOf<WorkoutBuilderStatusService>({}),
    fakeOf<ExerciseLibraryService>({}),
  );
  const asked = { mode: 'edit' as const, plan_id: 'p1', instruction: 'Add a pulling exercise' };
  const error = await service.propose({ id: 'sam', role: 'coach' }, asked).catch((e) => e);
  return error instanceof HttpException ? [error.getStatus(), error.getResponse()] : error;
}

describe('ROMAN-COUNTS: the workout builder without an answer', () => {
  const before = process.env;
  beforeEach(() => {
    process.env = {
      ...before,
      ...{ FEATURE_MWB_AI_LIVE_CREATE: 'true', AI_GATEWAY_ENABLED: 'true' },
      AI_GATEWAY_CAPABILITIES: 'draft.edit_workout_plan',
    };
  });
  afterAll(() => {
    process.env = before;
  });

  it.each([
    [
      'switched off',
      { FEATURE_MWB_AI_LIVE_CREATE: 'false' },
      'AI_PAUSED',
      'Roman is paused for maintenance. Your workouts are unchanged.',
    ],
    [
      'not set up for this',
      { AI_GATEWAY_CAPABILITIES: 'none' },
      'AI_NOT_CONFIGURED',
      'Roman is not available here yet. Your workouts are unchanged.',
    ],
    [
      'no answer came',
      {},
      'AI_NOT_CONFIGURED',
      'Roman could not answer. Your workouts are unchanged. Try again in a minute.',
    ],
  ])('%s', async (_name, env, code, message) => {
    expect(await answer({ ...env })).toEqual([503, { code, message }]);
  });
});
