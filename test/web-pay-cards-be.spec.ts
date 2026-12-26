// WEB-PAY-CARDS-BE: a package paid once on a coach's web pay page takes cards only (Apple Pay is a
// card), as the hosted checkout and every plan do. Every other request stays the same to the letter.
// And a refund or a dispute of a plan that is over at Stripe is written down like any other.
// Stripe is a double here: no request leaves this process, and no key is read.
import { Logger } from '@nestjs/common';
import { CheckoutService } from '../src/checkout/checkout.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { LostWebhookReconcileService } from '../src/storefront/lost-webhook-reconcile.service';
import { makeFakePrisma } from './support/b-recur-fakes';
import { stub } from './utils/trial-fakes';

type Json = Record<string, unknown>;
type Form = Record<string, string>;
const COACH = '22222222-2222-4222-8222-222222222222';
const CLIENT = '11111111-1111-4111-8111-111111111111';
const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

/** The real forms of the real client, kept in place of being sent. */
class Recording extends StripeConnectApiService {
  sent: Array<[path: string, key: string | null, form: Form]> = [];
  requireSecret = () => 'stand-in';
  protected fetchImpl: typeof fetch = async (input, init) => {
    const path = new URL(String(input)).pathname.replace('/v1', '');
    const trial = String(init?.body).includes('trial_period_days');
    if (init?.method === 'POST') {
      const form = Object.fromEntries(new URLSearchParams(String(init.body)));
      this.sent.push([path, new Headers(init.headers).get('Idempotency-Key'), form]);
    }
    const payment = { id: 'pi_1', client_secret: 'pi_1_answer', status: 'requires_payment_method' };
    const setup = { ...payment, id: 'seti_card01', client_secret: 'seti_card01_answer' };
    const answers: Json = {
      '/customers': { id: 'cus_1' },
      '/ephemeral_keys': { secret: 'stand-in' },
      '/subscriptions': {
        ...{ id: 'sub_1', status: trial ? 'trialing' : 'incomplete' },
        ...{ latest_invoice: { payment_intent: payment }, pending_setup_intent: setup },
      },
    };
    const answer = path.startsWith('/setup_intents') ? setup : (answers[path] ?? payment);
    return new Response(JSON.stringify(answer), { status: 200 });
  };
}

const READY = {
  ...{ stripe_account_id: 'acct_coach', charges_enabled: true, payouts_enabled: true },
  ...{ details_submitted: true, disabled_reason: null, deauthorized_at: null },
};
const pkg = (over: Json) => ({
  ...{ id: 'pkg-1', coach_id: COACH, name: 'Coaching', amount_cents: 29_700, currency: 'usd' },
  ...{ billing_type: 'one_time', interval: null, interval_count: 1, trial_days: 0 },
  ...{ recurring_amount_cents: null, recurring_interval: null, is_active: true },
  ...{ archived_at: null, published_at: new Date('2026-01-01'), share_link_enabled: true },
  ...{ requires_contract: false, coach: { id: COACH, name: 'Kim', connect_account: READY } },
  ...over,
});

function webPage(kind: Json) {
  const api = new Recording();
  const rows: Json[] = [];
  const prisma = {
    coachPackage: { findUnique: async () => pkg(kind) },
    user: { findFirst: async () => null },
    guestCheckout: {
      findUnique: async () => rows[0] ?? null,
      create: async ({ data }: { data: Json }) => {
        rows.push({ id: 'web-1', ...data });
        return rows[0];
      },
      update: async ({ data }: { data: Json }) => Object.assign(rows[0], data),
      deleteMany: async () => ({ count: rows.splice(0).length }),
    },
  };
  const prices = {
    ensurePriceForPackage: async () => 'the-price',
    ensureRecurringPriceForPackage: async () => 'the-monthly-price',
  };
  const service: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[prisma, api, {}, { get: () => undefined }, {}, prices, {}],
  ]);
  const buy = () =>
    service.createIntent('the-link', {
      ...{ guest_name: 'Ana Buyer', guest_phone: '+14155550100' },
      ...{ guest_email: 'ana@example.com', idempotency_key: KEY },
    });
  return { api, rows, buy };
}

const CUSTOMER = [
  '/customers',
  `guest-customer-${KEY}`,
  {
    ...{ email: 'ana@example.com', name: 'Ana Buyer' },
    ...{ 'metadata[tgp_guest_checkout_id]': 'web-1', 'metadata[tgp_package_id]': 'pkg-1' },
    'metadata[tgp_coach_user_id]': COACH,
  },
];
const plan = (price: string, more: Form = {}) => [
  '/subscriptions',
  `guest-subscription-${KEY}`,
  {
    ...{ customer: 'cus_1', 'items[0][price]': price, payment_behavior: 'default_incomplete' },
    ...{ on_behalf_of: 'acct_coach', 'expand[0]': 'latest_invoice.payment_intent' },
    'payment_settings[save_default_payment_method]': 'on_subscription',
    'payment_settings[payment_method_types][0]': 'card',
    'metadata[guest_checkout_idempotency_key]': KEY,
    ...{ 'metadata[tgp_package_id]': 'pkg-1', 'metadata[tgp_coach_user_id]': COACH },
    'metadata[tgp_guest_checkout_id]': 'web-1',
    ...more,
  },
];
const MONTHLY = { billing_type: 'recurring', interval: 'month' };

