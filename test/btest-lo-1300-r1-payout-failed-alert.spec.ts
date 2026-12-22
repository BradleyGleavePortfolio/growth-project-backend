/**
 * btest/LO-1300-r1 (LO lens, b#1300 round 1), finding B1.
 *
 * A failed or canceled bank payout on a coach's connected account must still
 * send the coach the "Bank payout failed" alert when the whole webhook path
 * runs: BillingService.handleEvent -> CheckoutWebhookHandlerService.handle ->
 * RefundDisputeHandlerService.onPayoutEvent (payout mirror) and then
 * BillingService.applyPayoutFailed (mirror + COACH_ALERT).
 *
 * At main, onPayoutEvent read the account only from the Payout object, so a
 * real Connect event (account on the envelope) was passed over there and
 * applyPayoutFailed recorded the failure and alerted the coach. At the PR head,
 * onPayoutEvent now writes last_payout_stripe_id + last_payout_status 'failed'
 * first, outside the outer transaction, and applyPayoutFailed then reads that
 * row as "already terminal" and returns before the alert. The coach is never
 * told the bank payout bounced.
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
  const account = {
    id: 'ca_1',
    coach_user_id: 'coach-1',
    stripe_account_id: 'acct_test_coach1',
  };
  // One snapshot row shared by every reader and writer, as one Postgres row is.
  const snapshot: Row = {
    id: 'snap_1',
    coach_user_id: 'coach-1',
    stripe_account_id: 'acct_test_coach1',
    last_payout_stripe_id: 'po_test_older',
    last_payout_amount_cents: 1200,
    last_payout_status: 'paid',
    last_payout_arrival_at: new Date(1_700_000_000_000),
    last_payout_failure_message: null,
    currency: 'usd',
  };
  const stub: Record<string, unknown> = {
    _snapshot: snapshot,
    stripeProcessedEvent: {
      findUnique: jest.fn(
        async ({ where }: { where: Row }) =>
          processed.find((e) => e.stripe_event_id === where.stripe_event_id) ?? null,
      ),
      updateMany: jest.fn(async () => ({ count: 1 })),
      create: jest.fn(async ({ data }: { data: Row }) => {
        processed.push(data);
        return data;
      }),
    },
    connectAccount: {
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        where.stripe_account_id === account.stripe_account_id ||
        where.coach_user_id === account.coach_user_id
          ? account
          : null,
      ),
    },
    payoutSnapshot: {
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        where.coach_user_id === snapshot.coach_user_id ? snapshot : null,
      ),
      findFirst: jest.fn(async ({ where }: { where: Row }) =>
        where.stripe_account_id === snapshot.stripe_account_id ? snapshot : null,
      ),
      upsert: jest.fn(async ({ update }: { update: Row }) => {
        for (const [k, v] of Object.entries(update)) if (v !== undefined) snapshot[k] = v;
        return snapshot;
      }),
      update: jest.fn(async ({ data }: { data: Row }) => Object.assign(snapshot, data)),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        if (where.id !== snapshot.id) return { count: 0 };
        Object.assign(snapshot, data);
        return { count: 1 };
      }),
    },
  };
  stub.$transaction = jest.fn(async (cb: (tx: unknown) => Promise<unknown>) => cb(stub));
  return stub as Record<string, unknown> & { _snapshot: Row };
}

function wire(prisma: ReturnType<typeof makePrisma>) {
  const notifications = { createNotification: jest.fn(async () => undefined) };
  // The alert rows NotificationsService writes, read back by the handler.
  (prisma as Record<string, unknown>).notification = notificationTableFrom(
    notifications.createNotification,
  );
  // The production chain, built from the real classes: the checkout webhook
  // handler delegates payout.* to the refund/dispute handler, which writes the
  // payout mirror through the real PayoutReadinessService.
  const payoutReadiness = new PayoutReadinessService(prisma as never, {} as never);
  const refundDispute = Object.create(RefundDisputeHandlerService.prototype) as Row;
  refundDispute.payoutReadiness = payoutReadiness;
  const checkoutWebhooks = Object.create(CheckoutWebhookHandlerService.prototype) as Row;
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
  return { billing, notifications };
}

function connectPayoutEvent(id: string, type: 'payout.failed' | 'payout.canceled') {
  return {
    id,
    type,
    // A "Connected accounts" destination names the coach account on the event.
    account: 'acct_test_coach1',
    data: {
      object: {
        id: 'po_test_bounced',
        object: 'payout',
        amount: 5000,
        currency: 'usd',
        arrival_date: 1_900_000_000,
        status: type === 'payout.canceled' ? 'canceled' : 'failed',
        failure_code: 'account_closed',
        failure_message: 'The bank account has been closed.',
      },
    },
  } as never;
}

describe('btest/LO-1300-r1 B1: a coach whose bank payout failed is still told', () => {
  it.each([
    ['payout.failed', 'payout_failed'],
    ['payout.canceled', 'payout_canceled'],
  ] as const)(
    '%s from the connected-accounts destination sends exactly one COACH_ALERT',
    async (type, payloadEvent) => {
      const prisma = makePrisma();
      const { billing, notifications } = wire(prisma);

      const result = await billing.handleEvent(connectPayoutEvent(`evt_test_${type}`, type));

      expect(result.processed).toBe(true);
      expect(prisma._snapshot.last_payout_stripe_id).toBe('po_test_bounced');
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      const arg = (notifications.createNotification.mock.calls[0] as unknown[])[0] as Row;
      expect(arg.user_id).toBe('coach-1');
      expect(arg.kind).toBe(NotificationKind.COACH_ALERT);
      expect((arg.payload as Row).event).toBe(payloadEvent);
    },
  );
});
