// @ts-nocheck
import {
  BadRequestException,
  ForbiddenException,
  HttpStatus,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash, randomUUID } from 'crypto';
import { coachAiCostCents } from '../coach/coach-ai.constants';
import { Prisma } from '@prisma/client';
import { ZodError } from 'zod';
import { PrismaService } from '../../prisma.service';
import { AiGatewayConfig, DRAFT_CAPABILITY_PREFIX } from './ai-gateway.config';
import { AiRedactionService, RedactionSummary } from './ai-redaction.service';
import { AiProviderRegistry } from './providers/provider-registry';
import { AiChatTurn, AiProviderResponse } from './providers/ai-provider.types';
import { ProvenanceRef } from './data-quality.types';
import {
  COACH_MESSAGE_CAPABILITY,
  assertCoachMessagePayload,
} from './materialisers/coach-message.materialiser';
import {
  ASSIGN_WORKOUT_CAPABILITY,
  assertAssignWorkoutPayload,
} from './materialisers/assign-workout.materialiser';
import {
  ASSIGN_MEAL_PLAN_CAPABILITY,
  assertAssignMealPlanPayload,
} from './materialisers/assign-meal-plan.materialiser';
import {
  SEND_NOTIFICATION_CAPABILITY,
  assertSendNotificationPayload,
} from './materialisers/send-notification.materialiser';
import {
  CREATE_WORKOUT_PLAN_CAPABILITY,
  assertCreateWorkoutPlanPayload,
} from './materialisers/create-workout-plan.materialiser';
import {
  EDIT_WORKOUT_PLAN_CAPABILITY,
  assertEditWorkoutPlanPayload,
} from './materialisers/edit-workout-plan.materialiser';
import {
  isMwbLiveCreateCapability,
  MWB_LIVE_CREATE_CAPABILITIES,
} from './mwb-live-create.feature';
import { ROMAN_MESSAGE_CAPABILITIES, ROMAN_MESSAGE_SOURCE, checkInHashOf, checkInRefOf } from './roman-message-draft';
import { inBlockWith } from '../../messaging/block-pair';
import { MESSAGING_ERRORS, messagingError } from '../../messaging/messaging-errors';
import { AuditService } from '../../audit/audit.service';
import { CoachAIBudgetService } from '../../ai-credits/coach-ai-budget.service';
import { CoachAiBudgetExhaustedException } from '../../ai-credits/budget-exhausted.exception';
import {
  creditPacksSoldInCallerApp,
  poolRenewsSentence,
} from '../../ai-credits/client-purchase-policy';
import { AiEgressService } from '../../ai-egress/ai-egress.service';
import { SubCoachScopeService } from '../../sub-coach/sub-coach-scope.service';
import { lockClientsForDraftWrite } from '../../coach/moved-client-drafts';
import { isSubCoachOfAnotherCoach } from './workout-builder/workout-builder-sub-coach.gate';
import { isAiEgressRefusal } from '../../ai-egress/ai-consent-required.exception';
import {
  AiDataSubject,
  clientDataSubject,
  noClientDataSubject,
} from '../../ai-egress/ai-egress.types';
import {
  COACH_AI_BUDGET_EXHAUSTED_CODE,
  COACH_AI_METERED_CAPABILITIES,
} from '../../ai-credits/ai-credits.constants';

// Caller-side surface. Controllers and services hand the gateway a
// "request" describing what they want done, plus the already-permission-
// scoped context (the gateway DOES NOT pull data from the database
// itself — context retrieval is the responsibility of capability-specific
// services so tenant boundaries stay explicit). The gateway returns the
// model output, the audit row id, and an approval draft id when the
// capability is configured to require human approval.

export interface AiGatewayRequest {
  capability: string;
  // Authenticated identity of the caller. Required — the gateway refuses
  // unauthenticated calls so audit rows always have a requester.
  requester: { id: string; role: string };
  // The client/student whose data the call concerns. Optional for
  // capabilities that operate on the requester's own scope.
  subjectUserId?: string;
  // R2b — callers that put SEVERAL clients' data into one prompt (community
  // triage) list every one of them here, already scoped to the requester.
  // The gateway unions these with subjectUserId and any client id in
  // proposedActionPayload, and every one needs a live box-2 grant.
  dataClientIds?: readonly string[];
  // Coach tenant the call is bound to (for owner-impersonation paths).
  tenantCoachId?: string;
  // Free-text user input (chat message, note). Will be redacted before
  // being sent to the provider.
  userMessage: string;
  // Permissioned context that an upstream service already fetched.
  // The gateway treats it as opaque text plus a list of provenance refs.
  systemPrompt: string;
  conversationHistory?: AiChatTurn[];
  provenance?: ProvenanceRef[];
  maxTokens?: number;
  temperature?: number;
  // Capability-specific proposed action; required for capabilities
  // that map to a human-approval draft (e.g. draft.coach_message).
  proposedActionPayload?: Record<string, unknown>;
  // B-AIB2-126 — the model writes the payload: called after metering, before payload validation and the draft write. The return
  // value becomes the draft payload (marked model-authored in provenance); null = no draft (explain); a throw writes nothing.
  resolveProposedAction?: (response: AiProviderResponse, meta: { providerFailed: boolean }) => Promise<Record<string, unknown> | null>;
  ip?: string | null;
  userAgent?: string | null;
}

