// PAY-ONCE-2-BE - a client with a running plan is not sold a second one on the web page, and a web
// payment whose account step still waits holds a second start on every door.
//
// The app answered a second start of a repeating package from its own rows; the web form never asked,
// so a proven client with that plan in force paid for a second one there (LO F1 on PAY-ONCE-BE). And a
// web payment has no purchase until its account step is done, so nothing could hold with it (LS C1).
//
// The real CheckoutService, SubscriptionCheckoutService and web pay page service run here on doubles.
// The same story runs over real HTTP on PostgreSQL in test/rls/pay-once-rls.spec.ts (r cases).
import { HttpException, Logger } from '@nestjs/common';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { mintBuyerToken, recoverySecretKey } from '../src/storefront/buyer-check';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { makeFakePrisma, makeFakeStripe, matchWhere } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

type Row = Record<string, any>;
const [CLIENT, OTHER_CLIENT, COACH] = ['client-1', 'client-2', 'coach-1'];
const EMAIL = `${CLIENT}@example.com`;
const NOW = new Date('2026-12-22T12:00:00.000Z');
const DAY = 86_400_000;
const COACH_ACCOUNT = {
  ...{ coach_user_id: COACH, stripe_account_id: 'acct_1', charges_enabled: true },
  ...{ payouts_enabled: true, details_submitted: true, disabled_reason: null },
  deauthorized_at: null,
};
const pkg = (id: string, over: Row = {}): Row => ({
  ...{ id, coach_id: COACH, name: id, amount_cents: 9900, currency: 'usd' },
  coach: { id: COACH, name: 'Coach One', connect_account: COACH_ACCOUNT },
  ...{ billing_type: 'one_time', recurring_amount_cents: null, recurring_interval: null },
  ...{ is_active: true, archived_at: null, published_at: new Date('2026-09-01'), trial_days: 0 },
  ...{ requires_contract: false, share_token: `token-${id}`, share_link_enabled: true },
  ...over,
});
const MONTHLY = { billing_type: 'recurring', interval: 'month', interval_count: 1 };
const COMBO = { recurring_amount_cents: 4900, recurring_interval: 'month' };
const config: any = {
  get: (k: string) => (k === 'CHECKOUT_RECOVERY_SECRET' ? 'x'.repeat(48) : undefined),
};

/** The answers that exist today, word for word (subscription-errors.ts, finishedPaymentReplay). */
const RUNNING = {
  ...{ status: 409, error: 'SUBSCRIPTION_ALREADY_ACTIVE' },
  message:
    'You already have this plan, so nothing more was charged. Open Your plan to see your next charge date.',
};
const ENDING = {
  ...{ status: 409, error: 'SUBSCRIPTION_ALREADY_ACTIVE' },
  message:
    'You already have this plan, and it is set to end at the close of this period. Keep it from Your plan instead of starting it again.',
};
const BOUGHT = {
  ...{ status: 409, error: 'PACKAGE_ALREADY_INCLUDED' },
  message: 'You already have this plan, so nothing was charged. Open Your plan to see it.',
};
const GIVEN = {
  ...{ status: 409, error: 'PACKAGE_ALREADY_INCLUDED' },
  message:
    'This plan is already included for you through your coach, so there is nothing to pay. Open Your plan to see it.',
};
const PAID = {
  ...{ status: 409, error: 'PAYMENT_ALREADY_COMPLETE' },
  message: 'This payment is already complete. Your package is ready in your account.',
};
/** What a start settles with: 'started', or the refusal a person reads. */
const answer = (p: Promise<unknown>) =>
  p.then(
    () => 'started' as const,
    (e: unknown): Row => {
      if (!(e instanceof HttpException)) throw e;
      return { status: e.getStatus(), ...Object(e.getResponse()) };
    },
  );

