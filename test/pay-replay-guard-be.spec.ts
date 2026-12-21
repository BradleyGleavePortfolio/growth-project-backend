// PAY-REPLAY-GUARD-BE (#ALM-E130, #ALM-E128 item 23) — a reopened payment gets a fresh card key, and
// never pays while another payment with that coach is unclear.
//
// OR-1221-J1 part 2: a client taps Buy, closes the card sheet, keeps that screen open for more than
// an hour and taps Buy again. The same-key replay handed back the ephemeral key stored on the
// attempt, which Stripe expires after about an hour, so the sheet failed on every retry from that
// screen. A replay now mints a new key for the stored customer under the attempt's first key (R19;
// createEphemeralKey adds its 30-minute bucket, b#1317), stores it and returns it with the stored
// client secret.
//
// LO-1090-1 follow-up 1 and N2: a replay of an open attempt, and the payment-intent resume, hand
// back a payable secret only while no OTHER attempt of this client with that coach may still charge
// (the existing 503 PAYMENT_IN_PROGRESS otherwise), and the hold comes before the new mint.
//
// Both checkouts run for real here, on one Stripe double whose ephemeral key mint answers a new key
// each time (Stripe across a bucket edge), with the subscription checkout built on the real
// CheckoutService as the app wires them.
import { HttpException } from '@nestjs/common';
import type { ClientPurchase, CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const OTHER_COACH = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-21T12:00:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;
const KEY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
// The Idempotency-Key each checkout's first answer minted its card key with (R19).
const ONE_TIME_EPHKEY = (key: string) => `stripe-idempotency-${CLIENT}-${key}-ephkey`;
const RENEWING_EPHKEY = (key: string) => `tgp-sub-${CLIENT}-${key}-ephkey`;

function pkg(id: string, over: Record<string, unknown> = {}): CoachPackage {
  return stub<CoachPackage>({
    id,
    coach_id: COACH,
    name: `Plan ${id}`,
    description: null,
    amount_cents: 4900,
    currency: 'usd',
    billing_type: 'recurring',
    interval: 'month',
    interval_count: 1,
    recurring_amount_cents: null,
    recurring_interval: null,
    recurring_interval_count: null,
    recurring_stripe_price_id: null,
    stripe_price_id: null,
    duration_periods: null,
    trial_days: 0,
    is_active: true,
    archived_at: null,
    published_at: new Date('2026-09-01'),
    requires_contract: false,
    contract_template_id: null,
    created_at: new Date('2026-09-01'),
    ...over,
  });
}
const once = { billing_type: 'one_time', interval: null };
// Coach C sells two renewing plans and two one-time packages; the client's former coach sells one.
const SUB_A = pkg('pkg-sub-a');
const SUB_B = pkg('pkg-sub-b', { amount_cents: 7900 });
const ONCE_A = pkg('pkg-once-a', { ...once, amount_cents: 9900 });
const ONCE_B = pkg('pkg-once-b', { ...once, amount_cents: 1900 });
const THEIRS = pkg('pkg-theirs', { ...once, coach_id: OTHER_COACH, amount_cents: 2900 });
// FIX-1320-1: three more one-time packages of coach C, for the five-attempt cases (LS-1320-1 B2).
const ONCE_C = pkg('pkg-once-c', { ...once, amount_cents: 2100 });
const ONCE_D = pkg('pkg-once-d', { ...once, amount_cents: 2200 });
const ONCE_E = pkg('pkg-once-e', { ...once, amount_cents: 2300 });

/** What a start hands the phone's card sheet (both checkouts). */
interface Sheet {
  client_secret: string;
  ephemeral_key: string;
  customer_id: string;
  mode?: string;
  purchase_id?: string;
  subscription_id?: string;
}

function world() {
  const prisma = makeFakePrisma();
  prisma._users.push(
    { id: CLIENT, email: 'client-email', name: 'Client', role: 'student', coach_id: COACH },
    { id: COACH, email: 'coach-email', name: 'Sam', role: 'coach', coach_id: null },
    { id: OTHER_COACH, email: 'other-email', name: 'Alex', role: 'coach', coach_id: null },
  );
  prisma._packages.push(
    ...[SUB_A, SUB_B, ONCE_A, ONCE_B, THEIRS, ONCE_C, ONCE_D, ONCE_E].map((p) => ({ ...p })),
  );
  orderAsPostgres(prisma);
  for (const coach of [COACH, OTHER_COACH]) {
    prisma._accounts.push({
      coach_user_id: coach,
      stripe_account_id: `acct_${coach.slice(0, 4)}`,
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      disabled_reason: null,
      deauthorized_at: null,
    });
  }
  // One Stripe for both checkouts, as in the app; PaymentIntents keep a status a spec can move.
  const stripe = makeFakeStripe();
  const intents = new Map<string, { id: string; client_secret: string; status: string }>();
  stripe.createPaymentIntent = jest.fn(async () => {
    const id = `pi_once_${intents.size + 1}`;
    const pi = { id, client_secret: `${id}_secret_x`, status: 'requires_payment_method' };
    intents.set(id, pi);
    return { ...pi };
  });
  stripe.retrievePaymentIntent = jest.fn(async (id: string) => {
    const pi = intents.get(id);
    if (!pi) throw new Error('no such payment intent');
    return { ...pi };
  });
  // Every mint is a new key: what Stripe answers once the saved first answer is out of reach.
  let minted = 0;
  stripe.createEphemeralKey = jest.fn(async (_customer: string, _key: string) => {
    minted += 1;
    return { secret: `ek_test_${minted}` };
  });
  const packages = {
    getById: jest.fn(
      async (id: string) => prisma._packages.find((p: CoachPackage) => p.id === id) ?? null,
    ),
  };
  const feePolicy = {
    planFor: jest.fn(async () => ({
      application_fee_cents: 98,
      head_coach_split_cents: 0,
      head_coach_id: null,
    })),
  };
  type PiDeps = ConstructorParameters<typeof CheckoutService>;
  const oneTime = new CheckoutService(
    prisma,
    stub<PiDeps[1]>(stripe),
    stub<PiDeps[2]>(packages),
    stub<PiDeps[3]>({ ready: true }),
    stub<PiDeps[4]>(feePolicy),
    stub<PiDeps[5]>({ evaluate: jest.fn(async () => ({ ok: true })) }),
  );
  jest
    .spyOn(oneTime, 'ensureCustomer')
    .mockResolvedValue(
      stub<ConnectCustomer>({ client_user_id: CLIENT, stripe_customer_id: 'cus_1' }),
    );
  jest.spyOn(oneTime, 'ensurePriceForPackage').mockImplementation(async (p) => `price_one_${p.id}`);
  jest
    .spyOn(oneTime, 'ensureRecurringPriceForPackage')
    .mockImplementation(async (p) => `price_rec_${p.id}`);
  type SubDeps = ConstructorParameters<typeof SubscriptionCheckoutService>;
  const subscriptions = new SubscriptionCheckoutService(
    prisma,
    stub<SubDeps[1]>(stripe),
    stub<SubDeps[2]>(packages),
    stub<SubDeps[3]>({ ready: true }),
    stub<SubDeps[4]>(feePolicy),
    oneTime,
  );
  /** The pay tap: payment-intent for a one-time package, subscription-intent for a renewing one. */
  const start = (p: CoachPackage, key: string): Promise<Sheet> =>
    p.billing_type === 'one_time'
      ? oneTime.createPaymentIntentForClient(CLIENT, { package_id: p.id, idempotency_key: key })
      : subscriptions.createSubscriptionIntent(CLIENT, { package_id: p.id, idempotency_key: key });
  /** The attempt a start left under this key (the live row). */
  const attempt = (key: string): ClientPurchase =>
    prisma._purchases.find(
      (r: ClientPurchase) =>
        r.idempotency_key === `pi-${CLIENT}-${key}` || r.idempotency_key === `sub-${CLIENT}-${key}`,
    );
  /** Stripe's state for that attempt: a one-time PaymentIntent, or a subscription's first payment. */
  const card = (
    key: string,
    state: 'processing' | 'succeeded' | 'requires_payment_method' | 'canceled',
  ) => {
    const row = attempt(key);
    if (row.stripe_subscription_id) {
      stripe._subs.get(row.stripe_subscription_id).latest_invoice.payment_intent.status = state;
      return;
    }
    const pi = intents.get(row.stripe_payment_intent_id ?? '');
    if (!pi) throw new Error(`no payment for ${key}`);
    pi.status = state;
  };
  /** The client's coach today. */
  const coachedBy = (coach: string) => {
    prisma._users.find((u: { id: string }) => u.id === CLIENT).coach_id = coach;
  };
  /** The coach changes how a package is sold (PATCH /v1/packages/:id). */
  const soldAs = (p: CoachPackage, over: Record<string, unknown>) =>
    Object.assign(
      prisma._packages.find((x: CoachPackage) => x.id === p.id),
      over,
    );
  /** Everything a start writes: attempts, and Stripe's create calls. */
  const writes = () => ({
    attempts: prisma._purchases.length,
    paymentIntents: stripe.createPaymentIntent.mock.calls.length,
    subscriptions: stripe.createSubscription.mock.calls.length,
    ephemeralKeys: stripe.createEphemeralKey.mock.calls.length,
  });
  /** The Idempotency-Key of every card key mint so far, in order. */
  const mintKeys = (): string[] =>
    stripe.createEphemeralKey.mock.calls.map((c: unknown[]) => String(c[1]));
  /**
   * LS-1320-1 B1: a webhook that lands right before the replay's first write of the attempt row
   * after its card key mint (update or updateMany). Returns whether it landed.
   */
  const webhookBeforeReplayWrite = (key: string, after: Record<string, unknown>) => {
    let armed = false;
    let landed = false;
    const mint = stripe.createEphemeralKey.getMockImplementation();
    stripe.createEphemeralKey.mockImplementationOnce(async (...args: unknown[]) => {
      const res = await mint(...args);
      armed = true;
      return res;
    });
    const land = () => {
      if (!armed) return;
      armed = false;
      landed = true;
      Object.assign(attempt(key), after);
    };
    for (const op of ['update', 'updateMany'] as const) {
      const real = prisma.clientPurchase[op].getMockImplementation();
      prisma.clientPurchase[op].mockImplementation(async (args: unknown) => {
        land();
        return real(args);
      });
    }
    return () => landed;
  };
  /**
   * Between the guard's read (outside the lock) and subscription-intent's re-check under its lock,
   * something changes: ensureCustomer runs between the two.
   */
  const betweenReadAndLock = (change: () => void) =>
    jest.mocked(oneTime.ensureCustomer).mockImplementationOnce(async () => {
      change();
      return stub<ConnectCustomer>({ client_user_id: CLIENT, stripe_customer_id: 'cus_1' });
    });
  /** The PaymentIntent ids the guard read from Stripe so far, in order. */
  const paymentReads = (): string[] =>
    stripe.retrievePaymentIntent.mock.calls.map((c: unknown[]) => String(c[0]));
  return {
    prisma,
    stripe,
    start,
    attempt,
    card,
    coachedBy,
    soldAs,
    writes,
    mintKeys,
    webhookBeforeReplayWrite,
    betweenReadAndLock,
    paymentReads,
  };
}

/**
 * FIX-1320-1: the shared fake (test/support/b-recur-fakes.ts) orders a findMany only by an object
 * `{ created_at: 'desc' }` and returns any other order (a list, another key) as inserted. Here a
 * purchase findMany with an order is ordered as PostgreSQL orders it: each orderBy key in turn
 * ('desc' newest first), then `take`.
 */
function orderAsPostgres(prisma: ReturnType<typeof makeFakePrisma>) {
  const real = prisma.clientPurchase.findMany.getMockImplementation();
  prisma.clientPurchase.findMany.mockImplementation(async (args: Record<string, unknown> = {}) => {
    const keys = [args.orderBy ?? []]
      .flat()
      .flatMap((o) => Object.entries(o as Record<string, 'asc' | 'desc'>));
    if (keys.length === 0) return real(args);
    const rows: Array<Record<string, unknown>> = await real({
      ...args,
      orderBy: undefined,
      take: undefined,
    });
    const at = (v: unknown) => (v instanceof Date ? v.getTime() : Number(v));
    rows.sort((a, b) => {
      for (const [k, dir] of keys) {
        const d = at(a[k]) - at(b[k]);
        if (d !== 0) return dir === 'desc' ? -d : d;
      }
      return 0;
    });
    return typeof args.take === 'number' ? rows.slice(0, args.take) : rows;
  });
}

/** What a start settles with: 'started' (a payment came back), or the refusal's status and body. */
const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'started',
    (e: unknown) =>
      e instanceof HttpException ? { status: e.getStatus(), body: e.getResponse() } : e,
  );
