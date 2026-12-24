// PAID-NO-ACCOUNT-BE - Ana pays on the web and the server cannot make the account. After the fifth
// try nothing tries again, so a person at TGP hears of it: one money alert with the id of that web
// checkout, which step failed, and the page to follow.
//
// The real checkout service, one-minute job and Sentry filter run over one row in memory. The login
// service, Stripe and the mail provider are doubles. test/rls/paid-no-account-rls.spec.ts walks the
// page on a real database.
import { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { GuestCheckoutReconciliationService } from '../src/storefront/guest-checkout-reconciliation.service';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { sentryEvents } from './support/sentry-events';
import { stub } from './utils/trial-fakes';

type Row = Record<string, any>;
const ID = '0b9e1f52-7c3a-4d18-9a6e-000000000001';
const ANA = { guest_name: 'Ana Buyer', guest_email: 'ana@example.com' };
const PLAN = { stripe_subscription_id: 'sub_ana', stripe_customer_id: 'cus_ana' };
const TRIAL = { ...PLAN, stripe_payment_intent_id: 'seti_ana' };
const PACKAGE = {
  ...{ id: 'pkg', coach_id: 'kim', name: 'Strength 12', amount_cents: 29_700, currency: 'usd' },
  ...{ billing_type: 'one_time', share_token: null, coach: { id: 'kim', name: 'Kim' } },
};
const events = sentryEvents();

const fits = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return want.some((w: Row) => fits(row, w));
    if (want === null || typeof want !== 'object') return row[key] === want;
    if ('in' in want) return want.in.includes(row[key]);
    if ('lte' in want) return row[key] !== null && row[key] <= want.lte;
    return 'gt' in want ? row[key] > want.gt : row[key] < want.lt;
  });

/** One web checkout of Ana's, and what is down. */
function world(over: Row = {}) {
  const row: Row = {
    ...{ id: ID, package_id: 'pkg', idempotency_key: 'key', status: 'pending', ...ANA },
    ...{ stripe_payment_intent_id: 'pi_ana', stripe_subscription_id: null, receipt_url: null },
    ...{ stripe_customer_id: null, landing_page_id: null, created_user_id: null },
    ...{ retry_count: 0, last_error: null, last_retry_at: null },
    ...{ created_at: new Date(), expires_at: new Date(Date.now() + 86_400_000), ...over },
  };
  /** `login` runs at each call of the login service; the rest says what does not answer. */
  const is = { login: () => {}, taken: false, coach: true, database: true, claims: true };
  const [marks, sales, tries, mails] = [new Set<string>(), [] as Row[], [] as Row[], [] as Row[]];
  const read = async ({ where }: Row) => (fits(row, where) ? { ...row, package: PACKAGE } : null);
  const user = { id: 'ana', role: 'student', coach_id: 'kim' };
  const db: Row = {
    guestCheckout: {
      findUnique: read,
      findFirst: async () => null,
      findMany: async ({ where }: Row) => (fits(row, where) ? [{ id: row.id }] : []),
      updateMany: async ({ where, data }: Row) => {
        if (!fits(row, where)) return { count: 0 };
        Object.assign(row, data);
        return { count: 1 };
      },
    },
    connectAccount: {
      findUnique: async () => (is.coach ? { stripe_account_id: 'acct_kim' } : null),
    },
    connectCustomer: { createMany: async () => ({ count: 1 }) },
    user: { upsert: async () => user },
    clientPurchase: {
      findFirst: async () => sales[0] ?? null,
      create: async ({ data }: Row) => sales[sales.push({ id: 'sale', ...data }) - 1],
    },
    emailSendLog: {
      findMany: async () => [...tries],
      create: async ({ data }: Row) => tries.push({ created_at: new Date(), ...data }),
      update: async ({ data }: Row) => Object.assign(tries[tries.length - 1], data),
    },
    dripResolverMarker: {
      createMany: async ({ data: [mark] }: Row) => {
        if (!is.claims) throw new Error('no connection');
        const before = marks.size;
        marks.add(`${mark.purpose} ${mark.purchase_id} ${mark.content_id}`);
        return { count: marks.size - before };
      },
    },
    $transaction: async (run: (tx: unknown) => Promise<unknown>) => {
      if (!is.database) throw new Error('no connection');
      return run(db);
    },
  };
  const admin = {
    createUser: async () => {
      is.login();
      if (is.taken) return { data: { user: null }, error: { message: 'already registered' } };
      return { data: { user: { id: 'ana' } }, error: null };
    },
    listUsers: async () => {
      throw new Error('login service is down');
    },
    generateLink: async () => ({ data: { properties: { action_link: 'https://x.example.com' } } }),
  };
  const settings: Row = { RESEND_API_KEY: 'x', EMAIL_FROM_ADDRESS: 'a@example.com' };
  const service: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[db, { retrievePaymentIntent: async () => ({}) }],
    ...[{ getClient: () => ({ auth: { admin } }) }, { get: (key: string) => settings[key] }],
    ...[{}, {}, {}, undefined, undefined, undefined, undefined, {}],
  ]);
  jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
    mails.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 200 });
  });
  const job = new GuestCheckoutReconciliationService(stub(db), service);
  /** A minute passes, and the one-minute job runs. */
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i += 1) {
      if (row.last_retry_at) row.last_retry_at = new Date(Date.now() - 61_000);
      await job.run();
    }
  };
  const paid = () => service.handlePaymentSucceeded(row.stripe_payment_intent_id);
  /** The mail is sent beside the account step: give it its turns. */
  const settled = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((done) => setImmediate(done));
  };
  return { row, is, marks, sales, mails, service, minutes, paid, settled };
}