export interface AiGatewayResult {
  requestId: string;
  auditId: string;
  approvalDraftId: string | null;
  approvalRequired: boolean;
  approvalStatus: 'not_required' | 'pending' | 'approved' | 'rejected' | 'expired';
  enabled: boolean;
  provider: string;
  model: string;
  reply: string;
  redactionsApplied: RedactionSummary;
  provenance: ProvenanceRef[];
  draftMode: boolean; // true whenever the caller must treat the output as draft (always true under stub or pending approval)
}

@Injectable()
export class AiGatewayService {
  private readonly logger = new Logger(AiGatewayService.name);

  constructor(
    private prisma: PrismaService,
    private config: AiGatewayConfig,
    private redaction: AiRedactionService,
    private providers: AiProviderRegistry,
    // R2b — box-2 consent gate on every real provider request.
    private egress: AiEgressService,
    // Stream 1 — combined coach+client AI budget. @Optional() so legacy
    // unit tests that construct AiGatewayService without the credits
    // module still boot. When present, every metered capability is gated
    // by canCharge() pre-call and atomically recorded via recordUsage()
    // post-call. When absent (legacy boot), the gateway behaves as
    // before — no metering, no 402.
    @Optional() private budget?: CoachAIBudgetService,
    // Stream 2 — AuditService is @Optional() so unit tests can construct
    // the gateway without booting the audit module. When present, the
    // gateway writes an audit row on every `draft.*` capability that is
    // refused because the requester role is not coach/owner — primary
    // defence for the spec §3 hard role boundary.
    @Optional() private audit?: AuditService,
    // B-AIBSUB-126 — sub-coach detection for the two workout-builder
    // capabilities. SubCoachModule is @Global, so the app always injects it;
    // @Optional() only keeps positional test constructors compiling.
    @Optional() private subCoachScope?: SubCoachScopeService,
  ) {}

