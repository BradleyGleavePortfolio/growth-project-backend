// PAY-ONCE-BE - a one-time package this client paid less than an hour ago is not sold again by a
// second tap. The payment went through, its confirmation was slow, and the phone said "wait a few
// seconds, then start again". The new start has a new key, and once the first row is in force the
// unclear-attempt guard (which reads unfinished attempts only) has nothing to hold it with.
//
// The real CheckoutService (card sheet and hosted checkout) and the real web pay page service run
// here on doubles. The same story runs over real HTTP on PostgreSQL in test/rls/pay-once-rls.spec.ts.
import { HttpException, Logger } from '@nestjs/common';
import { CheckoutService } from '../src/checkout/checkout.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { mintBuyerToken, recoverySecretKey } from '../src/storefront/buyer-check';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { makeFakePrisma } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

type Row = Record<string, any>;
const [CLIENT, OTHER_CLIENT, COACH] = ['client-1', 'client-2', 'coach-1'];
const [K1, K2] = ['key-1', 'key-2'];
const EMAIL = 'client-1@example.com';
const MINUTE = 60_000;
const NOW = new Date('2026-12-22T12:00:00.000Z');
const LONG_AGO = new Date('2026-09-01');
const COACH_ACCOUNT = {
  coach_user_id: COACH,
  stripe_account_id: 'acct_1',
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
  deauthorized_at: null,
};
const pkg = (id: string, over: Row = {}): Row => ({
  id,
  coach_id: COACH,
  coach: { id: COACH, name: 'Coach One', connect_account: COACH_ACCOUNT },
  name: id,
  amount_cents: 9900,
  currency: 'usd',
  billing_type: 'one_time',
  recurring_amount_cents: null,
  recurring_interval: null,
  is_active: true,
  archived_at: null,
  published_at: LONG_AGO,
  requires_contract: false,
  share_token: `token-${id}`,
  share_link_enabled: true,
  ...over,
});
const MONTHLY = { billing_type: 'recurring', interval: 'month' };
const config: any = {
  get: (k: string) => (k === 'CHECKOUT_RECOVERY_SECRET' ? 'x'.repeat(48) : undefined),
};
/** What the phone and the web page read today for a payment that is finished. */
const ALREADY_PAID = {
  status: 409,
  error: 'PAYMENT_ALREADY_COMPLETE',
  message: 'This payment is already complete. Your package is ready in your account.',
};
/** What a start settles with: 'started', or the refusal a person reads. */
const answer = (p: Promise<unknown>) =>
  p.then(
    () => 'started',
    (e: unknown) => {
      if (!(e instanceof HttpException)) throw e;
      return { status: e.getStatus(), ...Object(e.getResponse()) };
    },
  );
const later = (ms: number) => jest.setSystemTime(new Date(Date.now() + ms));

