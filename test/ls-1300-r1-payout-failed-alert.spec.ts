/**
 * LS-1300 round 1, B1 (review of b#1300 STRIPE-READY-BE at 80f0c7ff).
 *
 * A coach's failed or canceled bank payout must still reach the coach as an
 * in-app COACH_ALERT (BillingService.applyPayoutFailed, B7) once
 * RefundDisputeHandlerService.onPayoutEvent reads the connected account from
 * the event envelope.
 *
 * Real wiring, in the order production runs it for one delivery
 * (src/billing/billing.service.ts handleEvent): the checkout webhook handler
 * first (it hands payout.* to RefundDisputeHandlerService.onPayoutEvent, which
 * writes the payout mirror through PayoutReadinessService.recordPayoutEvent),
 * then the payout.failed / payout.canceled case (applyPayoutFailed, which
 * records the failure and alerts the coach). A real Stripe Payout object has
 * no `account` field; a "Connected accounts" destination puts the coach's
 * account on the event itself.
 *
 * At e9fe907a (main): onPayoutEvent saw no account and stood aside, so
 * applyPayoutFailed recorded the failure and alerted the coach once.
 * At 80f0c7ff: onPayoutEvent writes last_payout_status 'failed' for this
 * payout first, applyPayoutFailed then reads the row as already terminal and
 * returns before the alert: the coach is never told.
 */
import { BillingService } from '../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import { PayoutReadinessService } from '../src/connect/fees/payout-readiness.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { notificationTableFrom } from './support/notification-table';

type Row = Record<string, unknown>;

function makePrisma() {
  const processed: Row[] = [];
  const connectRow = {
    id: 'ca-1',
    coach_user_id: 'coach-1',
    stripe_account_id: 'acct_test_coach1',
  };
  // The coach has a cached payout snapshot (made by any earlier status read).
  const snapshot: Row = {
    id: 'snap-1',
    coach_user_id: 'coach-1',
    stripe_account_id: 'acct_test_coach1',
    last_payout_stripe_id: null,
    last_payout_amount_cents: null,
    last_payout_status: null,
    last_payout_arrival_at: null,
    last_payout_failure_message: null,
    currency: 'usd',
  };
  const stub: Record<string, unknown> = {
    _snapshot: snapshot,
    stripeProcessedEvent: {
      findUnique: jest.fn(
        async ({ where }: { where: { stripe_event_id: string } }) =>
          processed.find((e) => e.stripe_event_id === where.stripe_event_id) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        processed.push(data);
        return data;
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    connectAccount: {
      findUnique: jest.fn(async ({ where }: { where: { stripe_account_id?: string } }) =>
        where.stripe_account_id === connectRow.stripe_account_id ? connectRow : null,
      ),
    },
    payoutSnapshot: {
      findFirst: jest.fn(async ({ where }: { where: { stripe_account_id: string } }) =>
        snapshot.stripe_account_id === where.stripe_account_id ? { ...snapshot } : null,
      ),
      findUnique: jest.fn(async ({ where }: { where: { coach_user_id: string } }) =>
        snapshot.coach_user_id === where.coach_user_id ? { ...snapshot } : null,
      ),
      upsert: jest.fn(async ({ update }: { update: Row }) => {
        for (const [k, v] of Object.entries(update)) if (v !== undefined) snapshot[k] = v;
        return { ...snapshot };
      }),
      update: jest.fn(async ({ data }: { data: Row }) => {
        Object.assign(snapshot, data);
        return { ...snapshot };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: { id: string }; data: Row }) => {
        if (where.id !== snapshot.id) return { count: 0 };
        Object.assign(snapshot, data);
        return { count: 1 };
      }),
    },
  };
  stub.$transaction = jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(stub));
  return stub as Record<string, unknown> & { _snapshot: Row };
}

function wire() {
  const prisma = makePrisma();
  const notifications = { createNotification: jest.fn(async () => undefined) };
  // The alert rows NotificationsService writes, read back by the handler.
  (prisma as Record<string, unknown>).notification = notificationTableFrom(
    notifications.createNotification,
  );
  // RefundDisputeHandlerService with the real onPayoutEvent and the real
  // PayoutReadinessService (the payout mirror writer).
  const refundDispute = Object.create(RefundDisputeHandlerService.prototype) as Record<
    string,
    unknown
  >;
  refundDispute.payoutReadiness = new PayoutReadinessService(prisma as never, {} as never);
  // The real checkout webhook handler routing (payout.* -> refundDispute.handle).
  const checkoutWebhooks = Object.create(CheckoutWebhookHandlerService.prototype) as Record<
    string,
    unknown
  >;
  checkoutWebhooks.refundDispute = refundDispute;
  const billing = new BillingService(
    prisma as never,
    { capture: jest.fn(), identify: jest.fn() } as never,
    { write: jest.fn(async () => undefined), list: jest.fn(async () => []) } as never,
    undefined, // connect
    checkoutWebhooks as never,
    undefined, // email
    undefined, // guestCheckout
    undefined, // coachAiPacks
    notifications as never,
    undefined, // stripeApi
  );
  return { billing, prisma, notifications };
}

// What a "Connected accounts" destination delivers: the account on the event,
// a Payout object without an `account` field.
function connectedPayoutEvent(id: string, type: 'payout.failed' | 'payout.canceled') {
  return {
    id,
    type,
    account: 'acct_test_coach1',
    data: {
      object: {
        id: 'po_test_1',
        object: 'payout',
        amount: 5000,
        currency: 'usd',
        arrival_date: 1_900_000_000,
        status: type === 'payout.canceled' ? 'canceled' : 'failed',
        failure_code: 'account_closed',
        failure_message: 'The bank account has been closed.',
      },
    },
  };
}

describe('LS-1300 r1 B1: a connected-account payout failure still alerts the coach', () => {
  it.each([
    ['payout.failed', 'failed', 'payout_failed'],
    ['payout.canceled', 'canceled', 'payout_canceled'],
  ] as const)(
    '%s from the Connected accounts destination: mirror says %s AND the coach gets one COACH_ALERT',
    async (type, status, alertEvent) => {
      const { billing, prisma, notifications } = wire();
      const out = await billing.handleEvent(connectedPayoutEvent(`evt_test_${status}`, type));
      expect(out).toEqual(expect.objectContaining({ processed: true }));
      expect(prisma._snapshot.last_payout_stripe_id).toBe('po_test_1');
      expect(prisma._snapshot.last_payout_status).toBe(status);
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      const arg = (notifications.createNotification.mock.calls[0] as unknown[])[0] as {
        user_id: string;
        kind: string;
        payload: { event: string };
      };
      expect(arg.user_id).toBe('coach-1');
      expect(arg.kind).toBe(NotificationKind.COACH_ALERT);
      expect(arg.payload.event).toBe(alertEvent);
    },
  );
});