  async invoke(req: AiGatewayRequest): Promise<AiGatewayResult> {
    if (!req.requester || !req.requester.id) {
      // Defensive: every controller calling the gateway is behind
      // JwtAuthGuard, but the gateway is also reachable from background
      // jobs and we want a hard failure rather than a logged anonymous row.
      throw new Error('AiGatewayService.invoke called without requester');
    }

    // Stream 2 §3 — hard role boundary. Any `draft.*` capability is a
    // coach/owner-only operation. The client AI surface (`/ai/chat` etc.)
    // must NEVER be able to mint a `draft.coach_message`,
    // `draft.assign_workout`, `draft.assign_meal_plan`, or
    // `draft.send_notification`. This is the second of three enforcement
    // layers (controller guard is the first; per-materialiser creator-
    // role assertion is the third). Belt-and-braces: even if a future
    // controller is added without the coach guard, the gateway refuses.
    //
    // The audit-log write is fire-and-forget at write time (AuditService
    // swallows write errors internally and logs them), so a transient
    // audit-table outage does not turn this 403 into a 500.
    if (
      req.capability.startsWith(DRAFT_CAPABILITY_PREFIX) &&
      req.requester.role !== 'coach' &&
      req.requester.role !== 'owner'
    ) {
      this.logger.warn(
        {
          event: 'AI_GATEWAY_DRAFT_ROLE_REJECTED',
          capability: req.capability,
          requesterId: req.requester.id,
          requesterRole: req.requester.role,
          subjectUserId: req.subjectUserId ?? null,
          ip: req.ip ?? null,
        },
        `draft capability ${req.capability} refused for role=${req.requester.role}`,
      );
      if (this.audit) {
        // Don't await — AuditService is fire-and-forget internally; we
        // just want the row written without holding the 403 response
        // on the audit-table round-trip. AuditService catches its own
        // errors.
        void this.audit.write({
          action: 'AI_GATEWAY_DRAFT_ROLE_REJECTED',
          actorId: req.requester.id,
          actorRole: req.requester.role,
          targetUserId: req.subjectUserId ?? null,
          targetType: 'ai_capability',
          targetId: req.capability,
          tenantCoachId: req.tenantCoachId ?? null,
          ip: req.ip ?? null,
          userAgent: req.userAgent ?? null,
          metadata: { reason: 'role_not_permitted' },
        });
      }
      throw new ForbiddenException({
        error: 'AI_DRAFT_ROLE_FORBIDDEN',
        capability: req.capability,
        message:
          'Only coaches and owners can invoke draft capabilities. The client AI must not reach this gateway path.',
      });
    }

    // ROMANMARK-BE: a Roman message draft holds only text Roman wrote on the
    // server (step 4 below), so a sent message never carries the Roman mark
    // over a caller's own words. A caller-supplied proposed action is refused
    // before any provider call, budget read or draft.
    if (ROMAN_MESSAGE_CAPABILITIES.has(req.capability) && req.proposedActionPayload !== undefined) {
      throw new BadRequestException({ error: 'AI_DRAFT_PAYLOAD_SERVER_WRITTEN', capability: req.capability });
    }

    // #168-4: Roman never drafts a message or a notification to one person
    // across a block (either way, requester or tenant coach): the messaging
    // 403 code, before any budget read, provider call, debit or draft.
    if (ROMAN_MESSAGE_CAPABILITIES.has(req.capability) || req.capability === SEND_NOTIFICATION_CAPABILITY) {
      for (const coach of new Set([req.requester.id, req.tenantCoachId ?? req.requester.id])) {
        if ((await inBlockWith(this.prisma, coach, namedClientIds(req))).size > 0) {
          throw messagingError(HttpStatus.FORBIDDEN, MESSAGING_ERRORS.BLOCKED);
        }
      }
    }

    // B-AIBSUB-126 — Ask AI is not offered to sub-coaches at launch (the
    // status route 404s for them too). Same 404 for every way in (propose,
    // POST /ai/gateway/invoke), before any draft, budget read or provider call.
    if (
      isMwbLiveCreateCapability(req.capability) &&
      this.subCoachScope &&
      (await isSubCoachOfAnotherCoach(this.subCoachScope, req.requester))
    ) {
      throw new NotFoundException();
    }

    const requestId = randomUUID();
    const resolved = this.config.resolve(req.capability);

    // MWB-5 — live-create capabilities are rejected at the capability
    // allow-list BEFORE any AiActionDraft row is created when they are not
    // allowed (e.g. FEATURE_MWB_AI_LIVE_CREATE off, or not in
    // AI_GATEWAY_CAPABILITIES). This is the gateway-level "capability not
    // enabled" refusal the brief (Test matrix #7) requires: a 403 here means a
    // draft is never persisted, so the coach never sees a card for a disabled
    // capability. Other capabilities preserve the historical stub-fallback
    // posture (a disallowed capability silently degrades to the stub) so this
    // narrow gate does not change behaviour for any existing capability.
    if (isMwbLiveCreateCapability(req.capability) && !resolved.capabilityAllowed) {
      throw new ForbiddenException({
        error: 'AI_CAPABILITY_NOT_ENABLED',
        capability: req.capability,
        message:
          'This capability is not enabled. FEATURE_MWB_AI_LIVE_CREATE must be on and the capability allow-listed.',
      });
    }

    const adapter = this.providers.resolve(resolved.provider);
    // Only the server writes this entry: the route never takes provenance from the body.
    const checkInId = checkInRefOf(req.provenance);
    let reusedBody: string | null = null;

    // R2b — whose data is in this request, derived from every client id the
    // gateway can see (never only the caller's declaration). When the
    // request would leave the server (any adapter except the stub), the
    // requester's access to each named client is verified FIRST (404, so the
    // consent answer is never an oracle for someone else's client), then
    // every client's live box-2 grant (403 ai_consent_required).
    const dataSubject = deriveGatewayDataSubject(req);
    if (adapter.name !== 'stub') {
      await this.assertRequesterMayActOn(req);
      await this.egress.assertMaySend(
        dataSubject,
        adapter.name === 'anthropic' ? 'anthropic' : 'perplexity',
        'gateway',
      );
      // CHECKIN-DRAFT-BE: one draft per check-in. Past every gate above, so a re-tap with consent now off is
      // refused, never answered; before the budget and the model, so it costs nothing.
      if (checkInId) {
        const live = await this.liveCheckInDraft(this.prisma, req, checkInId);
        if (live) return this.answerFromLiveDraft(req, live, requestId, adapter.name);
      }
    }

    // Stream 1 — pre-call budget gate. Skip for capabilities not in the
    // metered set (e.g. internal admin probes) and when the gateway is
    // disabled (no real provider call will happen, so no Anthropic cost).
    // The head-coach resolution maps sub-coaches onto their head's budget.
    const budgetCoachId = this.budget
      ? await this.resolveBudgetCoachId(req)
      : null;
    if (
      this.budget &&
      budgetCoachId &&
      resolved.enabled &&
      COACH_AI_METERED_CAPABILITIES.has(req.capability)
    ) {
      // We don't know the exact cost of an Anthropic call until it
      // returns, but the pre-call gate's only job is to refuse when the
      // coach is already AT or OVER the cap. A zero-cost canCharge tells
      // us "is there ANY headroom left?" — enough to draw the 402 line.
      // The atomic post-call recordUsage closes the actual overshoot
      // window.
      const pre = await this.budget.canCharge(budgetCoachId, 0);
      if (pre.budget.actual_used_cents >= pre.budget.total_actual_available_cents) {
        const dto = await this.budget.getBudgetDto(budgetCoachId);
        throw new CoachAiBudgetExhaustedException({
          code: COACH_AI_BUDGET_EXHAUSTED_CODE,
          // CREDIT-PAY-131: a credit pack only where the calling build sells one.
          message: `The AI credits on your coaching account are used up for this month. ${
            creditPacksSoldInCallerApp()
              ? 'Add a credit pack to continue.'
              : poolRenewsSentence(dto.period_end)
          }`,
          pack_options_cents: dto.pack_options_cents,
          custom_pack_bounds_cents: dto.custom_pack_bounds_cents,
          budget: {
            period_end: dto.period_end,
            base_displayed_cents: dto.base_displayed_cents,
            pack_displayed_cents: dto.pack_displayed_cents,
            used_displayed_cents: dto.used_displayed_cents,
            remaining_displayed_cents: dto.remaining_displayed_cents,
          },
        });
      }
    }

    // 1. Redact free-text inputs before they touch any provider client.
    const redacted = this.redaction.redact(req.userMessage ?? '');
    // A3 — role whitelist. Client-supplied conversation history can carry a
    // forged 'system' (or any other) role; passing it through verbatim is a
    // prompt-injection vector — a client could smuggle privileged
    // instructions to the provider. We narrow every history turn to the
    // 'user'/'assistant' pair: anything that is not 'assistant' is demoted
    // to 'user' so its CONTENT is preserved (no silent drop) but it can
    // never reach a provider with a privileged role. The trusted system
    // prompt is supplied separately by the gateway (req.systemPrompt).
    const redactedHistory: AiChatTurn[] = (req.conversationHistory ?? []).map(
      (t) => ({
        role: t.role === 'assistant' ? 'assistant' : 'user',
        content: this.redaction.redact(t.content).text,
      }),
    );

    // 2. Build provider request. The system prompt is provided by the
    //    caller (already permission-scoped) and is NOT redacted — the
    //    structured CLIENT_CONTEXT block is built from sanitized fields.
    const turns: AiChatTurn[] = [
      ...redactedHistory,
      { role: 'user', content: redacted.text },
    ];

    // 3. Hash inputs/outputs for the audit row. Real prompt/response
    //    bodies are intentionally NOT persisted.
    const promptHash = sha256(req.systemPrompt + '\n' + turns.map((t) => `${t.role}:${t.content}`).join('\n'));

    let response: AiProviderResponse;
    let errorMsg: string | null = null;
    try {
      response = await adapter.complete({
        capability: req.capability,
        dataSubject,
        systemPrompt: req.systemPrompt,
        turns,
        maxTokens: req.maxTokens ?? 600,
        temperature: req.temperature ?? 0.7,
        requestId,
      });
    } catch (e) {
      // R2b — a consent / egress refusal at send time (grant withdrawn after
      // the pre-flight) sent nothing; never mask it as a stub reply.
      if (isAiEgressRefusal(e)) throw e;
      errorMsg = e instanceof Error ? e.message : String(e);
      this.logger.warn(`Gateway provider call failed (${resolved.provider}): ${errorMsg}`);
      // Fail closed — return the stub even if a real provider blew up,
      // so the caller never sees a 500 from the AI surface.
      response = await this.providers.resolve('stub').complete({
        capability: req.capability,
        dataSubject,
        systemPrompt: req.systemPrompt,
        turns,
        maxTokens: req.maxTokens ?? 600,
        temperature: req.temperature ?? 0.7,
        requestId,
      });
    }

    const responseHash = sha256(response.text);
    // B-AIB2-126 — only the gateway may mark a payload model-authored.
    // ROMANMARK-BE: only the gateway may mark a message draft Roman's text.
    const provenance = (req.provenance ?? []).filter(
      (p) => p.source !== WORKOUT_BUILDER_MODEL_DIFF_SOURCE && p.source !== ROMAN_MESSAGE_SOURCE,
    );
    const redactionSummary = redacted.summary;

    // Stream 1 — post-call atomic usage recording. Runs ONLY when the
    // provider call actually executed (no recording on stub fallback —
    // that path didn't hit Anthropic and so has no cost) AND when the
    // capability is in the metered set. The actual cost is derived from
    // the provider's token estimates; we fall back to a conservative
    // default (5 cents) when the provider didn't return estimates so a
    // metering gap can't silently leak through.
    if (
      this.budget &&
      budgetCoachId &&
      response.enabled &&
      COACH_AI_METERED_CAPABILITIES.has(req.capability) &&
      !errorMsg
    ) {
      const actualCostCents = estimateAnthropicCostCents(response);
      try {
        const debit = await this.budget.recordUsage({
          coachId: budgetCoachId,
          actualCostCents,
          capability: req.capability,
          contextId: req.subjectUserId ?? null,
        });
        // B1 (LN-SOL-D-131): a call that costs more than the credit left is
        // refused by recordUsage. Take what is left instead, as
        // CoachAIService.recordSpend does, so the pool reaches empty and the
        // next call gets the 402 before any provider request.
        if (!debit.recorded) {
          const { budget } = await this.budget.canCharge(budgetCoachId, 0);
          const rest = budget.total_actual_available_cents - budget.actual_used_cents;
          if (rest > 0) {
            await this.budget.recordUsage({
              coachId: budgetCoachId,
              actualCostCents: Math.min(rest, actualCostCents),
              capability: req.capability,
              contextId: req.subjectUserId ?? null,
            });
          }
        }
      } catch (err) {
        // Best-effort: a budget write failure must not 500 the AI surface
        // (the work already completed). Log + continue. The audit row
        // below will still capture the request so reconciliation jobs
        // can replay against billable activity.
        this.logger.error(
          `Budget recordUsage failed for capability=${req.capability}: ${(err as Error).message}`,
        );
      }
    }

    // 4. Approval workflow. If the capability requires human approval,
    //    or if the gateway is in stub mode (no real model behind the
    //    output), the caller must treat the output as a draft.
    const approvalRequired = resolved.requireApproval;
    let approvalDraftId: string | null = null;
    let approvalStatus: AiGatewayResult['approvalStatus'] = 'not_required';

    // B-AIB2-126 — model-authored payload (validated by the caller's resolver).
    let modelPayload: Record<string, unknown> | null | undefined;
    if (req.resolveProposedAction) {
      modelPayload = await req.resolveProposedAction(response, { providerFailed: errorMsg !== null });
      if (modelPayload) provenance.push({ source: WORKOUT_BUILDER_MODEL_DIFF_SOURCE, hash: sha256(JSON.stringify(modelPayload)), count: 1 });
    }
    // ROMANMARK-BE: a Roman reply draft is the model's own reply to the named
    // client, written here. No draft when no model ran (the stub's text, a
    // provider failure) or no client is named; a wearable message draft comes
    // only from POST /v1/wearables/insights/approve, never from here.
    if (ROMAN_MESSAGE_CAPABILITIES.has(req.capability)) {
      const romanWrote =
        req.capability === COACH_MESSAGE_CAPABILITY && response.enabled && errorMsg === null && !!req.subjectUserId;
      modelPayload = romanWrote ? (modelPayload ?? { clientId: req.subjectUserId, body: response.text.trim() }) : null;
      if (modelPayload) provenance.push({ source: ROMAN_MESSAGE_SOURCE, hash: sha256(JSON.stringify(modelPayload)), count: 1 });
    }

    if (approvalRequired && modelPayload !== null) {
      // PR AI-3 (PRODUCT-1): validate capability-specific payload BEFORE
      // persisting the draft. This shifts the failure earlier — a malformed
      // payload never lands in the database, so the coach never sees a
      // broken draft card. Each capability that has a materialiser also
      // owns its schema; capabilities without a materialiser fall through
      // to the legacy behaviour (any-shape payload accepted) so we don't
      // break paths that haven't migrated yet.
      const proposedPayload = modelPayload ?? req.proposedActionPayload ?? { reply: response.text };
      // Stream 2 — capability-specific payload validation BEFORE the
      // draft row is persisted. Mirrors PR AI-3's pattern for
      // coach_message and adds the three Stream 2 capabilities. A
      // malformed payload never lands in the database, so the coach
      // never sees a broken draft card.
      const PAYLOAD_VALIDATORS: Record<string, (raw: unknown) => unknown> = {
        [COACH_MESSAGE_CAPABILITY]: assertCoachMessagePayload,
        [ASSIGN_WORKOUT_CAPABILITY]: assertAssignWorkoutPayload,
        [ASSIGN_MEAL_PLAN_CAPABILITY]: assertAssignMealPlanPayload,
        [SEND_NOTIFICATION_CAPABILITY]: assertSendNotificationPayload,
        [CREATE_WORKOUT_PLAN_CAPABILITY]: assertCreateWorkoutPlanPayload,
        [EDIT_WORKOUT_PLAN_CAPABILITY]: assertEditWorkoutPlanPayload,
      };
      const validator = PAYLOAD_VALIDATORS[req.capability];
      if (validator) {
        try {
          validator(proposedPayload);
        } catch (err) {
          if (err instanceof ZodError) {
            throw new BadRequestException({
              error: 'AI_DRAFT_PAYLOAD_INVALID',
              capability: req.capability,
              issues: err.issues.map((i) => ({
                path: i.path.join('.'),
                message: i.message,
                code: i.code,
              })),
            });
          }
          throw err;
        }
      }
      const write = (db: Prisma.TransactionClient) => db.aiActionDraft.create({
        data: {
          capability: req.capability,
          status: 'pending',
          requester_id: req.requester.id,
          subject_user_id: req.subjectUserId ?? null,
          tenant_coach_id: req.tenantCoachId ?? null,
          payload: proposedPayload as Prisma.InputJsonValue,
          rationale: response.text.slice(0, 1000),
          redacted_inputs: redactionSummary as unknown as Prisma.InputJsonValue,
          provenance: provenance as unknown as Prisma.InputJsonValue,
          expires_at: new Date(Date.now() + 7 * 24 * 60 * 60 * 1000),
        },
      });
      // Owner decision 17: the access check above runs again at write time, so
      // a draft finished after its client moved is not saved for the old coach.
      // (Stub mode makes no model call and skips that check.)
      const draft =
        adapter.name === 'stub'
          ? await write(this.prisma)
          : await this.prisma.$transaction(async (tx) => {
              await lockClientsForDraftWrite(tx, namedClientIds(req));
              await this.assertRequesterMayActOn(req, tx);
              if (checkInId) {
                // CHECKIN-DRAFT-BE: the client lock above is FOR SHARE, so two first taps both pass it. This one is exclusive.
                await tx.$queryRaw`SELECT "id" FROM "CheckIn" WHERE "id" = ${checkInId} FOR NO KEY UPDATE`;
                const live = await this.liveCheckInDraft(tx, req, checkInId);
                if (live) {
                  reusedBody = assertCoachMessagePayload(live.payload).body;
                  return live;
                }
              }
              return write(tx);
            });
      approvalDraftId = draft.id;
      approvalStatus = 'pending';
    }

    // 5. Audit row — best-effort write. If audit insertion fails the
    //    request still returns successfully to the caller, but an error
    //    is logged so ops can investigate. (Same posture AuditService
    //    uses — a transient outage in the audit table must not 500
    //    every AI surface.)
    let auditId = '';
    try {
      const audit = await this.prisma.aiRequestAudit.create({
        data: {
          request_id: requestId,
          capability: req.capability,
          requester_id: req.requester.id,
          requester_role: req.requester.role,
          subject_user_id: req.subjectUserId ?? null,
          tenant_coach_id: req.tenantCoachId ?? null,
          provider: response.provider,
          model: response.model,
          enabled: response.enabled,
          context_source_count: provenance.length,
          context_source_refs: provenance as unknown as Prisma.InputJsonValue,
          redactions_applied: redactionSummary as unknown as Prisma.InputJsonValue,
          prompt_token_estimate: response.promptTokenEstimate ?? null,
          response_token_estimate: response.responseTokenEstimate ?? null,
          prompt_hash: promptHash,
          response_hash: responseHash,
          approval_status: approvalStatus,
          approval_draft_id: approvalDraftId,
          error: errorMsg,
          ip: req.ip ?? null,
          user_agent: req.userAgent ?? null,
          metadata: ({
            resolved_reason: resolved.reason ?? null,
            provider_meta: response.meta ?? null,
          } as unknown) as Prisma.InputJsonValue,
        },
      });
      auditId = audit.id;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      this.logger.error(`AI audit write failed for capability=${req.capability}: ${msg}`);
    }

    return {
      requestId,
      auditId,
      approvalDraftId,
      approvalRequired,
      approvalStatus,
      enabled: response.enabled,
      provider: response.provider,
      model: response.model,
      reply: reusedBody ?? response.text,
      redactionsApplied: redactionSummary,
      provenance,
      // Caller MUST mark output as draft if either: no real model ran,
      // or the capability requires human approval. The two combine.
      draftMode: !response.enabled || approvalRequired,
    };
  }

