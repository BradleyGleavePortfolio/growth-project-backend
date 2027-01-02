import type { DunningState } from '@prisma/client';
import {
  StripeConnectApiError,
  type StripeConnectApiService,
  type StripeInvoiceObject,
  type StripeSubscriptionObject,
} from '../../connect/stripe-connect-api.service';
import { isCoachAccountHoldReason } from './coach-account-hold';
import { isBillingPauseReason } from './dunning-cycle';

/**
 * CLOSED-PLAN-BE (owner #DYN-E134): a client who stopped paying and comes back later pays one month, not all the missed
 * ones. From day 10 on collection is paused at Stripe and the open bills are void, so nothing is added and no card is
 * tried while the plan is closed (`closePlanAtStripe`); the way back is one new bill for one period from that day
 * (`startPeriodToday`). The subscription itself goes on, and Stripe shows it as `active` once its bills are void: that
 * is no payment, and only a payment opens the plan. Every step is called under the plan's billing lease.
 *
 * `DunningState.billing_paused_at` on a closed plan: Stripe stands as said above. Null: not yet, or a way back has
 * begun; the hourly sweep closes it at Stripe (again).
 */

/** How long a bank may take to confirm the payment that opens a closed plan before the plan is closed again. */
export const CLOSED_PLAN_BANK_STEP_MS = 60 * 60_000;

/** What the client approves for a closed plan: a period that starts with the payment, so there is no bill yet. */
export const returnLineId = (purchaseId: string): string => `return_${purchaseId}`;

/** Closed for not paying. A dispute, a full refund, the coach's own account and an end under way are other cases. */
export function isClosedUnpaid(
  cycle:
    | Pick<DunningState, 'status' | 'locked_out_at' | 'last_failure_reason' | 'client_canceled_at'>
    | null
    | undefined,
): boolean {
  return (
    cycle?.status === 'active' &&
    cycle.locked_out_at != null &&
    cycle.client_canceled_at == null &&
    !isBillingPauseReason(cycle.last_failure_reason) &&
    !isCoachAccountHoldReason(cycle.last_failure_reason)
  );
}

/** The id of the newest bill (Stripe gives it alone unless it is asked to expand it). */
const newestBill = ({ latest_invoice: bill }: StripeSubscriptionObject): string | null =>
  typeof bill === 'string' ? bill : null;

/**
 * Nothing open, nothing new. The old bills go first and the pause comes after, so a payment in between is seen before
 * anything rests; then once more, for a bill born in between. 'paid': a bill was paid in between, so billing goes on
 * and the payment opens the plan.
 */
export async function closePlanAtStripe(
  stripe: StripeConnectApiService,
  subscriptionId: string,
  key: string,
): Promise<'closed' | 'paid'> {
  for (const pass of ['before the pause', 'after it']) {
    const drafts = await stripe.listDraftInvoices(subscriptionId);
    for (const { id } of drafts.data ?? []) if (id) await stripe.finalizeInvoice(id);
    let paid = false;
    for (const { id } of await stripe.listOpenInvoices(subscriptionId)) {
      try {
        await stripe.voidInvoice(id, `${key}:void:${id}`);
      } catch (err) {
        const { status } = await stripe.retrieveInvoice(id);
        if (status === 'paid') paid = true;
        else if (status !== 'void') throw err;
      }
    }
    if (!paid) {
      const id = newestBill(await stripe.retrieveSubscription(subscriptionId));
      paid = id !== null && (await stripe.retrieveInvoice(id)).status === 'paid';
    }
    if (paid) {
      const idempotencyKey = `${key}:resume`;
      await stripe.resumeSubscriptionCollection({ subscriptionId, idempotencyKey });
      return 'paid';
    }
    if (pass === 'before the pause')
      await stripe.pauseSubscriptionCollection({ subscriptionId, idempotencyKey: `${key}:pause` });
  }
  return 'closed';
}

/**
 * What one period from today costs. Nobody has seen yet whether Stripe shows that while collection rests: where it says
 * no, the amount kept on the cycle. The bill itself is held against what the client approved before it is paid. No
 * answer (429, 5xx) is no such no.
 */
export async function previewOrKept(
  stripe: StripeConnectApiService,
  subscriptionId: string,
  kept: number,
): Promise<StripeInvoiceObject> {
  try {
    return await stripe.previewPeriodFromToday(subscriptionId);
  } catch (err) {
    if (!(err instanceof StripeConnectApiError)) throw err;
    if (err.httpStatus >= 500 || err.httpStatus === 429) throw err;
    return { id: '', status: 'draft', amount_due: kept, amount_remaining: kept };
  }
}

/** One open bill for one period from today. A bill that was still born under the pause is void: then once more. */
export async function startPeriodToday(
  stripe: StripeConnectApiService,
  subscriptionId: string,
  key: string,
): Promise<StripeInvoiceObject> {
  for (const n of [1, 2]) {
    const idempotencyKey = `${key}:start:${n}`;
    const id = newestBill(
      await stripe.restartSubscriptionPeriod({ subscriptionId, idempotencyKey }),
    );
    if (!id) break;
    let bill = await stripe.retrieveInvoice(id);
    if (bill.status === 'draft') {
      await stripe.finalizeInvoice(id);
      bill = await stripe.retrieveInvoice(id);
    }
    if (bill.status !== 'void') return bill;
  }
  throw new Error('CLOSED_PLAN_NO_BILL');
}
