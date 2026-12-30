/**
 * STRIPE-PAYOUT-FIRST-FAIL-BE: a coach whose very first bank payout fails is
 * told, and the failure is recorded (b#1300 round 2: LO C1, LS C2).
 *
 * BillingService.applyPayoutFailed records a failed or canceled payout on the
 * coach's PayoutSnapshot row (the payout mirror) and sends the existing
 * "Bank payout failed" COACH_ALERT. Before this job it needed that row to
 * exist already. The row is made only by a payout-readiness read, the stale
 * sweep or a mirrored payout.paid, so a new coach whose first payout bounced
 * (wrong bank details, the usual case) had no row: the handler logged "no
 * matching PayoutSnapshot row" and returned before the record and the alert.
 *
 * Real wiring, in the order production runs one delivery: BillingService.
 * handleEvent (event-id dedup), CheckoutWebhookHandlerService.handle (payout.*
 * to RefundDisputeHandlerService.onPayoutEvent, which mirrors payout.paid only)
 * and then applyPayoutFailed. Only Prisma and notifications are in memory.
 * The Prisma stub keeps real rows: reads return copies, a create applies the
 * schema defaults from prisma/schema.prisma, and coach_user_id is unique.
 */
import { BillingService } from '../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import { PayoutReadinessService } from '../src/connect/fees/payout-readiness.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { notificationTableFrom } from './support/notification-table';

type Row = Record<string, unknown>;

const COACH_ACCOUNT = 'acct_test_first1';
const NO_COACH_ACCOUNT = 'acct_test_nobody';

// A coach who finished Stripe onboarding (ready ConnectAccount) and has never
// had a payout-readiness read, so no PayoutSnapshot row exists yet.
const readyAccount: Row = {
  id: 'ca_first',
  coach_user_id: 'coach-first',
  stripe_account_id: COACH_ACCOUNT,
  country: 'US',
  default_currency: 'usd',
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  requirements_due: null,
  disabled_reason: null,
  deauthorized_at: null,
};

// PayoutSnapshot column defaults (prisma/schema.prisma).
const SNAPSHOT_DEFAULTS: Row = {
  readiness_status: 'needs_action',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  requirements_due: null,
  disabled_reason: null,
  available_cents: 0,
  pending_cents: 0,
  in_transit_cents: 0,
  reserved_cents: 0,
  currency: 'usd',
  raw_balance: null,
  last_payout_stripe_id: null,
  last_payout_amount_cents: null,
  last_payout_status: null,
  last_payout_arrival_at: null,
  last_payout_failure_message: null,
  next_payout_at: null,
  stale_after: null,
};

// Prisma ignores undefined fields in data.
const defined = (data: Row) =>
  Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);

function makePrisma(opts: { snapshots?: Row[] } = {}) {
  const processed: Row[] = [];
  const accounts: Row[] = [readyAccount];
  const snapshots: Row[] = (opts.snapshots ?? []).map((s) => ({ ...SNAPSHOT_DEFAULTS, ...s }));
  let seq = 0;
  const copy = (row: Row | undefined) => (row ? { ...row } : null);
  const insert = (data: Row) => {
    if (snapshots.some((s) => s.coach_user_id === data.coach_user_id)) {
      throw Object.assign(new Error('Unique constraint failed on coach_user_id'), {
        code: 'P2002',
      });
    }
    seq += 1;
    const now = new Date();
    const row: Row = {
      ...SNAPSHOT_DEFAULTS,
      id: `snap_new_${seq}`,
      refreshed_at: now,
      created_at: now,
      ...defined(data),
    };
    snapshots.push(row);
    return { ...row };
  };
  const stub = {
    _snapshots: snapshots,
    stripeProcessedEvent: {
      findUnique: jest.fn(
        async ({ where }: { where: Row }) =>
          processed.find((e) => e.stripe_event_id === where.stripe_event_id) ?? null,
      ),
      create: jest.fn(async ({ data }: { data: Row }) => {
        if (processed.some((e) => e.stripe_event_id === data.stripe_event_id)) {
          throw Object.assign(new Error('dup'), { code: 'P2002' });
        }
        processed.push({ ...data });
        return data;
      }),
      updateMany: jest.fn(async () => ({ count: 1 })),
    },
    connectAccount: {
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        copy(accounts.find((a) => matches(a, where))),
      ),
      findFirst: jest.fn(async ({ where }: { where: Row }) =>
        copy(accounts.find((a) => matches(a, where))),
      ),
    },
    payoutSnapshot: {
      findFirst: jest.fn(async ({ where }: { where: Row }) =>
        copy(snapshots.find((s) => matches(s, where))),
      ),
      findUnique: jest.fn(async ({ where }: { where: Row }) =>
        copy(snapshots.find((s) => matches(s, where))),
      ),
      create: jest.fn(async ({ data }: { data: Row }) => insert(data)),
      upsert: jest.fn(
        async ({ where, create, update }: { where: Row; create: Row; update: Row }) => {
          const row = snapshots.find((s) => matches(s, where));
          if (!row) return insert(create);
          Object.assign(row, defined(update));
          return { ...row };
        },
      ),
      update: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const row = snapshots.find((s) => matches(s, where));
        if (!row) throw Object.assign(new Error('Record not found'), { code: 'P2025' });
        Object.assign(row, defined(data));
        return { ...row };
      }),
      updateMany: jest.fn(async ({ where, data }: { where: Row; data: Row }) => {
        const rows = snapshots.filter((s) => matches(s, where));
        for (const row of rows) Object.assign(row, defined(data));
        return { count: rows.length };
      }),
    },
    notification: undefined as unknown as ReturnType<typeof notificationTableFrom>,
    $transaction: jest.fn(),
  };
  stub.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => cb(stub));
  return stub;
}

