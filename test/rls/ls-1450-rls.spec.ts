import { randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { BillingService } from '../../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { MediaAssetResolver } from '../../src/packages/asset-resolvers/media-asset.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { COACH_SHARING_NOTICE_VERSION } from '../../src/consent/coach-sharing-notice';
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

(DB_URL ? describe : describe.skip)('LS 1450: attack on the sale', () => {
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
    'stripe_event_id' in (args.where ?? {})
      ? { ...args, where: { stripe_event_id: '\u0000' } }
      : (args as { create?: Row }).create
        ? { ...args, create: { ...(args as { create: Row }).create, scope: '\u0000' } }
    : args.where
      ? { ...args, where: { id: '\u0000' } }
      : { ...args, data: [args.data].flat().map((d) => ({ ...(d as Row), content_id: '\u0000' })) };

  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const plain = new PrismaService({ datasources: { db: { url } } });
  /** Runs once, right after / before the first matching call. */
  let after: { call: (c: Call) => boolean; run: () => Promise<unknown> } | null = null;
  let before: { call: (c: Call) => boolean; run: () => Promise<unknown> } | null = null;
  let bound = false;
  const prisma = plain.$extends({
    query: {
      $allModels: {
        async $allOperations({ model, operation, args, query }) {
          const call = { model, operation, args } as Call;
          if (before && before.call(call)) {
            const { run: go } = before;
            before = null;
            await go();
          }
          if (after && after.call(call)) {
            const { run: go } = after;
            after = null;
            const out = await query(args);
            await go();
            return out;
          }
          if (bound && both(call)) {
            refused.push(`${model}.${operation}`);
            return plain.$transaction(async (t) => {
              await t.$executeRawUnsafe('SET LOCAL ROLE ls_bound');
              const own = t as unknown as Record<string, { findUnique: (a: unknown) => Promise<unknown> }>;
              return own[model === 'User' ? 'user' : 'coachPackage'].findUnique(args);
            }) as ReturnType<typeof query>;
          }
          if (!broken || broken.times === 0 || !broken.call(call)) return query(args);
          broken.times -= 1;
          refused.push(`${model}.${operation}`);
          return query(spoiled(call) as typeof args);
        },
      },
    },
  });

  let rings: string[] = [];
  const lines: string[] = [];
  const notifications: NotificationsService = Reflect.construct(NotificationsService, [
    ...[plain, undefined, undefined],
    {
      enqueue: async (n: { userId: string; title: string; body: string }) => {
        rings.push(`${n.userId === KIM ? 'Kim' : n.userId} ${n.title}: ${n.body}`);
        return { status: 'queued' };
      },
    },
  ]);
  /** What Kim truly holds: the rows in the app and the number of rings. */
  const heard = async () => {
    const rows = await plain.notification.findMany({
      where: { user_id: KIM, kind: 'coach_new_purchase', channel: 'inapp' },
      select: { body: true },
    });
    return [...rows.map((x) => x.body).sort(), `rings ${rings.length}`];
  };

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
  const asPrisma = prisma as unknown as PrismaService;
  const fanout: PurchaseFanoutService = Reflect.construct(PurchaseFanoutService, [
    ...[new AssignableAssetResolverRegistry([new MediaAssetResolver(asPrisma, new ResolverSubCoachScope(new SubCoachScopeService(asPrisma)))]), undefined, notifications, prisma],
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
  const once = (...words: string[]) => [...words, `rings ${words.length}`];
  /** Ends the connection of every transaction that stands open, as a lost database does. */
  const cut = () =>
    plain.$queryRawUnsafe(
      `SELECT count(pg_terminate_backend(pid)) FROM pg_stat_activity WHERE datname = current_database() AND pid <> pg_backend_pid() AND state = 'idle in transaction'`,
    );
  /** The same again, as Stripe, the worker or the person does, until it is taken. */
  const until = async (go: () => Promise<unknown>) => {
    for (let i = 0; i < 4; i += 1) if ((await sent(go())) === 'taken') return i + 1;
    return 'never';
  };
  const buy = async (id: string, package_id: string) => {
    const pi = `pi_${randomUUID()}`;
    await plain.clientPurchase.create({
      data: {
        ...{ client_user_id: id, coach_user_id: KIM, package_id, amount_cents: 1900 },
        ...{ status: 'pending', idempotency_key: pi, stripe_payment_intent_id: pi },
        stripe_checkout_session_id: pi,
      },
    });
    return pi;
  };
  const holds = async (id: string) => {
    const rows = await plain.clientPurchase.findMany({
      where: { client_user_id: id, entitlement_active: true },
      select: { id: true, package: { select: { name: true } } },
    });
    const purchase_id = { in: rows.map((p) => p.id) };
    const claims = await plain.dripResolverMarker.count({
      where: { purpose: 'coach_new_purchase', purchase_id },
    });
    const fired = await plain.scheduledDrop.count({
      where: { client_purchase: { client_user_id: id }, status: 'fired' },
    });
    const files = await plain.clientAssetGrant.count({ where: { client_id: id } });
    return `${rows.map((p) => p.package.name).sort().join(' + ')}; claims ${claims}, fired ${fired}, files ${files}`;
  };

  const contracts = process.env.FEATURE_CONTRACTS_ENABLED;
  beforeAll(async () => {
    process.env.FEATURE_CONTRACTS_ENABLED = 'false';
    for (const level of ['error', 'warn', 'log'] as const) {
      jest
        .spyOn(Logger.prototype, level)
        .mockImplementation((...a: unknown[]) => void lines.push(JSON.stringify(a)));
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
    await plain.coachMediaAsset.create({
      data: {
        ...{ id: `pdf-${run}`, coach_id: KIM, kind: 'pdf', title: 'Guide', status: 'ready' },
        ...{ provider: 'supabase', storage_key: `${KIM}/guide.pdf` },
      },
    });
    for (const [id, name] of [
      [`twin-a-${run}`, 'Twin A'],
      [`twin-b-${run}`, 'Twin B'],
    ]) {
      await plain.coachPackage.create({
        data: { id, coach_id: KIM, name, amount_cents: 1900, published_at: new Date('2026-09-01') },
      });
      await plain.coachPackageContent.create({
        data: {
          ...{ package_id: id, asset_type: 'pdf', asset_id: `pdf-${run}`, display_title: 'Guide' },
          ...{ cadence_kind: 'immediate', cadence_payload: {} },
        },
      });
    }
    await plain.$executeRawUnsafe(
      `DO $$ BEGIN IF NOT EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'ls_bound') THEN CREATE ROLE ls_bound NOLOGIN NOINHERIT NOBYPASSRLS; END IF; END $$`,
    );
    await plain.$executeRawUnsafe('GRANT USAGE ON SCHEMA public TO ls_bound');
    await plain.$executeRawUnsafe('GRANT SELECT ON "User", "CoachPackage" TO ls_bound');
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
  beforeEach(async () => {
    [after, before, bound] = [null, null, false];
    await plain.notification.deleteMany({ where: { user_id: KIM } });
    [broken, rings, email] = [null, [], `ana-${randomUUID()}\u0040example.test`];
    refused.length = 0;
  });
  afterAll(async () => {
    if (contracts === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
    else process.env.FEATURE_CONTRACTS_ENABLED = contracts;
    await plain.$disconnect();
    jest.restoreAllMocks();
  });


  it('the service gets its own connection by the wiring', () => {
    const types = Reflect.getMetadata('design:paramtypes', PurchaseFanoutService) as unknown[];
    expect(types[3]).toBe(PrismaService);
  });

  it.each([false, true])('two packages of one buyer at once (names unreadable: %s): two purchases, two alerts', async (dark) => {
    const id = await person(KIM);
    const [a, b] = [await buy(id, `twin-a-${run}`), await buy(id, `twin-b-${run}`)];
    if (dark) broken = { call: both, times: Infinity };
    const answers = await sent(paid(a, {}), paid(b, {}));
    if (answers !== 'taken, taken') console.log(`LS twins ${dark}: ${answers}`);
    await until(() => paid(a, {}));
    await until(() => paid(b, {}));
    expect(await holds(id)).toBe('Twin A + Twin B; claims 2, fired 2, files 1');
    expect(await heard()).toEqual(
      once(
        ...(dark
          ? ['A new client just bought your package ($19.00)', 'A new client just bought your package ($19.00)']
          : ['Ana Ruiz just bought Twin A ($19.00)', 'Ana Ruiz just bought Twin B ($19.00)']),
      ),
    );
  });

  it('a paid package and a free claim of one buyer at once', async () => {
    const id = await person(KIM);
    const a = await buy(id, `twin-a-${run}`);
    const claim = () => grants.claimFreePackage({ id, role: 'student', coach_id: KIM }, FREE);
    expect(await sent(paid(a, {}), claim())).toBe('taken, taken');
    expect(await holds(id)).toBe('First week + Twin A; claims 2, fired 1, files 1');
    expect(await heard()).toEqual(
      once('Ana Ruiz just bought First week', 'Ana Ruiz just bought Twin A ($19.00)'),
    );
  });

  it.each([false, true])('six deliveries of two events of one payment at once (names unreadable: %s)', async (dark) => {
    const sale = await inTheApp();
    if (dark) broken = { call: both, times: Infinity };
    await sent(...[1, 2, 3].flatMap(() => [sale.send(), sale.other()]));
    await until(sale.send);
    await until(sale.other);
    expect(await saved()).toBe(WHOLE);
    expect(await heard()).toEqual(
      once(dark ? 'A new client just bought your package ($49.00)' : 'Ana Ruiz just bought Strong start ($49.00)'),
    );
  });

  describe.each(ways)('%s', (_way, start, [name, price]) => {
    it('the connection is lost after the alert is claimed, before the commit: nothing kept, nothing told, then whole and once', async () => {
      const sale = await start();
      after = { call: marker, run: cut };
      const answer = await sent(sale.send());
      expect(answer).toBe(start === onTheWeb ? 'taken' : 'refused');
      expect(await saved()).toContain('purchases 0, pieces 0, alerts claimed 0');
      expect(await heard()).toEqual(['rings 0']);
      const tries = await until(sale.again);
      if (tries !== 1) console.log(`LS cut ${_way}: tries ${tries}`);
      expect(await saved()).toBe(WHOLE);
      expect(await heard()).toEqual(once(`Ana Ruiz just bought ${name}${price}`));
    });

    it('under row security the names are not there to read: the purchase stands, one alert', async () => {
      const sale = await start();
      bound = true;
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(await heard()).toEqual(once(`A new client just bought your package${price}`));
      expect(refused).toEqual(['User.findUnique', 'CoachPackage.findUnique']);
    });

    it('the account is wiped between the commit and the alert: the purchase stands, one alert, no old name', async () => {
      const sale = await start();
      before = {
        call: buyerName,
        run: async () => {
          const who = await plain.user.findFirstOrThrow({ where: { email } });
          await plain.user.update({
            where: { id: who.id },
            data: { name: 'Deleted user', deleted_at: new Date() },
          });
        },
      };
      expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
      expect(await heard()).toEqual(once(`Deleted user just bought ${name}${price}`));
    });

    it('pin: the process ends between the commit and the alert: the purchase stands, nobody is told, also not later', async () => {
      const sale = await start();
      const flush = jest.spyOn(fanout, 'flushAlerts').mockImplementationOnce(() => undefined);
      await sent(sale.send());
      flush.mockRestore();
      Reflect.get(fanout, 'pendingCoachNewPurchaseAlerts').clear();
      await sent(sale.again());
      expect([await saved(), await heard()]).toEqual([WHOLE, ['rings 0']]);
    });
  });

  it('the last write of the payment event fails after the alert is claimed: nothing kept, then whole and once', async () => {
    const sale = await inTheApp();
    broken = {
      call: (c) => c.model === 'StripeProcessedEvent' && c.operation === 'updateMany',
      times: 1,
    };
    expect(await sent(sale.send())).toBe('refused');
    expect([await saved(), await heard()]).toEqual([
      'with Kim, purchases 0, pieces 0, alerts claimed 0',
      ['rings 0'],
    ]);
    expect([await sent(sale.again()), await saved()]).toEqual(['taken', WHOLE]);
    expect(await heard()).toEqual(once('Ana Ruiz just bought Strong start ($49.00)'));
    expect(refused).toEqual(['StripeProcessedEvent.updateMany']);
  });

  it('a join that shares: the sharing fails after the alert is claimed: nothing kept, then whole and once', async () => {
    const id = await person(null);
    const go = () =>
      invites.attachUserToCoachByCode(id, LINK, { coachSharingNotice: COACH_SHARING_NOTICE_VERSION });
    broken = { call: (c) => c.model === 'ClientCoachConsent' && c.operation === 'upsert', times: 1 };
    expect(await sent(go())).toBe('refused');
    expect([await saved(), await heard()]).toEqual([
      'without a coach, purchases 0, pieces 0, alerts claimed 0',
      ['rings 0'],
    ]);
    expect(refused).toEqual(['ClientCoachConsent.upsert']);
    expect([await sent(go()), await saved()]).toEqual(['taken', WHOLE]);
    expect(await heard()).toEqual(once('Ana Ruiz just bought First week'));
  });

  it.each([false, true])('a grant that waited for the agreement, activated (names unreadable: %s)', async (dark) => {
    const id = await person(KIM);
    const key = `pending-${randomUUID()}`;
    await grants.grant({
      ...{ clientUserId: id, coachUserId: KIM, packageId: FREE, source: 'invite_grant:free' as never },
      ...{ metadata: {}, active: false },
    });
    expect([await saved(), await heard(), key.length > 0]).toEqual([
      'with Kim, purchases 0, pieces 0, alerts claimed 0',
      ['rings 0'],
      true,
    ]);
    if (dark) broken = { call: both, times: Infinity };
    await sent(grants.activatePendingGrants(id, KIM), grants.activatePendingGrants(id, KIM));
    expect(await saved()).toBe(WHOLE);
    expect(await heard()).toEqual(
      once(dark ? 'A new client just bought your package' : 'Ana Ruiz just bought First week'),
    );
  });

  it.each([false, true])('a client of Kim types the code again and gets the package (names unreadable: %s)', async (dark) => {
    const id = await person(KIM);
    if (dark) broken = { call: both, times: Infinity };
    const go = () => invites.attachUserToCoachByCode(id, LINK);
    expect([await sent(go()), await saved()]).toEqual(['taken', WHOLE]);
    await sent(go());
    expect(await saved()).toBe(WHOLE);
    expect(await heard()).toEqual(
      once(dark ? 'A new client just bought your package' : 'Ana Ruiz just bought First week'),
    );
  });

  it.each([false, true])('paid on the hosted page, its two events at once (names unreadable: %s)', async (dark) => {
    const id = await person(KIM);
    const pi = await buy(id, `twin-a-${run}`);
    await plain.clientPurchase.updateMany({
      where: { stripe_checkout_session_id: pi },
      data: { stripe_payment_intent_id: null },
    });
    const done = () =>
      billing.handleEvent({
        id: `evt_cs_${pi}`,
        type: 'checkout.session.completed',
        data: { object: { id: pi, payment_intent: pi, mode: 'payment', payment_status: 'paid', metadata: {} } },
      });
    if (dark) broken = { call: both, times: Infinity };
    await sent(done(), paid(pi, {}));
    await until(done);
    await until(() => paid(pi, {}));
    expect(await holds(id)).toBe('Twin A; claims 1, fired 1, files 1');
    expect(await heard()).toEqual(
      once(dark ? 'A new client just bought your package ($19.00)' : 'Ana Ruiz just bought Twin A ($19.00)'),
    );
  });

  it.each([false, true])('the first grant of a subscription, sent twice at once (names unreadable: %s)', async (dark) => {
    const id = await person(KIM);
    const sub = await buy(id, `twin-a-${run}`);
    await plain.clientPurchase.updateMany({
      where: { stripe_checkout_session_id: sub },
      data: { stripe_subscription_id: sub, billing_type: 'recurring', stripe_customer_id: `cus_${sub}` },
    });
    const live = { id: sub, status: 'active', customer: `cus_${sub}`, metadata: {}, cancel_at_period_end: false, current_period_end: Math.floor(Date.now() / 1000) + 2_000_000 };
    Reflect.set(stripe, 'retrieveSubscription', async () => live);
    const event = (n: number) => () =>
      billing.handleEvent({ id: `evt_${n}_${sub}`, type: 'customer.subscription.updated', data: { object: live } });
    if (dark) broken = { call: both, times: Infinity };
    await sent(event(1)(), event(2)());
    const tries = [await until(event(1)), await until(event(2))];
    console.log(`LS sub ${dark}: ${tries.join()} ${lines.slice(-6).join(' | ').slice(0, 900)}`);
    expect(await holds(id)).toBe('Twin A; claims 1, fired 1, files 1');
    expect(await heard()).toEqual(
      once(dark ? 'A new client just bought your package ($19.00)' : 'Ana Ruiz just bought Twin A ($19.00)'),
    );
  });

  it('one connection for all: a purchase and its alert do not wait on each other', async () => {
    const one = new PrismaService({ datasources: { db: { url: url.replace('connection_limit=5', 'connection_limit=1') } } });
    const solo: PurchaseFanoutService = Reflect.construct(PurchaseFanoutService, [
      ...[new AssignableAssetResolverRegistry([]), undefined, notifications, one],
    ]);
    const id = await person(KIM);
    const pi = await buy(id, SOLD);
    const row = await plain.clientPurchase.update({
      where: { stripe_checkout_session_id: pi },
      data: { status: 'paid', entitlement_active: true },
    });
    await one.$transaction((tx) => solo.onPurchaseEntitled(row, { entrypoint: 'in_app_ps' }, tx));
    solo.flushAlerts(row.id);
    await new Promise((x) => setTimeout(x, 300));
    await one.$disconnect();
    expect(await heard()).toEqual(once('Ana Ruiz just bought Strong start ($19.00)'));
  });

  it('no line of the log in all of this holds a name or an address', () => {
    expect(lines.length).toBeGreaterThan(20);
    expect(lines.filter((l) => /Ana Ruiz|Deleted user|ana-[0-9a-f-]{36}/.test(l))).toEqual([]);
    expect(lines.filter((l) => l.includes('a name could not be read')).slice(0, 2)).toEqual([
      expect.stringMatching(/purchase=[0-9a-f-]{36}: /),
      expect.stringMatching(/purchase=[0-9a-f-]{36}: /),
    ]);
    console.log(`LS log line: ${lines.find((l) => l.includes('a name could not be read'))}`);
  });

  it('probe: a row for Kim that the database refuses', async () => {
    await plain.$executeRawUnsafe(
      `ALTER TABLE "Notification" ADD CONSTRAINT ls_no CHECK (kind <> 'coach_new_purchase') NOT VALID`,
    );
    const from = lines.length;
    const sale = await inTheApp();
    expect([await sent(sale.send()), await saved()]).toEqual(['taken', WHOLE]);
    await plain.$executeRawUnsafe('ALTER TABLE "Notification" DROP CONSTRAINT ls_no');
    expect(await heard()).toEqual(['rings 1']);
    console.log(`LS probe: name in the log ${lines.slice(from).some((l) => l.includes('Ana Ruiz'))}`);
  });
});
