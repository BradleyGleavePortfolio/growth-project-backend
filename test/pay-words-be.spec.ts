// PAY-WORDS-BE: four payment answers say what happened, in the app's own words (found by the
// 12-22 payment rehearsal).
// A. A failed one-time payment saves the decline code, never the payment service's sentence, and
//    the coach's Money card never shows that code as the bank's words, nor a renewal's sentence.
// B. A coach action the payment service answers with 409 (the same tap is still running there) is
//    "could not be confirmed", never "nothing changed"; a retry never makes a second refund.
// C. A client's first two buys at once: the one that lost the customer key gets the existing
//    "in progress" answer on both checkouts, never the payment service's text.
// D. The failed payout alert uses the Money page's own reason, with one full stop.
// The payment service is always a double here; nothing leaves this process.
import 'reflect-metadata';
import { HttpException, Logger } from '@nestjs/common';
import type { User } from '@prisma/client';
import type { AuthedRequest } from '../src/auth/auth-request';
import { BillingService } from '../src/billing/billing.service';
import { CheckoutController } from '../src/checkout/checkout.controller';
import { CheckoutService } from '../src/checkout/checkout.service';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { CoachClientPaymentsService } from '../src/checkout/coach-client-payments.service';
import { SubscriptionCheckoutController } from '../src/checkout/subscription-checkout.controller';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { stripeFailure } from '../src/checkout/subscription-errors';
import { CoachMoneyService } from '../src/coach-money/coach-money.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { notificationTableFrom } from './support/notification-table';
import { harness, seedPurchase } from './support/refund-reversal-harness';
import { stub } from './utils/trial-fakes';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const KEY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const NOW = new Date('2026-12-22T03:00:00.000Z');

/** The payment service's text for a key whose first request is still running (409). */
const RAW_409 = 'There is currently another in-progress request using this Idempotent Key.';
const keyInUse = () =>
  new StripeConnectApiError(RAW_409, 409, 'idempotency_key_in_use', 'invalid_request_error');
const refusal = (status: number, code: string | null, type = 'invalid_request_error') =>
  new StripeConnectApiError(`raw provider text ${status}`, status, code, type);

/** What a call settles with: its value, or the refusal's status and body. */
const outcome = (p: Promise<unknown>) =>
  p.then(
    (value) => ({ value }),
    (e: unknown) =>
      e instanceof HttpException ? { status: e.getStatus(), body: e.getResponse() } : { raw: e },
  );

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

// ---------------------------------------------------------------------------
// A. The saved decline and its readers
// ---------------------------------------------------------------------------

const LONG =
  'The provided PaymentMethod has failed authentication. You can provide payment_method_data. '.repeat(
    60,
  );
const DECLINES: Array<[string, unknown, string]> = [
  [
    'a card decline with its code',
    { code: 'card_declined', message: 'Your card was declined.' },
    'card_declined',
  ],
  [
    'a failed bank check (developer text)',
    { code: 'payment_intent_authentication_failure', message: LONG },
    'payment_intent_authentication_failure',
  ],
  ['a message with no code', { message: 'Your card was declined.' }, 'payment_failed'],
  ['a long message with no code', { message: LONG }, 'payment_failed'],
  [
    'a strange code',
    { code: 'Card declined: see ch 12', message: 'Your card was declined.' },
    'payment_failed',
  ],
  ['a code past 64 letters', { code: 'a'.repeat(65), message: 'x' }, 'payment_failed'],
  ['a null code', { code: null, message: 'Your card was declined.' }, 'payment_failed'],
  ['no error at all', undefined, 'payment_failed'],
];