  /**
   * CHECKIN-DRAFT-BE: this coach's live draft replying to this check-in, matched in code on the bounded pending rows.
   * FIX-1234R1: live only while written from the check-in as it is now (the hash the controller has just built).
   */
  private async liveCheckInDraft(db: Prisma.TransactionClient, req: AiGatewayRequest, checkInId: string) {
    const now = checkInHashOf(req.provenance);
    const rows = await db.aiActionDraft.findMany({
      where: {
        capability: req.capability,
        status: 'pending',
        tenant_coach_id: req.tenantCoachId ?? null,
        subject_user_id: req.subjectUserId ?? null,
      },
      select: { id: true, payload: true, provenance: true, redacted_inputs: true },
      orderBy: { created_at: 'desc' },
      take: 200,
    });
    return rows.find((row) => checkInRefOf(row.provenance) === checkInId && now !== null && checkInHashOf(row.provenance) === now) ?? null;
  }

  /** The answer a first tap got, for the same draft: no model call, spend or new row. */
  private async answerFromLiveDraft(
    req: AiGatewayRequest,
    live: { id: string; payload: Prisma.JsonValue; redacted_inputs: Prisma.JsonValue },
    requestId: string,
    adapterName: string,
  ): Promise<AiGatewayResult> {
    const audit = await this.prisma.aiRequestAudit.findFirst({
      where: { approval_draft_id: live.id },
      orderBy: { created_at: 'asc' },
      select: { id: true, request_id: true, provider: true, model: true },
    });
    return {
      requestId: audit?.request_id ?? requestId,
      auditId: audit?.id ?? '',
      approvalDraftId: live.id,
      approvalRequired: true,
      approvalStatus: 'pending',
      enabled: true,
      provider: audit?.provider ?? adapterName,
      model: audit?.model ?? '',
      reply: assertCoachMessagePayload(live.payload).body,
      redactionsApplied: Object.assign(this.redaction.emptySummary(), live.redacted_inputs),
      provenance: req.provenance ?? [],
      draftMode: true,
    };
  }

