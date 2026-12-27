// PACKAGE-PAY-GUARD-BE (LS-1087-1 C1; #ALM-E130, #ALM-E128 item 23) — a client never starts a
// second payment with a coach while an earlier card result with that coach is still unclear.
//
// The phone's "Check again" lock lives in the screen: "Not now" and a reopen forget it and send new
// keys, so the client could start another package of the same coach (or, on payment-intent, the
// same one-time package again) while the first payment still goes through. So before either in-app
// checkout reserves a new attempt, it reads this client's unfinished attempts with that coach and
// asks Stripe whether each may still charge. While one may, the start answers the existing 503
// PAYMENT_IN_PROGRESS (inProgress(false)): nothing is reserved and nothing is sent to Stripe, and the
// phone shows its own "still being set up" notice on both payment steps. Stripe is read outside any
// lock; under the per-(client, coach) lock the rows are read again, and an attempt that read did not
// clear holds the start too.
import { Logger } from '@nestjs/common';
import type { ClientPurchase, Prisma } from '@prisma/client';
import { inProgress } from './subscription-errors';
import {
  OPEN_ATTEMPT_STATUSES,
  STALE_RESERVATION_MS,
  isResourceMissing,
  type CheckoutState,
} from './subscription-plan';

const logger = new Logger('UnclearAttemptGuard');

/**
 * Attempts created in the last 24 hours are read: Stripe expires an unpaid `incomplete`
 * subscription after 23 hours (OPEN_ATTEMPT_MAX_AGE_MS), and a card result that is still unclear
 * (processing, or paid before the webhook) settles within minutes. An older attempt holds nothing.
 *
 * LS-1320-1 B2: a one-time PaymentIntent never expires, so a same-key replay can hand an older
 * one-time attempt's sheet out again, and it can be paid from then on. Every hand-out writes the
 * attempt's row (the first answer, the replay's new card key), so a one-time attempt written in
 * the last 24 hours is read too. A subscription attempt is not handed out again 23 hours after
 * it was created (its `incomplete` subscription has expired, and a trial attempt that old is
 * retired, FIX998B), so it keeps its creation time.
 */
export const UNCLEAR_ATTEMPT_WINDOW_MS = 24 * 3600 * 1000;

/**
 * LS-1320-2 B1: every such attempt in the window is read, whatever wrote its row last (a hand-out,
 * or a Stripe event that lands late, such as a decline). At most this many are read from Stripe
 * per start; when more are in the window, the start is held with no Stripe read (the existing 503:
 * nothing is charged, and the client tries again later), so no attempt that may still charge is
 * ever left unread. A held start writes nothing, so the count falls as attempts leave the window.
 */
export const UNCLEAR_ATTEMPT_READ_LIMIT = 10;

/** How a checkout reads an earlier attempt from Stripe. */
export interface AttemptReads {
  /** A one-time attempt: its PaymentIntent (retrievePaymentIntent). */
  paymentIntent(id: string): Promise<{ [k: string]: unknown }>;
  /** A subscription attempt: the subscription checkout's own "Check again" read (readCheckoutState). */
  subscription(row: ClientPurchase): Promise<CheckoutState | null>;
}

/** The earlier attempts a start reads, with this request's own key or package left out. */
export interface UnclearAttemptScope {
  clientId: string;
  coachId: string;
  /** This request's own key: an attempt never waits for itself. */
  exceptKey?: string;
  /**
   * subscription-intent: this package's subscription attempts (decide's step 2 reuses its open
   * attempt). A one-time payment of this package is still read (LS-1310-1 B2).
   */
  exceptPackageId?: string;
}

// Cannot charge any more: the card sheet that could pay it is closed. requires_action too: only that
// sheet could finish the card check.
const PI_CANNOT_CHARGE = new Set([
  'requires_payment_method',
  'requires_confirmation',
  'requires_action',
  'canceled',
]);
// readCheckoutState: 'paid', 'processing', 'card_saved' (a trial start) and 'unknown' may still charge.
const SUBSCRIPTION_CANNOT_CHARGE = new Set<CheckoutState | null>([
  'ended',
  'awaiting_card',
  'awaiting_payment',
  null,
]);

type Db = Pick<Prisma.TransactionClient, 'clientPurchase'>;

