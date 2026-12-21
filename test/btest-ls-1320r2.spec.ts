// btest LS-1320-2 (AUDIT LS round 2 on b#1320, PAY-REPLAY-GUARD-BE). Red at d4dcd2cd.
//
// B1: the hold (unclear-attempt-guard.ts) reads the 3 attempts most recently WRITTEN and takes that
// as the time each was handed out. A write that is not a hand-out moves an attempt up too: a
// payment_intent.payment_failed event (applyPaymentIntentFailed, a compare-and-set updateMany that
// moves updated_at) that Stripe delivers late or out of order (B-661-3). So after A is reopened
// (same key) and paid, with its success event not in yet, three late decline events of older
// attempts B, C and D push A out of the 3 read, and a new key for A's own package gets a second
// PaymentIntent while A's payment went through.
//
// The world, the Stripe double and the PostgreSQL-order double below are this PR's own
// (test/pay-replay-guard-be.spec.ts lines 18-326, unchanged). The shared fake answers a list orderBy
// as inserted (the 3 oldest), which would read A and hide this; the PR's double orders as
// PostgreSQL does (checked on PostgreSQL 16 with Prisma 6.19.3 in the AUDIT).
import { HttpException } from '@nestjs/common';
import type { ClientPurchase, CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const OTHER_COACH = '55555555-5555-4555-8555-555555555555';
const NOW = new Date('2026-12-21T12:00:00.000Z');
const SECOND = 1000;
const MINUTE = 60 * SECOND;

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

const KEY = (c: string) =>
  `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;

type HookDeps = ConstructorParameters<typeof CheckoutWebhookHandlerService>;
type HookArgs = Parameters<CheckoutWebhookHandlerService['handle']>;

/** The real webhook handler on the same database double (wired as b-recur-subscription-webhooks wires it). */
function webhooks(prisma: HookDeps[0]) {
  return new CheckoutWebhookHandlerService(
    prisma,
    stub<HookDeps[1]>({ retrieveSubscription: jest.fn(), retrievePaymentIntent: jest.fn() }),
    stub<HookDeps[2]>({
      onChargeSucceeded: jest.fn(async () => ({
        charge_id: null,
        ledger_entries: 0,
        transfer_enqueued: false,
      })),
    }),
    stub<HookDeps[3]>({
      recordFailure: jest.fn(),
      recordResolution: jest.fn(async () => null),
      terminate: jest.fn(async () => null),
    }),
    undefined,
    stub<HookDeps[5]>({
      onPurchaseEntitled: jest.fn(async () => undefined),
      cancelPendingForPurchase: jest.fn(async () => 0),
    }),
  );
}
let eventSeq = 0;
/** Stripe's payment_intent.payment_failed for a card declined on that PaymentIntent's sheet. */
const declined = (paymentIntentId: string) =>
  stub<HookArgs[0]>({
    id: `evt_btest_decline_${(eventSeq += 1)}`,
    type: 'payment_intent.payment_failed',
    data: {
      object: {
        id: paymentIntentId,
        last_payment_error: { message: 'Your card was declined.' },
        metadata: {},
      },
    },
  });

/** A (package A) opened first; B, C, D (three other packages of the coach) opened after it. */
async function fourAttempts(w: ReturnType<typeof world>) {
  await w.start(ONCE_A, KEY('a'));
  for (const [p, k] of [
    [ONCE_B, 'b'],
    [ONCE_C, 'c'],
    [ONCE_D, 'd'],
  ] as const) {
    later(MINUTE);
    // Each sheet opened, a card declined on it, the sheet closed.
    await w.start(p, KEY(k));
  }
  later(MINUTE);
  // The Plans screen kept A's key: A's sheet again (none of the others may charge), and A is paid.
  expect(await outcome(w.start(ONCE_A, KEY('a')))).toBe('started');
  w.card(KEY('a'), 'succeeded'); // its payment_intent.succeeded is not in yet
  later(MINUTE);
}

describe('LS-1320-2 B1 — the hold reads by last write, and a late decline event is a write', () => {
  it('B1 A reopened and paid (its success event not in); the late decline events of B, C and D land; a new key for package A is held, no second PaymentIntent', async () => {
    const w = world();
    const hook = webhooks(w.prisma);
    await fourAttempts(w);
    // The three earlier declines reach the server only now (Stripe retries a failed delivery).
    for (const k of ['b', 'c', 'd']) {
      const paymentIntentId = String(w.attempt(KEY(k)).stripe_payment_intent_id);
      expect(await hook.handle(declined(paymentIntentId), w.prisma)).toMatchObject({
        claimed: true,
      });
      expect(w.attempt(KEY(k)).status).toBe('payment_failed');
    }
    later(SECOND);
    const before = w.writes();
    // Another surface sends a new key for package A while A's payment went through.
    expect(await outcome(w.start(ONCE_A, KEY('f')))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });

  it('control (green at the head): the same with no late decline events is held', async () => {
    const w = world();
    await fourAttempts(w);
    const before = w.writes();
    expect(await outcome(w.start(ONCE_A, KEY('f')))).toEqual(HELD);
    expect(w.writes()).toEqual(before);
  });
});
