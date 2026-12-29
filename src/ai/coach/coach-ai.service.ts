import {
  BadRequestException,
  ConflictException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
  ServiceUnavailableException,
  UnprocessableEntityException,
} from '@nestjs/common';
import { Prisma, type AIDraft } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { AnthropicAdapter } from '../adapters/anthropic.adapter';
import { ClientContextService } from '../context/client-context.service';
import { CoachAIStateService } from './coach-ai-state.service';
import { clientDataSubject } from '../../ai-egress/ai-egress.types';
import { COACH_AI_CAPABILITIES, COACH_AI_MODEL, coachAiCostCents } from './coach-ai.constants';
import {
  PROGRAM_TRAINING_DAYS_MAX,
  programAnswerTokens,
  WorkoutProgramPrompt,
  WorkoutProgramInput,
  WorkoutProgramPayload,
} from '../prompts/workout-program.prompt';
import { MealPlanPrompt, MealPlanInput, MealPlanPayload } from '../prompts/meal-plan.prompt';
import {
  ClientInsightPrompt,
  ClientInsightInput,
  ClientInsightPayload,
} from '../prompts/client-insight.prompt';
import { ClientContext } from '../context/client-context.types';
import { MealPlansService } from '../../meal-plans/meal-plans.service';
import { WorkoutBuilderService } from '../../workout-builder/workout-builder.service';
import { WorkoutType } from '../../workout-builder/workout-builder.dto';
import { CoachAIBudgetService } from '../../ai-credits/coach-ai-budget.service';
import { CoachAiBudgetExhaustedException } from '../../ai-credits/budget-exhausted.exception';
import {
  COACH_AI_BUDGET_EXHAUSTED_CODE,
  COACH_AI_METERED_CAPABILITIES,
} from '../../ai-credits/ai-credits.constants';
import { resolveRecipientTimeZone } from '../../notifications/recipient-timezone';
import { aiProgramStartIso } from './ai-program-start';
import { aiWeekNotes } from './ai-week-notes';
import { WorkoutContextService, WorkoutContextV2 } from '../context/workout-context.service';
import {
  applyProgramSafety,
  toInjuryAreas,
} from '../gateway/workout-builder/training-substitutions';
import { ConsentScope, ConsentService } from '../../consent/consent.service';
import { coachSharingCheck } from '../../consent/coach-sharing-gate';
import { lockClientsForDraftWrite } from '../../coach/moved-client-drafts';
import { unitOf } from '../../workout-builder/plan-exercise-fields';
import { rowOf } from '../../workout/same-exercise';
import { inBlockWith } from '../../messaging/block-pair';

/** B-872-SOL-H-131-1 — the Coach sharing switches a stored weekly insight can hold logs of. */
const INSIGHT_SHARING_SCOPES: readonly string[] = [
  ConsentScope.FITNESS_BODY_METRICS,
  ConsentScope.FITNESS_FOOD_MACROS,
  ConsentScope.FITNESS_WORKOUTS,
  ConsentScope.FITNESS_HABITS_PROGRESS,
];

/** The program does not fit into one answer. The phone shows the message of a 4xx word for word. */
const programTooLong = () =>
  new UnprocessableEntityException({
    code: 'ai_program_too_long',
    message:
      'This program is too long to write in one go. Choose fewer weeks or fewer days a week, then generate again.',
  });

/** Up to 56 days go on the calendar at once: the limits the other two program paths have, not the default 5 seconds. */
const PROGRAM_CALENDAR_LIMITS = { maxWait: 10_000, timeout: 30_000 };

/** One AI day made into a plan: 0-based week and day offsets, and its week's note to the client (AI-WEEK-NOTE-BE). */
type DayPlan = { id: string; week_index: number; day_index: number; client_note?: string };

/** COACH-AI-GATE-130 — which of the client's logs they share with the coach (Settings > Privacy > Coach sharing). */
export interface CoachSharing {
  weighIns: boolean;
  food: boolean;
  workouts: boolean;
  checkIns: boolean;
}

/**
 * COACH-AI-GATE-130 — the snapshot a Coach AI draft may send and store: each log the client keeps from the
 * coach is emptied. Profile goals, diet, equipment and injuries stay (no switch covers them; the safety pass needs injuries).
 */
export function coachScopedContext(ctx: ClientContext, s: CoachSharing): ClientContext {
  if (s.weighIns && s.food && s.workouts && s.checkIns) return ctx;
  const noFood = {
    calories: 0,
    protein_g: 0,
    carbs_g: 0,
    fat_g: 0,
    remaining_calories: null,
    remaining_protein_g: null,
    pct_calories: null,
  };
  return {
    ...ctx,
    profile: s.weighIns
      ? ctx.profile
      : { ...ctx.profile, height_cm: null, current_weight_lbs: null, target_weight_lbs: null },
    weight_trend_90d: s.weighIns ? ctx.weight_trend_90d : [],
    today: s.food ? ctx.today : { date: ctx.today.date, ...noFood },
    food_log_totals_last_7d: s.food
      ? ctx.food_log_totals_last_7d
      : { days_logged: 0, avg_calories: 0, avg_protein_g: 0, avg_carbs_g: 0, avg_fat_g: 0 },
    recent_workout_assignments: s.workouts ? ctx.recent_workout_assignments : [],
    recent_check_ins: s.checkIns ? ctx.recent_check_ins : [],
  };
}

