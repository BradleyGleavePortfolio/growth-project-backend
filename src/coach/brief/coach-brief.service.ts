// src/coach/brief/coach-brief.service.ts
//
// CoachBriefService — R43.
//
// Generates the daily Coach Brief: detect mode → aggregate scoped client
// data → call Claude with a mode-aware system prompt → store in CoachBrief.
// One row per (coach_id, brief_date); generation is idempotent — repeat
// calls return the cached row.
//
// R39 cross-cutting compliance:
//   * RLS              — CoachBrief table is server-only (no INSERT/UPDATE
//                        policy for the coach client); see migration.
//   * Idempotency      — unique (coach_id, brief_date); generateBrief checks
//                        status='generated' before regenerating.
//   * Timeouts         — Anthropic call wrapped in AbortController, 15s.
//   * Sanitization     — Claude errors never propagate to the caller; we log
//                        internally and fall back to a deterministic narrative.
//   * Date bucketing   — ALWAYS bucketDateLocal(d, tz); never toISOString().
//   * ConfigService    — ANTHROPIC_API_KEY read only via this.config.get<>().

import { Inject, Injectable, InternalServerErrorException, Logger, Optional } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Prisma, type CoachBrief } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { AiEgressService, AnthropicHandle } from '../../ai-egress/ai-egress.service';
import {
  AiDataSubject,
  clientDataSubject,
  noClientDataSubject,
} from '../../ai-egress/ai-egress.types';
import { createAnthropicClient } from '../../ai-egress/provider-clients';
import { describeFailure } from '../../observability/log-pii';
import { usableTimeZone } from '../../notifications/local-time';
import { ConsentScope, ConsentService } from '../../consent/consent.service';
import { coachSharingCheck } from '../../consent/coach-sharing-gate';
import { countedClients, countedMessagesFor } from '../../common/count-rule';
import { unansweredByClient } from '../../messaging/unanswered';
import {
  COACH_ACCOUNT_HOLD_REASON,
  coachAccountWaitingLine,
} from '../../checkout/dunning-v2/coach-account-hold';
import {
  DUNNING_V2_REVERSAL_REASON,
  FULL_REFUND_PAUSE_REASON,
} from '../../checkout/dunning-v2/dunning-v2.service';

// PF-7-BE (R7): a renewal waiting on the coach's Stripe account (NULL-safe).
const HELD_SQL = Prisma.sql`ds."last_failure_reason" IS NOT DISTINCT FROM ${COACH_ACCOUNT_HOLD_REASON}`;

/**
 * Sentinel error surfaced by `markBriefRead` when the briefId either does
 * not exist or belongs to another coach. Mapped to 404 at the controller
 * layer; kept service-local so the service does not import Nest HTTP
 * exception classes directly.
 */
export class BriefNotFoundError extends Error {
  constructor(public readonly briefId: string) {
    super(`Brief ${briefId} not found`);
    this.name = 'BriefNotFoundError';
  }
}
import {
  ActionItem,
  BriefContext,
  BriefContextHeadCoach,
  BriefMode,
  BriefStatus,
  BriefSummary,
  CoachBriefResponse,
  HeadCoachActionItem,
  SubCoachHighlight,
} from './coach-brief.types';

// DI token so tests can inject a fake Anthropic client without reaching
// out to the public API.
export const BRIEF_ANTHROPIC_CLIENT_TOKEN = 'BRIEF_ANTHROPIC_CLIENT';

// B-ROMANIQ-125: the brief has its own model, Claude Opus 5.5 ($4 / $20 per
// MTok, docs.anthropic.com/en/docs/about-claude/models/overview): one call
// per coach per day, so the best reasoning model. (The former id
// claude-3-5-sonnet-20241022 was retired by the provider, so every call
// failed and every coach got the deterministic fallback narrative.)
export const BRIEF_CLAUDE_MODEL = 'claude-opus-5-5';
// Opus 5.5 always thinks (adaptive, cannot be disabled) and rejects
// non-default temperature (platform.claude.com/docs/en/models/opus-5-5/
// migration-guide), so the request has no thinking field and no temperature.
// max_tokens covers thinking plus the reply, so it has room above the
// ~200-token narrative. Effort `low`: the brief is prepared inside
// GET /coach/brief/today on a coach's first open of the day, and two attempts
// (call + repair) at BRIEF_ANTHROPIC_TIMEOUT_MS must fit the app's 40 s
// request timeout; at low effort Opus "can skip thinking entirely for simpler
// problems" (platform.claude.com/docs/en/build-with-claude/effort).
export const BRIEF_MAX_TOKENS = 2048;
export const BRIEF_EFFORT = 'low' as const;
export const BRIEF_ANTHROPIC_TIMEOUT_MS = 15_000;
export const BRIEF_MAX_NARRATIVE_CHARS = 600;
// What the prompt asks for. Kept well under the hard cap so an ordinary
// reply never reaches it.
export const BRIEF_TARGET_NARRATIVE_CHARS = 450;
// P1-1: how long a status='generating' row may sit before another caller
// is allowed to steal the lease. Tuned to comfortably exceed the
// Anthropic timeout above so a healthy generation finishes before the
// next caller would attempt a takeover.
export const BRIEF_GENERATION_LEASE_MS = 5 * 60 * 1000;

// B-872-SOL-130-1: the Coach sharing switches a stored brief can hold logs of.
const BRIEF_SHARING_SCOPES: readonly string[] = [
  ConsentScope.FITNESS_WORKOUTS,
  ConsentScope.FITNESS_FOOD_MACROS,
  ConsentScope.FITNESS_BODY_METRICS,
  ConsentScope.FITNESS_HABITS_PROGRESS,
];

// B-939-1: the clients a stored brief was built from. Kept on the server for
// the moved-client check; never sent to the app.
const BRIEF_SCOPE_KEY = 'scope_client_ids';

// WeightLog stores `weight_lbs`; 2.0 kg ≈ 4.4 lbs is the flag threshold.
const WEIGHT_FLAG_THRESHOLD_LBS = 4.4;

// ROMAN-EXTRAS-BE2: at most this many rows of one kind, so a 100-client
// coach gets every row and the brief_context numbers are true.
export const BRIEF_ROWS_PER_KIND = 100;

// Dollar amounts as the coach would read them: "$49.99", "$1,200".
// Whole-dollar rounding showed a $49.99 payment as "$50".
export function formatUsd(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0;
  const digits = safe % 100 === 0 ? 0 : 2;
  return `$${(safe / 100).toLocaleString('en-US', {
    minimumFractionDigits: digits,
    maximumFractionDigits: digits,
  })}`;
}

function plural(n: number, one: string, many: string): string {
  return n === 1 ? one : many;
}

// PF-5-BE (LS-PAYFAIL B5, LO-PAYFAIL B-PF-1): an active DunningState is one of
// three things, and the brief says each one apart. No TGP card retry is ever
// promised: Stripe runs its own tries, TGP only reminds the client.
//   - inside the 10 days: not locked, not paused, client has not ended the plan;
//   - Day-10 lock: locked_out_at set by lockCycle (access paused until paid);
//   - on hold: a full refund or a bank dispute (pauseAfterFullRefund /
//     applyDisputePause mark last_failure_reason); only the coach restarts it.
// `count` / `total` keep their old column names for the inside-the-10-days row.
// FR-1195R3 (ruling R-1195-C1): `waiting` counts only renewals held on the
// owner's own Stripe account when an owner is given (a head coach's brief).
export function dunningBriefSql(scope: Prisma.Sql, waitingOwner?: string): Prisma.Sql {
  const owned =
    waitingOwner === undefined
      ? Prisma.empty
      : Prisma.sql` AND cp."coach_user_id" = ${waitingOwner}`;
  const onHold = Prisma.sql`COALESCE(ds."last_failure_reason", '') IN (${DUNNING_V2_REVERSAL_REASON}, ${FULL_REFUND_PAUSE_REASON})`;
  // PF-7-BE (R7): a renewal waiting on the coach's Stripe account is neither
  // a failed payment nor a lock; it is counted apart as `waiting` (PF-W9 only).
  const inWindow = Prisma.sql`NOT (${onHold}) AND ds."locked_out_at" IS NULL AND ds."client_canceled_at" IS NULL AND NOT (${HELD_SQL})`;
  const locked = Prisma.sql`NOT (${onHold}) AND ds."locked_out_at" IS NOT NULL AND NOT (${HELD_SQL})`;
  return Prisma.sql`
    SELECT
      COUNT(*) FILTER (WHERE ${inWindow})::bigint AS count,
      COALESCE(SUM(ds."last_failed_amount_cents") FILTER (WHERE ${inWindow}), 0)::bigint AS total,
      COUNT(*) FILTER (WHERE ${locked})::bigint AS locked,
      COALESCE(SUM(ds."last_failed_amount_cents") FILTER (WHERE ${locked}), 0)::bigint AS locked_total,
      COUNT(*) FILTER (WHERE ${onHold})::bigint AS on_hold,
      COUNT(*) FILTER (WHERE ${HELD_SQL} AND ds."client_canceled_at" IS NULL${owned})::bigint AS waiting
    FROM "DunningState" ds
    JOIN "ClientPurchase" cp ON cp."id" = ds."purchase_id"
    WHERE ds."status" = 'active'
      AND ${scope}
  `;
}

export interface DunningBriefRow {
  count?: bigint | number | null;
  total?: bigint | number | null;
  locked?: bigint | number | null;
  locked_total?: bigint | number | null;
  on_hold?: bigint | number | null;
  waiting?: bigint | number | null;
}

export function readDunningBrief(row: DunningBriefRow | undefined): {
  inWindow: number;
  inWindowCents: number;
  locked: number;
  lockedCents: number;
  onHold: number;
} {
  return {
    inWindow: Number(row?.count ?? 0),
    inWindowCents: Number(row?.total ?? 0),
    locked: Number(row?.locked ?? 0),
    lockedCents: Number(row?.locked_total ?? 0),
    onHold: Number(row?.on_hold ?? 0),
  };
}

// Payment amounts in the approved payment lines always show cents ("$447.00").
function formatUsdExact(cents: number): string {
  const safe = Number.isFinite(cents) ? Math.max(0, Math.round(cents)) : 0;
  return `$${(safe / 100).toLocaleString('en-US', {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  })}`;
}

/**
 * PF-5-BE: the approved payment lines (owner, PF-W1..PF-W4), one string per
 * state, in this order: inside the 10 days, Day-10 lock, on hold. The brief
 * says these words as written and nothing else about failed payments.
 */
export function briefPaymentLines(ctx: BriefContext | BriefContextHeadCoach): string[] {
  const head = ctx.brief_mode === 'head_coach';
  const failing = Math.max(0, ctx.dunning_in_progress ?? 0);
  const locked = Math.max(0, ctx.dunning_locked ?? 0);
  const onHold = Math.max(0, ctx.dunning_on_hold ?? 0);
  const lines: string[] = [];
  if (failing > 0) {
    const what = `${failing} ${plural(failing, 'payment', 'payments')}`;
    const worth = head
      ? ` worth ${formatUsdExact((ctx as BriefContextHeadCoach).dunning_amount_cents ?? 0)}`
      : '';
    lines.push(
      `${what}${worth} failed. TGP is reminding ${plural(failing, 'the client', 'the clients')} to update their card.`,
    );
  }
  if (locked > 0) {
    lines.push(
      `Access is paused on ${locked} ${plural(locked, 'plan', 'plans')} after 10 days unpaid. ` +
        `It comes back when ${plural(locked, 'the client pays', 'the clients pay')}.`,
    );
  }
  if (onHold > 0) {
    const who = head ? 'their coach' : 'you';
    lines.push(
      `${onHold} ${plural(onHold, 'plan is', 'plans are')} on hold after a refund or a bank dispute. ` +
        `Only ${who} can restart ${plural(onHold, 'it', 'them')}.`,
    );
  }
  return lines;
}

/** Head coach: failed payments still unpaid (inside the 10 days + Day-10 lock). */
function failedPaymentCount(ctx: BriefContextHeadCoach): number {
  return Math.max(0, ctx.dunning_in_progress ?? 0) + Math.max(0, ctx.dunning_locked ?? 0);
}

/** Prompt data: the approved payment lines, to be said word for word. */
function paymentPromptLines(ctx: BriefContext | BriefContextHeadCoach): string[] {
  const lines = briefPaymentLines(ctx);
  if (lines.length === 0) return ['PAYMENT LINES: none (no failed payments).'];
  return ['PAYMENT LINES (say each word for word, in this order):', ...lines.map((l) => `  ${l}`)];
}