function world() {
  const prisma = makeFakePrisma();
  for (const id of [CLIENT, OTHER_CLIENT, COACH]) {
    const [role, coach_id] = id === COACH ? ['coach', null] : ['student', COACH];
    prisma._users.push({ id, email: `${id}@example.com`, name: id, role, coach_id });
  }
  prisma.user.findFirst = jest.fn(
    async ({ where }: Row) =>
      prisma._users.find((u: Row) => u.email === where.email.equals) ?? null,
  );
  prisma._packages.push(pkg('pkg-a'), pkg('pkg-b'), pkg('pkg-monthly', MONTHLY));
  prisma.coachPackage.findUnique = jest.fn(async ({ where }: Row) =>
    prisma._packages.find((p: Row) => p.id === where.id || p.share_token === where.share_token),
  );
  prisma._accounts.push(COACH_ACCOUNT);
  prisma.clientPurchase.upsert = jest.fn(async ({ create }: Row) =>
    prisma.clientPurchase.create({ data: create }),
  );
  const web: Row[] = [];
  prisma.guestCheckout = {
    findUnique: jest.fn(async () => null),
    // PAY-ONCE-2-BE: no web payment waits for its account step.
    findFirst: jest.fn(async () => null),
    create: jest.fn(async ({ data }: Row) => {
      web.push({ id: `web-${web.length + 1}`, ...data });
      return web[web.length - 1];
    }),
    update: jest.fn(async () => ({})),
  };

  let pages = 0;
  const statuses = new Map<string, string>();
  const stripe = {
    createPaymentIntent: jest.fn(async () => {
      const id = `pi_${statuses.size + 1}`;
      statuses.set(id, 'requires_payment_method');
      return { id, client_secret: `${id}_secret_x` };
    }),
    retrievePaymentIntent: jest.fn(async (id: string) => ({ id, status: statuses.get(id) })),
    createEphemeralKey: jest.fn(async () => ({ secret: 'ephemeral_x' })),
    createCheckoutSession: jest.fn(async () => {
      pages += 1;
      return { id: `cs_${pages}`, url: 'https://pay.example.com' };
    }),
  };
  const fees = { planFor: async () => ({ application_fee_cents: 1, head_coach_split_cents: 0 }) };
  // Reflect.construct keeps the partial doubles untyped without a banned cast.
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    prisma,
    stripe,
    { getById: async (id: string) => prisma._packages.find((p: Row) => p.id === id) ?? null },
    { ready: true },
    fees,
    { evaluate: async () => ({ ok: true }) },
  ]);
  const customer = jest
    .spyOn(checkout, 'ensureCustomer')
    .mockResolvedValue(stub({ stripe_customer_id: 'cus_1' }));
  jest.spyOn(checkout, 'ensurePriceForPackage').mockResolvedValue('one-price');
  const guests: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[prisma, stub<StripeConnectApiService>(stripe), {}, config, {}, checkout, fees],
  ]);

  /** The pay tap in the app: a card sheet for this key. */
  const start = (key: string, package_id = 'pkg-a', client = CLIENT) =>
    checkout.createPaymentIntentForClient(client, { package_id, idempotency_key: key });
  const hosted = (package_id = 'pkg-a') => checkout.createCheckoutForClient(CLIENT, { package_id });
  /** The web form. `proven`: the emailed code was entered on this page. */
  const webForm = (opts: { proven: boolean; email?: string; package_id?: string }) => {
    const token = `token-${opts.package_id ?? 'pkg-a'}`;
    const guest_email = opts.email ?? EMAIL;
    const buyer_token = opts.proven
      ? mintBuyerToken(recoverySecretKey(config), guest_email, token)
      : undefined;
    const form = { guest_name: 'Ann Lee', guest_phone: '+14155550100', guest_email, buyer_token };
    return guests.createIntent(token, { ...form, idempotency_key: 'web-key' });
  };
  const row = (key: string): Row =>
    prisma._purchases.find((r: Row) => r.idempotency_key === `pi-${CLIENT}-${key}`);
  /** The webhook records this purchase: paid, in force, its activation row written now. */
  const inForce = (r: Row, over: Row = {}) =>
    Object.assign(r, {
      ...{ status: 'paid', entitlement_active: true, stripe_client_secret: null },
      ...{ fanout: { purchase_id: r.id, created_at: new Date() } },
      ...over,
    });
  /** The client opens the sheet for K1, pays it, and the webhook lands. */
  const paidWith = async (over: Row = {}, package_id = 'pkg-a', client = CLIENT) => {
    await start(K1, package_id, client);
    const r = prisma._purchases[prisma._purchases.length - 1];
    statuses.set(r.stripe_payment_intent_id, 'succeeded');
    return inForce(r, over);
  };
  const made = () => ({
    rows: prisma._purchases.length,
    web: web.length,
    payments: stripe.createPaymentIntent.mock.calls.length,
    sessions: stripe.createCheckoutSession.mock.calls.length,
    cardKeys: stripe.createEphemeralKey.mock.calls.length,
    customers: customer.mock.calls.length,
  });
  return { prisma, stripe, statuses, start, hosted, webForm, row, inForce, paidWith, made };
}

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
  });
  jest.setSystemTime(NOW);
  for (const level of ['error', 'warn', 'log'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('PAY-ONCE-BE - the card sheet in the app (payment-intent)', () => {
  it('o1 paid, and "start again" with a new key: the existing 409 PAYMENT_ALREADY_COMPLETE, with no row and nothing sent to Stripe', async () => {
    const w = world();
    await w.paidWith();
    const before = w.made();
    later(5_000);
    expect(await answer(w.start(K2))).toEqual(ALREADY_PAID);
    expect(w.made()).toEqual(before);
  });

  it('o2 refused for the whole hour after it came into force, and started again from the hour on', async () => {
    const w = world();
    await w.paidWith();
    later(59 * MINUTE);
    expect(await answer(w.start(K2))).toEqual(ALREADY_PAID);
    later(MINUTE - 1);
    expect(await answer(w.start(K2))).toEqual(ALREADY_PAID);
    later(1);
    expect(await answer(w.start(K2))).toBe('started');
    expect(w.stripe.createPaymentIntent).toHaveBeenCalledTimes(2);
  });

  it('o3 a slow confirmation: the hour counts from when it came into force, not from when the sheet opened', async () => {
    const w = world();
    await w.start(K1);
    w.statuses.set('pi_1', 'succeeded');
    later(3 * 60 * MINUTE);
    w.inForce(w.row(K1));
    later(MINUTE);
    expect(await answer(w.start(K2))).toEqual(ALREADY_PAID);
  });

  it.each<[string, Row]>([
    ['refunded in full', { status: 'refunded', entitlement_active: false }],
    ['disputed (access may still be on)', { status: 'disputed' }],
    ['a lost dispute', { status: 'chargeback_lost', entitlement_active: false }],
    ['ended by the coach', { status: 'canceled', entitlement_active: false }],
    ['access switched off', { entitlement_active: false }],
    ['its time is over', { access_expires_at: new Date(NOW.getTime() - 1) }],
    ['the coach removed the client', { moved_away_at: NOW }],
    ['a coach gave it (invite grant)', { source: 'invite_grant:prepaid' }],
    ['a repeating plan', { billing_type: 'recurring' }],
    ['never in force', { fanout: null }],
  ])('o4 not refused: %s', async (_case, over) => {
    const w = world();
    await w.paidWith(over);
    later(MINUTE);
    expect(await answer(w.start(K2))).toBe('started');
  });

  it('o5 not refused: another package of the same coach, and the same package for another client', async () => {
    const w = world();
    await w.paidWith();
    later(MINUTE);
    expect(await answer(w.start(K2, 'pkg-b'))).toBe('started');
    expect(await answer(w.start(K2, 'pkg-a', OTHER_CLIENT))).toBe('started');
  });

  it('o6 the kept key of a second sheet, tapped again after the first one was paid: the same 409, and no new card key', async () => {
    const w = world();
    await w.start(K2);
    await w.paidWith();
    const before = w.made();
    later(MINUTE);
    expect(await answer(w.start(K2))).toEqual(ALREADY_PAID);
    expect(w.made()).toEqual(before);
    // After the hour the kept key hands its own sheet back, as today.
    later(60 * MINUTE);
    expect(await answer(w.start(K2))).toBe('started');
  });

  it("o7 a key's own finished answer still comes first: its refund is told as a refund, whatever was paid since", async () => {
    const w = world();
    await w.start(K2);
    Object.assign(w.row(K2), { status: 'refunded' });
    await w.paidWith();
    expect(await answer(w.start(K2))).toMatchObject({ error: 'PAYMENT_REFUNDED_OR_IN_REVIEW' });
  });

  it.each(['a new key', 'a kept key'])(
    'o8 the webhook lands between the two reads of a start (%s): it is still not started',
    async (kind) => {
      const w = world();
      if (kind === 'a kept key') await w.start(K2);
      await w.start(K1);
      w.statuses.set(w.row(K1).stripe_payment_intent_id, 'succeeded');
      const before = w.made();
      // Whichever read comes first, the payment is recorded right after it.
      const { clientPurchase } = w.prisma;
      for (const name of ['findMany', 'findFirst'] as const) {
        const read = clientPurchase[name].getMockImplementation();
        clientPurchase[name].mockImplementation(async (args: Row) => {
          const seen = await read(args);
          if (w.row(K1).status === 'pending') w.inForce(w.row(K1));
          return seen;
        });
      }
      expect(await answer(w.start(K2))).toMatchObject({ error: 'PAYMENT_IN_PROGRESS' });
      expect(w.made()).toEqual(before);
    },
  );

  it('o9 the rule costs one read', async () => {
    const w = world();
    await w.start(K1);
    expect(w.prisma.clientPurchase.findFirst).toHaveBeenCalledTimes(1);
    await w.start(K1); // the kept key
    expect(w.prisma.clientPurchase.findFirst).toHaveBeenCalledTimes(2);
  });
});

describe('PAY-ONCE-BE - the hosted checkout (sessions)', () => {
  it('h1 paid in the app: the same 409 before any Stripe call, and started again after the hour', async () => {
    const w = world();
    await w.paidWith();
    const before = w.made();
    later(59 * MINUTE);
    expect(await answer(w.hosted())).toEqual(ALREADY_PAID);
    expect(w.made()).toEqual(before);
    expect(await answer(w.hosted('pkg-b'))).toBe('started');
    later(MINUTE);
    expect(await answer(w.hosted())).toBe('started');
  });

  it('h2 a page opened before and asked for again after the payment is not handed out again', async () => {
    const w = world();
    await w.hosted();
    const session = { id: 'cs_1', url: 'https://pay.example.com' };
    const read = jest.fn(async () => session);
    Object.assign(w.stripe, { retrieveCheckoutSession: read });
    expect(await answer(w.hosted())).toBe('started');
    await w.paidWith();
    expect(await answer(w.hosted())).toEqual(ALREADY_PAID);
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('h3 a repeating plan does not read the rule: it has its own answer', async () => {
    const w = world();
    expect(await answer(w.hosted('pkg-monthly'))).toBe('started');
    expect(w.prisma.clientPurchase.findFirst).not.toHaveBeenCalled();
  });
});

describe('PAY-ONCE-BE - the web pay page form', () => {
  it('w1 the email has an account, the code was entered, and that client paid in the app: the same 409, no web row, no payment', async () => {
    const w = world();
    await w.paidWith();
    const before = w.made();
    later(59 * MINUTE);
    expect(await answer(w.webForm({ proven: true }))).toEqual(ALREADY_PAID);
    expect(w.made()).toEqual(before);
    expect(await answer(w.webForm({ proven: true, package_id: 'pkg-b' }))).toBe('started');
    later(MINUTE);
    expect(await answer(w.webForm({ proven: true }))).toBe('started');
  });

  it('w2 without the code the page still asks for it: nothing about the purchase is read or told', async () => {
    const w = world();
    await w.paidWith();
    w.prisma.clientPurchase.findFirst.mockClear();
    expect(await answer(w.webForm({ proven: false }))).toMatchObject({
      status: 403,
      error: 'BUYER_CODE_REQUIRED',
    });
    expect(w.prisma.clientPurchase.findFirst).not.toHaveBeenCalled();
  });

  it('w3 an email with no account pays as today, with no read; a known one costs one read', async () => {
    const w = world();
    expect(await answer(w.webForm({ proven: false, email: 'new@example.com' }))).toBe('started');
    expect(w.prisma.clientPurchase.findFirst).not.toHaveBeenCalled();
    expect(await answer(w.webForm({ proven: true }))).toBe('started');
    expect(w.prisma.clientPurchase.findFirst).toHaveBeenCalledTimes(1);
  });

  it('w4 a repeating plan on the web does not read the rule', async () => {
    const w = world();
    // Whatever the monthly start does next (it needs more of Stripe than this double has).
    await w.webForm({ proven: true, package_id: 'pkg-monthly' }).catch(() => undefined);
    expect(w.prisma.guestCheckout.create).toHaveBeenCalledTimes(1);
    // PAY-ONCE-2-BE: it asks the app's own two questions about a repeating plan instead.
    for (const [{ where }] of w.prisma.clientPurchase.findFirst.mock.calls) {
      expect(where).not.toHaveProperty('fanout');
    }
  });
});
