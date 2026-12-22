// btest LO-1310-2 (AUDIT LO round 2 on b#1310, PACKAGE-PAY-GUARD-BE). Red at 133278ab.
// B1: the guard's read where (unclear-attempt-guard.ts:93-98) puts `package_id: { not: undefined }`
// inside an OR when no package is left out: payment-intent, and every same-key replay on both
// checkouts. Prisma leaves an undefined filter out, and an OR member with no condition drops out of
// the OR, so on PostgreSQL the OR is only `idempotency_key LIKE 'pi-<client>-%'`: those reads never
// see a renewing attempt. The SQL Prisma 6.19.3 sends to PostgreSQL 16 for payment-intent's read is
//   ... AND "idempotency_key" <> $11 AND "idempotency_key"::text LIKE $12   ($12 = 'pi-<client>-%')
// (test/btest-lo-1310r2.live.spec.ts shows it on a real database). At 9da844ad the same read had no
// such OR and read every attempt. The shared fake (test/support/b-recur-fakes.ts) answers
// `{ not: undefined }` as true, so every unit spec passes. Here the fake gets each findMany where as
// Prisma sends it (asPrismaSends), and the harness is the PR's own (test/btest-ls-1310r1.spec.ts).
import { HttpException } from '@nestjs/common';
import type { ClientPurchase, CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-21T12:00:00.000Z');
const KEY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const KEY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const KEY_A2 = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';

const isEmptyFilter = (v: unknown) =>
  !!v &&
  typeof v === 'object' &&
  !Array.isArray(v) &&
  !(v instanceof Date) &&
  Object.keys(v).length === 0;

/**
 * A where as Prisma sends it: a key whose value is undefined is left out; a field filter left with
 * no condition is dropped; an OR or AND member left with no condition drops out of its list (an AND
 * with no member adds nothing; an OR with no member matches nothing).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
function asPrismaSends(where: any): any {
  if (Array.isArray(where)) return where.map(asPrismaSends).filter((m) => !isEmptyFilter(m));
  if (where === null || typeof where !== 'object' || where instanceof Date) return where;
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const out: Record<string, any> = {};
  for (const [k, v] of Object.entries(where)) {
    if (v === undefined) continue;
    const sent = asPrismaSends(v);
    if (k !== 'OR' && k !== 'AND' && isEmptyFilter(sent)) continue;
    if (k === 'AND' && Array.isArray(sent) && sent.length === 0) continue;
    out[k] = sent;
  }
  return out;
}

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
// Coach C sells two renewing plans and a one-time package (#ALM-E131: the client picks one).
const SUB_A = pkg('pkg-sub-a');
const SUB_B = pkg('pkg-sub-b', { amount_cents: 7900 });
const ONCE_A = pkg('pkg-once-a', { ...once, amount_cents: 9900 });

function world() {
  const prisma = makeFakePrisma();
  const findMany = prisma.clientPurchase.findMany;
  prisma.clientPurchase.findMany = jest.fn(
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    (args: any = {}) => findMany({ ...args, where: asPrismaSends(args.where) }),
  );
  prisma._users.push(
    { id: CLIENT, email: 'client-email', name: 'Client', role: 'student', coach_id: COACH },
    { id: COACH, email: 'coach-email', name: 'Sam', role: 'coach', coach_id: null },
  );
  prisma._packages.push(...[SUB_A, SUB_B, ONCE_A].map((p) => ({ ...p })));
  prisma._accounts.push({
    coach_user_id: COACH,
    stripe_account_id: 'acct_c',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    disabled_reason: null,
    deauthorized_at: null,
  });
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
  // Built as checkout.module.ts builds it: it hands its read to payment-intent's guard.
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
  const card = (key: string, state: 'processing' | 'requires_payment_method') => {
    const row = attempt(key);
    if (row.stripe_subscription_id) {
      stripe._subs.get(row.stripe_subscription_id).latest_invoice.payment_intent.status = state;
      return;
    }
    const pi = intents.get(row.stripe_payment_intent_id ?? '');
    if (!pi) throw new Error(`no payment for ${key}`);
    pi.status = state;
  };
  /** Everything a start writes: attempts, and Stripe's create calls. */
  const writes = () => ({
    attempts: prisma._purchases.length,
    paymentIntents: stripe.createPaymentIntent.mock.calls.length,
    subscriptions: stripe.createSubscription.mock.calls.length,
    ephemeralKeys: stripe.createEphemeralKey.mock.calls.length,
  });
  return { start, card, writes, stripe };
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

describe('LO-1310-2 B1 — with no package left out, the guard still reads a renewing attempt (the where as Prisma sends it)', () => {
  it('renewing B is unclear; one-time A with a new key is held, no PaymentIntent created (green at 9da844ad)', async () => {
    const w = world();
    expect(await outcome(w.start(SUB_B, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing'); // B's first payment is unclear: it may still charge
    const before = w.writes();
    expect(await outcome(w.start(ONCE_A, KEY_A2))).toEqual(HELD); // at 133278ab: A starts
    expect(w.writes()).toEqual(before);
    // Once B cannot charge, A starts as today.
    w.card(KEY_B, 'requires_payment_method');
    expect(await outcome(w.start(ONCE_A, KEY_A2))).toBe('started');
  });

  it('LS-1310-1 B1, one-time A: A was opened and closed (key kept), renewing B is unclear; A again with its own key is held', async () => {
    const w = world();
    expect(await outcome(w.start(ONCE_A, KEY_A))).toBe('started'); // sheet closed: cannot charge
    expect(await outcome(w.start(SUB_B, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing');
    expect(await outcome(w.start(ONCE_A, KEY_A))).toEqual(HELD); // at 133278ab: A's payment comes back
    w.card(KEY_B, 'requires_payment_method');
    expect(await outcome(w.start(ONCE_A, KEY_A))).toBe('started');
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it('LS-1310-1 B1, renewing A: A was opened and closed (key kept), renewing B is unclear; A again with its own key is held', async () => {
    const w = world();
    expect(await outcome(w.start(SUB_A, KEY_A))).toBe('started'); // sheet closed: 'awaiting_payment'
    expect(await outcome(w.start(SUB_B, KEY_B))).toBe('started');
    w.card(KEY_B, 'processing');
    const before = w.writes();
    expect(await outcome(w.start(SUB_A, KEY_A))).toEqual(HELD); // at 133278ab: A's sheet comes back
    expect(w.writes()).toEqual(before);
    w.card(KEY_B, 'requires_payment_method');
    expect(await outcome(w.start(SUB_A, KEY_A))).toBe('started');
    expect(w.stripe.createSubscription).toHaveBeenCalledTimes(2);
  });
});
