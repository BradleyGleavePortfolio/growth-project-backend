/**
 * PAID-NO-ACCOUNT-BE: "A client paid on the web and has no account" in docs/runbooks/money-alerts.md,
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
      ...[prisma, api, {}, {}, {}, inbox],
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

  it.each<[string, () => Promise<string>, Pack, string[]]>([
    ['paid once', async () => ana(), ONCE, ['payment']],
    ['a plan, a new buyer', async () => ana(), MONTHLY, ['customer', 'subscription']],
    ['a plan, a client of TGP before', client, MONTHLY, ['subscription']],
  ])('s1 what the search finds with the id: %s', async (_name, buyer, pack, kinds) => {
    const email = await buyer();
    const { id, paymentId } = await stranded(email, pack);
    expect(await alerts()).toEqual([
      {
        ...{ web_checkout_id: id, stopped_at: 'login_service' },
        runbook: 'docs/runbooks/money-alerts.md',
      },
    ]);
    const found = search(id);
    expect(found.map((o) => o.kind).sort()).toEqual(kinds);
    expect(paymentOf(found)).toMatchObject({ id: paymentId, email });
  });

  it.each([
    ['paid once', ONCE],
    ['a plan', MONTHLY],
  ])('w1 the login service is back, %s: the account and one mail, no refund', async (_n, pack) => {
    const email = ana();
    const { id } = await stranded(email, pack);
    expect(await has(email)).toEqual({ account: false, packages: 0, mails: 0, refunds: 0 });
    loginDown = false;
    expect(await follow(id, () => true)).toEqual(['set back: 1', 'converted']);
    expect(await has(email)).toEqual({ account: true, packages: 1, mails: 1, refunds: 0 });
    // Pressed a second time it does nothing.
    expect(await setBack(id)).toBe(0);
  });

  it.each([
    ['paid once', ONCE, '$99.00', 0],
    ['a plan', MONTHLY, '$49.00', 1],
  ])(
    'w2 it is still down, %s: the money is back, Kim is told, and no account can come any more',
    async (_n, pack, amount, plans) => {
      const email = ana();
      const { id, paymentId } = await stranded(email, pack);
      expect(await follow(id, () => false)).toEqual(['refund']);
      expect(await look(id)).toBe('refunded');
      expect(told).toEqual([`Refund processed: ${amount} returned to client.`]);
      expect(paused).toHaveLength(plans);
      loginDown = false;
      await notice(paymentId);
      expect(await setBack(id)).toBe(0);
      await minutes(5);
      expect(await has(email)).toEqual({ account: false, packages: 0, mails: 0, refunds: 1 });
    },
  );

  it('w2b set back too early: five more tries fail, nothing rings again, and the look after ten minutes leads to the refund', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    expect(await alerts()).toHaveLength(1);
    expect(await follow(id, () => true)).toEqual([
      ...['set back: 1', 'conversion_failed_terminal', 'refund'],
    ]);
    expect(await alerts()).toEqual([]);
    expect(await has(email)).toEqual({ account: false, packages: 0, mails: 0, refunds: 1 });
  });

  it('w3 Ana paid again in the meantime: one refund, of the payment without the account, and it settles both alerts', async () => {
    const email = ana();
    const first = await stranded(email, ONCE);
    await alerts();
    loginDown = false;
    const second = await pays(email, ONCE);
    await minutes(1);
    expect(await alerts('ONE_TIME_PAID_TWICE')).toEqual([
      expect.objectContaining({ paid_twice_id: first.id, paid_twice_kind: 'web_checkout' }),
    ]);
    expect(runbook('money-alerts.md').replace(/\s+/g, ' ')).toContain(
      'an alert `WEB_PAID_NO_ACCOUNT` with the id of `paid_twice_id`?** Go by the next part,',
    );
    expect(await follow(first.id, () => true)).toEqual(['refund']);
    expect(stripe.get(first.paymentId)!.refunded).toBe(true);
    expect(stripe.get(second)!.refunded).toBeUndefined();
    expect(await has(email)).toEqual({ account: true, packages: 1, mails: 1, refunds: 1 });
  });

  it('w3b both payments ended without an account: one goes back, the other one makes the account', async () => {
    const email = ana();
    const [first, second] = [await stranded(email, ONCE), await stranded(email, ONCE)];
    expect(await alerts()).toHaveLength(2);
    loginDown = false;
    const pressed = await follow(first.id, () => true, [second.id]);
    expect(pressed).toEqual(['refund the other one', 'set back: 1', 'converted']);
    expect(await follow(second.id, () => true, [first.id])).toEqual(['nothing']);
    expect(await has(email)).toEqual({ account: true, packages: 1, mails: 1, refunds: 1 });
  });

  it('w4 a client of TGP bought a plan: the page shows that the account is there, and the plan is added to it', async () => {
    const email = await client();
    const { id } = await stranded(email, MONTHLY);
    expect(await has(email)).toEqual({ account: true, packages: 0, mails: 0, refunds: 0 });
    loginDown = false;
    expect(await follow(id, () => true)).toEqual(['has an account', 'set back: 1', 'converted']);
    expect(await prisma.user.count({ where: { email } })).toBe(1);
    expect(await has(email)).toEqual({ account: true, packages: 1, mails: 1, refunds: 0 });
  });

  it('w5 the bank asks first: neither of the two ways, and no account can come any more', async () => {
    const email = ana();
    const { id, paymentId } = await stranded(email, ONCE);
    await dispute(stripe.get(paymentId)!);
    loginDown = false;
    expect(await follow(id, () => true)).toEqual(['answer the bank']);
    expect(runbook('answer-a-dispute.md')).toContain('\n**The payment never became a plan,**');
    await notice(paymentId);
    expect([await look(id), await setBack(id)]).toEqual(['disputed', 0]);
    await minutes(5);
    expect(await has(email)).toEqual({ account: false, packages: 0, mails: 0, refunds: 0 });
  });

  it('d1 two workers at the fifth try at the same moment: one alert, one mark', async () => {
    loginDown = true;
    const paymentId = await pays(ana(), ONCE);
    await minutes(3);
    const row = { stripe_payment_intent_id: paymentId };
    const { id, retry_count } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    expect([retry_count, await alerts()]).toEqual([4, []]);
    await Promise.all([1, 2].map(() => guests.reconcilePaidCheckout(id)));
    expect(await look(id)).toBe('conversion_failed_terminal');
    expect(await alerts()).toHaveLength(1);
    const mark = { purpose: 'web_paid_no_account', purchase_id: id };
    expect(await prisma.dripResolverMarker.count({ where: mark })).toBe(1);
    // A row that names an account is never set back.
    await prisma.guestCheckout.update({ where: { id }, data: { created_user_id: COACH } });
    expect(await setBack(id)).toBe(0);
  });
});