function world() {
  const prisma = makeFakePrisma();
  for (const id of [CLIENT, OTHER_CLIENT, COACH]) {
    const [role, coach_id] = id === COACH ? ['coach', null] : ['student', COACH];
    prisma._users.push({ id, email: `${id}@example.com`, name: id, role, coach_id });
  }
  prisma.user.findFirst = jest.fn(
    async ({ where }: Row) =>
      prisma._users.find((u: Row) => u.email.toLowerCase() === where.email.equals) ?? null,
  );
  prisma._packages.push(
    ...[pkg('once'), pkg('monthly', MONTHLY), pkg('other-monthly', MONTHLY), pkg('combo', COMBO)],
  );
  prisma.coachPackage.findUnique = jest.fn(async ({ where }: Row) =>
    prisma._packages.find((p: Row) => p.id === where.id || p.share_token === where.share_token),
  );
  prisma._accounts.push(COACH_ACCOUNT);
  prisma.clientPurchase.upsert = jest.fn(async ({ create }: Row) =>
    prisma.clientPurchase.create({ data: create }),
  );
  const web: Row[] = [];
  const webRow = (where: Row) => web.find((r) => matchWhere(r, where)) ?? null;
  prisma.guestCheckout = {
    findUnique: jest.fn(async ({ where }: Row) => webRow(where)),
    findFirst: jest.fn(async ({ where }: Row) => webRow(where)),
    create: jest.fn(async ({ data }: Row) => {
      web.push({ id: `web-${web.length + 1}`, retry_count: 0, last_error: null, ...data });
      return web[web.length - 1];
    }),
    update: jest.fn(async ({ where, data }: Row) => Object.assign(webRow(where) ?? {}, data)),
  };

  const stripe = makeFakeStripe();
  const card = async (a: Row) => ({
    ...{ id: `pi_${a.idempotencyKey}`, client_secret: `pi_${a.idempotencyKey}_secret` },
    status: 'requires_payment_method',
  });
  Object.assign(stripe, {
    createPaymentIntent: jest.fn(card),
    retrievePaymentIntent: jest.fn(async (id: string) => ({
      ...{ id, client_secret: `${id}_secret`, status: 'requires_payment_method' },
    })),
    createCheckoutSession: jest.fn(async () => ({ id: 'cs_1', url: 'https://pay.example.com' })),
    createCustomer: jest.fn(async () => ({ id: 'cus_web' })),
  });
  const packages = {
    getById: async (id: string) => prisma._packages.find((p: Row) => p.id === id) ?? null,
  };
  const fees = { planFor: async () => ({ application_fee_cents: 1, head_coach_split_cents: 0 }) };
  // Reflect.construct keeps the partial doubles untyped without a banned cast.
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    ...[prisma, stripe, packages, { ready: true }, fees, { evaluate: async () => ({ ok: true }) }],
  ]);
  const customer = jest
    .spyOn(checkout, 'ensureCustomer')
    .mockResolvedValue(stub({ stripe_customer_id: 'cus_1' }));
  jest.spyOn(checkout, 'ensurePriceForPackage').mockResolvedValue('one-price');
  jest.spyOn(checkout, 'ensureRecurringPriceForPackage').mockResolvedValue('monthly-price');
  const plans: SubscriptionCheckoutService = Reflect.construct(SubscriptionCheckoutService, [
    ...[prisma, stripe, packages, { ready: true }, fees, checkout],
  ]);
  const guests: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[prisma, stripe, {}, config, {}, checkout, fees],
  ]);

  /** The pay tap in the app: its own route for a repeating package and for a one-time one. */
  const app = (package_id: string, idempotency_key: string, client = CLIENT) =>
    package_id === 'once'
      ? checkout.createPaymentIntentForClient(client, { package_id, idempotency_key })
      : plans.createSubscriptionIntent(client, { package_id, idempotency_key });
  const hosted = (package_id: string) => checkout.createCheckoutForClient(CLIENT, { package_id });
  /** Pay on the web form. `code`: the emailed code was entered on this page. */
  const form = (package_id: string, key: string, over: { code?: boolean; email?: string } = {}) => {
    const [token, guest_email] = [`token-${package_id}`, over.email ?? EMAIL];
    const buyer_token =
      over.code === false
        ? undefined
        : mintBuyerToken(recoverySecretKey(config), guest_email, token);
    const who = { guest_name: 'Ann Lee', guest_phone: '+14155550100', guest_email };
    return guests.createIntent(token, { ...who, buyer_token, idempotency_key: key });
  };
  /** A purchase of this client, in the state under test. */
  const has = (over: Row, package_id = 'monthly') => {
    const n = prisma._purchases.length + 1;
    const row = {
      ...{ id: `buy-${n}`, client_user_id: CLIENT, coach_user_id: COACH, package_id },
      ...{ idempotency_key: `old-${n}`, stripe_checkout_session_id: `old-${n}` },
      ...{ billing_type: 'recurring', stripe_subscription_id: `sub_old_${n}`, source: null },
      ...{ status: 'active', entitlement_active: true, trial_started_at: null, trial_days: null },
      ...{ cancel_at_period_end: false, access_expires_at: null, moved_away_at: null },
      ...{ current_period_end: new Date(NOW.getTime() + 20 * DAY), created_at: new Date(NOW) },
      ...over,
    };
    prisma._purchases.push(row);
    return row;
  };
  /** A web payment row of this client, in the state under test. */
  const webHas = (over: Row, package_id = 'monthly') => {
    const n = web.length + 1;
    const row = {
      ...{ id: `web-${n}`, package_id, guest_email: EMAIL, idempotency_key: `old-web-${n}` },
      ...{ stripe_payment_intent_id: `pi_old_${n}`, stripe_subscription_id: `sub_web_${n}` },
      ...{ status: 'paid', retry_count: 0, last_error: null },
      ...{ expires_at: new Date(NOW.getTime() + DAY), created_at: new Date(NOW) },
      ...over,
    };
    web.push(row);
    return row;
  };
  /** Everything a start can make. */
  const made = () => ({
    ...{ rows: prisma._purchases.length, web: web.length, customers: customer.mock.calls.length },
    ...{ webCustomers: stripe.createCustomer.mock.calls.length },
    plans: stripe.createSubscription.mock.calls.length,
    payments: stripe.createPaymentIntent.mock.calls.length,
    pages: stripe.createCheckoutSession.mock.calls.length,
    cardKeys: stripe.createEphemeralKey.mock.calls.length,
  });
  return { prisma, web, app, hosted, form, has, webHas, made };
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

