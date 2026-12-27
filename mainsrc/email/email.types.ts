// Canonical email template keys. Each maps to a Handlebars template under
// src/email/templates/<key>.hbs and a sender helper on EmailService. Keep
// these strings stable — they appear in EmailSendLog rows and in audit
// metadata, so renaming requires a backfill.
export const EmailTemplateKey = {
  // NUDGE-V1 — behavioral re-engagement (one template per trigger).
  // Tone: calm, premium, lifestyle. Never guilt. One CTA, one unsubscribe link.
  // Placed at top of the record to avoid textual-merge collision with
  // PR #281 (dunning-v1) which appends after DUNNING_FINAL. Both blocks
  // are independent hunks; merge order is irrelevant.
  NUDGE_MISSED_CHECKIN: 'nudge-missed-checkin',
  NUDGE_STREAK_BROKEN: 'nudge-streak-broken',
  NUDGE_ONBOARDING_ABANDONED: 'nudge-onboarding-abandoned',
  NUDGE_INACTIVE: 'nudge-inactive',
  // ─── existing template keys below; append new keys above the legacy block ───
  COACH_INVITES_CLIENT: 'coach-invites-client',
  PAYMENT_REMINDER: 'payment-reminder',
  PAYMENT_FAILED: 'payment-failed',
  COACH_ONBOARDING_WELCOME: 'coach-onboarding-welcome',
  CLIENT_ONBOARDING_WELCOME: 'client-onboarding-welcome',
  WEEKLY_DIGEST: 'weekly-digest',
  PAYMENT_RECEIPT: 'payment-receipt',
  DUNNING_FINAL: 'dunning-final',
  // DUNNING-V1 — cadence templates. Append-only; do not reorder above.
  PAYMENT_REMINDER_SOFT: 'payment-reminder-soft',
  PAYMENT_REMINDER_URGENT: 'payment-reminder-urgent',
  PAYMENT_FINAL_NOTICE: 'payment-final-notice',
  PAYMENT_RECOVERED: 'payment-recovered',
  // B-TRIALS (OR-113-2) — free trial ends in three days (date + amount).
  TRIAL_ENDING: 'trial-ending',
  // S-FEE round 5 (OR-111-1) — refund / chargeback payout notice to a coach.
  COACH_PAYOUT_ADJUSTMENT: 'coach-payout-adjustment',
  // S-DUNNING-R2 — Smart Dunning v2 notices. The body is Roman's rendered
  // copy (`roman_body`); the button opens the native in-app card update via
  // the https universal link (`update_card_url`). Append-only.
  DUNNING_V2_CLIENT: 'dunning-v2-client',
  DUNNING_V2_COACH: 'dunning-v2-coach',
  // B-REPORTALERT-125 — a new user report (DM or community) to the support
  // inbox: ids, kind, reason label and time only. Append-only.
  REPORT_ALERT: 'report-alert',
  // GUEST-ELIGIBILITY (owner #170-2) — the 6-digit code an existing TGP
  // email gets before it may pay on the web purchase page. Append-only.
  BUYER_EMAIL_CODE: 'buyer-email-code',
  // MONEY-EMAIL-BE (owner #203-E125) — the daily money check's result, counts only, to OWNER_ALERT_EMAIL. Append-only.
  MONEY_CHECK_DAILY: 'money-check-daily',
  // DISPUTE-WON-ALERT-BE (owner #ALM-E179): a dispute was won. Coach, amount, day and what is left to do, to OWNER_ALERT_EMAIL. Append-only.
  DISPUTE_WON: 'dispute-won',
  // MONEY-EMAILS-BE: the link back to a checkout that was not finished.
  CHECKOUT_UNFINISHED: 'checkout-unfinished',
} as const;
export type EmailTemplateKey = (typeof EmailTemplateKey)[keyof typeof EmailTemplateKey];

// Send-status terminology used in EmailSendLog and the SendEmailResult.
//   sent     — provider accepted the payload
//   skipped  — idempotency hit (same idempotency_key already sent)
//   failed   — provider error or invalid input; logged but surfaced to caller
//   logged   — EMAIL_TRANSPORT=log (dev mode) — payload printed, not sent
export type EmailSendStatus = 'sent' | 'skipped' | 'failed' | 'logged';

export interface SendEmailInput {
  to: string;
  template: EmailTemplateKey;
  data: Record<string, unknown>;
  // Stable opaque key used to deduplicate sends. Required: callers must
  // pick a deterministic value (e.g. `invite:<invite_code_id>`) so that a
  // retry never produces a duplicate email. See EmailSendLog model.
  idempotencyKey: string;
  // Optional override for the From: address. Defaults to EMAIL_FROM_ADDRESS.
  from?: string;
  // Optional reply-to header; falls back to provider default if unset.
  replyTo?: string;
  // MONEY-MAIL-128 — payment/dunning templates only: the client's coach. Replies
  // go to that coach's email; unset or no address means the support address.
  replyToCoachUserId?: string | null;
  // Optional cancellation: checked before the send-log row, again right before the transport,
  // and passed to the provider request. An abort before the transport returns notStarted.
  signal?: AbortSignal;
  // B-672-4 (trials) — stable across retries of one message: sent to the
  // provider (Resend Idempotency-Key, 24 h) with a hash of the rendered
  // content, so the same message is not delivered twice.
  providerIdempotencyKey?: string;
  // NUDGE-LINKS-BE: extra message headers (List-Unsubscribe) for the provider.
  headers?: Record<string, string>;
}

export interface SendEmailResult {
  status: EmailSendStatus;
  // Provider-side id (Resend message id) when status==='sent'. Null on
  // 'skipped' or 'logged'. Useful for support traces.
  providerMessageId: string | null;
  // Mirrored from input.idempotencyKey for caller convenience.
  idempotencyKey: string;
  // Diagnostic on 'failed': server-owned parts only, e.g.
  // `provider=resend status=422 code=validation_error` or
  // `render: error=Error` (B-700-1: never the provider body or an exception
  // message, which can hold an address or a name). Safe to surface up to
  // the operator.
  error?: string;
  // True when input.signal aborted before the provider was called: nothing was sent.
  notStarted?: boolean;
}
