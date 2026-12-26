// @ts-nocheck
/**
 * SALE-ALERT-BE: a purchase is kept whole when a name can not be read. Coach Kim sells "Strong start"
 * for $49 and gives "First week" for free; each has one piece, due in three days. Ana (made up) gets a
 * package by each of the four ways: paid in the app, paid on the web, a free package claimed, a join by
 * code. The real webhook dispatcher, web checkout, grant, join and fan-out run on the superuser
 * connection, as the API does; Stripe and the login service are doubles.
 * `broken` picks database calls that Postgres itself refuses (a zero byte in a text), so what stands
 * around such a call meets what a true database error does to a transaction.
 * `saved` is what truly stands in the database afterwards, `heard` is what Kim was sent.
 * "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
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
import { TrialUsageService } from '../../src/packages/trials/trial-usage.service';
import { COACH_SHARING_NOTICE_VERSION } from '../../src/consent/coach-sharing-notice';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('sale-alert-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Row = Record<string, unknown>;
type Call = {
  model?: string;
  operation: string;
  args: { where?: Row; select?: Row; data?: unknown };
};
/** One purchase: `send` is the event, the claim or the join; `again` is how it comes a second time. */
type Sale = { send: () => Promise<unknown>; again: () => Promise<unknown> };

(DB_URL ? describe : describe.skip)('LO attack: the way to the end', () => {
  const run = randomUUID().slice(0, 8);
  const [KIM, SOLD, FREE] = ['kim', 'sold', 'free'].map((t) => `${t}-${run}`);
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

  let broken: { call: (c: Call) => boolean; times: number } | null = null;
  const refused: string[] = [];
  let veiled = false;
  let slow = 0;
  let twin = false;
  /** The same call with a text no Postgres takes: the error comes from the database, inside its transaction. */
  const spoiled = ({ args }: Call) =>
    args.where
      ? { ...args, where: lastWriteWhere(args.where) }
      : { ...args, data: [args.data].flat().map((d) => ({ ...(d as Row), content_id: '\u0000' })) };

  const lastWriteWhere = (w: Row) =>
    'stripe_event_id' in w
      ? { stripe_event_id: '\u0000' }
      : 'ClientCoachConsent_client_coach_scope_key' in w
        ? {
            ClientCoachConsent_client_coach_scope_key: {
              ...(w.ClientCoachConsent_client_coach_scope_key as Row),
              client_id: '\u0000',
            },
          }
        : { id: '\u0000' };

  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const plain = new PrismaService({ datasources: { db: { url } } });
  const prisma = plain.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const call = { model, operation, args } as Call;
          if (veiled && both(call)) {
            return plain.$transaction(async (t) => {
              await t.$executeRawUnsafe('SET LOCAL ROLE authenticated');
              return (t as never as Record<string, Record<string, (a: unknown) => unknown>>)[
                model === 'User' ? 'user' : 'coachPackage'
              ].findUnique(args);
            });
          }
          if (slow && both(call)) await new Promise((r) => setTimeout(r, slow));
          if (twin && pieces(call)) {
            twin = false;
            const d = args as { data: Row[] };
            return query({ data: [...d.data, ...d.data] } as never);
          }
          if (!broken || broken.times === 0 || !broken.call(call)) return query(args);
          broken.times -= 1;
          refused.push(`${model}.${operation}`);
          return query(spoiled(call) as typeof args);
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
  const audit = { write: quiet, writeTx: quiet, list: async () => [] };
  const subs = new Map<string, Row>();
  const stripe = {
    retrieveCharge: async (id: string) => ({ id, receipt_url: null }),
    retrieveSubscription: async (id: string) => ({ ...subs.get(id), id }),
    retrieveSubscriptionForCheckout: async (id: string) => ({ ...subs.get(id), id }),
    retrieveSetupIntent: async (id: string) => ({ id, status: 'succeeded', payment_method: 'pm_x' }),
    setSubscriptionDefaultPaymentMethod: quiet,
    retrievePaymentIntent: async (id: string) => ({ id, latest_charge: `ch_${id}` }),
  };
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
      undefined,
      undefined,
      undefined,
      Reflect.construct(TrialUsageService, [prisma]),
    ],
  ]);
  const guests: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[prisma, stripe, { getClient: () => ({ auth: { admin } }) }, { get: () => undefined }],
    ...[{ createNotification: quiet }, {}, {}, undefined, undefined, fanout, undefined],
    Reflect.construct(TrialUsageService, [prisma]),
  ]);
  Reflect.set(guests, 'sendWelcomeEmail', quiet);
  const billing: BillingService = Reflect.construct(BillingService, [
    ...[prisma, { capture: quiet, identify: quiet }, audit, undefined, handler, undefined, guests],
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
  const paid = (pi: string, metadata: Row, event = pi) =>
    billing.handleEvent({
      id: `evt_${event}`,
      type: 'payment_intent.succeeded',
      data: { object: { id: pi, metadata, latest_charge: `ch_${pi}` } },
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
    ] as const) {
      const published_at = new Date('2026-09-01');
      await plain.coachPackage.create({
        data: { id, coach_id: KIM, name, amount_cents, published_at },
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
      data: { coach_user_id: KIM, stripe_account_id: `acct_${run}`, charges_enabled: true },
    });
  });
  beforeEach(() => {
    [broken, told, email] = [null, [], `ana-${randomUUID()}\u0040example.test`];
    refused.length = 0;
    [veiled, slow, twin] = [false, 0, false];
  });
  afterAll(async () => {
    if (contracts === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
    else process.env.FEATURE_CONTRACTS_ENABLED = contracts;
    await plain.$disconnect();
    jest.restoreAllMocks();
  });

  const event = (type: string, object: Row, id = randomUUID()) =>
    billing.handleEvent({ id: `evt_${id}`, type, data: { object } });
  const lastWrite = (c: Call) => c.model === 'StripeProcessedEvent' && c.operation === 'updateMany';
  const NONAME = once('A new client just bought your package ($49.00)');
  const NAMED = once('Ana Ruiz just bought Strong start ($49.00)');
  const obs = (what: string, x: unknown) =>
    process.stdout.write(`LOOBS ${what}: ${JSON.stringify(x)}\n`);

  /** A plan bought in the app: its row waits, Stripe's subscription is `state`. */
  const plan = async (state: Row, more: Row = {}) => {
    const sub = `sub_${randomUUID()}`;
    const who = await person(KIM);
    const now = Math.floor(Date.now() / 1000);
    subs.set(sub, {
      object: 'subscription',
      customer: `cus_${sub}`,
      current_period_end: now + 2_592_000,
      default_payment_method: 'pm_x',
      cancel_at_period_end: false,
      metadata: {},
      ...state,
    });
    await plain.clientPurchase.create({
      data: {
        ...{ client_user_id: who, coach_user_id: KIM, package_id: SOLD, amount_cents: 4900 },
        ...{ status: 'pending', idempotency_key: sub, billing_type: 'recurring' },
        ...{ stripe_subscription_id: sub, stripe_checkout_session_id: sub },
        ...more,
      },
    });
    return {
      moved: () => event('customer.subscription.updated', { ...subs.get(sub), id: sub }),
      paid: () => event('invoice.paid', { id: `in_${sub}`, subscription: sub, amount_paid: 4900 }),
      sub,
    };
  };

  it('LO1 app: the last write of the event fails after the alert was staged: refused, nothing kept or told; then whole, once', async () => {
    const sale = await inTheApp();
    broken = { call: lastWrite, times: 1 };
    // a zero byte in the id of a where makes Postgres refuse it
    const first = await sent(sale.send());
    obs('LO1 refused calls', refused);
    expect([first, await saved(), told]).toEqual([
      ...['refused', 'with Kim, purchases 0, pieces 0, alerts claimed 0', []],
    ]);
    expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
    expect(told).toEqual(NAMED);
    expect([await sent(sale.send()), await saved(), told.length]).toEqual(['taken', WHOLE, 3]);
  });

  it('LO2 join with sharing: the last write of the join fails after the package was given: refused, nothing kept or told; then whole, once', async () => {
    const id = await person(null);
    const join = () =>
      invites.attachUserToCoachByCode(id, LINK, {
        coachSharingNotice: COACH_SHARING_NOTICE_VERSION,
      });
    broken = {
      call: (c) => c.model === 'ClientCoachConsent' && c.operation === 'findUnique',
      times: 1,
    };
    const first = await sent(join());
    obs('LO2 refused calls', refused);
    expect([first, await saved(), told]).toEqual([
      ...['refused', 'without a coach, purchases 0, pieces 0, alerts claimed 0', []],
    ]);
    expect([await sent(join()), await saved()]).toEqual(['taken', WHOLE]);
    expect(told).toEqual(once('Ana Ruiz just bought First week'));
    expect(await plain.clientCoachConsent.count({ where: { client_id: id } })).toBe(4);
    expect([await sent(join()), await saved(), told.length]).toEqual(['taken', WHOLE, 3]);
  });

  it('LO3 hosted checkout, no name can be read, two deliveries at once, then once more: one purchase, one alert', async () => {
    const cs = `cs_${randomUUID()}`;
    await plain.clientPurchase.create({
      data: {
        ...{ client_user_id: await person(KIM), coach_user_id: KIM, package_id: SOLD },
        ...{ amount_cents: 4900, status: 'pending', idempotency_key: cs },
        ...{ stripe_checkout_session_id: cs },
      },
    });
    const done = (id: string) =>
      event(
        'checkout.session.completed',
        { id: cs, payment_intent: `pi_${cs}`, mode: 'payment', payment_status: 'paid' },
        id,
      );
    broken = { call: both, times: Infinity };
    expect(await sent(done(`${cs}a`), done(`${cs}b`))).toBe('taken, taken');
    expect([await sent(done(`${cs}a`)), await saved()]).toEqual(['taken', WHOLE]);
    expect(told).toEqual(NONAME);
  });

  it('LO4 a plan: subscription and invoice at once, no name can be read: one purchase, one alert', async () => {
    const p = await plan({ status: 'active' });
    broken = { call: both, times: Infinity };
    const first = await sent(p.moved(), p.paid());
    obs('LO4 at once', first);
    // Stripe sends a refused one again
    expect(await sent(p.moved())).toBe('taken');
    expect([await sent(p.paid()), await saved()]).toEqual(['taken', WHOLE]);
    expect(told).toEqual(NONAME);
  });

  it('LO5 a plan: the alert can not be claimed: refused, nothing kept; the next one is whole, once', async () => {
    const p = await plan({ status: 'active' });
    broken = { call: marker, times: 1 };
    expect([await sent(p.paid()), await saved(), told]).toEqual([
      ...['refused', 'with Kim, purchases 0, pieces 0, alerts claimed 0', []],
    ]);
    expect([await sent(p.paid()), await saved()]).toEqual(['taken', WHOLE]);
    expect(await sent(p.moved())).toBe('taken');
    expect(told).toEqual(NAMED);
  });

  it('LO6 a trial in the app, no name can be read: it stands, one alert; the first paid invoice tells nothing more', async () => {
    const now = Math.floor(Date.now() / 1000);
    const p = await plan(
      { status: 'trialing', trial_start: now, trial_end: now + 604_800 },
      { trial_days: 7 },
    );
    broken = { call: both, times: Infinity };
    expect([await sent(p.moved()), await saved()]).toEqual(['taken', WHOLE]);
    expect(told).toEqual(NONAME);
    broken = null;
    subs.set(p.sub, { ...subs.get(p.sub), status: 'active' });
    expect([await sent(p.paid()), await saved(), told.length]).toEqual(['taken', WHOLE, 3]);
  });

  it('LO7 a trial on the web, no name can be read: it stands, one alert; a failure inside is taken again by the worker', async () => {
    for (const fails of [false, true]) {
      email = `ana-${randomUUID()}\u0040example.test`;
      [told, broken] = [[], null];
      const si = `seti_${randomUUID()}`;
      const sub = `sub_${si}`;
      const now = Math.floor(Date.now() / 1000);
      subs.set(sub, { status: 'trialing', trial_end: now + 604_800, customer: `cus_${si}` });
      await plain.guestCheckout.create({
        data: {
          ...{ idempotency_key: si, stripe_payment_intent_id: si, stripe_customer_id: `cus_${si}` },
          ...{ guest_email: email, guest_name: 'Ana Ruiz', package_id: SOLD, status: 'pending' },
          stripe_subscription_id: sub,
          expires_at: new Date(Date.now() + 3_600_000),
        },
      });
      broken = fails ? { call: marker, times: 1 } : { call: both, times: Infinity };
      expect(await sent(event('setup_intent.succeeded', { id: si }))).toBe('taken');
      if (fails) {
        expect([await saved(), told]).toEqual([
          ...['without a coach, purchases 0, pieces 0, alerts claimed 0', []],
        ]);
        await plain.guestCheckout.updateMany({
          where: { stripe_payment_intent_id: si },
          data: { last_retry_at: null, created_at: new Date(Date.now() - 300_000) },
        });
        await sent(worker.run());
      }
      expect(await saved()).toBe(WHOLE);
      expect(told).toEqual(fails ? NAMED : NONAME);
    }
  });

  it('LO8 a free package that waited for the agreement, no name can be read: it stands, one alert', async () => {
    const id = await person(KIM);
    await plain.clientPurchase.create({
      data: {
        ...{ client_user_id: id, coach_user_id: KIM, package_id: FREE, amount_cents: 0 },
        ...{ status: 'pending_consent', entitlement_active: false, source: 'invite_grant:free' },
        ...{ idempotency_key: `grant:${FREE}:${id}`, stripe_checkout_session_id: `grant_${id}` },
      },
    });
    broken = { call: both, times: Infinity };
    await sent(grants.activatePendingGrants(id, KIM));
    await sent(grants.activatePendingGrants(id, KIM));
    expect(await saved()).toBe(WHOLE);
    expect(told).toEqual(once('A new client just bought your package'));
  });

  it('LO9 row security hides both names from the reader: the purchase stands, the fallback words, once', async () => {
    const where = async (db: { $queryRawUnsafe: (q: string) => Promise<unknown> }) =>
      db.$queryRawUnsafe(
        `select current_user::text as who, row_security_active('"User"') as u, row_security_active('"CoachPackage"') as p`,
      );
    const inside = await plain.$transaction((t) => where(t as never));
    const after = await where(plain as never);
    obs('LO9 reader inside', inside);
    obs('LO9 reader after', after);
    expect(after).toEqual(inside);
    const sale = await inTheApp();
    veiled = true;
    expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
    obs('LO9 told', told);
    expect(told).toEqual(NONAME);
  });

  it('LO10 slow names do not hold up the answer, and the alert comes once', async () => {
    const sale = await inTheApp();
    slow = 700;
    const t0 = Date.now();
    await sale.send();
    const answered = Date.now() - t0;
    expect([answered < 700, told]).toEqual([true, []]);
    await new Promise((r) => setTimeout(r, 1900));
    expect(told).toEqual(NAMED);
    expect(await saved()).toBe(WHOLE);
  });

  it('LO11 a unique key is hit inside the save: Stripe must hear of it', async () => {
    const sale = await inTheApp();
    twin = true;
    const how = await sale.send().then(
      (x) => x,
      (e: { code?: string }) => `refused ${e?.code}`,
    );
    await new Promise((r) => setTimeout(r, 200));
    obs('LO11 answer', how);
    obs('LO11 saved', await saved());
    obs('LO11 told', told);
    expect(how).toEqual(expect.stringContaining('refused'));
  });

  it('LO12 a name of blanks only is no name: the address stands in', async () => {
    const sale = await inTheApp();
    await plain.user.updateMany({ where: { email }, data: { name: '   ' } });
    expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
    expect(told).toEqual(once(`${email} just bought Strong start ($49.00)`));
  });
});
