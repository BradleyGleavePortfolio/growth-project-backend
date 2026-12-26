jest.mock('../../src/packages/purchase-fanout.service', () =>
  jest.requireActual('../../src/packages/purchase-fanout.break-m-main'),
);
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

(DB_URL ? describe : describe.skip)('SALE-ALERT-BE: a name never costs a purchase', () => {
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
  const audit = { write: quiet, list: async () => [] };
  const stripe = {
    retrieveCharge: async (id: string) => ({ id, receipt_url: null }),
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
    ],
  ]);
  const guests: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[prisma, stripe, { getClient: () => ({ auth: { admin } }) }, { get: () => undefined }],
    ...[{ createNotification: quiet }, {}, {}, undefined, undefined, fanout],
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
  });
  afterAll(async () => {
    if (contracts === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
    else process.env.FEATURE_CONTRACTS_ENABLED = contracts;
    await plain.$disconnect();
    jest.restoreAllMocks();
  });

  describe.each(ways)('%s', (_way, start, [name, price]) => {
    /** Of two first claims of a free package at once, one can be answered with an error, as on main. */
    const twoAnswers = start === claimed ? expect.stringContaining('taken') : 'taken, taken';

    it('pin: both names can be read: one purchase, one alert, the words as ever', async () => {
      const sale = await start();
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(`Ana Ruiz just bought ${name}${price}`));
    });

    it("the buyer's name can not be read: the purchase stands, the alert says A new client", async () => {
      const sale = await start();
      broken = { call: buyerName, times: Infinity };
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(`A new client just bought ${name}${price}`));
      expect(refused).toEqual(['User.findUnique']);
    });

    it("the package's name can not be read: the purchase stands, the alert says your package", async () => {
      const sale = await start();
      broken = { call: packageName, times: Infinity };
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(`Ana Ruiz just bought your package${price}`));
      expect(refused).toEqual(['CoachPackage.findUnique']);
    });

    it('no name can be read and the same comes twice: one purchase, one alert', async () => {
      const sale = await start();
      broken = { call: both, times: Infinity };
      expect(await sent(sale.send())).toBe('taken');
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(`A new client just bought your package${price}`));
    });

    it('no name can be read and two come at once: one purchase, one alert', async () => {
      const sale = await start();
      broken = { call: both, times: Infinity };
      expect(await sent(sale.send(), sale.send())).toEqual(twoAnswers);
      expect(await saved()).toBe(WHOLE);
      expect(told).toEqual(once(`A new client just bought your package${price}`));
    });

    it('pin: two at once, then the same once more: one purchase, one alert', async () => {
      const sale = await start();
      expect(await sent(sale.send(), sale.send())).toEqual(twoAnswers);
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(told).toEqual(once(`Ana Ruiz just bought ${name}${price}`));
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
        expect(told).toEqual(once(`Ana Ruiz just bought ${name}${price}`));
        expect(refused).toHaveLength(1);
      },
    );
  });

  it.each([1, 2, 3, 4, 5, 6])(
    'probe %s: two first claims at once, both names can be read',
    async () => {
      const sale = await claimed();
      const why = (e: Error & { code?: string; meta?: unknown }) =>
        `refused ${e.name} ${e.code} ${JSON.stringify(e.meta)} ${e.message.slice(-160)}`;
      const answers = await Promise.all(
        [sale.send(), sale.send()].map((c) => c.then((o) => JSON.stringify(o), why)),
      );
      await new Promise((r) => setTimeout(r, 200));
      expect([answers, await saved(), told]).toBe('show');
    },
  );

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
});
