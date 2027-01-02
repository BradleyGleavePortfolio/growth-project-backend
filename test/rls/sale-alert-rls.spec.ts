/**
 * SALE-ALERT-BE: a purchase is kept whole when a name can not be read, and (SALE-ALERT-2-BE) never
 * answered as done when it was not kept. Coach Kim sells "Strong start"
 * for $49 and gives "First week" for free; each has one piece, due in three days. Ana (made up) gets a
 * package by each of the four ways: paid in the app, paid on the web, a free package claimed, a join by
 * code. The real webhook dispatcher, web checkout, grant, join and fan-out run on the superuser
 * connection, as the API does; Stripe and the login service are doubles.
 * `broken` picks database calls that Postgres itself refuses (a zero byte in a text, or a key that is
 * taken), so what stands around such a call meets what a true database error does to a transaction.
 * `saved` is what truly stands in the database afterwards, `heard` is what Kim was sent.
 * "pin:" cases are green on main and must stay green; the others are red there (two at once, then
 * once more: for a free package only).
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { CoachAIBudgetService } from '../../src/ai-credits/coach-ai-budget.service';
import { CoachAiCreditPackService } from '../../src/ai-credits/coach-ai-credit-pack.service';
import { BillingService } from '../../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { GuestCheckoutReconciliationService } from '../../src/storefront/guest-checkout-reconciliation.service';
import {
  GUEST_CHECKOUT_METADATA_KEY,
  GuestCheckoutService,
} from '../../src/storefront/guest-checkout.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('sale-alert-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Row = Record<string, unknown>;
type Call = {
  model?: string;
  operation: string;
  args: { where?: Row; select?: Row; data?: unknown; create?: Row };
};
/** One purchase: `send` is the event, the claim or the join; `again` is how it comes a second time. */
type Sale = { send: () => Promise<unknown>; again: () => Promise<unknown> };