function declineWorld(row: Record<string, unknown>) {
  const prisma = makeFakePrisma();
  prisma._purchases.push({
    id: 'purchase-1',
    client_user_id: CLIENT,
    coach_user_id: COACH,
    package_id: 'pkg-1',
    amount_cents: 1999,
    currency: 'usd',
    billing_type: 'one_time',
    status: 'pending',
    entitlement_active: false,
    trial_started_at: null,
    stripe_payment_intent_id: 'pi_1',
    stripe_subscription_id: null,
    last_error: null,
    created_at: NOW,
    updated_at: NOW,
    ...row,
  });
  const handler: CheckoutWebhookHandlerService = Reflect.construct(CheckoutWebhookHandlerService, [
    prisma,
    {},
    {},
  ]);
  const decline = (error: unknown) =>
    handler.handle(
      {
        id: 'evt_1',
        type: 'payment_intent.payment_failed',
        data: {
          object: {
            id: 'pi_1',
            metadata: { tgp_package_id: 'pkg-1', tgp_client_user_id: CLIENT },
            ...(error ? { last_payment_error: error } : {}),
          },
        },
      },
      prisma,
    );
  return { decline, row: () => prisma._purchases[0] };
}

/** The coach's Money card reason for a purchase that saved `lastError`. */
async function cardReason(lastError: string | null, dunning: unknown = null) {
  const prisma = {
    clientPurchase: {
      findMany: async () => [
        {
          id: 'purchase-1',
          amount_cents: 1999,
          currency: 'usd',
          status: 'payment_failed',
          updated_at: NOW,
          last_error: lastError,
          client: { id: CLIENT, name: 'Test client' },
          package: { name: 'Starter' },
          dunning,
        },
      ],
    },
    chargeDispute: { findMany: async () => [] },
    connectAccount: { findUnique: async () => null },
    user: { findMany: async () => [] },
  };
  const money: CoachMoneyService = Reflect.construct(CoachMoneyService, [prisma]);
  const [item] = (await money.getAttention(COACH)).items;
  return item.failed_payment?.last_failure_reason;
}

describe('A: a failed payment saves the decline code, never the message', () => {
  it.each(DECLINES)('one-time payment, %s', async (_name, error, saved) => {
    const w = declineWorld({});
    await expect(w.decline(error)).resolves.toMatchObject({ claimed: true });
    expect(w.row()).toMatchObject({ status: 'payment_failed', last_error: saved });
  });

  it.each(DECLINES)('first payment of a renewing plan, %s', async (_name, error, saved) => {
    const w = declineWorld({ billing_type: 'recurring', stripe_subscription_id: 'sub_1' });
    await w.decline(error);
    // The attempt stays pending: the client is still in the card sheet.
    expect(w.row()).toMatchObject({ status: 'pending', last_error: saved });
  });

  it('a hosted checkout found by its package and client saves the code too', async () => {
    const w = declineWorld({ stripe_payment_intent_id: null });
    await w.decline({ code: 'expired_card', message: 'Your card has expired.' });
    expect(w.row()).toMatchObject({ status: 'payment_failed', last_error: 'expired_card' });
    expect(w.row().stripe_payment_intent_id).toBe('pi_1');
  });

  it("the coach's Money card never gets the saved code as the bank's words", async () => {
    const w = declineWorld({});
    await w.decline({ code: 'card_declined', message: 'Your card was declined.' });
    expect(await cardReason(w.row().last_error)).toBeNull();
  });

  it.each(['card_declined', 'payment_failed', 'async_payment_failed', 'invoice_payment_failed'])(
    'Money card, saved code %s: no reason line',
    async (code) => {
      expect(await cardReason(code)).toBeNull();
    },
  );

  it('Money card: a sentence saved before this change on a one-time payment still shows', async () => {
    expect(await cardReason('Your card was declined.')).toBe('Your card was declined.');
    expect(await cardReason(null)).toBeNull();
  });

  // COACH-NET-BE item 9: a renewal's card is as silent as a one-time decline's.
  const renewal = (last_failure_reason: string | null) => ({
    status: 'active',
    last_failure_reason,
    attempts: [],
  });

  it.each([
    'Your card has insufficient funds.',
    'charge_disputed',
    'charge_refunded',
    'card_declined',
  ])('Money card, a renewal whose dunning row holds "%s": no reason line', async (reason) => {
    expect(await cardReason('card_declined', renewal(reason))).toBeNull();
  });

  it("Money card, a renewal whose purchase still holds the provider's sentence: no reason line", async () => {
    expect(await cardReason('Your card was declined.', renewal(null))).toBeNull();
    expect(await cardReason('Your card was declined.', renewal('charge_disputed'))).toBeNull();
  });
});

