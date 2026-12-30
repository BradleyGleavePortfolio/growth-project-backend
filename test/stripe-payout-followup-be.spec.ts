/**
 * STRIPE-PAYOUT-FOLLOWUP-BE: the payout mirror keeps a recorded failure, a
 * mirrored payout event never marks readiness fresh, a deleted coach is
 * skipped, and a coach is alerted once per failed or canceled payout, even
 * when a readiness refresh saw the failure first (b#1304 LO-1304-1 and
 * LS-1304-1 follow-ups; b#1300 LS C1 and LO N1).
 *
 * Real wiring, in the order production runs one delivery: BillingService.
 * handleEvent (event-id dedup and the webhook transaction),
 * CheckoutWebhookHandlerService.handle (payout.* to RefundDisputeHandlerService.
 * onPayoutEvent, which mirrors payout.paid through the real
 * PayoutReadinessService.recordPayoutEvent) and then applyPayoutFailed
 * (payout.failed and payout.canceled). Only Prisma, Stripe and notifications
 * are in memory. The Prisma stub keeps real rows: reads return copies, a create
 * applies the schema defaults, coach_user_id is unique on PayoutSnapshot, and a
 * failed transaction rolls back its own writes (the dedup row and the mirror),
 * never the alert row, which NotificationsService writes with its own client.
 */
import { BillingService } from '../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import {
  PAYOUT_SNAPSHOT_TTL_MS,
  PayoutReadinessService,
} from '../src/connect/fees/payout-readiness.service';
import { NotificationKind } from '../src/notifications/notification-kind';
import { notificationTableFrom } from './support/notification-table';

type Row = Record<string, unknown>;

const ACCOUNT = 'acct_test_follow1';
const COACH = 'coach-follow';

// Payout arrival times (Stripe sends seconds). OLDER < X < NEWER.
const OLDER = 1_899_000_000;
const AT_X = 1_900_000_000;
const NEWER = 1_901_000_000;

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

const defined = (data: Row) =>
  Object.fromEntries(Object.entries(data).filter(([, v]) => v !== undefined));
const matches = (row: Row, where: Row) => Object.entries(where).every(([k, v]) => row[k] === v);

interface World {
  users?: Row[];
  accounts?: Row[];
  snapshots?: Row[];
}

