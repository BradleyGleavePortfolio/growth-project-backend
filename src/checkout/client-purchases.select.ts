import type { Prisma } from '@prisma/client';
import { parseCheckoutTerms, planPriceFromTerms } from './subscription-terms';
import { CLIENT_PLAN_DUNNING, clientPlanStatus } from './dunning-v2/coach-account-hold';
import { chargeLeftOut } from './billing-pause';

// OR-112-19 — explicit field allow-list for the client's own purchase reads
// (GET /v1/checkout/purchases).
//
// The raw ClientPurchase row caches the PaymentIntent `stripe_client_secret`
// and customer `stripe_ephemeral_key` so POST /v1/checkout/payment-intent can
// replay them for the same idempotency key. That replay is the ONLY way a
// client resumes a payment: the mobile app never reads a secret from a
// purchase row (it reads id, package_id, status, entitlement_active,
// access_expires_at, current_period_end, cancel_at_period_end, canceled_at,
// created_at). So no purchase list or detail response carries a secret,
// whatever the purchase status. Stripe ids, idempotency keys, the coach's
// connected account and internal grant metadata stay private too.
//
// Anything added to the model later stays private until someone adds it here
// on purpose; test/client-purchases-field-select.spec.ts fails on any
// secret-like name.

/** ClientPurchase fields a client may see about their own purchase. */
export const CLIENT_PURCHASE_SELECT = {
  id: true,
  client_user_id: true,
  coach_user_id: true,
  package_id: true,
  amount_cents: true,
  currency: true,
  billing_type: true,
  status: true,
  entitlement_active: true,
  access_expires_at: true,
  current_period_end: true,
  cancel_at_period_end: true,
  canceled_at: true,
  last_error: true,
  source: true,
  // B-TRIALS (OR-113-2) — trial snapshot + Stripe trial_end mirror; the list
  // also derives purchases[].trial (see src/packages/trials/trial-view.ts).
  trial_days: true,
  trial_ends_at: true,
  // B-TRIALS-3 (B-656-5) — card state behind purchases[].trial.will_charge.
  card_on_file: true,
  created_at: true,
  updated_at: true,
} as const satisfies Prisma.ClientPurchaseSelect;

/** Shape of one row in the client's own purchase list. */
export type ClientPurchaseView = Prisma.ClientPurchaseGetPayload<{
  select: typeof CLIENT_PURCHASE_SELECT;
}>;

// C5-S1 (agent 157) — two private fields read only to say what the checkout
// charged first. checkout_terms holds Stripe price ids and is never sent; the
// subscription id only tells a renewing sale from a one-time one.
// FR-1195 (LO-1195 B1): the dunning row's status and reason, read only to
// show a renewal waiting on the coach's account as active; never sent.
// PAUSE-TRUE: billing_paused_until is read only to say whether billing is paused; never sent.
export const CLIENT_PURCHASE_LIST_SELECT = {
  ...CLIENT_PURCHASE_SELECT,
  checkout_terms: true,
  stripe_subscription_id: true,
  billing_paused_until: true,
  dunning: CLIENT_PLAN_DUNNING,
} as const satisfies Prisma.ClientPurchaseSelect;

type ClientPurchaseListRow = Prisma.ClientPurchaseGetPayload<{
  select: typeof CLIENT_PURCHASE_LIST_SELECT;
}>;

/**
 * What the purchase's checkout charged first, in cents: the price of a
 * one-time sale; for a subscription its pinned terms (one-time part plus the
 * first period, 0 in a free trial). null when the server does not know (a
 * subscription without pinned terms), so the app shows no amount rather than
 * a guess. amount_cents of a subscription is the renewal, not this.
 */
export function firstChargeCents(row: ClientPurchaseListRow): number | null {
  const terms = parseCheckoutTerms(row.checkout_terms);
  if (terms) return planPriceFromTerms(terms).first_charge_cents;
  if (row.billing_type === 'recurring' || row.stripe_subscription_id) return null;
  return row.amount_cents;
}

/** The client's view of one listed purchase: private fields dropped. */
export function toClientPurchaseView(
  row: ClientPurchaseListRow,
): ClientPurchaseView & { first_charge_cents: number | null; billing_paused: boolean } {
  const {
    checkout_terms: _terms,
    stripe_subscription_id,
    billing_paused_until,
    dunning,
    ...view
  } = row;
  // FR-1195 (LO-1195 B1, R1): a held renewal is no failed payment to the client.
  const status = clientPlanStatus(view.status, dunning);
  const held = status !== view.status;
  // PAUSE-TRUE: phones 11 and 12 say "Renews <current_period_end>" of a renewing plan and, without that date, "Access
  // until <access_expires_at>". Neither is true while its next charge is left out, nor while that is not known.
  const renewing =
    !!stripe_subscription_id &&
    view.entitlement_active &&
    !view.cancel_at_period_end &&
    (status === 'active' || status === 'trialing');
  const leftOut = renewing ? chargeLeftOut(billing_paused_until, view.current_period_end) : false;
  return {
    ...view,
    status,
    ...(held ? { last_error: null } : {}),
    ...(leftOut === false ? {} : { current_period_end: null, access_expires_at: null }),
    billing_paused: leftOut === true && !held, // a held renewal is charged once the coach's account is ready
    first_charge_cents: firstChargeCents(row),
  };
}