function unclearAttempts(db: Db, scope: UnclearAttemptScope): Promise<ClientPurchase[]> {
  const { clientId } = scope;
  const since = new Date(Date.now() - UNCLEAR_ATTEMPT_WINDOW_MS);
  return db.clientPurchase.findMany({
    where: {
      client_user_id: clientId,
      coach_user_id: scope.coachId,
      entitlement_active: false,
      trial_started_at: null,
      status: { in: [...OPEN_ATTEMPT_STATUSES] },
      AND: [
        {
          OR: [
            { idempotency_key: { startsWith: `pi-${clientId}-` } },
            { idempotency_key: { startsWith: `sub-${clientId}-` } },
          ],
        },
        // The window (above): created in it, or a one-time attempt handed out in it.
        {
          OR: [
            { created_at: { gt: since } },
            { updated_at: { gt: since }, idempotency_key: { startsWith: `pi-${clientId}-` } },
          ],
        },
        // A literal where (KT-2's scan reads it). An unset key filters nothing here: Prisma leaves
        // an undefined filter out, and at this level that leaves every row in.
        { idempotency_key: { not: scope.exceptKey } },
        {
          // Inside an OR, Prisma drops a member whose filter is undefined (LS-1310-2 B3, LO-1310-2
          // B1), so an unset package compares with '' instead: package_id is NOT NULL and a
          // package id is never empty, so no attempt is left out.
          OR: [
            { package_id: { not: scope.exceptPackageId ?? '' } },
            { idempotency_key: { startsWith: `pi-${clientId}-` } },
          ],
        },
      ],
    },
    // The order only decides which is read first: the most recently written, then the newest
    // created. One row past the limit tells the start that not every attempt can be read.
    orderBy: [{ updated_at: 'desc' }, { created_at: 'desc' }],
    take: UNCLEAR_ATTEMPT_READ_LIMIT + 1,
  });
}

const isSubscriptionAttempt = (row: ClientPurchase) => row.idempotency_key.startsWith('sub-');

/** The attempt's Stripe object: its subscription, or its one-time PaymentIntent. */
function stripeIdOf(row: ClientPurchase): string | null {
  return isSubscriptionAttempt(row) ? row.stripe_subscription_id : row.stripe_payment_intent_id;
}

async function mayStillCharge(row: ClientPurchase, reads: AttemptReads): Promise<boolean> {
  const id = stripeIdOf(row);
  // No Stripe id yet: its Stripe call is in flight, unless the reservation was last written longer
  // ago than STALE_RESERVATION_MS (every Stripe call is bounded, so that request died uncharged).
  if (!id) {
    return !(
      row.updated_at instanceof Date &&
      Date.now() - row.updated_at.getTime() >= STALE_RESERVATION_MS
    );
  }
  try {
    if (isSubscriptionAttempt(row)) {
      return !SUBSCRIPTION_CANNOT_CHARGE.has(await reads.subscription(row));
    }
    const pi = await reads.paymentIntent(id);
    return !(typeof pi.status === 'string' && PI_CANNOT_CHARGE.has(pi.status));
  } catch (err) {
    // C-679-3: Stripe has no such PaymentIntent (404 resource_missing), so it cannot charge.
    // Anything else unreadable may still charge: a wait is better than a second charge.
    return !isResourceMissing(err);
  }
}

/** The hold: one ids-only line (no email, name, amount, secret, key or Stripe id), then the 503. */
function held(row: ClientPurchase, scope: UnclearAttemptScope) {
  logger.log(
    `billing.payment_start_held purchase=${row.id} client=${scope.clientId} coach=${scope.coachId} package=${row.package_id}`,
  );
  return inProgress(false);
}

/** More attempts in the window than the read limit: held unread, one ids-only line, the same 503. */
function heldUnread(scope: UnclearAttemptScope) {
  logger.log(
    `billing.payment_start_held_over_read_limit client=${scope.clientId} coach=${scope.coachId} limit=${UNCLEAR_ATTEMPT_READ_LIMIT}`,
  );
  return inProgress(false);
}

/**
 * Outside any lock: refuse while one of this client's unfinished attempts with this coach may still
 * charge. Returns each attempt read with the Stripe id it was cleared at, for the re-check below.
 */
export async function refuseWhileAttemptUnclear(
  db: Db,
  reads: AttemptReads,
  scope: UnclearAttemptScope,
): Promise<Map<string, string | null>> {
  const rows = await unclearAttempts(db, scope);
  // LS-1320-2 B1: an attempt left unread could be the one that may still charge.
  if (rows.length > UNCLEAR_ATTEMPT_READ_LIMIT) throw heldUnread(scope);
  const cleared = new Map<string, string | null>();
  for (const row of rows) {
    if (await mayStillCharge(row, reads)) throw held(row, scope);
    cleared.set(row.id, stripeIdOf(row));
  }
  return cleared;
}

/**
 * Under the per-(client, coach) lock: an attempt the read above did not clear holds the start (so
 * does a row past the read limit: the read above cleared at most that many).
 */
export async function refuseAttemptStartedSince(
  tx: Db,
  cleared: Map<string, string | null>,
  scope: UnclearAttemptScope,
): Promise<void> {
  for (const row of await unclearAttempts(tx, scope)) {
    if (cleared.get(row.id) !== stripeIdOf(row)) throw held(row, scope);
  }
}
