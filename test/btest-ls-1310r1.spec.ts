// btest LS-1310-1 (AUDIT LS round 1 on b#1310, PACKAGE-PAY-GUARD-BE). Red at 9da844ad.
// B1: a start that replays its own earlier key skips the guard, so a package whose sheet was closed
// (kept key, plans screen) can be paid while another package's card result is unclear.
// B2: subscription-intent leaves out every attempt of its own package, so a one-time payment of a
// package the coach has since made renewing is never read, and a second payment for it starts.
// The harness below is copied from test/package-pay-guard-be.spec.ts (the PR's own world).
import { HttpException } from '@nestjs/common';
import type { ClientPurchase, CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const OTHER_COACH = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-21T12:00:00.000Z');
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
  return { prisma, stripe, start, attempt, card, subscription, coachedBy, writes };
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

describe('LS-1310-1 B1 — a replay of an earlier key with this coach is held while another payment may still charge', () => {
  it('one-time A: its sheet was closed (key kept), B started and its card result is unclear; A again with its own key is held, not handed its payment', async () => {
    const w = world();
    const firstA = await w.start(ONCE_A, KEY_A); // A's card sheet opened, then closed: A cannot charge
    expect(await outcome(w.start(SUB_B, KEY_B))).toBe('started'); // the guard clears A, B starts
    w.card(KEY_B, 'processing'); // B's card result is unclear: it may still charge
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD); // at 9da844ad: A's payment comes back
    // Once B cannot charge, A's own key replays A's own payment, as today.
    w.card(KEY_B, 'requires_payment_method');
    await expect(w.start(ONCE_A, KEY_A)).resolves.toEqual(firstA);
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('renewing A: its sheet was closed (key kept), one-time B started and its card result is unclear; A again with its own key is held', async () => {
    const w = world();
    await w.start(SUB_A, KEY_A); // A's card sheet opened, then closed: 'awaiting_payment'
    expect(await outcome(w.start(ONCE_B, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing');
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD); // at 9da844ad: A's payment comes back
    w.card(KEY_B, 'canceled');
    expect(await outcome(w.start(SUB_A, KEY_A))).toBe('started');
    expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
  });
});

describe('LS-1310-1 B2 — a one-time payment of a package the coach then made renewing is read by subscription-intent', () => {
  it('one-time B processing; the coach makes B renewing; subscription-intent for B with a new key is held, no subscription created', async () => {
    const w = world();
    await w.start(ONCE_B, KEY_B);
    w.card(KEY_B, 'processing'); // B's one-time card result is unclear: it may still charge
    const b = w.prisma._packages.find((p: CoachPackage) => p.id === ONCE_B.id);
    Object.assign(b, { billing_type: 'recurring', interval: 'month' }); // PATCH /v1/packages/:id
    const before = w.writes();
    expect(await outcome(w.start(b, KEY_B2))).toEqual(HELD); // at 9da844ad: a subscription for B starts
    expect(w.writes()).toEqual(before);
  });
});