// ---------------------------------------------------------------------------
// B. A coach's payment actions
// ---------------------------------------------------------------------------

const ACTIONS = ['refund', 'pause', 'resume', 'cancel'] as const;
type Action = (typeof ACTIONS)[number];
const coach = stub<User>({ id: COACH, role: 'coach' });
const CHARGE = 'ch_p1';

const unconfirmed = (action: Action) => ({
  status: 503,
  body: {
    code: 'PAYMENT_ACTION_UNCONFIRMED',
    error: 'PAYMENT_ACTION_UNCONFIRMED',
    message: `The ${action} could not be confirmed. Pull down to refresh before trying again: anything that went through shows on this plan.`,
  },
});
const refused = (action: Action) => ({
  status: 409,
  body: {
    code: 'STRIPE_REFUSED',
    error: 'STRIPE_REFUSED',
    message: `The payment provider refused the ${action}, so nothing changed. Pull down to refresh this client.`,
  },
});

function coachPayments(args: {
  refunds: unknown;
  stripe?: unknown;
  billing?: unknown;
  refundRows?: () => Array<Record<string, unknown>>;
}) {
  const plan = () => ({
    id: 'p1',
    client_user_id: CLIENT,
    coach_user_id: COACH,
    package_id: 'pkg-1',
    amount_cents: 4900,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    entitlement_active: true,
    current_period_end: null,
    access_expires_at: null,
    cancel_at_period_end: false,
    source: null,
    created_at: NOW,
    updated_at: NOW,
    stripe_subscription_id: 'sub_1',
    package: { name: 'Monthly coaching' },
    dunning: null,
    settlements: [
      {
        stripe_charge_id: CHARGE,
        currency: 'usd',
        gross_cents: 4900,
        refunded_cents: 0,
        dispute_withdrawn_cents: 0,
        created_at: NOW,
      },
    ],
    refunds: args.refundRows?.() ?? [],
  });
  const audit = { write: jest.fn(async () => undefined) };
  const service: CoachClientPaymentsService = Reflect.construct(CoachClientPaymentsService, [
    { clientPurchase: { findMany: async () => [plan()] }, user: { findMany: async () => [] } },
    args.stripe ?? { retrieveSubscription: async () => ({ id: 'sub_1', pause_collection: null }) },
    args.refunds,
    args.billing ?? {},
    { resolveHeadCoachId: async () => null },
    audit,
  ]);
  return { service, audit };
}

/** One coach action whose payment-service call fails with `err`. */
function failingAction(action: Action, err: unknown) {
  const fail = jest.fn(async () => Promise.reject(err));
  const paused = action === 'resume' ? { behavior: 'void' } : null;
  const { service, audit } = coachPayments({
    refunds: { createAdminRefund: fail },
    billing: { cancelPlan: fail },
    stripe: {
      retrieveSubscription: async () => ({ id: 'sub_1', pause_collection: paused }),
      pauseSubscriptionCollection: fail,
      resumeSubscriptionCollection: fail,
    },
  });
  const run =
    action === 'refund'
      ? service.refund(coach, CLIENT, 'p1', { idempotency_key: KEY_A })
      : service[action](coach, CLIENT, 'p1', KEY_A);
  return { run, fail, audit };
}