  /**
   * R2b — the requester must be allowed to act on every client the gateway
   * derived from `subjectUserId` / the proposed payload before any consent
   * state is consulted. Owners: allowed. Coaches: a current client (role
   * student) on their direct roster (User.coach_id), or in an open
   * SubCoachAssignment while that client is still on the assignment's head
   * coach's roster (a coach move leaves the delegation open); a coach row's
   * coach_id is never a roster link (AIBUDGET B1). A client: only itself.
   * Anything else is the same opaque 404 the /coach/* routes use.
   * `dataClientIds` are excluded: those callers scope them (cohort-bounded).
   * `db`: the draft write passes its transaction, so the re-check reads on
   * the connection that holds the client-row locks (owner decision 17).
   */
  private async assertRequesterMayActOn(
    req: AiGatewayRequest,
    db: Prisma.TransactionClient = this.prisma,
  ): Promise<void> {
    const named = namedClientIds(req).filter((id) => id !== req.requester.id);
    if (named.length === 0 || req.requester.role === 'owner') return;
    const notFound = () =>
      new NotFoundException({ code: 'client_not_found', message: 'Client not found.' });
    if (req.requester.role !== 'coach') throw notFound();
    const direct = await db.user.findMany({
      where: { id: { in: named }, role: 'student', coach_id: req.requester.id },
      select: { id: true },
    });
    const allowed = new Set(direct.map((u) => u.id));
    const rest = named.filter((id) => !allowed.has(id));
    if (rest.length > 0) {
      const delegated = await db.subCoachAssignment.findMany({
        where: {
          sub_coach_id: req.requester.id,
          client_id: { in: rest },
          unassigned_at: null,
          client: { role: 'student' },
        },
        select: { client_id: true, head_coach_id: true },
      });
      const onRoster = delegated.length === 0 ? [] : await db.user.findMany({
        where: { OR: delegated.map((d) => ({ id: d.client_id, coach_id: d.head_coach_id })) },
        select: { id: true },
      });
      for (const u of onRoster) allowed.add(u.id);
    }
    if (named.some((id) => !allowed.has(id))) throw notFound();
  }

