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
import { LostWebhookReconcileService } from '../src/storefront/lost-webhook-reconcile.service';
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
    if ('not' in want) return !row[key].startsWith(want.not.startsWith);
    if ('lte' in want) return row[key] !== null && row[key] <= want.lte;
    return 'gt' in want ? row[key] > want.gt : row[key] < want.lt;
  });

/** One web checkout of Ana's, and what is down. */
function world(over: Row = {}) {
  const row: Row = {
    ...{ id: ID, package_id: 'pkg', idempotency_key: 'key', status: 'pending', ...ANA },
    ...{ stripe_payment_intent_id: 'pi_ana', stripe_subscription_id: null, receipt_url: null },
    ...{ stripe_customer_id: null, landing_page_id: null, created_user_id: null },
    ...{ retry_count: 0, last_error: null, last_retry_at: null, reconcile_attempts: 0 },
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
      findMany: async ({ where }: Row) => (fits(row, where) ? [{ ...row }] : []),
      update: async ({ data: { reconcile_attempts, ...data } }: Row) => {
        Object.assign(row, data);
        row.reconcile_attempts += reconcile_attempts.increment;
        return { ...row };
      },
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
  const stripe: Row = { retrievePaymentIntent: async () => ({}) };
  const settings: Row = { RESEND_API_KEY: 'x', EMAIL_FROM_ADDRESS: 'a@example.com' };
  const service: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
    ...[db, stripe],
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
  const poll = new LostWebhookReconcileService(stub(db), stub(stripe), service);
  /** The one-minute look at Stripe for a payment that no notice told of. */
  const looks = async (n: number) => {
    for (let i = 0; i < n; i += 1) await poll.runOnce();
  };
  const paid = () => service.handlePaymentSucceeded(row.stripe_payment_intent_id);
  /** The mail is sent beside the account step: give it its turns. */
  const settled = async () => {
    for (let i = 0; i < 10; i += 1) await new Promise((done) => setImmediate(done));
  };
  return { row, is, marks, sales, mails, service, stripe, minutes, looks, paid, settled };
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

describe('a web payment without an account', () => {
  it.each<[string, string, (is: Row) => unknown, Row]>([
    ['the login service is down', 'login_service', (is) => (is.login = down), {}],
    ['the login service is down, a plan', 'login_service', (is) => (is.login = down), PLAN],
    ['a client of TGP before, login is down', 'login_service', (is) => (is.taken = true), {}],
    ["the coach's Stripe account is not there", 'coach_account', (is) => (is.coach = false), {}],
    ['our database does not answer', 'database', (is) => (is.database = false), {}],
  ])('p1 %s: nothing after four tries, one alert after five', async (_n, word, stop, over) => {
    const w = world(over);
    stop(w.is);
    await w.paid();
    await w.minutes(3);
    expect(w.row).toMatchObject({ status: 'conversion_failed_retryable', retry_count: 4 });
    expect(await events()).toEqual([]);
    await w.minutes(5);
    expect(w.row).toMatchObject({ status: 'conversion_failed_terminal', retry_count: 5 });
    const out = await events();
    expect(out).toEqual([alert(word)]);
    // Nobody's name or address, no amount, no Stripe id, no text of the error.
    expect(JSON.stringify(out)).not.toMatch(/ana|kim|297|pi_|sub_|cus_|acct_|supabase/i);
    expect(w.mails).toEqual([]);
  });

  it.each(['trial_usage_unavailable', 'constructor:x', 'Ana Buyer', ''])(
    'p2 a cause that is on no list ("%s") says unknown, never the text',
    async (cause) => {
      const w = world({ status: 'paid', retry_count: 4 });
      await w.service['markRetryable'](ID, cause);
      expect(await events()).toEqual([alert('unknown')]);
    },
  );

  it('p3 four failures and then an account: one welcome mail, no alert', async () => {
    const w = world();
    w.is.login = down;
    await w.paid();
    await w.minutes(3);
    w.is.login = () => {};
    await w.minutes(2);
    await w.settled();
    expect(w.row).toMatchObject({ status: 'converted', created_user_id: 'ana' });
    expect([w.sales.length, w.mails.length]).toEqual([1, 1]);
    expect(await events()).toEqual([]);
  });

  it('p4 a late notice from Stripe takes the ended row up again and it ends again: still one', async () => {
    const w = world();
    w.is.login = down;
    await w.paid();
    await w.minutes(4);
    await w.paid();
    expect(w.row).toMatchObject({ status: 'conversion_failed_terminal', retry_count: 6 });
    expect(await events()).toEqual([alert('login_service')]);
  });

  it('p5 two workers at the fifth try at the same moment: one', async () => {
    const w = world({ status: 'paid', retry_count: 4 });
    w.is.login = down;
    await Promise.all([w.service.reconcilePaidCheckout(ID), w.service.reconcilePaidCheckout(ID)]);
    expect(w.row.status).toBe('conversion_failed_terminal');
    expect(await events()).toEqual([alert('login_service')]);
  });

  it.each(['converted', 'refunded', 'disputed'])(
    'p6 the fifth try fails after the row was %s by somebody else: no alert',
    async (status) => {
      const w = world({ status: 'paid', retry_count: 4 });
      w.is.login = () => {
        w.row.status = status;
        down();
      };
      await w.service.reconcilePaidCheckout(ID);
      expect(w.row.status).toBe(status);
      expect(await events()).toEqual([]);
      expect(w.marks.size).toBe(0);
    },
  );

  it('p7 a free trial that ends the same way took no money: no alert, and the mail of today', async () => {
    const w = world(TRIAL);
    w.is.login = down;
    await w.paid();
    await w.minutes(4);
    await w.settled();
    expect(w.row.status).toBe('conversion_failed_terminal');
    expect(w.mails.map((m) => m.to)).toEqual([ANA.guest_email]);
    expect(await events()).toEqual([]);
    expect(w.marks.size).toBe(0);
  });

  it.each<[string, (w: ReturnType<typeof world>) => unknown]>([
    ['the claim fails', (w) => (w.is.claims = false)],
    [
      'Sentry throws',
      () => jest.spyOn(Sentry.getClient()!, 'captureMessage').mockImplementation(down),
    ],
  ])('p8 %s: the row ends as today, with the log line of today', async (_n, breaks) => {
    const w = world();
    breaks(w);
    w.is.login = down;
    await w.paid();
    await w.minutes(4);
    expect(w.row).toMatchObject({
      ...{ status: 'conversion_failed_terminal', retry_count: 5, last_error: 'supabase:Error' },
    });
    expect(await events()).toEqual([]);
    const lines = logged.mock.calls.map(([line]) => line);
    expect(lines).toContain(ENDED);
    expect(lines.filter((line) => /crashed/.test(line))).toEqual([]);
    expect(lines.filter((line) => /WEB_PAID_NO_ACCOUNT alert not sent/.test(line))).toHaveLength(1);
  });
});

describe('no notice came, and the server cannot read the payment at Stripe', () => {
  const WAITS = { created_at: new Date(Date.now() - 120_000) };
  const silent = async () => {
    throw new Error('Stripe does not answer');
  };
  const says = (status: string) => async () => ({ status });

  it.each<[string, Row, Row]>([
    ['the payment', {}, { retrievePaymentIntent: silent }],
    ['the payment of a plan', PLAN, { retrievePaymentIntent: silent }],
    [
      'the plan behind a payment that was declined',
      PLAN,
      { retrievePaymentIntent: says('requires_payment_method'), retrieveSubscription: silent },
    ],
    [
      'the plan behind a payment that is on its way',
      PLAN,
      { retrievePaymentIntent: says('processing'), retrieveSubscription: silent },
    ],
  ])('q1 %s: nothing for five looks, then one alert, and no more looks', async (_n, over, api) => {
    const w = world({ ...WAITS, ...over });
    Object.assign(w.stripe, api);
    await w.looks(5);
    expect(w.row.status).toBe('pending');
    expect(await events()).toEqual([]);
    await w.looks(3);
    expect(w.row).toMatchObject({ status: 'conversion_failed_terminal', reconcile_attempts: 6 });
    const out = await events();
    expect(out).toEqual([alert('stripe')]);
    expect(JSON.stringify(out)).not.toMatch(/ana|kim|297|pi_|sub_|cus_|acct_|answer/i);
    expect(w.mails).toEqual([]);
  });

  it.each<[string, Row, () => Array<() => Promise<Row>>]>([
    ['Stripe shows an unfinished payment each time', {}, () => []],
    ['only the first four looks fail', {}, () => [silent, silent, silent, silent]],
  ])('q2 %s: nobody paid, so nobody hears of it', async (_n, over, first) => {
    const w = world({ ...WAITS, ...over });
    const answers = first();
    w.stripe.retrievePaymentIntent = async () => (answers.shift() ?? says('requires_action'))();
    await w.looks(8);
    expect(w.row.status).toBe('conversion_failed_terminal');
    expect(await events()).toEqual([]);
    expect(w.marks.size).toBe(0);
  });

  it('q3 two machines look at the same moment, and both cannot read: one alert', async () => {
    const w = world(WAITS);
    w.stripe.retrievePaymentIntent = silent;
    for (let i = 0; i < 4; i += 1) await Promise.all([w.looks(1), w.looks(1)]);
    expect(w.row.status).toBe('conversion_failed_terminal');
    expect(await events()).toEqual([alert('stripe')]);
  });

  it('q4 a free trial whose card cannot be read took no money: no alert', async () => {
    const w = world({ ...WAITS, ...TRIAL });
    w.stripe.retrieveSetupIntent = silent;
    await w.looks(8);
    expect(await events()).toEqual([]);
    expect(w.marks.size).toBe(0);
  });

  it("q5 Stripe's notice comes before the last look: the account, no alert", async () => {
    const w = world(WAITS);
    w.stripe.retrievePaymentIntent = silent;
    await w.looks(5);
    await w.paid();
    await w.looks(3);
    await w.settled();
    expect(w.row).toMatchObject({ status: 'converted', created_user_id: 'ana' });
    expect(await events()).toEqual([]);
  });

  it('q6 the alert fails: the row ends as today', async () => {
    const w = world(WAITS);
    w.stripe.retrievePaymentIntent = silent;
    w.is.claims = false;
    await w.looks(8);
    expect(w.row.status).toBe('conversion_failed_terminal');
    expect(await events()).toEqual([]);
    const lines = logged.mock.calls.map(([line]) => line);
    expect(lines.filter((line) => /WEB_PAID_NO_ACCOUNT alert not sent/.test(line))).toHaveLength(1);
  });
});