const off = { entitlement_active: false };
const noPlan = { stripe_subscription_id: null, billing_type: 'one_time' };
/** Each state of the client's own purchase of this package, and the one answer of both doors. */
const STATES: Array<[string, Row, Row | 'started']> = [
  ['active', {}, RUNNING],
  ['trialing, card saved', { status: 'trialing', trial_started_at: NOW }, RUNNING],
  [
    'trialing, card saved, access not on yet',
    { status: 'trialing', trial_started_at: NOW, ...off },
    RUNNING,
  ],
  ['a payment is late (past_due)', { status: 'past_due' }, RUNNING],
  ['unpaid, access off', { status: 'unpaid', ...off }, RUNNING],
  ['set to end at the close of the period', { cancel_at_period_end: true }, ENDING],
  ['the bank asks about a payment, access still on', { status: 'disputed' }, RUNNING],
  ['given with an invite code', { ...noPlan, source: 'invite_grant:prepaid' }, GIVEN],
  ['claimed for free', { ...noPlan, source: 'free_package_claim' }, GIVEN],
  [
    'bought once, still in its time',
    { ...noPlan, status: 'paid', access_expires_at: new Date(NOW.getTime() + DAY) },
    BOUGHT,
  ],
  [
    'bought once, its time is over',
    { ...noPlan, status: 'paid', access_expires_at: new Date(NOW.getTime() - 1) },
    'started',
  ],
  ['ended at its period', { status: 'canceled', cancel_at_period_end: true, ...off }, 'started'],
  ['ended by the coach', { status: 'canceled', ...off }, 'started'],
  ['never paid in time (expired)', { status: 'expired', ...off }, 'started'],
  ['refunded in full', { status: 'refunded', ...off }, 'started'],
  ['the bank asks, access off', { status: 'disputed', ...off }, 'started'],
  ['the bank took the payment back', { status: 'chargeback_lost', ...off }, 'started'],
];