function makePrisma(world: World = {}) {
  const users: Row[] = world.users ?? [
    { id: COACH, full_name: 'Robin Example', deleted_at: null, deletion_scheduled_at: null },
  ];
  const accounts: Row[] = world.accounts ?? [
    { id: 'ca_follow', coach_user_id: COACH, stripe_account_id: ACCOUNT },
  ];
  const processed: Row[] = [];
  const snapshots: Row[] = (world.snapshots ?? []).map((s) => ({ ...SNAPSHOT_DEFAULTS, ...s }));
  // Set to make the next "handler complete" write throw: the webhook
  // transaction then fails after the alert went out (LS-1304-1 N2).
  const failures = { completeWrite: 0 };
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
  // The coach relation as Prisma returns it for select or include.
  const withCoach = (account: Row, args: { select?: Row; include?: Row }) => {
    const out: Row = { ...account };
    if (args.select?.coach || args.include?.coach) {
      const user = users.find((u) => u.id === account.coach_user_id);
      out.coach = user ? { deleted_at: user.deleted_at } : null;
    }
    return out;
  };
  const stub = {
    _snapshots: snapshots,
    _failures: failures,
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
      updateMany: jest.fn(async () => {
        if (failures.completeWrite > 0) {
          failures.completeWrite -= 1;
          throw new Error('connection lost');
        }
        return { count: 1 };
      }),
    },
    connectAccount: {
      findUnique: jest.fn(async (args: { where: Row; select?: Row; include?: Row }) => {
        const account = accounts.find((a) => matches(a, args.where));
        return account ? withCoach(account, args) : null;
      }),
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
  // A transaction that throws rolls back its own writes: the dedup row and the
  // mirror. The alert row is not in this transaction.
  stub.$transaction.mockImplementation(async (cb: (tx: unknown) => Promise<unknown>) => {
    const saved = {
      processed: processed.map((r) => ({ ...r })),
      snapshots: snapshots.map((r) => ({ ...r })),
    };
    try {
      return await cb(stub);
    } catch (err) {
      processed.splice(0, processed.length, ...saved.processed);
      snapshots.splice(0, snapshots.length, ...saved.snapshots);
      throw err;
    }
  });
  return stub;
}

// A Stripe stub for PayoutReadinessService.refresh: a ready account whose
// latest payout is the given one.
function stripeListing(latest: Row | null) {
  return {
    retrieveAccount: jest.fn(async () => ({
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      requirements: { currently_due: [], past_due: [], disabled_reason: null },
    })),
    retrieveBalance: jest.fn(async () => ({
      available: [{ amount: 0, currency: 'usd' }],
      pending: [{ amount: 0, currency: 'usd' }],
    })),
    listPayouts: jest.fn(async (args: { status?: string }) =>
      args.status === 'in_transit' ? { data: [] } : { data: latest ? [latest] : [] },
    ),
  };
}

function wire(prisma: ReturnType<typeof makePrisma>, stripe: unknown = {}) {
  const notifications = { createNotification: jest.fn(async (_arg: Row) => undefined) };
  prisma.notification = notificationTableFrom(notifications.createNotification);
  const payoutReadiness = new PayoutReadinessService(prisma as never, stripe as never);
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
  return { billing, notifications, payoutReadiness };
}

type PayoutType = 'payout.paid' | 'payout.failed' | 'payout.canceled';

// What the "Connected accounts" destination delivers: the coach's account on
// the event, a Payout object without an `account` field.
function payoutEvent(
  id: string,
  type: PayoutType,
  opts: { payoutId?: string; arrival?: number; account?: string } = {},
) {
  const status = type.split('.')[1];
  const failed = type !== 'payout.paid';
  return {
    id,
    type,
    account: opts.account ?? ACCOUNT,
    data: {
      object: {
        id: opts.payoutId ?? 'po_test_x',
        object: 'payout',
        amount: 5000,
        currency: 'usd',
        arrival_date: opts.arrival ?? AT_X,
        status,
        failure_code: failed ? 'account_closed' : null,
        failure_message: failed ? 'The bank account has been closed.' : null,
      },
    },
  } as never;
}

const REASON = 'account_closed: The bank account has been closed.';
const alerts = (n: ReturnType<typeof wire>['notifications']) =>
  n.createNotification.mock.calls.map((c) => c[0]);
const rowOf = (prisma: ReturnType<typeof makePrisma>, coach = COACH) =>
  prisma._snapshots.find((s) => s.coach_user_id === coach);

describe('STRIPE-PAYOUT-FOLLOWUP-BE: the payout mirror and the coach payout alert', () => {
  it.each([
    ['payout.failed', 'failed'],
    ['payout.canceled', 'canceled'],
  ] as const)(
    'P1: %s for payout X, then a late payout.paid for the same X: the row keeps %s and its reason',
    async (type, status) => {
      const prisma = makePrisma();
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p1_fail', type));
      const late = await billing.handleEvent(payoutEvent('evt_test_p1_paid', 'payout.paid'));

      expect(late).toEqual(expect.objectContaining({ processed: true }));
      const row = rowOf(prisma);
      expect(row?.last_payout_stripe_id).toBe('po_test_x');
      expect(row?.last_payout_status).toBe(status);
      expect(row?.last_payout_failure_message).toBe(REASON);
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    },
  );

  it('P2: a failure of a newer payout Y, then a late payout.paid of an older payout X: the row keeps Y failed', async () => {
    const prisma = makePrisma();
    const { billing } = wire(prisma);

    await billing.handleEvent(
      payoutEvent('evt_test_p2_y', 'payout.failed', { payoutId: 'po_test_y', arrival: NEWER }),
    );
    await billing.handleEvent(
      payoutEvent('evt_test_p2_x', 'payout.paid', { payoutId: 'po_test_x', arrival: OLDER }),
    );

    const row = rowOf(prisma);
    expect(row?.last_payout_stripe_id).toBe('po_test_y');
    expect(row?.last_payout_status).toBe('failed');
    expect(row?.last_payout_failure_message).toBe(REASON);
    expect(row?.last_payout_arrival_at).toEqual(new Date(NEWER * 1000));
  });

  it('P3: a failure of payout X, then payout.paid of a newer payout Z: the row moves on to Z paid', async () => {
    const prisma = makePrisma();
    const { billing } = wire(prisma);

    await billing.handleEvent(payoutEvent('evt_test_p3_x', 'payout.failed'));
    await billing.handleEvent(
      payoutEvent('evt_test_p3_z', 'payout.paid', { payoutId: 'po_test_z', arrival: NEWER }),
    );

    const row = rowOf(prisma);
    expect(row?.last_payout_stripe_id).toBe('po_test_z');
    expect(row?.last_payout_status).toBe('paid');
    expect(row?.last_payout_failure_message).toBeNull();
    expect(row?.last_payout_arrival_at).toEqual(new Date(NEWER * 1000));
  });

  describe('P4: a mirrored payout event is not a Stripe readiness read', () => {
    it('payout.paid for a coach with no row makes one that is due for refresh (stale_after null)', async () => {
      const prisma = makePrisma();
      const { billing } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p4_new', 'payout.paid'));

      const row = rowOf(prisma);
      expect(row?.last_payout_stripe_id).toBe('po_test_x');
      expect(row?.last_payout_status).toBe('paid');
      expect(row?.stale_after).toBeNull();
      // The readiness columns were never read from Stripe.
      expect(row?.readiness_status).toBe('needs_action');
    });

    it('payout.paid on a row made by a payout failure (stale_after null) leaves stale_after null', async () => {
      const prisma = makePrisma();
      const { billing } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p4_fail', 'payout.failed'));
      expect(rowOf(prisma)?.stale_after).toBeNull();
      await billing.handleEvent(
        payoutEvent('evt_test_p4_paid', 'payout.paid', { payoutId: 'po_test_z', arrival: NEWER }),
      );

      const row = rowOf(prisma);
      expect(row?.last_payout_stripe_id).toBe('po_test_z');
      expect(row?.stale_after).toBeNull();
    });

    it.each([
      ['a newer payout.paid (the row is written)', NEWER, 'po_test_z'],
      ['an older payout.paid (the row keeps its newer payout)', OLDER, 'po_test_x'],
    ] as const)(
      'on a row read from Stripe an hour ago, %s moves neither stale_after nor refreshed_at',
      async (_what, arrival, keptPayout) => {
        const refreshedAt = new Date(Date.now() - 60 * 60 * 1000);
        const staleAfter = new Date(refreshedAt.getTime() + PAYOUT_SNAPSHOT_TTL_MS);
        const prisma = makePrisma({
          snapshots: [
            {
              id: 'snap_read',
              coach_user_id: COACH,
              stripe_account_id: ACCOUNT,
              readiness_status: 'ready',
              last_payout_stripe_id: 'po_test_x',
              last_payout_status: 'paid',
              last_payout_arrival_at: new Date(AT_X * 1000),
              refreshed_at: refreshedAt,
              stale_after: staleAfter,
            },
          ],
        });
        const { billing } = wire(prisma);

        await billing.handleEvent(
          payoutEvent('evt_test_p4_read', 'payout.paid', { payoutId: 'po_test_z', arrival }),
        );

        const row = rowOf(prisma);
        expect(row?.last_payout_stripe_id).toBe(keptPayout);
        expect(row?.refreshed_at).toEqual(refreshedAt);
        expect(row?.stale_after).toEqual(staleAfter);
      },
    );
  });

  describe('P5: a deleted coach (User.deleted_at set) whose ConnectAccount row stays', () => {
    const deletedWorld = (deleted: boolean): World => ({
      users: [
        {
          id: COACH,
          full_name: 'Robin Example',
          deletion_scheduled_at: new Date('2026-11-01T00:00:00Z'),
          deleted_at: deleted ? new Date('2026-12-01T00:00:00Z') : null,
        },
      ],
    });

    it.each(['payout.failed', 'payout.canceled'] as const)(
      '%s makes no row, sends no alert, completes, and logs ids only',
      async (type) => {
        const prisma = makePrisma(deletedWorld(true));
        const { billing, notifications } = wire(prisma);
        const warn = jest.spyOn(
          (billing as unknown as { logger: { warn: (message: string) => void } }).logger,
          'warn',
        );

        const result = await billing.handleEvent(payoutEvent('evt_test_p5_fail', type));

        expect(result).toEqual(expect.objectContaining({ processed: true }));
        expect(prisma._snapshots).toHaveLength(0);
        expect(prisma.payoutSnapshot.upsert).not.toHaveBeenCalled();
        expect(prisma.payoutSnapshot.create).not.toHaveBeenCalled();
        expect(notifications.createNotification).not.toHaveBeenCalled();
        const lines = warn.mock.calls.map((c) => String(c[0]));
        const skip = lines.find((l) => l.includes(COACH) && l.includes('deleted'));
        expect(skip).toBeDefined();
        expect(skip).toContain('evt_test_p5_fail');
        expect(lines.join('\n')).not.toContain('Robin');
      },
    );

    it('payout.paid makes no row and completes', async () => {
      const prisma = makePrisma(deletedWorld(true));
      const { billing, payoutReadiness } = wire(prisma);
      const logs = [
        jest.spyOn(
          (payoutReadiness as unknown as { logger: { warn: (message: string) => void } }).logger,
          'warn',
        ),
        jest.spyOn(
          (payoutReadiness as unknown as { logger: { log: (message: string) => void } }).logger,
          'log',
        ),
      ];

      const result = await billing.handleEvent(payoutEvent('evt_test_p5_paid', 'payout.paid'));

      expect(result).toEqual(expect.objectContaining({ processed: true }));
      expect(prisma._snapshots).toHaveLength(0);
      expect(prisma.payoutSnapshot.upsert).not.toHaveBeenCalled();
      const lines = logs.flatMap((s) => s.mock.calls.map((c) => String(c[0])));
      expect(lines.some((l) => l.includes(COACH) && l.includes('deleted'))).toBe(true);
      expect(lines.join('\n')).not.toContain('Robin');
    });

    it('a coach in the deletion grace period (deletion_scheduled_at set, deleted_at null) is handled as today', async () => {
      const prisma = makePrisma(deletedWorld(false));
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p5_grace', 'payout.failed'));

      expect(rowOf(prisma)?.last_payout_status).toBe('failed');
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      expect(alerts(notifications)[0].user_id).toBe(COACH);
    });
  });

  it('P6: a readiness refresh records payout X as failed before its payout.failed webhook lands; the coach still gets one alert', async () => {
    const prisma = makePrisma();
    const stripe = stripeListing({
      id: 'po_test_x',
      amount: 5000,
      currency: 'usd',
      status: 'failed',
      arrival_date: AT_X,
      failure_message: 'The bank account has been closed.',
    });
    const { billing, notifications, payoutReadiness } = wire(prisma, stripe);

    // An admin or coach payout-readiness read pulls the failed payout first.
    await payoutReadiness.refresh(COACH, ACCOUNT);
    expect(rowOf(prisma)?.last_payout_status).toBe('failed');
    expect(notifications.createNotification).not.toHaveBeenCalled();

    await billing.handleEvent(payoutEvent('evt_test_p6_a', 'payout.failed'));
    // And a second event id for the same failure still sends no second alert.
    await billing.handleEvent(payoutEvent('evt_test_p6_b', 'payout.failed'));

    expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    const [alert] = alerts(notifications);
    expect(alert.user_id).toBe(COACH);
    expect(alert.kind).toBe(NotificationKind.COACH_ALERT);
    expect(alert.channel).toBe('inapp');
    expect(alert.body).toBe(
      'Bank payout failed: $50.00 did not reach your bank. This bank account cannot take payouts. Add a different bank account in Stripe.',
    );
    expect(alert.payload).toEqual(
      expect.objectContaining({
        event: 'payout_failed',
        stripe_payout_id: 'po_test_x',
        stripe_event_id: 'evt_test_p6_a',
      }),
    );
  });

  describe('P7: one alert per payout', () => {
    it('the same failure under two event ids, one after the other, sends one alert', async () => {
      const prisma = makePrisma();
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p7_a', 'payout.failed'));
      const second = await billing.handleEvent(payoutEvent('evt_test_p7_b', 'payout.failed'));

      expect(second).toEqual(expect.objectContaining({ processed: true }));
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    });

    it('the same event id twice sends one alert (StripeProcessedEvent dedup)', async () => {
      const prisma = makePrisma();
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p7_same', 'payout.canceled'));
      const replay = await billing.handleEvent(payoutEvent('evt_test_p7_same', 'payout.canceled'));

      expect(replay).toEqual(expect.objectContaining({ processed: false, alreadyProcessed: true }));
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    });

    it('a Stripe retry after the transaction failed past the alert sends no second alert', async () => {
      const prisma = makePrisma();
      const { billing, notifications } = wire(prisma);
      prisma._failures.completeWrite = 1;

      await expect(
        billing.handleEvent(payoutEvent('evt_test_p7_retry', 'payout.failed')),
      ).rejects.toThrow('connection lost');
      // The transaction rolled back (no row, no dedup row); the alert stayed.
      expect(prisma._snapshots).toHaveLength(0);
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);

      const retry = await billing.handleEvent(payoutEvent('evt_test_p7_retry', 'payout.failed'));

      expect(retry).toEqual(expect.objectContaining({ processed: true }));
      expect(rowOf(prisma)?.last_payout_status).toBe('failed');
      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
    });

    it('a canceled payout that later reports failed is a different alert (one each)', async () => {
      const prisma = makePrisma();
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p7_c', 'payout.canceled'));
      await billing.handleEvent(payoutEvent('evt_test_p7_f', 'payout.failed'));

      expect(alerts(notifications).map((a) => (a.payload as Row).event)).toEqual([
        'payout_canceled',
        'payout_failed',
      ]);
    });
  });

  describe('P8: the coach comes from ConnectAccount, not from a cached row', () => {
    it('an account whose ConnectAccount names coach A alerts coach A, even when a stale row with that account belongs to coach B', async () => {
      const prisma = makePrisma({
        users: [
          { id: 'coach-a', deleted_at: null },
          { id: 'coach-b', deleted_at: null },
        ],
        accounts: [{ id: 'ca_a', coach_user_id: 'coach-a', stripe_account_id: ACCOUNT }],
        snapshots: [
          {
            id: 'snap_b_stale',
            coach_user_id: 'coach-b',
            stripe_account_id: ACCOUNT,
            last_payout_stripe_id: 'po_test_old',
            last_payout_status: 'paid',
          },
        ],
      });
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p8_a', 'payout.failed'));

      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      expect(alerts(notifications)[0].user_id).toBe('coach-a');
      expect(rowOf(prisma, 'coach-a')?.last_payout_status).toBe('failed');
      expect(rowOf(prisma, 'coach-a')?.stripe_account_id).toBe(ACCOUNT);
      // Coach B's stale row is left as it was.
      expect(rowOf(prisma, 'coach-b')?.last_payout_stripe_id).toBe('po_test_old');
      expect(rowOf(prisma, 'coach-b')?.last_payout_status).toBe('paid');
    });

    it('with no ConnectAccount for the account but a cached row, the coach of that row is alerted as at main', async () => {
      const prisma = makePrisma({
        users: [{ id: 'coach-c', deleted_at: null }],
        accounts: [],
        snapshots: [{ id: 'snap_c', coach_user_id: 'coach-c', stripe_account_id: ACCOUNT }],
      });
      const { billing, notifications } = wire(prisma);

      await billing.handleEvent(payoutEvent('evt_test_p8_c', 'payout.failed'));

      expect(notifications.createNotification).toHaveBeenCalledTimes(1);
      expect(alerts(notifications)[0].user_id).toBe('coach-c');
      expect(rowOf(prisma, 'coach-c')?.last_payout_status).toBe('failed');
    });
  });
});
