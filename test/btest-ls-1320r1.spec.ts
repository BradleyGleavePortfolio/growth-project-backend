// LS-1320-1 B-TEST (attack lens, round 1) for PAY-REPLAY-GUARD-BE (b#1320).
//
// B1: the one-time same-key replay writes its new card key with an unconditional update after
// its re-read. When payment_intent.succeeded lands between that re-read and the write, the key is
// written onto a paid row whose cached credentials the webhook has just erased (B-SECRETS-3,
// CLEARED_PAYMENT_SECRETS), and the stored sheet of a payment that already went through is
// handed back. The CONTRACT (7923298383, P1) says such a replay gets its finished answer and no
// key is written. The renewing replay already writes only while the attempt is open (controls).
//
// B2: Gap 2 (LO-1090-1 follow-up 1): a replay must never hand back a payable sheet while another
// attempt of this client with that coach may still charge. The hold reads the 3 newest attempts
// by created_at in the last 24 hours. A replay hands out an older attempt's sheet once newer
// attempts exist (or, with this PR and b#1317, more than an hour later), so that attempt can be
// paid after newer ones were made, or after its 24 hours. While it may still charge, other
// replays and new starts with that coach no longer see it and hand out payable sheets.
import { HttpException } from '@nestjs/common';
import type { ClientPurchase, CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const NOW = new Date('2026-12-21T12:00:00.000Z');
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const KEY = (c: string) =>
  `${c.repeat(8)}-${c.repeat(4)}-4${c.repeat(3)}-8${c.repeat(3)}-${c.repeat(12)}`;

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
const SUB = pkg('pkg-sub');
// Five one-time packages of the same coach.
const ONCE = ['a', 'b', 'c', 'd', 'e'].map((s, i) =>
  pkg(`pkg-once-${s}`, { billing_type: 'one_time', interval: null, amount_cents: 1000 + i * 100 }),
);

function world() {
  const prisma = makeFakePrisma();
  prisma._users.push(
    { id: CLIENT, email: 'client-email', name: 'Client', role: 'student', coach_id: COACH },
    { id: COACH, email: 'coach-email', name: 'Sam', role: 'coach', coach_id: null },
  );
  prisma._packages.push(...[SUB, ...ONCE].map((p) => ({ ...p })));
  prisma._accounts.push({
    coach_user_id: COACH,
    stripe_account_id: 'acct_coach',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    disabled_reason: null,
    deauthorized_at: null,
  });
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
  // A new card key each mint (Stripe across a bucket edge, b#1317).
  let minted = 0;
  stripe.createEphemeralKey = jest.fn(async () => {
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
  const start = (p: CoachPackage, key: string) =>
    p.billing_type === 'one_time'
      ? oneTime.createPaymentIntentForClient(CLIENT, { package_id: p.id, idempotency_key: key })
      : subscriptions.createSubscriptionIntent(CLIENT, { package_id: p.id, idempotency_key: key });
  const attempt = (key: string): ClientPurchase =>
    prisma._purchases.find(
      (r: ClientPurchase) =>
        r.idempotency_key === `pi-${CLIENT}-${key}` || r.idempotency_key === `sub-${CLIENT}-${key}`,
    );
  /** The client pays the one-time sheet; Stripe took the money, the webhook is not in yet. */
  const paidBeforeWebhook = (key: string) => {
    const pi = intents.get(attempt(key).stripe_payment_intent_id ?? '');
    if (!pi) throw new Error(`no payment for ${key}`);
    pi.status = 'succeeded';
  };
  /**
   * A webhook that lands right before the replay's first write after its card key mint (any write
   * of the attempt row: update or updateMany). Returns whether it landed.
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
  return { prisma, start, attempt, paidBeforeWebhook, webhookBeforeReplayWrite };
}

const outcome = (p: Promise<unknown>) =>
  p.then(
    () => 'started',
    (e: unknown) =>
      e instanceof HttpException ? { status: e.getStatus(), body: e.getResponse() } : e,
  );
const HELD = { status: 503, body: expect.objectContaining({ error: 'PAYMENT_IN_PROGRESS' }) };
const later = (ms: number) => jest.setSystemTime(new Date(Date.now() + ms));
// payment_intent.succeeded on a one-time row (checkout-webhook-handler): paid, entitled, and the
// cached sheet credentials erased (B-SECRETS-3).
const SUCCEEDED_WEBHOOK = {
  status: 'paid',
  entitlement_active: true,
  stripe_client_secret: null,
  stripe_ephemeral_key: null,
};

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

describe('LS-1320-1 B1 — a replay never writes a card key onto a payment that finished', () => {
  it('B1a one-time: paid (webhook) after the re-read, before the write: no key on the paid row, its finished answer, no sheet', async () => {
    const w = world();
    await w.start(ONCE[0], KEY('a'));
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), SUCCEEDED_WEBHOOK);
    const res = await outcome(w.start(ONCE[0], KEY('a')));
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
    await w.start(ONCE[0], KEY('a'));
    w.attempt(KEY('a')).status = 'payment_failed';
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), SUCCEEDED_WEBHOOK);
    const res = await outcome(w.start(ONCE[0], KEY('a')));
    expect(landed()).toBe(true);
    expect(w.attempt(KEY('a')).stripe_ephemeral_key).toBeNull();
    expect(res).toEqual({
      status: 409,
      body: expect.objectContaining({ error: 'PAYMENT_ALREADY_COMPLETE' }),
    });
  });

  it('control, renewing: granted before the write: SUBSCRIPTION_ALREADY_ACTIVE, no key written (green at the head)', async () => {
    const w = world();
    const first = await w.start(SUB, KEY('a'));
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), {
      status: 'active',
      entitlement_active: true,
    });
    const res = await outcome(w.start(SUB, KEY('a')));
    expect(landed()).toBe(true);
    expect(w.attempt(KEY('a')).stripe_ephemeral_key).toBe(first.ephemeral_key);
    expect(res).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'SUBSCRIPTION_ALREADY_ACTIVE' }),
    });
  });

  it('control, renewing: ended before the write: SUBSCRIPTION_ATTEMPT_EXPIRED, no key written, no sheet (green at the head)', async () => {
    const w = world();
    const first = await w.start(SUB, KEY('a'));
    later(61 * MINUTE);
    const landed = w.webhookBeforeReplayWrite(KEY('a'), { status: 'expired' });
    const res = await outcome(w.start(SUB, KEY('a')));
    expect(landed()).toBe(true);
    expect(w.attempt(KEY('a')).stripe_ephemeral_key).toBe(first.ephemeral_key);
    expect(res).toEqual({
      status: 409,
      body: expect.objectContaining({ code: 'SUBSCRIPTION_ATTEMPT_EXPIRED' }),
    });
  });
});

describe('LS-1320-1 B2 — no payable sheet while an older attempt with the coach may still charge', () => {
  it('B2a replay: A opened, then B, C, D, E opened and closed; A reopened and paid (webhook not in): B again is held', async () => {
    const w = world();
    await w.start(ONCE[0], KEY('a'));
    for (const [i, k] of [
      [1, 'b'],
      [2, 'c'],
      [3, 'd'],
      [4, 'e'],
    ] as const) {
      later(MINUTE);
      await w.start(ONCE[i], KEY(k));
    }
    later(MINUTE);
    // A's sheet again (same key): the hold reads E, D and C; none may charge, so A's sheet opens.
    expect(await outcome(w.start(ONCE[0], KEY('a')))).toBe('started');
    w.paidBeforeWebhook(KEY('a'));
    later(MINUTE);
    // B again with its own key: the hold reads E, D and C, never A.
    expect(await outcome(w.start(ONCE[1], KEY('b')))).toEqual(HELD);
  });

  it('B2b replay: A opened yesterday (key kept), B opened today; A reopened 25 hours later and paid: B again is held', async () => {
    const w = world();
    await w.start(ONCE[0], KEY('a'));
    later(25 * HOUR);
    await w.start(ONCE[1], KEY('b'));
    // With this PR (and b#1317) A's reopened sheet gets a live card key, so it can be paid now.
    expect(await outcome(w.start(ONCE[0], KEY('a')))).toBe('started');
    w.paidBeforeWebhook(KEY('a'));
    later(MINUTE);
    // B again: the hold reads attempts created in the last 24 hours, never A.
    expect(await outcome(w.start(ONCE[1], KEY('b')))).toEqual(HELD);
  });

  it('B2c a new start: A opened, then B, C, D opened and closed; A reopened and paid: a start of E is held', async () => {
    const w = world();
    await w.start(ONCE[0], KEY('a'));
    for (const [i, k] of [
      [1, 'b'],
      [2, 'c'],
      [3, 'd'],
    ] as const) {
      later(MINUTE);
      await w.start(ONCE[i], KEY(k));
    }
    later(MINUTE);
    expect(await outcome(w.start(ONCE[0], KEY('a')))).toBe('started');
    w.paidBeforeWebhook(KEY('a'));
    later(MINUTE);
    expect(await outcome(w.start(ONCE[4], KEY('e')))).toEqual(HELD);
  });
});
