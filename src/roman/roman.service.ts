/**
 * RomanService — session/message CRUD + the Anthropic streaming wrapper.
 *
 * Tenant isolation: every method scopes by the caller's `userId` in an explicit
 * WHERE clause (ENGINEERING_RULES §1) in ADDITION to the RLS policies on the
 * tables. Defence in depth: a route guard alone is never trusted.
 *
 * Feature gate: every model-touching path re-checks `isRomanChatEnabled()` so
 * the surface cannot drive Anthropic while the flag is OFF, even if a caller
 * reached the service some other way.
 */

import {
  BadRequestException,
  HttpException,
  HttpStatus,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  OnModuleDestroy,
  Optional,
  ServiceUnavailableException,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import type { RomanMessage, RomanSession, RomanSurface } from '@prisma/client';
import * as Sentry from '@sentry/node';
import { PrismaService } from '../prisma.service';
import { safeDiagnostic } from '../observability/orm-diagnostics';
import { AiEgressService, AnthropicHandle } from '../ai-egress/ai-egress.service';
import {
  AiConsentRequiredException,
  isAiEgressRefusal,
} from '../ai-egress/ai-consent-required.exception';
import {
  AiDataSubject,
  clientDataSubject,
  noClientDataSubject,
} from '../ai-egress/ai-egress.types';
import {
  ROMAN_ANTHROPIC_CLIENT,
  ROMAN_MODEL_PHASE_1,
  ROMAN_TURN_EFFORT,
  ROMAN_TURN_THINKING,
} from './anthropic-client.provider';
import {
  ROMAN_CURSOR_INVALID_MESSAGE,
  ROMAN_DELETE_ALL_BATCH,
  ROMAN_DELETE_ALL_MAX_BATCHES,
  ROMAN_ERASE_ALL_INCOMPLETE_MESSAGE,
  ROMAN_ERASE_INCOMPLETE_MESSAGE,
  ROMAN_ERASE_UNCONFIRMED_MESSAGE,
  ROMAN_ERROR_CURSOR_INVALID,
  ROMAN_ERROR_ERASE_INCOMPLETE,
  ROMAN_ERROR_SESSION_NOT_FOUND,
  ROMAN_ERROR_UNAVAILABLE,
  ROMAN_MAX_CONTEXT_TURNS,
  ROMAN_MAX_OUTPUT_TOKENS,
  ROMAN_MESSAGES_DEFAULT_LIMIT,
  ROMAN_MESSAGES_MAX_LIMIT,
  ROMAN_REPLY_PENDING_MARK,
  ROMAN_REPLY_PENDING_MAX_MS,
  ROMAN_FIXED_REPLY_PENDING_MARK,
  ROMAN_FIXED_REPLY_PENDING_MAX_MS,
  ROMAN_SHUTDOWN_WAIT_MS,
  ROMAN_SHUTDOWN_CLEAR_MS,
  ROMAN_RATE_LIMIT_WINDOW_MS,
  ROMAN_ERASED_DAY_KEY_PREFIX,
  ROMAN_SESSION_NOT_FOUND_MESSAGE,
  ROMAN_SESSIONS_DEFAULT_LIMIT,
  ROMAN_SESSIONS_MAX_LIMIT,
  ROMAN_ERASE_SWEEP_BATCH,
  ROMAN_ERASE_SWEEP_MAX_BATCHES,
} from './roman.constants';
import { isRomanChatEnabled, isRomanCrisisAlertEnabled } from './roman.feature';
import { ROMAN_LOGGABLE_ERROR_NAMES, romanErrorTag, romanSanitizedError } from './roman-error-tag';
import { randomUUID } from 'node:crypto';
import {
  ROMAN_DAILY_COST_CAP_USD_DEFAULT,
  ROMAN_ERROR_CAPACITY_REACHED,
  ROMAN_ERROR_MODEL_UNAVAILABLE,
  ROMAN_LEDGER_CAPABILITY,
  ROMAN_PRICE_PER_MTOK,
  ROMAN_COACH_POOL_EMPTY_MESSAGE,
  romanAudienceOf,
  romanCoachPoolEmptyMessage,
  romanFailureMessage,
} from './roman.constants';
import { CoachAIBudgetService } from '../ai-credits/coach-ai-budget.service';
import { CoachAiBudgetExhaustedException } from '../ai-credits/budget-exhausted.exception';
import { COACH_AI_BUDGET_EXHAUSTED_CODE } from '../ai-credits/ai-credits.constants';
import {
  creditPacksSoldInCallerApp,
  poolRenewsSentence,
} from '../ai-credits/client-purchase-policy';
import {
  classifySafety,
  routerHintFor,
  ROMAN_EATING_DISORDER_FALLBACK_REASON,
  romanEatingDisorderFallback,
  ROMAN_SAFETY_ROUTE_REASON,
  ROMAN_SAFETY_ROUTER_MODEL_ID,
  ROMAN_SAFETY_TEMPLATES,
  ROMAN_COACH_TOLD_LINE,
} from './guardrails/safety-router';
import { postCheckRomanReply, type PostCheckContext } from './guardrails/roman-post-check';
import { checkCoachNumbers } from './guardrails/roman-coach-numbers';
import { ownWordsOfTurns } from './guardrails/roman-quote-read';
import { RomanClientContextService } from './context/roman-client-context.service';
import { RomanCoachClientService } from './context/roman-coach-client.service';
import { consumeRomanUsage, releaseRomanUsage, type RomanUsageDebit } from './roman-usage';
import { keyedSendId, keyedWrite } from '../community/messages/message-idempotency';
import { isDunningV2Enabled } from '../checkout/dunning-v2/dunning-v2.feature';
import { effectiveLock } from '../checkout/dunning-v2/dunning-effective-access';
import { AuditAction, AuditService } from '../audit/audit.service';
import {
  CoachAlertsService,
  onceAlertId,
  type CoachAlertType,
} from '../coach/coach-alerts.service';
import { SAFETY_ALERT_PUSH_BODY } from '../notifications/push/lock-screen-copy';
import type {
  RomanClientContext,
  RomanClientContextBundle,
} from './context/roman-client-context.types';
import {
  buildRomanSystemPrompt,
  romanPromptVersionOf,
  RomanSessionVoiceState,
} from './roman.prompts';
import {
  ROMAN_TURN_AUGMENT_ORDER,
  ROMAN_TURN_AUGMENTERS,
  runRomanTurnAugmenters,
  type RomanAugmentRun,
  type RomanTurnAugmenter,
} from './augment/roman-turn-augmenter';
import { ROMAN_TURN_AUGMENTER_TIMEOUT_MS } from './roman.constants';
import { ROMAN_TOOL_LIMITS, ROMAN_TOOLBOX, type RomanToolbox } from './tools/roman-tool.types';
import { isRomanToolsEnabled } from './tools/roman-tools.feature';
import { RomanToolLoop, withToolFacts } from './tools/roman-tool-loop';
import {
  CopilotTurnService,
  copilotChange,
  copilotSection,
  splitCopilotReply,
  storedAboutOf,
  withoutCites,
  type CopilotReply,
  type StoredAbout,
  type StoredCopilot,
} from '../copilot/copilot-turn';

/** COACH-ROMAN-CLIENT-BE: what a coach's chat sends in place of an earlier reply that names a client. */
export const ROMAN_EARLIER_CLIENT_ANSWER = '(An earlier answer about another client.)';
export const ROMAN_EARLIER_CLIENT_QUESTION = '(A question back: which client is meant.)';

/**
 * A stored reply as the next turn sends it. A reply about a client goes only with that client's own turn (`about`),
 * whose send re-reads their AI help. Today's answer with a line about a client under it goes without that line.
 */
function sentAgain(m: { content: string; copilot: unknown }, about: string | null): string {
  const mark = storedAboutOf(m.copilot);
  if (!mark) return m.copilot ? withoutCites(m.content) : m.content;
  if (Array.isArray(mark.about)) return ROMAN_EARLIER_CLIENT_QUESTION;
  const line = m.content.lastIndexOf('\n\n');
  if (mark.held && line > 0) return m.content.slice(0, line);
  return mark.about === about && !mark.held ? m.content : ROMAN_EARLIER_CLIENT_ANSWER;
}

/** Minimal caller identity the service needs (from the authenticated User). */
export interface RomanCaller {
  id: string;
  role: string;
  /** Coach tier when known; drives the rate-limit cap. Defaults to free. */
  tier?: 'free' | 'pro' | 'enterprise' | null;
}

/** One emitted chunk of an assistant stream. */
export interface RomanStreamChunk {
  type: 'delta' | 'done' | 'error';
  /** Text delta for `delta`; full assistant text for `done`. */
  text?: string;
  /** Persisted message id, present on `done`. */
  messageId?: string;
  /** True on `done` when the turn was persisted from a partial stream. */
  interrupted?: boolean;
  /** COPILOT-BE2: on `done` of a Copilot turn only (the app sent ROMAN_COPILOT_HEADER). */
  copilot?: CopilotReply;
}

/** Cursor-paginated message page (newest first). */
export interface RomanMessagePage {
  messages: RomanMessage[];
  /** Cursor to pass for the next (older) page, or null when exhausted. */
  nextCursor: string | null;
}

/** One page of the caller's own Roman sessions (newest first). */
export interface RomanSessionPage {
  sessions: RomanSession[];
  /** Pass as `cursor` for the next (older) page; null when exhausted. */
  nextCursor: string | null;
}

/** Outcome of one bounded erasure run over pre-#635 tombstones. */
export interface RomanErasureRunResult {
  /** Sessions erased by this run. */
  erased: number;
  /** Sessions whose erase failed (rolled back; retried by the next run). */
  failed: number;
  /** Sanitized diagnostic of the first failure (no ORM message), or null. */
  firstFailure: string | null;
  /** True when the per-run batch bound ended the run with rows still waiting. */
  boundHit: boolean;
}

/** A deleted session that still holds a calendar day_key (and its content). */
const UNERASED_TOMBSTONE_WHERE: Prisma.RomanSessionWhereInput = {
  deleted_at: { not: null },
  NOT: { day_key: { startsWith: ROMAN_ERASED_DAY_KEY_PREFIX } },
};

/** SEND-ONCE-SERVER: the ids one Idempotency-Key names in one caller's chat: the user turn and Roman's reply. */
export type RomanTurnIds = { turn: string; reply: string };
export function romanTurnIds(callerId: string, sessionId: string, key: string): RomanTurnIds {
  return {
    turn: keyedSendId('roman', callerId, sessionId, key),
    reply: keyedSendId('roman-reply', callerId, sessionId, key),
  };
}

/** The coded 404 for a session that is not the caller's (C-635-2). */
export function romanSessionNotFound(): NotFoundException {
  return new NotFoundException({
    code: ROMAN_ERROR_SESSION_NOT_FOUND,
    message: ROMAN_SESSION_NOT_FOUND_MESSAGE,
  });
}

/** An erased shell: deleted and already moved off its calendar day key. */
function isErasedShell(row: { deleted_at: Date | null; day_key: string }): boolean {
  return row.deleted_at !== null && row.day_key.startsWith(ROMAN_ERASED_DAY_KEY_PREFIX);
}

/** Compare-and-set guard for erasing a row in the state it was read in. */
function eraseGuardFor(row: {
  deleted_at: Date | null;
  day_key: string;
}): Prisma.RomanSessionWhereInput {
  return row.deleted_at === null
    ? { deleted_at: null }
    : { deleted_at: { not: null }, day_key: row.day_key };
}

/** UTC calendar day-key (YYYY-MM-DD) used for the open-or-resume idempotency. */
export function dayKeyUtc(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

/**
 * day_key of an erased session shell: unique per session, never a calendar
 * day, so the shell no longer holds the (user, surface, day) open key.
 */
export function erasedDayKey(sessionId: string): string {
  return `${ROMAN_ERASED_DAY_KEY_PREFIX}${sessionId}`;
}

@Injectable()
export class RomanService implements OnModuleDestroy {
  private readonly logger = new Logger(RomanService.name);
  /**
   * SEND-ONCE-CLEAR-BE: the keyed turns this process stored and has not cleared, by turn id: only what the shutdown
   * hook may clear. The mark itself stays durable on the row, with its bound, for a death no hook sees.
   */
  private openTurnsByKey?: Map<string, { sessionId: string; userId: string; mark: number }>;
  private openTurnsEnded?: () => void;
  private get openTurns() {
    return (this.openTurnsByKey ??= new Map());
  }

  constructor(
    private readonly prisma: PrismaService,
    // R2b — box-2 consent gate before every Anthropic request.
    private readonly egress: AiEgressService,
    @Optional()
    @Inject(ROMAN_ANTHROPIC_CLIENT)
    private readonly anthropic: AnthropicHandle | null = null,
    // Per-turn grounding (client surface). RomanModule always provides it; a
    // missing builder means degraded mode (no personal facts), never silence.
    // B31 (agent 133): the explicit token is required. With strictNullChecks,
    // `T | null` is emitted as `Object` in design:paramtypes, so without
    // @Inject Nest looked up `Object`, found nothing, and the optional param
    // fell back to null: every grounded turn in production ran degraded.
    @Optional()
    @Inject(RomanClientContextService)
    private readonly clientContext: RomanClientContextService | null = null,
    // Content-free audit row for every emergency / self-harm short-circuit
    // (ids and the route class only, never the message text). B31: explicit
    // token for the same reason (AuditModule is @Global).
    @Optional()
    @Inject(AuditService)
    private readonly audit: AuditService | null = null,
    // B-668-1: the coach's monthly AI credit pool (src/ai-credits, @Global
    // AiCreditsModule, so Nest always provides it). Every paid turn is
    // checked against it before the provider call and debited after it.
    // B31-D1 (agent 133, owner 17:58): explicit token; without it the
    // `T | null` param resolved to nothing and no pool was ever read.
    @Optional()
    @Inject(CoachAIBudgetService)
    private readonly budget: CoachAIBudgetService | null = null,
    // R11-00: v1.1 turn augmenters (client memory, coach method). Empty on
    // main, so every turn is exactly the pre-v1.1 turn.
    @Optional()
    @Inject(ROMAN_TURN_AUGMENTERS)
    private readonly augmenters: readonly RomanTurnAugmenter[] | null = null,
    // R11-T2A: the read toolbox for tool-using turns (R11-T1 provides it,
    // R11-T2B uses it behind FEATURE_ROMAN_TOOLS). Not provided on main.
    @Optional()
    @Inject(ROMAN_TOOLBOX)
    private readonly toolbox: RomanToolbox | null = null,
    // The coach red-flag alert after an urgent_symptoms reply (CoachModule).
    @Optional()
    @Inject(CoachAlertsService)
    private readonly coachAlerts: CoachAlertsService | null = null,
    // COPILOT-BE2: Path Copilot turns (RomanModule provides it).
    @Optional()
    @Inject(CopilotTurnService)
    private readonly copilot: CopilotTurnService | null = null,
    // COACH-ROMAN-CLIENT-BE: the client a coach's turn is about (RomanModule provides it).
    @Optional()
    @Inject(RomanCoachClientService)
    private readonly coachClient: RomanCoachClientService | null = null,
  ) {}

  // ─── Sessions ──────────────────────────────────────────────────────────────

  /**
   * Open or resume the caller's session for a surface. Idempotent on
   * (userId, surface, dayKey): a live session for today is resumed; otherwise a
   * new one is created. A deleted session is never resurrected: erasing a chat
   * moves its row off the day key (`erasedDayKey`), so a fresh session can open
   * the same day (Sol B-635-1). A pre-upgrade soft-deleted row that still holds
   * today's key (and its transcript) is erased here first, then the open is
   * retried once (Sol C-635-1).
   */
  async openOrResumeSession(
    caller: RomanCaller,
    surface: RomanSurface,
    subjectContext?: Prisma.InputJsonValue,
  ): Promise<RomanSession> {
    const day_key = dayKeyUtc();
    const liveWhere = { user_id: caller.id, surface, day_key, deleted_at: null };

    const existing = await this.prisma.romanSession.findFirst({ where: liveWhere });
    if (existing) return existing;

    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        return await this.prisma.romanSession.create({
          data: {
            user_id: caller.id,
            surface,
            day_key,
            ...(subjectContext !== undefined ? { subject_context_json: subjectContext } : {}),
          },
        });
      } catch (err) {
        if (!this.isUniqueViolation(err)) throw err;
        // Another request created today's session first: resume it.
        const row = await this.prisma.romanSession.findFirst({ where: liveWhere });
        if (row) return row;
        // Otherwise a deleted session that was never erased holds the key.
        // Erase it (transcript gone, cap count kept), then open fresh. If
        // that erase fails, the caller gets the open's own coded 503 below,
        // never a delete message for a chat they did not ask to delete.
        if (attempt === 0) {
          try {
            await this.eraseUnerasedHolderOfDayKey(caller.id, surface, day_key);
          } catch (eraseErr) {
            this.logger.error(
              `roman.open_erase_holder_failed surface=${surface}: ${String(safeDiagnostic(eraseErr))}`,
            );
            break;
          }
        }
      }
    }
    throw new ServiceUnavailableException({
      code: ROMAN_ERROR_UNAVAILABLE,
      message:
        'Roman could not open a new conversation just now. Wait a moment and open Roman again.',
    });
  }

  /** Load a session the caller owns, or throw 404 (never 403 — avoid ID probing). */
  async getOwnedSession(caller: RomanCaller, sessionId: string): Promise<RomanSession> {
    const session = await this.prisma.romanSession.findFirst({
      where: { id: sessionId, user_id: caller.id, deleted_at: null },
    });
    if (!session) {
      throw romanSessionNotFound();
    }
    return session;
  }

  /**
   * The caller's own live Roman chats, newest first (B-635-2), so the app can
   * show past conversations and delete any of them, not only today's. Keyset
   * pagination on (started_at, id): the cursor is the id of the last session
   * already shown and must be one of the caller's own sessions (a live or an
   * erased one, so a chat deleted between two pages does not break the
   * list); anything else is a 400 ROMAN_CURSOR_INVALID, never a lookup of
   * another user's row. Content-free metadata only (no message text).
   */
  async listSessions(
    caller: RomanCaller,
    opts: { cursor?: string; limit?: number; surface?: RomanSurface },
  ): Promise<RomanSessionPage> {
    const take = Math.min(
      Math.max(opts.limit ?? ROMAN_SESSIONS_DEFAULT_LIMIT, 1),
      ROMAN_SESSIONS_MAX_LIMIT,
    );
    const where: Prisma.RomanSessionWhereInput = {
      user_id: caller.id,
      deleted_at: null,
      ...(opts.surface ? { surface: opts.surface } : {}),
    };
    if (opts.cursor) {
      const anchor = await this.prisma.romanSession.findFirst({
        where: { id: opts.cursor, user_id: caller.id },
        select: { id: true, started_at: true },
      });
      if (!anchor) {
        throw new BadRequestException({
          code: ROMAN_ERROR_CURSOR_INVALID,
          message: ROMAN_CURSOR_INVALID_MESSAGE,
        });
      }
      where.OR = [
        { started_at: { lt: anchor.started_at } },
        { started_at: anchor.started_at, id: { lt: anchor.id } },
      ];
    }
    const rows = await this.prisma.romanSession.findMany({
      where,
      orderBy: [{ started_at: 'desc' }, { id: 'desc' }],
      take: take + 1,
    });
    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    return { sessions: page, nextCursor: hasMore ? page[page.length - 1].id : null };
  }

  /**
   * Delete one chat the caller owns: any day's, not only today's (B-635-2).
   * The conversation is ERASED, not hidden: Roman chats are kept until the
   * client deletes them or their account (owner decision 2026-10-01 20:32,
   * operator ruling OR-110-1; box-2 copy client-ai-v4 and the privacy policy
   * say exactly this). There is no time-based purge.
   *
   * In one transaction, scoped to the caller's own session AND user_id
   * (`eraseSessionInTx`):
   *   1. tombstone the session row (deleted_at, subject context cleared) and
   *      move it off the (user, surface, day) key to `erasedDayKey(id)`, so a
   *      fresh session can open the same day (Sol B-635-1); the row lock makes
   *      a concurrent `appendMessage` either commit first (and be erased by
   *      step 2) or see the tombstone and write nothing;
   *   2. hard-delete every message of the session, then prove none is left
   *      (C-635-3: a silent zero-row delete is a coded 503 and rolls back);
   *   3. keep only a content-free count of the user turns that were inside the
   *      rolling rate-limit window, so deleting a chat never resets the daily
   *      Roman cap (`assertWithinRateLimit` adds it back while the shell is
   *      recent). The shell holds no text; account deletion removes it.
   *
   * Idempotent (C-635-2): deleting a chat that is already erased is a no-op
   * (204), so a retry after a lost response never shows an error. A chat the
   * caller deleted on a pre-#635 build (tombstone still holding content) is
   * erased now. A session that is not the caller's is a coded 404.
   */
  async deleteSession(caller: RomanCaller, sessionId: string): Promise<void> {
    // Sol B-635-4: every failure of the whole operation leaves here coded.
    // Coded HttpExceptions (404 not found, the verified-erase 503 that rolled
    // its transaction back) pass through unchanged; anything else (a failed
    // read, a failed or unacknowledged transaction) is reported with a
    // sanitized diagnostic and answered 503 ROMAN_ERASE_INCOMPLETE. A failure
    // before any write says the chat was not changed; a failure of the erase
    // transaction itself cannot prove a rollback, so it says the delete could
    // not be confirmed. Deleting again is always safe (idempotent).
    const progress = { stage: 'read' as 'read' | 'erase' };
    try {
      await this.deleteSessionOnce(caller, sessionId, progress);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw this.eraseFailure(
        err,
        `roman.delete_failed session=${sessionId} stage=${progress.stage}`,
        {
          op: 'delete_one',
          stage: progress.stage,
          message:
            progress.stage === 'read'
              ? ROMAN_ERASE_INCOMPLETE_MESSAGE
              : ROMAN_ERASE_UNCONFIRMED_MESSAGE,
        },
      );
    }
  }

  private async deleteSessionOnce(
    caller: RomanCaller,
    sessionId: string,
    progress: { stage: 'read' | 'erase' },
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt++) {
      progress.stage = 'read';
      const row = await this.prisma.romanSession.findFirst({
        where: { id: sessionId, user_id: caller.id },
        select: { id: true, day_key: true, deleted_at: true },
      });
      if (!row) throw romanSessionNotFound();
      if (isErasedShell(row)) return;
      progress.stage = 'erase';
      const erased = await this.prisma.$transaction((tx) =>
        this.eraseSessionInTx(
          tx,
          row.id,
          caller.id,
          eraseGuardFor(row),
          row.deleted_at === null ? new Date() : null,
        ),
      );
      if (erased) return;
      // The row changed between the read and the erase (a concurrent delete,
      // or an old machine soft-deleting it during a rolling deploy): read it
      // again once and finish from its new state.
    }
    throw new ServiceUnavailableException({
      code: ROMAN_ERROR_ERASE_INCOMPLETE,
      message: ROMAN_ERASE_INCOMPLETE_MESSAGE,
    });
  }

  /**
   * Delete EVERY Roman chat of the caller, on both surfaces and every day
   * (B-635-2: DELETE /roman/sessions). Each session is erased exactly like a
   * single delete, in its own transaction, so a failure part-way keeps every
   * chat already erased erased and leaves the rest untouched; the request is
   * then a coded 503 ROMAN_ERASE_INCOMPLETE and a retry finishes the job.
   * Also erases the caller's own pre-#635 tombstones that still hold content.
   * Scoped by user_id on every read and write; never touches another user.
   * The daily cap is not reset (the shells keep the content-free count).
   * Returns the number of sessions erased (0 when nothing was left).
   * `opts` overrides the per-request bound (tests only).
   */
  async deleteAllSessions(
    caller: RomanCaller,
    opts: { batch?: number; maxBatches?: number } = {},
  ): Promise<number> {
    // Sol B-635-4: the batch reads and the final count are covered too, not
    // only the per-row transactions. Every chat already erased stays erased
    // (each row commits on its own), so the coded 503 always means "retry to
    // delete the rest", whatever step failed.
    const progress = { erased: 0, stage: 'read' as 'read' | 'erase' | 'count' };
    try {
      return await this.deleteAllSessionsOnce(caller, opts, progress);
    } catch (err) {
      if (err instanceof HttpException) throw err;
      throw this.eraseFailure(
        err,
        `roman.delete_all_failed stage=${progress.stage} erased_before=${progress.erased}`,
        { op: 'delete_all', stage: progress.stage, message: ROMAN_ERASE_ALL_INCOMPLETE_MESSAGE },
      );
    }
  }

  /**
   * Log + report the sanitized diagnostic of an unexpected delete failure
   * (never message text, never the raw ORM error) and return the coded,
   * actionable 503. No `cause` is attached: the global filter must send the
   * coded body, not its generic ORM-boundary envelope.
   */
  private eraseFailure(
    err: unknown,
    logLine: string,
    meta: { op: 'delete_one' | 'delete_all'; stage: string; message: string },
  ): ServiceUnavailableException {
    const diagnostic = safeDiagnostic(err);
    this.logger.error(`${logLine}: ${String(diagnostic)}`);
    Sentry.captureException(diagnostic, {
      tags: { feature: 'roman', op: `roman.${meta.op}`, stage: meta.stage },
    });
    return new ServiceUnavailableException({
      code: ROMAN_ERROR_ERASE_INCOMPLETE,
      message: meta.message,
    });
  }

  private async deleteAllSessionsOnce(
    caller: RomanCaller,
    opts: { batch?: number; maxBatches?: number },
    progress: { erased: number; stage: 'read' | 'erase' | 'count' },
  ): Promise<number> {
    const batch = opts.batch ?? ROMAN_DELETE_ALL_BATCH;
    const maxBatches = opts.maxBatches ?? ROMAN_DELETE_ALL_MAX_BATCHES;
    const where: Prisma.RomanSessionWhereInput = {
      user_id: caller.id,
      OR: [{ deleted_at: null }, UNERASED_TOMBSTONE_WHERE],
    };
    let erased = 0;
    for (let b = 0; b < maxBatches; b++) {
      progress.stage = 'read';
      const rows = await this.prisma.romanSession.findMany({
        where,
        select: { id: true, day_key: true, deleted_at: true },
        orderBy: { id: 'asc' },
        take: batch,
      });
      if (rows.length === 0) return erased;
      progress.stage = 'erase';
      for (const row of rows) {
        try {
          const done = await this.prisma.$transaction((tx) =>
            this.eraseSessionInTx(
              tx,
              row.id,
              caller.id,
              eraseGuardFor(row),
              row.deleted_at === null ? new Date() : null,
            ),
          );
          if (done) {
            erased++;
            progress.erased = erased;
          }
        } catch (err) {
          // Any per-row failure (including the verified-erase 503, whose
          // single-chat wording does not fit here) becomes the delete-all
          // copy: earlier rows stay erased, a retry finishes the rest.
          throw this.eraseFailure(
            err,
            `roman.delete_all_failed session=${row.id} erased_before=${erased}`,
            { op: 'delete_all', stage: 'erase', message: ROMAN_ERASE_ALL_INCOMPLETE_MESSAGE },
          );
        }
      }
    }
    progress.stage = 'count';
    const left = await this.prisma.romanSession.count({ where });
    if (left === 0) return erased;
    this.logger.error(`roman.delete_all_bound_hit erased=${erased} left=${left}`);
    throw new ServiceUnavailableException({
      code: ROMAN_ERROR_ERASE_INCOMPLETE,
      message: ROMAN_ERASE_ALL_INCOMPLETE_MESSAGE,
    });
  }

  /**
   * Erase one session inside `tx`. `guard` is the compare-and-set predicate
   * the row must still match (live for a client delete; still unerased for a
   * pre-upgrade tombstone), so concurrent erasers and a racing append are
   * ordered by the row lock and each row is erased exactly once. `deletedAt`
   * stamps a live row; an existing tombstone keeps its deletion time.
   * Returns false when the guard no longer matches (nothing written).
   *
   * C-635-3: the erase is verified, not assumed. After the delete no message
   * of the session may be left; if any is (for example the connection runs
   * under a role that row-level security stops from deleting, which deletes
   * zero rows without an error), it throws a coded 503 so the transaction
   * rolls back and nobody is told the chat is gone while it is not.
   */
  private async eraseSessionInTx(
    tx: Prisma.TransactionClient,
    sessionId: string,
    userId: string,
    guard: Prisma.RomanSessionWhereInput,
    deletedAt: Date | null,
  ): Promise<boolean> {
    const since = new Date(Date.now() - ROMAN_RATE_LIMIT_WINDOW_MS);
    const marked = await tx.romanSession.updateMany({
      where: { ...guard, id: sessionId, user_id: userId },
      data: {
        ...(deletedAt ? { deleted_at: deletedAt } : {}),
        day_key: erasedDayKey(sessionId),
        subject_context_json: Prisma.DbNull,
      },
    });
    if (marked.count === 0) return false;
    if (this.copilot) await this.copilot.forgetUnsent(tx, userId, sessionId);
    const erasedUserTurnsInWindow = await tx.romanMessage.count({
      where: {
        session_id: sessionId,
        user_id: userId,
        role: 'user',
        created_at: { gte: since },
      },
    });
    await tx.romanMessage.deleteMany({
      where: { session_id: sessionId, user_id: userId },
    });
    const left = await tx.romanMessage.count({
      where: { session_id: sessionId, user_id: userId },
    });
    if (left !== 0) {
      this.logger.error(`roman.erase_incomplete session=${sessionId} messages_left=${left}`);
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_ERASE_INCOMPLETE,
        message: ROMAN_ERASE_INCOMPLETE_MESSAGE,
      });
    }
    await tx.romanSession.updateMany({
      where: { id: sessionId, user_id: userId },
      data: { message_count: erasedUserTurnsInWindow },
    });
    return true;
  }

  /**
   * A deleted session that still holds a calendar day_key was soft-deleted
   * before this version (messages and subject context kept). Erase the one
   * holding (user, surface, day) so `openOrResumeSession` can open fresh.
   */
  private async eraseUnerasedHolderOfDayKey(
    userId: string,
    surface: RomanSurface,
    dayKey: string,
  ): Promise<void> {
    const holder = await this.prisma.romanSession.findFirst({
      where: { user_id: userId, surface, day_key: dayKey, deleted_at: { not: null } },
      select: { id: true },
    });
    if (!holder) return;
    await this.prisma.$transaction((tx) =>
      this.eraseSessionInTx(
        tx,
        holder.id,
        userId,
        { deleted_at: { not: null }, day_key: dayKey },
        null,
      ),
    );
  }

  /**
   * Erase every deleted session that still holds content because it was
   * soft-deleted before deletes erased (Sol C-635-1): pre-upgrade rows, and
   * rows an old machine soft-deletes during a rolling deploy. Same erasure as
   * a client delete (transcript and subject context gone, content-free cap
   * count kept). Never touches a live session: this is not a retention purge.
   * Idempotent and safe on several machines at once (per-row compare-and-set);
   * bounded per run. Returns the number of sessions erased.
   * `runUnerasedErasure` is the same run with the failure detail the sweep
   * reports.
   */
  async eraseUnerasedDeletedSessions(
    opts: { batch?: number; maxBatches?: number } = {},
  ): Promise<number> {
    return (await this.runUnerasedErasure(opts)).erased;
  }

  /**
   * One bounded erasure run (see `eraseUnerasedDeletedSessions`). A row whose
   * erase fails is skipped for the rest of the run (its transaction rolled
   * back, so it stays unerased and the next run retries it) and logged with
   * a sanitized diagnostic only (Sol B-635-3: an ORM message can carry query
   * arguments; `safeDiagnostic` keeps just the Prisma code). The result
   * carries the failure count and the first sanitized diagnostic, so
   * RomanErasureSweep can alert Sentry, and whether the per-run bound was hit
   * with rows still waiting.
   */
  async runUnerasedErasure(
    opts: { batch?: number; maxBatches?: number } = {},
  ): Promise<RomanErasureRunResult> {
    const batch = opts.batch ?? ROMAN_ERASE_SWEEP_BATCH;
    const maxBatches = opts.maxBatches ?? ROMAN_ERASE_SWEEP_MAX_BATCHES;
    const failed: string[] = [];
    let firstFailure: string | null = null;
    let erased = 0;
    let boundHit = false;
    for (let b = 0; b < maxBatches; b++) {
      const rows = await this.prisma.romanSession.findMany({
        where: {
          ...UNERASED_TOMBSTONE_WHERE,
          ...(failed.length > 0 ? { id: { notIn: failed } } : {}),
        },
        select: { id: true, user_id: true, day_key: true },
        orderBy: { id: 'asc' },
        take: batch,
      });
      for (const row of rows) {
        try {
          const done = await this.prisma.$transaction((tx) =>
            this.eraseSessionInTx(
              tx,
              row.id,
              row.user_id,
              { deleted_at: { not: null }, day_key: row.day_key },
              null,
            ),
          );
          if (done) erased++;
        } catch (err) {
          failed.push(row.id);
          const diagnostic = String(safeDiagnostic(err));
          firstFailure ??= diagnostic;
          this.logger.error(`roman.erase_deleted_session_failed session=${row.id}: ${diagnostic}`);
        }
      }
      if (rows.length < batch) break;
      if (b === maxBatches - 1) boundHit = true;
    }
    return { erased, failed: failed.length, firstFailure, boundHit };
  }

  /** How many deleted sessions still hold content (0 once the rollout is done). */
  async countUnerasedDeletedSessions(): Promise<number> {
    return this.prisma.romanSession.count({ where: UNERASED_TOMBSTONE_WHERE });
  }

  // ─── Messages ────────────────────────────────────────────────────────────

  /**
   * List a session's messages newest-first with an opaque cursor. The cursor is
   * the created_at+id of the oldest message already seen; we page backwards in
   * time over the (session_id, created_at) index.
   */
  async listMessages(
    caller: RomanCaller,
    sessionId: string,
    opts: { cursor?: string; limit?: number },
  ): Promise<RomanMessagePage> {
    const session = await this.getOwnedSession(caller, sessionId);
    const take = Math.min(
      Math.max(opts.limit ?? ROMAN_MESSAGES_DEFAULT_LIMIT, 1),
      ROMAN_MESSAGES_MAX_LIMIT,
    );

    const where: Prisma.RomanMessageWhereInput = { session_id: session.id };
    // Cursor pagination: fetch one extra to know whether more remain.
    const rows = await this.prisma.romanMessage.findMany({
      where,
      orderBy: { created_at: 'desc' },
      take: take + 1,
      ...(opts.cursor ? { cursor: { id: opts.cursor }, skip: 1 } : {}),
    });

    const hasMore = rows.length > take;
    const page = hasMore ? rows.slice(0, take) : rows;
    const nextCursor = hasMore ? page[page.length - 1].id : null;
    return { messages: page, nextCursor };
  }

  /**
   * Append a turn to a session and bump the denormalised bookkeeping
   * (message_count, last_activity_at) in a single transaction so the count
   * never drifts from reality. The bookkeeping update runs first and only
   * matches a live session the caller owns, so a turn (for example a streamed
   * reply finishing after the client deleted the chat) is never written into
   * an erased conversation: it is a 404 and nothing is stored.
   */
  async appendMessage(
    caller: RomanCaller,
    sessionId: string,
    data: {
      role: 'user' | 'roman';
      content: string;
      promptTokens?: number | null;
      completionTokens?: number | null;
      modelId?: string | null;
      interrupted?: boolean;
      parentMessageId?: string | null;
      copilot?: StoredCopilot | StoredAbout;
      /** SEND-ONCE-SERVER: a keyed turn's or reply's id (romanTurnIds); absent, the schema's cuid. */
      id?: string;
    },
  ): Promise<RomanMessage> {
    return this.prisma.$transaction((tx) => this.appendIn(tx, caller, sessionId, data));
  }

  /**
   * SEND-ONCE-SERVER: the user turn under an Idempotency-Key, by the space chat's rule (keyedWrite): under the
   * keyed-write lock on the turn's id, the turn already stored with it (`replayed`, nothing counted on the
   * session), else the turn stored now with that id, carrying the mark that its reply may still come
   * (SEND-ONCE-PENDING-BE, ROMAN_REPLY_PENDING_MARK) in the same insert. SEND-ONCE-CLEAR-BE: a fixed reply
   * (`fixedReply`, no model call) carries ROMAN_FIXED_REPLY_PENDING_MARK instead; a turn stored here is open until its
   * own clear (openTurns).
   */
  async appendKeyedTurn(
    caller: RomanCaller,
    sessionId: string,
    id: string,
    content: string,
    fixedReply = false,
  ): Promise<{ row: RomanMessage; replayed: boolean }> {
    const mark = fixedReply ? ROMAN_FIXED_REPLY_PENDING_MARK : ROMAN_REPLY_PENDING_MARK;
    // Two lines of this statement are read as they stand by test/send-once.table.spec.ts.
    // prettier-ignore
    const stored = await this.prisma.$transaction((tx) =>
      keyedWrite(tx, id, () => this.ownTurn(tx, caller, sessionId, id), () =>
        this.appendIn(tx, caller, sessionId, { role: 'user', content, id, completionTokens: ROMAN_REPLY_PENDING_MARK, ...(fixedReply ? { completionTokens: mark } : {}) })));
    if (!stored.replayed) this.openTurns.set(id, { sessionId, userId: caller.id, mark });
    return stored;
  }

  /**
   * SEND-ONCE-SERVER: what a key already holds in this caller's live chat: its stored user turn and, once Roman
   * has stored it, the reply (null while the first turn still runs, or when it ended before Roman stored any).
   * SEND-ONCE-PENDING-BE: `pending` tells those two apart: no reply, the mark still set, and the turn younger than
   * the bound. The turn is read before the reply, the opposite of the first send's order (reply stored, then mark
   * cleared), so a read that finds the mark gone also finds any reply there is.
   */
  async findKeyedTurn(
    caller: RomanCaller,
    sessionId: string,
    ids: RomanTurnIds,
  ): Promise<{ turn: RomanMessage; reply: RomanMessage | null; pending: boolean } | null> {
    const turn = await this.ownTurn(this.prisma, caller, sessionId, ids.turn);
    if (!turn) return null;
    const reply = await this.prisma.romanMessage.findFirst({
      where: { id: ids.reply, session_id: sessionId, user_id: caller.id, role: 'roman' },
    });
    // SEND-ONCE-CLEAR-BE: the bound follows the mark (a fixed reply needs no model, so its bound is short).
    const bound =
      turn.completion_tokens === ROMAN_REPLY_PENDING_MARK
        ? ROMAN_REPLY_PENDING_MAX_MS
        : turn.completion_tokens === ROMAN_FIXED_REPLY_PENDING_MARK
          ? ROMAN_FIXED_REPLY_PENDING_MAX_MS
          : null;
    const pending = !reply && bound !== null && Date.now() - turn.created_at.getTime() < bound;
    return { turn, reply, pending };
  }

  /**
   * SEND-ONCE-PENDING-BE: a keyed turn's first send has ended, so a resend now reads the final answer. Never throws:
   * a clear that throws or matches no row (SEND-ONCE-CLEAR-BE: a role row security stops, or a deleted chat) is
   * logged by code, and the mark then lasts only until its bound. Its where names the turn, not the mark, so a turn
   * the shutdown hook already cleared still matches.
   */
  async clearReplyPending(caller: RomanCaller, sessionId: string, turnId: string): Promise<void> {
    try {
      const { count } = await this.prisma.romanMessage.updateMany({
        where: { id: turnId, session_id: sessionId, user_id: caller.id, role: 'user' },
        data: { completion_tokens: null },
      });
      if (count === 0) this.logger.warn(`roman.reply_pending_clear_noop session=${sessionId}`);
    } catch (err) {
      this.logger.warn(
        `roman.reply_pending_clear_failed session=${sessionId}: ${romanErrorTag(err)}`,
      );
    } finally {
      this.openTurns.delete(turnId);
      if (this.openTurns.size === 0) this.openTurnsEnded?.();
    }
  }

  /**
   * SEND-ONCE-CLEAR-BE: at shutdown (Nest runs this before the global PrismaModule's $disconnect and before the HTTP
   * server stops), the keyed turns this process stored get until ROMAN_SHUTDOWN_WAIT_MS to end by themselves; the
   * marks of those still open (any stored during the wait included) are cleared in one write, scoped per turn to its
   * id, chat, member, role and own mark, with a deadline, so a resend reads ROMAN_UNAVAILABLE instead of waiting out
   * the bound for a reply this process may not live to store. No open turn: no query. Never throws.
   */
  async onModuleDestroy(): Promise<void> {
    if (this.openTurns.size === 0) return;
    await new Promise<void>((done) => {
      const timer = setTimeout(done, ROMAN_SHUTDOWN_WAIT_MS);
      this.openTurnsEnded = () => {
        clearTimeout(timer);
        done();
      };
    });
    this.openTurnsEnded = undefined;
    const open = [...this.openTurns];
    if (open.length === 0) return;
    let timer: NodeJS.Timeout | undefined;
    try {
      const cleared = await Promise.race([
        this.prisma.romanMessage.updateMany({
          where: {
            OR: open.map(([id, t]) => ({
              id,
              session_id: t.sessionId,
              user_id: t.userId,
              role: 'user' as const,
              completion_tokens: t.mark,
            })),
          },
          data: { completion_tokens: null },
        }),
        new Promise<null>(
          (done) => (timer = setTimeout(() => done(null), ROMAN_SHUTDOWN_CLEAR_MS)),
        ),
      ]);
      if (!cleared)
        this.logger.warn(`roman.reply_pending_shutdown_clear_timeout turns=${open.length}`);
      else if (cleared.count < open.length) {
        this.logger.warn(
          `roman.reply_pending_shutdown_clear_noop turns=${open.length} cleared=${cleared.count}`,
        );
      }
    } catch (err) {
      this.logger.warn(
        `roman.reply_pending_shutdown_clear_failed turns=${open.length}: ${romanErrorTag(err)}`,
      );
    } finally {
      clearTimeout(timer);
    }
  }

  /** SEND-ONCE-SERVER: a racing first send that lost the keyed lock gives back the message it counted. */
  async giveBackTurn(debit: RomanUsageDebit | null): Promise<void> {
    if (debit) await releaseRomanUsage(this.prisma, debit);
  }

  private ownTurn(
    db: Pick<Prisma.TransactionClient, 'romanMessage'>,
    caller: RomanCaller,
    sessionId: string,
    id: string,
  ) {
    return db.romanMessage.findFirst({
      where: { id, session_id: sessionId, user_id: caller.id, role: 'user' },
    });
  }

  private async appendIn(
    tx: Prisma.TransactionClient,
    caller: RomanCaller,
    sessionId: string,
    data: Parameters<RomanService['appendMessage']>[2],
  ): Promise<RomanMessage> {
    const live = await tx.romanSession.updateMany({
      where: { id: sessionId, user_id: caller.id, deleted_at: null },
      data: {
        message_count: { increment: 1 },
        last_activity_at: new Date(),
      },
    });
    if (live.count === 0) {
      throw romanSessionNotFound();
    }
    return tx.romanMessage.create({
      data: {
        ...(data.id ? { id: data.id } : {}),
        session_id: sessionId,
        user_id: caller.id,
        role: data.role,
        content: data.content,
        prompt_tokens: data.promptTokens ?? null,
        completion_tokens: data.completionTokens ?? null,
        model_id: data.modelId ?? null,
        interrupted: data.interrupted ?? false,
        parent_message_id: data.parentMessageId ?? null,
        ...(data.copilot ? { copilot: data.copilot } : {}),
      },
    });
  }

  // ─── Rate limiting ─────────────────────────────────────────────────────────

  /**
   * Count this turn against the client's 100 Roman messages today (their
   * local day), or throw the 429 ROMAN_RATE_LIMIT (roman-usage.ts). Coaches
   * and owners are not counted. The controller runs it after every other check.
   */
  async assertWithinRateLimit(caller: RomanCaller, peek = false): Promise<RomanUsageDebit | null> {
    return consumeRomanUsage(this.prisma, caller, 'chat_message', new Date(), peek);
  }

  // ─── AI consent (R2b) ────────────────────────────────────────────────────

  /**
   * Whose data a Roman turn sends. A client (role `student`) sends their own
   * conversation: their live box-2 grant is required. Coaches and owners
   * chat about their own work; the server loads no client record into the
   * prompt (coach_own_scope), and their own grant is required
   * (COACH-AI-CONSENT, 403 coach_ai_consent_required).
   */
  dataSubjectFor(caller: RomanCaller): AiDataSubject {
    return caller.role === 'coach' || caller.role === 'owner'
      ? noClientDataSubject('coach_own_scope', caller.id)
      : clientDataSubject(caller.id, 'client');
  }

  /**
   * Refuse early (403 ai_consent_required) so the controller can answer
   * before it stores the user turn or opens the stream. The stream re-checks
   * immediately before the provider request regardless.
   */
  async assertMayUseAi(caller: RomanCaller): Promise<void> {
    await this.egress.assertMaySend(this.dataSubjectFor(caller), 'anthropic', 'roman.chat');
  }

  // ─── Anthropic streaming ─────────────────────────────────────────────────

  /** Current per-session voice budget surfaced to the model. */
  private voiceStateOf(session: RomanSession): RomanSessionVoiceState {
    return {
      quipsInSession: session.quips_in_session,
      exclamationUsed: session.exclamation_used,
    };
  }

  /**
   * Assemble the tail-slice of prior turns for the API call (brief §3): the
   * most recent ROMAN_MAX_CONTEXT_TURNS messages, oldest-first, mapped to the
   * Anthropic message shape. Phase 1 does NOT summarise older turns.
   * `about`: the client this coach turn may speak of; every other client's answer is left out (sentAgain).
   */
  async buildContextTurns(
    sessionId: string,
    about: string | null = null,
  ): Promise<{ role: 'user' | 'assistant'; content: string }[]> {
    const recent = await this.prisma.romanMessage.findMany({
      where: { session_id: sessionId },
      orderBy: { created_at: 'desc' },
      take: ROMAN_MAX_CONTEXT_TURNS,
    });
    return recent.reverse().map((m) => ({
      role: m.role === 'user' ? ('user' as const) : ('assistant' as const),
      // COPILOT-BE2: an earlier Copilot reply's [n] point at that turn's facts, not this one's.
      content: sentAgain(m, about),
    }));
  }

  /**
   * One Roman reply to the freshly stored user turn (OR-113-2 launch path).
   *
   *  1. Feature flag + provider key (coded 503s, never a raw SDK error).
   *  2. Deterministic SafetyRouter on the normalised user text (A-R4-1).
   *     Emergency / self-harm / urgent symptoms answer with fixed templates:
   *     no model call, no client data loaded, nothing sent to a provider.
   *     Urgent symptoms also alert the client's coach, and so does an
   *     eating-disorder message once the reply is ready (owner 22a, 57).
   *  3. Box-2 consent via the single egress gate BEFORE any client data is
   *     read (B-R8-1); the gate re-reads the grant again inside the send.
   *  4. Daily spend cap: reserve the worst-case cost first, fail closed.
   *  5. ONE immutable grounding bundle for the turn (B-R8-2): the same object
   *     feeds the prompt, the post-check and the ledger's context hash. A
   *     build failure is logged by class/code only and the turn runs in the
   *     explicit degraded mode (A-R3-1).
   *  6. The model reply is BUFFERED, post-checked, and only then persisted,
   *     once, and emitted (A-R4-4): no unvalidated text is ever stored,
   *     streamed, or readable through GET messages, on success, abort or
   *     error alike.
   */
  async *streamAssistantTurn(
    caller: RomanCaller,
    session: RomanSession,
    opts: {
      signal?: AbortSignal;
      userMessage?: string;
      userMessageId?: string;
      usageDebit?: RomanUsageDebit | null;
      copilot?: boolean;
      /** SEND-ONCE-SERVER: a keyed turn's reply id (romanTurnIds), so a replay of the key finds this reply. */
      replyId?: string;
      /** COACH-ROMAN-CLIENT-BE: the client's AI help went between the check and the send: answered without the client. */
      heldBack?: boolean;
    } = {},
  ): AsyncGenerator<RomanStreamChunk> {
    // Defence-in-depth flag re-check (brief §1.6): never drive the model OFF.
    if (!isRomanChatEnabled()) {
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_UNAVAILABLE,
        message: romanFailureMessage('switched_off', caller.role),
      });
    }
    const userMessage = opts.userMessage ?? (await this.latestUserMessage(caller, session.id));
    // B-913-2: the controller has stored this turn; skip it so this reads the
    // same five earlier turns as the controller's pre-check.
    const earlier = await this.earlierUserText(caller, session.id, userMessage);
    const [ownWords] = await this.ownWordsOf(caller, session.id, [userMessage]);
    const route = classifySafety(ownWords, earlier);

    if (
      route.short_circuit &&
      (route.class === 'emergency' ||
        route.class === 'self_harm' ||
        route.class === 'urgent_symptoms')
    ) {
      // Owner 22a and ROMAN-CRISIS-ALERT: every fixed reply alerts the coach
      // (a crisis reply only once its switch is on), and a reply that did says
      // so (#CRISIS-WORDING).
      const urgent = route.class === 'urgent_symptoms';
      const alertType = urgent ? 'roman_urgent_reply' : 'roman_crisis_reply';
      const told =
        (urgent || isRomanCrisisAlertEnabled()) &&
        (await this.alertCoachOfSafetyReply(caller, session, alertType, opts.userMessageId));
      const text = ROMAN_SAFETY_TEMPLATES[route.class];
      const reply = told ? `${text} ${ROMAN_COACH_TOLD_LINE}` : text;
      yield* this.fixedSafetyReply(
        caller,
        session,
        reply,
        ROMAN_SAFETY_ROUTE_REASON[route.class],
        opts.replyId,
      );
      return;
    }

    // The crisis templates above need no model; every other turn does.
    if (!this.anthropic) {
      Sentry.captureMessage('roman.provider_not_configured', {
        level: 'error',
        tags: { feature: 'roman', op: 'roman.turn' },
      });
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_UNAVAILABLE,
        message: romanFailureMessage('not_configured', caller.role),
      });
    }

    const subject = this.dataSubjectFor(caller);
    // B-R8-1: refuse before any client data is read or any spend reserved.
    await this.egress.assertMaySend(subject, 'anthropic', 'roman.chat');

    const grounded = session.surface === 'client' && caller.role === 'student';
    // COACH-ROMAN-CLIENT-BE: whom the coach means, before any spend. A question back needs no model.
    const coachSide = session.surface === 'coach';
    const coachTurn =
      coachSide && caller.role === 'coach' && this.coachClient
        ? await this.coachClient.turnOf(caller.id, session.id, userMessage, opts.heldBack)
        : null;
    if (coachTurn?.kind === 'ask') {
      yield* this.fixedCoachReply(caller, session, coachTurn, opts.replyId);
      return;
    }
    const inQuestion = coachTurn?.kind === 'client' ? coachTurn : null;
    // B-668-1: the coach pool is re-checked here (the controller checked it
    // before storing the turn) and refuses before any spend is reserved.
    const poolCoachId = await this.assertCoachPoolOpen(caller);

    let bundle: RomanClientContextBundle | null = null;
    let contextUnavailable = false;
    if (grounded) {
      // ROMANCAP-C (f): locked out for not paying their coach: chat, no context.
      bundle = (await this.lockedOut(caller)) ? null : await this.loadTurnBundle(caller);
      contextUnavailable = bundle === null;
    }
    // R11-00: grounded turns with a bundle only; the coach surface never
    // augments. A failing augmenter only drops its own block.
    // R11-T2A: a memory or coach-method block needs the client's 'memory'
    // scope (client-ai-v5). A v4 holder gets today's prompt and send.
    const { augmentRun, sendSubject } =
      grounded && bundle
        ? await this.memoryScopeOf(caller, subject, bundle, userMessage)
        : {
            augmentRun: null,
            // The gate re-reads this client's and the coach's grant at the send.
            sendSubject: inQuestion
              ? clientDataSubject(inQuestion.about, 'coach', 'base', caller.id)
              : subject,
          };
    // R11-T2B: a tools turn (flag on, toolbox provided, grounded with a
    // bundle) reserves every call it may make; any other turn is today's.
    // R11-T3: only a tools turn's prompt carries the tools and answer sections.
    const toolsTurn = this.toolsTurnOf(grounded && bundle !== null);
    const metBefore = grounded && (await this.hasEarlierChat(caller, session));
    // COPILOT-BE2: a Copilot turn (grounded, with a bundle) adds the numbered facts; if they cannot be read it is a plain turn.
    const copilot =
      opts.copilot && grounded && bundle && this.copilot
        ? await this.copilot.facts(caller.id, bundle.context).catch((err: unknown) => {
            this.logger.warn(
              `roman.copilot_facts_unavailable session=${session.id} code=${(err as { code?: string }).code ?? 'unknown'}`,
            );
            return null;
          })
        : null;
    const augments = [
      ...(augmentRun?.applied.map((a) => a.block) ?? []),
      ...(copilot ? [copilotSection(copilot)] : []),
    ];

    const system = buildRomanSystemPrompt({
      surface: session.surface,
      voice: this.voiceStateOf(session),
      subjectContext:
        typeof session.subject_context_json === 'string' ? session.subject_context_json : null,
      routerHint: routerHintFor(route.class),
      clientData: bundle?.rendered ?? null,
      clientDataUnavailable: contextUnavailable,
      ...(augments.length > 0 ? { augments } : {}),
      ...(toolsTurn ? { tools: true } : {}),
      ...(metBefore ? { metBefore: true } : {}),
      ...(inQuestion ? { coachClient: { block: inQuestion.block.text } } : {}),
      ...(coachTurn?.kind === 'none' ? { coachClient: 'none' as const } : {}),
    });
    // B-651-4: the reservation is an upper bound of THIS payload, built from
    // the exact system prompt and history that will be sent (trimmed to the
    // enforceable input budget, oldest turns first), never a fixed estimate.
    const payload = boundRomanPayload(
      system,
      await this.buildContextTurns(session.id, inQuestion?.about),
    );
    const messages = payload.messages;
    const L = ROMAN_TOOL_LIMITS;
    const roundBound = payload.inputTokenBound + L.max_calls_per_turn * L.max_result_chars;
    const toolLoop = this.toolLoopFor(caller, toolsTurn, sendSubject, system, roundBound);
    const reservation = toolLoop
      ? await this.reserveDailySpend(
          caller,
          (L.max_rounds + 1) * roundBound,
          (L.max_rounds + 1) * ROMAN_MAX_OUTPUT_TOKENS,
          opts.usageDebit,
        )
      : await this.reserveDailySpend(caller, payload.inputTokenBound, undefined, opts.usageDebit);
    // Every settle path that spent tokens also debits the coach pool (B-668-1).
    const settle = async (
      inputTokens: number,
      outputTokens: number,
      metadata: Record<string, string | number | boolean | string[] | null>,
    ): Promise<void> => {
      const meta = toolLoop ? { ...metadata, ...toolLoop.ledger() } : metadata;
      await this.settleSpend(reservation, inputTokens, outputTokens, meta);
      await this.debitCoachPool(poolCoachId, inputTokens, outputTokens, reservation);
    };

    let acc = '';
    let interrupted = false;
    let failed = false;
    let promptTokens: number | null = null;
    let completionTokens: number | null = null;
    // B-651-1: what is known about provider usage. `dispatched` turns true the
    // moment the request is handed to the SDK; `usageFinal` only when the final
    // message_delta carried the output count. A provider HTTP error before any
    // event (it answered with an error status) generated nothing.
    let dispatched = false;
    let sawEvent = false;
    let usageFinal = false;
    let providerRejected = false;
    let heldBack = false;

    // Own AbortController forwarded to the SDK so a client disconnect actively
    // cancels the upstream request (no orphan generation).
    const upstream = new AbortController();
    const forwardAbort = () => upstream.abort();
    if (opts.signal) {
      if (opts.signal.aborted) upstream.abort();
      else opts.signal.addEventListener('abort', forwardAbort, { once: true });
    }

    try {
      dispatched = true;
      // R11-T2B: a tools turn gets its final text from the loop (no stream).
      if (toolLoop) {
        acc = await toolLoop.run(messages, upstream.signal);
        promptTokens = toolLoop.input;
        completionTokens = toolLoop.output;
      }
      const stream = toolLoop
        ? []
        : await this.egress.anthropicMessagesStream(
            this.anthropic,
            sendSubject,
            'roman.chat',
            {
              model: ROMAN_MODEL_PHASE_1,
              max_tokens: ROMAN_MAX_OUTPUT_TOKENS,
              thinking: ROMAN_TURN_THINKING,
              output_config: { effort: ROMAN_TURN_EFFORT },
              system,
              messages,
            },
            { signal: upstream.signal },
          );
      for await (const event of stream) {
        sawEvent = true;
        if (opts.signal?.aborted) {
          interrupted = true;
          break;
        }
        if (event.type === 'content_block_delta' && event.delta?.type === 'text_delta') {
          acc += event.delta.text;
        } else if (event.type === 'message_delta') {
          const out = event.usage?.output_tokens;
          if (typeof out === 'number') {
            completionTokens = out;
            usageFinal = true;
          }
        } else if (event.type === 'message_start') {
          promptTokens = event.message?.usage?.input_tokens ?? promptTokens;
        }
      }
    } catch (err) {
      if (isAiEgressRefusal(err)) {
        // Refused by the consent gate before anything was sent: known zero
        // (R11-T2B: a tools turn settles the calls already answered).
        const known = toolLoop?.settled() ?? { input: 0, output: 0, kind: 'none_sent' };
        await settle(known.input, known.output, { outcome: 'refused', usage: known.kind });
        heldBack = inQuestion !== null && err instanceof AiConsentRequiredException;
        if (!heldBack) throw err;
      }
      interrupted = true;
      failed = !opts.signal?.aborted;
      providerRejected = !sawEvent && isProviderHttpError(err);
      this.logger.warn(`roman.stream_error session=${session.id}: ${romanErrorTag(err)}`);
    } finally {
      opts.signal?.removeEventListener('abort', forwardAbort);
      upstream.abort();
    }
    if (heldBack) {
      yield* this.streamAssistantTurn(caller, session, { ...opts, heldBack: true });
      return;
    }

    // Model failure before any text: honest, specific, coded. The user turn
    // stays stored; nothing is invented for Roman.
    if (!toolLoop && promptTokens !== null && promptTokens > payload.inputTokenBound) {
      // Should be impossible (tokens never exceed bytes); surfaced so the
      // bound can be corrected if a provider ever counts differently.
      this.logger.warn(
        `roman.input_bound_exceeded session=${session.id} reported=${promptTokens} bound=${payload.inputTokenBound}`,
      );
    }
    const usage =
      toolLoop?.settled() ??
      settledUsage({
        dispatched,
        providerRejected,
        usageFinal,
        promptTokens,
        completionTokens,
        inputTokenBound: payload.inputTokenBound,
      });
    if (failed && acc.trim().length === 0) {
      await settle(usage.input, usage.output, {
        outcome: 'model_error',
        usage: usage.kind,
      });
      Sentry.captureMessage('roman.model_unavailable', {
        level: 'warning',
        tags: { feature: 'roman', op: 'roman.turn' },
      });
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_MODEL_UNAVAILABLE,
        message: romanFailureMessage('model_unavailable', caller.role),
      });
    }

    // COPILOT-BE2: the suggestion line never reaches the post-check, the store or the client as text.
    const split = copilot ? splitCopilotReply(acc, copilot) : null;
    const checked = postCheckRomanReply(split ? split.text : acc, {
      routerClass: route.class,
      context: bundle ? withToolFacts(postCheckContextOf(bundle.context), toolLoop) : null,
      contextUnavailable: grounded && contextUnavailable,
      exclamationAllowed: false,
      fallbackFloorKcal: inQuestion?.block.floorKcal,
      ...(coachSide ? { coach: { loggedKcal: inQuestion?.block.loggedKcal } } : {}),
    });
    // COACH-ROMAN-CLIENT-BE: an amount that neither the block nor the coach gave is taken out, then code adds its line.
    const numbers =
      inQuestion && !checked.rewritten
        ? checkCoachNumbers(checked.text, {
            block: inQuestion.block.text,
            coachWords: messages.filter((m) => m.role === 'user').map((m) => m.content),
            first: inQuestion.first,
          })
        : checked.text;
    const held = coachTurn?.kind === 'held' ? coachTurn : null;
    const answer = [numbers, held?.line].filter(Boolean).join('\n\n');

    // Owner 57: an eating-disorder message alerts the coach (once per
    // conversation); the reply that did so says so, after the post-check.
    const reply =
      route.class === 'eating_disorder_risk' &&
      answer.trim().length > 0 &&
      (await this.alertCoachOfSafetyReply(
        caller,
        session,
        'roman_eating_disorder_reply',
        opts.userMessageId,
      ))
        ? `${answer}\n\n${ROMAN_COACH_TOLD_LINE}`
        : answer;

    // COPILOT-BE2: the facts the checked reply still cites, and a suggestion only on a whole, normal, unrewritten reply.
    const cited = copilot ? copilot.sources.filter((s) => reply.includes(`[${s.n}]`)) : [];
    const change =
      copilot && split && route.class === 'normal' && !checked.rewritten && !interrupted
        ? copilotChange(split.asked, copilot)
        : null;
    const suggestionId = change ? randomUUID() : null;

    // Persisted ONCE, already checked: what is stored is what the client sees.
    let persisted: RomanMessage;
    try {
      persisted = await this.appendMessage(caller, session.id, {
        role: 'roman',
        content: reply,
        promptTokens,
        completionTokens,
        modelId: ROMAN_MODEL_PHASE_1,
        interrupted,
        id: opts.replyId,
        ...(copilot
          ? {
              copilot: {
                question_id: opts.userMessageId ?? null,
                sources: cited,
                suggestion_id: suggestionId,
              },
            }
          : {}),
        ...(inQuestion ? { copilot: { about: inQuestion.about } } : {}),
        ...(held?.about ? { copilot: { about: held.about, held: true as const } } : {}),
      });
    } catch (err) {
      // The chat was deleted (or the write failed) while the model answered:
      // nothing is stored, but the tokens were spent, so the ledger settles
      // with the real usage instead of keeping the reservation estimate.
      await settle(usage.input, usage.output, {
        outcome: err instanceof NotFoundException ? 'session_gone' : 'persist_failed',
        usage: usage.kind,
      });
      throw err;
    }
    // OR-115-1: no router class and no guardrail names in the ledger (they
    // are health inferences); only whether the reply was rewritten and how
    // many checks fired.
    await settle(usage.input, usage.output, {
      outcome: interrupted ? 'interrupted' : 'ok',
      usage: usage.kind,
      rewritten: checked.rewritten,
      guardrail_count: checked.guardrails_applied.length,
      prompt_version: romanPromptVersionOf(session.surface),
      context_version: bundle?.context.version ?? null,
      context_hash: bundle?.hash ?? null,
      context_unavailable: grounded && contextUnavailable,
      ...(augmentRun ? augmentLedgerOf(augmentRun) : {}),
    });
    this.logger.log(
      `roman.turn session=${session.id} prompt_version=${romanPromptVersionOf(session.surface)} model_call=true rewritten=${checked.rewritten} guardrail_count=${checked.guardrails_applied.length} usage=${usage.kind} context=${bundle ? bundle.hash.slice(0, 12) : grounded ? 'unavailable' : 'none'}`,
    );

    const suggestion =
      change && suggestionId && this.copilot
        ? await this.copilot.saveSuggestion(suggestionId, caller.id, session.id, change)
        : null;

    if (reply.length > 0) yield { type: 'delta', text: reply };
    yield {
      type: 'done',
      text: reply,
      messageId: persisted.id,
      interrupted,
      ...(copilot ? { copilot: { sources: cited, suggestion } } : {}),
    };
  }

  /**
   * True when the SafetyRouter answers this message with a fixed emergency,
   * self-harm or urgent-symptoms template (no model call, no spend). The
   * controller uses it so such a message is never blocked by the turn limit,
   * the spend cap or the coach requirement.
   */
  async isSafetyShortCircuit(
    caller: RomanCaller,
    sessionId: string,
    message: string,
  ): Promise<boolean> {
    const [ownWords] = await this.ownWordsOf(caller, sessionId, [message]);
    return classifySafety(ownWords, await this.earlierUserText(caller, sessionId)).short_circuit;
  }

  /** CF-ROMAN-COPY-B-128: true when the message gets the eating-disorder fallback if the AI cannot answer. */
  async isEatingDisorderRisk(
    caller: RomanCaller,
    sessionId: string,
    message: string,
  ): Promise<boolean> {
    const [ownWords] = await this.ownWordsOf(caller, sessionId, [message]);
    return classifySafety(ownWords).class === 'eating_disorder_risk';
  }

  /**
   * CF-ROMAN-COPY-B-128 (owner default 10-07): the fixed eating-disorder reply
   * for a turn the AI cannot answer (the controller calls it when a turn-limit,
   * consent, daily-cap or coach-pool check refused). No model call, no spend;
   * the only read is whether the client has a coach, for the coach line.
   */
  async *streamEatingDisorderFallback(
    caller: RomanCaller,
    session: RomanSession,
    userMessageId?: string,
    replyId?: string,
  ): AsyncGenerator<RomanStreamChunk> {
    let hasCoach = false;
    try {
      if (caller.role === 'student') {
        const user = await this.prisma.user.findUnique({
          where: { id: caller.id },
          select: { coach_id: true },
        });
        hasCoach = Boolean(user?.coach_id);
      }
    } catch (err) {
      // The coachless wording is true for everyone; never block the reply.
      this.logger.warn(`roman.fallback_coach_read_failed: ${romanErrorTag(err)}`);
    }
    // Owner 57: the coach line follows the coach sentence when the alert went.
    const told =
      hasCoach &&
      (await this.alertCoachOfSafetyReply(
        caller,
        session,
        'roman_eating_disorder_reply',
        userMessageId,
      ));
    const text = romanEatingDisorderFallback(hasCoach, told);
    yield* this.fixedSafetyReply(
      caller,
      session,
      text,
      ROMAN_EATING_DISORDER_FALLBACK_REASON,
      replyId,
    );
  }

  /**
   * Owner 22a, 57 and ROMAN-CRISIS-ALERT: a Roman safety reply alerts the
   * client's current coach (the in-app alert and the quiet push). Urgent and
   * crisis (emergency, self-harm): one alert per reply. Eating disorder: at
   * most one per conversation (a fixed alert id, so a repeat or a race fails
   * on the key). The row holds no name and no message text, only the id of
   * the client's message (`roman_message_id`), which the alert card reads for
   * the current coach only; a crisis row holds not even that. True when this
   * call created the alert. A coachless client, a repeat or a failure (logged
   * by code) is false, and the reply is never blocked.
   */
  private async alertCoachOfSafetyReply(
    caller: RomanCaller,
    session: RomanSession,
    alertType: Extract<
      CoachAlertType,
      'roman_urgent_reply' | 'roman_eating_disorder_reply' | 'roman_crisis_reply'
    >,
    userMessageId: string | undefined,
  ): Promise<boolean> {
    if (caller.role !== 'student' || session.surface !== 'client' || !this.coachAlerts) {
      return false;
    }
    const once = alertType === 'roman_eating_disorder_reply';
    try {
      const user = await this.prisma.user.findUnique({
        where: { id: caller.id },
        select: { coach_id: true },
      });
      if (!user?.coach_id) return false;
      await this.coachAlerts.createAlert({
        ...(once ? { id: onceAlertId(alertType, session.id) } : {}),
        coachId: user.coach_id,
        clientId: caller.id,
        alertType,
        severity: once ? 'warning' : 'critical',
        message: SAFETY_ALERT_PUSH_BODY[alertType],
        ...(alertType === 'roman_crisis_reply'
          ? {}
          : { payload: { roman_message_id: userMessageId ?? null } }),
      });
      return true;
    } catch (err) {
      if ((err as { code?: unknown } | null)?.code === 'P2002') return false;
      this.logger.warn(`roman.safety_alert_failed: ${romanErrorTag(err)}`);
      return false;
    }
  }

  /** A deterministic safety reply: stored once, audited by reason code only, then emitted. */
  private async *fixedSafetyReply(
    caller: RomanCaller,
    session: RomanSession,
    text: string,
    reason: string,
    replyId?: string,
  ): AsyncGenerator<RomanStreamChunk> {
    const persisted = await this.appendMessage(caller, session.id, {
      role: 'roman',
      content: text,
      modelId: ROMAN_SAFETY_ROUTER_MODEL_ID,
      interrupted: false,
      id: replyId,
    });
    // OR-115-1 (C-651-5): one neutral action name and no class in the log
    // line. The closed reason code lives only in AuditLog.metadata, which
    // the owner audit list never returns and #608's erasure manifest nulls
    // for this actor.
    this.logger.warn(
      `roman.turn session=${session.id} prompt_version=${romanPromptVersionOf(session.surface)} model_call=false template=fixed`,
    );
    await this.audit?.write({
      action: AuditAction.ROMAN_SAFETY_ROUTE,
      actorId: caller.id,
      actorRole: caller.role,
      targetType: 'RomanSession',
      targetId: session.id,
      metadata: { route_reason: reason },
    });
    yield { type: 'delta', text };
    yield { type: 'done', text, messageId: persisted.id, interrupted: false };
  }

  /** COACH-ROMAN-CLIENT-BE: "Which one do you mean?": no model, no spend, stored with the clients it names. */
  private async *fixedCoachReply(
    caller: RomanCaller,
    session: RomanSession,
    { text, about }: { text: string; about: string[] },
    replyId?: string,
  ): AsyncGenerator<RomanStreamChunk> {
    const persisted = await this.appendMessage(caller, session.id, {
      role: 'roman',
      content: text,
      copilot: { about },
      id: replyId,
    });
    this.logger.log(
      `roman.turn session=${session.id} prompt_version=${romanPromptVersionOf(session.surface)} model_call=false template=which_client`,
    );
    yield { type: 'delta', text };
    yield { type: 'done', text, messageId: persisted.id, interrupted: false };
  }

  /**
   * CF-ROMAN-COPY-B-128 (owner default 10-07): the client has a live chat with
   * messages from an earlier day, so Roman is not reintroduced. A failed read
   * means no line (the prompt as before), never a failed turn.
   */
  private async hasEarlierChat(caller: RomanCaller, session: RomanSession): Promise<boolean> {
    try {
      const earlier = await this.prisma.romanSession.findFirst({
        where: {
          user_id: caller.id,
          surface: session.surface,
          id: { not: session.id },
          deleted_at: null,
          message_count: { gt: 0 },
        },
        select: { id: true },
      });
      return earlier !== null && earlier !== undefined;
    } catch (err) {
      this.logger.warn(`roman.earlier_chat_read_failed: ${romanErrorTag(err)}`);
      return false;
    }
  }

  /**
   * R11-00: run the registered augmenters (none on main). Returns null when
   * none are registered so the turn and its ledger row stay exactly as before.
   */
  private async runAugmenters(
    caller: RomanCaller,
    bundle: RomanClientContextBundle,
    userMessage: string,
  ): Promise<RomanAugmentRun | null> {
    const list = this.augmenters ?? [];
    if (list.length === 0) return null;
    return runRomanTurnAugmenters(list, caller, bundle, userMessage, {
      timeoutMs: ROMAN_TURN_AUGMENTER_TIMEOUT_MS,
      onFailure: (f) => {
        this.logger.warn(
          `roman.augment_omitted kind=${f.kind} reason=${f.reason}${
            f.err !== undefined ? ` ${romanErrorTag(f.err)}` : ''
          }`,
        );
      },
    });
  }

  /** R11-T2B/T3: flag on, toolbox and provider present, grounded turn with a bundle. */
  private toolsTurnOf(groundedWithBundle: boolean): boolean {
    return isRomanToolsEnabled() && !!this.toolbox && !!this.anthropic && groundedWithBundle;
  }

  /**
   * R11-T2B: the tool loop for this turn, or null (flag off, no toolbox, or
   * not a grounded turn with a bundle). Every call goes through the same
   * egress gate, subject and body as today's stream, plus the tools.
   */
  private toolLoopFor(
    caller: RomanCaller,
    toolsTurn: boolean,
    subject: AiDataSubject,
    system: string,
    roundInputBound: number,
  ): RomanToolLoop | null {
    const toolbox = this.toolbox;
    const handle = this.anthropic;
    if (!toolsTurn || !toolbox || !handle) return null;
    return new RomanToolLoop({
      toolbox,
      caller,
      roundInputBound,
      send: (call, messages, signal) =>
        this.egress.anthropicMessagesCreate(
          handle,
          subject,
          'roman.chat',
          {
            model: ROMAN_MODEL_PHASE_1,
            max_tokens: ROMAN_MAX_OUTPUT_TOKENS,
            thinking: ROMAN_TURN_THINKING,
            output_config: { effort: ROMAN_TURN_EFFORT },
            system,
            messages,
            ...call,
          },
          { signal },
        ),
    });
  }

  /**
   * R11-T2A memory-scope rule. No registered augmenter = no extra read and the
   * base subject. Otherwise the caller's 'memory' grant is read once, BEFORE
   * any augmenter runs (R11-FIX U2): without it no augmenter reads the
   * client's notes and every kind is omitted (the prompt is exactly today's);
   * with it an applied block sends with scope 'memory', so the gate re-checks
   * v5 at send time.
   */
  private async memoryScopeOf(
    caller: RomanCaller,
    subject: AiDataSubject,
    bundle: RomanClientContextBundle,
    userMessage: string,
  ): Promise<{ augmentRun: RomanAugmentRun | null; sendSubject: AiDataSubject }> {
    const list = this.augmenters ?? [];
    if (list.length === 0) return { augmentRun: null, sendSubject: subject };
    const granted = await this.egress.consentedClients([caller.id], 'memory', 'client');
    if (!granted.has(caller.id)) {
      this.logger.log('roman.augment_dropped reason=no_memory_scope');
      const omitted = ROMAN_TURN_AUGMENT_ORDER.filter((k) => list.some((a) => a.kind === k));
      return { augmentRun: { applied: [], omitted }, sendSubject: subject };
    }
    const ran = await this.runAugmenters(caller, bundle, userMessage);
    // COACH-AI-CONSENT: a block made from a coach's own text (coach method) is left out unless that
    // coach allows AI (read now); a kept one sends with the coach named, so the gate re-reads it.
    const coachId = ran?.applied.find((a) => a.coach_id)?.coach_id;
    const keep = !coachId || (await this.egress.coachConsented(coachId));
    const dropped = keep || !ran ? [] : ran.applied.filter((a) => a.coach_id).map((a) => a.kind);
    const run =
      ran && dropped.length
        ? { applied: ran.applied.filter((a) => !a.coach_id), omitted: [...ran.omitted, ...dropped] }
        : ran;
    if (!run || run.applied.length === 0) return { augmentRun: run, sendSubject: subject };
    const memory = clientDataSubject(caller.id, 'client', 'memory', keep ? coachId : undefined);
    return { augmentRun: run, sendSubject: memory };
  }

  /**
   * The caller's own last few turns in the session, for the safety router: a
   * weight-loss medicine named earlier counts for a red flag reported now.
   * Scoped to the caller, so an unverified session id reads nothing else.
   * `storedTurn`: the current turn, already stored, is skipped (B-913-2), so the
   * pre-check (before storing) and the reply path read the same five turns.
   */
  private async earlierUserText(
    caller: RomanCaller,
    sessionId: string,
    storedTurn?: string,
  ): Promise<string> {
    try {
      const rows = await this.prisma.romanMessage.findMany({
        where: { session_id: sessionId, user_id: caller.id, role: 'user' },
        orderBy: { created_at: 'desc' },
        take: storedTurn === undefined ? 5 : 6,
        select: { content: true },
      });
      // Raw against raw: the stored turn is the text as sent, quote included.
      if (storedTurn !== undefined && rows[0]?.content === storedTurn) rows.shift();
      const own = await this.ownWordsOf(
        caller,
        sessionId,
        rows.slice(0, 5).map((r) => r.content),
      );
      return own.join('. ');
    } catch (err) {
      this.logger.warn(`roman.safety_history_failed: ${romanErrorTag(err)}`);
      return '';
    }
  }

  /**
   * ROMAN-QUOTE-SAFETY-BE: for each raw text, the member's own words when it is a Reply whose quote is the phone's
   * exact excerpt of one of Roman's stored replies in the caller's own client-surface chat, else the text as sent
   * (ROMAN-QUOTE-READERS-BE: the shared read and proof, roman-quote-read.ts). No text in that shape: no read; a
   * failed read leaves every text whole: today's answer.
   */
  private async ownWordsOf(
    caller: RomanCaller,
    sessionId: string,
    texts: string[],
  ): Promise<string[]> {
    return ownWordsOfTurns(
      this.prisma,
      caller.id,
      texts.map((text) => ({ text, sessionId })),
      (code) => this.logger.warn(`roman.safety_quote_failed: ${code}`),
    );
  }

  /** Newest user turn of the caller's session (the controller stores it first). */
  private async latestUserMessage(caller: RomanCaller, sessionId: string): Promise<string> {
    const row = await this.prisma.romanMessage.findFirst({
      where: { session_id: sessionId, user_id: caller.id, role: 'user' },
      orderBy: { created_at: 'desc' },
      select: { content: true },
    });
    return row?.content ?? '';
  }

  /** The Day-10 dunning lock (DunningLockoutGuard's rule); fails open like the guard. */
  private async lockedOut(caller: RomanCaller): Promise<boolean> {
    if (!isDunningV2Enabled()) return false;
    try {
      return (await effectiveLock(this.prisma, caller.id)).locked;
    } catch (err) {
      this.logger.warn(`roman.lock_check_failed: ${romanErrorTag(err)}`);
      return false;
    }
  }

  /**
   * B-R8-2 / A-R3-1: build the turn's grounding bundle exactly once. A failure
   * is logged with the sanitised diagnostic only (never err.message, which can
   * carry query arguments) and reported to Sentry; the caller then runs the
   * turn in degraded mode.
   */
  private async loadTurnBundle(caller: RomanCaller): Promise<RomanClientContextBundle | null> {
    if (!this.clientContext) {
      this.logger.error('roman.context_builder_missing');
      return null;
    }
    try {
      return await this.clientContext.getBundle({ id: caller.id, role: caller.role });
    } catch (err) {
      this.logger.error(`roman.context_failed: ${romanErrorTag(err)}`);
      Sentry.captureException(romanSanitizedError('roman.context_failed', err), {
        tags: { feature: 'roman', op: 'roman.context' },
      });
      return null;
    }
  }

  // ─── Daily spend cap (OR-113-2) ──────────────────────────────────────────

  /** The configured cap; an invalid value falls back to the default (never "no cap"). */
  dailyCostCapUsd(env: NodeJS.ProcessEnv = process.env): number {
    const raw = env.ROMAN_DAILY_COST_CAP_USD;
    if (raw === undefined || raw.trim() === '') return ROMAN_DAILY_COST_CAP_USD_DEFAULT;
    const n = Number(raw);
    return Number.isFinite(n) && n >= 0 ? n : ROMAN_DAILY_COST_CAP_USD_DEFAULT;
  }

  static costUsd(inputTokens: number, outputTokens: number): number {
    return (
      (inputTokens * ROMAN_PRICE_PER_MTOK.input + outputTokens * ROMAN_PRICE_PER_MTOK.output) /
      1_000_000
    );
  }

  /** Worst-case prompt tokens of one turn (the daily reservation holds this much). */
  static readonly PROMPT_RESERVE_TOKENS = ROMAN_MAX_CONTEXT_TURNS * 600 + 6000;

  /**
   * B-668-1 (Sol): the most one turn can cost, in whole cents. The coach pool
   * admits a paid turn only when this much credit is left, so a remainder
   * smaller than a reply is never answered for free.
   */
  static worstCaseTurnCents(): number {
    return Math.ceil(
      RomanService.costUsd(RomanService.PROMPT_RESERVE_TOKENS, ROMAN_MAX_OUTPUT_TOKENS) * 100,
    );
  }

  /**
   * Read-only capacity check the controller runs BEFORE storing the user
   * turn, so a client who hits the daily cap is told so without leaving an
   * unanswered message behind. Same fail-closed rule as the reservation.
   */
  async assertDailyCapacity(caller?: RomanCaller): Promise<void> {
    const now = new Date();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    let used: number;
    try {
      const agg = await this.prisma.aiRequestAudit.aggregate({
        where: { capability: ROMAN_LEDGER_CAPABILITY, created_at: { gte: dayStart } },
        _sum: { prompt_token_estimate: true, response_token_estimate: true },
      });
      used = RomanService.costUsd(
        agg._sum.prompt_token_estimate ?? 0,
        agg._sum.response_token_estimate ?? 0,
      );
    } catch (err) {
      this.logger.error(`roman.spend_ledger_failed: ${romanErrorTag(err)}`);
      Sentry.captureException(romanSanitizedError('roman.spend_ledger_failed', err), {
        tags: { feature: 'roman', op: 'roman.spend' },
      });
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_UNAVAILABLE,
        message: romanFailureMessage('capacity_unknown', caller?.role),
      });
    }
    if (used >= this.dailyCostCapUsd()) {
      const tomorrow = dayStart.getTime() + 24 * 60 * 60 * 1000;
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_CAPACITY_REACHED,
        message: romanFailureMessage('capacity_reached', caller?.role),
        retryAfterSeconds: Math.max(60, Math.ceil((tomorrow - now.getTime()) / 1000)),
      });
    }
  }

  /**
   * B-651-4 / B-651-5: admit this turn only if today's total PLUS this turn's
   * upper-bound cost (exact payload bound + max output) stays within the cap,
   * and do the compare and the reservation insert atomically. A transaction-
   * scoped advisory lock keyed on the UTC day serialises every admission
   * across replicas, so two concurrent affordable turns can never both be
   * rejected, and admitted reservations never sum above the cap. Over the
   * cap: nothing is inserted and the turn is a coded 503 with specific copy.
   * Any ledger failure: coded 503, no provider call (fail closed).
   * R11-T2B: a tools turn passes the output bound of all its calls.
   * ROMANCOUNT: a refused turn gives its counted message back here (`usageDebit`).
   */
  async reserveDailySpend(
    caller: RomanCaller,
    inputTokenBound: number,
    outputTokenBound: number = ROMAN_MAX_OUTPUT_TOKENS,
    usageDebit: RomanUsageDebit | null = null,
  ): Promise<string> {
    const requestId = `roman:${randomUUID()}`;
    const cap = this.dailyCostCapUsd();
    const now = new Date();
    const dayStart = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()));
    const dayKey = Math.floor(dayStart.getTime() / 86_400_000);
    const promptReserve = Math.max(0, Math.ceil(inputTokenBound));
    const outputReserve = Math.max(0, Math.ceil(outputTokenBound));
    const reserveUsd = RomanService.costUsd(promptReserve, outputReserve);
    let admitted: boolean;
    try {
      admitted = await this.prisma.$transaction(async (tx) => {
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ROMAN_SPEND_LOCK_NAMESPACE}::int4, ${dayKey}::int4)`;
        const agg = await tx.aiRequestAudit.aggregate({
          where: { capability: ROMAN_LEDGER_CAPABILITY, created_at: { gte: dayStart } },
          _sum: { prompt_token_estimate: true, response_token_estimate: true },
        });
        const used = RomanService.costUsd(
          agg._sum.prompt_token_estimate ?? 0,
          agg._sum.response_token_estimate ?? 0,
        );
        if (used + reserveUsd > cap) {
          if (usageDebit) await releaseRomanUsage(tx, usageDebit);
          return false;
        }
        await tx.aiRequestAudit.create({
          data: {
            request_id: requestId,
            capability: ROMAN_LEDGER_CAPABILITY,
            requester_id: caller.id,
            requester_role: caller.role,
            subject_user_id: caller.role === 'student' ? caller.id : null,
            provider: 'anthropic',
            model: ROMAN_MODEL_PHASE_1,
            enabled: true,
            prompt_token_estimate: promptReserve,
            response_token_estimate: outputReserve,
            metadata: { state: 'reserved' },
          },
        });
        return true;
      });
    } catch (err) {
      this.logger.error(`roman.spend_ledger_failed: ${romanErrorTag(err)}`);
      Sentry.captureException(romanSanitizedError('roman.spend_ledger_failed', err), {
        tags: { feature: 'roman', op: 'roman.spend' },
      });
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_UNAVAILABLE,
        message: romanFailureMessage('capacity_unknown', caller?.role),
      });
    }
    if (!admitted) {
      this.logger.warn(`roman.capacity_reached cap_usd=${cap}`);
      Sentry.captureMessage('roman.capacity_reached', {
        level: 'warning',
        tags: { feature: 'roman', op: 'roman.spend' },
      });
      const tomorrow = dayStart.getTime() + 24 * 60 * 60 * 1000;
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_CAPACITY_REACHED,
        message: romanFailureMessage('capacity_reached', caller?.role),
        retryAfterSeconds: Math.max(60, Math.ceil((tomorrow - now.getTime()) / 1000)),
      });
    }
    return requestId;
  }

  /**
   * Replace the reservation with the actual tokens and content-free
   * provenance (router class, guardrails applied, prompt / context version,
   * context hash; never message text). A failed settle leaves the
   * worst-case reservation in place, which only over-counts.
   */
  async settleSpend(
    requestId: string,
    inputTokens: number,
    outputTokens: number,
    metadata: Record<string, string | number | boolean | string[] | null>,
  ): Promise<void> {
    try {
      await this.prisma.aiRequestAudit.update({
        where: { request_id: requestId },
        data: {
          prompt_token_estimate: inputTokens,
          response_token_estimate: outputTokens,
          metadata: { state: 'settled', ...metadata },
        },
      });
    } catch (err) {
      this.logger.warn(`roman.spend_settle_failed: ${romanErrorTag(err)}`);
    }
  }

  // ─── Coach AI credit pool (B-668-1, owner 11:40-11:41) ──────────────────

  /**
   * Whose monthly pool pays for this caller's turns: a client's coach (a
   * sub-coach's client draws on the head coach), a coach's own (a
   * sub-coach's head coach). The owner and a client without a coach have no
   * pool; the per-client turn limit and the daily spend ceiling still apply.
   * Same attribution as the AI gateway (resolveBudgetCoachId).
   */
  private async poolCoachIdFor(
    budget: CoachAIBudgetService,
    caller: RomanCaller,
  ): Promise<string | null> {
    if (caller.role === 'owner') return null;
    if (caller.role === 'coach') return budget.resolveHeadCoachId(caller.id);
    const user = await this.prisma.user.findUnique({
      where: { id: caller.id },
      select: { coach_id: true },
    });
    return user?.coach_id ? budget.resolveHeadCoachId(user.coach_id) : null;
  }

  /**
   * B-668-1: refuse a paid turn when the coach's monthly pool is used up:
   * 402 COACH_AI_BUDGET_EXHAUSTED with copy written for the caller (a client
   * never sees the coach's credit figures; a coach also gets the pack
   * options). Runs in the controller before the user turn is stored and
   * again in the turn before any spend is reserved. A pool that cannot be
   * read fails closed (coded 503, no provider call). Returns the pool's
   * coach id for the debit, or null when the caller has no pool.
   */
  async assertCoachPoolOpen(caller: RomanCaller): Promise<string | null> {
    const budget = this.budget;
    if (!budget) return null;
    let coachId: string | null;
    let exhausted = false;
    try {
      coachId = await this.poolCoachIdFor(budget, caller);
      if (!coachId) return null;
      // B-668-1 (Sol): refuse unless the pool can still pay for a whole turn;
      // a remainder smaller than one reply gets the capacity message.
      const pre = await budget.canCharge(coachId, 0);
      // R11-T2B: a client whose turns may use tools must afford every call.
      const calls =
        isRomanToolsEnabled() && this.toolbox && caller.role === 'student'
          ? ROMAN_TOOL_LIMITS.max_rounds + 1
          : 1;
      exhausted =
        pre.budget.actual_used_cents + RomanService.worstCaseTurnCents() * calls >
        pre.budget.total_actual_available_cents;
    } catch (err) {
      this.logger.error(`roman.coach_pool_failed: ${romanErrorTag(err)}`);
      Sentry.captureException(romanSanitizedError('roman.coach_pool_failed', err), {
        tags: { feature: 'roman', op: 'roman.pool' },
      });
      throw new ServiceUnavailableException({
        code: ROMAN_ERROR_UNAVAILABLE,
        message: romanFailureMessage('capacity_unknown', caller.role),
      });
    }
    if (!exhausted) return coachId;
    this.logger.warn(`roman.coach_pool_empty role=${caller.role}`);
    if (romanAudienceOf(caller.role) === 'client') {
      throw new HttpException(
        { code: COACH_AI_BUDGET_EXHAUSTED_CODE, message: ROMAN_COACH_POOL_EMPTY_MESSAGE },
        HttpStatus.PAYMENT_REQUIRED,
      );
    }
    const dto = await budget.getBudgetDto(coachId);
    throw new CoachAiBudgetExhaustedException({
      code: COACH_AI_BUDGET_EXHAUSTED_CODE,
      message: romanCoachPoolEmptyMessage(
        creditPacksSoldInCallerApp(),
        poolRenewsSentence(dto.period_end),
      ),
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
   * B-668-1: debit the turn's actual cost (the same tokens the ledger
   * settles) from the coach pool, exact (CREDIT-METER-130: the pool rounds
   * once per period); a cost larger than the remainder consumes the remainder. The provider
   * call already happened, so a failed debit is logged and reported, never
   * thrown at the client.
   */
  private async debitCoachPool(
    coachId: string | null,
    inputTokens: number,
    outputTokens: number,
    requestId: string,
  ): Promise<void> {
    if (!coachId || !this.budget) return;
    const cents = RomanService.costUsd(inputTokens, outputTokens) * 100;
    if (cents <= 0) return;
    try {
      const debit = await this.budget.recordUsage({
        coachId,
        actualCostCents: cents,
        capability: ROMAN_LEDGER_CAPABILITY,
        contextId: requestId,
      });
      if (debit.recorded) return;
      // B-668-1 (Sol): the pool could not absorb the whole cost. Consume
      // what is left, so the pool reads used up and the next turn gets the
      // capacity message instead of another reply on the same remainder.
      const { budget } = await this.budget.canCharge(coachId, 0);
      const rest = budget.total_actual_available_cents - budget.actual_used_cents;
      this.logger.warn(`roman.coach_pool_short cents=${cents} rest=${rest}`);
      if (rest > 0) {
        await this.budget.recordUsage({
          coachId,
          actualCostCents: Math.min(rest, cents),
          capability: ROMAN_LEDGER_CAPABILITY,
          contextId: requestId,
        });
      }
    } catch (err) {
      this.logger.error(`roman.coach_pool_debit_failed: ${romanErrorTag(err)}`);
      Sentry.captureException(romanSanitizedError('roman.coach_pool_debit_failed', err), {
        tags: { feature: 'roman', op: 'roman.pool' },
      });
    }
  }

  // ─── helpers ─────────────────────────────────────────────────────────────

  private isUniqueViolation(err: unknown): boolean {
    return (
      typeof err === 'object' &&
      err !== null &&
      'code' in err &&
      (err as { code?: string }).code === 'P2002'
    );
  }
}

/**
 * R11-00: content-free ledger fields for a turn that ran augmenters: the kind
 * and hash of each applied block, and the kinds left out. Never block text.
 */
function augmentLedgerOf(run: RomanAugmentRun): { augments: string[]; augments_omitted: string[] } {
  return {
    augments: run.applied.map((a) => `${a.kind}:${a.hash}`),
    augments_omitted: [...run.omitted],
  };
}

/** pg_advisory_xact_lock namespace for the Roman daily spend admission: ASCII 'rmsp'. */
export const ROMAN_SPEND_LOCK_NAMESPACE = 0x72_6d_73_70;

/**
 * B-651-4: the enforceable input budget of one Roman request. History is
 * trimmed (oldest turns first) only when a payload would exceed it; ordinary
 * chats are far below it, so no turn of a normal conversation is dropped.
 */
export const ROMAN_MAX_INPUT_TOKEN_BOUND = 100_000;
/** Fixed per-request and per-message framing allowance (roles, separators). */
const ROMAN_REQUEST_OVERHEAD_TOKENS = 256;
const ROMAN_MESSAGE_OVERHEAD_TOKENS = 16;

/**
 * An upper bound of the input tokens a payload can cost: the provider's
 * tokenizer never emits more tokens than UTF-8 bytes, plus fixed framing.
 */
export function inputTokenUpperBound(
  system: string,
  messages: ReadonlyArray<{ content: string }>,
): number {
  let bytes = Buffer.byteLength(system, 'utf8') + ROMAN_REQUEST_OVERHEAD_TOKENS;
  for (const m of messages)
    bytes += Buffer.byteLength(m.content, 'utf8') + ROMAN_MESSAGE_OVERHEAD_TOKENS;
  return bytes;
}

/**
 * B-651-4: the exact payload that will be sent and its input-token upper
 * bound. Drops the oldest turns while the bound exceeds the budget, always
 * keeps the newest turn, and never starts the history with a Roman turn.
 */
export function boundRomanPayload(
  system: string,
  history: Array<{ role: 'user' | 'assistant'; content: string }>,
  budget: number = ROMAN_MAX_INPUT_TOKEN_BOUND,
): {
  messages: Array<{ role: 'user' | 'assistant'; content: string }>;
  inputTokenBound: number;
  trimmed: number;
} {
  const messages = [...history];
  let trimmed = 0;
  while (messages.length > 1 && inputTokenUpperBound(system, messages) > budget) {
    messages.shift();
    trimmed += 1;
  }
  while (messages.length > 1 && messages[0].role !== 'user') {
    messages.shift();
    trimmed += 1;
  }
  return { messages, inputTokenBound: inputTokenUpperBound(system, messages), trimmed };
}

/** The provider answered with an HTTP error status (it generated nothing). */
function isProviderHttpError(err: unknown): boolean {
  const status = err instanceof Error ? (err as { status?: unknown }).status : undefined;
  return typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599;
}

/**
 * B-651-1: what the ledger settles to. Known usage replaces the reservation;
 * unknown usage after a dispatched request keeps the conservative reserved
 * value for the unknown side (over-counting is the safe side of a hard cap):
 *   - not dispatched, or the provider answered with an HTTP error before any
 *     event: nothing was generated, known zero;
 *   - input unknown (no message_start): the payload's input bound;
 *   - output unknown (no final message_delta): the max output reservation.
 */
export function settledUsage(u: {
  dispatched: boolean;
  providerRejected: boolean;
  usageFinal: boolean;
  promptTokens: number | null;
  completionTokens: number | null;
  inputTokenBound: number;
}): {
  input: number;
  output: number;
  kind: 'none_sent' | 'provider_rejected' | 'final' | 'partial';
} {
  if (!u.dispatched) return { input: 0, output: 0, kind: 'none_sent' };
  if (u.providerRejected) return { input: 0, output: 0, kind: 'provider_rejected' };
  const input = u.promptTokens ?? u.inputTokenBound;
  if (u.usageFinal && u.completionTokens !== null && u.promptTokens !== null) {
    return { input, output: u.completionTokens, kind: 'final' };
  }
  const output =
    u.usageFinal && u.completionTokens !== null ? u.completionTokens : ROMAN_MAX_OUTPUT_TOKENS;
  return { input, output, kind: 'partial' };
}

/**
 * The typed facts the post-check may compare against, from the SAME bundle
 * the model saw (B-R8-2). B-668-3: the extra kcal facts keep their family,
 * day and source (today's entries, earlier days' intake, burned today,
 * burned on earlier days and the 7-day average, meal-plan slots), so one kind
 * of number never validates a claim about another.
 */
export function postCheckContextOf(ctx: RomanClientContext): PostCheckContext {
  const today = ctx.today.date;
  const burned = (days: RomanClientContext['wearables']['days']) =>
    days.map((d) => d.active_kcal).filter((n): n is number => n !== null);
  const past = ctx.last_7_days.days.filter((d) => d.date !== today);
  return {
    targets: ctx.targets,
    today: ctx.today,
    last_7_days: ctx.last_7_days,
    macro_method: { floor_kcal: ctx.macro_method.floor_kcal, held: ctx.macro_method.held },
    coach: { has_coach: ctx.coach.has_coach, coach_first_name: ctx.coach.coach_first_name },
    kcal_facts: {
      intake_entries_today: ctx.today.entries.map((e) => e.kcal),
      intake_past_days: past.map((d) => d.kcal),
      burned_today: burned(ctx.wearables.days.filter((d) => d.date === today)),
      burned_past: [
        ...burned(ctx.wearables.days.filter((d) => d.date !== today)),
        ...(ctx.wearables.avg_7d.active_kcal !== null ? [ctx.wearables.avg_7d.active_kcal] : []),
      ],
      meal_plan: (ctx.meal_plan?.items ?? []).flatMap((item) =>
        [...item.matchAll(/(\d{2,5}) kcal/g)].map((m) => Number(m[1])),
      ),
    },
    // R11-T3: client_data's earlier days carry grams too; a past-day gram claim reads only these.
    macro_past: {
      protein_g: past.map((d) => d.protein_g),
      carbs_g: past.map((d) => d.carbs_g),
      fat_g: past.map((d) => d.fat_g),
    },
  };
}

// C-668-4: one copy of the content-free error tag helpers (A's
// roman-error-tag.ts), re-exported for existing importers.
export { ROMAN_LOGGABLE_ERROR_NAMES, romanErrorTag, romanSanitizedError };