  /**
   * Resolve the pool (a head coach's CoachAIBudget) this request debits.
   * CoachAIBudgetService.resolveHeadCoachId folds a coach with an active
   * team seat into their head coach; everyone else keeps their own pool.
   *
   * Priority order:
   *   1. `tenantCoachId` if the caller stamped it (every coach-side caller
   *      does).
   *   2. The subject: a client draws on their coach's pool, a coach or owner
   *      on their own. Only a client's `coach_id` picks a pool. On a coach
   *      row it is legacy data, an old guest-checkout stamp or a removed
   *      sub-coach's old head coach, so it never does.
   *   3. The requester themselves when they are a coach or owner.
   *
   * Returns null when none of the above apply — the gateway treats null
   * as "no budget to charge" and skips metering for the call. The
   * structured log on the audit row still captures the requester so
   * out-of-band reconciliation is possible.
   */
  private async resolveBudgetCoachId(
    req: AiGatewayRequest,
  ): Promise<string | null> {
    if (!this.budget) return null;
    if (req.tenantCoachId) {
      return this.budget.resolveHeadCoachId(req.tenantCoachId);
    }
    if (req.subjectUserId) {
      // Role first: a coach's own coach_id never picks the pool (AIBUDGET).
      const subject = await this.prisma.user
        .findUnique({
          where: { id: req.subjectUserId },
          select: { id: true, role: true, coach_id: true },
        })
        .catch(() => null);
      if (subject && subject.role !== 'student') {
        return this.budget.resolveHeadCoachId(subject.id);
      }
      if (subject?.coach_id) {
        return this.budget.resolveHeadCoachId(subject.coach_id);
      }
    }
    if (req.requester.role === 'coach' || req.requester.role === 'owner') {
      return this.budget.resolveHeadCoachId(req.requester.id);
    }
    return null;
  }