/** The existing answer the phone shows as "This payment is still being set up" (packagePayment.ts:905). */
const HELD = { status: 503, body: expect.objectContaining({ error: 'PAYMENT_IN_PROGRESS' }) };
const later = (ms: number) => jest.setSystemTime(new Date(Date.now() + ms));
const stripeDown = () =>
  new StripeConnectApiError(
    'An error occurred with our connection to Stripe.',
    500,
    null,
    'api_error',
  );

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
  });
  jest.setSystemTime(NOW);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('OR-1221-J1 part 2 — a same-key replay gets a fresh card key for the stored customer', () => {
  it('k1 one-time: Buy, sheet closed, Buy again 61 minutes later with the same key: the stored payment with a NEW card key, stored on the row', async () => {
    const w = world();
    const first = await w.start(ONCE_A, KEY_A);
    expect(first.ephemeral_key).toBe('ek_test_1');
    later(61 * MINUTE);
    const again = await w.start(ONCE_A, KEY_A);
    expect(again.client_secret).toBe(first.client_secret);
    expect(again.customer_id).toBe('cus_1');
    expect(again.ephemeral_key).not.toBe(first.ephemeral_key);
    expect(again.ephemeral_key).toBe('ek_test_2');
    expect(w.stripe.createEphemeralKey).toHaveBeenLastCalledWith('cus_1', ONE_TIME_EPHKEY(KEY_A));
    expect(w.attempt(KEY_A).stripe_ephemeral_key).toBe('ek_test_2');
    // The same PaymentIntent: nothing new to pay.
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(1);
    expect(w.prisma._purchases).toHaveLength(1);
  });

  it('k1 one-time: a declined card (payment_failed) resumed with the same key gets a new card key too', async () => {
    const w = world();
    const first = await w.start(ONCE_A, KEY_A);
    w.attempt(KEY_A).status = 'payment_failed';
    later(61 * MINUTE);
    const again = await w.start(ONCE_A, KEY_A);
    expect(again.client_secret).toBe(first.client_secret);
    expect(again.ephemeral_key).toBe('ek_test_2');
    expect(w.attempt(KEY_A).stripe_ephemeral_key).toBe('ek_test_2');
  });

  it('k2 renewing: Buy, sheet closed, Buy again 61 minutes later with the same key: the stored sheet with a NEW card key, stored on the row', async () => {
    const w = world();
    const first = await w.start(SUB_A, KEY_A);
    expect(first.ephemeral_key).toBe('ek_test_1');
    later(61 * MINUTE);
    const again = await w.start(SUB_A, KEY_A);
    expect(again).toMatchObject({
      mode: first.mode,
      client_secret: first.client_secret,
      customer_id: 'cus_1',
      purchase_id: first.purchase_id,
      subscription_id: first.subscription_id,
      ephemeral_key: 'ek_test_2',
    });
    expect(w.stripe.createEphemeralKey).toHaveBeenLastCalledWith('cus_1', RENEWING_EPHKEY(KEY_A));
    expect(w.attempt(KEY_A).stripe_ephemeral_key).toBe('ek_test_2');
    expect(w.attempt(KEY_A).stripe_client_secret).toBe(first.client_secret);
    expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
    expect(w.prisma._purchases).toHaveLength(1);
  });

  it.each([
    ['one-time', ONCE_A, ONE_TIME_EPHKEY(KEY_A)],
    ['renewing', SUB_A, RENEWING_EPHKEY(KEY_A)],
  ])(
    'k3 %s: two replays a few seconds apart send the first answer’s Idempotency-Key for the mint (R19)',
    async (_kind, p, firstKey) => {
      const w = world();
      await w.start(p, KEY_A);
      later(61 * MINUTE);
      await w.start(p, KEY_A);
      later(3 * SECOND);
      await w.start(p, KEY_A);
      // One key per attempt: Stripe collapses the two replays (createEphemeralKey adds its
      // 30-minute bucket, so an hour later the same key is a new Stripe request).
      expect(w.mintKeys()).toEqual([firstKey, firstKey, firstKey]);
    },
  );

  it('k4 one-time: a replay of a finished payment answers as today, with no mint and no Stripe read', async () => {
    const w = world();
    await w.start(ONCE_A, KEY_A);
    Object.assign(w.attempt(KEY_A), { status: 'paid', entitlement_active: true });
    later(61 * MINUTE);
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual({
      status: 409,
      body: expect.objectContaining({ error: 'PAYMENT_ALREADY_COMPLETE' }),
    });
    Object.assign(w.attempt(KEY_A), {
      status: 'payment_failed',
      entitlement_active: false,
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
    });
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual({
      status: 409,
      body: expect.objectContaining({ error: 'PAYMENT_CHECKOUT_CLOSED' }),
    });
    expect(w.stripe.createEphemeralKey).toHaveBeenCalledTimes(1);
    expect(w.stripe.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('k4 renewing: a replay whose plan was paid a moment ago, or whose subscription ended, answers as today, with no mint', async () => {
    const w = world();
    await w.start(SUB_A, KEY_A);
    w.card(KEY_A, 'succeeded'); // paid before the webhook
    later(61 * MINUTE);
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'SUBSCRIPTION_ALREADY_ACTIVE' }),
    });
    w.card(KEY_A, 'requires_payment_method');
    w.stripe._subs.get(w.attempt(KEY_A).stripe_subscription_id).status = 'incomplete_expired';
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'SUBSCRIPTION_ATTEMPT_EXPIRED' }),
    });
    expect(w.attempt(KEY_A).status).toBe('expired');
    expect(w.stripe.createEphemeralKey).toHaveBeenCalledTimes(1);
    expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
  });

  it('k5 one-time: the mint fails at Stripe: a first attempt answers as today; the replay answers the existing 503 PAYMENT_IN_PROGRESS (FIX-1320-1 C2), nothing payable, the attempt and its PaymentIntent kept', async () => {
    const w = world();
    const first = await w.start(ONCE_A, KEY_A);
    // Today's first attempt with a failed key mint: the Stripe error itself (the controller maps it).
    const firstAttemptFailure = stripeDown();
    w.stripe.createEphemeralKey.mockRejectedValueOnce(firstAttemptFailure);
    await expect(w.start(ONCE_B, KEY_B)).rejects.toBe(firstAttemptFailure);
    later(61 * MINUTE);
    // A replay's own payment may already have gone through, so never "nothing was charged" (C2).
    w.stripe.createEphemeralKey.mockRejectedValueOnce(stripeDown());
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD);
    // A's PaymentIntent exists on Stripe, so its attempt stays; the next tap mints again.
    expect(w.attempt(KEY_A)).toMatchObject({
      status: 'pending',
      stripe_client_secret: first.client_secret,
      stripe_ephemeral_key: first.ephemeral_key,
    });
    const retry = await w.start(ONCE_A, KEY_A);
    expect(retry.client_secret).toBe(first.client_secret);
    expect(retry.ephemeral_key).not.toBe(first.ephemeral_key);
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(2); // A's and B's, nothing more
  });

  it('k5 renewing: the mint fails at Stripe: the same answer a first attempt gives for a failed key, nothing payable, the attempt kept', async () => {
    const w = world();
    const first = await w.start(SUB_A, KEY_A);
    // Today's first attempt with a failed key mint (finishBound): STRIPE_CHECKOUT_ERROR.
    w.stripe.createEphemeralKey.mockRejectedValueOnce(stripeDown());
    const firstAttempt = await outcome(w.start(SUB_B, KEY_B));
    expect(firstAttempt).toEqual({
      status: 500,
      body: expect.objectContaining({ code: 'STRIPE_CHECKOUT_ERROR' }),
    });
    later(61 * MINUTE);
    w.stripe.createEphemeralKey.mockRejectedValueOnce(stripeDown());
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(firstAttempt);
    expect(w.attempt(KEY_A)).toMatchObject({
      status: 'pending',
      stripe_client_secret: first.client_secret,
      stripe_ephemeral_key: first.ephemeral_key,
    });
    const retry = await w.start(SUB_A, KEY_A);
    expect(retry.client_secret).toBe(first.client_secret);
    expect(retry.ephemeral_key).not.toBe(first.ephemeral_key);
    expect(w.stripe.createSubscription).toHaveBeenCalledTimes(2); // A's and B's, nothing more
  });

  it('k6 one-time: the payment is paid while the new key is minted: its finished answer, no key stored, no sheet', async () => {
    const w = world();
    const first = await w.start(ONCE_A, KEY_A);
    later(61 * MINUTE);
    w.stripe.createEphemeralKey.mockImplementationOnce(async () => {
      Object.assign(w.attempt(KEY_A), { status: 'paid', entitlement_active: true });
      return { secret: 'ek_test_late' };
    });
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual({
      status: 409,
      body: expect.objectContaining({ error: 'PAYMENT_ALREADY_COMPLETE' }),
    });
    expect(w.attempt(KEY_A).stripe_ephemeral_key).toBe(first.ephemeral_key);
  });

  it('k6 renewing: the plan is granted while the new key is minted: SUBSCRIPTION_ALREADY_ACTIVE, no key stored, no sheet', async () => {
    const w = world();
    const first = await w.start(SUB_A, KEY_A);
    later(61 * MINUTE);
    w.stripe.createEphemeralKey.mockImplementationOnce(async () => {
      Object.assign(w.attempt(KEY_A), { status: 'active', entitlement_active: true });
      return { secret: 'ek_test_late' };
    });
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'SUBSCRIPTION_ALREADY_ACTIVE' }),
    });
    expect(w.attempt(KEY_A).stripe_ephemeral_key).toBe(first.ephemeral_key);
  });
});

