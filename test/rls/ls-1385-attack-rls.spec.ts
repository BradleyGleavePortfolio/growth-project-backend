/**
 * LS-1385 round 1, attack on: "A client paid on the web and has no account" in docs/runbooks/money-alerts.md,
 * followed to the letter on a real database.
 *
 * Ana pays on Kim's web pay page and the login service is down. `follow` is the person who gets the
 * alert: it does what the page says and nothing more. Each step first reads its sentence on the page,
 * and the two database commands are run as they stand there. The checkout, the webhook dispatcher, the
 * one-minute job, the refund and the paid-twice code are real; Stripe, the login service and the mail
 * provider are doubles. The Dashboard search finds an object by a value in its metadata.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { BillingService } from '../../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { PurchaseSplitHandlerService } from '../../src/checkout/purchase-split-handler.service';
import { RefundDisputeHandlerService } from '../../src/checkout/refund-dispute-handler.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { mintBuyerToken, recoverySecretKey } from '../../src/storefront/buyer-check';
import { GuestCheckoutReconciliationService } from '../../src/storefront/guest-checkout-reconciliation.service';
import { GuestCheckoutService } from '../../src/storefront/guest-checkout.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { sentryEvents } from '../support/sentry-events';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('paid-no-account-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Json = Record<string, any>;
type Pack = { id: string; token: string; cents: number };
const COACH = randomUUID();
const [ONCE, MONTHLY]: Pack[] = [9900, 4900].map((cents) => ({
  ...{ id: randomUUID(), token: randomBytes(24).toString('base64url').slice(0, 21), cents },
}));

const runbook = (name: string) =>
  readFileSync(join(__dirname, '../../docs/runbooks', name), 'utf8');
const [, PART = ''] = runbook('money-alerts.md')
  .split('\n## ')
  .map((part) => part.split('A client paid on the web and has no account\n'))
  .find((part) => part.length > 1) ?? [''];
const WORDS = PART.replace(/\s+/g, ' ');
const [SET_BACK, LOOK] = [...PART.matchAll(/```sql\n([\s\S]*?)```/g)].map((block) => block[1]);
/** A step is taken only when the page says so, in these words. */
const page = (sentence: string) => expect(WORDS).toContain(sentence);