  getStatus(): AiGatewayStatus {
    const ALL_CAPABILITIES = [
      'coach_brief_draft',
      'client_path_summary',
      'check_in_summary',
      'food_log_explain',
      // AIB-4 — the two workout builder capabilities (listed only while
      // FEATURE_MWB_AI_LIVE_CREATE is on and they are in the allow-list).
      ...MWB_LIVE_CREATE_CAPABILITIES,
    ];
    // Resolve config against the first known capability to get provider/enabled state.
    const resolved = this.config.resolve(ALL_CAPABILITIES[0]);
    const provider = resolved.provider;
    const gatewayEnabled = this.config.resolve('__status_probe__').enabled === true
      || ALL_CAPABILITIES.some((cap) => this.config.resolve(cap).enabled);
    const availableCapabilities = ALL_CAPABILITIES.filter(
      (cap) => this.config.resolve(cap).capabilityAllowed,
    );
    const degradedReason: string | null = !gatewayEnabled
      ? (resolved.reason ?? 'gateway_disabled')
      : null;
    return {
      available: gatewayEnabled,
      provider,
      capabilities: availableCapabilities,
      degraded_reason: degradedReason,
    };
  }
}

export interface AiGatewayStatus {
  available: boolean;
  provider: string;
  capabilities: string[];
  degraded_reason: string | null;
}