describe('B: a coach action still running at the payment service is not "nothing changed"', () => {
  it.each(ACTIONS)('%s answered 409: could not be confirmed', async (action) => {
    const w = failingAction(action, keyInUse());
    expect(await outcome(w.run)).toEqual(unconfirmed(action));
    expect(w.fail).toHaveBeenCalledTimes(1);
    expect(w.audit.write).not.toHaveBeenCalled();
  });

  it.each(
    ACTIONS.flatMap((action) => [
      [action, 400, refusal(400, 'charge_already_refunded'), refused(action)] as const,
      [action, 402, refusal(402, 'card_declined', 'card_error'), refused(action)] as const,
      [action, 429, refusal(429, 'rate_limit'), unconfirmed(action)] as const,
      [action, 500, refusal(500, null, 'api_error'), unconfirmed(action)] as const,
    ]),
  )('%s answered %i reads as before', async (action, _status, err, answer) => {
    expect(await outcome(failingAction(action, err).run)).toEqual(answer);
  });

  /** Real refund service over real rows; the payment service keeps keys and runs one at a time. */
  function refundWorld() {
    const h = harness();
    seedPurchase(h.db, 'p1', NOW);
    h.db.state.clientPurchase[0].coach_user_id = COACH;
    h.db.state.clientPurchase[0].billing_type = 'one_time';
    const kept = new Map<string, { id: string; amount: number; status: string }>();
    const running = new Set<string>();
    let finish: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      finish = resolve;
    });
    const createRefund = jest.fn(async (args: { amount: number; idempotencyKey: string }) => {
      const done = kept.get(args.idempotencyKey);
      if (done) return done;
      if (running.has(args.idempotencyKey)) throw keyInUse();
      running.add(args.idempotencyKey);
      await gate;
      const made = { id: `re_${kept.size + 1}`, amount: args.amount, status: 'succeeded' };
      kept.set(args.idempotencyKey, made);
      running.delete(args.idempotencyKey);
      return made;
    });
    Object.assign(Reflect.get(h.svc, 'stripe'), { createRefund });
    const rows = () => h.db.state.chargeRefund;
    const { service } = coachPayments({ refunds: h.svc, refundRows: rows });
    const tap = (amount: number) =>
      outcome(
        service.refund(coach, CLIENT, 'p1', {
          idempotency_key: KEY_A,
          charge_id: CHARGE,
          amount_cents: amount,
        }),
      );
    return { tap, finish: () => finish(), kept, rows, createRefund };
  }

  it('two taps on a part refund at once: one refund, and trying again returns that same one', async () => {
    const w = refundWorld();
    const first = w.tap(2000);
    expect(await w.tap(2000)).toEqual(unconfirmed('refund'));
    w.finish();
    const done = expect.objectContaining({ amount_cents: 2000, status: 'succeeded' });
    expect(await first).toEqual({ value: expect.objectContaining({ refund: done }) });
    // The phone keeps its key for the same amount, so the retry is the same request.
    expect(await w.tap(2000)).toEqual({ value: expect.objectContaining({ refund: done }) });
    expect([...w.kept.values()]).toEqual([{ id: 're_1', amount: 2000, status: 'succeeded' }]);
    expect(w.rows().map((r) => [r.stripe_refund_id, r.amount_cents])).toEqual([['re_1', 2000]]);
  });

  it('two taps on a full refund at once: trying again is refused before the payment service', async () => {
    const w = refundWorld();
    const first = w.tap(4900);
    expect(await w.tap(4900)).toEqual(unconfirmed('refund'));
    w.finish();
    await first;
    const sent = w.createRefund.mock.calls.length;
    expect(await w.tap(4900)).toMatchObject({
      status: 409,
      body: { code: 'REFUND_AMOUNT_TOO_LARGE' },
    });
    expect(w.createRefund).toHaveBeenCalledTimes(sent);
    expect(w.rows().map((r) => r.amount_cents)).toEqual([4900]);
  });
});

// ---------------------------------------------------------------------------
// C. A client's first two buys at once
// ---------------------------------------------------------------------------

