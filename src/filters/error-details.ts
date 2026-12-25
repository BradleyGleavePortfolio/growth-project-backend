// B-RECUR-BE (agent 114) — allowlisted error details.
//
// HttpExceptionFilter normally sends only the fixed envelope (statusCode,
// code, message, error, timestamp, path, request_id). A few coded 4xx answers
// carry facts the app needs to show the next step without another round
// trip (the current price after PACKAGE_PRICE_CHANGED, the plan that already
// exists after SUBSCRIPTION_ALREADY_ACTIVE). Those facts pass through ONLY
// when the exception's own `code` is listed here, ONLY for the listed field
// names, and ONLY when each value has the listed shape. Anything else on the
// exception body (Stripe codes, ids, internals) is dropped exactly as before.
// Envelope keys can never be overridden by a detail.

import { MAX_QUESTION_ID } from '../check-ins/check-in-questions';
import {
  LOCK_TOKEN_RE,
  type MwbHeadConflictCode,
} from '../workout-builder/workout-builder-autosave.dto';
import { WORKOUT_REFUSALS } from '../workout/workout-refusal';

type DetailCheck = (value: unknown) => boolean;

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/;

const cents: DetailCheck = (v) =>
  typeof v === 'number' && Number.isInteger(v) && v >= 0 && v <= 100_000_000;
const count: DetailCheck = (v) => typeof v === 'number' && Number.isInteger(v) && v >= 1 && v <= 52;
const currency: DetailCheck = (v) => typeof v === 'string' && /^[a-z]{3}$/i.test(v);
const bool: DetailCheck = (v) => typeof v === 'boolean';
const uuid: DetailCheck = (v) => typeof v === 'string' && UUID_RE.test(v);
const isoOrNull: DetailCheck = (v) => v === null || (typeof v === 'string' && ISO_RE.test(v));
const oneOf =
  (...allowed: string[]): DetailCheck =>
  (v) =>
    typeof v === 'string' && allowed.includes(v);
const revisionIndex: DetailCheck = (v) =>
  typeof v === 'number' && Number.isSafeInteger(v) && v >= 0;
const lockToken: DetailCheck = (v) => typeof v === 'string' && LOCK_TOKEN_RE.test(v);

// B-MWB409 — a workout-builder head conflict carries the plan's current head
// index and the fresh optimistic-lock token for it, both already returned to
// the same authorised coach on a 200, so the app rebases without a refetch.
const MWB_HEAD_CONFLICT: Readonly<Record<string, DetailCheck>> = {
  head_revision_index: revisionIndex,
  lock_token: lockToken,
};
const MWB_HEAD_CONFLICT_DETAILS: Readonly<
  Record<MwbHeadConflictCode, Readonly<Record<string, DetailCheck>>>
> = {
  autosave_lock_stale: MWB_HEAD_CONFLICT,
  autosave_conflict_retry: MWB_HEAD_CONFLICT,
  undo_head_moved: MWB_HEAD_CONFLICT,
};

// CRISIS-TEXT-BE (#200-S1 op 1): a refused community text that matched Roman's
// crisis check tells only its own poster, so the phone can show the 911/988 line.
const COMMUNITY_CRISIS_REFUSAL: Readonly<Record<string, DetailCheck>> = {
  crisis_flag: (v) => v === true,
};

// WORKOUT-REFUSAL-CODES-BE (203-P1): a refused workout's plain next step, one key per code, each passing
// only its own sentence (the one copy lives in workout-refusal.ts).
const WORKOUT_REFUSAL_DETAILS: Readonly<Record<string, Readonly<Record<string, DetailCheck>>>> =
  Object.fromEntries(WORKOUT_REFUSALS.map((r) => [r.code, { next_step: oneOf(r.next_step) }]));

// OFFER-TIMES-BE: which of the offered starts a coach's calendar refused, to that coach.
const OFFERED_START: Readonly<Record<string, DetailCheck>> = { start_at: isoOrNull };
// SESSIONS-REPEAT-BE: the starts of a coach's own press that somebody else took, to that coach.
const isoList: DetailCheck = (v) =>
  Array.isArray(v) && v.length <= 52 && v.every((s) => typeof s === 'string' && ISO_RE.test(s));