(DB_URL ? describe : describe.skip)('a client paid on the web and has no account', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const events = sentryEvents();
  const stripe = new Map<string, Json>();
  const paused: string[] = [];
  const logins = new Map<string, string>();
  const told: string[] = [];
  const mails: string[] = [];
  let loginDown = false;
  /** Runs while the login service makes the account of this buyer. */
  let meanwhile: (() => Promise<unknown>) | null = null;
  let guests: GuestCheckoutService;
  let billing: BillingService;
  let job: GuestCheckoutReconciliationService;
  let config: Json;

  const make = (kind: string, prefix: string, over: Json) => {
    const id = `${prefix}_${randomUUID().slice(0, 13)}`;
    stripe.set(id, { id, kind, ...over });
    return stripe.get(id)!;
  };
  const api = {
    createPaymentIntent: async (a: Json) =>
      make('payment', 'pi', { client_secret: `secret_${randomUUID()}`, metadata: a.metadata }),
    createCustomer: async (a: Json) => make('customer', 'cus', { metadata: a.metadata }),
    createProduct: async () => ({ id: `prod_${randomUUID()}` }),
    createPrice: async () => ({ id: `price-${randomUUID()}` }),
    createSubscription: async (a: Json) => {
      const first = make('payment', 'pi', { client_secret: `secret_${randomUUID()}` });
      const sub = make('subscription', 'sub', { metadata: a.metadata, first: first.id });
      return { ...sub, status: 'incomplete', latest_invoice: { payment_intent: first } };
    },
    retrieveSubscription: async (id: string) => ({ ...stripe.get(id), status: 'active' }),
    retrievePaymentIntent: async (id: string) => ({ ...stripe.get(id) }),
    retrieveCharge: async (id: string) => ({ id, payment_intent: id.slice(3), receipt_url: null }),
    pauseSubscriptionCollection: async (a: Json) => void paused.push(a.subscriptionId),
    listOpenInvoices: async () => [],
  };

  /** Pay on the web page of this package: the form, then the card. Stripe's notice comes after. */
  const pays = async (email: string, pack: Pack): Promise<string> => {
    const form = {
      ...{ guest_name: 'Ana Buyer', guest_phone: '+14155550100', guest_email: email },
      ...{ idempotency_key: randomUUID() },
      buyer_token: mintBuyerToken(recoverySecretKey(stub(config)), email, pack.token),
    };
    const { payment_intent_id: id } = await guests.createIntent(pack.token, form);
    // The pay page sends name, email and phone with the card.
    Object.assign(stripe.get(id)!, { status: 'succeeded', email, pack, day: Date.now() });
    await notice(id);
    return id;
  };
  let notices = 0;
  const notice = (id: string) => {
    const object = { id, metadata: stripe.get(id)!.metadata ?? {}, latest_charge: `ch_${id}` };
    notices += 1;
    return billing.handleEvent({
      ...{ id: `evt_${notices}_${id}`, type: 'payment_intent.succeeded', data: { object } },
    });
  };
  /** The one-minute job, a minute apart, for as long as the page says. */
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i += 1) {
      await prisma.guestCheckout.updateMany({
        where: { package_id: { in: [ONCE.id, MONTHLY.id] }, last_retry_at: { not: null } },
        data: { last_retry_at: new Date(Date.now() - 61_000) },
      });
      await job.run();
    }
    for (let i = 0; i < 50; i += 1) await new Promise((done) => setTimeout(done, 2));
  };
  const alerts = async (code = 'WEB_PAID_NO_ACCOUNT') =>
    (await events()).filter((event) => event.tags?.code === code).map((event) => event.extra);

  /** The Dashboard search: a value in the metadata, or the email on a payment. */
  const search = (text: string) =>
    [...stripe.values()].filter(
      (o) => Object.values(o.metadata ?? {}).includes(text) || o.email === text,
    );
  /** The payment behind what the search found. */
  const paymentOf = (found: Json[]): Json => {
    const plan = found.find((o) => o.kind === 'subscription');
    return plan ? stripe.get(plan.first)! : found.find((o) => o.kind === 'payment')!;
  };
  const command = (sql: string, id: string) => sql.replace('<web_checkout_id>', id);
  const setBack = (id: string) => prisma.$executeRawUnsafe(command(SET_BACK, id));
  const look = async (id: string): Promise<string> =>
    (await prisma.$queryRawUnsafe<Json[]>(command(LOOK, id)))[0].status;
  const refund = async (payment: Json) => {
    payment.refunded = true;
    const amount = payment.pack.cents;
    const object = { id: `ch_${payment.id}`, payment_intent: payment.id, amount };
    await billing.handleEvent({
      ...{ id: `evt_refund_${payment.id}`, type: 'charge.refunded' },
      data: { object: { ...object, amount_refunded: amount } },
    });
  };

  const dispute = async (payment: Json) => {
    payment.disputed = true;
    const object = { id: `dp_${payment.id}`, charge: `ch_${payment.id}`, status: 'needs_response' };
    await billing.handleEvent({
      ...{ id: `evt_dispute_${payment.id}`, type: 'charge.dispute.created' },
      data: { object: { ...object, payment_intent: payment.id, reason: 'general' } },
    });
  };

  /** The person who got the alert. `back`: is the cause gone. `also`: the ids of other alerts like it. */
  const follow = async (id: string, back: () => boolean, also: string[] = []) => {
    const pressed: string[] = [];
    page('Find the payment with `web_checkout_id`, as above.');
    const found = search(id);
    const payment = paymentOf(found);
    page('**Stop if it is already refunded in full, has a refund in progress, or has a dispute.**');
    if (payment.refunded) return ['nothing'];
    if (payment.disputed) {
      page('**A dispute or an inquiry:** take neither of the two ways below.');
      return ['answer the bank'];
    }
    page('if it is a plan and the search finds only its subscription, no customer.');
    if (found.every((o) => o.kind === 'subscription')) pressed.push('has an account');
    page("Paste the buyer's email into the search. Look for another payment for the same package,");
    const other = search(payment.email).find(
      (o) => o !== payment && o.pack === payment.pack && !o.refunded,
    );
    const twice = other && !also.some((alert) => paymentOf(search(alert)) === other);
    if (twice) page('Refund the payment of this alert, as in step 4, and never the other one.');
    if (other && !twice) {
      page('refund one of the two, and go on with the other one.');
      await refund(other);
      pressed.push('refund the other one');
    }
    page('Take one of the two ways, never both:');
    if (!twice && back()) {
      page('Then send `web_checkout_id` to engineering and ask for five more tries.');
      const moved = await setBack(id);
      pressed.push(`set back: ${moved}`);
      page('No row changed: it was refunded, disputed or finished in the meantime, so stop.');
      if (moved === 0) return pressed;
      page('**Look at the row again about ten minutes later.**');
      await minutes(10);
      const now = await look(id);
      pressed.push(now);
      page('`converted`: the buyer has the package and the mail. Done.');
      if (now === 'converted') return pressed;
      page('`conversion_failed_terminal`: the five new tries failed as well. Give the money back.');
      expect(now).toBe('conversion_failed_terminal');
    }
    page('Refund the payment in full in the Dashboard.');
    await refund(payment);
    return [...pressed, 'refund'];
  };

  /** What the buyer has at the end. */
  const has = async (email: string) => {
    const account = await prisma.user.findFirst({ where: { email } });
    const bought = { client_user_id: account?.id ?? 'nobody', entitlement_active: true };
    return {
      account: account !== null,
      packages: await prisma.clientPurchase.count({ where: bought }),
      mails: mails.filter((to) => to === email).length,
      refunds: [...stripe.values()].filter((o) => o.email === email && o.refunded).length,
    };
  };
  const ana = () => `ana-${randomUUID()}@example.com`;
  /** Paid while the login service is down, and the five tries are over. */
  const stranded = async (email: string, pack: Pack) => {
    loginDown = true;
    const paymentId = await pays(email, pack);
    await minutes(4);
    const row = await prisma.guestCheckout.findFirstOrThrow({
      where: { stripe_payment_intent_id: paymentId },
    });
    return { id: row.id, paymentId };
  };
  /** A client of TGP, with a customer at Stripe from an earlier plan. */
  const client = async () => {
    const [id, email] = [randomUUID(), ana()];
    logins.set(email, id);
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Ana Buyer', role: 'student', coach_id: COACH },
    });
    const { id: stripe_customer_id } = make('customer', 'cus', {});
    await prisma.connectCustomer.create({ data: { client_user_id: id, stripe_customer_id } });
    return email;
  };

  beforeAll(async () => {
    for (const level of ['error', 'warn', 'log'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      mails.push([JSON.parse(String(init?.body)).to].flat()[0]);
      return new Response('{}', { status: 200 });
    });
    await prisma.user.create({
      data: {
        ...{ id: COACH, supabase_id: COACH, email: `kim-${COACH}@example.com` },
        ...{ name: 'Kim Coach', role: 'coach' },
      },
    });
    const live = { published_at: new Date('2026-09-01'), share_link_enabled: true };
    const base = ({ id, token, cents }: Pack) => ({
      ...{ id, coach_id: COACH, amount_cents: cents, share_token: token, ...live },
    });
    await prisma.coachPackage.create({ data: { ...base(ONCE), name: 'Strength 12' } });
    await prisma.coachPackage.create({
      data: { ...base(MONTHLY), name: 'Monthly', billing_type: 'recurring', interval: 'month' },
    });
    await prisma.connectAccount.create({
      data: {
        ...{ coach_user_id: COACH, stripe_account_id: `acct_${COACH}`, charges_enabled: true },
        ...{ payouts_enabled: true, details_submitted: true },
      },
    });
    const quiet = async () => undefined;
    const down = () => {
      if (loginDown) throw new Error('login service is down');
    };
    const admin = {
      createUser: async ({ email }: Json) => {
        const now = meanwhile;
        meanwhile = null;
        if (now) await now();
        down();
        if (logins.has(email))
          return { data: { user: null }, error: { message: 'already registered' } };
        logins.set(email, randomUUID());
        return { data: { user: { id: logins.get(email), email } }, error: null };
      },
      listUsers: async () => {
        down();
        const users = [...logins].map(([email, id]) => ({ id, email }));
        return { data: { users }, error: null };
      },
      generateLink: async () => ({
        ...{ data: { properties: { action_link: 'https://a.example.com' } }, error: null },
      }),
    };
    const settings: Json = {
      ...{ CHECKOUT_RECOVERY_SECRET: randomBytes(32).toString('hex'), RESEND_API_KEY: 'x' },
      EMAIL_FROM_ADDRESS: 'tgp@example.com',
    };
    config = { get: (key: string) => settings[key] };
    const fees = {
      planFor: async () => ({ application_fee_cents: 198, head_coach_split_cents: 0 }),
    };
    const settled = { status: 'settled', ledger_entries: 0, transfers_enqueued: 0 };
    const settlements = { settleCharge: async () => settled, settlePurchase: async () => [] };
    const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
    // Reflect.construct keeps the partial doubles untyped without a cast.
    const checkout = Reflect.construct(CheckoutService, [prisma, api, packages, {}, fees, {}]);
    const splits = Reflect.construct(PurchaseSplitHandlerService, [
      ...[prisma, api, {}, {}, { findDueTransfers: async () => [] }, settlements],
    ]);
    const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
    const inbox = { createNotification: async (n: Json) => void told.push(n.body) };
    const refunds = Reflect.construct(RefundDisputeHandlerService, [
      ...[prisma, api, { findByPurchase: async () => [] }, {}, {}, inbox],
    ]);
    const handler = Reflect.construct(CheckoutWebhookHandlerService, [
      ...[prisma, api, splits, undefined, refunds, fanout],
    ]);
    guests = Reflect.construct(GuestCheckoutService, [
      ...[prisma, api, { getClient: () => ({ auth: { admin } }) }, config, inbox, checkout, fees],
      ...[undefined, undefined, fanout],
    ]);
    job = new GuestCheckoutReconciliationService(prisma, guests);
    billing = Reflect.construct(BillingService, [
      ...[prisma, { capture: quiet, identify: quiet }, { write: quiet, list: async () => [] }],
      ...[undefined, handler, undefined, guests],
    ]);
  });
  beforeEach(() => {
    loginDown = false;
    for (const list of [told, mails, paused]) list.length = 0;
  });
  afterAll(async () => {
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  const refundIn = async (paymentId: string, part = 1) => {
    const payment = stripe.get(paymentId)!;
    if (part === 1) payment.refunded = true;
    const amount = payment.pack.cents;
    const back = Math.round(amount * part);
    const refunds = {
      data: [{ id: `re_${paymentId}_${part}`, amount: back, status: 'succeeded' }],
      has_more: false,
    };
    const object = { id: `ch_${paymentId}`, payment_intent: paymentId, amount };
    await billing.handleEvent({
      ...{ id: `evt_refund_${paymentId}_${part}`, type: 'charge.refunded' },
      data: { object: { ...object, amount_refunded: back, refunds } },
    });
  };

  it.each([
    ['paid once', ONCE],
    ['a plan', MONTHLY],
  ])(
    'x1 put back, and the refund arrives while that try makes the account, %s: never the package and the money',
    async (_n, pack) => {
      const email = ana();
      const { id, paymentId } = await stranded(email, pack);
      loginDown = false;
      expect(await setBack(id)).toBe(1);
      meanwhile = () => refundIn(paymentId);
      await minutes(2);
      const end = { status: await look(id), ...(await has(email)) };
      expect(end).toMatchObject({ status: 'refunded', refunds: 1, packages: 0 });
    },
  );

  it('x2 refunded first, put back before the notice of the refund is there: the notice ends the access', async () => {
    const email = ana();
    const { id, paymentId } = await stranded(email, ONCE);
    loginDown = false;
    expect(await setBack(id)).toBe(1);
    await minutes(2);
    expect(await has(email)).toMatchObject({ packages: 1 });
    await refundIn(paymentId);
    expect({ status: await look(id), ...(await has(email)) }).toMatchObject({
      ...{ status: 'refunded', refunds: 1, packages: 0 },
    });
    expect(await setBack(id)).toBe(0);
  });

  it('x3 the refund fails at the bank later: "it does not count", and the page still ends with the account or the money', async () => {
    const email = ana();
    const { id, paymentId } = await stranded(email, ONCE);
    expect(await follow(id, () => false)).toEqual(['refund']);
    // Days later Stripe says that the refund failed. The money is with TGP again.
    const payment = stripe.get(paymentId)!;
    payment.refunded = false;
    for (const type of ['refund.updated', 'charge.refund.updated', 'refund.failed'])
      await billing.handleEvent({
        ...{ id: `evt_${type}_${paymentId}`, type },
        data: { object: { id: `re_${paymentId}_1`, charge: `ch_${paymentId}`, status: 'failed' } },
      });
    loginDown = false;
    const pressed = await follow(id, () => true);
    const end = await has(email);
    expect({ pressed, given: end.packages + end.refunds }).toMatchObject({ given: 1 });
  });

  it('x4 the fifth try in two workers, one gets through and one does not: put back or refund, never both, never neither', async () => {
    for (const way of ['put back', 'refund'] as const) {
      const email = ana();
      loginDown = true;
      const paymentId = await pays(email, ONCE);
      await minutes(3);
      const { id } = await prisma.guestCheckout.findFirstOrThrow({
        where: { stripe_payment_intent_id: paymentId },
      });
      loginDown = false;
      // The other worker's try fails and ends the row while this one makes the account.
      meanwhile = () => guests['markRetryable'](id, 'supabase:Error');
      await guests.reconcilePaidCheckout(id);
      const mid = { status: await look(id), ...(await has(email)) };
      expect(mid).toEqual({
        ...{ status: 'conversion_failed_terminal', account: true, packages: 1, mails: 0, refunds: 0 },
      });
      expect(await alerts()).toHaveLength(1);
      if (way === 'put back') {
        expect(await setBack(id)).toBe(1);
        await minutes(2);
        expect({ status: await look(id), ...(await has(email)) }).toEqual({
          ...{ status: 'converted', account: true, packages: 1, mails: 1, refunds: 0 },
        });
      } else {
        await refundIn(paymentId);
        expect(await setBack(id)).toBe(0);
        await minutes(2);
        expect({ status: await look(id), ...(await has(email)) }).toMatchObject({
          ...{ status: 'refunded', packages: 0, refunds: 1 },
        });
      }
    }
  });

  it('x5 a client with a plan that runs buys a second one: the refund of the second leaves the first alone', async () => {
    const email = await client();
    const first = await pays(email, ONCE);
    await minutes(1);
    expect(await has(email)).toMatchObject({ packages: 1 });
    const { id } = await stranded(email, MONTHLY);
    expect(await follow(id, () => false)).toEqual(['has an account', 'refund']);
    expect(await look(id)).toBe('refunded');
    expect(stripe.get(first)!.refunded).toBeUndefined();
    expect(await has(email)).toMatchObject({ packages: 1, refunds: 1 });
    expect(paused).toHaveLength(1);
  });

  it('x6 put back, five more fail, and then a late notice: it ends again without a sound, and the refund still closes it', async () => {
    const email = ana();
    const { id, paymentId } = await stranded(email, ONCE);
    expect(await alerts()).toHaveLength(1);
    expect(await setBack(id)).toBe(1);
    await minutes(5);
    await notice(paymentId);
    await minutes(3);
    expect([await look(id), await alerts()]).toEqual(['conversion_failed_terminal', []]);
    loginDown = false;
    await refundIn(paymentId);
    await notice(paymentId);
    expect(await setBack(id)).toBe(0);
    await minutes(3);
    expect(await has(email)).toMatchObject({ account: false, packages: 0, refunds: 1 });
  });

  it('x7 the buyer got another coach in the meantime: put back ends it, and the page leads to the refund', async () => {
    const email = await client();
    const { id } = await stranded(email, MONTHLY);
    const other = randomUUID();
    await prisma.user.create({
      data: {
        ...{ id: other, supabase_id: other, email: `lee-${other}@example.com` },
        ...{ name: 'Lee Coach', role: 'coach' },
      },
    });
    await prisma.user.updateMany({ where: { email }, data: { coach_id: other } });
    loginDown = false;
    expect(await follow(id, () => true)).toEqual([
      ...['has an account', 'set back: 1', 'conversion_failed_terminal', 'refund'],
    ]);
    expect(await look(id)).toBe('refunded');
    expect(await has(email)).toMatchObject({ packages: 0, refunds: 1 });
  });

  it('x8 the claim fails once at the end of the row: does anything ring later', async () => {
    const email = ana();
    loginDown = true;
    const paymentId = await pays(email, ONCE);
    await minutes(3);
    const once = jest
      .spyOn(prisma.dripResolverMarker, 'createMany')
      .mockRejectedValueOnce(new Error('no connection'));
    await minutes(1);
    once.mockRestore();
    const { id } = await prisma.guestCheckout.findFirstOrThrow({
      where: { stripe_payment_intent_id: paymentId },
    });
    expect(await look(id)).toBe('conversion_failed_terminal');
    await minutes(10);
    expect(await alerts()).toHaveLength(1);
  });

  it('x9 a part was given back before: put back, one package, and the row can still be refunded in full', async () => {
    const email = ana();
    const { id, paymentId } = await stranded(email, ONCE);
    await refundIn(paymentId, 0.5);
    expect(await look(id)).toBe('conversion_failed_terminal');
    await refundIn(paymentId);
    expect([await look(id), await setBack(id)]).toEqual(['refunded', 0]);
  });
});