function wire(prisma: ReturnType<typeof makePrisma>) {
  const notifications = { createNotification: jest.fn(async (_arg: Row) => undefined) };
  prisma.notification = notificationTableFrom(notifications.createNotification);
  const refundDispute = Object.create(RefundDisputeHandlerService.prototype) as Row;
  refundDispute.payoutReadiness = new PayoutReadinessService(prisma as never, {} as never);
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

type PayoutType = 'payout.failed' | 'payout.canceled';

// What the "Connected accounts" destination delivers: the coach's account on
// the event, a Payout object without an `account` field. account: null is a
// platform payout (no connected account anywhere).
function payoutEvent(
  id: string,
  type: PayoutType,
  account: string | null = COACH_ACCOUNT,
  payoutId = 'po_test_first',
) {
  return {
    id,
    type,
    ...(account ? { account } : {}),
    data: {
      object: {
        id: payoutId,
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

const alerts = (n: ReturnType<typeof wire>['notifications']) =>
  n.createNotification.mock.calls.map((c) => c[0]);

describe('STRIPE-PAYOUT-FIRST-FAIL-BE: a coach with no payout mirror row is told a payout failed', () => {
  it.each([
    [
      'F1',
      'payout.failed',
      'failed',
      'payout_failed',
      'Bank payout failed: $50.00 did not reach your bank. This bank account cannot take payouts. Add a different bank account in Stripe.',
    ],
    [
      'F2',
      'payout.canceled',
      'canceled',
      'payout_canceled',
      'Bank payout was canceled: $50.00 did not reach your bank. Reason: account_closed: The bank account has been closed..',
    ],
  ] as const)(
    '%s: %s for a ready coach with no PayoutSnapshot row records the failure and sends one existing alert',
    async (_id, type, status, payloadEvent, body) => {
      const prisma = makePrisma();
      const { billing, notifications } = wire(prisma);

      const result = await billing.handleEvent(payoutEvent(`evt_test_first_${status}`, type));

      expect(result).toEqual(expect.objectContaining({ processed: true }));
      // The coach's row now exists and carries the failure and its reason.
      expect(prisma._snapshots).toHaveLength(1);
      const row = prisma._snapshots[0];
      expect(row.coach_user_id).toBe('coach-first');
      expect(row.stripe_account_id).toBe(COACH_ACCOUNT);
      expect(row.last_payout_stripe_id).toBe('po_test_first');
      expect(row.last_payout_status).toBe(status);
      expect(row.last_payout_amount_cents).toBe(5000);
      expect(row.last_payout_failure_message).toBe(
        'account_closed: The bank account has been closed.',
      );
      // Nothing here was read from Stripe, so the row is left due for a
      // refresh: the next payout-readiness read asks Stripe instead of showing
      // the schema defaults as fresh.
      expect(row.stale_after).toBeNull();
      // Exactly one alert, the existing COACH_ALERT with the existing words.
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      const [alert] = alerts(notifications);
      expect(alert.user_id).toBe('coach-first');
      expect(alert.kind).toBe(NotificationKind.COACH_ALERT);
      expect(alert.channel).toBe('inapp');
      expect(alert.body).toBe(body);
      expect(alert.payload).toEqual(
        expect.objectContaining({
          event: payloadEvent,
          stripe_payout_id: 'po_test_first',
          stripe_account_id: COACH_ACCOUNT,
          amount_cents: 5000,
        }),
      );
    },
  );

  it('F3: a redelivery of the same event and a second event id for the same payout send no second alert', async () => {
    const prisma = makePrisma();
    const { billing, notifications } = wire(prisma);

    const first = await billing.handleEvent(payoutEvent('evt_test_first_a', 'payout.failed'));
    const replay = await billing.handleEvent(payoutEvent('evt_test_first_a', 'payout.failed'));
    const secondId = await billing.handleEvent(payoutEvent('evt_test_first_b', 'payout.failed'));

    expect(first).toEqual(expect.objectContaining({ processed: true }));
    expect(replay).toEqual(expect.objectContaining({ processed: false, alreadyProcessed: true }));
    expect(secondId).toEqual(expect.objectContaining({ processed: true }));
    expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    expect(prisma._snapshots).toHaveLength(1);
    expect(prisma._snapshots[0].last_payout_status).toBe('failed');
  });

  it.each([
    ['payout.failed', 'a platform payout', null],
    ['payout.canceled', 'a platform payout', null],
    ['payout.failed', 'an account that matches no coach', NO_COACH_ACCOUNT],
    ['payout.canceled', 'an account that matches no coach', NO_COACH_ACCOUNT],
  ] as const)('F4: %s for %s touches nothing and alerts no one', async (type, _what, account) => {
    const prisma = makePrisma();
    const { billing, notifications } = wire(prisma);

    const result = await billing.handleEvent(payoutEvent('evt_test_f4', type, account));

    expect(result).toEqual(expect.objectContaining({ processed: true }));
    expect(prisma._snapshots).toHaveLength(0);
    expect(prisma.payoutSnapshot.create).not.toHaveBeenCalled();
    expect(prisma.payoutSnapshot.upsert).not.toHaveBeenCalled();
    expect(prisma.payoutSnapshot.update).not.toHaveBeenCalled();
    expect(prisma.payoutSnapshot.updateMany).not.toHaveBeenCalled();
    expect(notifications.createNotification).not.toHaveBeenCalled();
  });

  it.each(['payout.failed', 'payout.canceled'] as const)(
    'F5: %s for a coach who already has a row behaves exactly as before (update that row, one alert)',
    async (type) => {
      const prisma = makePrisma({
        snapshots: [
          {
            id: 'snap_existing',
            coach_user_id: 'coach-first',
            stripe_account_id: COACH_ACCOUNT,
            readiness_status: 'ready',
            charges_enabled: true,
            payouts_enabled: true,
            details_submitted: true,
            last_payout_stripe_id: 'po_test_older',
            last_payout_amount_cents: 1200,
            last_payout_status: 'paid',
            last_payout_arrival_at: new Date(1_700_000_000_000),
            stale_after: new Date(1_900_000_000_000),
          },
        ],
      });
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_f5', type));

      expect(prisma._snapshots).toHaveLength(1);
      const row = prisma._snapshots[0];
      expect(row.id).toBe('snap_existing');
      expect(row.last_payout_stripe_id).toBe('po_test_first');
      expect(row.last_payout_status).toBe(type === 'payout.canceled' ? 'canceled' : 'failed');
      // Only the payout fields change; readiness and its refresh time stay.
      expect(row.readiness_status).toBe('ready');
      expect(row.stale_after).toEqual(new Date(1_900_000_000_000));
      expect(prisma.payoutSnapshot.create).not.toHaveBeenCalled();
      expect(prisma.payoutSnapshot.upsert).not.toHaveBeenCalled();
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      expect(alerts(notifications)[0].user_id).toBe('coach-first');
    },
  );

  it('F6: a coach whose row still names an older Stripe account gets that row moved, not a second one, and one alert', async () => {
    // ConnectAccount says acct_test_first1; the cached row predates a
    // reconnect. coach_user_id is unique on PayoutSnapshot, so a plain insert
    // would fail and roll the whole delivery back on every Stripe retry.
    const prisma = makePrisma({
      snapshots: [
        {
          id: 'snap_old_account',
          coach_user_id: 'coach-first',
          stripe_account_id: 'acct_test_previous',
          readiness_status: 'ready',
          stale_after: new Date(1_900_000_000_000),
        },
      ],
    });
    const { billing, notifications } = wire(prisma);

    const result = await billing.handleEvent(payoutEvent('evt_test_f6', 'payout.failed'));

    expect(result).toEqual(expect.objectContaining({ processed: true }));
    expect(prisma._snapshots).toHaveLength(1);
    const row = prisma._snapshots[0];
    expect(row.id).toBe('snap_old_account');
    expect(row.stripe_account_id).toBe(COACH_ACCOUNT);
    expect(row.last_payout_stripe_id).toBe('po_test_first');
    expect(row.last_payout_status).toBe('failed');
    // The readiness on that row described the other account: due for refresh.
    expect(row.stale_after).toBeNull();
    expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    expect(alerts(notifications)[0].user_id).toBe('coach-first');
  });
});