describe('PAY-ONCE-2-BE - a repeating package: the web form answers as the app does', () => {
  it.each(STATES)('p1 %s: one answer on both doors', async (_state, over, expected) => {
    const w = world();
    w.has(over);
    const before = w.made();
    const app = await answer(w.app('monthly', 'app-key'));
    if (expected === 'started') {
      expect(app).toBe('started');
    } else {
      expect(app).toMatchObject(expected);
      expect(w.made()).toMatchObject({ rows: before.rows, plans: 0, web: 0, webCustomers: 0 });
    }
    const w2 = world();
    w2.has(over);
    const web = await answer(w2.form('monthly', 'web-key'));
    // Word for word and field for field what the app says, before any row or Stripe object.
    expect(web).toEqual(app);
    if (expected !== 'started') expect(w2.made()).toEqual(before);
  });

  it('p2 a combo (a first price and a repeating one) is a repeating package too', async () => {
    const w = world();
    w.has({}, 'combo');
    const before = w.made();
    expect(await answer(w.form('combo', 'web-key'))).toMatchObject(RUNNING);
    expect(w.made()).toEqual(before);
  });

  it('p3 without the code the page still asks for it: nothing about a plan is read or told', async () => {
    const w = world();
    w.has({});
    w.webHas({});
    expect(await answer(w.form('monthly', 'web-key', { code: false }))).toMatchObject({
      ...{ status: 403, error: 'BUYER_CODE_REQUIRED' },
    });
    expect(w.prisma.clientPurchase.findFirst).not.toHaveBeenCalled();
    expect(w.prisma.guestCheckout.findFirst).not.toHaveBeenCalled();
  });

  it("p4 another package of the same coach, and another client's plan, change nothing", async () => {
    const w = world();
    w.has({});
    expect(await answer(w.form('other-monthly', 'web-1'))).toBe('started');
    expect(await answer(w.form('monthly', 'web-2', { email: `${OTHER_CLIENT}@example.com` }))).toBe(
      'started',
    );
  });

  it('p5 two tabs with the form open, the first one paid: Pay in the second one gets the answer', async () => {
    const w = world();
    expect(await answer(w.form('monthly', 'tab-1'))).toBe('started');
    expect(await answer(w.form('monthly', 'tab-2'))).toBe('started');
    w.web[0].status = 'converted';
    w.has({ stripe_subscription_id: w.web[0].stripe_subscription_id });
    const before = w.made();
    expect(await answer(w.form('monthly', 'tab-2'))).toMatchObject(RUNNING);
    expect(w.made()).toEqual(before);
  });

  it('p6 an app sheet opened first, the plan then paid on the web: the kept key is not handed out again', async () => {
    const w = world();
    expect(await answer(w.app('monthly', 'app-key'))).toBe('started');
    expect(await answer(w.app('monthly', 'app-key'))).toBe('started');
    w.has({});
    const before = w.made();
    expect(await answer(w.app('monthly', 'app-key'))).toMatchObject(RUNNING);
    expect(w.made()).toEqual(before);
  });
});

/** Every door of a signed-in client, or of a buyer who proved the email. */
const DOORS: Array<[string, string, (w: ReturnType<typeof world>) => Promise<unknown>]> = [
  ['the web form', 'monthly', (w) => w.form('monthly', 'web-key')],
  ['the web form', 'once', (w) => w.form('once', 'web-key')],
  ['the app', 'monthly', (w) => w.app('monthly', 'app-key')],
  ['the app', 'once', (w) => w.app('once', 'app-key')],
  ['the hosted page', 'once', (w) => w.hosted('once')],
  ['the hosted page', 'monthly', (w) => w.hosted('monthly')],
];
const WAITING: Array<[string, Row]> = [
  ['paid', { status: 'paid' }],
  ['tried again soon', { status: 'conversion_failed_retryable', retry_count: 2 }],
  [
    'out of tries, a person has to look',
    { status: 'conversion_failed_terminal', retry_count: 5, last_error: 'supabase:x' },
  ],
];

