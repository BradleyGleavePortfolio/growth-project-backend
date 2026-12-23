/**
 * PAY-ONCE-BE: the whole story over real HTTP on real Postgres. A client pays a one-time package, the
 * confirmation is slow, and "start again" is tapped before and after it lands, on every door that
 * starts a one-time payment: the card sheet in the app, a kept key, the share link page (join code),
 * the hosted checkout and the web form. The real controllers, services, webhook dispatcher, closing
 * code (#ALM-E166) and database run; Stripe, the login service and email are doubles.
 * Each step reads "what the person is answered | payments made / paid" for that client.
 * PAY-ONCE-2-BE (the r cases): a repeating package on the web form, answered as the app answers it,
 * and a web payment whose account step waits while the login service is down.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import 'reflect-metadata';
import { randomBytes, randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import {
  type CanActivate,
  type ExecutionContext,
  type INestApplication,
  Logger,
  ValidationPipe,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { BillingService } from '../../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { CheckoutController } from '../../src/checkout/checkout.controller';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { SubscriptionCheckoutController } from '../../src/checkout/subscription-checkout.controller';
import { SubscriptionCheckoutService } from '../../src/checkout/subscription-checkout.service';
import { PurchaseSplitHandlerService } from '../../src/checkout/purchase-split-handler.service';
import { StripeConnectApiError } from '../../src/connect/stripe-connect-api.service';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { CheckoutCookieService } from '../../src/storefront/checkout-cookie.service';
import { CheckoutIpRateLimiterService } from '../../src/storefront/checkout-rate-limiter.service';
import { CheckoutRecoveryService } from '../../src/storefront/checkout-recovery.service';
import { GuestCheckoutService } from '../../src/storefront/guest-checkout.service';
import { GuestCheckoutReconciliationService } from '../../src/storefront/guest-checkout-reconciliation.service';
import { StorefrontPublicController } from '../../src/storefront/storefront-public.controller';
import { StorefrontService } from '../../src/storefront/storefront.service';
import { ThankYouService } from '../../src/storefront/thank-you.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('pay-once-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Json = Record<string, any>;
type Person = { id: string; email: string };
const shareToken = () => randomBytes(24).toString('base64url').slice(0, 21);
const [ONCE, OTHER, MONTHLY, COMBO] = [0, 1, 2, 3].map(() => ({
  id: randomUUID(),
  token: shareToken(),
}));
const [COACH, JOIN_CODE] = [randomUUID(), `GP-${randomBytes(3).toString('hex').toUpperCase()}`];
const MESSAGE = 'This payment is already complete. Your package is ready in your account.';

/** The request's user is the one named in a header; the login itself is not under test. */
class HeaderGuard implements CanActivate {
  canActivate(ctx: ExecutionContext): boolean {
    const req = ctx.switchToHttp().getRequest();
    req.user = { id: req.headers['x-test-user'], role: 'student' };
    return true;
  }
}