describe('what the server asks Stripe for, the whole form', () => {
  it.each<[string, Json, unknown[]]>([
    [
      'a package paid once: cards only',
      {},
      [
        [
          '/payment_intents',
          `guest-checkout-pi-${KEY}`,
          {
            ...{ amount: '29700', currency: 'usd', on_behalf_of: 'acct_coach' },
            'payment_method_types[0]': 'card',
            'metadata[guest_checkout_idempotency_key]': KEY,
            ...{ 'metadata[package_id]': 'pkg-1', 'metadata[guest_checkout_id]': 'web-1' },
          },
        ],
      ],
    ],
    ['a plan: as before', MONTHLY, [CUSTOMER, plan('the-price')]],
    [
      'a plan with a part paid once: as before',
      { recurring_amount_cents: 4_900, recurring_interval: 'month' },
      [CUSTOMER, plan('the-monthly-price', { 'add_invoice_items[0][price]': 'the-price' })],
    ],
    [
      'a plan with a trial: as before',
      { ...MONTHLY, trial_days: 7 },
      [
        CUSTOMER,
        plan('the-price', {
          ...{ trial_period_days: '7', cancel_at_period_end: 'true' },
          'trial_settings[end_behavior][missing_payment_method]': 'cancel',
          'expand[1]': 'pending_setup_intent',
        }),
      ],
    ],
  ])('the web page, %s', async (_kind, kind, forms) => {
    const { api, rows, buy } = webPage(kind);
    const first = await buy();
    expect(api.sent).toEqual(forms);
    // Pressed again with the same key: the same payment, and nothing new is made.
    expect(await buy()).toMatchObject({ client_secret: first.client_secret });
    expect(api.sent).toEqual(forms);
    // The server stopped before it could note the payment: the same key sends the same again.
    rows[0].stripe_payment_intent_id = `pending_${KEY}`;
    await buy();
    expect(api.sent).toEqual([...forms, ...forms]);
  });

  it("the app's own payment sheet: as before, every method that is turned on and no redirect", async () => {
    const api = new Recording();
    const prisma = makeFakePrisma();
    prisma._users.push(
      { id: CLIENT, email: 'ana@example.com', name: 'Ana', role: 'student', coach_id: COACH },
      { id: COACH, email: 'kim@example.com', name: 'Kim', role: 'coach', coach_id: null },
    );
    prisma._packages.push(pkg({}));
    prisma._accounts.push({ coach_user_id: COACH, ...READY });
    prisma._customers.push({ client_user_id: CLIENT, stripe_customer_id: 'cus_app' });
    const fees = {
      planFor: async () => ({
        ...{ application_fee_cents: 594, head_coach_split_cents: 0, head_coach_id: null },
      }),
    };
    const app: CheckoutService = Reflect.construct(CheckoutService, [
      ...[prisma, api, { getById: async () => pkg({}) }, { ready: true }, fees],
      { evaluate: async () => ({ ok: true }) },
    ]);
    await app.createPaymentIntentForClient(CLIENT, { package_id: 'pkg-1', idempotency_key: KEY });
    expect(api.sent.filter(([path]) => path === '/payment_intents')).toEqual([
      [
        '/payment_intents',
        `stripe-idempotency-${CLIENT}-${KEY}`,
        {
          ...{ amount: '29700', currency: 'usd', on_behalf_of: 'acct_coach', customer: 'cus_app' },
          'automatic_payment_methods[enabled]': 'true',
          'automatic_payment_methods[allow_redirects]': 'never',
          transfer_group: `purchase_${prisma._purchases[0].id}`,
          ...{ 'metadata[tgp_client_user_id]': CLIENT, 'metadata[tgp_coach_user_id]': COACH },
          ...{ 'metadata[tgp_package_id]': 'pkg-1', 'metadata[tgp_platform_fee_cents]': '594' },
          'metadata[tgp_head_coach_split_cents]': '0',
          'metadata[tgp_head_coach_user_id]': '',
          'metadata[tgp_fee_mechanism]': 'separate_charge_transfer',
        },
      ],
    ]);
  });
});