const IN_PROGRESS = {
  status: 503,
  body: {
    code: 'PAYMENT_IN_PROGRESS',
    error: 'PAYMENT_IN_PROGRESS',
    message: 'This plan is still being set up. Give it a few seconds, then try again.',
  },
};
const req = stub<AuthedRequest>({ user: { id: CLIENT } });

/** Both checkouts for real behind their controllers; this client has never bought anything. */
function firstBuyWorld() {
  const prisma = makeFakePrisma();
  prisma._users.push(
    { id: CLIENT, email: 'client-email', name: 'Client', role: 'student', coach_id: COACH },
    { id: COACH, email: 'coach-email', name: 'Sam', role: 'coach', coach_id: null },
  );
  const pkg = (id: string, over: Record<string, unknown>) => ({
    id,
    coach_id: COACH,
    name: id,
    amount_cents: 4900,
    currency: 'usd',
    interval: 'month',
    interval_count: 1,
    trial_days: 0,
    is_active: true,
    archived_at: null,
    published_at: NOW,
    requires_contract: false,
    ...over,
  });
  prisma._packages.push(
    pkg('once', { billing_type: 'one_time', interval: null }),
    pkg('monthly', { billing_type: 'recurring' }),
  );
  prisma._accounts.push({
    coach_user_id: COACH,
    stripe_account_id: 'acct_coach',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    disabled_reason: null,
    deauthorized_at: null,
  });
  prisma.connectCustomer.create = jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
    prisma._customers.push({ ...data });
    return { ...data };
  });
  prisma.clientPurchase.delete = jest.fn(({ where }: { where: { id: string } }) =>
    prisma.clientPurchase.deleteMany({ where }),
  );
  const stripe = makeFakeStripe();
  const running = new Set<string>();
  stripe.createCustomer = jest.fn(async (args: { idempotencyKey: string }) => {
    if (running.has(args.idempotencyKey)) throw keyInUse();
    running.add(args.idempotencyKey);
    await new Promise((resolve) => setTimeout(resolve, 20));
    running.delete(args.idempotencyKey);
    return { id: 'cus_first' };
  });
  let made = 0;
  stripe.createPaymentIntent = jest.fn(async () => {
    made += 1;
    return { id: `pi_${made}`, client_secret: `pi_${made}_secret_x` };
  });
  stripe.retrievePaymentIntent = jest.fn(async (id: string) => ({
    id,
    status: 'requires_payment_method',
  }));
  const packages = {
    getById: async (id: string) => prisma._packages.find((p: { id: string }) => p.id === id),
  };
  const fees = {
    planFor: async () => ({
      application_fee_cents: 98,
      head_coach_split_cents: 0,
      head_coach_id: null,
    }),
  };
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    prisma,
    stripe,
    packages,
    { ready: true },
    fees,
    { evaluate: async () => ({ ok: true }) },
  ]);
  jest.spyOn(checkout, 'ensurePriceForPackage').mockResolvedValue('monthly-plan');
  const subscriptions: SubscriptionCheckoutService = Reflect.construct(
    SubscriptionCheckoutService,
    [prisma, stripe, packages, { ready: true }, fees, checkout],
  );
  const oneTime = new CheckoutController(checkout);
  const renewing = new SubscriptionCheckoutController(subscriptions);
  const buy = {
    once: (key: string) =>
      outcome(oneTime.createPaymentIntent(req, { package_id: 'once', idempotency_key: key })),
    monthly: (key: string) =>
      outcome(
        renewing.createSubscriptionIntent(req, { package_id: 'monthly', idempotency_key: key }),
      ),
  };
  return { prisma, stripe, buy };
}