/** COACH-AI-GATE-130 — the same for the workout context: logged sets and adherence (Workouts), check-ins. */
export function coachScopedWorkoutContext(
  w: WorkoutContextV2 | null,
  s: CoachSharing,
): WorkoutContextV2 | null {
  const c = w?.client;
  if (!w || !c || (s.workouts && s.checkIns)) return w;
  const { history_6w, adherence_pct_4w, check_ins } = c;
  return {
    ...w,
    client: {
      ...c,
      ...(s.workouts
        ? { history_6w, adherence_pct_4w }
        : { history_6w: [], adherence_pct_4w: null }),
      check_ins: s.checkIns ? check_ins : [],
    },
  };
}

/** COACH-AI-GATE-130 — tells the model the empty fields are private, not missing. Empty when all is shared. */
export function notSharedNote(s: CoachSharing): string {
  const labels = [
    s.weighIns ? '' : 'weigh-ins',
    s.food ? '' : 'food logs',
    s.workouts ? '' : 'workout logs',
    s.checkIns ? '' : 'check-ins and habits',
  ];
  const list = labels.filter(Boolean).join(', ');
  if (!list) return '';
  return `\n\nNOT_SHARED_WITH_COACH: ${list}. The client keeps these from the coach, so those fields are empty because they are not shared, not because nothing was logged. Do not describe, estimate or guess them.`;
}

// Coach AI v1 — orchestration service.
//
// Each generate* method:
//   1. Asserts CoachAIStateService.isReady() — else throws 503 ai_disabled.
//   2. Asserts coach owns the client (else 404 — same opacity convention
//      as the rest of /coach/* in this codebase).
//   3. Builds a snapshot via ClientContextService.build().
//   4. Refuses with 402 COACH_AI_BUDGET_EXHAUSTED when the coach AI pool
//      (head coach's pool for a sub-coach) is used up (B-AIB1-125).
//   5. Calls AnthropicAdapter.completeStructured with the right prompt and
//      debits the call's cost from the pool.
//   6. Writes an AIDraft row in DRAFT status.
//
// Approval flow materializes downstream rows: WORKOUT_PROGRAM -> a
// WorkoutPlan + WorkoutPlanExercise[]; MEAL_PLAN -> MealPlan; INSIGHT ->
// no-op (status just flips to APPROVED so the coach console can mark
// the insight as "shared with client").

@Injectable()
export class CoachAIService {
  private readonly logger = new Logger(CoachAIService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly state: CoachAIStateService,
    private readonly anthropic: AnthropicAdapter,
    private readonly ctxSvc: ClientContextService,
    private readonly mealPlans: MealPlansService,
    private readonly workouts: WorkoutBuilderService,
    // B-AIB1-125 — coach AI credit pool. @Optional() so unit tests that build
    // the service without it keep compiling; AiCreditsModule is @Global, so
    // production DI always provides it.
    @Optional() private readonly budget?: CoachAIBudgetService,
    // B-AIB3-126 — per-client workout context v2 (history, adherence, check-ins, recovery, coach style).
    @Optional() private readonly workoutContext?: WorkoutContextService,
    // COACH-AI-GATE-130 — Coach sharing switches; no @Optional() (see coach-sharing-gate.ts).
    private readonly consent?: ConsentService,
  ) {}

  /** COACH-AI-GATE-130 — the client's Coach sharing switches for this coach (owner passes). */
  private async coachSharing(coachId: string, clientId: string): Promise<CoachSharing> {
    const sharing = await coachSharingCheck(this.consent, this.prisma, coachId);
    const on = async (scope: string) => (await sharing(scope, [clientId])).length === 1;
    const [weighIns, food, workouts, checkIns] = await Promise.all([
      on(ConsentScope.FITNESS_BODY_METRICS),
      on(ConsentScope.FITNESS_FOOD_MACROS),
      on(ConsentScope.FITNESS_WORKOUTS),
      on(ConsentScope.FITNESS_HABITS_PROGRESS),
    ]);
    return { weighIns, food, workouts, checkIns };
  }

