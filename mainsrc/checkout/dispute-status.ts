// INQUIRY-CLOSED-BE: the one list of what each Stripe dispute status means for a sale, shared by
// the dispute handler, dunning v2 and the page after a web purchase. A bank inquiry is a question
// before a dispute: it is the same Stripe object, its statuses start with `warning_`, and it moves
// no money (docs.stripe.com/disputes/how-disputes-work).

/** Closed, and the money stays with the coach: the sale goes on. */
export const DISPUTE_KEEPS_SALE: ReadonlySet<string> = new Set([
  'won',
  'warning_closed',
  'prevented',
]);

/**
 * Closed, and the money went back to the buyer. Only `lost` ends the sale here; `charge_refunded`
 * (Stripe stopped sending it in 2023) leaves the sale to the refund events.
 */
export const DISPUTE_MONEY_RETURNED: ReadonlySet<string> = new Set(['lost', 'charge_refunded']);

/** Final: a later read never moves it back. */
export const DISPUTE_CLOSED: ReadonlySet<string> = new Set([
  ...DISPUTE_KEEPS_SALE,
  ...DISPUTE_MONEY_RETURNED,
]);

/**
 * How far each known status is along the one way a dispute goes. An inquiry can close and can
 * still become a dispute; a dispute never goes back to being an inquiry. Between two statuses at
 * the same place the newest event wins (Stripe can change `lost` to `won`).
 */
const PLACE: ReadonlyMap<string, number> = new Map([
  ['warning_needs_response', 1],
  ['warning_under_review', 1],
  ['warning_closed', 2],
  ['needs_response', 3],
  ['under_review', 3],
  ['won', 4],
  ['lost', 4],
  ['prevented', 4],
  ['charge_refunded', 4],
]);

export function isKnownDisputeStatus(status: string | null | undefined): status is string {
  return status != null && PLACE.has(status);
}

/** An inquiry, open or closed: no money moved. */
export function isInquiryStatus(status: string | null | undefined): boolean {
  return status != null && (PLACE.get(status) ?? 3) < 3;
}

/**
 * The statuses further along than `status`. A row that holds one of them has already heard more
 * than this event says, so the event is late and changes nothing.
 */
export function disputeStatusesAfter(status: string): string[] {
  const place = PLACE.get(status) ?? 0;
  return [...PLACE].filter(([, at]) => at > place).map(([later]) => later);
}