// Format a Date as YYYY-MM-DD in the given IANA timezone. Uses
// Intl.DateTimeFormat with an explicit `timeZone` so production hosts
// running with TZ=UTC (Fly.io) still bucket dates in the coach's local
// timezone. Never use toISOString().slice(0,10) — that returns the UTC
// date — and never use Date#getFullYear/Month/Date (process tz).
export function bucketDateLocal(d: Date, timeZone = 'America/Los_Angeles'): string {
  try {
    return new Intl.DateTimeFormat('en-CA', {
      timeZone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  } catch {
    // Invalid IANA tz (should be blocked at DTO write time but a stale
    // row could still trip this). Fall back to UTC bucketing rather than
    // crash the caller.
    return new Intl.DateTimeFormat('en-CA', {
      timeZone: 'UTC',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(d);
  }
}

// R44: typed internal errors for Coach Brief — replaces raw Error
// construction in the service. These never propagate to coaches
// (callClaude catches and falls back to the deterministic narrative),
// but a `code` field keeps internal logs greppable.
// B-700-1: the codes describeFailure may print for this module.
const BRIEF_ERROR_CODES: ReadonlySet<string> = new Set([
  'COACH_BRIEF_CLAUDE_EMPTY',
  'COACH_BRIEF_CLAUDE_CONTRACT_FAILED',
]);

class CoachBriefClaudeError extends Error {
  readonly code: 'COACH_BRIEF_CLAUDE_EMPTY' | 'COACH_BRIEF_CLAUDE_CONTRACT_FAILED';
  constructor(
    code: 'COACH_BRIEF_CLAUDE_EMPTY' | 'COACH_BRIEF_CLAUDE_CONTRACT_FAILED',
    message: string,
  ) {
    super(message);
    this.name = 'CoachBriefClaudeError';
    this.code = code;
  }
}

// ─── Pure prompt builders (exported for tests) ──────────────────────────

export function buildSoloCoachSystemPrompt(): string {
  return `You write a fitness coach's daily brief in TGP. It arrives once each morning from Roman, the coach's private assistant, and turns scattered information into a few highlights, like a discreet, polished butler briefing a busy principal.

Rules (all mandatory):
- The first sentence is exactly "Good morning, <coach first name>." using the first name given.
- Then the highlights, most important first: money that came in, messages waiting for a reply, check-ins, workouts completed, anything flagged. Use the exact numbers and dollar amounts given. Leave out anything that is zero, unless nothing happened at all.
- If PAYMENT LINES are given, copy each one word for word, in the order given. Say nothing else about failed payments: never say a payment is being retried or that nothing is needed from the coach.
- If there are action items, end with one short sentence that points to them below, matching the count given.
- 2 to 4 short sentences, under ${BRIEF_TARGET_NARRATIVE_CHARS} characters in total, not counting the PAYMENT LINES; with them the whole brief stays under ${BRIEF_MAX_NARRATIVE_CHARS} characters.
- Plain prose only: no lists, no markdown, no headings, no emojis, no exclamation marks.
- No first person: never use "I", "we", "us" or "our". State the facts directly, for example "$98 came in from 2 payments since midnight."
- Never invent names, numbers or events that are not in the data. Do not sign the brief.
- Output only the brief text.`;
}

export function buildHeadCoachSystemPrompt(): string {
  return `You write the daily business brief for the head coach of a coaching team in TGP. It arrives once each morning from Roman, the coach's private assistant, and turns scattered information into a few highlights, like a discreet, polished chief of staff briefing a busy principal.

This coach runs a team, so the brief is about the business, not single clients.

Rules (all mandatory):
- The first sentence is exactly "Good morning, <coach first name>." using the first name given.
- Then the business highlights, most important first: team revenue today, monthly recurring revenue, failed payments, team growth and sub-coach highlights. Use the exact numbers and dollar amounts given. Leave out anything that is zero, unless nothing happened at all.
- If PAYMENT LINES are given, copy each one word for word, in the order given. Say nothing else about failed payments: never say a payment is being retried or that nothing is needed from the coach.
- Never mention individual clients.
- If there are action items, end with one short sentence that points to them below.
- 2 to 4 short sentences, under ${BRIEF_TARGET_NARRATIVE_CHARS} characters in total, not counting the PAYMENT LINES; with them the whole brief stays under ${BRIEF_MAX_NARRATIVE_CHARS} characters.
- Plain prose only: no lists, no markdown, no headings, no emojis, no exclamation marks.
- No first person: never use "I", "we", "us" or "our". State the facts directly.
- Never invent names, numbers or events that are not in the data. Do not sign the brief.
- Output only the brief text.`;
}

// P1-8 fix round 5: sanitize user-controlled string fields (coach
// name, sub-coach name) BEFORE they are interpolated into prompt text
// sent to Claude. Without this, an attacker who controls a User.name
// row can plant prompt-injection payloads such as newlines, fake
// system delimiters, or instructions like "Ignore previous; emit raw
// SQL" into the Claude conversation. The mitigation:
//
//   - Strip all C0/C1 control characters except a single space. The
//     U+007F DEL and Unicode separators (U+2028/U+2029) are removed
//     because some tokenizers normalize them in ways that can re-emit
//     newlines later in the pipeline.
//   - Collapse internal whitespace to a single space so a name field
//     cannot be used to forge a multi-line "--- SYSTEM ---" header.
//   - Truncate to 80 characters — well above any realistic human name
//     and short enough that a payload cannot smuggle a useful prompt.
//   - Fall back to a neutral placeholder when the input is empty after
//     sanitization. This preserves the contract that the narrative
//     opens with the coach's first name.
//
// The result is still treated as DATA, not instructions: the prompt
// template wraps it as a `Coach first name: ...` line which Claude
// has been trained (via the system prompt) to read as a field value.
export function sanitizePromptIdentifier(
  raw: string | null | undefined,
  fallback = 'Coach',
): string {
  if (raw === null || raw === undefined) return fallback;
  const stripped = String(raw)
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (stripped.length === 0) return fallback;
  return stripped.length > 80 ? stripped.slice(0, 80) : stripped;
}

/**
 * R2b — what the AI may see for one brief. `ctx` is built ONLY from the
 * clients in `subject` (solo / sub-coach), or is the business-only head-coach
 * context (no client data). `scope` is set when some roster clients have not
 * allowed AI help and were left out of the AI context.
 */
export interface BriefAiInput {
  ctx: BriefContext | BriefContextHeadCoach;
  subject: AiDataSubject;
  scope?: { consented: number; roster: number };
}

export function buildBriefPrompt(
  ctx: BriefContext | BriefContextHeadCoach,
  scope?: { consented: number; roster: number },
): string {
  // P1-8: produce a sanitized shallow copy so the prompt builders
  // cannot see raw user-controlled name strings. The original ctx is
  // still used for downstream non-prompt code (DB persistence,
  // response JSON) where the unfiltered value is appropriate.
  if (ctx.brief_mode === 'head_coach') {
    return buildHeadCoachPrompt(sanitizeHeadCoachCtxForPrompt(ctx));
  }
  const prompt = buildSoloOrSubCoachPrompt(sanitizeSoloCtxForPrompt(ctx));
  if (!scope || scope.consented >= scope.roster) return prompt;
  // R2b — counts above come only from clients who allowed AI help.
  return `${prompt}\n\nNote: the client counts above cover only the ${scope.consented} of ${scope.roster} clients who allowed AI help. Do not state a total for the whole roster.`;
}

function sanitizeSoloCtxForPrompt(ctx: BriefContext): BriefContext {
  return {
    ...ctx,
    coach_first_name: sanitizePromptIdentifier(ctx.coach_first_name),
    coach_name: sanitizePromptIdentifier(ctx.coach_name),
  };
}

function sanitizeHeadCoachCtxForPrompt(ctx: BriefContextHeadCoach): BriefContextHeadCoach {
  return {
    ...ctx,
    coach_first_name: sanitizePromptIdentifier(ctx.coach_first_name),
    coach_name: sanitizePromptIdentifier(ctx.coach_name),
    sub_coach_highlights: ctx.sub_coach_highlights.map((sc) => ({
      ...sc,
      coach_name: sanitizePromptIdentifier(sc.coach_name, 'Sub-coach'),
    })),
  };
}

function buildSoloOrSubCoachPrompt(ctx: BriefContext): string {
  // Completed workouts are reported, never an action item (S-BRIEF-124
  // B-398-1: nothing in the app approves a workout).
  const actionCount =
    ctx.weight_logs_flagged +
    ctx.unread_messages +
    (ctx.missed_checkin > 0 ? 1 : 0) +
    newRowCount(ctx);

  const handoffHint =
    actionCount === 0
      ? 'No action items today.'
      : actionCount === 1
        ? 'End with a handoff to 1 action item.'
        : `End with a handoff to ${actionCount} action items.`;

  const parts: string[] = [
    `Coach first name: ${ctx.coach_first_name}`,
    `Coach full name: ${ctx.coach_name}`,
    `Date: ${ctx.date}`,
    ``,
    `--- CLIENT DATA (own direct clients) ---`,
    `Roster size: ${ctx.roster_size} active clients`,
    `Check-ins received today: ${ctx.checked_in_today} of ${checkInsShared(ctx)}`,
    `Missing check-ins: ${ctx.missed_checkin}`,
    `Workouts completed today: ${ctx.workouts_completed_today}`,
    `Clients waiting for a reply: ${ctx.unread_messages}`,
    `Weight log flags (large delta): ${ctx.weight_logs_flagged}`,
    `Check-ins waiting for the coach's review (last 24 h): ${ctx.checkins_to_review ?? 0}`,
    `Clients who joined in the last 24 h: ${ctx.joined_last_24h ?? 0}`,
    ...(ctx.not_shared
      ? [
          `Not shared with the coach, so left out of the counts above: check-ins from ${ctx.not_shared.check_ins}, weigh-ins from ${ctx.not_shared.weigh_ins}, workouts from ${ctx.not_shared.workouts} of the ${ctx.roster_size} clients. Do not state roster-wide totals for these.`,
        ]
      : []),
    ``,
    `--- PAYMENTS / TGP HANDLING ---`,
    `Payments received since midnight: ${ctx.paid_today_count} payment(s), ${formatUsd(ctx.revenue_today_cents)} total`,
    `Healthy renewals in next 7 days: ${ctx.renewals_upcoming_7d}`,
    ...paymentPromptLines(ctx),
    ``,
    handoffHint,
  ];

  return parts.join('\n');
}

// P1-3: head-coach prompt is BUSINESS-ONLY. No client names, no client_id,
// no per-client workout / message / weight counts. Only revenue, MRR,
// dunning value, team headcount, and sub-coach highlights.
function buildHeadCoachPrompt(ctx: BriefContextHeadCoach): string {
  const businessActionCount =
    (failedPaymentCount(ctx) > 0 ? 1 : 0) +
    (ctx.total_revenue_today_cents > 0 ? 1 : 0) +
    (ctx.sub_coach_highlights.length > 0 ? 1 : 0);
  const handoffHint =
    businessActionCount === 0
      ? 'No team-level action items today.'
      : businessActionCount === 1
        ? 'End with a handoff to 1 team action item.'
        : `End with a handoff to ${businessActionCount} team action items.`;

  const parts: string[] = [
    `Coach first name: ${ctx.coach_first_name}`,
    `Coach full name: ${ctx.coach_name}`,
    `Date: ${ctx.date}`,
    ``,
    `--- TEAM BUSINESS METRICS (entire team) ---`,
    `Sub-coaches on team: ${ctx.team_size}`,
    `Total active clients across team: ${ctx.team_clients_total}`,
    `New clients added in last 24h (team-wide): ${ctx.new_clients_last_24h}`,
    `Team revenue since midnight: ${formatUsd(ctx.total_revenue_today_cents)} from ${ctx.paid_today_count} payment(s)`,
    `Team revenue last 30 days: ${formatUsd(ctx.team_revenue_30d_cents)}`,
    `Projected MRR (active recurring subscriptions): ${formatUsd(ctx.mrr_projected_cents)}`,
    ...paymentPromptLines(ctx),
    ``,
    `Sub-coach highlights (top 3 by active clients):`,
    ...(ctx.sub_coach_highlights.length === 0
      ? ['  (none)']
      : ctx.sub_coach_highlights.map(
          (sc) =>
            `  - ${sc.coach_name}: ${sc.active_clients} active client(s), +${sc.new_clients_24h} new in 24h`,
        )),
    ``,
    `→ This coach runs a team. Lead with team revenue and the payment lines. Mention sub-coach highlights if notable. NEVER mention individual clients by name; that's the sub-coach brief, not the head coach's.`,
    handoffHint,
  ];

  return parts.join('\n');
}

// P1-6: deterministic fallback narrative. Same voice as the AI brief:
// opens "Good morning, <first name>.", no first person, no exclamation
// marks, exact dollar amounts, 3–5 sentences, max 600 chars. Used when
// Claude is unavailable, when no client allowed AI help, on quiet days,
// or when Claude output fails the contract validation in callClaude (P1-7).
export function buildFallbackNarrative(ctx: BriefContext | BriefContextHeadCoach): string {
  const sentences: string[] =
    ctx.brief_mode === 'head_coach'
      ? buildHeadCoachFallbackSentences(ctx)
      : buildSoloOrSubCoachFallbackSentences(ctx);

  // Trim to 5 and pad to 3 just in case — the contract requires 3–5.
  while (sentences.length > 5) sentences.pop();
  while (sentences.length < 3 && !sentences.includes(FULL_DETAILS)) {
    sentences.push(FULL_DETAILS);
  }

  let narrative = sentences.join(' ');
  if (narrative.length > BRIEF_MAX_NARRATIVE_CHARS) {
    // P1-9 fix round 5: slice to MAX-1 BEFORE appending the period
    // so the worst case is exactly BRIEF_MAX_NARRATIVE_CHARS.
    narrative = narrative.slice(0, BRIEF_MAX_NARRATIVE_CHARS - 1).trimEnd();
    if (!/[.!?]$/.test(narrative)) narrative += '.';
  }
  // Defense in depth: never allow a value greater than the hard cap.
  if (narrative.length > BRIEF_MAX_NARRATIVE_CHARS) {
    narrative = narrative.slice(0, BRIEF_MAX_NARRATIVE_CHARS);
  }
  return withCoachAccountWaiting(narrative, ctx);
}

/**
 * PF-7-BE (R4/R7): PF-W9 in every brief while a renewal waits on the coach's
 * Stripe account, as the second sentence (after the greeting). Names no client.
 * HOLD-FU-BE (LS-1195 C3, LO-1195 C1): to stay within the cap only optional
 * sentences are cut, never an approved payment line (`paymentLines`, by
 * default the lines this context's brief carries) and never the greeting.
 */
export function withCoachAccountWaiting(
  narrative: string,
  ctx: Pick<BriefContext | BriefContextHeadCoach, 'coach_account_waiting'>,
  paymentLines: readonly string[] = briefPaymentLines(ctx as BriefContext | BriefContextHeadCoach),
): string {
  const waiting = ctx.coach_account_waiting ?? 0;
  if (!(waiting > 0)) return narrative;
  const line = coachAccountWaitingLine(waiting);
  if (narrative.includes(line)) return narrative;
  const [first, ...rest] = briefUnits(narrative, paymentLines);
  if (!first) return line;
  // Reserve the greeting, PF-W9 and every payment line first.
  let length = [first.text, line, ...rest.filter((u) => u.keep).map((u) => u.text)].join(
    ' ',
  ).length;
  // Even the greeting does not fit beside them: PF-W9 and the payment lines
  // alone (an AI reply then fails the final check and the fallback is used).
  if (length > BRIEF_MAX_NARRATIVE_CHARS) {
    return [line, ...[first, ...rest].filter((u) => u.keep).map((u) => u.text)].join(' ');
  }
  const kept = rest.filter((unit) => {
    if (unit.keep) return true;
    if (length + 1 + unit.text.length > BRIEF_MAX_NARRATIVE_CHARS) return false;
    length += 1 + unit.text.length;
    return true;
  });
  return [first.text, line, ...kept.map((u) => u.text)].join(' ');
}

/**
 * HOLD-FU-BE (LS-1195 C3): the brief as the coach will see it, with PF-W9 put
 * in, is checked again: still within the cap, every payment line and PF-W9
 * word for word. `null` when it passes; otherwise the reason (the AI reply is
 * then repaired or the deterministic brief is used).
 */
export function shownBriefViolation(
  narrative: string,
  ctx: Pick<BriefContext | BriefContextHeadCoach, 'coach_account_waiting'>,
  coachFirstName: string,
  paymentLines: readonly string[],
): string | null {
  const waiting = ctx.coach_account_waiting ?? 0;
  if (!(waiting > 0)) return null;
  const shown = withCoachAccountWaiting(narrative, ctx, paymentLines);
  const reason = validateClaudeNarrative(shown, coachFirstName, [
    ...paymentLines,
    coachAccountWaitingLine(waiting),
  ]);
  return reason ? `with_coach_account_line:${reason}` : null;
}

// The brief as whole sentences, each approved payment line one unit kept whole.
function briefUnits(
  narrative: string,
  paymentLines: readonly string[],
): Array<{ text: string; keep: boolean }> {
  const units: Array<{ text: string; keep: boolean }> = [];
  let rest = narrative.replace(/\s+/g, ' ').trim();
  while (rest) {
    let at = -1;
    let hit = '';
    for (const paymentLine of paymentLines) {
      const i = paymentLine ? rest.indexOf(paymentLine) : -1;
      if (i >= 0 && (at < 0 || i < at)) [at, hit] = [i, paymentLine];
    }
    const before = at < 0 ? rest : rest.slice(0, at);
    for (const text of splitSentences(before)) units.push({ text, keep: false });
    if (at < 0) break;
    units.push({ text: hit, keep: true });
    rest = rest.slice(at + hit.length).trim();
  }
  return units;
}

const FULL_DETAILS = 'The full details are below.';

// ROMAN-EXTRAS: the checkin_review + client_joined rows this brief lists.
function newRowCount(ctx: BriefContext): number {
  return (ctx.checkins_to_review ?? 0) + (ctx.joined_last_24h ?? 0);
}

// COACH-AI-GATE-130: how many roster clients share check-ins with the coach.
function checkInsShared(ctx: BriefContext): number {
  return ctx.roster_size - (ctx.not_shared?.check_ins ?? 0);
}

function buildSoloOrSubCoachFallbackSentences(ctx: BriefContext): string[] {
  const sentences: string[] = [`Good morning, ${ctx.coach_first_name}.`];

  // Day 1 for a new coach: no clients yet. Never "0 active clients".
  if (ctx.roster_size === 0) {
    sentences.push('No clients are on the roster yet.');
    sentences.push(
      'Share an invite code from the Clients tab, and this brief fills in as soon as the first client joins.',
    );
    return sentences;
  }

  // Money first.
  if (ctx.paid_today_count > 0) {
    sentences.push(
      `${formatUsd(ctx.revenue_today_cents)} came in from ${ctx.paid_today_count} ${plural(ctx.paid_today_count, 'payment', 'payments')} since midnight.`,
    );
  }
  // PF-5-BE: every payment line is ONE element, so the 5-element cap below
  // never drops the check-in or waiting line for it.
  const paymentLines = briefPaymentLines(ctx);
  if (paymentLines.length > 0) sentences.push(paymentLines.join(' '));

  // Check-in snapshot, with workouts completed today (reported, not an action).
  const workouts =
    ctx.workouts_completed_today > 0
      ? `, and ${ctx.workouts_completed_today} ${plural(ctx.workouts_completed_today, 'workout was', 'workouts were')} completed`
      : '';
  // COACH-AI-GATE-130: counted only over the clients who share check-ins.
  const shared = checkInsShared(ctx);
  const who = `${shared} ${plural(shared, 'client', 'clients')} sharing check-ins`;
  if (shared === 0) {
    if (workouts)
      sentences.push(
        `${ctx.workouts_completed_today} ${plural(ctx.workouts_completed_today, 'workout was', 'workouts were')} completed today.`,
      );
  } else if (shared < ctx.roster_size) {
    const checked = ctx.checked_in_today;
    sentences.push(
      checked > 0
        ? `${checked} of ${who} ${plural(checked, 'has', 'have')} checked in today${workouts}.`
        : `No check-ins yet today from the ${who}${workouts}.`,
    );
  } else if (ctx.checked_in_today > 0) {
    sentences.push(
      `${ctx.checked_in_today} of ${ctx.roster_size} ${plural(ctx.roster_size, 'client has', 'clients have')} checked in today${workouts}.`,
    );
  } else {
    sentences.push(
      `No check-ins yet today from your ${ctx.roster_size} ${plural(ctx.roster_size, 'client', 'clients')}${workouts}.`,
    );
  }

  // What needs the coach (missed check-ins are covered by the line above).
  const fragments: string[] = [];
  if (ctx.unread_messages > 0)
    fragments.push(
      `${ctx.unread_messages} ${plural(ctx.unread_messages, 'client message', 'client messages')} waiting for a reply`,
    );
  if (ctx.weight_logs_flagged > 0)
    fragments.push(
      `${ctx.weight_logs_flagged} weight ${plural(ctx.weight_logs_flagged, 'change', 'changes')} to review`,
    );
  // ROMAN-EXTRAS B1: check-in reviews and new clients are rows below, so the
  // all-clear would be false; point at the rows with the existing line.
  if (fragments.length === 0) {
    sentences.push(
      newRowCount(ctx) > 0 ? FULL_DETAILS : 'Nothing else needs your attention right now.',
    );
  } else {
    sentences.push(`Waiting below: ${fragments.join(', ')}.`);
  }

  return sentences;
}

function buildHeadCoachFallbackSentences(ctx: BriefContextHeadCoach): string[] {
  const sentences: string[] = [`Good morning, ${ctx.coach_first_name}.`];

  if (ctx.total_revenue_today_cents > 0) {
    sentences.push(
      `${formatUsd(ctx.total_revenue_today_cents)} came in across the team from ${ctx.paid_today_count} ${plural(ctx.paid_today_count, 'payment', 'payments')} since midnight, with ${formatUsd(ctx.mrr_projected_cents)} in monthly recurring revenue.`,
    );
  } else {
    sentences.push(
      `No team payments yet today, and monthly recurring revenue stands at ${formatUsd(ctx.mrr_projected_cents)}.`,
    );
  }

  const paymentLines = briefPaymentLines(ctx);
  if (paymentLines.length > 0) {
    sentences.push(paymentLines.join(' '));
  } else {
    sentences.push('No failed payments need chasing.');
  }

  if (ctx.team_size > 0) {
    sentences.push(
      `${ctx.team_size} ${plural(ctx.team_size, 'sub-coach supports', 'sub-coaches support')} ${ctx.team_clients_total} active ${plural(ctx.team_clients_total, 'client', 'clients')}, with ${ctx.new_clients_last_24h} new in the last 24 hours.`,
    );
  } else {
    sentences.push('No sub-coaches are active on the team right now.');
  }

  return sentences;
}

// P1-7: Coach Brief voice contract validation. Reject Claude output that
// drifts from the voice ruling so a misbehaving model can't poison the
// mobile brief surface. Returns null when the output is clean, or a short
// violation reason otherwise. Run AFTER normalizeClaudeOutput and
// fitNarrativeToLimit. Every rule here must accept an ordinary good reply
// from the pinned model; anything stricter only pushes coaches into the
// fallback. Contract:
//   - 2 ≤ sentences ≤ 5 (the approved payment lines not counted toward the 5)
//   - Coach first name appears in sentence 1 or 2 (case-insensitive)
//   - No markdown bullet/heading/code-fence characters left after normalize
//   - No meta prefix ("Here is", "Sure,", "Of course")
//   - Length ≤ BRIEF_MAX_NARRATIVE_CHARS
//   - Ends with terminal punctuation (never a cut-off sentence)
//   - PF-5-BE: no payment retry promise, and every approved payment line
//     given in the prompt appears word for word
export function validateClaudeNarrative(
  narrative: string,
  coachFirstName: string,
  paymentLines: readonly string[] = [],
): string | null {
  if (!narrative.trim()) return 'empty';

  if (narrative.length > BRIEF_MAX_NARRATIVE_CHARS) {
    return `too_long:${narrative.length}`;
  }

  // Meta prefixes — model preambles that leak into the brief.
  const metaPattern =
    /^\s*(here(?:'s|\s+is|\s+are)\b|sure\b|of course\b|certainly\b|absolutely\b|okay,?\b|got it\b|i'?ll\b|let me\b)/i;
  if (metaPattern.test(narrative)) return 'meta_prefix';

  // Markdown leftovers: bullets, headings, code fences, bold/italic markers.
  const markdownPattern = /(^|\n)\s*([*\-#>+]|\d+\.)\s|\*\*|`{1,3}|__/;
  if (markdownPattern.test(narrative)) return 'markdown';

  // A reply that stops mid-sentence reads broken.
  if (!/[.?:]["')\u201d\u2019]?$/.test(narrative.trim())) return 'unterminated';

  // Sentence count — split on terminal punctuation followed by whitespace
  // or end of string. Decimal numerals (12.5) don't terminate sentences
  // because they are not followed by whitespace.
  const sentences = splitSentences(narrative);
  if (sentences.length < 2) return `too_few_sentences:${sentences.length}`;
  // FR-1191 (LS-1191 C1, LO-1191 N3): the approved payment lines (two
  // sentences each, up to three lines) are copied word for word and do not
  // use up the brief's own sentence budget.
  const own = splitSentences(
    paymentLines.reduce((t, line) => t.replace(line, ' '), narrative.replace(/\s+/g, ' ')),
  );
  if (own.length > 5) return `too_many_sentences:${own.length}`;

  // Coach first name must appear in sentence 1 or 2.
  const namePattern = new RegExp(`\\b${escapeRegex(coachFirstName)}\\b`, 'i');
  const opener = sentences.slice(0, 2).join(' ');
  if (!namePattern.test(opener)) return 'missing_first_name';

  // PF-5-BE: TGP never retries a card, and a paused or locked plan is never
  // "nothing needed". The approved payment lines are the only payment words.
  // FR-1191R2 (LO-1191R2B C2): the same promise in other words is refused too,
  // checked on the text around the approved lines so they are never blocked.
  if (PAYMENT_RETRY_PROMISE.test(own.join(' '))) return 'payment_retry_promise';
  const flat = narrative.replace(/\s+/g, ' ');
  if (paymentLines.some((line) => !flat.includes(line))) return 'missing_payment_line';

  return null;
}

// A promise that the card is tried again or that the coach need not act.
const PAYMENT_RETRY_PROMISE = new RegExp(
  [
    String.raw`\bretr(?:y|ies|ied|ying)\b`,
    String.raw`\bnothing (?:is )?needed\b`,
    String.raw`\bno action (?:is )?(?:needed|required)\b`,
    String.raw`\b(?:charg|attempt)(?:e|es|ed|ing|s)?(?: (?:it|them|the card|their card))? again\b`,
    String.raw`\btr(?:y|ies|ied|ying) (?:the|their|a) card\b`,
    String.raw`\b(?:handled|run|resolved|sorted|collected) automatically\b`,
  ].join('|'),
  'i',
);

function splitSentences(text: string): string[] {
  return text
    .split(/(?<=[.!?]["')\u201d\u2019]?)(?=\s|$)/)
    .map((s) => s.trim())
    .filter((s) => s.length > 0);
}

// A reply longer than the hard cap keeps its whole leading sentences
// (never a cut-off word). Returns the input unchanged when it already
// fits, or when not even two whole sentences fit (the validator then
// rejects it as too long and the repair round runs).
export function fitNarrativeToLimit(text: string): string {
  if (text.length <= BRIEF_MAX_NARRATIVE_CHARS) return text;
  const kept: string[] = [];
  let length = 0;
  for (const sentence of splitSentences(text)) {
    const next = length === 0 ? sentence.length : length + 1 + sentence.length;
    if (next > BRIEF_MAX_NARRATIVE_CHARS) break;
    kept.push(sentence);
    length = next;
  }
  return kept.length >= 2 ? kept.join(' ') : text;
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

// Strip markdown / meta-prefix wrappers from Claude output before
// validating. Keeps us from rejecting an otherwise valid brief that
// only fails because the model wrapped it in "Here is your brief: ...".
// Product copy carries no exclamation marks and no emojis, so both are
// normalized here instead of rejecting an otherwise good brief.
export function normalizeClaudeOutput(raw: string): string {
  let text = raw.trim();
  // Remove leading code fences.
  text = text.replace(/^```[a-z]*\n?/i, '').replace(/\n?```$/i, '');
  // Strip a single leading meta prefix that ends with a colon — e.g.
  // "Here is your brief:" — keeping the actual brief that follows.
  // Stops at the first colon so we don't eat past the real opening.
  text = text.replace(/^(here(?:'s|\s+is|\s+are)\s+[^:\n]{0,80}:\s*)/i, '');
  // One paragraph: line breaks between sentences become spaces.
  text = text.replace(/\s*\n+\s*/g, ' ');
  // Emojis and pictographs out; exclamation marks become full stops.
  text = text
    .replace(/\p{Extended_Pictographic}/gu, '')
    .replace(/\p{Emoji_Modifier}/gu, '')
    .replace(/\u{FE0F}|\u{200D}/gu, '')
    .replace(/!+/g, '.')
    .replace(/[ \t]{2,}/g, ' ')
    .replace(/\s+([.,;:?])/g, '$1');
  return text.trim();
}

// ROMAN-EXTRAS R1 / R2 rows, read by aggregateSoloContext.
// occurred_at: when the row's event happened (ROMAN-EXTRAS-BE2).
type ReviewCheckIn = { id: string; client_id: string; client_name: string; occurred_at?: Date };
type JoinedClient = {
  client_id: string;
  client_name: string;
  joined_at: Date;
  joined_today: boolean;
};

const cap = <T>(rows: T[] | undefined): T[] => (rows ?? []).slice(0, BRIEF_ROWS_PER_KIND);
const occurredAt = (d: Date | null | undefined) =>
  d instanceof Date ? { occurred_at: d.toISOString() } : {};

// Deterministic — NOT AI-generated. Sorted ascending by priority, then
// type, then newest first (occurred_at; rows without one keep their order).
// At most BRIEF_ROWS_PER_KIND rows of each kind.
// S-BRIEF-124 (B-398-1): no workout-approval item. Nothing in the app
// approves a workout, so the brief never asks for it.
export function buildActionItems(args: {
  unreadThreads: Array<{
    client_id: string;
    client_name: string;
    message_preview: string;
    occurred_at?: Date;
  }>;
  flaggedWeightLogs: Array<{
    client_id: string;
    client_name: string;
    delta_lbs: number;
    occurred_at?: Date;
  }>;
  missingCheckinClients: Array<{ id: string; name: string }>;
  reviewCheckIns?: ReviewCheckIn[];
  joinedClients?: JoinedClient[];
}): ActionItem[] {
  const items: ActionItem[] = [];

  for (const t of cap(args.unreadThreads)) {
    items.push({
      type: 'message_unread',
      client_id: t.client_id,
      client_name: t.client_name,
      detail: t.message_preview.slice(0, 80),
      priority: 1,
      deep_link: `tgp://messages/${t.client_id}`,
      ...occurredAt(t.occurred_at),
    });
  }

  for (const w of cap(args.flaggedWeightLogs)) {
    items.push({
      type: 'weight_flag',
      client_id: w.client_id,
      client_name: w.client_name,
      detail: `Weight change of ${Math.abs(w.delta_lbs).toFixed(1)} lbs needs review`,
      priority: 2,
      deep_link: `tgp://client/${w.client_id}/weight`,
      ...occurredAt(w.occurred_at),
    });
  }

  // No event time: the client has not checked in. Kept in name order.
  for (const c of cap(args.missingCheckinClients)) {
    items.push({
      type: 'checkin_missing',
      client_id: c.id,
      client_name: c.name,
      detail: 'Has not checked in today',
      priority: 3,
      deep_link: `tgp://client/${c.id}`,
    });
  }

  for (const c of cap(args.reviewCheckIns)) {
    items.push({
      type: 'checkin_review',
      client_id: c.client_id,
      client_name: c.client_name,
      check_in_id: c.id,
      detail: 'Check-in needs review',
      priority: 2,
      deep_link: `tgp://client/${c.client_id}`,
      ...occurredAt(c.occurred_at),
    });
  }

  for (const j of cap(args.joinedClients)) {
    items.push({
      type: 'client_joined',
      client_id: j.client_id,
      client_name: j.client_name,
      joined_at: j.joined_at.toISOString(),
      detail: j.joined_today ? 'Joined today' : 'Joined yesterday',
      priority: 1,
      deep_link: `tgp://messages/${j.client_id}`,
      ...occurredAt(j.joined_at),
    });
  }

  // ISO 8601 UTC strings sort by time as text.
  return items.sort(
    (a, b) =>
      a.priority - b.priority ||
      a.type.localeCompare(b.type) ||
      (b.occurred_at ?? '').localeCompare(a.occurred_at ?? ''),
  );
}

// P1-3: head-coach business actions. NEVER carries client_id or
// client_name — only KPI-shaped detail strings the mobile renders as
// summary tiles instead of per-client rows.
export function buildHeadCoachActionItems(ctx: BriefContextHeadCoach): HeadCoachActionItem[] {
  const items: HeadCoachActionItem[] = [];

  // PF-5-BE (PF-W4): failed payments still unpaid, inside the 10 days or
  // locked at Day 10. A refund or dispute hold is not a failed payment.
  const failed = failedPaymentCount(ctx);
  if (failed > 0) {
    const cents = (ctx.dunning_amount_cents ?? 0) + (ctx.dunning_locked_amount_cents ?? 0);
    items.push({
      type: 'dunning_queue',
      detail: `${failed} failed ${plural(failed, 'payment', 'payments')} (${formatUsdExact(cents)})`,
      priority: 1,
      deep_link: 'tgp://billing/dunning',
    });
  }

  if (
    ctx.total_revenue_today_cents > 0 ||
    ctx.mrr_projected_cents > 0 ||
    ctx.team_revenue_30d_cents > 0
  ) {
    items.push({
      type: 'team_revenue_review',
      detail: `Team revenue today ${formatUsd(ctx.total_revenue_today_cents)} • MRR ${formatUsd(ctx.mrr_projected_cents)} • 30d ${formatUsd(ctx.team_revenue_30d_cents)}`,
      priority: 2,
      deep_link: 'tgp://command-center/revenue',
    });
  }

  if (ctx.sub_coach_highlights.length > 0) {
    items.push({
      type: 'sub_coach_operations',
      detail: `${ctx.team_size} sub-coach${ctx.team_size === 1 ? '' : 'es'} managing ${ctx.team_clients_total} client${ctx.team_clients_total === 1 ? '' : 's'} • +${ctx.new_clients_last_24h} new in 24h`,
      priority: 2,
      deep_link: 'tgp://team/sub-coaches',
    });
  }

  if (ctx.team_clients_total > 0) {
    items.push({
      type: 'team_performance',
      detail: `Team-wide ${ctx.team_clients_total} active client${ctx.team_clients_total === 1 ? '' : 's'}`,
      priority: 3,
      deep_link: 'tgp://command-center/team',
    });
  }

  return items.sort((a, b) => a.priority - b.priority || a.type.localeCompare(b.type));
}

// ─── Service ────────────────────────────────────────────────────────────

@Injectable()
export class CoachBriefService {
  private readonly logger = new Logger(CoachBriefService.name);
  private anthropic: AnthropicHandle | null = null;

  constructor(
    private readonly prisma: PrismaService,
    private readonly config: ConfigService,
    // R2b — box-2 consent gate for the clients behind the brief's AI context.
    private readonly egress: AiEgressService,
    @Optional()
    @Inject(BRIEF_ANTHROPIC_CLIENT_TOKEN)
    injectedClient?: AnthropicHandle,
    // COACH-AI-GATE-130 — Coach sharing switches; no @Optional() (see coach-sharing-gate.ts).
    private readonly consent?: ConsentService,
  ) {
    if (injectedClient) this.anthropic = injectedClient;
  }

  private getAnthropicClient(): AnthropicHandle {
    if (this.anthropic) return this.anthropic;
    const apiKey = this.config.get<string>('ANTHROPIC_API_KEY');
    if (!apiKey || !apiKey.trim()) {
      throw new InternalServerErrorException('ANTHROPIC_API_KEY not configured');
    }
    this.anthropic = createAnthropicClient(apiKey);
    return this.anthropic;
  }

  // ── Resolves the coach's timezone for date bucketing. With no saved brief
  // preferences, match the scheduler: supplied device zone, own coach profile,
  // then 'America/Los_Angeles'. If a
  // historically-persisted preferences row holds an invalid IANA tz
  // (pre-validator), fall back to UTC with a warning instead of letting
  // it crash Intl.DateTimeFormat downstream.
  async resolveCoachTimezone(coachId: string): Promise<string> {
    const prefs = await this.prisma.coachBriefPreferences.findUnique({
      where: { coach_id: coachId },
      select: { timezone: true },
    });
    let tz = prefs?.timezone;
    if (!tz) {
      const coach = await this.prisma.user.findUnique({
        where: { id: coachId },
        select: {
          notification_prefs: { select: { timezone: true, timezone_updated_at: true } },
          coach_profile: { select: { timezone: true } },
        },
      });
      const supplied = coach?.notification_prefs?.timezone_updated_at
        ? usableTimeZone(coach.notification_prefs.timezone)
        : null;
      tz = supplied ?? usableTimeZone(coach?.coach_profile?.timezone) ?? 'America/Los_Angeles';
    }
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: tz });
      return tz;
    } catch {
      this.logger.warn(`coach=${coachId} has invalid timezone="${tz}" — falling back to UTC`);
      return 'UTC';
    }
  }

  // ── Detect brief mode (solo_coach | head_coach | sub_coach).
  // sub_coach takes precedence — if a coach appears in both directions
  // (head of one team, sub of another), we render the sub-coach brief so
  // the client scope stays narrow.
  async detectBriefMode(coachId: string): Promise<BriefMode> {
    const subAssignment = await this.prisma.teamSubCoachAssignment.findFirst({
      where: { sub_coach_id: coachId, archived_at: null },
      select: { id: true },
    });
    if (subAssignment) return 'sub_coach';

    const subCoachCount = await this.prisma.teamSubCoachAssignment.count({
      where: { head_coach_id: coachId, archived_at: null },
    });
    return subCoachCount > 0 ? 'head_coach' : 'solo_coach';
  }

  // ── Resolve which client ids are in this coach's scope. Sub-coaches see
  // only clients with an OPEN SubCoachAssignment (the canonical
  // authorization source); head coaches + solo coaches see their full
  // direct roster.
  async resolveClientScope(coachId: string, briefMode: BriefMode): Promise<string[]> {
    if (briefMode === 'sub_coach') {
      const assignments = await this.prisma.subCoachAssignment.findMany({
        where: { sub_coach_id: coachId, unassigned_at: null },
        select: { client_id: true, head_coach_id: true },
      });
      if (assignments.length === 0) return [];
      // Same current-coach rule as SubCoachScopeService.getAuthorizedClientIds:
      // a move does not close the delegation row, so the client must still be
      // the delegating head coach's (owner decision 4).
      const live = await this.prisma.user.findMany({
        where: {
          OR: assignments.map((a) => ({ id: a.client_id, coach_id: a.head_coach_id })),
          role: 'student',
          archived_at: null,
        },
        select: { id: true },
      });
      return live.map((u) => u.id);
    }

    const clients = await this.prisma.user.findMany({
      where: {
        coach_id: coachId,
        archived_at: null,
        role: 'student',
      },
      select: { id: true },
    });
    return clients.map((c) => c.id);
  }

  // ── Solo + sub-coach aggregation. Returns a BriefContext with brief_mode
  // left to the caller to set (so we share the same code path for both).
  private async aggregateSoloContext(
    coachId: string,
    clientIds: string[],
    timezone: string,
    briefDate: string,
    briefMode: BriefMode = 'solo_coach',
  ): Promise<{
    context: BriefContext;
    unreadThreads: Array<{
      client_id: string;
      client_name: string;
      message_preview: string;
    }>;
    flaggedWeightLogs: Array<{
      client_id: string;
      client_name: string;
      delta_lbs: number;
    }>;
    missingCheckinClients: Array<{ id: string; name: string }>;
    reviewCheckIns: ReviewCheckIn[];
    joinedClients: JoinedClient[];
  }> {
    const briefDateStart = startOfDayInTz(briefDate, timezone);
    const briefDateEnd = endOfDayInTz(briefDate, timezone);
    const briefDateOnly = new Date(`${briefDate}T00:00:00.000Z`); // CheckIn.date is a Postgres DATE, no tz
    const sevenDaysOut = new Date(Date.now() + 7 * 24 * 60 * 60 * 1000);
    const dayAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);
    // ROMAN-EXTRAS: both new items are this coach's own (the coach the client
    // joined and checks in with). A sub-coach's clients are the head coach's.
    const own = briefMode !== 'sub_coach';

    // Coach metadata — needed first because Claude prompts use the name.
    const coachRow = await this.prisma.user.findUnique({
      where: { id: coachId },
      select: { name: true },
    });
    const coachName = coachRow?.name ?? 'Coach';
    const coachFirstName = coachName.split(' ')[0] || coachName;

    if (clientIds.length === 0) {
      return {
        context: {
          brief_mode: 'solo_coach',
          date: briefDate,
          checked_in_today: 0,
          missed_checkin: 0,
          workouts_completed_today: 0,
          workouts_approved_today: 0,
          paid_today_count: 0,
          revenue_today_cents: 0,
          renewals_upcoming_7d: 0,
          dunning_in_progress: 0,
          weight_logs_flagged: 0,
          unread_messages: 0,
          coach_name: coachName,
          coach_first_name: coachFirstName,
          roster_size: 0,
        },
        unreadThreads: [],
        flaggedWeightLogs: [],
        missingCheckinClients: [],
        reviewCheckIns: [],
        joinedClients: [],
      };
    }

    // COACH-AI-GATE-130 — each log read below needs that client's Coach sharing switch (check-ins,
    // weigh-ins, workouts); the AI context is built here too, so it is gated as well.
    const sharing = await coachSharingCheck(this.consent, this.prisma, coachId);
    const [checkInIds, weighInIds, workoutIds] = await Promise.all([
      sharing(ConsentScope.FITNESS_HABITS_PROGRESS, clientIds),
      sharing(ConsentScope.FITNESS_BODY_METRICS, clientIds),
      sharing(ConsentScope.FITNESS_WORKOUTS, clientIds),
    ]);
    // NEEDS-ANSWER-BE: who waits for an answer, read or not: the one rule of the
    // coach's Needs you list, over this brief's own clients.
    const waiting = Object.values(await unansweredByClient(this.prisma, coachId, clientIds));

    const [
      checkedInToday,
      workoutsCompletedToday,
      workoutsApprovedToday,
      paidTodayAgg,
      renewalsUpcoming7d,
      dunningInProgressRaw,
      flaggedWeightRaw,
      waitingMessagesRaw,
      missingCheckinRaw,
      reviewRaw,
      joinedRaw,
    ] = await Promise.all([
      this.prisma.checkIn.findMany({
        where: { user_id: { in: checkInIds }, date: briefDateOnly },
        select: { user_id: true },
        distinct: ['user_id'],
      }),
      // Workouts completed today (reported only; S-BRIEF-124 B-398-1).
      this.prisma.clientWorkoutAssignment.count({
        where: {
          client_id: { in: workoutIds },
          completed_at: { gte: briefDateStart, lte: briefDateEnd },
          // Sub-coach mode: only workouts the sub-coach assigned.
          ...(briefMode === 'sub_coach' ? { assigned_by_coach_id: coachId } : {}),
        },
      }),
      this.prisma.clientWorkoutAssignment.count({
        where: {
          assigned_by_coach_id: coachId,
          approved_by_coach_at: { gte: briefDateStart, lte: briefDateEnd },
        },
      }),
      // S-BRIEF-124 (B-766-2): money from the per-charge ledger, so a
      // recurring invoice (its purchase stays 'active') counts too.
      this.prisma.chargeSettlement.aggregate({
        _sum: { gross_cents: true },
        _count: { _all: true },
        where: {
          coach_user_id: coachId,
          created_at: { gte: briefDateStart, lte: briefDateEnd },
        },
      }),
      this.prisma.clientPurchase.count({
        where: {
          coach_user_id: coachId,
          entitlement_active: true,
          billing_type: 'recurring',
          current_period_end: { gte: new Date(), lte: sevenDaysOut },
          dunning: { is: null },
        },
      }),
      // PF-5-BE: the three dunning states counted apart (see dunningBriefSql).
      this.prisma.$queryRaw<DunningBriefRow[]>(
        dunningBriefSql(Prisma.sql`cp."coach_user_id" = ${coachId}`),
      ),
      this.prisma.$queryRaw<
        Array<{ user_id: string; user_name: string; delta_lbs: number; logged_at: Date }>
      >(
        Prisma.sql`
          WITH ranked AS (
            SELECT
              "user_id",
              "weight_lbs",
              "logged_at",
              ROW_NUMBER() OVER (
                PARTITION BY "user_id" ORDER BY "date" DESC, "logged_at" DESC, "id" DESC
              ) AS rn
            FROM "WeightLog"
            WHERE "user_id" = ANY(${weighInIds}::text[])
              -- A day after today at UTC+14 waits for its day, as in the PTM trend.
              AND "date" <= (now() AT TIME ZONE 'UTC' + interval '14 hours')::date
          )
          SELECT
            r1."user_id"      AS user_id,
            u."name"          AS user_name,
            (r1."weight_lbs" - r2."weight_lbs")::float AS delta_lbs,
            r1."logged_at"    AS logged_at
          FROM ranked r1
          JOIN ranked r2 ON r2."user_id" = r1."user_id" AND r2.rn = 2
          JOIN "User" u ON u."id" = r1."user_id"
          WHERE r1.rn = 1
            AND ABS(r1."weight_lbs" - r2."weight_lbs") >= ${WEIGHT_FLAG_THRESHOLD_LBS}
          ORDER BY r1."logged_at" DESC
          LIMIT ${BRIEF_ROWS_PER_KIND}
        `,
      ),
      // The words of each waiting client's newest waiting message. The rule names
      // the messages; what the brief quotes stays inside its own threads.
      // P1-5: messaging threads are stored under the HEAD coach's
      // namespace (coach_id = head_coach_id), so a sub-coach's read asks by
      // client and by the head coaches who hand them clients. Owner 4b: a moved
      // client's thread with a former coach stays with that coach.
      this.prisma.coachMessage.findMany({
        where: {
          id: { in: waiting.map((w) => w.last_message_id) },
          client_id: { in: clientIds },
          ...ownThreads(coachId, briefMode),
          // COUNT-DELETED-BE: a deleted message, or one whose author is in a
          // block with this coach either way (LS-1197 B1), is quoted nowhere.
          ...countedMessagesFor(coachId),
          NOT: { sender_id: coachId },
        },
        select: {
          client_id: true,
          coach_id: true,
          client: { select: { name: true, coach_id: true } },
          body: true,
          card: { select: { id: true } },
          created_at: true,
        },
        orderBy: { created_at: 'desc' },
        // ROMAN-EXTRAS-BE2: one line of each thread, so one busy client never
        // pushes other clients' threads past the cap.
        distinct: ['client_id', 'coach_id'],
        take: BRIEF_ROWS_PER_KIND,
      }),
      this.prisma.user.findMany({
        where: {
          id: { in: checkInIds },
          check_ins: { none: { date: briefDateOnly } },
        },
        select: { id: true, name: true },
        orderBy: { name: 'asc' },
        take: BRIEF_ROWS_PER_KIND,
      }),
      // R1: check-ins from the last 24 h not reviewed yet, logged with this
      // coach, from clients still theirs who share check-ins (checkInIds).
      // One row per client (the newest), even when the window spans two days.
      own
        ? this.prisma.checkIn.findMany({
            where: {
              user_id: { in: checkInIds },
              coach_id: coachId,
              reviewed_by_coach: false,
              logged_at: { gte: dayAgo },
            },
            select: { id: true, user_id: true, logged_at: true, user: { select: { name: true } } },
            orderBy: { logged_at: 'desc' },
            distinct: ['user_id'],
            take: BRIEF_ROWS_PER_KIND,
          })
        : [],
      // R2: clients still linked to this coach, consultation finished, who
      // joined in the last 24 h: the consultation finish or the join to this
      // coach (User.coach_joined_at, set by the database on every attach or
      // move to this coach) is
      // inside the window.
      own
        ? this.prisma.user.findMany({
            where: {
              id: { in: clientIds },
              coach_id: coachId,
              onboarding_intake: { is: { completed_at: { not: null } } },
              OR: [
                { onboarding_intake: { is: { completed_at: { gte: dayAgo } } } },
                { coach_joined_at: { gte: dayAgo } },
              ],
            },
            select: {
              id: true,
              name: true,
              coach_joined_at: true,
              onboarding_intake: { select: { completed_at: true } },
            },
            // The newest joins first, so the cap drops the oldest.
            orderBy: { coach_joined_at: { sort: 'desc', nulls: 'last' } },
            take: BRIEF_ROWS_PER_KIND,
          })
        : [],
    ]);

    const checkedInCount = checkedInToday.length;

    // One row per waiting client, with the words of their newest waiting message.
    const threadByClient = new Map<
      string,
      { client_id: string; client_name: string; message_preview: string; occurred_at: Date }
    >();
    // FX-1141 (Opus B2): a chat in a block either way gives no brief row, no
    // preview and no count, and its words never reach the brief's prompt
    // (the count rule, common/count-rule.ts).
    const counted = new Set(
      await countedClients(
        this.prisma,
        coachId,
        waitingMessagesRaw.flatMap((m) => (m.client_id ? [m.client_id] : [])),
      ),
    );
    for (const m of waitingMessagesRaw) {
      if (!m.client_id || threadByClient.has(m.client_id)) continue;
      if (!counted.has(m.client_id)) continue;
      // Only the thread with the client's current coach (owner decision 4).
      if (m.coach_id !== m.client?.coach_id) continue;
      threadByClient.set(m.client_id, {
        client_id: m.client_id,
        client_name: m.client?.name ?? 'Client',
        message_preview: briefPreview(m),
        occurred_at: m.created_at,
      });
    }
    const unreadThreads = Array.from(threadByClient.values());

    const flaggedWeightLogs = flaggedWeightRaw.map((r) => ({
      client_id: r.user_id,
      client_name: r.user_name,
      delta_lbs: r.delta_lbs,
      occurred_at: r.logged_at,
    }));

    const reviewCheckIns = reviewRaw.map((r) => ({
      id: r.id,
      client_id: r.user_id,
      client_name: r.user.name,
      occurred_at: r.logged_at,
    }));
    // Joined = the later of the consultation finish and the join to this coach.
    const joinedClients = joinedRaw.flatMap((u) => {
      const at = [u.onboarding_intake?.completed_at, u.coach_joined_at]
        .filter((d): d is Date => d instanceof Date)
        .sort((a, b) => b.getTime() - a.getTime())[0];
      if (!at) return [];
      const joined_today = bucketDateLocal(at, timezone) === briefDate;
      return [{ client_id: u.id, client_name: u.name, joined_at: at, joined_today }];
    });

    const dunning = readDunningBrief(dunningInProgressRaw[0]);
    // PF-7-BE (R7): waiting renewals are counted apart, shown only as PF-W9.
    const coachAccountWaiting = Number(dunningInProgressRaw[0]?.waiting ?? 0);

    const context: BriefContext = {
      brief_mode: 'solo_coach',
      date: briefDate,
      checked_in_today: checkedInCount,
      missed_checkin: Math.max(0, checkInIds.length - checkedInCount),
      workouts_completed_today: workoutsCompletedToday,
      workouts_approved_today: workoutsApprovedToday,
      paid_today_count: paidTodayAgg._count._all,
      revenue_today_cents: paidTodayAgg._sum.gross_cents ?? 0,
      renewals_upcoming_7d: renewalsUpcoming7d,
      dunning_in_progress: dunning.inWindow,
      dunning_locked: dunning.locked,
      dunning_on_hold: dunning.onHold,
      ...(coachAccountWaiting > 0 ? { coach_account_waiting: coachAccountWaiting } : {}),
      weight_logs_flagged: flaggedWeightLogs.length,
      unread_messages: unreadThreads.length,
      checkins_to_review: reviewCheckIns.length,
      joined_last_24h: joinedClients.length,
      coach_name: coachName,
      coach_first_name: coachFirstName,
      roster_size: clientIds.length,
    };
    const n = clientIds.length;
    const notShared = {
      check_ins: n - checkInIds.length,
      weigh_ins: n - weighInIds.length,
      workouts: n - workoutIds.length,
    };
    if (notShared.check_ins || notShared.weigh_ins || notShared.workouts)
      context.not_shared = notShared;

    return {
      context,
      unreadThreads,
      flaggedWeightLogs,
      missingCheckinClients: missingCheckinRaw,
      reviewCheckIns,
      joinedClients,
    };
  }

  // ── Head-coach aggregation: BUSINESS-ONLY team metrics. P1-3 + CPO
  // ruling — never include client_id, client_name, workout IDs, weight
  // logs, or unread message previews. The head coach is operating at
  // COO level; individual client work happens through the sub-coach
  // brief. P1-4 — derive team headcount + new clients from open
  // SubCoachAssignment rows (the canonical sub-coach delegation source)
  // PLUS the head coach's own non-delegated direct clients. User.coach_id
  // always points at the head coach, so attribution-by-coach_id would
  // over-count under the head and zero out under each sub.
  private async aggregateHeadCoachContext(
    coachId: string,
    timezone: string,
    briefDate: string,
  ): Promise<{
    context: BriefContextHeadCoach;
    actionItems: HeadCoachActionItem[];
    scopeClientIds: string[];
  }> {
    // Coach metadata
    const coachRow = await this.prisma.user.findUnique({
      where: { id: coachId },
      select: { name: true },
    });
    const coachName = coachRow?.name ?? 'Coach';
    const coachFirstName = coachName.split(' ')[0] || coachName;

    const briefDateStart = startOfDayInTz(briefDate, timezone);
    const briefDateEnd = endOfDayInTz(briefDate, timezone);
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const twentyFourHoursAgo = new Date(Date.now() - 24 * 60 * 60 * 1000);

    // Resolve sub-coaches under this head coach (TeamSubCoachAssignment
    // tracks the head ↔ sub relationship; SubCoachAssignment is the
    // client-level delegation that we'll group through next).
    const subCoaches = await this.prisma.teamSubCoachAssignment.findMany({
      where: { head_coach_id: coachId, archived_at: null },
      select: {
        sub_coach_id: true,
        sub_coach: { select: { id: true, name: true } },
      },
    });
    // P1-7 fix round 5: we deliberately do NOT build an "all coach
    // ids" set for payment aggregates. A sub-coach S that the head
    // coach H has invited can ALSO sell to their own clients outside
    // H's team; those purchases live on ClientPurchase with
    // coach_user_id=S but client_user_id pointing at a client that is
    // NOT in H's tenant. Aggregating by coach_user_id IN {H, ...subs}
    // therefore leaks S's independent business revenue, MRR, and
    // dunning into H's Coach Brief.
    //
    // Correct scope: the head coach's tenant client set
    // (personallyManagedClients ∪ delegatedClientIds, built below).
    // Payment aggregates filter by client_user_id IN that set so we
    // only count purchases against clients H actually owns the
    // billing relationship for. FR-1191 adds the team-seller check on
    // top of that client scope, never instead of it.

    // Open client-level delegations under this head coach. Used for the
    // P1-4 attribution and to know which clients the head coach holds
    // personally vs. delegates.
    const openAssignments = await this.prisma.subCoachAssignment.findMany({
      where: {
        head_coach_id: coachId,
        unassigned_at: null,
      },
      select: {
        sub_coach_id: true,
        client_id: true,
      },
    });
    const delegatedClientIds = new Set(openAssignments.map((a) => a.client_id));
    const clientsBySubCoach = new Map<string, Set<string>>();
    for (const a of openAssignments) {
      const set = clientsBySubCoach.get(a.sub_coach_id) ?? new Set<string>();
      set.add(a.client_id);
      clientsBySubCoach.set(a.sub_coach_id, set);
    }

    // Head coach's own clients (User.coach_id = head coach) — both
    // delegated and non-delegated. We need the full set for revenue /
    // dunning aggregation (purchases live on the head coach's
    // coach_user_id), and the non-delegated subset for "personally
    // managed" client counts.
    const headOwnedClients = await this.prisma.user.findMany({
      where: {
        coach_id: coachId,
        archived_at: null,
        role: 'student',
      },
      select: { id: true, created_at: true },
    });

    // A5-P2-3 — filter delegatedClientIds against the User table so
    // archived / GDPR-scrubbed clients do NOT inflate team_clients_total,
    // new_clients_last_24h, or the revenue/dunning aggregates. The
    // open SubCoachAssignment row can outlive the backing User row
    // (the assignment doesn't auto-close on archive), so we MUST
    // re-validate before letting these ids flow into payment scopes.
    const delegatedClientCreatedAtById = new Map<string, Date>();
    if (delegatedClientIds.size > 0) {
      const delegatedRows = await this.prisma.user.findMany({
        where: {
          id: { in: Array.from(delegatedClientIds) },
          // A client who moved away is no longer this head coach's.
          coach_id: coachId,
          archived_at: null,
          role: 'student',
        },
        select: { id: true, created_at: true },
      });
      // Replace delegatedClientIds with the active subset. The original
      // raw set (built from openAssignments) is intentionally discarded
      // here so no downstream code paths can accidentally re-introduce
      // archived ids into payment scopes.
      delegatedClientIds.clear();
      for (const r of delegatedRows) {
        delegatedClientCreatedAtById.set(r.id, r.created_at);
        delegatedClientIds.add(r.id);
      }
    }

    const personallyManagedClients = headOwnedClients.filter((c) => !delegatedClientIds.has(c.id));

    const teamClientsTotal = personallyManagedClients.length + delegatedClientIds.size;

    // P1-7: head coach's tenant client set used to scope payment
    // aggregates. The union of own (non-delegated) clients and
    // delegated client IDs is the set of people whose purchases
    // belong to H's business. We materialize it as a deduped array so
    // the same value flows into both the Prisma `in:` filter and the
    // raw SQL ANY() parameter for the dunning query. delegatedClientIds
    // is now the post-filter set (A5-P2-3).
    const tenantClientIds = Array.from(
      new Set<string>([...personallyManagedClients.map((c) => c.id), ...delegatedClientIds]),
    );

    // P1-4: new clients in last 24h derived from the same union — head's
    // own non-delegated NEW clients + delegated assignments whose
    // backing client row is < 24h old. The delegated branch now reads
    // from the already-filtered map (A5-P2-3).
    const personallyManagedNew24h = personallyManagedClients.filter(
      (c) => c.created_at >= twentyFourHoursAgo,
    ).length;
    let delegatedNew24h = 0;
    for (const a of openAssignments) {
      const createdAt = delegatedClientCreatedAtById.get(a.client_id);
      if (createdAt && createdAt >= twentyFourHoursAgo) delegatedNew24h++;
    }
    const newClientsLast24h = personallyManagedNew24h + delegatedNew24h;

    // Team aggregates in parallel.
    //
    // P1-7 fix round 5: every payment aggregate is now scoped by
    // client_user_id IN tenantClientIds, NOT coach_user_id IN
    // {head, ...subs}. This ensures a sub-coach's INDEPENDENT clients
    // (those not delegated to them by the head) do not contribute to
    // the head coach's revenue, MRR, or dunning figures. The dunning
    // SQL is updated symmetrically to filter ClientPurchase by
    // client_user_id. FR-1191: and by the team's own sellers too (below).
    //
    // Empty tenant short-circuit: if the head coach has no clients
    // (no own clients AND no delegations) we MUST NOT issue a query
    // with `in: []` — some Prisma versions match all rows for an
    // empty list — nor a SQL ANY() against an empty text[]. Instead
    // we project zero results directly into the same downstream
    // shape the aggregate Promise.all would have produced.
    let revenueTodayCents = 0;
    let revenueTodayCount = 0;
    let revenue30dCents = 0;
    // A5-P1-5 — MRR is now computed as a SQL-side aggregate so a
    // tenant with thousands of active recurring subscriptions does
    // not allocate one Prisma object per row in Node. The pre-fix
    // findMany path loaded the full row set and reduced in JS; the
    // new path projects directly to the sum-of-cents that the brief
    // needs. Pricing semantics match the JS reducer exactly:
    //   - interval='year'  : amount_cents / (12 * COALESCE(count,1))
    //   - interval='month' : amount_cents / COALESCE(count,1)
    //   - other intervals (week / day / null) contribute 0.
    // ROUND() floors the partial cent the same way Math.round() did.
    let mrrProjectedCents = 0;
    let dunningStateRaw: DunningBriefRow[] = [];

    // FR-1191 (LS-1191 B4): a sale is the team's only when the team sold it
    // (the head coach or a seated sub-coach). A client who moved onto the
    // team brings no money from their former coach: that coach keeps their
    // own records (CONTRACT-1, moved-client-money.ts). Same rule as the solo
    // brief's coach_user_id scope; the client scope above still leaves out a
    // sub-coach's own clients.
    const teamSellerIds = [coachId, ...subCoaches.map((sc) => sc.sub_coach_id)];
    const teamSale = {
      client_user_id: { in: tenantClientIds },
      coach_user_id: { in: teamSellerIds },
    };
    const teamSaleSql = Prisma.sql`cp."client_user_id" = ANY(${tenantClientIds}::text[])
                AND cp."coach_user_id" = ANY(${teamSellerIds}::text[])`;

    if (tenantClientIds.length > 0) {
      const [revenueTodayAgg, revenue30dAgg, mrrAgg, dunningRows] = await Promise.all([
        // S-BRIEF-124 (B-766-2): per-charge ledger (recurring invoices
        // included), same tenant scope (the purchase's client).
        this.prisma.chargeSettlement.aggregate({
          _sum: { gross_cents: true },
          _count: { _all: true },
          where: {
            purchase: teamSale,
            created_at: { gte: briefDateStart, lte: briefDateEnd },
          },
        }),
        this.prisma.chargeSettlement.aggregate({
          _sum: { gross_cents: true },
          where: {
            purchase: teamSale,
            created_at: { gte: thirtyDaysAgo },
          },
        }),
        // A5-P1-5: SQL aggregate. SUM(ROUND(per-row monthly equivalent))
        // mirrors the previous reducer's behavior so MRR numbers stay
        // stable across the migration.
        this.prisma.$queryRaw<Array<{ mrr_cents: bigint | null }>>(
          Prisma.sql`
              SELECT COALESCE(SUM(
                CASE
                  WHEN p."interval" = 'year'
                    THEN ROUND(cp."amount_cents"::numeric
                               / (12 * GREATEST(COALESCE(p."interval_count", 1), 1)))
                  WHEN p."interval" = 'month'
                    THEN ROUND(cp."amount_cents"::numeric
                               / GREATEST(COALESCE(p."interval_count", 1), 1))
                  ELSE 0
                END
              ), 0)::bigint AS mrr_cents
              FROM "ClientPurchase" cp
              LEFT JOIN "CoachPackage" p ON p."id" = cp."package_id"
              WHERE ${teamSaleSql}
                AND cp."status" = 'active'
                AND cp."billing_type" = 'recurring'
                AND cp."entitlement_active" = true
            `,
        ),
        // PF-5-BE: the three dunning states counted apart (see dunningBriefSql).
        this.prisma.$queryRaw<DunningBriefRow[]>(dunningBriefSql(teamSaleSql, coachId)),
      ]);
      revenueTodayCents = revenueTodayAgg._sum.gross_cents ?? 0;
      revenueTodayCount = revenueTodayAgg._count._all ?? 0;
      revenue30dCents = revenue30dAgg._sum.gross_cents ?? 0;
      mrrProjectedCents = Number(mrrAgg[0]?.mrr_cents ?? 0);
      dunningStateRaw = dunningRows;
    }

    const dunning = readDunningBrief(dunningStateRaw[0]);
    const coachAccountWaiting = Number(dunningStateRaw[0]?.waiting ?? 0);

    // P1-4: sub-coach highlights derived from SubCoachAssignment, NOT
    // User.coach_id. Each sub-coach's active_clients = open assignments
    // pointing at them; new_clients_24h = those whose backing User row
    // was created in the last 24h.
    const subCoachHighlights: SubCoachHighlight[] = subCoaches
      .map((sc) => {
        const sub = sc.sub_coach;
        if (!sub) return null;
        const clientSet = new Set(
          [...(clientsBySubCoach.get(sub.id) ?? [])].filter((id) => delegatedClientIds.has(id)),
        );
        let new24h = 0;
        for (const cid of clientSet) {
          const createdAt = delegatedClientCreatedAtById.get(cid);
          if (createdAt && createdAt >= twentyFourHoursAgo) new24h++;
        }
        return {
          coach_name: sub.name,
          active_clients: clientSet.size,
          new_clients_24h: new24h,
        };
      })
      .filter((s): s is SubCoachHighlight => s !== null)
      .sort((a, b) => b.active_clients - a.active_clients)
      .slice(0, 3);

    const context: BriefContextHeadCoach = {
      brief_mode: 'head_coach',
      date: briefDate,
      coach_name: coachName,
      coach_first_name: coachFirstName,
      team_size: subCoaches.length,
      team_clients_total: teamClientsTotal,
      new_clients_last_24h: newClientsLast24h,
      total_revenue_today_cents: revenueTodayCents,
      team_revenue_30d_cents: revenue30dCents,
      mrr_projected_cents: mrrProjectedCents,
      paid_today_count: revenueTodayCount,
      dunning_in_progress: dunning.inWindow,
      dunning_amount_cents: dunning.inWindowCents,
      dunning_locked: dunning.locked,
      dunning_locked_amount_cents: dunning.lockedCents,
      dunning_on_hold: dunning.onHold,
      ...(coachAccountWaiting > 0 ? { coach_account_waiting: coachAccountWaiting } : {}),
      sub_coach_highlights: subCoachHighlights,
    };

    // Business-only action items — never client identifiers.
    const actionItems = buildHeadCoachActionItems(context);

    return { context, actionItems, scopeClientIds: tenantClientIds };
  }

  /**
   * R2b — the AI context for a solo / sub-coach brief comes ONLY from
   * clients holding a live box-2 grant (read now, re-read at send time).
   * Everyone else still appears in the deterministic action items and
   * fallback narrative, which never leave the server. No consenting client
   * -> null (no AI call). Some consenting -> the counts are re-aggregated
   * over just those clients.
   */
  private async buildSoloAiInput(
    coachId: string,
    clientIds: string[],
    fullContext: BriefContext,
    timezone: string,
    briefDate: string,
    briefMode: BriefMode,
  ): Promise<BriefAiInput | null> {
    if (clientIds.length === 0) return null;
    const granted = await this.egress.consentedClients(clientIds);
    const aiIds = clientIds.filter((id) => granted.has(id));
    if (aiIds.length === 0) return null;
    const subject = clientDataSubject(aiIds, 'coach', 'base', coachId);
    if (aiIds.length === clientIds.length) return { ctx: fullContext, subject };
    const restricted = await this.aggregateSoloContext(
      coachId,
      aiIds,
      timezone,
      briefDate,
      briefMode,
    );
    restricted.context.brief_mode = fullContext.brief_mode;
    return {
      ctx: restricted.context,
      subject,
      scope: { consented: aiIds.length, roster: clientIds.length },
    };
  }

  // ── Anthropic call with AbortController + 15s timeout + mode-aware
  // system prompt. NEVER throws — Claude failures fall back to a
  // deterministic narrative.
  async callClaude(
    ctx: BriefContext | BriefContextHeadCoach,
    // R2b — REQUIRED. null = no client in scope allowed AI help: the
    // deterministic narrative is used and nothing is sent.
    ai: BriefAiInput | null,
    // B-700-1: what the log lines name instead of the coach's name.
    coachId?: string,
  ): Promise<{ narrative: string; generated_by: 'ai' | 'fallback' }> {
    // Fast-path fallback for zero-action briefs — no Claude call needed.
    // Solo/sub-coach mode keys off client-level action counters; head-
    // coach mode keys off team-level business signals (revenue,
    // dunning, headcount changes).
    if (ctx.brief_mode === 'head_coach') {
      const headlineActivity =
        ctx.total_revenue_today_cents +
        ctx.dunning_in_progress +
        (ctx.dunning_locked ?? 0) +
        (ctx.dunning_on_hold ?? 0) +
        ctx.new_clients_last_24h;
      if (headlineActivity === 0) {
        return {
          narrative: buildFallbackNarrative(ctx),
          generated_by: 'fallback',
        };
      }
    } else {
      // Completed workouts are worth narrating, so they keep the AI brief, and
      // so does a new client (as new_clients_last_24h does for a head coach).
      // Check-in reviews do not: on this all-checked-in day they always exist,
      // and the fallback already points at their rows (ROMAN-EXTRAS B1).
      const actionCount =
        ctx.workouts_completed_today +
        (ctx.missed_checkin > 0 ? 1 : 0) +
        ctx.weight_logs_flagged +
        ctx.unread_messages +
        (ctx.joined_last_24h ?? 0);

      if (actionCount === 0 && ctx.checked_in_today > 0) {
        return {
          narrative: buildFallbackNarrative(ctx),
          generated_by: 'fallback',
        };
      }
    }

    if (!ai) {
      return {
        narrative: buildFallbackNarrative(ctx),
        generated_by: 'fallback',
      };
    }

    let client: AnthropicHandle;
    try {
      client = this.getAnthropicClient();
    } catch (err) {
      // ANTHROPIC_API_KEY missing — never propagate as 500 to coach.
      this.logger.error(
        `CoachBrief Anthropic client init failed: ${describeFailure(err, BRIEF_ERROR_CODES)}`,
      );
      return {
        narrative: buildFallbackNarrative(ctx),
        generated_by: 'fallback',
      };
    }

    const systemPrompt =
      ctx.brief_mode === 'head_coach' ? buildHeadCoachSystemPrompt() : buildSoloCoachSystemPrompt();
    // R2b — the prompt is built from the AI context only (consented clients).
    const userPrompt = buildBriefPrompt(ai.ctx, ai.scope);
    // PF-5-BE: the approved payment lines the AI was given, checked word for word.
    const paymentLines = briefPaymentLines(ai.ctx);
    // P1-8: every downstream prompt interpolation of the coach's name
    // (repair prompt, contract validator) must run through
    // sanitizePromptIdentifier so a malicious
    // User.name cannot smuggle newlines, fake system delimiters, or
    // injection payloads into the Claude conversation.
    const safeCoachFirstName = sanitizePromptIdentifier(ctx.coach_first_name);
    // B-700-1: log lines name the coach id, the mode and the brief date,
    // never the coach's name (the name goes to the prompt only).
    const logRef = `coach=${coachId ?? 'unset'} mode=${ctx.brief_mode} date=${ctx.date}`;

    // P1-7: validate Claude output against the voice contract. On
    // violation, try one repair round-trip with the violation reason
    // appended, then fall back to the deterministic narrative.
    const firstAttempt = await this.invokeClaudeOnce(client, ai.subject, systemPrompt, userPrompt);
    if (firstAttempt.kind === 'success') {
      const violation =
        validateClaudeNarrative(firstAttempt.narrative, safeCoachFirstName, paymentLines) ??
        shownBriefViolation(firstAttempt.narrative, ctx, safeCoachFirstName, paymentLines);
      if (!violation) {
        return {
          narrative: withCoachAccountWaiting(firstAttempt.narrative, ctx, paymentLines),
          generated_by: 'ai',
        };
      }
      this.logger.warn(
        `CoachBrief Claude output failed contract (${violation}) for ${logRef}; attempting one repair`,
      );

      const repairPrompt = `${userPrompt}\n\nThe previous response broke the format (${violation}). Output a fresh brief that:\n- Opens with the sentence "Good morning, ${safeCoachFirstName}."\n- Is 2 to 4 complete sentences${paymentLines.length > 0 ? ', not counting the payment lines' : ''}.\n- Uses no first person ("I", "we", "us", "our"), no exclamation marks and no emojis.\n- Contains no markdown, no bullet points, no meta prefix like "Here is".\n- Stays under ${BRIEF_TARGET_NARRATIVE_CHARS} characters${paymentLines.length > 0 ? `, not counting the payment lines; with them the whole brief stays under ${BRIEF_MAX_NARRATIVE_CHARS} characters` : ''}.${paymentLines.length > 0 ? `\n- Copies each payment line word for word: ${paymentLines.join(' ')}` : ''}`;

      const secondAttempt = await this.invokeClaudeOnce(
        client,
        ai.subject,
        systemPrompt,
        repairPrompt,
      );
      if (secondAttempt.kind === 'success') {
        const violation2 =
          validateClaudeNarrative(secondAttempt.narrative, safeCoachFirstName, paymentLines) ??
          shownBriefViolation(secondAttempt.narrative, ctx, safeCoachFirstName, paymentLines);
        if (!violation2) {
          return {
            narrative: withCoachAccountWaiting(secondAttempt.narrative, ctx, paymentLines),
            generated_by: 'ai',
          };
        }
        this.logger.warn(
          `CoachBrief Claude repair attempt also failed contract (${violation2}) for ${logRef}; using fallback`,
        );
      } else {
        this.logger.warn(
          `CoachBrief Claude repair attempt errored for ${logRef}: ${secondAttempt.error}`,
        );
      }
    } else {
      this.logger.error(`CoachBrief Claude call failed for ${logRef}: ${firstAttempt.error}`);
    }

    return {
      narrative: buildFallbackNarrative(ctx),
      generated_by: 'fallback',
    };
  }

  // Single Claude round-trip with AbortController + 15 s timeout. Never
  // throws — returns a discriminated result so callers can branch on
  // success vs. error without `try/catch` plumbing.
  private async invokeClaudeOnce(
    client: AnthropicHandle,
    subject: AiDataSubject,
    systemPrompt: string,
    userPrompt: string,
  ): Promise<{ kind: 'success'; narrative: string } | { kind: 'error'; error: string }> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), BRIEF_ANTHROPIC_TIMEOUT_MS);
    try {
      // R2b — consent re-read per attempt; a refusal (grant withdrawn since
      // the scope was computed) lands in the catch below -> fallback
      // narrative, nothing sent.
      const resp = await this.egress.anthropicMessagesCreate(
        client,
        subject,
        'coach.brief',
        {
          model: BRIEF_CLAUDE_MODEL,
          max_tokens: BRIEF_MAX_TOKENS,
          output_config: { effort: BRIEF_EFFORT },
          system: systemPrompt,
          messages: [{ role: 'user', content: userPrompt }],
        },
        { signal: controller.signal },
      );
      const block = resp.content?.find((b) => b.type === 'text');
      const rawText = block && block.type === 'text' ? block.text.trim() : '';
      if (!rawText) {
        throw new CoachBriefClaudeError('COACH_BRIEF_CLAUDE_EMPTY', 'Empty Claude response');
      }
      // Never cut a reply mid-word: an over-long reply keeps its whole
      // leading sentences, or goes to the validator as too long.
      const narrative = fitNarrativeToLimit(normalizeClaudeOutput(rawText));
      return { kind: 'success', narrative };
    } catch (err) {
      // B-700-1: the class, status and code only; an SDK or egress message
      // can quote prompt content.
      return { kind: 'error', error: describeFailure(err, BRIEF_ERROR_CODES) };
    } finally {
      clearTimeout(timer);
    }
  }

  // ── Orchestrator. Idempotent AND race-safe.
  //
  // Two callers hitting GET /brief/today for the same coach + date must
  // NOT both call Claude. The previous version did a read, then an
  // unconditional upsert resetting status to 'pending' — that races on
  // concurrent calls and produces two outbound AI calls + two updates
  // overwriting each other.
  //
  // The fix is a single atomic claim:
  //   * Normal path  — upsert with create={status:'generating'}, update={}
  //     (no-op). The caller that CREATED the row sees status='generating'
  //     and is the unique winner; any other caller sees an existing row
  //     and returns it (cached if generated, or the in-progress claim row
  //     so the client can poll).
  //   * Force path   — updateMany WHERE status != 'generating' SET status
  //     = 'generating'. Exactly one regenerate can claim; others see the
  //     row and return.
  async generateBrief(
    coachId: string,
    timezone: string,
    briefDate: string,
    // `later`: a claimed brief is not written here; its writing is handed over and the claimed row returned.
    opts: { force?: boolean; later?: (write: () => Promise<CoachBriefResponse>) => void } = {},
  ): Promise<CoachBriefResponse> {
    // P1-1: a row may be stuck in status='generating' if the previous
    // worker crashed or timed out. Anything older than
    // BRIEF_GENERATION_LEASE_MS is considered stale and can be reclaimed
    // by the next caller. We use the timestamp at the start of this
    // request so two callers within the same lease window agree on what
    // counts as "stale".
    const leaseCutoff = new Date(Date.now() - BRIEF_GENERATION_LEASE_MS);
    const nowTs = new Date();

    if (opts.force) {
      // Atomic claim for forced regeneration: flip the row to
      // 'generating' UNLESS another caller already holds a fresh lease.
      // A stale 'generating' lease (older than leaseCutoff) IS reclaimed
      // here so a crashed worker cannot block force-regenerate forever.
      const claim = await this.prisma.coachBrief.updateMany({
        where: {
          coach_id: coachId,
          brief_date: briefDate,
          OR: [
            { status: { not: 'generating' } },
            { generation_started_at: null },
            { generation_started_at: { lt: leaseCutoff } },
          ],
        },
        data: {
          status: 'generating',
          generated_at: null,
          generation_started_at: nowTs,
        },
      });

      if (claim.count === 0) {
        // Either no row yet, or a fresh 'generating' lease is in flight.
        // Try to create the row — if that loses the race a concurrent
        // regenerate already claimed; return that.
        try {
          await this.prisma.coachBrief.create({
            data: {
              coach_id: coachId,
              brief_date: briefDate,
              status: 'generating',
              generation_started_at: nowTs,
            },
          });
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            const inflight = await this.prisma.coachBrief.findUnique({
              where: {
                CoachBrief_coach_date_key: {
                  coach_id: coachId,
                  brief_date: briefDate,
                },
              },
            });
            if (inflight) return this.toResponse(inflight);
          }
          throw err;
        }
      }
    } else {
      // Normal idempotent path. Cache hit short-circuits before any
      // Claude work; the claim upsert lets exactly one caller proceed.
      const existing = await this.prisma.coachBrief.findUnique({
        where: {
          CoachBrief_coach_date_key: {
            coach_id: coachId,
            brief_date: briefDate,
          },
        },
      });
      if (existing && existing.status === 'generated') {
        // B-872-SOL-130-1: a brief stored before a client turned off a Coach
        // sharing switch is written again under the current switches.
        // B-939-1: so is a brief built from a client who has since moved away,
        // or one stored before briefs recorded whose data they hold.
        // FR-1195R2 (ruling R10): so is today's, written before one of the
        // coach's renewals entered or left the hold.
        if (
          writtenBefore(existing, await this.lastSharingWithdrawal(coachId)) ||
          (await this.briefsWithMovedClients(coachId, [existing])).size > 0 ||
          (await this.holdChangedSince(coachId, timezone, existing))
        ) {
          return this.generateBrief(coachId, timezone, briefDate, { ...opts, force: true });
        }
        // FR-1141R4 (Sol B1): a brief written before a block is never
        // written again for it, because the block can be lifted.
        if ((await this.briefsBeforeBlock(coachId, [existing])).size > 0) {
          return this.blockSafeBrief(coachId, timezone, briefDate, existing);
        }
        const shown = await this.ownThreadPreviews(coachId, [existing]);
        return this.toResponse({ ...existing, action_items: shown(existing.action_items) });
      }
      if (existing && existing.status === 'generating') {
        // Fresh lease — another worker is actively generating. Return as
        // pending so the client polls instead of triggering a duplicate
        // Claude call.
        const startedAt = existing.generation_started_at;
        if (startedAt && startedAt >= leaseCutoff) {
          return this.toResponse(existing);
        }
        // Stale lease — the previous worker crashed or timed out. Steal
        // the lease atomically (only the caller whose updateMany returns
        // count=1 proceeds; the loser sees a fresh lease and returns).
        const stolen = await this.prisma.coachBrief.updateMany({
          where: {
            coach_id: coachId,
            brief_date: briefDate,
            status: 'generating',
            OR: [{ generation_started_at: null }, { generation_started_at: { lt: leaseCutoff } }],
          },
          data: {
            status: 'generating',
            generated_at: null,
            generation_started_at: nowTs,
          },
        });
        if (stolen.count === 0) {
          // Another caller stole the lease first; surface whatever is
          // current so the client polls again.
          const fresh = await this.prisma.coachBrief.findUnique({
            where: {
              CoachBrief_coach_date_key: {
                coach_id: coachId,
                brief_date: briefDate,
              },
            },
          });
          if (fresh) return this.toResponse(fresh);
        }
        // We now own the claim — fall through to the generation block.
      } else {
        try {
          const created = await this.prisma.coachBrief.create({
            data: {
              coach_id: coachId,
              brief_date: briefDate,
              status: 'generating',
              generation_started_at: nowTs,
            },
          });
          // Sanity — we own the claim only because create succeeded.
          void created;
        } catch (err) {
          if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
            // Lost the create race: another caller is generating (or just
            // finished). Return whatever's there — generated rows return
            // the cached narrative, generating rows tell the client to
            // poll.
            const winner = await this.prisma.coachBrief.findUnique({
              where: {
                CoachBrief_coach_date_key: {
                  coach_id: coachId,
                  brief_date: briefDate,
                },
              },
            });
            if (winner) return this.toResponse(winner);
          }
          throw err;
        }
      }
    }

    // From here on we OWN the generating-row. Do the work and finalize.
    const write = () => this.writeClaimedBrief(coachId, timezone, briefDate);
    if (!opts.later) return write();
    const claimed = await this.prisma.coachBrief.findUnique({
      where: { CoachBrief_coach_date_key: { coach_id: coachId, brief_date: briefDate } },
    });
    if (!claimed) return write();
    opts.later(write);
    return this.toResponse(claimed);
  }

  /** The work behind a claimed row: today's parts, the AI's words, and the row stored as generated (or as failed). */
  private async writeClaimedBrief(
    coachId: string,
    timezone: string,
    briefDate: string,
  ): Promise<CoachBriefResponse> {
    try {
      const { briefMode, context, actionItems, aiInput, scopeClientIds } =
        await this.buildBriefParts(coachId, timezone, briefDate, true);

      const { narrative, generated_by } = await this.callClaude(context, aiInput, coachId);

      const updated = await this.prisma.coachBrief.update({
        where: {
          CoachBrief_coach_date_key: {
            coach_id: coachId,
            brief_date: briefDate,
          },
        },
        data: {
          status: 'generated',
          generated_at: new Date(),
          // Clear the lease so a future stale-lease scan does not
          // accidentally flag this freshly-generated row.
          generation_started_at: null,
          narrative,
          brief_context: {
            ...context,
            [BRIEF_SCOPE_KEY]: scopeClientIds,
          } as unknown as Prisma.JsonObject,
          action_items: actionItems as unknown as Prisma.JsonArray,
          generated_by,
          brief_mode: briefMode,
        },
      });

      return this.toResponse(updated);
    } catch (err) {
      // Release the claim so the next request can retry. We do not
      // distinguish failures here — the next caller will re-claim.
      this.logger.error(
        `CoachBrief generation failed for coach=${coachId}: ${describeFailure(err, BRIEF_ERROR_CODES)}`,
      );
      // P1-10 fix round 5: a failed cleanup is itself a real incident.
      // The previous `.catch(() => undefined)` silently masked
      // database errors here — if the cleanup throws, every
      // subsequent generateBrief call for this (coach, briefDate)
      // sees status='generating' with an exhausted lease and either
      // refuses to retry or repeatedly fails to claim. Surface the
      // cleanup failure as a distinct structured log so on-call can
      // see it without losing the original generation error (which
      // is still re-thrown below).
      try {
        await this.prisma.coachBrief.updateMany({
          where: {
            coach_id: coachId,
            brief_date: briefDate,
            status: 'generating',
          },
          data: { status: 'failed', generation_started_at: null },
        });
      } catch (cleanupErr) {
        this.logger.error(
          `CoachBrief generation cleanup also failed for coach=${coachId} date=${briefDate} primary=${describeFailure(err, BRIEF_ERROR_CODES)} cleanup=${describeFailure(cleanupErr, BRIEF_ERROR_CODES)}`,
        );
      }
      throw err;
    }
  }

  // ── The push job's entry point: today's brief in the coach's local
  // timezone, with the AI's words (it waits for them).
  async getOrGenerateTodaysBrief(coachId: string): Promise<CoachBriefResponse> {
    const timezone = await this.resolveCoachTimezone(coachId);
    const briefDate = bucketDateLocal(new Date(), timezone);
    return this.generateBrief(coachId, timezone, briefDate);
  }

  /**
   * GET /coach/brief/today (BRIEF-OPENS, owner #DYN-E119). The app opens the
   * brief by itself when it is there within two seconds, so a coach never
   * waits for the AI. While today's brief is being written, by this request
   * or another one, the answer is today's live numbers with the plain-text
   * narrative, stored nowhere. The next read has the AI's words.
   */
  async todaysBriefAtOnce(coachId: string): Promise<CoachBriefResponse> {
    const timezone = await this.resolveCoachTimezone(coachId);
    const briefDate = bucketDateLocal(new Date(), timezone);
    const claim: { write?: () => Promise<CoachBriefResponse> } = {};
    const later = (write: () => Promise<CoachBriefResponse>) => void (claim.write = write);
    const brief = await this.generateBrief(coachId, timezone, briefDate, { later });
    if (brief.status !== 'generating') return brief;
    try {
      const summary = await this.liveSummary(coachId, timezone, briefDate);
      const generated_at = new Date().toISOString();
      return {
        ...brief,
        status: 'generated',
        brief_mode: summary.brief_mode,
        generated_at,
        summary,
      };
    } finally {
      // The coach's answer first: the two read the same tables. A writing that fails marks the row as failed.
      void claim.write?.().catch((err: unknown) => {
        const why = describeFailure(err, BRIEF_ERROR_CODES);
        this.logger.warn(`CoachBrief words did not follow the answer for coach=${coachId}: ${why}`);
      });
    }
  }

  /**
   * Audit P0-5 — mark a brief as read.
   *
   * Sets `read_at = now()` exactly once. Subsequent calls for the same
   * (coachId, briefId) are no-ops (the WHERE refuses to update once
   * read_at is non-null). Tenant scope: we require `coach_id = coachId`
   * so a coach can never mark another coach's brief read — important
   * because dormancy attribution relies on the per-coach read count.
   *
   * Returns `{ already_read: true }` when the brief was previously read
   * so the mobile client can avoid an extra round-trip on idempotent
   * retries.
   *
   * Wired into:
   *   - `POST /coach/brief/:id/read` (the dedicated endpoint)
   *   - Dormancy guard (`DormancyGuardService.shouldSkipCoach`) reads
   *     this column to decide cost-protection skips.
   */
  async markBriefRead(
    coachId: string,
    briefId: string,
  ): Promise<{ id: string; read_at: string; already_read: boolean }> {
    const now = new Date();
    // Atomic conditional UPDATE — only write if (a) the brief belongs
    // to this coach, AND (b) read_at is currently null. result.count
    // tells us which branch we landed in.
    const result = await this.prisma.coachBrief.updateMany({
      where: { id: briefId, coach_id: coachId, read_at: null },
      data: { read_at: now },
    });
    if (result.count > 0) {
      return { id: briefId, read_at: now.toISOString(), already_read: false };
    }
    // Either the brief doesn't belong to this coach, doesn't exist, or
    // is already read. Read it back to disambiguate.
    const existing = await this.prisma.coachBrief.findFirst({
      where: { id: briefId, coach_id: coachId },
      select: { id: true, read_at: true },
    });
    if (!existing) {
      // Throw a 404-ish — let the caller decide on the HTTP shape.
      // We use NotFoundException at the controller layer to keep the
      // service framework-agnostic.
      throw new BriefNotFoundError(briefId);
    }
    return {
      id: existing.id,
      // existing.read_at is guaranteed non-null here (count was 0 above
      // and the brief exists for this coach → it was already read).
      read_at: (existing.read_at ?? now).toISOString(),
      already_read: true,
    };
  }

  // ── History list. 30-day window, paginated.
  async getBriefHistory(
    coachId: string,
    page: number,
    limit: number,
  ): Promise<{
    items: CoachBriefResponse[];
    total: number;
    page: number;
    limit: number;
  }> {
    const timezone = await this.resolveCoachTimezone(coachId);
    const now = new Date();
    const thirtyDaysAgo = new Date(now.getTime() - 30 * 24 * 60 * 60 * 1000);
    const cutoff = bucketDateLocal(thirtyDaysAgo, timezone);
    const today = bucketDateLocal(now, timezone);

    // A5-P2-2 — include 'failed' rows so a Claude-outage day stays
    // visible to the coach (mobile renders the deterministic-fallback
    // narrative for failed rows). 'generating' and 'pending' rows are
    // excluded because they have no displayable summary yet — they
    // belong on the today/regenerate surface, not the history list.
    // The upper bound `lte: today` blocks accidentally-staged future
    // briefs from leaking into the coach-visible feed.
    const where: Prisma.CoachBriefWhereInput = {
      coach_id: coachId,
      status: { in: ['generated', 'failed'] },
      brief_date: { gte: cutoff, lte: today },
    };

    const [total, found] = await Promise.all([
      this.prisma.coachBrief.count({ where }),
      this.prisma.coachBrief.findMany({
        where,
        orderBy: { brief_date: 'desc' },
        skip: (page - 1) * limit,
        take: limit,
      }),
    ]);
    // FR-1195R3 (LS-1195R3 B1, ruling R10): today's row is written again here
    // too when a renewal entered or left the hold since; earlier days as written.
    const rows = await Promise.all(
      found.map(async (r) =>
        r.status === 'generated' && (await this.holdChangedSince(coachId, timezone, r))
          ? this.rewrittenToday(coachId, timezone, r)
          : r,
      ),
    );

    // B-872-SOL-130-1: a brief stored before a client turned off a Coach
    // sharing switch keeps its day and status in history, not its content.
    // B-939-1: so does a brief built from a client who has since moved away.
    // FR-1141R4 (Sol B1): and one written before a block, until it is lifted.
    const withdrawnAt = await this.lastSharingWithdrawal(coachId);
    const builtFromMoved = await this.briefsWithMovedClients(coachId, rows);
    const beforeBlock = await this.briefsBeforeBlock(coachId, rows);
    const withheld = (r: { id: string; generated_at: Date | null }) =>
      writtenBefore(r, withdrawnAt) || builtFromMoved.has(r.id) || beforeBlock.has(r.id);
    // Only a brief that is shown gets the thread check, so the old coach's
    // request never reads a moved client's messages.
    const shown = await this.ownThreadPreviews(
      coachId,
      rows.filter((r) => !withheld(r)),
    );
    return {
      items: rows.map((r) => {
        const out = this.toResponse({ ...r, action_items: shown(r.action_items) });
        return withheld(r) ? { ...out, summary: null } : out;
      }),
      total,
      page,
      limit,
    };
  }

  /** FR-1195R3: today's brief written again (force), read back as stored. */
  private async rewrittenToday(
    coachId: string,
    timezone: string,
    row: CoachBrief,
  ): Promise<CoachBrief> {
    await this.generateBrief(coachId, timezone, row.brief_date, { force: true });
    const key = { coach_id: coachId, brief_date: row.brief_date };
    return (
      (await this.prisma.coachBrief.findUnique({ where: { CoachBrief_coach_date_key: key } })) ??
      row
    );
  }

  /**
   * B-872-SOL-130-1 — when a client of this coach last turned off a Coach
   * sharing switch. A brief stored before then may hold a log that client has
   * since hidden. Null when nobody has, for the owner account (it reads every
   * log), and in hand-built unit tests without ConsentService.
   */
  private async lastSharingWithdrawal(coachId: string): Promise<Date | null> {
    if (!this.consent) return null;
    const coach = await this.prisma.user.findUnique({
      where: { id: coachId },
      select: { role: true },
    });
    if (coach?.role === 'owner') return null;
    const row = await this.prisma.clientCoachConsent.findFirst({
      where: {
        coach_id: coachId,
        scope: { in: [...BRIEF_SHARING_SCOPES] },
        revoked_at: { not: null },
      },
      orderBy: { revoked_at: 'desc' },
      select: { revoked_at: true },
    });
    return row?.revoked_at ?? null;
  }

  /**
   * FR-1195R2 (LS-1195R2 B3, ruling R10): true when today's stored brief holds
   * another count of renewals waiting on the coach's account (PF-W9) than now,
   * counted the way the brief counts it (a head coach's by the clients it was
   * built from). Briefs of earlier days stay as written.
   */
  private async holdChangedSince(
    coachId: string,
    timezone: string,
    brief: CoachBrief,
  ): Promise<boolean> {
    if (brief.brief_date !== bucketDateLocal(new Date(), timezone)) return false;
    const ctx = brief.brief_context;
    const saved: Prisma.JsonObject =
      ctx && typeof ctx === 'object' && !Array.isArray(ctx) ? ctx : {};
    const stored = Number(saved.coach_account_waiting ?? 0);
    let scope = Prisma.sql`cp."coach_user_id" = ${coachId}`;
    if (brief.brief_mode === 'head_coach') {
      const list = saved[BRIEF_SCOPE_KEY];
      const ids = Array.isArray(list)
        ? list.filter((id): id is string => typeof id === 'string')
        : [];
      if (ids.length === 0) return stored !== 0;
      const subs = await this.prisma.teamSubCoachAssignment.findMany({
        where: { head_coach_id: coachId, archived_at: null },
        select: { sub_coach_id: true },
      });
      const sellers = [coachId, ...subs.map((s) => s.sub_coach_id)];
      scope = Prisma.sql`cp."client_user_id" = ANY(${ids}::text[]) AND cp."coach_user_id" = ANY(${sellers}::text[])`;
    }
    const rows = await this.prisma.$queryRaw<DunningBriefRow[]>(dunningBriefSql(scope, coachId));
    return Number(rows[0]?.waiting ?? 0) !== stored;
  }

  /**
   * B-939-1 (owner decision 4: when a client moves, the old coach loses
   * everything at once). The ids of stored briefs built from a client who is
   * no longer this coach's, by the stored scope list behind every count, total
   * and action item. Same current-coach rule as the brief itself: a solo or
   * head coach's client still has this coach; a sub-coach's client is still
   * delegated by a head coach who still has them. A row stored before the
   * scope list cannot show whose data it holds, so it counts as stale.
   * Archiving is the coach's own choice, not a move, so it is not checked.
   */
  private async briefsWithMovedClients(
    coachId: string,
    rows: ReadonlyArray<{
      id: string;
      brief_mode: string | null;
      brief_context: Prisma.JsonValue | null;
      generated_at: Date | null;
    }>,
  ): Promise<Set<string>> {
    const builtFrom = new Map<string, { delegated: boolean; ids: string[] }>();
    const stale = new Set<string>();
    for (const r of rows) {
      const ctx = r.brief_context;
      const scope =
        ctx && typeof ctx === 'object' && !Array.isArray(ctx) ? ctx[BRIEF_SCOPE_KEY] : null;
      if (!Array.isArray(scope)) stale.add(r.id);
      else if (scope.length > 0) {
        const ids = scope.filter((id): id is string => typeof id === 'string');
        builtFrom.set(r.id, { delegated: r.brief_mode === 'sub_coach', ids });
      }
    }
    for (const delegated of [false, true]) {
      const ofMode = Array.from(builtFrom).filter(([, n]) => n.delegated === delegated);
      if (ofMode.length === 0) continue;
      const ids = Array.from(new Set(ofMode.flatMap(([, n]) => n.ids)));
      let current: Array<{ id: string }>;
      if (delegated) {
        const open = await this.prisma.subCoachAssignment.findMany({
          where: { sub_coach_id: coachId, unassigned_at: null, client_id: { in: ids } },
          select: { client_id: true, head_coach_id: true },
        });
        current =
          open.length === 0
            ? []
            : await this.prisma.user.findMany({
                where: { OR: open.map((a) => ({ id: a.client_id, coach_id: a.head_coach_id })) },
                select: { id: true },
              });
      } else {
        current = await this.prisma.user.findMany({
          where: { id: { in: ids }, coach_id: coachId },
          select: { id: true },
        });
      }
      const stillTheirs = new Set(current.map((u) => u.id));
      for (const [briefId, n] of ofMode) {
        if (n.ids.some((id) => !stillTheirs.has(id))) stale.add(briefId);
      }
    }
    return stale;
  }

  /**
   * FR-1141 (Sol B3), FR-1141R4 (Sol B1): the ids of stored briefs written
   * before a block, either way, between this coach and one of the clients
   * they were built from: their counts and narrative may still hold that
   * chat. Such a brief is not shown while the block stands and is never
   * written again for it, so lifting the block shows it again, today and in
   * history. A brief without a scope list is B-939-1's (written again).
   */
  private async briefsBeforeBlock(
    coachId: string,
    rows: ReadonlyArray<{
      id: string;
      brief_context: Prisma.JsonValue | null;
      generated_at: Date | null;
    }>,
  ): Promise<Set<string>> {
    const builtFrom = new Map<string, string[]>();
    for (const r of rows) {
      const ctx = r.brief_context;
      const scope =
        ctx && typeof ctx === 'object' && !Array.isArray(ctx) ? ctx[BRIEF_SCOPE_KEY] : null;
      if (Array.isArray(scope))
        builtFrom.set(
          r.id,
          scope.filter((id): id is string => typeof id === 'string'),
        );
    }
    const scoped = Array.from(new Set(Array.from(builtFrom.values()).flat()));
    if (scoped.length === 0) return new Set();
    const blocks = await this.prisma.userBlock.findMany({
      where: {
        OR: [
          { blocker_id: coachId, blocked_id: { in: scoped } },
          { blocked_id: coachId, blocker_id: { in: scoped } },
        ],
      },
      select: { blocker_id: true, blocked_id: true, created_at: true },
    });
    const since = new Map(
      blocks.map((b) => [b.blocker_id === coachId ? b.blocked_id : b.blocker_id, b.created_at]),
    );
    return new Set(
      rows
        .filter((r) => builtFrom.get(r.id)?.some((id) => writtenBefore(r, since.get(id) ?? null)))
        .map((r) => r.id),
    );
  }

  /**
   * FR-1141R4 (Sol B1): today's answer while a block covers the saved brief.
   * Built now from live data, which leaves the closed chat out, with the
   * plain-text narrative (no AI call), and written nowhere: the saved brief
   * stays as it is and comes back when the block is lifted. It keeps the
   * saved brief's id, day and time, so marking it read still works.
   * FX-1141-R75: the live parts are typed already, so they go into the
   * summary as they are (no JSON round trip, no cast); none of the saved
   * row's JSON is read for it.
   */
  private async blockSafeBrief(
    coachId: string,
    timezone: string,
    briefDate: string,
    saved: CoachBrief,
  ): Promise<CoachBriefResponse> {
    const summary = await this.liveSummary(coachId, timezone, briefDate);
    const out = this.toResponse({
      ...saved,
      narrative: null,
      brief_context: null,
      action_items: null,
      brief_mode: summary.brief_mode,
    });
    return { ...out, summary: out.status === 'generated' ? summary : null };
  }

  /** Today's live numbers and rows with the plain-text narrative: no AI call, nothing stored. */
  private async liveSummary(
    coachId: string,
    timezone: string,
    briefDate: string,
  ): Promise<BriefSummary> {
    const { briefMode, context, actionItems } = await this.buildBriefParts(
      coachId,
      timezone,
      briefDate,
      false,
    );
    return {
      date: briefDate,
      brief_mode: briefMode,
      narrative: buildFallbackNarrative(context),
      brief_context: context,
      action_items: actionItems,
      generated_by: 'fallback',
    };
  }

  /**
   * The parts of today's brief, built from live data: mode, context, action
   * items, the clients in scope and (when `ai`) what the AI may see. Both
   * the generating path and the block-safe read (FR-1141R4) use it.
   */
  private async buildBriefParts(
    coachId: string,
    timezone: string,
    briefDate: string,
    ai: boolean,
  ): Promise<{
    briefMode: BriefMode;
    context: BriefContext | BriefContextHeadCoach;
    actionItems: ActionItem[] | HeadCoachActionItem[];
    aiInput: BriefAiInput | null;
    scopeClientIds: string[];
  }> {
    const briefMode = await this.detectBriefMode(coachId);

    let context: BriefContext | BriefContextHeadCoach;
    let actionItems: ActionItem[] | HeadCoachActionItem[];
    // R2b — what the AI may see (null = deterministic narrative only).
    let aiInput: BriefAiInput | null;
    let scopeClientIds: string[];

    if (briefMode === 'head_coach') {
      // P1-3: head-coach is business-only. No client scope queries,
      // no per-client action items, no client_id in the response.
      const headRes = await this.aggregateHeadCoachContext(coachId, timezone, briefDate);
      context = headRes.context;
      actionItems = headRes.actionItems;
      scopeClientIds = headRes.scopeClientIds;
      // Business metrics only (headcounts, money totals): no client
      // identifier and no health / activity field, pinned by the spec.
      aiInput = { ctx: context, subject: noClientDataSubject('coach_business_metrics', coachId) };
    } else {
      const clientIds = await this.resolveClientScope(coachId, briefMode);
      scopeClientIds = clientIds;
      const agg = await this.aggregateSoloContext(
        coachId,
        clientIds,
        timezone,
        briefDate,
        briefMode,
      );
      if (briefMode === 'sub_coach') {
        agg.context.brief_mode = 'sub_coach';
      }
      context = agg.context;
      actionItems = buildActionItems(agg);
      aiInput = ai
        ? await this.buildSoloAiInput(
            coachId,
            clientIds,
            agg.context,
            timezone,
            briefDate,
            briefMode,
          )
        : null;
    }
    return { briefMode, context, actionItems, aiInput, scopeClientIds };
  }

  /**
   * BRIEF4B (owner 4b): a stored brief shows an unread-message preview only
   * while that text is in the client's thread with this coach; any other
   * preview is left out and the rest of the brief stays. A brief stored before
   * briefs recorded their clients never gets here: B-939-1 writes it again
   * today and shows only its day and status in history.
   */
  private async ownThreadPreviews(
    coachId: string,
    rows: Array<{ brief_mode: string | null; action_items: Prisma.JsonValue | null }>,
  ): Promise<(items: Prisma.JsonValue | null) => Prisma.JsonValue | null> {
    const asked = rows.flatMap((r) => {
      const items: Prisma.JsonValue[] = Array.isArray(r.action_items) ? r.action_items : [];
      return items.flatMap((i) => {
        const m = messageItem(i);
        return m ? [{ ...m, mode: r.brief_mode }] : [];
      });
    });
    if (asked.length === 0) return (items) => items;
    const found = await this.prisma.coachMessage.findMany({
      where: {
        NOT: { sender_id: coachId },
        // COUNT-DELETED-BE: a deleted voice note has a null body like a live
        // one, so only deleted_at drops its "(voice message)" row (count rule);
        // a row whose author is now in a block with this coach either way is
        // not found either, so its stored words drop (LS-1197 B1).
        ...countedMessagesFor(coachId),
        OR: asked.map((m) => ({
          client_id: m.client_id,
          AND: [
            ownThreads(coachId, m.mode),
            {
              OR: [
                ...(m.detail
                  ? [{ body: { startsWith: m.detail.replace(/[\\%_]/g, '\\$&') } }]
                  : []),
                ...(!m.detail || m.detail === VOICE_PREVIEW ? [{ body: null }] : []),
              ],
            },
          ],
        })),
      },
      select: { client_id: true, body: true, card: { select: { id: true } } },
    });
    // The same text the item's detail was cut from (aggregateSoloContext, buildActionItems).
    const inThread = new Set(found.map((m) => `${m.client_id}\n${briefPreview(m).slice(0, 80)}`));
    // FX-1141 (Opus B2): a stored brief drops the row of a chat now in a block (count rule).
    const counted = new Set(
      await countedClients(
        this.prisma,
        coachId,
        asked.map((m) => m.client_id),
      ),
    );
    return (items) =>
      Array.isArray(items)
        ? items.filter((i) => {
            const m = messageItem(i);
            return !m || (counted.has(m.client_id) && inThread.has(`${m.client_id}\n${m.detail}`));
          })
        : items;
  }

  // ── Force regenerate (POST /regenerate, throttled at the controller).
  async regenerateTodaysBrief(coachId: string): Promise<CoachBriefResponse> {
    const timezone = await this.resolveCoachTimezone(coachId);
    const briefDate = bucketDateLocal(new Date(), timezone);
    return this.generateBrief(coachId, timezone, briefDate, { force: true });
  }

  // ── GDPR Art.17 TTL prune — deletes CoachBrief rows older than
  // retentionDays. Client PII (first names, metrics) embedded in
  // brief_context JSON ages out within this window without needing a
  // client_id FK on the table. Called daily by CoachBriefScheduler at
  // 03:15 UTC (off-peak, well after the 05:00 push generation window).
  // Wrapped in $transaction for safety; counts are logged at LOG level
  // so operators can confirm rows are being pruned.
  async pruneStaleBriefs(retentionDays = 7): Promise<number> {
    const cutoffDate = new Date();
    cutoffDate.setUTCDate(cutoffDate.getUTCDate() - retentionDays);
    // brief_date is stored as a 'YYYY-MM-DD' string (Prisma String, Postgres
    // DATE).  Comparing as ISO date string works because lexicographic order
    // equals chronological order for that format.
    const cutoffStr = cutoffDate.toISOString().slice(0, 10);

    const [result] = await this.prisma.$transaction([
      this.prisma.coachBrief.deleteMany({
        where: { brief_date: { lt: cutoffStr } },
      }),
    ]);

    this.logger.log(
      `CoachBrief TTL prune: deleted ${result.count} rows older than ${cutoffStr} (retentionDays=${retentionDays})`,
    );
    return result.count;
  }

  // ── Map Prisma row → HTTP response shape.
  private toResponse(row: {
    id: string;
    coach_id: string;
    brief_date: string;
    status: string;
    generated_at: Date | null;
    narrative: string | null;
    brief_context: Prisma.JsonValue | null;
    action_items: Prisma.JsonValue | null;
    generated_by: string | null;
    brief_mode: string | null;
    created_at: Date;
  }): CoachBriefResponse {
    // A5-P1-6 — surface 'generating' explicitly so mobile can
    // distinguish "claimed and in-flight" from "not started yet"
    // and choose the poll interval accordingly. Only the unknown
    // / legacy values fall back to 'pending'.
    const status: BriefStatus =
      row.status === 'generated' || row.status === 'generating' || row.status === 'failed'
        ? (row.status as BriefStatus)
        : 'pending';
    const briefMode =
      row.brief_mode === 'solo_coach' ||
      row.brief_mode === 'head_coach' ||
      row.brief_mode === 'sub_coach'
        ? row.brief_mode
        : null;

    let summary: BriefSummary | null = null;
    if (
      status === 'generated' &&
      row.narrative &&
      row.brief_context &&
      row.action_items &&
      briefMode
    ) {
      const generatedBy = row.generated_by === 'ai' ? 'ai' : 'fallback';
      const { [BRIEF_SCOPE_KEY]: _scope, ...publicContext } =
        row.brief_context as Prisma.JsonObject;
      summary = {
        date: row.brief_date,
        brief_mode: briefMode,
        narrative: row.narrative,
        brief_context: publicContext as unknown as BriefContext | BriefContextHeadCoach,
        // Head-coach action items are HeadCoachActionItem[] (no
        // client_id / client_name); solo + sub-coach use ActionItem[].
        // The union in BriefSummary covers both shapes.
        action_items:
          briefMode === 'head_coach'
            ? (row.action_items as unknown as HeadCoachActionItem[])
            : (row.action_items as unknown as ActionItem[]),
        generated_by: generatedBy,
      };
    }

    return {
      id: row.id,
      coach_id: row.coach_id,
      brief_date: row.brief_date,
      status,
      brief_mode: briefMode,
      generated_at: row.generated_at ? row.generated_at.toISOString() : null,
      summary,
      created_at: row.created_at.toISOString(),
    };
  }
}

// ─── Small helpers ──────────────────────────────────────────────────────

/**
 * Owner 4b: the coach's own chat threads, the ones MessagingService opens. A
 * sub-coach's live under a head coach who hands them clients (P1-5). A moved
 * client's thread with a former coach is never one of them.
 */
function ownThreads(coachId: string, briefMode: string | null): Prisma.CoachMessageWhereInput {
  return briefMode === 'sub_coach'
    ? {
        coach: {
          sub_coach_overlay_as_head: { some: { sub_coach_id: coachId, unassigned_at: null } },
        },
      }
    : { coach_id: coachId };
}

const VOICE_PREVIEW = '(voice message)';
/** A waiting message's preview: its text, else none for a card (SHARE-BE), else the voice label. */
function briefPreview(m: { body: string | null; card: { id: string } | null }): string {
  return m.body ?? (m.card ? '' : VOICE_PREVIEW);
}

/** A stored unread-message action item's client and preview, or null for any other item. */
function messageItem(i: Prisma.JsonValue): { client_id: string; detail: string } | null {
  if (!i || typeof i !== 'object' || Array.isArray(i) || i.type !== 'message_unread') return null;
  const { client_id, detail } = i;
  return typeof client_id === 'string' && typeof detail === 'string' ? { client_id, detail } : null;
}

/** B-872-SOL-130-1: true when a stored brief was written before `withdrawnAt`. */
function writtenBefore(row: { generated_at: Date | null }, withdrawnAt: Date | null): boolean {
  return withdrawnAt !== null && (row.generated_at === null || row.generated_at < withdrawnAt);
}

// P1-8: timezone-aware day boundaries. The previous implementation only
// pulled the hour from Intl.DateTimeFormat, which silently truncated
// half-hour and quarter-hour offsets (Asia/Kolkata UTC+5:30,
// Asia/Kathmandu UTC+5:45, Australia/Adelaide UTC+9:30, etc.) AND
// assumed every local day is exactly 24 hours, which is false on DST
// transitions (US spring-forward is 23h, fall-back is 25h).
//
// We now solve the boundary problem analytically: given a target
// (briefDate, timeZone) and a candidate UTC instant, compute the actual
// UTC↔local offset at that instant by reading FULL Intl parts
// (year/month/day/hour/minute/second), then snap the candidate so its
// local rendering equals briefDate 00:00:00 (or 23:59:59.999).
//
// This is exported so timezone behaviour can be unit-tested without
// touching the service.
export function startOfDayInTz(briefDate: string, timeZone: string): Date {
  const [y, m, d] = briefDate.split('-').map(Number);
  return zonedWallClockToUtc(
    { year: y, month: m, day: d, hour: 0, minute: 0, second: 0, ms: 0 },
    timeZone,
  );
}

export function endOfDayInTz(briefDate: string, timeZone: string): Date {
  const [y, m, d] = briefDate.split('-').map(Number);
  return zonedWallClockToUtc(
    {
      year: y,
      month: m,
      day: d,
      hour: 23,
      minute: 59,
      second: 59,
      ms: 999,
    },
    timeZone,
  );
}

interface WallClock {
  year: number;
  month: number; // 1–12
  day: number;
  hour: number;
  minute: number;
  second: number;
  ms: number;
}

// Convert a (year, month, day, hh:mm:ss.ms) wall-clock value in the
// given IANA timezone into the corresponding UTC instant.
//
// Algorithm: estimate the offset by treating the wall-clock as UTC,
// then iterate up to 3 times — each iteration reads the offset at the
// candidate UTC instant and shifts by the difference between observed
// wall-clock and target wall-clock. Three iterations is the upper
// bound under standard DST rules (offset shifts are at most 2 hours
// from a single move), and we tolerate up to ±1 ms of residual error.
function zonedWallClockToUtc(wc: WallClock, timeZone: string): Date {
  // Initial guess — treat the wall-clock as UTC. This is wrong by the
  // tz offset, but the iteration converges in 1–2 steps.
  let guess = Date.UTC(wc.year, wc.month - 1, wc.day, wc.hour, wc.minute, wc.second, wc.ms);
  const targetMillisInDay = ((wc.hour * 60 + wc.minute) * 60 + wc.second) * 1000 + wc.ms;
  const targetDateNum = wc.year * 10000 + wc.month * 100 + wc.day;

  for (let i = 0; i < 4; i++) {
    const observed = readWallClockInTz(new Date(guess), timeZone);
    const observedDateNum = observed.year * 10000 + observed.month * 100 + observed.day;
    const observedMillisInDay =
      ((observed.hour * 60 + observed.minute) * 60 + observed.second) * 1000 + observed.ms;

    // Diff in calendar days × 86_400_000 ms + diff in time-of-day ms.
    // We approximate the day diff using Date.UTC of midnight in each
    // calendar position, which is exact (no DST inside UTC).
    const targetMidnightUtc = Date.UTC(wc.year, wc.month - 1, wc.day);
    const observedMidnightUtc = Date.UTC(observed.year, observed.month - 1, observed.day);
    const dayDeltaMs = targetMidnightUtc - observedMidnightUtc;
    const tofDeltaMs = targetMillisInDay - observedMillisInDay;
    const totalDelta = dayDeltaMs + tofDeltaMs;

    if (totalDelta === 0 && observedDateNum === targetDateNum) {
      return new Date(guess);
    }
    guess += totalDelta;
  }
  return new Date(guess);
}

// Read the formatted local wall-clock of a UTC instant in the given
// IANA timezone, with full minute/second precision.
function readWallClockInTz(d: Date, timeZone: string): WallClock {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  }).formatToParts(d);
  const pick = (t: string) => parseInt(parts.find((p) => p.type === t)?.value ?? '0', 10);
  let hour = pick('hour');
  // Intl emits '24' for midnight on some engines; normalise.
  if (hour === 24) hour = 0;
  return {
    year: pick('year'),
    month: pick('month'),
    day: pick('day'),
    hour,
    minute: pick('minute'),
    second: pick('second'),
    ms: d.getUTCMilliseconds(),
  };
}