describe('PAY-ONCE-2-BE - a recorded web payment whose account step waits', () => {
  it.each(DOORS.flatMap(([door, id, go]) => WAITING.map(([s, row]) => ({ door, id, go, s, row }))))(
    'q1 $door, $id package, the first payment is $s: it is complete, and nothing is made',
    async ({ id, go, row }) => {
      const w = world();
      w.webHas(row, id);
      const before = w.made();
      expect(await answer(go(w))).toEqual(PAID);
      expect(w.made()).toEqual(before);
    },
  );

  it.each(['monthly', 'once'])(
    'q2 an app sheet for the %s package opened before that web payment: its kept key is not handed out again',
    async (id) => {
      const w = world();
      expect(await answer(w.app(id, 'app-key'))).toBe('started');
      w.webHas({}, id);
      const before = w.made();
      expect(await answer(w.app(id, 'app-key'))).toEqual(PAID);
      expect(w.made()).toEqual(before);
    },
  );

  it.each<[string, Row] | [string, Row, string]>([
    ['not paid yet', { status: 'pending' }],
    ['declined', { status: 'failed' }],
    ['refunded', { status: 'refunded' }],
    ['the bank asks about it', { status: 'disputed' }],
    ['its account is made (the purchase answers from here on)', { status: 'converted' }],
    ['given up before any payment was recorded', { status: 'conversion_failed_terminal' }],
    [
      'a free trial that could not start: nothing was charged',
      {
        ...{ status: 'conversion_failed_terminal', retry_count: 5 },
        stripe_payment_intent_id: 'seti_1',
      },
    ],
    ['the payment of another email', { guest_email: 'someone@example.com' }],
    ['a payment for another package', {}, 'other-monthly'],
  ])('q3 it does not hold: %s', async (...[, row, id]) => {
    const w = world();
    w.webHas(row, id);
    expect(await answer(w.form('monthly', 'web-key'))).toBe('started');
    const w2 = world();
    w2.webHas(row, id);
    expect(await answer(w2.app('monthly', 'app-key'))).toBe('started');
  });

  it('q4 an email with no account is not asked and not told: it starts as today', async () => {
    const w = world();
    w.webHas({ guest_email: 'new@example.com' });
    expect(
      await answer(w.form('monthly', 'web-key', { code: false, email: 'new@example.com' })),
    ).toBe('started');
    expect(w.prisma.guestCheckout.findFirst).not.toHaveBeenCalled();
  });

  it('q5 an account whose email is stored with capitals is the same person', async () => {
    const w = world();
    w.prisma._users[0].email = 'Client-1@Example.com';
    w.webHas({});
    expect(await answer(w.app('monthly', 'app-key'))).toEqual(PAID);
  });

  const KEPT = DOORS.slice(2, 4).map(([door, id, go]) => ({ door: `${door}, a kept key`, id, go }));
  it.each([...DOORS.slice(0, 5).map(([door, id, go]) => ({ door, id, go })), ...KEPT])(
    'q6 the account step ends between the two questions of a start ($door, $id): it is still not started',
    async ({ door, id, go }) => {
      const w = world();
      if (door.endsWith('a kept key')) expect(await answer(go(w))).toBe('started');
      const waiting = w.webHas({}, id);
      const before = w.made();
      const done = () => {
        if (waiting.status !== 'paid') return;
        waiting.status = 'converted';
        w.has(
          id === 'once'
            ? { ...noPlan, status: 'paid', fanout: { created_at: new Date() } }
            : { stripe_subscription_id: waiting.stripe_subscription_id },
          id,
        );
      };
      // Whichever question is asked first (is a web payment waiting; does the client have it), the
      // purchase appears right after its answer.
      for (const table of ['clientPurchase', 'guestCheckout'] as const) {
        const read = w.prisma[table].findFirst.getMockImplementation();
        w.prisma[table].findFirst.mockImplementation(async (args: Row) => {
          const seen = await read(args);
          const row = seen && { ...seen };
          const { fanout, stripe_subscription_id: plan } = args.where;
          if (table === 'guestCheckout' || fanout || plan) done();
          return row;
        });
      }
      expect(await answer(go(w))).toMatchObject({ status: 409 });
      const { rows: _rows, ...sold } = before;
      expect(w.made()).toMatchObject(sold);
    },
  );
});
