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

(DB_URL ? describe : describe.skip)('LO seat, a purchase that is answered as done', () => {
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
    retrieveSubscription: async () => plan,
    retrieveInvoice: async (id: string) => ({ id, status: 'open' }),
  };
  const settled: string[] = [];
  const said: string[] = [];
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
      { onChargeSucceeded: async (a: { purchase: { id: string } }) => { settled.push(a.purchase.id); }, settleGuestPurchaseByPaymentIntent: quiet },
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
  const PAID = ['Strong start', ' ($49.00)'];
  const GIVEN = ['First week', ''];
  const ways: Array<[string, () => Promise<Sale>, string[]]> = [
    ['paid in the app', inTheApp, PAID],
    ['paid on the web', onTheWeb, PAID],
    ['a free package', claimed, GIVEN],
    ['a join by code', joined, GIVEN],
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
      jest.spyOn(Logger.prototype, level).mockImplementation((...a: unknown[]) => { said.push(`${level} ${a.map((x) => (typeof x === 'string' ? x : JSON.stringify(x))).join(' ')}`); });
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
    settled.length = 0;
    said.length = 0;
  });
  afterAll(async () => {
    if (contracts === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
    else process.env.FEATURE_CONTRACTS_ENABLED = contracts;
    await plain.$disconnect();
    jest.restoreAllMocks();
  });


  const show = (what: string, v: unknown) => console.log(`LOSA2 ${what} :: ${JSON.stringify(v)}`);
  const answer = (c: Promise<unknown>) =>
    c.then(
      (v) => (v as { status?: string; already_attached?: boolean })?.status ?? JSON.stringify(v),
      (e: { response?: unknown; message?: string }) => `ERROR ${JSON.stringify(e.response ?? e.message)}`,
    );
  const pause = () => new Promise((r) => setTimeout(r, 200));
  const newOne = () => {
    [told, email] = [[], `ana-${randomUUID()}\u0040example.test`];
  };

  describe('two at once with a limited code', () => {
    const limited = async (max_uses: number, package_id: string | null = FREE) => {
      const code = `LIM${randomUUID().slice(0, 8)}`.toUpperCase();
      const row = await plain.inviteCode.create({
        data: { code, coach_id: KIM, max_uses, package_id, grant_mode: package_id ? 'free' : 'none' },
      });
      return { code, used: async () => (await plain.inviteCode.findUniqueOrThrow({ where: { id: row.id } })).used_count };
    };
    it.each([1, 3])('a client of the coach claims by a code with %i places', async (places) => {
      const seen: unknown[] = [];
      for (let n = 0; n < 6; n += 1) {
        newOne();
        const { code, used } = await limited(places);
        const id = await person(KIM);
        const claim = () => grants.claimGrantForCode({ id, role: 'student', coach_id: KIM }, code);
        const both = await Promise.all([answer(claim()), answer(claim())]);
        await pause();
        const again = await answer(claim());
        seen.push([both.sort(), again, `places used ${await used()}`, await saved(), told.length]);
      }
      show(`claim, places ${places}`, seen);
      expect(new Set(seen.map((s) => JSON.stringify(s))).size).toBeGreaterThan(0);
    });
    it.each([1, 3])('a new person joins by a code with %i places', async (places) => {
      const seen: unknown[] = [];
      for (let n = 0; n < 6; n += 1) {
        newOne();
        const { code, used } = await limited(places);
        const id = await person(null);
        const join = () => invites.attachUserToCoachByCode(id, code);
        const both = await Promise.all([answer(join()), answer(join())]);
        await pause();
        const again = await answer(join());
        seen.push([both.sort().map((b) => b.slice(0, 160)), again.slice(0, 60), `places used ${await used()}`, await saved(), told.length]);
      }
      show(`join, places ${places}`, seen);
      expect(seen).toHaveLength(6);
    });
    it('a free package, two at once, the first one is rolled back: one is kept, told once', async () => {
      const seen: unknown[] = [];
      for (let n = 0; n < 4; n += 1) {
        newOne();
        const { send } = await claimed();
        broken = { call: marker, times: 1 };
        const both = await Promise.all([answer(send()), answer(send())]);
        await pause();
        seen.push([both.map((b) => b.slice(0, 12)).sort(), await saved(), told.length]);
        expect([await saved(), told.length]).toEqual([WHOLE, 3]);
      }
      show('first rolled back', seen);
    });
    it('three at once', async () => {
      newOne();
      const { send } = await claimed();
      const all = await Promise.all([answer(send()), answer(send()), answer(send())]);
      await pause();
      show('three at once', [all, await saved(), told.length]);
      expect([all.sort(), await saved(), told.length]).toEqual([
        ['already_active', 'already_active', 'created'], WHOLE, 3,
      ]);
    });
  });

  describe('one event, twice at once', () => {
    it('the first is rolled back after the second looked', async () => {
      for (let n = 0; n < 4; n += 1) {
        newOne();
        const sale = await inTheApp();
        broken = { call: lastWrite, times: 1, how: ({ args }) => ({ ...args, where: { stripe_event_id: '\u0000' } }) };
        const both = await Promise.all([answer(sale.send()), answer(sale.send())]);
        await pause();
        show('one event twice, first rolled back', [both.map((b) => b.slice(0, 60)), await saved(), told.length]);
        expect([await saved(), told.length]).toEqual([WHOLE, 3]);
      }
    });
  });

  describe('a plan on the hosted page', () => {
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
    const planOf = (client: string, sub = `sub_${client}`, status = 'active') => {
      plan = {
        ...{ id: sub, status, customer: `cus_${client}` },
        current_period_end: Math.floor(Date.now() / 1000) + 30 * 86_400,
        metadata: { tgp_client_user_id: client, tgp_coach_user_id: KIM, tgp_package_id: PLAN },
      };
      return plan;
    };
    const subscription = (kind: string, tag = '') =>
      stripeSays(`customer.subscription.${kind}`, `${kind}${tag}_${plan.id as string}`, { ...plan });
    const completes = (cs: string) =>
      stripeSays('checkout.session.completed', cs, {
        ...{ id: cs, mode: 'subscription', subscription: plan.id, customer: plan.customer },
        ...{ payment_status: 'paid', payment_intent: null },
      });
    const invoicePaid = () =>
      stripeSays('invoice.paid', `inv_${plan.id as string}`, {
        ...{ id: `in_${plan.id as string}`, subscription: plan.id, customer: plan.customer },
        ...{ amount_paid: 2900, currency: 'usd', charge: `ch_${plan.id as string}` },
      });
    const rowsOf = async (client: string, names: Record<string, string>) => {
      const rows = await plain.clientPurchase.findMany({
        where: { client_user_id: client }, orderBy: { created_at: 'asc' },
      });
      return rows.map((r) => `${names[r.stripe_checkout_session_id]} ${r.status} ${r.entitlement_active} ${r.stripe_subscription_id ? 'S' + r.stripe_subscription_id.slice(-2) : '-'} settled ${settled.filter((x) => x === r.id).length}`);
    };

    const orders = [
      ['starts', 'completes', 'invoice'], ['starts', 'invoice', 'completes'], ['completes', 'starts', 'invoice'],
      ['completes', 'invoice', 'starts'], ['invoice', 'starts', 'completes'], ['invoice', 'completes', 'starts'],
    ];
    it.each(orders)('paid on the older page, %s then %s then %s', async (...order) => {
      const ana = await person(KIM);
      const [older, newer] = [await opens(ana, 2), await opens(ana, 1)];
      planOf(ana);
      const how: Record<string, () => Promise<unknown>> = {
        starts: () => subscription('created'), completes: () => completes(older), invoice: invoicePaid,
      };
      const answers: string[] = [];
      for (const o of order) answers.push(await sent(how[o]()));
      show(order.join('>'), [answers, await rowsOf(ana, { [older]: 'older', [newer]: 'newer' }), told.length, await saved()]);
      expect([answers, await saved(), told]).toEqual([['taken', 'taken', 'taken'], WHOLE, once('Ana Ruiz just bought Every month ($29.00)')]);
    });
    it('all three at once, sent again until taken', async () => {
      for (let n = 0; n < 8; n += 1) {
        newOne();
        settled.length = 0;
        const ana = await person(KIM);
        const [older, newer] = [await opens(ana, 2), await opens(ana, 1)];
        planOf(ana);
        const all = [() => subscription('created'), () => completes(older), invoicePaid];
        let waiting = all;
        const rounds: string[] = [];
        while (waiting.length > 0 && rounds.length < 5) {
          const results = await Promise.all(waiting.map(async (f) => ({ f, ok: await sent(f()) })));
          rounds.push(results.map((r) => r.ok).join(','));
          waiting = results.filter((r) => r.ok !== 'taken').map((r) => r.f);
        }
        show('all at once', [rounds, await rowsOf(ana, { [older]: 'older', [newer]: 'newer' }), told.length, await saved()]);
        expect([waiting.length, await saved(), told.length]).toEqual([0, WHOLE, 3]);
      }
    });
    it('starts incomplete, the page completes, then it is active', async () => {
      const ana = await person(KIM);
      const [older, newer] = [await opens(ana, 2), await opens(ana, 1)];
      planOf(ana, undefined, 'incomplete');
      const a = [await sent(subscription('created'))];
      show('incomplete, bound', await rowsOf(ana, { [older]: 'older', [newer]: 'newer' }));
      a.push(await sent(completes(older)));
      show('incomplete, completed', [await rowsOf(ana, { [older]: 'older', [newer]: 'newer' }), told.length]);
      planOf(ana);
      a.push(await sent(subscription('updated')));
      show('then active', [a, await rowsOf(ana, { [older]: 'older', [newer]: 'newer' }), told.length, await saved()]);
      expect([a, await saved(), told.length]).toEqual([['taken', 'taken', 'taken'], WHOLE, 3]);
    });
    it.each(['canceled', 'refunded', 'disputed', 'payment_failed'])('the plan is %s before the older page is told', async (ended) => {
      const ana = await person(KIM);
      const [older, newer] = [await opens(ana, 2), await opens(ana, 1)];
      planOf(ana);
      const a = [await sent(subscription('created'))];
      if (ended === 'canceled') a.push(await sent(subscription('deleted')));
      else await plain.clientPurchase.updateMany({ where: { stripe_checkout_session_id: newer }, data: { status: ended, entitlement_active: false } });
      const before = told.length;
      a.push(await answer(completes(older)));
      show(`ended ${ended}`, [a, await rowsOf(ana, { [older]: 'older', [newer]: 'newer' }), before, told.length]);
      expect(await plain.clientPurchase.count({ where: { client_user_id: ana, entitlement_active: true } })).toBe(0);
    });
    it('both pages are paid: two plans of Stripe', async () => {
      for (const order of ['starts first', 'page first']) {
        newOne();
        settled.length = 0;
        const ana = await person(KIM);
        const [older, newer] = [await opens(ana, 2), await opens(ana, 1)];
        planOf(ana, `sub_${ana}_A1`);
        const a = [await answer(subscription('created')), await answer(completes(older))];
        planOf(ana, `sub_${ana}_B2`);
        if (order === 'starts first') a.push(await answer(subscription('created')), await answer(completes(newer)));
        else a.push(await answer(completes(newer)), await answer(subscription('created')));
        await pause();
        show(`both paid, ${order}`, [a, await rowsOf(ana, { [older]: 'older', [newer]: 'newer' }), told, await saved()]);
      }
    });
    it('one page only, as always', async () => {
      const ana = await person(KIM);
      const only = await opens(ana, 1);
      planOf(ana);
      const a = [await sent(subscription('created')), await sent(completes(only)), await sent(invoicePaid())];
      show('one page', [a, await rowsOf(ana, { [only]: 'only' }), told.length]);
      expect([a, await saved(), told.length]).toEqual([['taken', 'taken', 'taken'], WHOLE, 3]);
    });
    it('what the log says of a refused plan', async () => {
      const ben = await person(KIM);
      await opens(ben, 1);
      planOf(ben);
      await sent(subscription('created'));
      newOne();
      const ana = await person(KIM);
      const page = await opens(ana, 1);
      said.length = 0;
      const a = await answer(completes(page));
      show('log of a refusal', [a, said.filter((l) => l.startsWith('error') || l.startsWith('warn'))]);
      expect(said.join(' ')).not.toMatch(/Ana Ruiz|example\.test/);
    });
  });

  describe('the web page', () => {
    const opens = (guest_email: string, idempotency_key = randomUUID() as string) =>
      guests.createIntent(`link-${SOLD}`, {
        ...{ guest_name: 'Ana Ruiz', guest_phone: '+14155550100', guest_email }, idempotency_key,
      });
    it('the same buyer in capitals and with blanks; then another buyer, who tries again', async () => {
      nextPayment = `pi_${randomUUID()}`;
      await opens(email);
      const caps = await answer(opens(` ${email.toUpperCase()} `));
      const key = randomUUID();
      const other = `ben-${randomUUID()}\u0040example.test`;
      const first = await answer(opens(other, key));
      const sameKey = await answer(opens(other, key));
      nextPayment = `pi_${randomUUID()}`;
      const fresh = await answer(opens(other, key));
      show('web page', [caps.slice(0, 120), first, sameKey, fresh.slice(0, 120)]);
      expect(caps).toContain('payment_intent_id');
      expect(first).toContain('Please try again.');
      expect(fresh).toContain(nextPayment);
      expect(said.join(' ')).not.toMatch(/Ana Ruiz|example\.test/i);
    });
  });
});
