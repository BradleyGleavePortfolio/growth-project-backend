// TWO-SHEETS-BE (#ALM-E166) - once a one-time package is paid, the client's other open payment for
// it closes. A client can hold the same package open on two phones: two keys, two PaymentIntents,
// and before this both could be paid (rehearsal comment 7935940166: charged twice for one package).
//
// The real CheckoutService starts and replays every sheet, the real webhook handler records the
// payment, and the real PurchaseSplitHandlerService runs after the commit and in the 15-minute
// settlement sweep. Stripe is a double that refuses to cancel a paid or processing payment.
import { HttpException, Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import * as Sentry from '@sentry/node';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { CheckoutService } from '../src/checkout/checkout.service';
import { PurchaseSplitHandlerService } from '../src/checkout/purchase-split-handler.service';
import {
  StripeConnectApiError,
  StripeConnectApiService,
} from '../src/connect/stripe-connect-api.service';
import { makeFakePrisma, matchWhere } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

jest.mock('@sentry/node', () => ({
  ...jest.requireActual('@sentry/node'),
  captureMessage: jest.fn(),
}));

type Row = Record<string, any>;
const [CLIENT, OTHER_CLIENT, COACH, OTHER_COACH] = ['client-1', 'client-2', 'coach-1', 'coach-2'];
const [K1, K2, K3, K4] = ['key-1', 'key-2', 'key-3', 'key-4'];
const MINUTE = 60_000;
const LONG_AGO = new Date('2026-10-01');
const PACKAGES = ['pkg-a', 'pkg-b'].map((id) => ({
  id,
  coach_id: COACH,
  name: id,
  amount_cents: 1999,
  currency: 'usd',
  billing_type: 'one_time',
  is_active: true,
  archived_at: null,
  published_at: LONG_AGO,
  requires_contract: false,
}));
const refused = (status: string) =>
  new StripeConnectApiError(
    `This payment has a status of ${status}.`,
    400,
    'payment_intent_unexpected_state',
    'invalid_request_error',
  );
const missing = () =>
  new StripeConnectApiError('No such object', 404, 'resource_missing', 'invalid_request_error');
const stripeDown = () =>
  new StripeConnectApiError(
    'Stripe did not answer',
    503,
    'request_timeout',
    'api_connection_error',
  );
const later = (ms: number) => jest.setSystemTime(new Date(Date.now() + ms));
/** MONEY-ALERTS-BE: the key of a close asked now. It changes every 15 minutes, as the sweep runs. */
const closeKey = (id: string) => `close-attempt-${id}-t${Math.floor(Date.now() / (15 * MINUTE))}`;

function world() {
  const prisma = makeFakePrisma();
  for (const id of [CLIENT, OTHER_CLIENT, COACH, OTHER_COACH]) {
    const role = id.startsWith('coach') ? 'coach' : 'student';
    const coach_id = role === 'coach' ? null : COACH;
    const email = `${id}@example.com`;
    prisma._users.push({ id, email, name: id, role, coach_id, created_at: LONG_AGO });
  }
  prisma._packages.push(...PACKAGES);
  prisma._accounts.push({
    coach_user_id: COACH,
    stripe_account_id: 'acct_1',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
  });
  // The three tables the shared double does not have.
  const fanouts: Row[] = [];
  const web: Row[] = [];
  const markers = new Set<string>();
  const purchaseOf = (f: Row) => prisma._purchases.find((p: Row) => p.id === f.purchase_id);
  prisma.purchaseFanout = {
    findUnique: jest.fn(
      async ({ where }: Row) => fanouts.find((f) => f.purchase_id === where.purchase_id) ?? null,
    ),
    findMany: jest.fn(async ({ where: { purchase, ...own } }: Row) =>
      fanouts
        .filter((f) => matchWhere(f, own) && matchWhere(purchaseOf(f), purchase))
        .map((f) => ({ ...f, purchase: { ...purchaseOf(f) } })),
    ),
  };
  prisma.guestCheckout = {
    findUnique: async ({ where }: Row) => web.find((g) => matchWhere(g, where)) ?? null,
    // PAY-ONCE-2-BE: a web payment that waits for its account step.
    findFirst: async ({ where }: Row) => web.find((g) => matchWhere(g, where)) ?? null,
    findMany: async ({ where }: Row) => web.filter((g) => matchWhere(g, where)),
    updateMany: async ({ where, data }: Row) => {
      const hits = web.filter((g) => matchWhere(g, where));
      hits.forEach((g) => Object.assign(g, data));
      return { count: hits.length };
    },
  };
  prisma.dripResolverMarker = {
    createMany: async ({ data: [{ purpose, purchase_id }] }: Row) => {
      const count = markers.has(purpose + purchase_id) ? 0 : 1;
      markers.add(purpose + purchase_id);
      return { count };
    },
  };

  const objects = new Map<string, Row>();
  const get = async (id: string) => {
    const hit = objects.get(id);
    if (!hit) throw missing();
    return { ...hit };
  };
  const stop = (from: string[], to: string) =>
    jest.fn(async (id: string, _key: string) => {
      const { status } = await get(id);
      if (!from.includes(status)) throw refused(status);
      objects.get(id)!.status = to;
      return get(id);
    });
  let made = 0;
  const stripe = {
    createPaymentIntent: jest.fn(async () => {
      const id = `pi_${(made += 1)}`;
      objects.set(id, { id, client_secret: `${id}_secret_x`, status: 'requires_payment_method' });
      return get(id);
    }),
    retrievePaymentIntent: jest.fn(get),
    cancelPaymentIntent: stop(['requires_payment_method', 'requires_action'], 'canceled'),
    retrieveCheckoutSession: jest.fn(get),
    expireCheckoutSession: stop(['open'], 'expired'),
    createEphemeralKey: jest.fn(async () => ({ secret: 'ephemeral_secret_x' })),
  };

  // Reflect.construct keeps the partial doubles untyped without a banned cast.
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    prisma,
    stripe,
    { getById: async (id: string) => PACKAGES.find((p) => p.id === id) ?? null },
    { ready: true },
    { planFor: async () => ({ application_fee_cents: 39, head_coach_split_cents: 0 }) },
    { evaluate: async () => ({ ok: true }) },
  ]);
  jest.spyOn(checkout, 'ensureCustomer').mockResolvedValue(stub({ stripe_customer_id: 'cus_1' }));
  const settled = { status: 'settled', ledger_entries: 3, transfers_enqueued: 1 };
  const settlements = {
    settleCharge: jest.fn(async () => settled),
    settlePurchase: jest.fn(async () => []),
    runSettlementSweep: jest.fn(async () => ({ settled: 0 })),
  };
  const transfers = { findDueTransfers: jest.fn(async () => []) };
  const splits: PurchaseSplitHandlerService = Reflect.construct(PurchaseSplitHandlerService, [
    prisma,
    stripe,
    {},
    {},
    transfers,
    settlements,
  ]);
  /** The activation row, written once in the payment's own transaction. */
  const activated = async ({ id }: { id: string }) => {
    if (!fanouts.some((f) => f.purchase_id === id)) {
      const fanout = { purchase_id: id, created_at: new Date() };
      fanouts.push(fanout);
      Object.assign(purchaseOf(fanout), { fanout }); // the rule of the hour reads it from here
    }
  };
  const handler: CheckoutWebhookHandlerService = Reflect.construct(CheckoutWebhookHandlerService, [
    prisma,
    stripe,
    splits,
    undefined,
    undefined,
    { onPurchaseEntitled: activated },
  ]);

  /** The pay tap on one phone: its key, its own card sheet. */
  const open = (key: string, package_id = 'pkg-a', client = CLIENT) =>
    checkout.createPaymentIntentForClient(client, { package_id, idempotency_key: key });
  const row = (key: string, client = CLIENT): ClientPurchase =>
    prisma._purchases.find((r: Row) => r.idempotency_key === `pi-${client}-${key}`);
  const card = (key: string, status: string) => {
    objects.get(row(key).stripe_payment_intent_id ?? '')!.status = status;
  };
  /** Any other purchase row, as another path left it. */
  const seed = (id: string, over: Row = {}): Row => {
    const made: Row = { ...row(K1), id, idempotency_key: id, created_at: new Date(), ...over };
    prisma._purchases.push(made);
    return made;
  };
  /** The webhook transaction records the payment; what it left for after the commit comes back. */
  const record = async (key: string) => {
    card(key, 'succeeded');
    later(1);
    const object = { id: row(key).stripe_payment_intent_id };
    const event = { id: `evt_${key}`, type: 'payment_intent.succeeded', data: { object } };
    const res = await handler.handle(stub(event), prisma, undefined);
    later(1);
    return async () => {
      if (res.deferredSplit) await handler.runDeferredSplit(res.deferredSplit);
    };
  };
  const pay = async (key: string) => (await record(key))();
  const sweep = (opts?: { deadlineAt?: number }) => splits.runTransferSweeper(new Date(), opts);
  const statuses = (...keys: string[]) => keys.map((key) => row(key).status);
  return {
    ...{ prisma, stripe, objects, web, settlements, transfers, splits, activated },
    ...{ open, row, card, seed, record, pay, sweep, statuses },
  };
}
/** Two phones, one package: both card sheets open. */
async function twoSheets() {
  const w = world();
  await w.open(K1);
  await w.open(K2);
  later(MINUTE);
  return w;
}