describe('C: the first two buys of a client at once', () => {
  it.each(['once', 'monthly'] as const)(
    '%s: one starts, the other reads "in progress", and trying again works',
    async (kind) => {
      const w = firstBuyWorld();
      const [a, b] = await Promise.all([w.buy[kind](KEY_A), w.buy[kind](KEY_B)]);
      expect(a).toEqual({
        value: expect.objectContaining({ client_secret: 'pi_1_secret_x' }),
      });
      expect(b).toEqual(IN_PROGRESS);
      expect(w.prisma._customers).toHaveLength(1);
      expect(w.prisma._purchases).toHaveLength(1);

      expect(await w.buy[kind](KEY_B)).toEqual({
        value: expect.objectContaining({ client_secret: expect.any(String) }),
      });
      // The customer is known now, so no key is raced again and none is made twice.
      expect(w.stripe.createCustomer).toHaveBeenCalledTimes(2);
      expect(w.prisma._customers).toHaveLength(1);
    },
  );

  it.each(['createSubscription', 'createEphemeralKey'] as const)(
    'a renewing plan whose %s key is still in use: in progress, then the same key finishes it once',
    async (call) => {
      const w = firstBuyWorld();
      w.stripe[call].mockRejectedValueOnce(keyInUse());
      expect(await w.buy.monthly(KEY_A)).toEqual(IN_PROGRESS);
      expect(await w.buy.monthly(KEY_A)).toEqual({
        value: expect.objectContaining({ client_secret: 'pi_1_secret_x' }),
      });
      expect(w.stripe._subs.size).toBe(1);
    },
  );

  const oneTimeRoutes = (err: unknown) => {
    const fail = async () => Promise.reject(err);
    const c = new CheckoutController(
      stub<CheckoutService>({
        createCheckoutForClient: fail,
        createPaymentIntentForClient: fail,
      }),
    );
    return [
      outcome(c.createSession(req, { package_id: 'once' })),
      outcome(c.createPaymentIntent(req, { package_id: 'once', idempotency_key: KEY_A })),
    ];
  };

  it('payment-intent and the hosted checkout both answer a key in use with "in progress"', async () => {
    expect(await Promise.all(oneTimeRoutes(keyInUse()))).toEqual([IN_PROGRESS, IN_PROGRESS]);
  });

  const OTHERS: Array<[string, StripeConnectApiError]> = [
    ['400 key kept for other parameters', refusal(400, null, 'idempotency_error')],
    ['402 card declined', refusal(402, 'card_declined', 'card_error')],
    ['409 with another code', refusal(409, 'resource_already_exists')],
    ['409 with no code', refusal(409, null)],
    ['429 rate limit', refusal(429, 'rate_limit')],
    ['503 timeout', refusal(503, 'request_timeout', 'api_connection_error')],
  ];

  it.each(OTHERS)('one-time checkouts, %s: the answer is unchanged', async (_name, err) => {
    const before = {
      status: err.httpStatus,
      body: { error: 'STRIPE_CHECKOUT_ERROR', message: err.message, stripeCode: err.stripeCode },
    };
    expect(await Promise.all(oneTimeRoutes(err))).toEqual([before, before]);
  });

  it.each(OTHERS)('renewing checkout, %s: the answer is unchanged', async (_name, err) => {
    for (const thrown of [err, stripeFailure(err), stripeFailure(err, true)]) {
      const c = new SubscriptionCheckoutController(
        stub<SubscriptionCheckoutService>({
          createSubscriptionIntent: async () => Promise.reject(thrown),
        }),
      );
      await expect(
        c.createSubscriptionIntent(req, { package_id: 'monthly', idempotency_key: KEY_A }),
      ).rejects.toBe(thrown);
    }
  });

  it('Keep plan with a key in use keeps its own answer (it starts no plan)', async () => {
    const thrown = stripeFailure(keyInUse());
    const c = new SubscriptionCheckoutController(
      stub<SubscriptionCheckoutService>({ resumePlan: async () => Promise.reject(thrown) }),
    );
    await expect(c.resumePlan(req, 'purchase-1', { idempotency_key: KEY_A })).rejects.toBe(thrown);
  });
});