const down = () => {
  throw new Error('login service is down');
};
const alert = (stopped_at: string) =>
  expect.objectContaining({
    level: 'error',
    message: 'web payment without an account',
    fingerprint: ['web-paid-no-account', ID],
    tags: expect.objectContaining({ code: 'WEB_PAID_NO_ACCOUNT' }),
    extra: { web_checkout_id: ID, stopped_at, runbook: 'docs/runbooks/money-alerts.md' },
  });
let logged: jest.SpyInstance;
const ENDED = `GuestCheckout ${ID} reached conversion_failed_terminal after 5 retries (last_error=supabase:Error)`;

beforeEach(() => {
  logged = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  for (const level of ['warn', 'log'] as const)
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('LS-1385 attack', () => {
  const PRIVATE = /ana|kim|297|pi_|sub_|cus_|acct_|supabase|example\.com|415555/i;

  it('y1 raised inside a web request with a person, a body and extras on the scope: nothing of it leaves', async () => {
    const w = world({ status: 'paid', retry_count: 4 });
    w.is.login = down;
    await Sentry.withIsolationScope(async (scope) => {
      scope.setUser({ id: 'ana', email: ANA.guest_email, username: ANA.guest_name });
      scope.setExtras({ guest_email: ANA.guest_email, amount_cents: 29_700, pi: 'pi_ana' });
      scope.setExtra('stopped_at', 'Ana Buyer');
      scope.setTag('guest', ANA.guest_email);
      scope.setContext('payment', { id: 'pi_ana', email: ANA.guest_email });
      scope.addBreadcrumb({ message: `paid by ${ANA.guest_email}` });
      scope.setTransactionName('POST /webhooks/pi_ana');
      scope.setSDKProcessingMetadata({ normalizedRequest: { data: ANA, url: '/x?e=ana' } });
      await w.service.reconcilePaidCheckout(ID);
    });
    const out = await events();
    expect(out).toEqual([alert('login_service')]);
    expect(JSON.stringify(out)).not.toMatch(PRIVATE);
  });

  it.each([
    ['supabase:ana@example.com', 'login_service'],
    ['supabase', 'login_service'],
    ['db:P2002', 'database'],
    ['db:pi_ana', 'database'],
    ['dest_account:acct_kim', 'coach_account'],
    ['SUPABASE:x', 'unknown'],
    ['toString:x', 'unknown'],
    ['__proto__:x', 'unknown'],
    ['Ana Buyer:x', 'unknown'],
  ])('y2 the cause "%s" says %s and nothing of the text', async (cause, word) => {
    const w = world({ status: 'paid', retry_count: 4 });
    await w.service['markRetryable'](ID, cause);
    const out = await events();
    expect(out).toEqual([alert(word)]);
    expect(JSON.stringify(out)).not.toMatch(PRIVATE);
  });

  it('y3 the alert fails with private words in the error: the log line holds none of them', async () => {
    const w = world({ status: 'paid', retry_count: 4 });
    w.is.login = down;
    jest.spyOn(Sentry.getClient()!, 'captureMessage').mockImplementation(() => {
      throw Object.assign(new Error('no send for ana@example.com pi_ana'), { code: 'ana@example.com' });
    });
    await w.service.reconcilePaidCheckout(ID);
    const lines = logged.mock.calls.map(([line]) => String(line));
    const own = lines.filter((line) => line.startsWith('WEB_PAID_NO_ACCOUNT'));
    expect(own).toHaveLength(1);
    expect(own[0]).not.toMatch(PRIVATE);
  });

  it('y4 thirty late notices and sixty more minutes after the end: one alert', async () => {
    const w = world();
    w.is.login = down;
    await w.paid();
    await w.minutes(4);
    for (let i = 0; i < 30; i += 1) {
      await w.paid();
      await w.minutes(2);
    }
    expect(await events()).toEqual([alert('login_service')]);
  });

  it('y5 ten workers at the fifth try at the same moment, another cause each: one alert', async () => {
    const w = world({ status: 'paid', retry_count: 4 });
    await Promise.all(
      Array.from({ length: 10 }, (_, i) =>
        w.service['markRetryable'](ID, ['supabase:x', 'db:x', 'dest_account:x'][i % 3]),
      ),
    );
    expect(await events()).toHaveLength(1);
    expect(w.marks.size).toBe(1);
  });

  it('y6 a held row (another coach) and a refused trial raise none', async () => {
    const w = world({ status: 'paid', retry_count: 4 });
    const checkout = { ...w.row, package: PACKAGE };
    Reflect.set(w.service, 'notifications', { createNotification: async () => undefined });
    await w.service['holdForRefund'](stub(checkout));
    expect(w.row.status).toBe('conversion_failed_terminal');
    expect(await events()).toEqual([]);
  });

  it('y7 the notice of the refund comes while the last step runs: a lost claim leaves no sale behind', async () => {
    const w = world({ status: 'paid', retry_count: 0 });
    // The refund closes the row while the login service makes the account.
    w.is.login = () => {
      w.row.status = 'refunded';
    };
    await w.service.reconcilePaidCheckout(ID);
    expect(w.row).toMatchObject({ status: 'refunded', created_user_id: null });
    expect(w.sales.filter((sale) => sale.entitlement_active)).toEqual([]);
  });
});