const answer = (p: Promise<unknown>) =>
  p.then(
    () => 'started',
    (e: unknown) =>
      e instanceof HttpException ? Reflect.get(Object(e.getResponse()), 'error') : e,
  );
const CLOSED = {
  status: 'expired',
  entitlement_active: false,
  stripe_client_secret: null,
  stripe_ephemeral_key: null,
};
const PAID = { status: 'paid', entitlement_active: true };
const alerts = () => jest.mocked(Sentry.captureMessage).mock.calls;
let lines: string[];
const told = (code: string) => lines.filter((l) => l.includes(code));

beforeEach(() => {
  jest.mocked(Sentry.captureMessage).mockClear();
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
  });
  jest.setSystemTime(new Date('2026-12-22T12:00:00.000Z'));
  lines = [];
  for (const level of ['error', 'warn', 'log'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation((...args: unknown[]) => {
      lines.push(String(args[0]));
    });
  }
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

/** Three payments can be recorded in six orders. */
const ORDERS = [
  [K1, K2, K3],
  [K1, K3, K2],
  [K2, K1, K3],
  [K2, K3, K1],
  [K3, K1, K2],
  [K3, K2, K1],
] as const;

describe('TWO-SHEETS-BE - one is paid, the others close', () => {
  it('s1 two sheets, one paid: the other payment is canceled at Stripe, its row ends without credentials, and its key answers PAYMENT_CHECKOUT_CLOSED; the same event again changes nothing', async () => {
    const w = await twoSheets();
    await w.pay(K1);
    await w.pay(K1);
    expect(w.row(K1)).toMatchObject(PAID);
    expect(w.stripe.cancelPaymentIntent.mock.calls).toEqual([['pi_2', closeKey(w.row(K2).id)]]);
    expect(w.row(K2)).toMatchObject(CLOSED);
    expect(await answer(w.open(K2))).toBe('PAYMENT_CHECKOUT_CLOSED');
    expect(alerts()).toHaveLength(0);
  });

  it('s2 three sheets (one of them declined before), one paid: both others close', async () => {
    const w = await twoSheets();
    await w.open(K3);
    w.row(K3).status = 'payment_failed';
    later(MINUTE);
    await w.pay(K2);
    expect(w.row(K2)).toMatchObject(PAID);
    for (const key of [K1, K3]) {
      expect(w.row(key)).toMatchObject(CLOSED);
      expect(await answer(w.open(key))).toBe('PAYMENT_CHECKOUT_CLOSED');
    }
  });

  it('s3 a buy started more than an hour after the payment is a second buy: the sweep leaves it open, and paying it alerts nobody', async () => {
    const w = await twoSheets();
    await w.pay(K1);
    later(61 * MINUTE);
    expect(await answer(w.open(K3))).toBe('started');
    later(MINUTE);
    w.row(K1).updated_at = new Date(); // the paid row is written again later, for another reason
    await w.sweep();
    expect(w.row(K3)).toMatchObject({ status: 'pending', stripe_client_secret: 'pi_3_secret_x' });
    expect(w.objects.get('pi_3')).toMatchObject({ status: 'requires_payment_method' });
    await w.pay(K3);
    expect(w.statuses(K1, K2, K3)).toEqual(['paid', 'expired', 'paid']);
    expect(alerts()).toHaveLength(0);
  });

  it('s4 another package, another coach, another client, a monthly attempt and a purchase in force are untouched, and a monthly payment or a free one closes nothing', async () => {
    const w = await twoSheets();
    await w.open(K3, 'pkg-b');
    await w.open(K4, 'pkg-a', OTHER_CLIENT);
    const pi = (id: string) => {
      w.objects.set(id, { id, status: 'requires_payment_method' });
      return { stripe_checkout_session_id: id, stripe_payment_intent_id: id };
    };
    const rest = [
      w.row(K3),
      w.row(K4, OTHER_CLIENT),
      w.seed('theirs', { ...pi('pi_t'), coach_user_id: OTHER_COACH }),
      w.seed('monthly', { ...pi('pi_m'), billing_type: 'recurring' }),
      w.seed('renewing', { ...pi('pi_r'), stripe_subscription_id: 'sub_1' }),
      w.seed('in-force', { ...pi('pi_f'), entitlement_active: true }),
    ];
    later(MINUTE);
    for (const over of [
      { billing_type: 'recurring' },
      { stripe_subscription_id: 'sub_9' },
      { status: 'active' },
      { amount_cents: 0 },
    ]) {
      const purchase = { ...w.row(K1), ...PAID, id: 'plan', updated_at: new Date(), ...over };
      await w.splits.onChargeSucceeded({ purchase, invoice_charge_id: 'ch_1' });
    }
    expect(w.statuses(K1, K2)).toEqual(['pending', 'pending']);
    await w.pay(K1);
    await w.sweep();
    expect(w.stripe.cancelPaymentIntent.mock.calls.map((c) => c[0])).toEqual(['pi_2']);
    expect(rest.map((r) => r.status)).toEqual(Array(6).fill('pending'));
  });

  it('s5 a refund of the paid one does not reopen the closed one', async () => {
    const w = await twoSheets();
    await w.pay(K1);
    Object.assign(w.row(K1), { status: 'refunded', entitlement_active: false });
    later(MINUTE);
    await w.sweep();
    expect(w.row(K2)).toMatchObject(CLOSED);
    expect(await answer(w.open(K2))).toBe('PAYMENT_CHECKOUT_CLOSED');
  });
});

describe('TWO-SHEETS-BE - Stripe decides', () => {
  it('d1 the other one is already paid: no row changes, one ids-only line and one alert; its own event settles it and nobody is told twice', async () => {
    const w = await twoSheets();
    w.card(K2, 'succeeded');
    const [purchase_id, paid_twice_id] = [w.row(K1).id, w.row(K2).id];
    const before = { ...w.row(K2) };
    await w.pay(K1);
    expect(w.row(K2)).toEqual(before);
    expect(w.stripe.cancelPaymentIntent).not.toHaveBeenCalled();
    later(MINUTE);
    await w.sweep();
    await w.pay(K2);
    expect(w.row(K2)).toMatchObject(PAID);
    await w.sweep();
    expect(alerts()).toEqual([
      [
        'one-time package paid twice',
        {
          level: 'error',
          fingerprint: ['one-time-paid-twice', paid_twice_id],
          tags: { code: 'ONE_TIME_PAID_TWICE' },
          extra: {
            purchase_id,
            paid_twice_id,
            paid_twice_kind: 'purchase',
            runbook: 'docs/runbooks/money-alerts.md',
          },
        },
      ],
    ]);
    expect(told('ONE_TIME_PAID_TWICE')).toEqual([
      `ONE_TIME_PAID_TWICE alert=true purchase=${purchase_id} paid_twice=${paid_twice_id}`,
    ]);
  });

  it('d2 the other one is processing: no row changes and nobody is alerted; if it ends unpaid, the sweep closes it', async () => {
    const w = await twoSheets();
    w.card(K2, 'processing');
    const before = { ...w.row(K2) };
    await w.pay(K1);
    expect(w.row(K2)).toEqual(before);
    expect(w.stripe.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(alerts()).toHaveLength(0);
    w.card(K2, 'requires_payment_method');
    later(15 * MINUTE);
    await w.sweep();
    expect(w.row(K2)).toMatchObject(CLOSED);
  });

  it.each(['canceled', 'unknown'])(
    'd3 the other one is already %s at Stripe: it can never charge, so its row closes with no cancel call',
    async (status) => {
      const w = await twoSheets();
      if (status === 'unknown') w.objects.delete('pi_2');
      else w.card(K2, status);
      await w.pay(K1);
      expect(w.stripe.cancelPaymentIntent).not.toHaveBeenCalled();
      expect(w.row(K2)).toMatchObject(CLOSED);
    },
  );

  it.each([
    ['succeeded', 1],
    ['processing', 0],
  ])(
    'd4 the other one turns %s between the read and the cancel: the refused cancel changes no row (alerts: %i)',
    async (status, count) => {
      const w = await twoSheets();
      const before = { ...w.row(K2) };
      w.stripe.cancelPaymentIntent.mockImplementationOnce(async () => {
        w.card(K2, status);
        throw refused(status);
      });
      await w.pay(K1);
      expect(w.stripe.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(w.row(K2)).toEqual(before);
      expect(alerts()).toHaveLength(count);
    },
  );

  it.each([
    ['is paid', PAID],
    ['is paid and refunded', { status: 'refunded' }],
    ['has another payment', { stripe_checkout_session_id: 'pi_new' }],
  ])(
    'd5 between the cancel and our write the row %s: it is never overwritten',
    async (_name, landed) => {
      const w = await twoSheets();
      w.stripe.cancelPaymentIntent.mockImplementationOnce(async () => {
        Object.assign(w.row(K2), landed);
        return { status: 'canceled' };
      });
      await w.pay(K1);
      expect(w.stripe.cancelPaymentIntent).toHaveBeenCalledTimes(1);
      expect(w.row(K2)).toMatchObject({ status: 'pending', ...landed });
    },
  );
});

describe('TWO-SHEETS-BE - the paid purchase never waits on it', () => {
  it('p1 Stripe down during the close: the purchase stays paid and settled, no row changes, one line without free text, and the sweep closes them later', async () => {
    const w = await twoSheets();
    await w.open(K3);
    later(MINUTE);
    const run = await w.record(K1);
    const down = jest.fn(async () => {
      throw stripeDown();
    });
    const read = w.stripe.retrievePaymentIntent.getMockImplementation()!;
    w.stripe.retrievePaymentIntent.mockImplementation((id) => (id === 'pi_1' ? read(id) : down()));
    await run();
    expect(w.row(K1)).toMatchObject(PAID);
    expect(w.statuses(K2, K3)).toEqual(['pending', 'pending']);
    expect(down).toHaveBeenCalledTimes(1); // an outage ends the pass: nothing else waits on it
    expect(told('CLOSE_OTHER_ATTEMPT_DEFERRED')).toEqual([
      expect.stringContaining('reason=stripe:api_connection_error:503:request_timeout;'),
    ]);
    expect(alerts()).toHaveLength(0);
    w.stripe.retrievePaymentIntent.mockImplementation(read);
    later(15 * MINUTE);
    await w.sweep();
    expect(w.statuses(K2, K3)).toEqual(['expired', 'expired']);
  });

  it('p2 a cancel Stripe refuses while the payment is still open: that row stays, the others still close, and the sweep asks again under the same key', async () => {
    const w = await twoSheets();
    await w.open(K3);
    later(MINUTE);
    w.stripe.cancelPaymentIntent.mockRejectedValueOnce(refused('unclear'));
    await w.pay(K1);
    expect(w.statuses(K2, K3).sort()).toEqual(['expired', 'pending']);
    expect(told('CLOSE_OTHER_ATTEMPT_DEFERRED')).toHaveLength(1);
    await w.sweep();
    expect(w.statuses(K2, K3)).toEqual(['expired', 'expired']);
    const keys = w.stripe.cancelPaymentIntent.mock.calls.map((c) => c[1]);
    expect(keys).toHaveLength(3);
    expect(new Set(keys).size).toBe(2);
  });

  it('p3 the coach is paid first; a failed settlement does not stop the close, and a failed close does not stop the settlement', async () => {
    const w = await twoSheets();
    await w.record(K1);
    const args = { purchase: { ...w.row(K1) }, invoice_charge_id: 'ch_1' };
    w.settlements.settleCharge.mockImplementationOnce(async () => {
      expect(w.row(K2).status).toBe('pending');
      throw new Error('settlement failed');
    });
    await expect(w.splits.onChargeSucceeded(args)).rejects.toThrow('settlement failed');
    expect(w.row(K2)).toMatchObject(CLOSED);
    w.prisma.purchaseFanout.findUnique.mockRejectedValue(new Error('database gone'));
    const paid = { charge_id: 'ch_1', ledger_entries: 3, transfer_enqueued: true };
    await expect(w.splits.onChargeSucceeded(args)).resolves.toEqual(paid);
  });

  it('p4 the two paid events together: both stay paid, nothing is canceled, and one alert names the second', async () => {
    const w = await twoSheets();
    const runs = [await w.record(K1), await w.record(K2)];
    await Promise.all(runs.map((run) => run()));
    await w.sweep();
    expect(w.statuses(K1, K2)).toEqual(['paid', 'paid']);
    expect(w.stripe.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(alerts().map((c) => Reflect.get(Object(c[1]), 'extra'))).toEqual([
      {
        purchase_id: w.row(K1).id,
        paid_twice_id: w.row(K2).id,
        paid_twice_kind: 'purchase',
        runbook: 'docs/runbooks/money-alerts.md',
      },
    ]);
  });

  it('p5 the sweep: transfers go first, an attempt still being set up waits for its payment id, the time budget is kept, and a failure never fails the sweep', async () => {
    const w = await twoSheets();
    const none = { stripe_payment_intent_id: null };
    const late = w.seed('late', { ...none, stripe_checkout_session_id: 'pi-reserved-late' });
    later(MINUTE);
    await w.pay(K1);
    w.objects.set('pi_late', { id: 'pi_late', status: 'requires_action' });
    Object.assign(late, {
      stripe_checkout_session_id: 'pi_late',
      stripe_payment_intent_id: 'pi_late',
    });
    await w.sweep({ deadlineAt: Date.now() });
    w.transfers.findDueTransfers.mockImplementationOnce(async () => {
      expect(late.status).toBe('pending');
      return [];
    });
    await w.sweep();
    expect(late).toMatchObject(CLOSED);
    w.prisma.purchaseFanout.findMany.mockRejectedValue(new Error('database gone'));
    await expect(w.sweep()).resolves.toMatchObject({ attempted: 0, failed: 0 });
  });

  // MONEY-ALERTS-2-BE: Stripe waits for our answer here, so the close has 10 seconds.
  it('p6 Stripe reads but never answers a cancel: right after a payment only one is waited for', async () => {
    const w = world();
    for (const key of [K1, K2, K3, K4]) await w.open(key);
    later(MINUTE);
    w.stripe.cancelPaymentIntent.mockImplementation(async () => {
      later(10_000);
      throw stripeDown();
    });
    const run = await w.record(K1);
    const before = Date.now();
    await run();
    expect(Date.now() - before).toBeLessThanOrEqual(20_000);
  });

  it('p7 Stripe answers every cancel, 4 seconds each: no new one starts after 10 seconds, and the sweep closes the rest', async () => {
    const w = world();
    const others = [K2, K3, K4, 'key-5', 'key-6'];
    for (const key of [K1, ...others]) await w.open(key);
    later(MINUTE);
    const cancel = w.stripe.cancelPaymentIntent.getMockImplementation()!;
    w.stripe.cancelPaymentIntent.mockImplementation(async (id, key) => {
      later(4_000);
      return cancel(id, key);
    });
    const run = await w.record(K1);
    const before = Date.now();
    await run();
    expect(Date.now() - before).toBe(12_000);
    expect(w.statuses(...others).filter((s) => s === 'pending')).toHaveLength(2);
    later(15 * MINUTE);
    await w.sweep();
    expect(w.statuses(K1, ...others)).toEqual(['paid', ...Array(5).fill('expired')]);
  });

  it.each(ORDERS)(
    'p8 three payments, all recorded before the first close runs, as %s, %s, %s: two alerts, and both name the first one as the payment to keep',
    async (first, ...others) => {
      const w = await twoSheets();
      await w.open(K3);
      later(MINUTE);
      const runs = [await w.record(first)];
      for (const key of others) runs.push(await w.record(key));
      for (const run of runs) await run();
      await w.sweep();
      expect(w.statuses(K1, K2, K3)).toEqual(['paid', 'paid', 'paid']);
      const ids = alerts().map((c) => Reflect.get(Object(c[1]), 'extra'));
      expect(ids.map((x) => x.purchase_id)).toEqual([w.row(first).id, w.row(first).id]);
      expect(ids.map((x) => x.paid_twice_id)).toEqual(others.map((key) => w.row(key).id));
    },
  );

  it.each(ORDERS)(
    'p9 three payments, each closed right after it is recorded, as %s, %s, %s: the two alerts can name different payments to keep, and giving back each paid_twice_id still leaves the first one paid',
    async (...keys) => {
      const w = await twoSheets();
      await w.open(K3);
      later(MINUTE);
      // The database promises no order: here the newest payment is read first.
      const read = w.prisma.purchaseFanout.findMany.getMockImplementation();
      w.prisma.purchaseFanout.findMany.mockImplementation(async (args: Row) =>
        (await read(args)).reverse(),
      );
      for (const key of keys) w.card(key, 'processing');
      for (const key of keys) await w.pay(key);
      await w.sweep();
      const [first, second, third] = keys.map((key) => w.row(key).id);
      const ids = alerts().map((c) => Reflect.get(Object(c[1]), 'extra'));
      expect(ids.map((x) => [x.purchase_id, x.paid_twice_id]).sort()).toEqual(
        [
          [first, second],
          [second, third],
        ].sort(),
      );
    },
  );
});

describe('TWO-SHEETS-BE - the other open forms of the same buy', () => {
  it.each([
    ['open', 'unpaid', 'expired', 0],
    ['expired', 'unpaid', 'expired', 0],
    ['complete', 'unpaid', 'pending', 0],
    ['complete', 'paid', 'pending', 1],
  ])(
    'f1 a hosted checkout that is %s and %s: its row reads %s (alerts: %i)',
    async (status, payment_status, after, count) => {
      const w = await twoSheets();
      const ids = { stripe_checkout_session_id: 'cs_h', stripe_payment_intent_id: null };
      const hosted = w.seed('hosted', ids);
      w.objects.set('cs_h', { id: 'cs_h', status, payment_status });
      later(MINUTE);
      await w.pay(K1);
      const key = ['cs_h', closeKey('hosted')];
      expect(w.stripe.expireCheckoutSession.mock.calls).toEqual(status === 'open' ? [key] : []);
      expect(hosted.status).toBe(after);
      expect(alerts()).toHaveLength(count);
    },
  );

  it('f2 the hosted checkout is the one paid: the open card sheets close', async () => {
    const w = await twoSheets();
    const hosted = w.seed('hosted', { ...PAID, stripe_checkout_session_id: 'cs_h' });
    await w.activated({ id: 'hosted' });
    later(1);
    await w.splits.onChargeSucceeded({ purchase: stub(hosted), invoice_charge_id: 'ch_1' });
    expect(w.statuses(K1, K2)).toEqual(['expired', 'expired']);
  });

  const webPay = (w: ReturnType<typeof world>, id: string, over: Row = {}): Row => {
    const pi = `pi_${id}`;
    w.objects.set(pi, { id: pi, status: 'requires_action' });
    w.web.push({
      id,
      package_id: 'pkg-a',
      guest_email: `${CLIENT}@example.com`,
      stripe_payment_intent_id: pi,
      stripe_subscription_id: null,
      status: 'pending',
      created_at: new Date(),
      expires_at: new Date(Date.now() + 1440 * MINUTE),
      ...over,
    });
    return w.web[w.web.length - 1];
  };

  it('f3 the same client on the web pay page (the email of the account): that payment is canceled and its key is spent; anyone else is left alone', async () => {
    const w = await twoSheets();
    const mine = [webPay(w, 'w1'), webPay(w, 'w2', { status: 'failed' })];
    const others = [
      webPay(w, 'w3', { guest_email: 'someone@example.com' }),
      webPay(w, 'w4', { created_at: new Date('2026-09-30') }),
      webPay(w, 'w5', { package_id: 'pkg-b' }),
      webPay(w, 'w6', { stripe_subscription_id: 'sub_w' }),
    ];
    later(MINUTE);
    await w.pay(K1);
    const at = (rows: Row[]) =>
      rows.map((g) => [g.status, w.objects.get(g.stripe_payment_intent_id)?.status]);
    expect(at(mine)).toEqual(Array(2).fill(['failed', 'canceled']));
    expect(mine.map((g) => g.expires_at)).toEqual([new Date(), new Date()]);
    expect(at(others)).toEqual(Array(4).fill(['pending', 'requires_action']));
  });

  it('f3 a web payment claimed as paid between the cancel and our write keeps its row', async () => {
    const w = await twoSheets();
    const g = webPay(w, 'w1');
    later(MINUTE);
    w.stripe.cancelPaymentIntent.mockImplementation(async () => {
      g.status = 'paid';
      return { status: 'canceled' };
    });
    await w.pay(K1);
    expect(g.status).toBe('paid');
  });

  /** The web conversion commits the purchase, then the settle hook runs. */
  const converted = async (w: ReturnType<typeof world>, id = 'w1', client = CLIENT) => {
    later(1);
    const [ref, purchase] = [`pi_${id}`, `from-${id}`];
    const ids = { stripe_checkout_session_id: `guest_pi_${ref}`, stripe_payment_intent_id: ref };
    w.seed(purchase, { ...ids, ...PAID, client_user_id: client });
    w.web.find((g) => g.id === id)!.status = 'converted';
    later(1);
    await w.activated({ id: purchase });
    later(1);
    await w.splits.settleGuestPurchaseByPaymentIntent(ref);
  };

  it('f4 the web pay page is the one paid: the open card sheets close', async () => {
    const w = await twoSheets();
    webPay(w, 'w1');
    await converted(w);
    expect(w.statuses(K1, K2)).toEqual(['expired', 'expired']);
    expect(alerts()).toHaveLength(0);
  });

  it.each([
    ['is already paid at Stripe when the sheet is recorded', 'succeeded', 'w1'],
    ['goes through after the sheet is recorded', 'processing', 'w1'],
  ])('f5 a web payment that %s: told once', async (_name, status, paid_twice_id) => {
    const w = await twoSheets();
    webPay(w, 'w1');
    w.objects.get('pi_w1')!.status = status;
    later(MINUTE);
    await w.pay(K1);
    expect(w.web[0].status).toBe('pending');
    await converted(w);
    await w.sweep();
    expect(alerts().map((c) => Reflect.get(Object(c[1]), 'extra'))).toEqual([
      {
        purchase_id: w.row(K1).id,
        paid_twice_id,
        paid_twice_kind: 'web_checkout',
        runbook: 'docs/runbooks/money-alerts.md',
      },
    ]);
  });

  // PAY-ONCE-3-BE: a buyer with no account sent the web form twice. The first payment makes the
  // account, so the other form is as old as the account or older.
  const BUYER = { id: 'client-new', email: 'new@example.com' };
  /** Two tabs, no account: forms w1 and w2, both card forms open. */
  async function twoTabs() {
    const w = world();
    await w.open(K1); // another client's sheet: the double copies its row for every new purchase
    const tab = (id: string, over: Row = {}) => {
      later(1);
      return webPay(w, id, { guest_email: BUYER.email, ...over });
    };
    tab('w1');
    tab('w2');
    later(MINUTE);
    const account = () => {
      const user = { ...BUYER, name: 'Ann', role: 'student', coach_id: COACH };
      w.prisma._users.push({ ...user, created_at: new Date() });
      return w.prisma._users[w.prisma._users.length - 1];
    };
    /** The card went through in one tab; the webhook makes the account and records the purchase. */
    const recorded = async (id: string) => {
      w.objects.get(`pi_${id}`)!.status = 'succeeded';
      if (!w.prisma._users.some((u: Row) => u.id === BUYER.id)) account();
      await converted(w, id, BUYER.id);
    };
    const at = (id: string) => {
      const g = w.web.find((x) => x.id === id)!;
      return [g.status, w.objects.get(g.stripe_payment_intent_id)?.status];
    };
    return { ...w, w, tab, account, recorded, at };
  }
  const OPEN = ['pending', 'requires_action'];
  const ENDED = ['failed', 'canceled'];

  it.each([
    ['w1', 'w2'],
    ['w2', 'w1'],
  ])(
    'g1 two tabs, no account, %s is paid: %s is canceled at Stripe first, then its row ends and its key is spent; nobody is alerted',
    async (paid, other) => {
      const t = await twoTabs();
      const same = webPay(t.w, 'w3', { guest_email: BUYER.email });
      expect(same.created_at).toEqual(t.account().created_at); // as old as the account, to the millisecond
      const cancel = t.stripe.cancelPaymentIntent.getMockImplementation()!;
      t.stripe.cancelPaymentIntent.mockImplementation(async (id, key) => {
        expect(t.at(id.slice('pi_'.length))[0]).toBe('pending');
        return cancel(id, key);
      });
      await t.recorded(paid);
      expect([t.at(other), t.at('w3')]).toEqual([ENDED, ENDED]);
      for (const g of t.web.filter((x) => x.id !== paid)) expect(g.expires_at).toEqual(new Date());
      expect(t.at(paid)).toEqual(['converted', 'succeeded']);
      expect(alerts()).toHaveLength(0);
    },
  );

  it('g2 left alone: another email, another package, a subscription, a payment that went through and waits for its account, a form that is still being set up, and one sent after the purchase was recorded', async () => {
    const t = await twoTabs();
    t.tab('o1', { guest_email: 'someone@example.com' });
    t.tab('o2', { package_id: 'pkg-b' });
    t.tab('o3', { stripe_subscription_id: 'sub_w' });
    for (const [id, status] of [
      ['p1', 'paid'],
      ['p2', 'conversion_failed_retryable'],
    ]) {
      t.tab(id, { status });
      t.objects.get(`pi_${id}`)!.status = 'succeeded';
    }
    // Sent, but Stripe has made no payment for it yet: ended here, the payment made next stays open.
    t.tab('setup', { stripe_payment_intent_id: 'pending_setup' });
    await t.recorded('w1');
    t.tab('late');
    later(MINUTE);
    await t.sweep();
    expect(t.stripe.cancelPaymentIntent.mock.calls.map((c) => c[0])).toEqual(['pi_w2']);
    expect(['o1', 'o2', 'o3', 'late'].map(t.at)).toEqual(Array(4).fill(OPEN));
    expect(t.at('setup')).toEqual(['pending', undefined]);
    expect([t.at('p1'), t.at('p2')]).toEqual([
      ['paid', 'succeeded'],
      ['conversion_failed_retryable', 'succeeded'],
    ]);
    expect(alerts()).toHaveLength(0);
  });

  it.each([
    ['paid in the app', { stripe_checkout_session_id: 'pi_app' }],
    ['paid on the hosted page', { stripe_checkout_session_id: 'cs_app' }],
    [
      'carries the web mark, but no web form has its payment',
      { stripe_checkout_session_id: 'guest_pi_x' },
    ],
  ])(
    'g3 somebody typed this email before its owner had an account, and the purchase %s: that form stays open, for nobody proved whose it is',
    async (_name, ids) => {
      const t = await twoTabs();
      t.account();
      later(1);
      const over = {
        ...ids,
        ...PAID,
        client_user_id: BUYER.id,
        stripe_payment_intent_id: 'pi_app',
      };
      const purchase = t.seed('app', over);
      await t.activated({ id: 'app' });
      later(1);
      await t.splits.onChargeSucceeded({ purchase: stub(purchase), invoice_charge_id: 'ch_1' });
      await t.sweep();
      expect([t.at('w1'), t.at('w2')]).toEqual([OPEN, OPEN]);
      expect(t.stripe.cancelPaymentIntent).not.toHaveBeenCalled();
    },
  );

  it('g4 the other tab is being confirmed at the bank: it is left alone and nobody is alerted; once it went through too, one alert names it', async () => {
    const t = await twoTabs();
    t.objects.get('pi_w2')!.status = 'processing';
    await t.recorded('w1');
    await t.sweep();
    expect(t.at('w2')).toEqual(['pending', 'processing']);
    expect(t.stripe.cancelPaymentIntent).not.toHaveBeenCalled();
    expect(alerts()).toHaveLength(0);
    await t.recorded('w2');
    await t.sweep();
    expect(alerts().map((c) => Reflect.get(Object(c[1]), 'extra'))).toEqual([
      {
        purchase_id: 'from-w1',
        paid_twice_id: 'w2',
        paid_twice_kind: 'web_checkout',
        runbook: 'docs/runbooks/money-alerts.md',
      },
    ]);
  });

  it('g5 the bank says no to the other tab after all: the next sweep closes it', async () => {
    const t = await twoTabs();
    t.objects.get('pi_w2')!.status = 'processing';
    await t.recorded('w1');
    t.objects.get('pi_w2')!.status = 'requires_payment_method';
    later(15 * MINUTE);
    await t.sweep();
    expect(t.at('w2')).toEqual(ENDED);
    expect(alerts()).toHaveLength(0);
  });

  it('g6 the buyer changed the email of the account before paying, and Stripe is down when the payment is recorded: the forms wait, and the sweep closes the one with the old email and the one with the new', async () => {
    const t = await twoTabs();
    t.account().email = 'moved@example.com';
    t.tab('w3', { guest_email: 'moved@example.com' });
    later(1);
    t.stripe.retrievePaymentIntent.mockRejectedValueOnce(stripeDown());
    await t.recorded('w1');
    expect([t.at('w2'), t.at('w3')]).toEqual([OPEN, OPEN]);
    expect(told('CLOSE_OTHER_ATTEMPT_DEFERRED')).toHaveLength(1);
    later(15 * MINUTE);
    await t.sweep();
    expect([t.at('w2'), t.at('w3')]).toEqual([ENDED, ENDED]);
  });

  it('g7 the first tab was paid but its account could never be made, and the buyer paid again: told once', async () => {
    const t = await twoTabs();
    t.objects.get('pi_w2')!.status = 'succeeded';
    t.web[1].status = 'conversion_failed_terminal';
    await t.recorded('w1');
    await t.sweep();
    expect(t.at('w2')).toEqual(['conversion_failed_terminal', 'succeeded']);
    expect(alerts().map((c) => Reflect.get(Object(c[1]), 'extra'))).toEqual([
      expect.objectContaining({ purchase_id: 'from-w1', paid_twice_id: 'w2' }),
    ]);
  });
});

describe('MONEY-ALERTS-BE - one bad answer from Stripe does not keep a payment open', () => {
  const DAY = 24 * 60 * MINUTE;
  const stripeError = () => new StripeConnectApiError('Server error', 500, null, 'api_error');
  const askedFor = (w: ReturnType<typeof world>) =>
    w.stripe.cancelPaymentIntent.mock.calls.map((c) => c[0]);

  /**
   * Stripe keeps its first answer to a key for 24 hours, an error included. `first` says what the
   * first ask about a payment runs into before Stripe does any work on it.
   */
  function savesAnswers(w: ReturnType<typeof world>, first: Record<string, () => Error>) {
    const met = new Set<string>();
    for (const name of ['cancelPaymentIntent', 'expireCheckoutSession'] as const) {
      const work = w.stripe[name].getMockImplementation()!;
      const saved = new Map<string, { at: number; answer: Promise<Row> }>();
      w.stripe[name].mockImplementation((id, key) => {
        const hit = saved.get(key);
        if (hit && Date.now() - hit.at < DAY) return hit.answer;
        const fails = first[id] && !met.has(id);
        met.add(id);
        const answer = fails ? Promise.reject<Row>(first[id]()) : work(id, key);
        answer.catch(() => undefined);
        saved.set(key, { at: Date.now(), answer });
        return answer;
      });
    }
  }

  /** Clients who each paid on one phone and still have a sheet open: what a sweep finds, in order. */
  async function waiting(count: number) {
    const w = world();
    await w.open(K1);
    const open: Row[] = [];
    for (let n = 1; n <= count; n += 1) {
      const client = { client_user_id: `client-w${n}` };
      const pi = (id: string) => ({ stripe_checkout_session_id: id, stripe_payment_intent_id: id });
      w.objects.set(`pi_w${n}`, { id: `pi_w${n}`, status: 'requires_payment_method' });
      later(1);
      open.push(w.seed(`open-${n}`, { ...client, ...pi(`pi_w${n}`) }));
      later(1);
      w.seed(`paid-${n}`, { ...client, ...pi(`pi_p${n}`), ...PAID });
      later(1);
      await w.activated({ id: `paid-${n}` });
    }
    const reads = () =>
      w.stripe.retrievePaymentIntent.mock.calls.filter(([id]) => id.startsWith('pi_w'));
    const looked = () => w.prisma.purchaseFanout.findUnique.mock.calls.map((c: Row) => c[0]);
    return { ...w, w, open, reads, looked, left: () => open.map((r) => r.status) };
  }

  it.each(['card sheet', 'hosted checkout'])(
    'k1 one 500 on the close of a %s: the next sweep closes it, 15 minutes later and not a day later',
    async (form) => {
      const w = await twoSheets();
      const ids = { stripe_checkout_session_id: 'cs_h', stripe_payment_intent_id: null };
      const other = form === 'card sheet' ? w.row(K2) : w.seed('hosted', ids);
      w.objects.set('cs_h', { id: 'cs_h', status: 'open', payment_status: 'unpaid' });
      savesAnswers(w, { pi_2: stripeError, cs_h: stripeError });
      later(1);
      await w.pay(K1);
      expect(other.status).toBe('pending');
      later(15 * MINUTE);
      await w.sweep();
      expect(other).toMatchObject(CLOSED);
      expect(alerts()).toHaveLength(0);
    },
  );

  it('k2 a close refused as processing, then the card is declined: the next sweep closes it', async () => {
    const w = await twoSheets();
    savesAnswers(w, {
      pi_2: () => {
        w.card(K2, 'processing');
        return refused('processing');
      },
    });
    await w.pay(K1);
    expect(w.row(K2).status).toBe('pending');
    w.card(K2, 'requires_payment_method');
    later(15 * MINUTE);
    await w.sweep();
    expect(w.row(K2)).toMatchObject(CLOSED);
  });

  it('k3 another closer cancels it between our read and our ask: the refused second cancel ends the row and alerts nobody', async () => {
    const w = await twoSheets();
    savesAnswers(w, {
      pi_2: () => {
        w.card(K2, 'canceled');
        return refused('canceled');
      },
    });
    await w.pay(K1);
    expect(askedFor(w)).toEqual(['pi_2']);
    expect(w.row(K2)).toMatchObject(CLOSED);
    expect(alerts()).toHaveLength(0);
  });

  it('k4 closes that fail with a 500 hold back nobody: the clients behind them close in the same sweep, the failed ones in the next', async () => {
    const all = await waiting(4);
    savesAnswers(all.w, { pi_w1: stripeError, pi_w2: stripeError, pi_w3: stripeError });
    await all.sweep();
    expect(all.left()).toEqual(['pending', 'pending', 'pending', 'expired']);
    expect(told('CLOSE_OTHER_ATTEMPT_DEFERRED')).toEqual(
      [1, 2, 3].map((n) => expect.stringContaining(`purchase=paid-${n} attempt=open-${n} reason=`)),
    );
    later(15 * MINUTE);
    await all.sweep();
    expect(all.left()).toEqual(Array(4).fill('expired'));
  });

  it('k5 a payment Stripe cannot read now and then does not end the sweep: only two in a row do', async () => {
    const all = await waiting(5);
    const read = all.stripe.retrievePaymentIntent.getMockImplementation()!;
    all.stripe.retrievePaymentIntent.mockImplementation(async (id) => {
      if (['pi_w1', 'pi_w3', 'pi_w5'].includes(id)) throw stripeDown();
      return read(id);
    });
    await all.sweep();
    expect(all.left()).toEqual(['pending', 'expired', 'pending', 'expired', 'pending']);
  });

  it('k6 an outage ends the sweep after two payments, the clients in between with nothing open do not hide it, and the sweep after it closes them all', async () => {
    const all = await waiting(5);
    all.open[1].status = 'expired'; // client 2 has nothing open: Stripe is not asked about it
    const read = all.stripe.retrievePaymentIntent.getMockImplementation()!;
    all.stripe.retrievePaymentIntent.mockImplementation(async () => {
      throw stripeDown();
    });
    await all.sweep();
    expect(all.reads().map((c) => c[0])).toEqual(['pi_w1', 'pi_w3']);
    expect(all.looked()).toHaveLength(3); // nor is our database read for the ones behind
    all.stripe.retrievePaymentIntent.mockImplementation(read);
    later(15 * MINUTE);
    await all.sweep();
    expect(all.left()).toEqual(Array(5).fill('expired'));
  });

  it('k7 our database gone in the middle of the sweep ends it the same way', async () => {
    const all = await waiting(4);
    all.prisma.purchaseFanout.findUnique.mockRejectedValue(new Error('database gone'));
    await expect(all.sweep()).resolves.toMatchObject({ failed: 0 });
    expect(all.looked()).toHaveLength(2);
    expect(all.reads()).toHaveLength(0);
  });

  it.each([
    [400, 4, 'expired'],
    [409, 4, 'expired'],
    [429, 2, 'pending'],
  ])(
    'k8 three payments in a row whose read Stripe turns down with a %i: %i are asked about, and the client behind them reads %s',
    async (http, asked, last) => {
      const all = await waiting(4);
      const read = all.stripe.retrievePaymentIntent.getMockImplementation()!;
      all.stripe.retrievePaymentIntent.mockImplementation(async (id) => {
        if (id !== 'pi_w4') throw new StripeConnectApiError('No', http, null, 'x');
        return read(id);
      });
      await all.sweep();
      expect(all.reads()).toHaveLength(asked);
      expect(all.left()).toEqual(['pending', 'pending', 'pending', last]);
    },
  );

  it('k9 our database goes away while a closed payment is written: that is the first of two, so the sweep ends at the next payment', async () => {
    const all = await waiting(4);
    const { clientPurchase, purchaseFanout } = all.prisma;
    const [write, look] = [clientPurchase.updateMany, purchaseFanout.findUnique];
    const [works, looks] = [write.getMockImplementation(), look.getMockImplementation()];
    write.mockImplementation(async () => {
      look.mockRejectedValue(new Error('database gone'));
      throw new Error('database gone');
    });
    await all.sweep();
    expect(all.looked()).toHaveLength(2);
    expect(all.left()).toEqual(Array(4).fill('pending'));
    write.mockImplementation(works);
    look.mockImplementation(looks);
    later(15 * MINUTE);
    await all.sweep();
    expect(all.left()).toEqual(Array(4).fill('expired'));
  });

  it('k10 the 10 seconds after a payment are not for the sweep: five closes of 4 seconds each fit in one', async () => {
    const all = await waiting(5);
    const cancel = all.stripe.cancelPaymentIntent.getMockImplementation()!;
    all.stripe.cancelPaymentIntent.mockImplementation(async (id, key) => {
      later(4_000);
      return cancel(id, key);
    });
    await all.sweep();
    expect(all.left()).toEqual(Array(5).fill('expired'));
  });

  it('n1 the time budget runs out during one close: the next payment in the list is not started', async () => {
    const all = await waiting(2);
    const deadlineAt = Date.now() + MINUTE;
    const read = all.stripe.retrievePaymentIntent.getMockImplementation()!;
    all.stripe.retrievePaymentIntent.mockImplementation(async (id) => {
      later(2 * MINUTE);
      return read(id);
    });
    await all.sweep({ deadlineAt });
    expect(all.left()).toEqual(['expired', 'pending']);
    expect(all.looked()).toEqual([expect.objectContaining({ where: { purchase_id: 'paid-1' } })]);
  });

  it('n2 the first of two payments is already refunded when the second is recorded: nobody is told to refund again', async () => {
    const w = await twoSheets();
    await w.record(K1);
    const second = await w.record(K2);
    Object.assign(w.row(K1), { status: 'refunded', entitlement_active: false });
    await second();
    await w.sweep();
    expect(w.statuses(K1, K2)).toEqual(['refunded', 'paid']);
    expect(alerts()).toHaveLength(0);
  });

  it.each([
    [71, 'expired'],
    [73, 'pending'],
  ])(
    'n3 a payment left open is tried for 3 days: %i hours later it reads %s',
    async (hours, end) => {
      const all = await waiting(1);
      later(hours * 60 * MINUTE);
      await all.sweep();
      expect(all.left()).toEqual([end]);
    },
  );
});

describe('TWO-SHEETS-BE - the two Stripe calls', () => {
  it.each([
    ['cancelPaymentIntent', 'pi_1', '/payment_intents/pi_1/cancel'],
    ['expireCheckoutSession', 'cs_1', '/checkout/sessions/cs_1/expire'],
  ])('c1 %s posts to Stripe under the key it is given', async (method, id, path) => {
    const api = new StripeConnectApiService();
    const post = jest.fn(async () => ({ id }));
    Reflect.set(api, 'post', post);
    const call: unknown = Reflect.get(api, method);
    if (typeof call !== 'function') throw new Error(`no ${method} on the Stripe client`);
    await call.call(api, id, 'close-attempt-x');
    expect(post).toHaveBeenCalledWith(path, {}, 'close-attempt-x');
  });
});