describe('a refund or a dispute of a web plan that has no account', () => {
  /** Stripe as it is: a plan that is over takes no pause. */
  function world(status: string) {
    const row: Json = {
      ...{ id: 'web-1', status: 'paid', refunded_at: null, disputed_at: null },
      ...{ stripe_subscription_id: 'sub_1', created_user_id: null, package: { coach_id: COACH } },
    };
    const calls: Array<[string, unknown]> = [];
    const stripe = {
      retrieveSubscription: jest.fn(async (id: string) => ({ id, status })),
      pauseSubscriptionCollection: async (args: unknown) => {
        if (status !== 'active') throw new Error('Stripe refuses: the plan is over');
        calls.push(['pause', args]);
      },
      listOpenInvoices: async () => [{ id: 'in_1' }],
      markInvoiceUncollectible: async (args: unknown) => void calls.push(['write off', args]),
    };
    const db = {
      guestCheckout: {
        findUnique: async () => ({ ...row }),
        updateMany: async ({ where, data }: { where: Json; data: Json }) => {
          const mark = 'disputed_at' in data ? 'disputed_at' : 'refunded_at';
          if (mark in where ? row[mark] !== null : row.status === 'refunded') return { count: 0 };
          Object.assign(row, data);
          return { count: 1 };
        },
      },
      clientPurchase: { updateMany: async () => ({ count: 0 }) },
      $transaction: async (work: (tx: unknown) => unknown) => work(db),
    };
    const tell = jest.fn(async () => ({}));
    const service = new GuestCheckoutService(
      ...[stub<never>(db), stub<never>(stripe), stub<never>({}), stub<never>({})],
      ...[stub<never>({ createNotification: tell }), stub<never>({}), stub<never>({})],
    );
    const notice = {
      'full-refund': () => service.handleChargeRefunded('pi_1', 4_900, 4_900),
      dispute: () => service.handleDisputeOpened('pi_1', 'general'),
    };
    return { row, calls, stripe, tell, notice };
  }
  const KINDS = [
    ['full-refund', 'refunded'],
    ['dispute', 'disputed'],
  ] as const;

  it.each(
    KINDS.flatMap(([why, written]) =>
      ['canceled', 'incomplete_expired'].map((status) => [status, why, written] as const),
    ),
  )(
    'the plan is %s before the %s: written down, the coach hears of it once, nothing is asked of Stripe',
    async (status, why, written) => {
      const w = world(status);
      await expect(w.notice[why]()).resolves.toEqual({ claimed: true });
      await expect(w.notice[why]()).resolves.toEqual({ claimed: true });
      expect(w.row.status).toBe(written);
      expect(w.tell).toHaveBeenCalledTimes(1);
      expect(w.calls).toEqual([]);
    },
  );

  const stopped = (why: string) => [
    ['pause', { subscriptionId: 'sub_1', idempotencyKey: `tgp-guest-${why}-pause-web-1` }],
    ['write off', { invoiceId: 'in_1', idempotencyKey: `tgp-guest-${why}-invoice-in_1` }],
  ];
  it.each(KINDS)('the plan runs, %s: the same calls and keys as before', async (why, written) => {
    const w = world('active');
    await w.notice[why]();
    expect(w.stripe.retrieveSubscription.mock.calls).toEqual([['sub_1']]);
    expect(w.calls).toEqual(stopped(why));
    expect(w.row.status).toBe(written);
    expect(w.tell).toHaveBeenCalledTimes(1);
  });

  it.each(KINDS)(
    'Stripe does not answer the read, %s: the notice fails and comes again, and the coach hears once',
    async (why, written) => {
      const w = world('active');
      w.stripe.retrieveSubscription.mockRejectedValueOnce(new Error('no answer'));
      await expect(w.notice[why]()).rejects.toThrow('no answer');
      expect(w.calls).toEqual([]);
      // A refund is written after the plan has stopped, a dispute before it.
      expect(w.row.status).toBe(why === 'dispute' ? 'disputed' : 'paid');
      await w.notice[why]();
      expect(w.calls).toEqual(stopped(why));
      expect(w.row.status).toBe(written);
      expect(w.tell).toHaveBeenCalledTimes(1);
    },
  );
});

describe('the minute job that looks for a payment nobody told the server about', () => {
  it('Stripe cannot be read: that is noted only on a web checkout that is still pending', async () => {
    const at = new Date('2026-12-26T12:00:00Z');
    const row: Json = { id: 'web-1', status: 'pending', last_error: null };
    const guestCheckout = {
      findMany: async () => [{ id: 'web-1', stripe_payment_intent_id: 'pi_1', created_at: at }],
      update: async () => ({ ...row, reconcile_attempts: 1 }),
      updateMany: async ({ where, data }: { where: Json; data: Json }) => {
        const hit = Object.entries(where).every(([name, value]) => row[name] === value);
        if (hit) Object.assign(row, data);
        return { count: hit ? 1 : 0 };
      },
    };
    let meanwhile = 'pending';
    const stripe = {
      retrievePaymentIntent: async () => {
        row.status = meanwhile; // Stripe's own notice comes in while the server waits
        throw new Error('no answer');
      },
    };
    const job: LostWebhookReconcileService = Reflect.construct(LostWebhookReconcileService, [
      ...[{ guestCheckout }, stripe, {}],
    ]);
    meanwhile = 'converted';
    await job.runOnce(at);
    expect(row).toEqual({ id: 'web-1', status: 'converted', last_error: null });
    Object.assign(row, { status: 'pending' });
    meanwhile = 'pending';
    await job.runOnce(at);
    expect(row.last_error).toEqual(expect.any(String));
  });
});
