// PACKAGE-PAY-GUARD-BE (#ALM-E130, #ALM-E128 item 23; LS-1087-1 C1) — a client whose earlier card
// result with a coach is still unclear never starts a second payment with that coach. The phone's
// "Check again" lock lives in the screen, so "Not now" and a reopen forget it and send new keys:
// another package of the same coach (or, on payment-intent, the same one-time package again) could
// start and charge while the first payment still goes through. The server holds that start with
// the existing 503 PAYMENT_IN_PROGRESS until Stripe shows the earlier attempt cannot charge.
// Both checkouts run for real here, on one Stripe double, with the subscription checkout built on
// the real CheckoutService as the app wires them.
import { HttpException, Logger } from '@nestjs/common';
import type { ClientPurchase, CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { reservedMarker, retryMarker } from '../src/checkout/subscription-plan';
import { makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const OTHER_COACH = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-21T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
// One key per start: after "Not now" and a reopen the phone mints a new one (LS-1087-1 C1, P1d).
const KEY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KEY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_B2 = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';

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
// Coach C sells two renewing plans, a trial plan and two one-time packages.
const SUB_A = pkg('pkg-sub-a');
const SUB_B = pkg('pkg-sub-b', { amount_cents: 7900 });
const TRIAL_B = pkg('pkg-trial-b', { trial_days: 14 });
const ONCE_A = pkg('pkg-once-a', { ...once, amount_cents: 9900 });
const ONCE_B = pkg('pkg-once-b', { ...once, amount_cents: 1900 });
// The client's former coach.
const THEIRS = pkg('pkg-theirs', { ...once, coach_id: OTHER_COACH, amount_cents: 2900 });

function world() {
  const prisma = makeFakePrisma();
  prisma._users.push(
    { id: CLIENT, email: 'client-email', name: 'Client', role: 'student', coach_id: COACH },
    { id: COACH, email: 'coach-email', name: 'Sam', role: 'coach', coach_id: null },
    { id: OTHER_COACH, email: 'other-email', name: 'Alex', role: 'coach', coach_id: null },
  );
  prisma._packages.push(...[SUB_A, SUB_B, TRIAL_B, ONCE_A, ONCE_B, THEIRS].map((p) => ({ ...p })));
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
  stripe._intents = intents;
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
  const start = (p: CoachPackage, key: string) =>
    p.billing_type === 'one_time'
      ? oneTime.createPaymentIntentForClient(CLIENT, { package_id: p.id, idempotency_key: key })
      : subscriptions.createSubscriptionIntent(CLIENT, { package_id: p.id, idempotency_key: key });
  /** The attempt a start left under this key. */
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
  /** Stripe's status of that attempt's subscription. */
  const subscription = (key: string, status: 'active' | 'canceled') => {
    stripe._subs.get(attempt(key).stripe_subscription_id).status = status;
  };
  /** The client's coach today. */
  const coachedBy = (coach: string) => {
    prisma._users.find((u: { id: string }) => u.id === CLIENT).coach_id = coach;
  };
  /** Everything a start writes: attempts, and Stripe's create calls. */
  const writes = () => ({
    attempts: prisma._purchases.length,
    paymentIntents: stripe.createPaymentIntent.mock.calls.length,
    subscriptions: stripe.createSubscription.mock.calls.length,
    ephemeralKeys: stripe.createEphemeralKey.mock.calls.length,
  });
  return { prisma, stripe, oneTime, start, attempt, card, subscription, coachedBy, writes };
}

type World = ReturnType<typeof world>;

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

describe('PACKAGE-PAY-GUARD-BE — an unclear payment with a coach holds a second start with that coach', () => {
  it.each([
    ['processing', 'processing'],
    ['succeeded while its row is still pending (the webhook is on its way)', 'succeeded'],
  ] as const)(
    "G1 payment-intent for A while the client's one-time payment for B is %s: held, nothing reserved or sent",
    async (_n, state) => {
      const w = world();
      await w.start(ONCE_B, KEY_B);
      w.card(KEY_B, state);
      const before = w.writes();
      expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD);
      expect(w.writes()).toEqual(before);
    },
  );

  it.each([
    ['paid', (w: World): void => w.subscription(KEY_B, 'active')],
    ['processing', (w: World): void => w.card(KEY_B, 'processing')],
  ] as const)(
    "G2 subscription-intent for A while the client's subscription for B reads '%s': held, nothing reserved or sent",
    async (_n, move) => {
      const w = world();
      await w.start(SUB_B, KEY_B);
      move(w);
      const before = w.writes();
      expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD);
      expect(w.writes()).toEqual(before);
    },
  );

  it("G2 subscription-intent for A while B's trial card was saved (card_saved, a plan start): held", async () => {
    const w = world();
    await w.start(TRIAL_B, KEY_B);
    w.stripe._saveTrialCard(w.attempt(KEY_B).stripe_subscription_id);
    const before = w.writes();
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });

  it.each([
    ['one-time B processing, then subscription-intent for A', ONCE_B, SUB_A],
    ['subscription B processing, then payment-intent for one-time A', SUB_B, ONCE_A],
  ])('G2b across the two paths: %s: held', async (_n, b, a) => {
    const w = world();
    await w.start(b, KEY_B);
    w.card(KEY_B, 'processing');
    const before = w.writes();
    expect(await outcome(w.start(a, KEY_A))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });

  it.each([
    [
      'one-time B requires_payment_method, then one-time A',
      ONCE_B,
      ONCE_A,
      (w: World): void => w.card(KEY_B, 'requires_payment_method'),
    ],
    [
      'one-time B canceled, then renewing A',
      ONCE_B,
      SUB_A,
      (w: World): void => w.card(KEY_B, 'canceled'),
    ],
    [
      "subscription B ended ('ended'), then renewing A",
      SUB_B,
      SUB_A,
      (w: World): void => w.subscription(KEY_B, 'canceled'),
    ],
    [
      "subscription B waiting for its card ('awaiting_payment'), then one-time A",
      SUB_B,
      ONCE_A,
      (): void => undefined,
    ],
    [
      "trial B waiting for its card ('awaiting_card'), then renewing A",
      TRIAL_B,
      SUB_A,
      (): void => undefined,
    ],
  ] as const)('G3 B cannot charge (%s): A starts exactly as today', async (_n, b, a, move) => {
    const w = world();
    await w.start(b, KEY_B);
    move(w);
    const before = w.writes();
    expect(await outcome(w.start(a, KEY_A))).toBe('started');
    expect(w.writes().attempts).toBe(before.attempts + 1);
    expect(w.attempt(KEY_A)).toMatchObject({ package_id: a.id, status: 'pending' });
  });

  it.each([
    [
      'one-time B',
      ONCE_B,
      (w: World): void =>
        w.stripe.retrievePaymentIntent.mockRejectedValue(new Error('socket hang up')),
    ],
    [
      'subscription B',
      SUB_B,
      (w: World): void =>
        w.stripe.retrieveSubscriptionForCheckout.mockRejectedValue(
          new StripeConnectApiError('Stripe request timed out', 503, 'request_timeout', null),
        ),
    ],
  ] as const)(
    'G4 Stripe cannot be read for %s: A is held (a wait, never a second charge), nothing reserved',
    async (_n, b, unreadable) => {
      for (const a of [ONCE_A, SUB_A]) {
        const w = world();
        await w.start(b, KEY_B);
        unreadable(w);
        const before = w.writes();
        expect(await outcome(w.start(a, KEY_A))).toEqual(HELD);
        expect(w.writes()).toEqual(before);
      }
    },
  );

  it('G5 a processing payment with ANOTHER coach does not hold a start with this coach', async () => {
    const w = world();
    w.coachedBy(OTHER_COACH);
    await w.start(THEIRS, KEY_B);
    w.card(KEY_B, 'processing');
    w.coachedBy(COACH);
    expect(await outcome(w.start(ONCE_A, KEY_A))).toBe('started');
    expect(await outcome(w.start(SUB_A, KEY_B2))).toBe('started');
  });

  it('G5 a processing payment older than the 24-hour bound does not hold a start', async () => {
    const w = world();
    await w.start(ONCE_B, KEY_B);
    w.card(KEY_B, 'processing');
    later(24 * HOUR + MINUTE);
    expect(await outcome(w.start(ONCE_A, KEY_A))).toBe('started');
    expect(await outcome(w.start(SUB_A, KEY_B2))).toBe('started');
  });

  it("G6 payment-intent for the SAME one-time package B with a new key while B's first payment is processing: held (the reopen double charge)", async () => {
    const w = world();
    await w.start(ONCE_B, KEY_B);
    w.card(KEY_B, 'processing');
    const before = w.writes();
    expect(await outcome(w.start(ONCE_B, KEY_B2))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it("G6 (control) B's first payment cannot charge: a new key for B starts a new payment, as today; B's own key still replays", async () => {
    const w = world();
    const first = await w.start(ONCE_B, KEY_B);
    expect(await outcome(w.start(ONCE_B, KEY_B2))).toBe('started');
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(2);
    // LS-1310-1 B1: while KEY_B2's payment may still charge, KEY_B's own payment is held too
    // (a payable sheet is never handed out then); never a new payment.
    w.card(KEY_B2, 'processing');
    expect(await outcome(w.start(ONCE_B, KEY_B))).toEqual(HELD);
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(2);
    // The same key is the same attempt: once KEY_B2 cannot charge, its payment comes back, never a new one.
    w.card(KEY_B2, 'requires_payment_method');
    await expect(w.start(ONCE_B, KEY_B)).resolves.toEqual(first);
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(2);
  });

  it("G6 subscription-intent for the same package B with a new key still reuses B's attempt, as today", async () => {
    const w = world();
    await w.start(SUB_B, KEY_B);
    await expect(w.start(SUB_B, KEY_B2)).resolves.toMatchObject({
      reused: true,
      subscription_id: w.attempt(KEY_B).stripe_subscription_id,
      purchase_id: w.attempt(KEY_B).id,
    });
    expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
    // B's first payment in flight: today's answer for that attempt, not the hold.
    w.card(KEY_B, 'processing');
    expect(await outcome(w.start(SUB_B, KEY_B2))).toEqual({
      status: 409,
      body: expect.objectContaining({ error: 'SUBSCRIPTION_ALREADY_ACTIVE' }),
    });
    expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
  });

  /** A reservation whose Stripe call is in flight: no Stripe id yet, last written `age` ago. */
  const reserved = (
    w: ReturnType<typeof world>,
    kind: 'one-time' | 'subscription',
    age: number,
  ) => {
    const at = new Date(Date.now() - age);
    const key = kind === 'one-time' ? `pi-${CLIENT}-${KEY_B}` : `sub-${CLIENT}-${KEY_B}`;
    w.prisma._purchases.push({
      id: `cp-reserved-${kind}`,
      client_user_id: CLIENT,
      coach_user_id: COACH,
      package_id: kind === 'one-time' ? ONCE_B.id : SUB_B.id,
      amount_cents: kind === 'one-time' ? 1900 : 7900,
      currency: 'usd',
      billing_type: kind === 'one-time' ? 'one_time' : 'recurring',
      stripe_checkout_session_id: kind === 'one-time' ? `pi-reserved-${key}` : reservedMarker(key),
      stripe_payment_intent_id: null,
      stripe_subscription_id: null,
      stripe_customer_id: kind === 'one-time' ? null : 'cus_1',
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
      stripe_destination_account: `acct_${COACH.slice(0, 4)}`,
      checkout_terms: null,
      status: 'pending',
      entitlement_active: false,
      trial_days: null,
      trial_started_at: null,
      idempotency_key: key,
      created_at: at,
      updated_at: at,
    });
  };

  it.each(['one-time', 'subscription'] as const)(
    'G7 a %s reservation with no Stripe id yet, written under 2 minutes ago, holds a start for A',
    async (kind) => {
      for (const a of [ONCE_A, SUB_A]) {
        const w = world();
        reserved(w, kind, 90_000);
        const before = w.writes();
        expect(await outcome(w.start(a, KEY_A))).toEqual(HELD);
        expect(w.writes()).toEqual(before);
      }
    },
  );

  it.each(['one-time', 'subscription'] as const)(
    'G7 a %s reservation with no Stripe id, last written over 2 minutes ago, is dead and holds nothing',
    async (kind) => {
      for (const a of [ONCE_A, SUB_A]) {
        const w = world();
        reserved(w, kind, 150_000);
        expect(await outcome(w.start(a, KEY_A))).toBe('started');
      }
    },
  );
});

// Fix round 1 (AUDIT LS 7911654873 and LO 7911596571 on b#1310; operator ruling OR-1221-F1).
describe('PACKAGE-PAY-GUARD-BE fix round 1 — every route that hands out a way to pay is held, and the reads are pinned', () => {
  /** An attempt row of this client with this coach, written straight into the database double. */
  const attemptRow = (w: World, over: Record<string, unknown>) => {
    const at = new Date(Date.now() - MINUTE);
    const key = `pi-${CLIENT}-${KEY_B}`;
    const row = {
      id: 'cp-crafted',
      client_user_id: CLIENT,
      coach_user_id: COACH,
      package_id: ONCE_B.id,
      amount_cents: 1900,
      currency: 'usd',
      billing_type: 'one_time',
      stripe_checkout_session_id: `pi-reserved-${key}`,
      stripe_payment_intent_id: null,
      stripe_subscription_id: null,
      stripe_customer_id: null,
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
      stripe_destination_account: `acct_${COACH.slice(0, 4)}`,
      checkout_terms: null,
      status: 'pending',
      entitlement_active: false,
      trial_days: null,
      trial_started_at: null,
      idempotency_key: key,
      created_at: at,
      updated_at: at,
      ...over,
    };
    w.prisma._purchases.push(row);
    return row;
  };
  const timedOut = () =>
    new StripeConnectApiError('Stripe request timed out', 503, 'request_timeout', null);
  const missing = (what: string) =>
    new StripeConnectApiError(`No such ${what}`, 404, 'resource_missing', 'invalid_request_error');
  /** The ids-only line a hold logs (LS-1310-1 N2). */
  const heldLines = (log: jest.SpyInstance) =>
    log.mock.calls
      .map(([m]) => String(m))
      .filter((m) => m.startsWith('billing.payment_start_held'));
  /**
   * Between the guard's read (outside the lock) and decide's re-check (under it), a row changes:
   * `change` runs inside ensureCustomer, which sits between the two.
   */
  const betweenReadAndLock = (w: World, change: () => void) =>
    jest.mocked(w.oneTime.ensureCustomer).mockImplementationOnce(async () => {
      change();
      return stub<ConnectCustomer>({ client_user_id: CLIENT, stripe_customer_id: 'cus_1' });
    });
  /** B's subscription reservation: its create ended unclear 3 minutes ago (no Stripe id, cleared). */
  const unboundB = (w: World) => {
    const key = `sub-${CLIENT}-${KEY_B}`;
    const at = new Date(Date.now() - 3 * MINUTE);
    return attemptRow(w, {
      id: 'cp-unbound-b',
      package_id: SUB_B.id,
      billing_type: 'recurring',
      amount_cents: 7900,
      stripe_checkout_session_id: retryMarker(key),
      stripe_customer_id: 'cus_1',
      idempotency_key: key,
      created_at: at,
      updated_at: at,
    });
  };

  describe('B1 (LS-1310-1) a replay of an earlier key hands out a sheet or mints only while nothing else with the coach may charge', () => {
    it('subscription-intent: a replay that would claim its unclear create and mint it is held, and the attempt is left unclaimed', async () => {
      const w = world();
      w.stripe.createSubscription.mockRejectedValueOnce(timedOut());
      expect(await outcome(w.start(SUB_A, KEY_A))).toMatchObject({ status: 503 });
      const marker = retryMarker(w.attempt(KEY_A).idempotency_key);
      expect(w.attempt(KEY_A).stripe_checkout_session_id).toBe(marker);
      later(3 * MINUTE); // A's create is no longer in flight: it cannot charge
      expect(await outcome(w.start(ONCE_B, KEY_B))).toBe('started');
      w.card(KEY_B, 'processing');
      const before = w.writes();
      expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD); // at 9da844ad: claimed and minted
      expect(w.writes()).toEqual(before);
      expect(w.attempt(KEY_A).stripe_checkout_session_id).toBe(marker);
      // Once B cannot charge, A's own key finishes A's own attempt, as today.
      w.card(KEY_B, 'canceled');
      expect(await outcome(w.start(SUB_A, KEY_A))).toBe('started');
      expect(w.attempt(KEY_A).stripe_subscription_id).toEqual(expect.any(String));
    });

    it('subscription-intent: a replay of a bound attempt with no stored sheet (its ephemeral key failed) is held before a fresh sheet is handed out', async () => {
      const w = world();
      w.stripe.createEphemeralKey.mockRejectedValueOnce(timedOut());
      expect(await outcome(w.start(SUB_A, KEY_A))).toMatchObject({ status: 503 });
      expect(w.attempt(KEY_A)).toMatchObject({ stripe_client_secret: null });
      expect(w.attempt(KEY_A).stripe_subscription_id).toEqual(expect.any(String));
      expect(await outcome(w.start(ONCE_B, KEY_B))).toBe('started'); // A awaits its card: cannot charge
      w.card(KEY_B, 'processing');
      const before = w.writes();
      expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD); // at 9da844ad: A's sheet comes back
      expect(w.writes()).toEqual(before);
      w.card(KEY_B, 'canceled');
      expect(await outcome(w.start(SUB_A, KEY_A))).toBe('started');
      expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
    });

    it('payment-intent: a replay whose own payment is finished still gets that answer, not the hold', async () => {
      const w = world();
      await w.start(ONCE_A, KEY_A);
      Object.assign(w.attempt(KEY_A), { status: 'paid', entitlement_active: true }); // the webhook
      expect(await outcome(w.start(ONCE_B, KEY_B))).toBe('started');
      w.card(KEY_B, 'processing');
      expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual({
        status: 409,
        body: expect.objectContaining({ error: 'PAYMENT_ALREADY_COMPLETE' }),
      });
    });

    it('subscription-intent: a replay whose own plan was paid a moment ago (before the webhook) still gets that answer, not the hold', async () => {
      const w = world();
      await w.start(SUB_A, KEY_A);
      expect(await outcome(w.start(ONCE_B, KEY_B))).toBe('started');
      w.card(KEY_B, 'processing');
      w.subscription(KEY_A, 'active'); // A was paid in its own sheet; the webhook is on its way
      expect(await outcome(w.start(SUB_A, KEY_A))).toEqual({
        status: 409,
        body: expect.objectContaining({ error: 'SUBSCRIPTION_ALREADY_ACTIVE' }),
      });
    });
  });

  it('B2 (LS-1310-1) under the lock: a one-time attempt of this package that started after the read holds a subscription for it', async () => {
    const w = world();
    const b = w.prisma._packages.find((p: CoachPackage) => p.id === ONCE_B.id);
    Object.assign(b, { billing_type: 'recurring', interval: 'month' }); // the coach made B renewing
    betweenReadAndLock(w, () => attemptRow(w, { id: 'cp-once-b', updated_at: new Date() }));
    const before = w.writes();
    expect(await outcome(w.start(b, KEY_B2))).toEqual(HELD);
    expect(w.writes()).toEqual({ ...before, attempts: before.attempts + 1 }); // only that one-time row
  });

  it.each([
    [
      'one-time B: its PaymentIntent',
      ONCE_B,
      (w: World): void =>
        w.stripe.retrievePaymentIntent.mockRejectedValue(missing('payment_intent')),
    ],
    [
      'subscription B: its subscription',
      SUB_B,
      (w: World): void =>
        w.stripe.retrieveSubscriptionForCheckout.mockRejectedValue(missing('subscription')),
    ],
  ] as const)(
    'C (LS C1 = LO C2) %s is gone from Stripe (404 resource_missing, C-679-3): it cannot charge, so A starts',
    async (_n, b, gone) => {
      for (const a of [ONCE_A, SUB_A]) {
        const w = world();
        await w.start(b, KEY_B);
        gone(w);
        expect(await outcome(w.start(a, KEY_A))).toBe('started');
      }
    },
  );

  it.each(['requires_action', 'requires_confirmation'] as const)(
    'L1 (LO N1) one-time B %s: only its closed sheet could finish it, so it cannot charge and A starts',
    async (state) => {
      for (const a of [ONCE_A, SUB_A]) {
        const w = world();
        await w.start(ONCE_B, KEY_B);
        w.stripe._intents.get(w.attempt(KEY_B).stripe_payment_intent_id).status = state;
        expect(await outcome(w.start(a, KEY_A))).toBe('started');
      }
    },
  );

  it('L5 (LO N1, LS X1) an older attempt that may charge behind a newer one that cannot is still read', async () => {
    const w = world();
    await w.start(ONCE_B, KEY_B); // B's sheet opened, then closed
    later(MINUTE);
    expect(await outcome(w.start(ONCE_A, KEY_A))).toBe('started'); // newer; its sheet closed too
    w.card(KEY_B, 'processing'); // B's card result came in late: it may charge
    later(MINUTE);
    expect(await outcome(w.start(SUB_A, KEY_B2))).toEqual(HELD);
  });

  it('L6 (LO N1, LS X3) under the lock: an attempt whose Stripe id moved after the read holds the start', async () => {
    const w = world();
    const b = unboundB(w);
    betweenReadAndLock(w, () => Object.assign(b, { stripe_subscription_id: 'sub_bound_late' }));
    const before = w.writes();
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });

  it('L7 (LO N1) only in-app attempts are read: a hosted Checkout row with this coach holds nothing (LS N4 is a follow-up)', async () => {
    for (const a of [ONCE_A, SUB_A]) {
      const w = world();
      attemptRow(w, {
        idempotency_key: `purchase-${CLIENT}-${ONCE_B.id}-20261221`,
        stripe_checkout_session_id: 'cs_hosted_1',
      });
      expect(await outcome(w.start(a, KEY_A))).toBe('started');
    }
  });

  it.each([
    ['granted (entitlement_active)', { entitlement_active: true }],
    ['a started trial (trial_started_at)', { trial_started_at: new Date('2026-12-21T11:00:00Z') }],
  ] as const)(
    'L8 (LO N1) an attempt already %s is never read, even with an open status: A starts',
    async (_n, over) => {
      for (const a of [ONCE_A, SUB_A]) {
        const w = world();
        attemptRow(w, { stripe_payment_intent_id: 'pi_crafted', ...over });
        w.stripe._intents.set('pi_crafted', {
          id: 'pi_crafted',
          client_secret: 'pi_crafted_secret_x',
          status: 'succeeded',
        });
        expect(await outcome(w.start(a, KEY_A))).toBe('started');
      }
    },
  );

  it('X2 (LS N7) a payment that may charge holds for hours, not minutes: still held at 5 and at 23 hours', async () => {
    const w = world();
    await w.start(ONCE_B, KEY_B);
    w.card(KEY_B, 'processing');
    later(5 * HOUR);
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD);
    later(18 * HOUR);
    expect(await outcome(w.start(SUB_A, KEY_B2))).toEqual(HELD);
  });

  it('N2 (LS-1310-1) a hold logs one line with ids only: the attempt, client, coach and package', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const w = world();
    await w.start(ONCE_B, KEY_B);
    w.card(KEY_B, 'processing');
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD);
    expect(heldLines(log)).toEqual([
      `billing.payment_start_held purchase=${w.attempt(KEY_B).id} client=${CLIENT} coach=${COACH} package=${ONCE_B.id}`,
    ]);
  });

  it('N2 (LS-1310-1) a hold under the lock logs the same ids-only line', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const w = world();
    const b = unboundB(w);
    betweenReadAndLock(w, () => Object.assign(b, { stripe_subscription_id: 'sub_bound_late' }));
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD);
    expect(heldLines(log)).toEqual([
      `billing.payment_start_held purchase=${b.id} client=${CLIENT} coach=${COACH} package=${SUB_B.id}`,
    ]);
  });
});
