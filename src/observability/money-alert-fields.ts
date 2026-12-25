import type { ErrorEvent } from '@sentry/node';

// MONEY-ALERTS-BE: what a money alert may carry to Sentry beside its text and code, so a person can
// act on it: our own row ids, a few words written here, and its fingerprint (one issue per case).
//
// Every key and every word is on a list below. An id passes only as a whole row id, anything else
// only when it is one of the words. The rest is dropped: a name, an address, an amount, a link, a
// secret or free text can never be on a list. An alert that needs a new key or word adds it here;
// test/money-alerts-be.spec.ts goes red for a fingerprint that is missing.

/** The page for the six money alerts. */
export const MONEY_ALERTS_RUNBOOK = 'docs/runbooks/money-alerts.md';

const ROW_ID = /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i;

/** Keys that hold the id of one of our own rows. */
const ID_KEYS: ReadonlySet<string> = new Set([
  'purchase_id',
  'paid_twice_id',
  'charge_refund_id',
  'charge_dispute_id',
  'connect_transfer_id',
  'web_checkout_id',
]);

/** refundTransferSweepErrorClass (refund-transfer-reversal.scheduler.ts). */
const SWEEP_ERROR_CLASSES = ['ledger_write_conflict', 'stripe', 'database', 'unknown'];

/** Keys that hold a word, each with every word it may hold. */
const WORD_KEYS: ReadonlyMap<string, readonly string[]> = new Map([
  ['paid_twice_kind', ['purchase', 'web_checkout']],
  ['error_class', SWEEP_ERROR_CLASSES],
  ['stopped_at', ['login_service', 'coach_account', 'database', 'stripe', 'unknown']],
  ['runbook', [MONEY_ALERTS_RUNBOOK, 'docs/runbooks/refund-transfer-reversal-review.md']],
]);

const FINGERPRINT_WORDS: ReadonlySet<string> = new Set([
  'one-time-paid-twice',
  'refund-transfer-reversal-review',
  'dispute-transfer-reversal-stuck',
  'transfer-reversal-unattributed',
  'refund-transfer-reversal-sweep-failed',
  'web-paid-no-account',
  ...SWEEP_ERROR_CLASSES,
]);

const isRowId = (value: unknown): boolean => typeof value === 'string' && ROW_ID.test(value);

function mayLeave([key, value]: [string, unknown]): boolean {
  if (ID_KEYS.has(key)) return isRowId(value);
  return typeof value === 'string' && (WORD_KEYS.get(key)?.includes(value) ?? false);
}

/** The fingerprint and extras of an event that may leave the server; nothing for any other event. */
export function moneyAlertFields(event: ErrorEvent): Pick<ErrorEvent, 'fingerprint' | 'extra'> {
  const extra = Object.entries(event.extra ?? {}).filter(mayLeave);
  const fingerprint = event.fingerprint ?? [];
  const known = fingerprint.every((part) => FINGERPRINT_WORDS.has(part) || isRowId(part));
  return {
    ...(fingerprint.length > 0 && known ? { fingerprint } : {}),
    ...(extra.length > 0 ? { extra: Object.fromEntries(extra) } : {}),
  };
}