// R2b — payload keys that name the client an approved draft would act on
// (coach_message, assign_*, send_notification: clientId; MWB-5
// create_workout_plan: target_client_id).
const PAYLOAD_CLIENT_ID_KEYS = ['clientId', 'client_id', 'target_client_id'] as const;

/** Client ids named by subjectUserId or the proposed payload. */
function namedClientIds(req: AiGatewayRequest): string[] {
  const ids: string[] = [];
  const isStaff = req.requester.role === 'coach' || req.requester.role === 'owner';
  if (req.subjectUserId) {
    // A coach/owner asking about their own scope is not client data.
    if (!(isStaff && req.subjectUserId === req.requester.id)) ids.push(req.subjectUserId);
  } else if (!isStaff) {
    // A client with no explicit subject is asking about themself.
    ids.push(req.requester.id);
  }
  const payload = req.proposedActionPayload;
  if (payload && typeof payload === 'object') {
    for (const key of PAYLOAD_CLIENT_ID_KEYS) {
      const v = (payload as Record<string, unknown>)[key];
      if (typeof v === 'string' && v.length > 0) ids.push(v);
    }
  }
  return [...new Set(ids)];
}

/**
 * R2b — the gateway's data subject: every named client plus the caller's
 * declared `dataClientIds`. Strictest wins: any client id makes it client
 * data. Exported for the gateway spec.
 */
export function deriveGatewayDataSubject(req: AiGatewayRequest): AiDataSubject {
  const ids = [...new Set([...namedClientIds(req), ...(req.dataClientIds ?? [])])].filter(
    (id) => typeof id === 'string' && id.length > 0,
  );
  const isStaff = req.requester.role === 'coach' || req.requester.role === 'owner';
  // COACH-AI-CONSENT: a coach or owner's request also needs their own grant.
  const coachId = isStaff ? req.requester.id : undefined;
  if (ids.length === 0) return noClientDataSubject('coach_own_scope', coachId);
  return clientDataSubject(ids, isStaff ? 'coach' : 'client', 'base', coachId);
}

// B-AIB2-126 — provenance source of a payload the model wrote via `resolveProposedAction`. Callers cannot set it (stripped above).
export const WORKOUT_BUILDER_MODEL_DIFF_SOURCE = 'workout_builder_model_diff';

function sha256(s: string): string {
  return createHash('sha256').update(s, 'utf8').digest('hex');
}

// Map an AiProviderResponse to an estimated Anthropic cost in cents.
//
// Strategy: prefer the explicit token estimates when the provider
// returned them (Anthropic SDK surfaces input_tokens + output_tokens on
// the response), price them at the coach AI model's list price
// (INPUT/OUTPUT_USD_PER_MTOK in coach-ai.constants), exact: the coach pool
// rounds once per period (CREDIT-METER-130), not on every call.
//
// When estimates are missing (stub adapter, future providers) fall back
// to a conservative default of 5 cents per call so the meter never
// silently undercounts a real call. The metering is approximate by
// design — the operator dashboard compares the sum of recordUsage cents
// against the actual Anthropic invoice and flags drift.
function estimateAnthropicCostCents(response: AiProviderResponse): number {
  const promptTok = response.promptTokenEstimate ?? null;
  const responseTok = response.responseTokenEstimate ?? null;
  if (promptTok === null && responseTok === null) {
    // Conservative default — favours over-counting on missing data.
    return 5;
  }
  // B-ROMANIQ-125: the coach AI model's list price (was a hard-coded $3 / $15).
  const cents = coachAiCostCents(promptTok ?? 0, responseTok ?? 0);
  // A real call that reported no usage keeps the 1-cent floor it always had.
  return cents > 0 ? cents : 1;
}