describe('LO-1090-1 follow-up 1 — a replay never hands back a payable sheet while another payment with the coach is unclear', () => {
  it.each([
    ['one-time B', ONCE_B],
    ['renewing B', SUB_B],
  ])(
    'g1 one-time A (sheet closed), %s unclear: A again with its own key is held; no secret, nothing sent to Stripe but the reads',
    async (_kind, b) => {
      const w = world();
      await w.start(ONCE_A, KEY_A); // A's sheet opened, then closed: A cannot charge
      expect(await outcome(w.start(b, KEY_B))).toBe('started');
      w.card(KEY_B, 'processing'); // B's card result is unclear: it may still charge
      later(61 * MINUTE);
      const before = w.writes();
      const keyBefore = w.attempt(KEY_A).stripe_ephemeral_key;
      expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD);
      expect(w.writes()).toEqual(before); // no mint: the hold comes first
      expect(w.attempt(KEY_A).stripe_ephemeral_key).toBe(keyBefore);
    },
  );

  it('g2 renewing A (sheet closed), one-time B unclear: A again with its own key is held, no mint, no subscription', async () => {
    const w = world();
    await w.start(SUB_A, KEY_A);
    expect(await outcome(w.start(ONCE_B, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing');
    later(61 * MINUTE);
    const before = w.writes();
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });

  it('g2 payment-intent resume: A’s card was declined (payment_failed), renewing B unclear: A’s resume is held, no mint', async () => {
    const w = world();
    await w.start(ONCE_A, KEY_A);
    w.attempt(KEY_A).status = 'payment_failed'; // declined in the sheet: resumable
    expect(await outcome(w.start(SUB_B, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing');
    const before = w.writes();
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });

  it('g2 payment-intent resume while its own first request is still in flight, one-time B unclear: held, nothing written', async () => {
    const w = world();
    expect(await outcome(w.start(ONCE_B, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing');
    // A's first request reserved its key and is still talking to Stripe (no secret yet).
    w.prisma._purchases.push({
      ...w.attempt(KEY_B),
      id: '00000000-0000-4000-8000-0000000000a1',
      package_id: ONCE_A.id,
      amount_cents: ONCE_A.amount_cents,
      idempotency_key: `pi-${CLIENT}-${KEY_A}`,
      stripe_checkout_session_id: `pi-reserved-pi-${CLIENT}-${KEY_A}`,
      stripe_payment_intent_id: null,
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
      created_at: new Date(),
      updated_at: new Date(),
    });
    const before = w.writes();
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });

  it.each([
    ['one-time B cannot charge (requires_payment_method)', ONCE_B, 'requires_payment_method'],
    ['one-time B canceled', ONCE_B, 'canceled'],
    ['renewing B cannot charge (awaiting its card)', SUB_B, 'requires_payment_method'],
    ['one-time B paid and in force', ONCE_B, 'paid'],
    ['renewing B paid and in force', SUB_B, 'paid'],
  ])('g3 %s: A’s replay goes through as today', async (_kind, b, state) => {
    for (const a of [ONCE_A, SUB_A]) {
      const w = world();
      const first = await w.start(a, KEY_A);
      expect(await outcome(w.start(b, KEY_B))).toBe('started');
      if (state === 'paid') {
        w.card(KEY_B, 'succeeded');
        Object.assign(w.attempt(KEY_B), {
          status: b === ONCE_B ? 'paid' : 'active',
          entitlement_active: true,
        });
      } else {
        w.card(KEY_B, state as 'requires_payment_method' | 'canceled');
      }
      later(61 * MINUTE);
      const again = await w.start(a, KEY_A);
      expect(again.client_secret).toBe(first.client_secret);
    }
  });

  it('g4 one-time: A’s own payment is processing; A’s replay is never held by A itself', async () => {
    const w = world();
    const first = await w.start(ONCE_A, KEY_A);
    w.card(KEY_A, 'processing');
    const again = await w.start(ONCE_A, KEY_A);
    expect(again.client_secret).toBe(first.client_secret);
  });

  it('g4 renewing: Stripe cannot read A’s subscription (the guard would count it as may charge); A’s replay is never held by A itself', async () => {
    const w = world();
    const first = await w.start(SUB_A, KEY_A);
    w.stripe.retrieveSubscriptionForCheckout.mockRejectedValue(stripeDown());
    const again = await w.start(SUB_A, KEY_A);
    expect(again.client_secret).toBe(first.client_secret);
  });

  it('g4 another coach’s unclear payment never holds a replay with this coach', async () => {
    const w = world();
    w.coachedBy(OTHER_COACH);
    expect(await outcome(w.start(THEIRS, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing'); // unclear, with the former coach
    w.coachedBy(COACH);
    for (const a of [ONCE_A, SUB_A]) {
      const key = a === ONCE_A ? KEY_A : 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
      const first = await w.start(a, key);
      const again = await w.start(a, key);
      expect(again.client_secret).toBe(first.client_secret);
    }
  });

  it('g5 a one-time payment of the same package, unclear, holds a renewing replay of that package (LS-1310-1 B2 shape)', async () => {
    const w = world();
    // P renews; the client opens its sheet and closes it (key kept).
    await w.start(SUB_A, KEY_A);
    // The coach sells P as one payment; the client pays it with a new key; its result is unclear.
    w.soldAs(SUB_A, once);
    expect(await outcome(w.start({ ...SUB_A, ...once }, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing');
    // The coach makes P renew again; the client taps P on the same screen (the first key).
    w.soldAs(SUB_A, { billing_type: 'recurring', interval: 'month' });
    const before = w.writes();
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });
});

// FIX-1320-1 (fix round 1 of b#1320): AUDIT LS 7924499751 B1, B2 and C1, AUDIT LO 7924247419 C1
// and C2. The B cases are ported from btest/LS-1320-r1 (8a0c27d9, test/btest-ls-1320r1.spec.ts).
// payment_intent.succeeded on a one-time row (checkout-webhook-handler): paid, entitled, and the
// cached sheet credentials erased (B-SECRETS-3).
const SUCCEEDED_WEBHOOK = {
  status: 'paid',
  entitlement_active: true,
  stripe_client_secret: null,
  stripe_ephemeral_key: null,
};
const HOUR = 60 * MINUTE;
const KEY = (c: string) =>
  `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;

describe('FIX-1320-1 B1 (LS-1320-1 B1 = LO-1320-1 C1) — a replay never writes a card key onto a payment that finished', () => {
  it('B1a one-time: paid (webhook) after the re-read, before the write: no key on the paid row, its finished answer, no sheet', async () => {
    const w = world();
    await w.start(ONCE_A, KEY('a'));
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), SUCCEEDED_WEBHOOK);
    const res = await outcome(w.start(ONCE_A, KEY('a')));
    expect(landed()).toBe(true);
    expect(w.attempt(KEY('a'))).toMatchObject({
      status: 'paid',
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
    });
    expect(res).toEqual({
      status: 409,
      body: expect.objectContaining({ error: 'PAYMENT_ALREADY_COMPLETE' }),
    });
  });

  it('B1b one-time resume of a declined card: paid on the retry (webhook) after the re-read, before the write: no key on the paid row', async () => {
    const w = world();
    await w.start(ONCE_A, KEY('a'));
    w.attempt(KEY('a')).status = 'payment_failed';
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), SUCCEEDED_WEBHOOK);
    const res = await outcome(w.start(ONCE_A, KEY('a')));
    expect(landed()).toBe(true);
    expect(w.attempt(KEY('a')).stripe_ephemeral_key).toBeNull();
    expect(res).toEqual({
      status: 409,
      body: expect.objectContaining({ error: 'PAYMENT_ALREADY_COMPLETE' }),
    });
  });
});

describe('FIX-1320-1 C1 (LS-1320-1 C1) — the CONTRACT renewing rows "granted" and "ended" while the key is minted', () => {
  it('renewing: granted before the write: SUBSCRIPTION_ALREADY_ACTIVE, no key written', async () => {
    const w = world();
    const first = await w.start(SUB_A, KEY('a'));
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), {
      status: 'active',
      entitlement_active: true,
    });
    const res = await outcome(w.start(SUB_A, KEY('a')));
    expect(landed()).toBe(true);
    expect(w.attempt(KEY('a')).stripe_ephemeral_key).toBe(first.ephemeral_key);
    expect(res).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'SUBSCRIPTION_ALREADY_ACTIVE' }),
    });
  });

  it('renewing: ended before the write: SUBSCRIPTION_ATTEMPT_EXPIRED, no key written, no sheet', async () => {
    const w = world();
    const first = await w.start(SUB_A, KEY('a'));
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), { status: 'expired' });
    const res = await outcome(w.start(SUB_A, KEY('a')));
    expect(landed()).toBe(true);
    expect(w.attempt(KEY('a')).stripe_ephemeral_key).toBe(first.ephemeral_key);
    expect(res).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'SUBSCRIPTION_ATTEMPT_EXPIRED' }),
    });
  });
});

describe('FIX-1320-1 B2 (LS-1320-1 B2) — no payable sheet while an older attempt with the coach that a replay handed out again may still charge', () => {
  const FIVE = [ONCE_A, ONCE_B, ONCE_C, ONCE_D, ONCE_E];

  it('B2a replay: A opened, then B, C, D, E opened and closed; A reopened and paid (webhook not in): B again is held', async () => {
    const w = world();
    await w.start(FIVE[0], KEY('a'));
    for (const [i, k] of [
      [1, 'b'],
      [2, 'c'],
      [3, 'd'],
      [4, 'e'],
    ] as const) {
      later(MINUTE);
      await w.start(FIVE[i], KEY(k));
    }
    later(MINUTE);
    // A's sheet again (same key): none of the others may charge, so A's sheet opens.
    expect(await outcome(w.start(FIVE[0], KEY('a')))).toBe('started');
    w.card(KEY('a'), 'succeeded');
    later(MINUTE);
    // B again with its own key: A was handed out last, so the hold reads it.
    expect(await outcome(w.start(FIVE[1], KEY('b')))).toEqual(HELD);
  });

  it('B2b replay: A opened yesterday (key kept), B opened today; A reopened 25 hours later and paid: B again is held', async () => {
    const w = world();
    await w.start(FIVE[0], KEY('a'));
    later(25 * HOUR);
    await w.start(FIVE[1], KEY('b'));
    // With this PR (and b#1317) A's reopened sheet gets a live card key, so it can be paid now.
    expect(await outcome(w.start(FIVE[0], KEY('a')))).toBe('started');
    w.card(KEY('a'), 'succeeded');
    later(MINUTE);
    // B again: A was handed out a minute ago, inside the window.
    expect(await outcome(w.start(FIVE[1], KEY('b')))).toEqual(HELD);
  });

  it('B2c a new start: A opened, then B, C, D opened and closed; A reopened and paid: a start of E is held', async () => {
    const w = world();
    await w.start(FIVE[0], KEY('a'));
    for (const [i, k] of [
      [1, 'b'],
      [2, 'c'],
      [3, 'd'],
    ] as const) {
      later(MINUTE);
      await w.start(FIVE[i], KEY(k));
    }
    later(MINUTE);
    expect(await outcome(w.start(FIVE[0], KEY('a')))).toBe('started');
    w.card(KEY('a'), 'succeeded');
    later(MINUTE);
    expect(await outcome(w.start(FIVE[4], KEY('e')))).toEqual(HELD);
  });

  // LO-1310-1 C3 (Not fixed here): subscription-intent's re-check under its lock holds an attempt the
  // first read did not clear. These pin that the B2 change reads the same attempts as before when
  // nothing was handed out since, so that wrong 503 is not more frequent.
  describe('LO-1310-1 C3 is not more frequent', () => {
    /** Four one-time attempts with coach C, a minute apart, sheets closed (none can charge). */
    const fourClosed = async (w: ReturnType<typeof world>) => {
      for (const [i, k] of [
        [0, 'a'],
        [1, 'b'],
        [2, 'c'],
        [3, 'd'],
      ] as const) {
        await w.start(FIVE[i], KEY(k));
        later(MINUTE);
      }
      return ['a', 'b', 'c', 'd'].map((k) => w.attempt(KEY(k)).stripe_payment_intent_id);
    };

    it.each([
      ['a renewing start', SUB_A],
      ['a one-time start', ONCE_E],
    ])(
      'four attempts created hours ago and none handed out since: %s reads the same newest three as before and starts',
      async (_kind, p) => {
        const w = world();
        const [, pb, pc, pd] = await fourClosed(w);
        later(5 * HOUR);
        const readsBefore = w.paymentReads().length;
        expect(await outcome(w.start(p, KEY('f')))).toBe('started');
        expect(w.paymentReads().slice(readsBefore)).toEqual([pd, pc, pb]);
      },
    );

    it.each([
      ['a renewing start', SUB_A],
      ['a one-time start', ONCE_E],
    ])(
      'four attempts created more than a day ago and none handed out since: %s reads none of them and starts',
      async (_kind, p) => {
        const w = world();
        await fourClosed(w);
        later(25 * HOUR);
        const readsBefore = w.paymentReads().length;
        expect(await outcome(w.start(p, KEY('f')))).toBe('started');
        expect(w.paymentReads().slice(readsBefore)).toEqual([]);
      },
    );

    it('its own shape (a cleared attempt leaves between the read and the lock): at most the one wrong 503, the next tap starts', async () => {
      const w = world();
      await fourClosed(w);
      later(2 * HOUR);
      // The retire step (B-673-3) ends one of the three the read cleared, before the lock.
      w.betweenReadAndLock(() => {
        w.attempt(KEY('d')).status = 'expired';
      });
      const first = await outcome(w.start(SUB_A, KEY('f')));
      expect(first === 'started' || (first as { status?: number }).status === 503).toBe(true);
      expect(await outcome(w.start(SUB_A, KEY('f')))).toBe('started');
    });
  });
});

describe('FIX-1320-1 C2 (LO-1320-1 C2 = LS-1320-1 C2) — a one-time replay whose card key mint fails never says nothing was charged', () => {
  it.each([
    ['a Stripe 500', () => stripeDown()],
    [
      'a Stripe 429',
      () =>
        new StripeConnectApiError('Too many requests', 429, 'rate_limit', 'invalid_request_error'),
    ],
    ['a network error', () => new Error('socket hang up')],
  ])(
    'd %s on the replay mint: the existing 503 PAYMENT_IN_PROGRESS, the stored key kept, and a first attempt still answers as today',
    async (_kind, failure) => {
      const w = world();
      // A first attempt's failed mint keeps today's answer (the error itself; no secret went out).
      const firstAttemptFailure = failure();
      w.stripe.createEphemeralKey.mockRejectedValueOnce(firstAttemptFailure);
      await expect(w.start(ONCE_B, KEY_B)).rejects.toBe(firstAttemptFailure);
      later(3 * MINUTE); // B's reservation is no longer in flight: it cannot charge
      const first = await w.start(ONCE_A, KEY_A);
      w.card(KEY_A, 'succeeded'); // its own payment went through; the webhook is not in yet
      later(61 * MINUTE);
      w.stripe.createEphemeralKey.mockRejectedValueOnce(failure());
      expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD);
      expect(w.attempt(KEY_A)).toMatchObject({
        status: 'pending',
        stripe_client_secret: first.client_secret,
        stripe_ephemeral_key: first.ephemeral_key,
      });
    },
  );
});