// CHECKIN-KEPT-BE: which question an answer did not fit, by the id the client's own phone just sent.
const CHECK_IN_ANSWER: Readonly<Record<string, DetailCheck>> = {
  question: (v) => typeof v === 'string' && v.length <= MAX_QUESTION_ID,
};

/** code -> field name -> shape check. Extend only with client-safe facts. */
export const ERROR_DETAIL_ALLOWLIST: Readonly<
  Record<string, Readonly<Record<string, DetailCheck>>>
> = {
  PACKAGE_PRICE_CHANGED: {
    amount_cents: cents,
    one_time_cents: cents,
    first_charge_cents: cents,
    currency,
    interval: oneOf('week', 'month', 'year'),
    interval_count: count,
  },
  CHECK_IN_ANSWER_INVALID: CHECK_IN_ANSWER,
  // B-RECUR-3 (B-654-7) — why the attempt behind this key ended.
  SUBSCRIPTION_ATTEMPT_EXPIRED: {
    reason: oneOf('timed_out', 'terms_changed'),
  },
  SUBSCRIPTION_ALREADY_ACTIVE: {
    purchase_id: uuid,
    cancel_at_period_end: bool,
    current_period_end: isoOrNull,
  },
  PACKAGE_ALREADY_INCLUDED: {
    purchase_id: uuid,
    included_by: oneOf('invite', 'free_claim', 'purchase'),
    access_expires_at: isoOrNull,
  },
  // LOCK-HOLDS-BE: no free package beside a plan whose payment is open; the plan held.
  PLAN_PAYMENT_OPEN: { purchase_id: uuid },
  PACKAGE_COACH_NOT_CONNECTED: {
    reason: oneOf('no_coach', 'other_coach'),
  },
  // Owner 10-09 00:0x — Roman for a client with no coach: the app's next step.
  ROMAN_REQUIRES_COACH: {
    action: oneOf('JOIN_COACH'),
  },
  // ROMANCOUNT — which daily Roman limit was reached and when it resets (local midnight).
  ROMAN_RATE_LIMIT: {
    kind: oneOf('messages', 'files', 'changes'),
    resets_at: isoOrNull,
  },
  'community.content.rejected': COMMUNITY_CRISIS_REFUSAL,
  PHOTO_NOT_ALLOWED: COMMUNITY_CRISIS_REFUSAL,
  CAPTION_NOT_ALLOWED: COMMUNITY_CRISIS_REFUSAL,
  SLOT_TAKEN: { ...OFFERED_START, starts: isoList },
  SLOT_UNAVAILABLE: OFFERED_START,
  SESSION_IN_PAST: OFFERED_START,
  BEYOND_BOOKING_HORIZON: OFFERED_START,
  // PACKAGE-WORDS-BE: the word of the coach's own text that nothing can fill in, as typed.
  MESSAGE_WORD_UNKNOWN: { word: (v) => typeof v === 'string' && /^\{[^{}]+\}$/.test(v) },
  ...MWB_HEAD_CONFLICT_DETAILS,
  ...WORKOUT_REFUSAL_DETAILS,
};

const ENVELOPE_KEYS = new Set([
  'statusCode',
  'code',
  'message',
  'error',
  'timestamp',
  'path',
  'request_id',
]);

/**
 * The allowlisted details of a coded 4xx exception body, or an empty object.
 * Never throws; a value of the wrong shape is dropped, not coerced.
 */
export function pickErrorDetails(
  status: number,
  code: string | undefined,
  body: Record<string, unknown>,
): Record<string, unknown> {
  if (!code || status < 400 || status >= 500) return {};
  const allowed = Object.prototype.hasOwnProperty.call(ERROR_DETAIL_ALLOWLIST, code)
    ? ERROR_DETAIL_ALLOWLIST[code]
    : undefined;
  if (!allowed) return {};
  const out: Record<string, unknown> = {};
  for (const [field, check] of Object.entries(allowed)) {
    if (ENVELOPE_KEYS.has(field)) continue;
    if (!Object.prototype.hasOwnProperty.call(body, field)) continue;
    const value = body[field];
    if (check(value)) out[field] = value;
  }
  return out;
}