/** Stripe: one object per idempotency key, and it refuses to cancel what it cannot cancel. */
function stripeDouble() {
  const objects = new Map<string, Json>();
  const byKey = new Map<string, string>();
  const state = { closingFails: false, loginDown: false };
  const once = (key: string, prefix: string, over: Json) => {
    const known = byKey.get(key);
    if (known) return { ...objects.get(known) };
    const id = `${prefix}_${randomUUID().slice(0, 13)}`;
    byKey.set(key, id);
    objects.set(id, { id, ...over });
    return { ...objects.get(id) };
  };
  const get = async (id: string) => ({ ...objects.get(id) });
  const stop = (from: string, to: string) => async (id: string) => {
    if (state.closingFails) throw new StripeConnectApiError('no answer', 503, null, 'api_error');
    if (objects.get(id)?.status !== from) {
      throw new StripeConnectApiError('not now', 400, 'payment_intent_unexpected_state', 'x');
    }
    objects.get(id)!.status = to;
    return get(id);
  };
  /** A subscription as Stripe has it now: it runs once its first payment went through. */
  const plan = async (id: string) => {
    const sub = { ...objects.get(id) };
    const first = { ...objects.get(sub.first) };
    const status = first.status === 'succeeded' ? 'active' : sub.status;
    return { ...sub, status, latest_invoice: { id: `in_${id}`, payment_intent: first } };
  };
  const api = {
    createSubscription: async (a: Json) => {
      const first = once(`${a.idempotencyKey}-first`, 'pi', {
        ...{ status: 'requires_payment_method', client_secret: `secret_${randomUUID()}` },
      });
      const { id } = once(a.idempotencyKey, 'sub', {
        ...{ first: first.id, status: 'incomplete', customer: a.customer, metadata: a.metadata },
        ...{
          cancel_at_period_end: false,
          items: { data: [{ price: { id: a.recurringPriceId } }] },
        },
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
      });
      return plan(id!);
    },
    retrieveSubscription: plan,
    retrieveSubscriptionForCheckout: plan,
    listSubscriptionsForCustomer: async () => ({ data: [], has_more: false }),
    pauseSubscriptionCollection: async () => ({}),
    listOpenInvoices: async () => [],
    createCustomer: async () => ({ id: `cus_${randomUUID()}` }),
    createProduct: async () => ({ id: `prod_${randomUUID()}` }),
    createPrice: async () => ({ id: `price-${randomUUID()}` }),
    createEphemeralKey: async () => ({ secret: 'ephemeral_x' }),
    createPaymentIntent: async (a: Json) =>
      once(a.idempotencyKey, 'pi', {
        status: 'requires_payment_method',
        client_secret: `secret_${randomUUID()}`,
        metadata: a.metadata,
      }),
    retrievePaymentIntent: get,
    cancelPaymentIntent: stop('requires_payment_method', 'canceled'),
    createCheckoutSession: async (a: Json) =>
      once(a.idempotencyKey, 'cs', { status: 'open', url: 'https://pay.example.test/s' }),
    retrieveCheckoutSession: get,
    expireCheckoutSession: stop('open', 'expired'),
    retrieveCharge: async (id: string) => ({ id, receipt_url: null }),
  };
  return { api, objects, state };
}