(DB_URL ? describe : describe.skip)('SALE-ALERT-BE: a name never costs a purchase', () => {
  const run = randomUUID().slice(0, 8);
  const [KIM, SOLD, FREE, PLAN] = ['kim', 'sold', 'free', 'plan'].map((t) => `${t}-${run}`);
  const LINK = `GP-K${run}`.toUpperCase();

  const isName = (model: string) => (c: Call) =>
    c.model === model &&
    c.operation === 'findUnique' &&
    c.args.select?.name === true &&
    c.args.select.role === undefined &&
    ![KIM, undefined].includes(c.args.where?.id as string);
  const buyerName = isName('User');
  const packageName = isName('CoachPackage');
  const both = (c: Call) => buyerName(c) || packageName(c);
  const pieces = (c: Call) => c.model === 'ScheduledDrop' && c.operation === 'createMany';
  const marker = (c: Call) => c.model === 'DripResolverMarker' && c.operation === 'createMany';
  const fanOut = (c: Call) => c.model === 'PurchaseFanout' && c.operation === 'upsert';
  const eventRead = (c: Call) => c.model === 'StripeProcessedEvent' && c.operation === 'findUnique';
  /** The last thing the event's transaction writes: everything else stands in it by then. */
  const lastWrite = (c: Call) => c.model === 'StripeProcessedEvent' && c.operation === 'updateMany';

  let broken: {
    call: (c: Call) => boolean;
    times: number;
    how?: (c: Call) => unknown;
  } | null = null;
  const refused: string[] = [];
  /** The same call with a text no Postgres takes: the error comes from the database, inside its transaction. */
  const spoiled = ({ args }: Call) =>
    args.where
      ? { ...args, where: { id: '\u0000' } }
      : { ...args, data: [args.data].flat().map((d) => ({ ...(d as Row), content_id: '\u0000' })) };

  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const plain = new PrismaService({ datasources: { db: { url } } });
  const prisma = plain.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const call = { model, operation, args } as Call;
          if (!broken || broken.times === 0 || !broken.call(call)) return query(args);
          broken.times -= 1;
          refused.push(`${model}.${operation}`);
          return query((broken.how ?? spoiled)(call) as typeof args);
        },
      },
    },
  });

  type Sent = { user_id: string; body: string; channel?: string };
  let told: string[] = [];
  const tell = (how: string) => async (n: Sent) => {
    told.push(`${n.user_id === KIM ? 'Kim' : n.user_id} ${n.channel ?? how}: ${n.body}`);
    return { id: randomUUID() };
  };
  const notifications = { createNotification: tell('row'), sendPush: tell('ring') };

  const quiet = async () => undefined;
  const audit = { write: quiet, list: async () => [] };
  const stripe = {
    retrieveCharge: async (id: string) => ({ id, receipt_url: null }),
    retrievePaymentIntent: async (id: string) => ({ id, latest_charge: `ch_${id}` }),
    /** The payment Stripe hands out for the next web checkout. */
    createPaymentIntent: async () => ({ id: nextPayment, client_secret: `${nextPayment}_secret` }),
    retrieveSubscriptionForCheckout: async () => plan,
  };
  let nextPayment = '';
  let plan: Row = {};
  const logins = new Map<string, string>();
  const admin = {
    createUser: async ({ email }: { email: string }) => {
      if (!logins.has(email)) logins.set(email, randomUUID());
      return { data: { user: { id: logins.get(email), email } }, error: null };
    },
    generateLink: async () => ({
      data: { properties: { action_link: 'https://auth.example.test' } },
      error: null,
    }),
  };
  const fanout: PurchaseFanoutService = Reflect.construct(PurchaseFanoutService, [
    ...[new AssignableAssetResolverRegistry([]), undefined, notifications, prisma],
  ]);
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, audit, fanout]);
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
    ...[prisma, { capture: () => undefined }, {}, audit, grants],
  ]);
  const handler: CheckoutWebhookHandlerService = Reflect.construct(CheckoutWebhookHandlerService, [
    ...[
      prisma,
      stripe,
      { onChargeSucceeded: quiet, settleGuestPurchaseByPaymentIntent: quiet },
      undefined,
      undefined,
      fanout,
    ],
  ]);
  const guests: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[prisma, stripe, { getClient: () => ({ auth: { admin } }) }, { get: () => undefined }],
    ...[{ createNotification: quiet }, {}, {}, undefined, undefined, fanout],
  ]);
  Reflect.set(guests, 'sendWelcomeEmail', quiet);
  const credits: CoachAIBudgetService = Reflect.construct(CoachAIBudgetService, [prisma]);
  const packs: CoachAiCreditPackService = Reflect.construct(CoachAiCreditPackService, [
    ...[prisma, {}, credits],
  ]);
  const billing: BillingService = Reflect.construct(BillingService, [
    ...[prisma, { capture: quiet, identify: quiet }, audit, undefined, handler, undefined, guests],
    packs,
  ]);
  const worker: GuestCheckoutReconciliationService = Reflect.construct(
    GuestCheckoutReconciliationService,
    [prisma, guests],
  );

  let email = '';
  const person = async (coach_id: string | null) => {
    const id = randomUUID();
    await plain.user.create({
      data: { id, supabase_id: id, email, name: 'Ana Ruiz', role: 'student', coach_id },
    });
    return id;
  };
  const stripeSays = (type: string, id: string, object: Row) =>
    billing.handleEvent({ id: `evt_${id}`, type, data: { object } });
  const paid = (pi: string, metadata: Row, event = pi) =>
    stripeSays('payment_intent.succeeded', event, {
      ...{ id: pi, metadata, latest_charge: `ch_${pi}` },
    });

  const inTheApp = async (): Promise<Sale & { other: () => Promise<unknown> }> => {
    const pi = `pi_${randomUUID()}`;
    await plain.clientPurchase.create({
      data: {
        ...{ client_user_id: await person(KIM), coach_user_id: KIM, package_id: SOLD },
        ...{ amount_cents: 4900, status: 'pending', idempotency_key: pi },
        ...{ stripe_payment_intent_id: pi, stripe_checkout_session_id: pi },
      },
    });
    const send = () => paid(pi, {});
    return { send, again: send, other: () => paid(pi, {}, `${pi}_2`) };
  };
  const onTheWeb = async (): Promise<Sale> => {
    const pi = `pi_${randomUUID()}`;
    await plain.guestCheckout.create({
      data: {
        ...{ idempotency_key: pi, stripe_payment_intent_id: pi, stripe_customer_id: `cus_${pi}` },
        ...{ guest_email: email, guest_name: 'Ana Ruiz', package_id: SOLD, status: 'pending' },
        expires_at: new Date(Date.now() + 3_600_000),
      },
    });
    return {
      send: () => paid(pi, { [GUEST_CHECKOUT_METADATA_KEY]: pi }),
      // Stripe's event was answered; the worker takes the paid checkout again.
      again: async () => {
        await plain.guestCheckout.updateMany({
          where: { stripe_payment_intent_id: pi },
          data: { last_retry_at: null, created_at: new Date(Date.now() - 300_000) },
        });
        await worker.run();
      },
    };
  };
  const claimed = async (): Promise<Sale> => {
    const id = await person(KIM);
    const send = () => grants.claimFreePackage({ id, role: 'student', coach_id: KIM }, FREE);
    return { send, again: send };
  };
  const joined = async (): Promise<Sale> => {
    const id = await person(null);
    const send = () => invites.attachUserToCoachByCode(id, LINK);
    return { send, again: send };
  };
  /** What Kim reads; null: that name can not be read. */
  type Words = (who: string | null, pkg?: null) => string;
  const sold: Words = (who, pkg) =>
    `${who ?? 'A new client'} just bought ${pkg === null ? 'your package' : 'Strong start'} ($49.00)`;
  // FREE-PACKAGE-BE: a package for nothing is not bought. Who claims one is Kim's client already, who joins is new.
  const given: Words = (who, pkg) =>
    `${who ?? 'A client'} has a new free package${pkg === null ? '.' : ': First week.'}`;
  const isNew: Words = (who, pkg) =>
    `${who ? `${who} is a new client.` : 'A new client joined.'}${pkg === null ? '' : ' Free package: First week.'}`;
  const ways: Array<[string, () => Promise<Sale>, Words]> = [
    ['paid in the app', inTheApp, sold],
    ['paid on the web', onTheWeb, sold],
    ['a free package', claimed, given],
    ['a join by code', joined, isNew],
  ];

  /** Sends it and says how it was answered; the alert goes out behind the answer. */
  const sent = async (...calls: Array<Promise<unknown>>) => {
    const answers = await Promise.all(
      calls.map((c) =>
        c.then(
          () => 'taken',
          () => 'refused',
        ),
      ),
    );
    await new Promise((r) => setTimeout(r, 200));
    return answers.join(', ');
  };
  const saved = async () => {
    const who = await plain.user.findFirst({
      where: { email },
      select: { id: true, coach_id: true },
    });
    const mine = { client_user_id: who?.id ?? '', coach_user_id: KIM };
    const live = await plain.clientPurchase.findMany({
      where: { ...mine, entitlement_active: true },
      select: { id: true },
    });
    const purchase_id = { in: live.map((p) => p.id) };
    const counts = [
      live.length,
      await plain.scheduledDrop.count({ where: { client_purchase: mine } }),
      await plain.dripResolverMarker.count({
        where: { purpose: 'coach_new_purchase', purchase_id },
      }),
    ];
    return `${who?.coach_id === KIM ? 'with Kim' : 'without a coach'}, purchases ${counts[0]}, pieces ${counts[1]}, alerts claimed ${counts[2]}`;
  };
  const WHOLE = 'with Kim, purchases 1, pieces 1, alerts claimed 1';
  /** One alert is three things: the line in the app, the ring, and the ring's own row. */
  const once = (words: string) => ['inapp', 'ring', 'push'].map((how) => `Kim ${how}: ${words}`);

  const contracts = process.env.FEATURE_CONTRACTS_ENABLED;
  beforeAll(async () => {
    process.env.FEATURE_CONTRACTS_ENABLED = 'false';
    for (const level of ['error', 'warn', 'log'] as const) {
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    }
    await plain.user.create({
      data: {
        id: KIM,
        supabase_id: KIM,
        email: `${KIM}\u0040example.test`,
        name: 'Kim',
        role: 'coach',
      },
    });
    for (const [id, name, amount_cents] of [
      [SOLD, 'Strong start', 4900],
      [FREE, 'First week', 0],
      [PLAN, 'Every month', 2900],
    ] as const) {
      const published_at = new Date('2026-09-01');
      await plain.coachPackage.create({
        data: {
          ...{ id, coach_id: KIM, name, amount_cents, published_at, share_token: `link-${id}` },
          ...(id === PLAN ? { billing_type: 'recurring', interval: 'month' } : {}),
        },
      });
      await plain.coachPackageContent.create({
        data: {
          ...{
            package_id: id,
            asset_type: 'meal_plan',
            asset_id: randomUUID(),
            display_title: 'Meals',
          },
          ...{ cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 3 } },
        },
      });
    }
    await plain.coachProfile.create({
      data: {
        ...{ user_id: KIM, invite_code: LINK },
        ...{ invite_code_package_id: FREE, invite_code_grant_mode: 'free' },
      },
    });
    await plain.connectAccount.create({
      data: {
        ...{ coach_user_id: KIM, stripe_account_id: `acct_${run}` },
        ...{ charges_enabled: true, payouts_enabled: true, details_submitted: true },
      },
    });
  });
  beforeEach(() => {
    [broken, told, email] = [null, [], `ana-${randomUUID()}\u0040example.test`];
    refused.length = 0;
  });
  afterAll(async () => {
    if (contracts === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
    else process.env.FEATURE_CONTRACTS_ENABLED = contracts;
    await plain.$disconnect();
    jest.restoreAllMocks();
  });

  describe.each(ways)('%s', (_way, start, words) => {
    it('pin: both names can be read: one purchase, one alert, the whole words', async () => {
      const sale = await start();
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(words('Ana Ruiz')));
    });

    it("the buyer's name can not be read: the purchase stands, the alert names nobody", async () => {
      const sale = await start();
      broken = { call: buyerName, times: Infinity };
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(words(null)));
      expect(refused).toEqual(['User.findUnique']);
    });

    it("the package's name can not be read: the purchase stands, the alert leaves it out", async () => {
      const sale = await start();
      broken = { call: packageName, times: Infinity };
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(words('Ana Ruiz', null)));
      expect(refused).toEqual(['CoachPackage.findUnique']);
    });

    it("pin: the buyer's name is only blanks: the alert says the address instead", async () => {
      const sale = await start();
      await plain.user.updateMany({ where: { email }, data: { name: '   ' } });
      await plain.guestCheckout.updateMany({
        where: { guest_email: email },
        data: { guest_name: '   ' },
      });
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(words(email)));
    });

    it('no name can be read and the same comes twice: one purchase, one alert', async () => {
      const sale = await start();
      broken = { call: both, times: Infinity };
      expect(await sent(sale.send())).toBe('taken');
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(words(null, null)));
    });

    it('no name can be read and two come at once: one purchase, one alert', async () => {
      const sale = await start();
      broken = { call: both, times: Infinity };
      expect(await sent(sale.send(), sale.send())).toBe('taken, taken');
      expect(await saved()).toBe(WHOLE);
      expect(told).toEqual(once(words(null, null)));
    });

    it('two at once, then the same once more: one purchase, one alert', async () => {
      const sale = await start();
      expect(await sent(sale.send(), sale.send())).toBe('taken, taken');
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(words('Ana Ruiz')));
    });

    it.each([
      ['the piece can not be written', pieces],
      ['the alert can not be claimed', marker],
    ])(
      'pin: %s: nothing is kept, Kim hears nothing, and the next try ends in one purchase and one alert',
      async (_what, call) => {
        const sale = await start();
        broken = { call, times: 1 };
        // The web checkout answers Stripe and keeps the paid checkout for its worker, as it always did.
        expect(await sent(sale.send())).toBe(start === onTheWeb ? 'taken' : 'refused');
        const coach = [inTheApp, claimed].some((s) => s === start) ? 'with Kim' : 'without a coach';
        expect([await saved(), told]).toEqual([
          `${coach}, purchases 0, pieces 0, alerts claimed 0`,
          [],
        ]);
        const open = await plain.guestCheckout.findFirst({ where: { guest_email: email } });
        expect(open?.status).toBe(start === onTheWeb ? 'conversion_failed_retryable' : undefined);

        expect([await sent(sale.again()), await saved()]).toEqual(['taken', WHOLE]);
        expect(told).toEqual(once(words('Ana Ruiz')));
        expect(refused).toHaveLength(1);
      },
    );
  });

  it('two events of one payment at once, no name can be read: one purchase, one alert', async () => {
    const sale = await inTheApp();
    broken = { call: both, times: Infinity };
    expect([await sent(sale.send(), sale.other()), await saved()]).toEqual(['taken, taken', WHOLE]);
    expect(told).toEqual(once('A new client just bought your package ($49.00)'));
  });

  it('a package without pieces, sold on the web, no name can be read: the purchase stands, one alert', async () => {
    const all = { package_id: SOLD };
    await plain.coachPackageContent.updateMany({ where: all, data: { removed_at: new Date() } });
    const sale = await onTheWeb();
    broken = { call: both, times: Infinity };
    expect([await sent(sale.send()), await saved()]).toEqual([
      ...['taken', 'with Kim, purchases 1, pieces 0, alerts claimed 1'],
    ]);
    expect(told).toEqual(once('A new client just bought your package ($49.00)'));
    await plain.coachPackageContent.updateMany({ where: all, data: { removed_at: null } });
  });

  const NOTHING = 'with Kim, purchases 0, pieces 0, alerts claimed 0';
  const SAID = once('Ana Ruiz just bought Strong start ($49.00)');
  const ALREADY = { processed: false, alreadyProcessed: true };

  describe('an event is answered as done only when it is on record', () => {
    it('a key is taken inside the purchase: refused, nothing kept or told; sent again it is whole, once', async () => {
      const id = randomUUID();
      const other = await inTheApp();
      expect(await sent(other.send())).toBe('taken');
      await plain.purchaseFanout.updateMany({
        where: { purchase: { client: { email } } },
        data: { id },
      });
      [told, email] = [[], `ana-${randomUUID()}\u0040example.test`];

      const sale = await inTheApp();
      const taken = ({ args }: Call) => ({ ...args, create: { ...args.create, id } });
      broken = { call: fanOut, times: 1, how: taken };
      expect([await sent(sale.send()), await saved(), told]).toEqual(['refused', NOTHING, []]);
      expect([await sent(sale.again()), await saved(), told]).toEqual(['taken', WHOLE, SAID]);
      expect(refused).toEqual(['PurchaseFanout.upsert']);
    });

    /** The first look at the record comes too early to see the event. */
    const early = { where: { stripe_event_id: 'evt_none' } };

    it('pin: it is on record, but the first look came too early: answered as done, one purchase', async () => {
      const sale = await inTheApp();
      expect(await sent(sale.send())).toBe('taken');
      broken = { call: eventRead, times: 1, how: ({ args }) => ({ ...args, ...early }) };
      expect([await sale.again(), await saved(), told]).toEqual([ALREADY, WHOLE, SAID]);
    });

    it('the record can not be read after the conflict: refused, so that it comes again', async () => {
      const sale = await inTheApp();
      expect(await sent(sale.send())).toBe('taken');
      const looks = [early, { where: { stripe_event_id: '\u0000' } }];
      broken = { call: eventRead, times: 2, how: ({ args }) => ({ ...args, ...looks.shift() }) };
      expect([await sent(sale.again()), await saved(), told]).toEqual(['refused', WHOLE, SAID]);
      expect([await sale.again(), await saved(), told]).toEqual([ALREADY, WHOLE, SAID]);
    });

    it('pin: the last write of the event fails, the alert was claimed: nothing kept or told; then whole, once', async () => {
      const sale = await inTheApp();
      const how = ({ args }: Call) => ({ ...args, where: { stripe_event_id: '\u0000' } });
      broken = { call: lastWrite, times: 1, how };
      expect([await sent(sale.send()), await saved(), told]).toEqual(['refused', NOTHING, []]);
      const purchase = await plain.clientPurchase.findFirstOrThrow({
        where: { client: { email } },
      });
      const claims = { where: { purchase_id: purchase.id } };
      expect(await plain.dripResolverMarker.count(claims)).toBe(0);
      expect([await sent(sale.again()), await saved(), told]).toEqual(['taken', WHOLE, SAID]);
    });

    it('paid credits whose invoice another pack holds: refused, no credit; once it is free, credited once', async () => {
      const [free, held] = [`cs_${randomUUID()}`, `cs_${randomUUID()}`];
      const month = { period_start: new Date(), period_end: new Date(Date.now() + 86_400_000) };
      const budget = await plain.coachAIBudget.create({ data: { coach_user_id: KIM, ...month } });
      for (const stripe_checkout_session_id of [free, held]) {
        await plain.coachCreditPackPurchase.create({
          data: {
            ...{ coach_user_id: KIM, budget_id: budget.id, stripe_checkout_session_id },
            ...{ paid_cents: 2500, actual_credit_cents: 800, displayed_credit_cents: 2500 },
            status: 'pending',
          },
        });
      }
      const invoice = `in_${randomUUID()}`;
      const hold = (stripe_invoice_id: string | null) =>
        plain.coachCreditPackPurchase.updateMany({
          where: { stripe_checkout_session_id: held },
          data: { stripe_invoice_id },
        });
      const send = () =>
        stripeSays('checkout.session.completed', free, {
          ...{ id: free, invoice, payment_status: 'paid', amount_total: 2500 },
          metadata: { tgp_kind: 'coach_ai_credit_pack', tgp_coach_user_id: KIM },
        });
      const credit = async () =>
        (await plain.coachAIBudget.findUniqueOrThrow({ where: { id: budget.id } }))
          .pack_displayed_cents;
      await hold(invoice);
      expect([await sent(send()), await credit()]).toEqual(['refused', 0]);
      await hold(null);
      expect([await sent(send()), await credit()]).toEqual(['taken', 2500]);
      expect([await sent(send()), await credit()]).toEqual(['taken', 2500]);
    });
  });

  describe('a plan paid on the hosted page', () => {
    /** An open checkout of the plan, so many hours old. */
    const opens = async (client: string, hours: number) => {
      const cs = `cs_${randomUUID()}`;
      await plain.clientPurchase.create({
        data: {
          ...{ client_user_id: client, coach_user_id: KIM, package_id: PLAN, amount_cents: 2900 },
          ...{ status: 'pending', billing_type: 'recurring', stripe_customer_id: `cus_${client}` },
          ...{ stripe_checkout_session_id: cs, idempotency_key: cs },
          created_at: new Date(Date.now() - hours * 3_600_000),
        },
      });
      return cs;
    };
    /** Stripe starts the plan of this client. */
    const starts = (client: string) => {
      plan = {
        ...{ id: `sub_${client}`, status: 'active', customer: `cus_${client}` },
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
        metadata: { tgp_client_user_id: client, tgp_coach_user_id: KIM, tgp_package_id: PLAN },
      };
      return stripeSays('customer.subscription.created', `starts_${client}`, plan);
    };
    const completes = (cs: string, client: string) =>
      stripeSays('checkout.session.completed', cs, {
        ...{ id: cs, mode: 'subscription', subscription: plan.id, customer: `cus_${client}` },
        ...{ payment_status: 'paid', payment_intent: null },
      });
    const rowsOf = async (client: string) => {
      const rows = await plain.clientPurchase.findMany({
        where: { client_user_id: client },
        select: { stripe_checkout_session_id: true, status: true, stripe_subscription_id: true },
        orderBy: { created_at: 'asc' },
      });
      return rows.map((row) => Object.values(row).join(' '));
    };

    it('pin: opened twice and paid on the older page: given once, and every event is taken', async () => {
      const ana = await person(KIM);
      const [older, newer] = [await opens(ana, 2), await opens(ana, 1)];
      expect(await sent(starts(ana))).toBe('taken');
      expect(await sent(completes(older, ana))).toBe('taken');
      expect(await saved()).toBe(WHOLE);
      expect(told).toEqual(once('Ana Ruiz just bought Every month ($29.00)'));
      expect(await rowsOf(ana)).toEqual([
        ...[`${older} pending `, `${newer} active ${plan.id as string}`],
      ]);
    });

    it('it stands on the purchase of another client: refused, never answered as done', async () => {
      const ben = await person(KIM);
      await opens(ben, 1);
      expect(await sent(starts(ben))).toBe('taken');
      [told, email] = [[], `ana-${randomUUID()}\u0040example.test`];
      const ana = await person(KIM);
      const page = await opens(ana, 1);
      expect(await sent(completes(page, ana))).toBe('refused');
      expect([await rowsOf(ana), told]).toEqual([[`${page} pending `], []]);
    });

    it('it stands on a purchase of another package: refused, never answered as done', async () => {
      const ana = await person(KIM);
      const other = await opens(ana, 2);
      expect(await sent(starts(ana))).toBe('taken');
      const its = { where: { stripe_checkout_session_id: other } };
      await plain.clientPurchase.update({ ...its, data: { package_id: SOLD } });
      const page = await opens(ana, 1);
      expect(await sent(completes(page, ana))).toBe('refused');
      expect(await rowsOf(ana)).toEqual([
        `${other} active ${plan.id as string}`,
        `${page} pending `,
      ]);
    });
  });

  it('two first claims of a free package at once, eight times: both hear that it is theirs', async () => {
    for (let n = 0; n < 8; n += 1) {
      [told, email] = [[], `ana-${randomUUID()}\u0040example.test`];
      const { send } = await claimed();
      const answers = await Promise.all([send(), send()].map((a) => a.catch(() => 'an error')));
      await new Promise((r) => setTimeout(r, 100));
      const row = await plain.clientPurchase.findFirstOrThrow({
        where: { client: { email } },
        select: { id: true },
      });
      const theirs = (status: string) => ({ purchase_id: row.id, status });
      expect(answers).toHaveLength(2);
      expect(answers).toEqual(
        expect.arrayContaining([theirs('created'), theirs('already_active')]),
      );
      expect([await saved(), told]).toEqual([WHOLE, once(given('Ana Ruiz'))]);
    }
  });

  describe('a web checkout never hands out a payment that another one holds', () => {
    const opens = (guest_email: string, packageId = SOLD) =>
      guests.createIntent(`link-${packageId}`, {
        ...{ guest_name: 'Ana Ruiz', guest_phone: '+14155550100', guest_email },
        idempotency_key: randomUUID(),
      });
    beforeEach(() => {
      nextPayment = `pi_${randomUUID()}`;
    });

    it('it is held by another buyer: the page says to try again, before a card is taken', async () => {
      await opens(`ben-${randomUUID()}\u0040example.test`);
      await expect(opens(email)).rejects.toMatchObject({
        status: 503,
        response: { error: 'STRIPE_UNAVAILABLE' },
      });
    });

    it('it is held by a checkout of another package: the same', async () => {
      const [id, published_at] = [randomUUID(), new Date('2026-09-01')];
      await plain.coachPackage.create({
        data: {
          ...{ id, coach_id: KIM, name: 'Long run', amount_cents: 9900, published_at },
          share_token: `link-${id}`,
        },
      });
      await opens(email, id);
      await expect(opens(email)).rejects.toMatchObject({ status: 503 });
    });

    it('pin: it is held by the same buyer for the same package: handed out again, and paid once', async () => {
      const first = await opens(email);
      const second = await opens(email);
      expect([first.payment_intent_id, second.payment_intent_id]).toEqual([
        ...[nextPayment, nextPayment],
      ]);
      const { idempotency_key } = await plain.guestCheckout.findUniqueOrThrow({
        where: { stripe_payment_intent_id: nextPayment },
      });
      const pay = () => paid(nextPayment, { [GUEST_CHECKOUT_METADATA_KEY]: idempotency_key });
      expect([await sent(pay()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(SAID);
    });
  });
});
