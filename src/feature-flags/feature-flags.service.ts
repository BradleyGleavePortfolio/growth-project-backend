import { Injectable } from '@nestjs/common';
import type { AppRole } from '../common/decorators/roles.decorator';
import { resolveCommunityFlag } from '../community/community-feature-flag.guard';
import { FEATURE_FLAG_KEYS, type FeatureFlagKey } from './feature-flags.dto';
import { isMessagingCoreV2Enabled } from '../messaging/messaging-core.feature';
import { isCoachPaymentActionsEnabled } from '../checkout/coach-payment-actions.feature';
import { isRomanCrisisAlertEnabled } from '../roman/roman.feature';

/**
 * D5 = B+γ — server-side feature-flag evaluation.
 *
 * The single source of truth for the flag values delivered to the mobile
 * client by `GET /me/feature-flags`. Each flag is resolved per-request from an
 * environment gate (never boot-cached) so a runtime kill takes effect without
 * a redeploy — matching the convention the community kill-switch guards already
 * use (resolveCommunityFlag / resolveClassroomFlag).
 *
 * This service does NOT re-implement env parsing for the community master
 * switch: it delegates to `resolveCommunityFlag` (the existing guard helper),
 * so the flag map can never report a community feature as ON for a caller who
 * cannot reach community at all. The per-feature env vars below are read the
 * same way the individual community kill-switch guards read theirs.
 *
 * Evaluation is O(1) per request — a fixed number of `process.env` reads and an
 * allowlist membership check inside resolveCommunityFlag. No DB access, no N+1.
 */

/** Inputs needed to evaluate flags for a caller. */
export interface FlagEvaluationContext {
  userId: string;
  role: AppRole;
}

/** A boolean env gate parsed with the repo's literal-'true' convention. */
function envOn(name: string): boolean {
  return process.env[name] === 'true';
}

@Injectable()
export class FeatureFlagsService {
  /**
   * Resolve every exposed flag for the caller. The returned object's keys are
   * exactly FEATURE_FLAG_KEYS (the controller relies on this completeness so
   * the client never sees a missing flag).
   */
  evaluate(ctx: FlagEvaluationContext): Record<FeatureFlagKey, boolean> {
    // Community master gate (FEATURE_COMMUNITY_API + per-caller allowlist).
    // A community-scoped feature can only be ON if the caller can reach
    // community at all — mirrors the server-side guard chain.
    const communityReachable = resolveCommunityFlag(ctx.userId) === 'enabled';

    // Wearable prompts are a COACH surface (server gates the authoring with
    // @Roles('coach','owner')); a student must always read it as OFF so the
    // mobile client never renders the coach-only prompt entry point.
    const isCoachOrOwner = ctx.role === 'coach' || ctx.role === 'owner';

    return {
      community_search: communityReachable && envOn('FEATURE_COMMUNITY_SEARCH'),
      coach_community_wearable_prompts:
        communityReachable && isCoachOrOwner && envOn('FEATURE_COMMUNITY_WEARABLE_PROMPTS'),
      community_classroom: communityReachable && envOn('FEATURE_COMMUNITY_CLASSROOM_POSTS'),
      community_events: communityReachable && envOn('FEATURE_COMMUNITY_EVENTS'),
      // A1-COACHLESS — a client-only surface (coachless Home banner, code
      // sheet, Roman card). Coaches and owners always read it as OFF.
      coachless_home: ctx.role === 'student' && envOn('FEATURE_COACHLESS_HOME'),
      // A3-MSG-CORE: the canonical 1:1 thread (CoachMessage) is reachable by
      // every coach and coached client, so only its own kill switch applies.
      // Same literal-'true' rule as isMessagingCoreV2Enabled (case-insensitive).
      messaging_core_v2: isMessagingCoreV2Enabled(),
      // DM-PARITY-CC-SWITCH-BE (203-D67): the rollback switch for the coaching
      // chat's space-style rows. Same for every role, and on its own: the app
      // combines it with messaging_core_v2 itself. Only the literal 'true' turns
      // it on, so unset (the manifest's value) keeps the space-style rows.
      messaging_space_rows_off: envOn('FEATURE_MESSAGING_SPACE_ROWS_OFF'),
      // CF-COACH-PAY-BE-128: coach refund/pause/cancel per client; never for clients.
      coach_payment_actions: isCoachOrOwner && isCoachPaymentActionsEnabled(),
      // CRISIS-APP-COPY: the Roman crisis alert switch, so the app states the
      // crisis sentence exactly while the server alerts the coach.
      roman_crisis_alert: isRomanCrisisAlertEnabled(),
    };
  }

  /** The stable list of flag keys this service evaluates. */
  get flagKeys(): readonly FeatureFlagKey[] {
    return FEATURE_FLAG_KEYS;
  }
}