(DB_URL ? describe : describe.skip)('PAY-ONCE-BE: paid once, tapped again, on every door', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const { api, objects, state } = stripeDouble();
  const codes = new Map<string, string>();
  const logins = new Map<string, string>();
  let app: INestApplication;
  let base = '';
  let billing: BillingService;
  let splits: PurchaseSplitHandlerService;
  let worker: GuestCheckoutReconciliationService;
  let seen = 0;

  const post = async (path: string, body: Json, user = ''): Promise<Json> => {
    const res = await fetch(`${base}${path}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-test-user': user },
      body: JSON.stringify(body),
    });
    return { http: res.status, ...(await res.json()) };
  };
  /** The app's pay tap. Its key stays with the sheet; "start again" sends a new one. */
  const tap = (who: Person, key: string, over: Json = {}) =>
    post(
      '/v1/checkout/payment-intent',
      { package_id: ONCE.id, idempotency_key: key, ...over },
      who.id,
    );
  /** The app's pay tap for a repeating package. */
  const planTap = (who: Person, key: string, pack = MONTHLY) =>
    post('/v1/checkout/subscription-intent', { package_id: pack.id, idempotency_key: key }, who.id);
  const hosted = (who: Person) => post('/v1/checkout/sessions', { package_id: ONCE.id }, who.id);
  const join = (pack = ONCE) => `/v1/packages/public/join/${pack.token}/checkout`;
  const form = (email: string, buyer_token?: string, pack = ONCE, key: string = randomUUID()) =>
    post(join(pack), {
      ...{ guest_name: 'Ann Lee', guest_phone: '+14155550100', guest_email: email },
      ...{ idempotency_key: key, buyer_token },
    });
  /** The page asks for the emailed code; the right one gives this page its proof. */
  const proof = async (email: string, pack = ONCE): Promise<string> => {
    codes.delete(email);
    await post(`${join(pack)}/check-email`, { guest_email: email });
    for (let i = 0; i < 100 && !codes.has(email); i += 1)
      await new Promise((r) => setTimeout(r, 20));
    const code = codes.get(email);
    return (await post(`${join(pack)}/verify-code`, { guest_email: email, code })).buyer_token;
  };

  /** The card went through at Stripe; our webhook has not landed. */
  const pays = (id: string) => {
    const hit = objects.get(id)!;
    if (id.startsWith('cs_'))
      Object.assign(hit, { status: 'complete', payment_status: 'paid', url: null });
    else hit.status = 'succeeded';
  };
  const confirmed = (id: string) => {
    const session = id.startsWith('cs_');
    const paymentId = session ? `pi_of_${id}` : id;
    if (session) objects.set(paymentId, { id: paymentId, status: 'succeeded' });
    const object = session
      ? { id, mode: 'payment', payment_status: 'paid', payment_intent: paymentId }
      : { id, metadata: objects.get(id)?.metadata ?? {}, latest_charge: `ch_${id}` };
    const type = session ? 'checkout.session.completed' : 'payment_intent.succeeded';
    return billing.handleEvent({ id: `evt_${id}`, type, data: { object } });
  };
  /** The payment a start made: a card sheet, or a hosted page (its row holds Stripe's id). */
  const paymentOf = async (answer: Json): Promise<string> => {
    if (answer.session_id) return answer.session_id;
    return [...objects.values()].find((o) => o.client_secret === answer.client_secret)!.id;
  };
  /** Minutes pass for this client's purchases. */
  const wait = async (who: Person, minutes: number) => {
    await prisma.$executeRaw`UPDATE "PurchaseFanout" f
      SET created_at = f.created_at - make_interval(mins => ${minutes}::int)
      FROM "ClientPurchase" p WHERE p.id = f.purchase_id AND p.client_user_id = ${who.id}`;
    await prisma.$executeRaw`UPDATE "ClientPurchase"
      SET created_at = created_at - make_interval(mins => ${minutes}::int) WHERE client_user_id = ${who.id}`;
  };
  const buyer = async (coach_id: string | null = COACH): Promise<Person> => {
    const id = randomUUID();
    const email = `buyer-${id}@example.test`;
    logins.set(email, id);
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Ann Lee', role: 'student', coach_id },
    });
    return { id, email };
  };
  const accountOf = (email: string) => prisma.user.findFirstOrThrow({ where: { email } });
  const purchase = (who: Person) =>
    prisma.clientPurchase.findFirstOrThrow({ where: { client_user_id: who.id, status: 'paid' } });
  /** What the person is answered, and this story's payments so far: made / paid. */
  const step = (a: Json) => {
    const mine = [...objects.values()]
      .slice(seen)
      .filter((o) => o.client_secret || o.id.startsWith('cs_'));
    const paid = mine.filter((o) => ['succeeded', 'complete'].includes(o.status)).length;
    return `${a.http < 300 ? 'started' : a.error} | ${mine.length} / ${paid}`;
  };

  beforeAll(async () => {
    for (const level of ['error', 'warn', 'log'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    await prisma.user.create({
      data: {
        id: COACH,
        supabase_id: COACH,
        email: `coach-${COACH}@example.test`,
        name: 'Kim Coach',
        role: 'coach',
      },
    });
    await prisma.coachPackage.createMany({
      data: [ONCE, OTHER].map(({ id, token }, i) => ({
        ...{ id, coach_id: COACH, name: `Package ${i + 1}`, amount_cents: 9900 + i },
        ...{ published_at: new Date('2026-09-01'), share_token: token, share_link_enabled: true },
      })),
    });
    await prisma.coachPackage.createMany({
      data: [
        {
          ...{ id: MONTHLY.id, coach_id: COACH, name: 'Monthly', amount_cents: 4900 },
          ...{ billing_type: 'recurring', interval: 'month', share_token: MONTHLY.token },
          ...{ published_at: new Date('2026-09-01'), share_link_enabled: true },
        },
        {
          ...{ id: COMBO.id, coach_id: COACH, name: 'Start and monthly', amount_cents: 9900 },
          ...{ recurring_amount_cents: 4900, recurring_interval: 'month' },
          ...{ share_token: COMBO.token, share_link_enabled: true },
          published_at: new Date('2026-09-01'),
        },
      ],
    });
    await prisma.coachProfile.create({
      data: { user_id: COACH, invite_code: JOIN_CODE, invite_code_package_id: ONCE.id },
    });
    await prisma.connectAccount.create({
      data: {
        ...{ coach_user_id: COACH, stripe_account_id: `acct_${COACH}`, charges_enabled: true },
        ...{ payouts_enabled: true, details_submitted: true },
      },
    });
    const quiet = async () => undefined;
    const fees = {
      planFor: async () => ({
        application_fee_cents: 198,
        head_coach_split_cents: 0,
        head_coach_id: null,
      }),
    };
    const settled = { status: 'settled', ledger_entries: 0, transfers_enqueued: 0 };
    const settlements = {
      settleCharge: async () => settled,
      settlePurchase: async () => [],
      runSettlementSweep: async () => ({ settled: 0 }),
    };
    const loginService = {
      createUser: async ({ email }: Json) => {
        if (state.loginDown) throw new Error('login service is down');
        if (logins.has(email))
          return { data: { user: null }, error: { message: 'already registered' } };
        logins.set(email, randomUUID());
        return { data: { user: { id: logins.get(email), email } }, error: null };
      },
      listUsers: async () => ({
        data: { users: [...logins].map(([email, id]) => ({ id, email })) },
        error: null,
      }),
      generateLink: async () => ({
        data: { properties: { action_link: 'https://a.example.test' } },
        error: null,
      }),
    };
    const secret = randomBytes(32).toString('hex');
    const config = { get: (k: string) => (k === 'CHECKOUT_RECOVERY_SECRET' ? secret : undefined) };
    const email = { send: async (m: Json) => void codes.set(m.to, m.data.code) };
    // Reflect.construct keeps the partial doubles untyped without a banned cast.
    const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
    const contracts = { evaluate: async () => ({ ok: true }) };
    const checkout: CheckoutService = Reflect.construct(CheckoutService, [
      ...[prisma, api, packages, { ready: true }, fees, contracts],
    ]);
    splits = Reflect.construct(PurchaseSplitHandlerService, [
      ...[prisma, api, {}, {}, { findDueTransfers: async () => [] }, settlements],
    ]);
    const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
    const handler: CheckoutWebhookHandlerService = Reflect.construct(
      CheckoutWebhookHandlerService,
      [...[prisma, api, splits, undefined, undefined, fanout]],
    );
    const guests: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
      ...[prisma, api, { getClient: () => ({ auth: { admin: loginService } }) }, config],
      ...[{ createNotification: quiet }, checkout, fees, undefined, undefined, fanout],
    ]);
    Reflect.set(guests, 'sendWelcomeEmail', quiet);
    worker = new GuestCheckoutReconciliationService(prisma, guests);
    const plans: SubscriptionCheckoutService = Reflect.construct(SubscriptionCheckoutService, [
      ...[prisma, api, packages, { ready: true }, fees, checkout],
    ]);
    billing = Reflect.construct(BillingService, [
      ...[prisma, { capture: quiet, identify: quiet }, { write: quiet, list: async () => [] }],
      ...[undefined, handler, undefined, guests],
    ]);
    const module = await Test.createTestingModule({
      controllers: [CheckoutController, SubscriptionCheckoutController, StorefrontPublicController],
      providers: [
        { provide: CheckoutService, useValue: checkout },
        { provide: SubscriptionCheckoutService, useValue: plans },
        { provide: StorefrontService, useValue: {} },
        { provide: GuestCheckoutService, useValue: guests },
        {
          provide: CheckoutRecoveryService,
          useValue: Reflect.construct(CheckoutRecoveryService, [prisma, config, email]),
        },
        { provide: ConfigService, useValue: config },
        {
          provide: CheckoutIpRateLimiterService,
          useValue: { checkAndIncrement: async () => ({ allowed: true }) },
        },
        { provide: CheckoutCookieService, useValue: { setSessionCookie: quiet } },
        { provide: ThankYouService, useValue: {} },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(new HeaderGuard())
      .compile();
    app = module.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    const address: AddressInfo = app.getHttpServer().address();
    base = `http://127.0.0.1:${address.port}`;
  });
  beforeEach(() => {
    seen = objects.size;
    Object.assign(state, { closingFails: false, loginDown: false });
  });
  afterAll(async () => {
    if (app) await app.close();
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  it('d1 the card sheet in the app: "start again" before and after the confirmation, 59 and 61 minutes later', async () => {
    const who = await buyer();
    const first = await tap(who, randomUUID());
    pays(await paymentOf(first));
    const before = step(await tap(who, randomUUID()));
    await confirmed(await paymentOf(first));
    const after = await tap(who, randomUUID());
    expect(after).toMatchObject({ http: 409, error: 'PAYMENT_ALREADY_COMPLETE', message: MESSAGE });
    const told = [before, step(after)];
    await wait(who, 59);
    told.push(step(await tap(who, randomUUID())));
    await wait(who, 2);
    told.push(step(await tap(who, randomUUID())));
    expect(told).toEqual([
      'PAYMENT_IN_PROGRESS | 1 / 1',
      'PAYMENT_ALREADY_COMPLETE | 1 / 1',
      'PAYMENT_ALREADY_COMPLETE | 1 / 1',
      'started | 2 / 1',
    ]);
  });

  it('d2 a kept key whose second sheet could not be closed yet: not handed back; once closed, its own answer', async () => {
    const who = await buyer();
    const kept = randomUUID();
    const first = await tap(who, randomUUID());
    expect(step(await tap(who, kept))).toBe('started | 2 / 0');
    pays(await paymentOf(first));
    state.closingFails = true;
    await confirmed(await paymentOf(first));
    expect(step(await tap(who, kept))).toBe('PAYMENT_ALREADY_COMPLETE | 2 / 1');
    state.closingFails = false;
    await splits.runTransferSweeper();
    expect(step(await tap(who, kept))).toBe('PAYMENT_CHECKOUT_CLOSED | 2 / 1');
  });

  it('d3 the share link page (a join code, no coach yet), and a client the coach removed buys again', async () => {
    const who = await buyer(null);
    const first = await tap(who, randomUUID(), { join_code: JOIN_CODE });
    pays(await paymentOf(first));
    await confirmed(await paymentOf(first));
    expect((await accountOf(who.email)).coach_id).toBe(COACH);
    const again = () => tap(who, randomUUID(), { join_code: JOIN_CODE });
    expect(step(await again())).toBe('PAYMENT_ALREADY_COMPLETE | 1 / 1');
    await prisma.user.update({ where: { id: who.id }, data: { coach_id: null } });
    expect(await purchase(who)).toMatchObject({ entitlement_active: true });
    expect(step(await again())).toBe('started | 2 / 1');
  });

  it.each<[string, Json]>([
    ['refunded in full', { status: 'refunded', entitlement_active: false }],
    ['disputed', { status: 'disputed' }],
    ['ended by the coach', { status: 'canceled', entitlement_active: false }],
  ])('d4 %s: the same package starts again at once', async (_case, data) => {
    const who = await buyer();
    const first = await tap(who, randomUUID());
    pays(await paymentOf(first));
    await confirmed(await paymentOf(first));
    expect(step(await tap(who, randomUUID()))).toBe('PAYMENT_ALREADY_COMPLETE | 1 / 1');
    await prisma.clientPurchase.update({ where: { id: (await purchase(who)).id }, data });
    expect(step(await tap(who, randomUUID()))).toBe('started | 2 / 1');
  });

  it('d5 another package of the same coach starts at once', async () => {
    const who = await buyer();
    const first = await tap(who, randomUUID());
    pays(await paymentOf(first));
    await confirmed(await paymentOf(first));
    expect(step(await tap(who, randomUUID(), { package_id: OTHER.id }))).toBe('started | 2 / 1');
  });

  it('d6 the hosted checkout: after a payment in the app, and after its own', async () => {
    const who = await buyer();
    const sheet = await tap(who, randomUUID());
    pays(await paymentOf(sheet));
    await confirmed(await paymentOf(sheet));
    const told = [step(await hosted(who))];
    await wait(who, 59);
    told.push(step(await hosted(who)));
    await wait(who, 2);
    const page = await hosted(who);
    told.push(step(page));
    pays(page.session_id);
    // Not confirmed yet: the day's key hands back the same page, so nothing new can be paid.
    told.push(step(await hosted(who)));
    await confirmed(page.session_id);
    told.push(step(await hosted(who)), step(await tap(who, randomUUID())));
    expect(told).toEqual([
      'PAYMENT_ALREADY_COMPLETE | 1 / 1',
      'PAYMENT_ALREADY_COMPLETE | 1 / 1',
      'started | 2 / 1',
      'started | 2 / 2',
      'PAYMENT_ALREADY_COMPLETE | 2 / 2',
      'PAYMENT_ALREADY_COMPLETE | 2 / 2',
    ]);
  });

  it('d7 the web form of a client with an account: paid there, then again there and in the app', async () => {
    const who = await buyer();
    const token = await proof(who.email);
    const first = await form(who.email, token);
    pays(first.payment_intent_id);
    await confirmed(first.payment_intent_id);
    const again = await form(who.email, token);
    expect(again).toMatchObject({ http: 409, message: MESSAGE });
    const told = [step(again), step(await form(who.email)), step(await tap(who, randomUUID()))];
    await wait(who, 61);
    told.push(step(await form(who.email, token)));
    expect(told).toEqual([
      'PAYMENT_ALREADY_COMPLETE | 1 / 1',
      'BUYER_CODE_REQUIRED | 1 / 1',
      'PAYMENT_ALREADY_COMPLETE | 1 / 1',
      'started | 2 / 1',
    ]);
  });

  it('d8 the web form of a buyer with no account: once the payment made the account, the page asks for the code, then says it is paid', async () => {
    const email = `new-${randomUUID()}@example.test`;
    const first = await form(email);
    pays(first.payment_intent_id);
    await confirmed(first.payment_intent_id);
    expect(step(await form(email))).toBe('BUYER_CODE_REQUIRED | 1 / 1');
    expect(step(await form(email, await proof(email)))).toBe('PAYMENT_ALREADY_COMPLETE | 1 / 1');
  });

  it('d8b the web form in two tabs, before there is an account: the first payment closes the second tab, and the form of another package stays open', async () => {
    const email = `new-${randomUUID()}@example.test`;
    const [first, second] = [await form(email), await form(email)];
    const elsewhere = await post(`/v1/packages/public/join/${OTHER.token}/checkout`, {
      ...{ guest_name: 'Ann Lee', guest_phone: '+14155550100', guest_email: email },
      idempotency_key: randomUUID(),
    });
    expect(step(second)).toBe('started | 3 / 0');
    pays(first.payment_intent_id);
    await confirmed(first.payment_intent_id);
    const at = (a: Json) => objects.get(a.payment_intent_id)!.status;
    expect([first, second, elsewhere].map(at)).toEqual([
      ...['succeeded', 'canceled', 'requires_payment_method'],
    ]);
    const rows = await prisma.guestCheckout.findMany({
      where: { guest_email: email },
      orderBy: { created_at: 'asc' },
    });
    expect(rows.map((row) => row.status)).toEqual(['converted', 'failed', 'pending']);
    const again = await form(email, await proof(email));
    expect(step(again)).toBe('PAYMENT_ALREADY_COMPLETE | 3 / 1');
  });

  it('d9 a web form opened before a payment in the app and paid after: its payment was closed, and a new one is not started', async () => {
    const who = await buyer();
    const token = await proof(who.email);
    const open = await form(who.email, token);
    const sheet = await tap(who, randomUUID());
    pays(await paymentOf(sheet));
    await confirmed(await paymentOf(sheet));
    expect(objects.get(open.payment_intent_id)).toMatchObject({ status: 'canceled' });
    expect(step(await form(who.email, token))).toBe('PAYMENT_ALREADY_COMPLETE | 2 / 1');
  });

  it('d10 two starts with two keys at the same moment: one is paid, no other can be, and a third is not started', async () => {
    const who = await buyer();
    const both = await Promise.all([tap(who, randomUUID()), tap(who, randomUUID())]);
    const open = both.filter((a) => a.http < 300);
    expect(open.length).toBeGreaterThan(0);
    pays(await paymentOf(open[0]));
    await confirmed(await paymentOf(open[0]));
    const left = await Promise.all(open.map(async (a) => objects.get(await paymentOf(a))!.status));
    expect(left).toEqual(['succeeded', ...open.slice(1).map(() => 'canceled')]);
    expect(await tap(who, randomUUID())).toMatchObject({ error: 'PAYMENT_ALREADY_COMPLETE' });
    expect(
      await prisma.clientPurchase.count({ where: { client_user_id: who.id, status: 'paid' } }),
    ).toBe(1);
  });

  /** The client pays this package on the web form, with the emailed code, and it is recorded. */
  const buysOnWeb = async (who: Person, pack = MONTHLY) => {
    const token = await proof(who.email, pack);
    const first = await form(who.email, token, pack);
    pays(first.payment_intent_id);
    await confirmed(first.payment_intent_id);
    return { token, paymentId: String(first.payment_intent_id) };
  };
  const ended = { entitlement_active: false };

  it.each<[string, Json, string]>([
    ['running', {}, 'SUBSCRIPTION_ALREADY_ACTIVE'],
    ['late with a payment', { status: 'past_due' }, 'SUBSCRIPTION_ALREADY_ACTIVE'],
    ['unpaid', { status: 'unpaid', ...ended }, 'SUBSCRIPTION_ALREADY_ACTIVE'],
    ['set to end', { cancel_at_period_end: true }, 'SUBSCRIPTION_ALREADY_ACTIVE'],
    ['ended', { status: 'canceled', ...ended }, 'started'],
    ['refunded in full', { status: 'refunded', ...ended }, 'started'],
    ['taken back by the bank', { status: 'chargeback_lost', ...ended }, 'started'],
  ])(
    'r1 a monthly plan bought on the web, now %s: the web form says what the app says',
    async (_state, data, expected) => {
      const who = await buyer();
      const { token } = await buysOnWeb(who);
      await prisma.clientPurchase.updateMany({ where: { client_user_id: who.id }, data });
      const web = await form(who.email, token, MONTHLY);
      const app = await planTap(who, randomUUID());
      const made = expected === 'started' ? [2, 3] : [1, 1];
      expect([step(web), step(app)].map((s) => s.split(' | ')[0])).toEqual([expected, expected]);
      expect(step(app)).toBe(`${expected} | ${made[1]} / 1`);
      // Field for field: only the address and the time that every error carries differ.
      const { path, timestamp } = web;
      if (expected !== 'started') expect({ ...app, path, timestamp }).toEqual(web);
      expect(step(await form(who.email, undefined, MONTHLY))).toMatch('BUYER_CODE_REQUIRED');
    },
  );

  it.each([
    ['monthly', MONTHLY],
    ['a first price and a monthly one', COMBO],
  ])('r2 two tabs, %s: the first is paid, and Pay in the second gets the answer', async (_n, p) => {
    const who = await buyer();
    const token = await proof(who.email, p);
    const second = randomUUID();
    const first = await form(who.email, token, p);
    expect(step(await form(who.email, token, p, second))).toBe('started | 2 / 0');
    pays(first.payment_intent_id);
    await confirmed(first.payment_intent_id);
    expect(step(await form(who.email, token, p, second))).toBe(
      'SUBSCRIPTION_ALREADY_ACTIVE | 2 / 1',
    );
  });

  it('r3 a buyer with no account, two tabs: once the first payment made the account, the second asks for the code, then says it runs', async () => {
    const email = `new-${randomUUID()}@example.test`;
    const second = randomUUID();
    const first = await form(email, undefined, MONTHLY);
    await form(email, undefined, MONTHLY, second);
    pays(first.payment_intent_id);
    await confirmed(first.payment_intent_id);
    const told = [
      step(await form(email, undefined, MONTHLY, second)),
      step(await form(email, await proof(email, MONTHLY), MONTHLY, second)),
    ];
    expect(told).toEqual(['BUYER_CODE_REQUIRED | 2 / 1', 'SUBSCRIPTION_ALREADY_ACTIVE | 2 / 1']);
  });

  it('r4 an app sheet opened first, the plan then paid on the web: the app does not hand that sheet out again', async () => {
    const who = await buyer();
    const kept = randomUUID();
    expect(step(await planTap(who, kept))).toBe('started | 1 / 0');
    await buysOnWeb(who);
    expect(step(await planTap(who, kept))).toBe('SUBSCRIPTION_ALREADY_ACTIVE | 2 / 1');
  });

  it.each([
    ['monthly', MONTHLY],
    ['one-time', ONCE],
  ])(
    'r5 the login service is down for ten minutes after a %s web payment: no door sells a second one, and a refund frees it',
    async (_name, pack) => {
      const who = await buyer();
      state.loginDown = true;
      const { token, paymentId } = await buysOnWeb(who, pack);
      const app = () => (pack === ONCE ? tap(who, randomUUID()) : planTap(who, randomUUID()));
      const told = new Set<string>();
      for (let minute = 0; minute <= 10; minute += 1) {
        const web = await form(who.email, token, pack);
        expect(web.http === 409 && web.message).toBe(MESSAGE);
        told.add(step(web)).add(step(await app()));
        expect(step(await form(who.email, undefined, pack))).toBe('BUYER_CODE_REQUIRED | 1 / 1');
        await prisma.guestCheckout.updateMany({
          where: { guest_email: who.email },
          data: { last_retry_at: new Date(Date.now() - 61_000) },
        });
        await worker.run();
      }
      expect([...told]).toEqual(['PAYMENT_ALREADY_COMPLETE | 1 / 1']);
      expect(await prisma.clientPurchase.count({ where: { client_user_id: who.id } })).toBe(0);
      const charge = { id: `ch_${paymentId}`, payment_intent: paymentId, amount: 4900 };
      await billing.handleEvent({
        ...{ id: `evt_refund_${paymentId}`, type: 'charge.refunded' },
        data: { object: { ...charge, amount_refunded: 4900 } },
      });
      expect(step(await form(who.email, token, pack))).toBe('started | 2 / 1');
      expect(step(await app())).toBe('started | 3 / 1');
    },
  );

  it('r6 the login service is back within five minutes: the account step ends, and the plan itself answers', async () => {
    const who = await buyer();
    state.loginDown = true;
    const { token } = await buysOnWeb(who);
    expect(step(await form(who.email, token, MONTHLY))).toBe('PAYMENT_ALREADY_COMPLETE | 1 / 1');
    state.loginDown = false;
    await prisma.guestCheckout.updateMany({
      where: { guest_email: who.email },
      data: { last_retry_at: new Date(Date.now() - 61_000) },
    });
    await worker.run();
    expect(step(await form(who.email, token, MONTHLY))).toBe('SUBSCRIPTION_ALREADY_ACTIVE | 1 / 1');
    expect(step(await planTap(who, randomUUID()))).toBe('SUBSCRIPTION_ALREADY_ACTIVE | 1 / 1');
  });
});