// ---------------------------------------------------------------------------
// D. The failed payout alert
// ---------------------------------------------------------------------------

async function payoutAlert(type: 'payout.failed' | 'payout.canceled', failure: object) {
  const snapshot: Record<string, unknown> = {
    id: 'snap-1',
    coach_user_id: COACH,
    stripe_account_id: 'acct_coach',
    last_payout_stripe_id: null,
    last_payout_status: null,
    currency: 'usd',
  };
  const createNotification = jest.fn(async (_n: Record<string, unknown>) => undefined);
  const prisma: Record<string, unknown> = {
    stripeProcessedEvent: {
      findUnique: async () => null,
      create: async () => ({}),
      updateMany: async () => ({ count: 1 }),
    },
    connectAccount: { findUnique: async () => null },
    payoutSnapshot: {
      findFirst: async () => snapshot,
      updateMany: async ({ data }: { data: object }) => {
        Object.assign(snapshot, data);
        return { count: 1 };
      },
    },
    notification: notificationTableFrom(createNotification),
  };
  prisma.$transaction = async (run: (tx: unknown) => Promise<unknown>) => run(prisma);
  const billing: BillingService = Reflect.construct(BillingService, [
    prisma,
    { capture: jest.fn(), identify: jest.fn() },
    { write: jest.fn(async () => undefined) },
    undefined,
    undefined,
    undefined,
    undefined,
    undefined,
    { createNotification },
  ]);
  await billing.handleEvent(
    stub({
      id: 'evt_payout',
      type,
      account: 'acct_coach',
      data: { object: { id: 'po_1', amount: 5000, currency: 'usd', ...failure } },
    }),
  );
  expect(createNotification).toHaveBeenCalledTimes(1);
  return { alert: createNotification.mock.calls[0][0], snapshot };
}

describe('D: the failed payout alert says why in the words of the Money page', () => {
  const FIRST = 'Bank payout failed: $50.00 did not reach your bank.';
  const RAW = 'The bank account has been closed.';
  it.each([
    [
      'a known code',
      { failure_code: 'account_closed', failure_message: RAW },
      `${FIRST} This bank account cannot take payouts. Add a different bank account in Stripe.`,
    ],
    [
      'an unknown code',
      { failure_code: 'brand_new_code', failure_message: RAW },
      `${FIRST} The payout failed. Open Stripe for details. Reference: brand_new_code.`,
    ],
    [
      'a message with no code',
      { failure_code: null, failure_message: RAW },
      `${FIRST} The payout failed. Open Stripe for details.`,
    ],
    ['no reason at all', {}, `${FIRST} The payout failed. Open Stripe for details.`],
  ])('%s', async (_name, failure, body) => {
    const { alert } = await payoutAlert('payout.failed', failure);
    expect(alert.body).toBe(body);
    expect(alert.body).not.toMatch(/\.\./);
  });

  it('the payload and the saved failure stay as they were', async () => {
    const failure = { failure_code: 'account_closed', failure_message: RAW };
    const { alert, snapshot } = await payoutAlert('payout.failed', failure);
    expect(alert.payload).toEqual({
      event: 'payout_failed',
      stripe_payout_id: 'po_1',
      stripe_event_id: 'evt_payout',
      stripe_account_id: 'acct_coach',
      amount_cents: 5000,
      currency: 'usd',
      ...failure,
    });
    expect(snapshot.last_payout_failure_message).toBe(`account_closed: ${RAW}`);
  });

  it.each([
    ['no reason', {}, 'Bank payout was canceled: $50.00 did not reach your bank.'],
    [
      'a code',
      { failure_code: 'account_closed' },
      'Bank payout was canceled: $50.00 did not reach your bank. Reason: account_closed.',
    ],
  ])('a canceled payout with %s keeps its present words', async (_name, failure, body) => {
    expect((await payoutAlert('payout.canceled', failure)).alert.body).toBe(body);
  });
});