  /**
   * B-AIB1-125 — the same pre-call gate AiGatewayService.invoke runs: refuse
   * when the pool is already at or over its ceiling (402 with the structured
   * body the mobile hard-pause modal reads). Returns the pool owner id to
   * debit after the call, or null when the capability is not metered.
   */
  private async assertBudget(coachId: string, capability: string): Promise<string | null> {
    if (!this.budget || !COACH_AI_METERED_CAPABILITIES.has(capability)) return null;
    const budgetCoachId = await this.budget.resolveHeadCoachId(coachId);
    const pre = await this.budget.canCharge(budgetCoachId, 0);
    if (pre.budget.actual_used_cents < pre.budget.total_actual_available_cents) {
      return budgetCoachId;
    }
    const dto = await this.budget.getBudgetDto(budgetCoachId);
    // CoachAiSection shows `message` verbatim, so it is product copy here:
    // specific, and no purchase wording (the iOS app sells no AI credits).
    throw new CoachAiBudgetExhaustedException({
      code: COACH_AI_BUDGET_EXHAUSTED_CODE,
      message:
        'AI credits for this period are used up, so nothing was generated. Credits renew at the start of the next period.',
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

  /**
   * B-AIB1-125 — debit the provider call's actual cost (the coach AI list
   * price, exact: CREDIT-METER-130; AICallLog keeps whole cents).
   * The call already happened, so a failed write is logged, never thrown at
   * the coach (same posture as the gateway).
   *
   * FIX-AIB-125 (B-805-1): when the pool cannot absorb the whole cost,
   * consume what is left (B-668-1 pattern in RomanService.debitCoachPool),
   * so the pool reads used up and the next generation gets the 402 instead
   * of another free call on the same remainder.
   */
  private async recordSpend(
    budgetCoachId: string | null,
    capability: string,
    clientId: string,
    tokensIn: number,
    tokensOut: number,
  ): Promise<void> {
    if (!this.budget || !budgetCoachId) return;
    const actualCostCents = coachAiCostCents(tokensIn, tokensOut);
    try {
      const debit = await this.budget.recordUsage({
        coachId: budgetCoachId,
        actualCostCents,
        capability,
        contextId: clientId,
      });
      if (debit.recorded) return;
      const { budget } = await this.budget.canCharge(budgetCoachId, 0);
      const rest = budget.total_actual_available_cents - budget.actual_used_cents;
      this.logger.warn(
        `Coach AI pool short for capability=${capability} cents=${actualCostCents} rest=${rest}`,
      );
      if (rest > 0) {
        await this.budget.recordUsage({
          coachId: budgetCoachId,
          actualCostCents: Math.min(rest, actualCostCents),
          capability,
          contextId: clientId,
        });
      }
    } catch (err) {
      // Error name only: exception text can carry personal data
      // (test/privacy/no-pii-in-logs.spec.ts).
      this.logger.error(
        `Budget recordUsage failed for capability=${capability} (err=${err instanceof Error ? err.name : 'unknown'})`,
      );
    }
  }

  private assertReady(): void {
    if (!this.state.isReady()) {
      throw new ServiceUnavailableException({
        error: 'ai_disabled',
        action: 'set ANTHROPIC_API_KEY in Fly secrets',
      });
    }
  }

  /**
   * MWB-1 (§7.2): widen the AI-path client gate from head-coach-only to
   * head-coach OR open sub-coach, so a sub-coach can drive AI generation for
   * clients delegated to them — identical scope to the human assign path.
   * Delegates to WorkoutBuilderService.assertCanAccessClient (the single
   * source of truth) but preserves the /coach/* opacity convention: any
   * access failure (Forbidden or missing) surfaces as 404 'Client not found'
   * rather than leaking whether the client exists. `tx`: a draft write's
   * transaction, so the re-check reads on the connection that holds the lock.
   */
  private async assertCoachOwnsClient(
    coachId: string,
    clientId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    try {
      await this.workouts.assertCanAccessClient(coachId, clientId, tx);
    } catch {
      throw new NotFoundException('Client not found');
    }
  }

  /** The same gate as a yes/no, for reads that must hide rather than refuse. */
  private reachesClient(coachId: string, clientId: string): Promise<boolean> {
    return this.assertCoachOwnsClient(coachId, clientId).then(
      () => true,
      () => false,
    );
  }

  async generateWorkoutProgram(
    coachId: string,
    input: { clientId: string } & WorkoutProgramInput,
  ): Promise<{ draftId: string; payload: WorkoutProgramPayload }> {
    this.assertReady();
    await this.assertCoachOwnsClient(coachId, input.clientId);
    // Credits and consent guard spending and sending; a size refused here does neither.
    const trainingDays = input.weeks * input.daysPerWeek;
    if (trainingDays > PROGRAM_TRAINING_DAYS_MAX) throw programTooLong();
    const budgetCoachId = await this.assertBudget(coachId, COACH_AI_CAPABILITIES.WORKOUT_PROGRAM);
    const sharing = await this.coachSharing(coachId, input.clientId);
    const ctx = coachScopedContext(await this.ctxSvc.build(input.clientId, coachId), sharing);
    const workoutCtx = coachScopedWorkoutContext(
      await this.loadWorkoutContext(coachId, input.clientId),
      sharing,
    );
    const injuries = workoutCtx?.client?.injuries ?? toInjuryAreas(ctx.profile?.injuries);
    const prompt = WorkoutProgramPrompt;
    const result = await this.anthropic.completeStructured<WorkoutProgramPayload>(
      {
        system: prompt.system,
        user:
          prompt.buildUser(ctx, {
            weeks: input.weeks,
            daysPerWeek: input.daysPerWeek,
            focus: input.focus,
            notes: input.notes,
            injuryAreas: injuries,
            workoutContext: workoutCtx ?? undefined,
          }) + notSharedNote(sharing),
      },
      prompt.validate,
      {
        capability: COACH_AI_CAPABILITIES.WORKOUT_PROGRAM,
        coachId,
        clientId: input.clientId,
        // R2b — the client's live box-2 grant is required (after the
        // ownership check above, so the refusal is no cross-tenant oracle).
        dataSubject: clientDataSubject(input.clientId, 'coach', 'base', coachId),
        surface: 'coach_ai.workout_program',
        maxTokens: programAnswerTokens(input.weeks, input.daysPerWeek),
        cutOffError: ({ why, tokensOut, latencyMs }) => {
          // Numbers only: never a word of the answer, of the coach or of the client.
          this.logger.warn(
            `Program not whole: ${why}, training_days=${trainingDays} tokens=${tokensOut ?? 'unknown'} ms=${latencyMs}`,
          );
          return programTooLong();
        },
      },
    );
    // B-AIB3-126 — server-side pass: injury substitutions + hard bounds, before the draft is stored or shown.
    if (Array.isArray(result.data?.days)) {
      const lastWeightById = new Map(
        (workoutCtx?.client?.history_6w ?? []).flatMap((h) =>
          h.last_weight_lbs ? [[h.id, h.last_weight_lbs] as const] : [],
        ),
      );
      const report = applyProgramSafety(result.data.days, {
        injuries,
        coachText: `${input.focus ?? ''} ${input.notes ?? ''}`,
        lastWeightById,
        experience: workoutCtx?.client?.experience ?? ctx.profile?.workout_experience ?? null,
      });
      const list = (rows: Array<{ name: string; area: string }>) =>
        [...new Set(rows.map((r) => `${r.name} (${r.area.replace(/_/g, ' ')})`))]
          .slice(0, 5)
          .join(', ');
      const notPicked = (why: 'advanced' | 'coach_only') =>
        [
          ...new Set(
            report.notPicked
              .filter((r) => r.why === why)
              .map((r) => `${r.from} (${r.to ? `now ${r.to}` : 'left out'})`),
          ),
        ]
          .slice(0, 5)
          .join(', ');
      const [advanced, coachOnly] = [notPicked('advanced'), notPicked('coach_only')];
      const notes = [
        result.data.coach_notes ?? '',
        report.removed.length
          ? `Removed for the client's limitations: ${list(report.removed)}.`
          : '',
        report.kept.length
          ? `Kept at the coach's request despite the client's limitations: ${list(report.kept)}.`
          : '',
        advanced ? `Swapped, because these need an advanced client: ${advanced}.` : '',
        coachOnly ? `Swapped, because only a coach picks these: ${coachOnly}.` : '',
      ];
      result.data.coach_notes = notes.filter(Boolean).join(' ');
    }
    await this.recordSpend(
      budgetCoachId,
      COACH_AI_CAPABILITIES.WORKOUT_PROGRAM,
      input.clientId,
      result.tokensIn,
      result.tokensOut,
    );
    const draft = await this.persistDraft(
      coachId,
      input.clientId,
      'WORKOUT_PROGRAM',
      ctx,
      result.modelUsed,
      prompt.version,
      result.data as unknown as Prisma.InputJsonValue,
      result.tokensIn,
      result.tokensOut,
    );
    return { draftId: draft.id, payload: result.data };
  }

  async generateMealPlan(
    coachId: string,
    input: { clientId: string } & MealPlanInput,
  ): Promise<{ draftId: string; payload: MealPlanPayload }> {
    this.assertReady();
    await this.assertCoachOwnsClient(coachId, input.clientId);
    const budgetCoachId = await this.assertBudget(coachId, COACH_AI_CAPABILITIES.MEAL_PLAN);
    const sharing = await this.coachSharing(coachId, input.clientId);
    const ctx = coachScopedContext(await this.ctxSvc.build(input.clientId, coachId), sharing);
    const prompt = MealPlanPrompt;
    const result = await this.anthropic.completeStructured<MealPlanPayload>(
      {
        system: prompt.system,
        user:
          prompt.buildUser(ctx, { days: input.days, notes: input.notes }) + notSharedNote(sharing),
      },
      prompt.validate,
      {
        capability: COACH_AI_CAPABILITIES.MEAL_PLAN,
        coachId,
        clientId: input.clientId,
        // R2b — the client's live box-2 grant is required (after the
        // ownership check above, so the refusal is no cross-tenant oracle).
        dataSubject: clientDataSubject(input.clientId, 'coach', 'base', coachId),
        surface: 'coach_ai.meal_plan',
        maxTokens: 4096,
      },
    );
    await this.recordSpend(
      budgetCoachId,
      COACH_AI_CAPABILITIES.MEAL_PLAN,
      input.clientId,
      result.tokensIn,
      result.tokensOut,
    );
    // Soft check (warn-only at draft time): each day's totals should be
    // within ±10% of prescribed.calories / prescribed.protein_g. The
    // approval flow re-checks before materializing, so a non-compliant
    // draft stays inspectable in DRAFT status.
    this.warnIfMacrosOutOfTolerance(result.data, ctx);
    const draft = await this.persistDraft(
      coachId,
      input.clientId,
      'MEAL_PLAN',
      ctx,
      result.modelUsed,
      prompt.version,
      result.data as unknown as Prisma.InputJsonValue,
      result.tokensIn,
      result.tokensOut,
    );
    return { draftId: draft.id, payload: result.data };
  }

  async generateClientInsight(
    coachId: string,
    input: { clientId: string } & ClientInsightInput,
  ): Promise<{ draftId: string; payload: ClientInsightPayload }> {
    this.assertReady();
    await this.assertCoachOwnsClient(coachId, input.clientId);
    const budgetCoachId = await this.assertBudget(coachId, COACH_AI_CAPABILITIES.INSIGHT);
    const sharing = await this.coachSharing(coachId, input.clientId);
    const { clientId, windowDays = 7 } = input;
    const ctx = coachScopedContext(await this.ctxSvc.build(clientId, coachId, windowDays), sharing);
    const prompt = ClientInsightPrompt;
    const result = await this.anthropic.completeStructured<ClientInsightPayload>(
      {
        system: prompt.system,
        user: prompt.buildUser(ctx, { windowDays }) + notSharedNote(sharing),
      },
      prompt.validate,
      {
        capability: COACH_AI_CAPABILITIES.INSIGHT,
        coachId,
        clientId: input.clientId,
        // R2b — the client's live box-2 grant is required (after the
        // ownership check above, so the refusal is no cross-tenant oracle).
        dataSubject: clientDataSubject(input.clientId, 'coach', 'base', coachId),
        surface: 'coach_ai.insight',
        maxTokens: 1024,
      },
    );
    await this.recordSpend(
      budgetCoachId,
      COACH_AI_CAPABILITIES.INSIGHT,
      input.clientId,
      result.tokensIn,
      result.tokensOut,
    );
    const draft = await this.persistDraft(
      coachId,
      input.clientId,
      'INSIGHT',
      ctx,
      result.modelUsed,
      prompt.version,
      result.data as unknown as Prisma.InputJsonValue,
      result.tokensIn,
      result.tokensOut,
    );
    return { draftId: draft.id, payload: result.data };
  }

  // List DRAFT-status AIDraft rows for this coach, optionally filtered to a
  // single client. Used by the mobile "pending AI drafts" inbox and the
  // post-timeout poll so coaches can recover orphaned drafts when the 120-
  // second mobile timeout fires before the backend finishes generating.
  async listDrafts(coachId: string, opts: { clientId?: string; limit?: number } = {}) {
    const take = Math.min(Math.max(opts.limit ?? 50, 1), 200);
    const drafts = await this.prisma.aIDraft.findMany({
      where: {
        coachId,
        status: 'DRAFT',
        ...(opts.clientId ? { clientId: opts.clientId } : {}),
      },
      orderBy: { createdAt: 'desc' },
      take,
      select: {
        id: true,
        type: true,
        clientId: true,
        status: true,
        modelUsed: true,
        tokensIn: true,
        tokensOut: true,
        costCents: true,
        createdAt: true,
      },
    });
    // A client who moved to another coach takes their drafts out of this inbox.
    const clientIds = [...new Set(drafts.map((d) => d.clientId))];
    const reaches = await Promise.all(clientIds.map((id) => this.reachesClient(coachId, id)));
    const reachable = new Set(clientIds.filter((_, i) => reaches[i]));
    return drafts.filter((d) => reachable.has(d.clientId));
  }

  async getDraft(coachId: string, draftId: string) {
    return this.shareSafe(coachId, await this.loadDraft(coachId, draftId));
  }

  /**
   * B-872-SOL-H-131-1 — a weekly insight stored before its client turned off one of the four Coach
   * sharing switches for this coach comes back without its content: it may describe a log the client
   * now keeps private. A re-grant clears revoked_at, so the insight shows again. The owner account
   * reads every log; hand-built unit tests without ConsentService keep their all-shared fixtures.
   */
  private async shareSafe(coachId: string, draft: AIDraft): Promise<AIDraft> {
    if (draft.type !== 'INSIGHT') return draft;
    if (await this.quotesBlockedAuthor(coachId, draft)) return { ...draft, generatedPayload: null };
    if (!this.consent) return draft;
    // FR-1141 (Sol B4): an insight written before a block, either way, may quote that chat; it comes
    // back without content while the block stands, and whole again once it is lifted.
    const blocked = await this.prisma.userBlock.findFirst({
      where: {
        created_at: { gt: draft.createdAt },
        OR: [
          { blocker_id: coachId, blocked_id: draft.clientId },
          { blocker_id: draft.clientId, blocked_id: coachId },
        ],
      },
      select: { id: true },
    });
    if (blocked) return { ...draft, generatedPayload: null };
    const caller = await this.prisma.user.findUnique({
      where: { id: coachId },
      select: { role: true },
    });
    if (caller?.role === 'owner') return draft;
    const withdrawn = await this.prisma.clientCoachConsent.findFirst({
      where: {
        coach_id: coachId,
        client_id: draft.clientId,
        scope: { in: [...INSIGHT_SHARING_SCOPES] },
        revoked_at: { gt: draft.createdAt },
      },
      select: { id: true },
    });
    return withdrawn ? { ...draft, generatedPayload: null } : draft;
  }

  /**
   * FR-1205 (LS-1205 B1): an insight may quote the newest chat message its
   * context read. While that message's author is in a block (either way) with
   * the reader, the insight comes back without content; whole again after
   * unblock. A snapshot saved before the author was recorded falls back to any
   * other author in that thread up to the draft's time (fail closed).
   */
  private async quotesBlockedAuthor(readerId: string, draft: AIDraft): Promise<boolean> {
    const isObject = (v: Prisma.JsonValue | undefined): v is Prisma.JsonObject =>
      !!v && typeof v === 'object' && !Array.isArray(v);
    const ctx = draft.inputContext;
    if (!isObject(ctx)) return false;
    const coach = ctx.coach;
    if (!isObject(coach) || !coach.last_coach_message_excerpt) return false;
    let authors: string[];
    if ('excerpt_author_id' in ctx) {
      const author = ctx.excerpt_author_id;
      authors = typeof author === 'string' ? [author] : [];
    } else {
      const rows = await this.prisma.coachMessage.findMany({
        where: {
          coach_id: typeof coach.coach_id === 'string' ? coach.coach_id : undefined,
          client_id: draft.clientId,
          created_at: { lte: draft.createdAt },
          sender_id: { not: null },
        },
        distinct: ['sender_id'],
        select: { sender_id: true },
      });
      authors = rows.flatMap((r) => (r.sender_id ? [r.sender_id] : []));
    }
    authors = authors.filter((id) => id !== readerId);
    if (authors.length === 0) return false;
    return (await inBlockWith(this.prisma, readerId, authors)).size > 0;
  }

  /** The stored draft for this service's own reads (edit, reject, approve); responses go through shareSafe. */
  private async loadDraft(coachId: string, draftId: string): Promise<AIDraft> {
    const draft = await this.prisma.aIDraft.findUnique({ where: { id: draftId } });
    // Collapse missing vs foreign-owned into a single 404. Returning 403 for
    // foreign-owned IDs let a coach probe which draft IDs exist; the IDs
    // themselves don't carry payload but they were the basis for follow-on
    // recon. See QA P0-A2.
    // A draft about a client who has since moved to another coach is just as missing.
    if (
      !draft ||
      draft.coachId !== coachId ||
      !(await this.reachesClient(coachId, draft.clientId))
    ) {
      throw new NotFoundException('Draft not found');
    }
    return draft;
  }

  async editDraft(coachId: string, draftId: string, patch: Record<string, unknown>) {
    const draft = await this.loadDraft(coachId, draftId);
    if (draft.status !== 'DRAFT') {
      throw new BadRequestException(`Cannot edit a draft in status=${draft.status}`);
    }
    const merged = {
      ...(typeof draft.generatedPayload === 'object' && draft.generatedPayload !== null
        ? (draft.generatedPayload as Record<string, unknown>)
        : {}),
      ...patch,
    };
    return this.shareSafe(
      coachId,
      await this.prisma.aIDraft.update({
        where: { id: draftId },
        data: { generatedPayload: merged as unknown as Prisma.InputJsonValue },
      }),
    );
  }

  async rejectDraft(coachId: string, draftId: string, reason: string) {
    const draft = await this.loadDraft(coachId, draftId);
    if (draft.status !== 'DRAFT') {
      throw new BadRequestException(`Cannot reject a draft in status=${draft.status}`);
    }
    return this.shareSafe(
      coachId,
      await this.prisma.aIDraft.update({
        where: { id: draftId },
        data: { status: 'REJECTED', rejectionReason: reason },
      }),
    );
  }

  async approveDraft(coachId: string, draftId: string) {
    const draft = await this.loadDraft(coachId, draftId);
    if (draft.type === 'WORKOUT_PROGRAM') {
      return this.approveWorkoutProgram(coachId, draft);
    }
    if (draft.status !== 'DRAFT') {
      throw new BadRequestException(`Cannot approve a draft in status=${draft.status}`);
    }
    let approvedAsId: string | null = null;
    if (draft.type === 'MEAL_PLAN') {
      approvedAsId = await this.materializeMealPlan(coachId, draft);
    }
    return this.shareSafe(
      coachId,
      await this.prisma.aIDraft.update({
        where: { id: draftId },
        data: { status: 'APPROVED', approvedAsId },
      }),
    );
  }

  /**
   * B-AIASSIGN-125: "Approve & assign" puts every AI day on the client's
   * calendar. Plans are created in the coach library, then ONE transaction
   * writes one ClientWorkoutAssignment + snapshot per plan (offset
   * (week-1)*7 + (day-1) days from the start date) and stamps the draft
   * APPROVED with approvedAsId, so approvedAsId set <=> assignments exist.
   * One push to the client after commit. A double tap is fenced by a
   * conditional DRAFT -> APPROVED claim: the second request replays the
   * finished result instead of assigning the program twice.
   */
  private async approveWorkoutProgram(coachId: string, draft: AIDraft) {
    const dayCount = this.workoutProgramDays(draft).days.length;
    if (draft.status !== 'DRAFT') return this.replayWorkoutApproval(coachId, draft.id, dayCount);

    const claim = await this.prisma.aIDraft.updateMany({
      where: { id: draft.id, coachId, status: 'DRAFT' },
      data: { status: 'APPROVED' },
    });
    if (claim.count === 0) return this.replayWorkoutApproval(coachId, draft.id, dayCount);

    try {
      const plans = await this.materializeWorkoutProgram(coachId, draft);
      const startDate = aiProgramStartIso(
        new Date(),
        await resolveRecipientTimeZone(this.prisma, draft.clientId),
        (draft.generatedPayload as { start_date?: unknown } | null)?.start_date,
      );
      const { approved, assignments } = await this.prisma.$transaction(async (tx) => {
        const rows = await this.workouts.writePlanAssignmentsInTx(
          tx,
          coachId,
          draft.clientId,
          plans,
          startDate,
        );
        const updated = await tx.aIDraft.update({
          where: { id: draft.id },
          data: { status: 'APPROVED', approvedAsId: plans[0].id },
        });
        return { approved: updated, assignments: rows };
      }, PROGRAM_CALENDAR_LIMITS);
      this.workouts.notifyProgramAssigned(draft.clientId, assignments[0].id, plans[0].id);
      return { ...approved, assigned_count: assignments.length };
    } catch (err) {
      // Release the claim so the coach can approve again after a failure.
      await this.prisma.aIDraft
        .updateMany({
          where: { id: draft.id, status: 'APPROVED', approvedAsId: null },
          data: { status: 'DRAFT' },
        })
        .catch((releaseErr: unknown) =>
          this.logger.warn(
            `approve claim release failed for draft ${draft.id}: ${String(releaseErr)}`,
          ),
        );
      throw err;
    }
  }

  private async replayWorkoutApproval(coachId: string, draftId: string, dayCount: number) {
    const current = await this.loadDraft(coachId, draftId);
    if (current.status === 'APPROVED' && current.approvedAsId) {
      return { ...current, assigned_count: dayCount };
    }
    if (current.status === 'APPROVED') {
      throw new ConflictException('This program is already being assigned.');
    }
    throw new BadRequestException(`Cannot approve a draft in status=${current.status}`);
  }

  private workoutProgramDays(draft: { generatedPayload: Prisma.JsonValue }) {
    const payload = draft.generatedPayload as unknown as WorkoutProgramPayload;
    if (!payload || !Array.isArray(payload.days) || payload.days.length === 0) {
      throw new BadRequestException('Workout program payload has no days');
    }
    return { payload, days: payload.days };
  }

  // ─── Materializers ────────────────────────────────────────────────────────

  private async materializeWorkoutProgram(
    coachId: string,
    draft: { generatedPayload: Prisma.JsonValue; clientId: string },
  ): Promise<DayPlan[]> {
    const { payload, days } = this.workoutProgramDays(draft);
    // AI-WEEK-NOTE-BE (item 29, ALM-D124): each day carries its week's note as the coach day note.
    const weekNotes = aiWeekNotes(draft.generatedPayload);
    // Materialize ALL days as individual WorkoutPlan records under the coach
    // (visible in the coach's plan library). The caller assigns them to the
    // client; the first plan's id becomes the draft's approvedAsId.
    const created: DayPlan[] = [];
    for (const day of days) {
      const dayLabel = `W${day.week}D${day.day}`;
      const planName =
        `${payload.summary?.slice(0, 40) || 'AI program'} – ${day.name || dayLabel}`.slice(0, 100);
      const plan = await this.workouts.createPlan(coachId, {
        name: planName,
        type: (day.type as WorkoutType) || WorkoutType.strength,
        duration_estimate_minutes: day.duration_estimate_minutes,
      });
      if (day.exercises.length) {
        await this.workouts.setExercises(
          coachId,
          plan.id,
          day.exercises.map((row) => ({
            // PLAN-IDS-BE: the plan row keeps no name, so a row our list knows is saved with that row's own id. A hand-made
            // edit can hold a name that is no text: that counts as no name.
            exercise_external_id:
              rowOf(row.exercise_external_id, typeof row.name === 'string' ? row.name : undefined)
                ?.id ?? row.exercise_external_id,
            order: row.order,
            sets: row.sets,
            reps_or_duration_seconds: row.reps_or_duration_seconds,
            unit: unitOf(row),
            weight_lbs: row.weight_lbs ?? undefined,
            rest_seconds: row.rest_seconds ?? undefined,
            superset_group_id: row.superset_group_id ?? undefined,
            notes: row.notes ?? undefined,
          })),
        );
      }
      const week_index = Math.max(0, Math.trunc(Number(day.week) || 1) - 1);
      const client_note = weekNotes.get(week_index + 1);
      created.push({
        id: plan.id,
        week_index,
        day_index: Math.max(0, Math.trunc(Number(day.day) || 1) - 1),
        ...(client_note ? { client_note } : {}),
      });
    }
    return created;
  }

  private async materializeMealPlan(
    coachId: string,
    draft: { generatedPayload: Prisma.JsonValue; clientId: string },
  ): Promise<string> {
    const payload = draft.generatedPayload as unknown as MealPlanPayload;
    if (!payload || !Array.isArray(payload.days) || payload.days.length === 0) {
      throw new BadRequestException('Meal plan payload has no days');
    }
    // Build the legacy flat items[] so existing clients that read only
    // MealPlan.items continue to work without a mobile-side change.
    const items = payload.days.flatMap((day) =>
      day.meals.flatMap((meal) =>
        meal.items.map((it) => ({
          name: `${it.name} (${it.serving})`.slice(0, 80),
          calories: Math.round(it.calories),
          protein: Math.round(it.protein_g),
          notes: undefined as string | undefined,
          time_of_day: `Day ${day.day} – ${meal.slot}`.slice(0, 40),
        })),
      ),
    );
    // Also store the full per-day structure in MealPlan.days so mobile
    // can render meals grouped by day (H2 fix). The shape mirrors
    // MealPlanDay from the prompt: { day, meals[{ slot, items[] }], daily_totals }.
    const created = await this.mealPlans.createForClient(coachId, draft.clientId, {
      title: payload.summary?.slice(0, 60) || 'AI-generated meal plan',
      notes: payload.coach_notes ?? undefined,
      items: items.length ? items : [{ name: 'AI meal plan (no items materialized)' }],
      days: payload.days,
    });
    return created.id;
  }

  // ─── Helpers ──────────────────────────────────────────────────────────────

  /** B-AIB3-126 — context v2 is additive: when it cannot be read the program is still generated from the base context. */
  private async loadWorkoutContext(
    coachId: string,
    clientId: string,
  ): Promise<WorkoutContextV2 | null> {
    if (!this.workoutContext) return null;
    try {
      return await this.workoutContext.build({ coachId, clientId });
    } catch (err) {
      this.logger.warn(
        `Workout context v2 unavailable (err=${err instanceof Error ? err.name : 'unknown'})`,
      );
      return null;
    }
  }

  private async persistDraft(
    coachId: string,
    clientId: string,
    type: 'WORKOUT_PROGRAM' | 'MEAL_PLAN' | 'INSIGHT',
    ctx: ClientContext,
    modelUsed: string,
    promptVersion: string,
    payload: Prisma.InputJsonValue,
    tokensIn: number,
    tokensOut: number,
  ) {
    const costCents = AnthropicAdapter.computeCostCents(tokensIn, tokensOut);
    // Owner decision 17: a draft finished after its client moved is not saved for the old coach.
    return this.prisma.$transaction(async (tx) => {
      await lockClientsForDraftWrite(tx, [clientId]);
      await this.assertCoachOwnsClient(coachId, clientId, tx);
      return tx.aIDraft.create({
        data: {
          coachId,
          clientId,
          type,
          inputContext: ctx as unknown as Prisma.InputJsonValue,
          modelUsed: modelUsed || COACH_AI_MODEL,
          promptVersion,
          generatedPayload: payload,
          tokensIn,
          tokensOut,
          costCents,
        },
      });
    });
  }

  private warnIfMacrosOutOfTolerance(payload: MealPlanPayload, ctx: ClientContext): void {
    const target = ctx.prescribed.calories;
    const protein = ctx.prescribed.protein_g;
    if (target == null && protein == null) return;
    for (const day of payload.days) {
      if (target != null) {
        const drift = Math.abs(day.daily_totals.calories - target) / target;
        if (drift > 0.1) {
          this.logger.warn(
            `meal plan drift: day ${day.day} calories=${day.daily_totals.calories} target=${target} (${Math.round(drift * 100)}%)`,
          );
        }
      }
      if (protein != null) {
        const drift = Math.abs(day.daily_totals.protein_g - protein) / protein;
        if (drift > 0.1) {
          this.logger.warn(
            `meal plan drift: day ${day.day} protein_g=${day.daily_totals.protein_g} target=${protein} (${Math.round(drift * 100)}%)`,
          );
        }
      }
    }
  }

  // For the weekly cron — list active clients of a coach. Active = has
  // a coach_id pointing at this coach and is not deletion-pending.
  async listActiveClientsForCoach(coachId: string): Promise<string[]> {
    const rows = await this.prisma.user.findMany({
      where: {
        coach_id: coachId,
        role: 'student',
        deletion_scheduled_at: null,
        deleted_at: null,
      },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }

  async listActiveCoachIds(): Promise<string[]> {
    const rows = await this.prisma.user.findMany({
      where: { role: 'coach', deletion_scheduled_at: null, deleted_at: null },
      select: { id: true },
    });
    return rows.map((r) => r.id);
  }
}
