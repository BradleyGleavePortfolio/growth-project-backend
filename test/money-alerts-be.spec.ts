// MONEY-ALERTS-BE - the six money alerts a person acts on reach Sentry with what they need: whose
// purchase, which kind of id, and the page that says what to do. Before this, beforeSend dropped
// the ids and the fingerprint, so an alert said "paid twice" and not which payment, and the second
// case joined the issue of the first (reviews of #1333).
//
// The real Sentry client runs with the app's own options; only the transport is a double, so each
// case reads what would leave the server. The real services raise the alerts.
import { existsSync, readdirSync, readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { Prisma, type ClientPurchase } from '@prisma/client';
import * as Sentry from '@sentry/node';
import { closeOtherAttempts } from '../src/checkout/close-other-attempts';
import { RefundTransferReversalScheduler } from '../src/checkout/refund-transfer-reversal.scheduler';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { buildSentryOptions } from '../src/observability/sentry-config';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { HOUR, harness, refundRow, seedPurchase } from './support/refund-reversal-harness';
import { stub } from './utils/trial-fakes';

type Row = Record<string, any>;
const ROOT = join(__dirname, '..');
const PAGE = 'docs/runbooks/money-alerts.md';
const REFUND_PAGE = 'docs/runbooks/refund-transfer-reversal-review.md';
/** Row ids as the database makes them. */
const uuid = (n: number) => `0b9e1f52-7c3a-4d18-9a6e-${String(n).padStart(12, '0')}`;
const [SALE, OTHER_SALE, EXTRA, OTHER_EXTRA, REFUND, DISPUTE, TRANSFER] = [1, 2, 3, 4, 5, 6, 7].map(
  uuid,
);
const down = () =>
  new StripeConnectApiError('timed out', 503, 'request_timeout', 'api_connection_error');

let sent: Row[];
/** What left the server since the last look: the events only, without the client's own stamps. */
async function events(): Promise<Row[]> {
  await Sentry.flush(2000);
  const out = sent.map(({ event_id: _id, timestamp: _at, sdk: _sdk, ...event }) =>
    JSON.parse(JSON.stringify(event)),
  );
  sent = [];
  return out;
}

beforeAll(() => {
  Sentry.init({
    // A fixed release: without one the client takes the commit of the CI run.
    ...buildSentryOptions('https://public@example.invalid/1', {
      NODE_ENV: 'test',
      SENTRY_RELEASE: 'release-1',
    }),
    defaultIntegrations: false,
    tracesSampleRate: 0,
    transport: () => ({
      send: async (envelope) => {
        for (const [header, item] of envelope[1])
          if (header.type === 'event') sent.push(stub(item));
        return { statusCode: 200 };
      },
      flush: async () => true,
    }),
  });
});
beforeEach(() => {
  sent = [];
  for (const level of ['error', 'warn', 'log'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());
afterAll(() => Sentry.close());

/** One sale is recorded paid while another payment of the same client went through too. */
async function paidTwice(kind: 'purchase' | 'web_checkout', sale: string, extra: string) {
  const at = new Date();
  const app = kind === 'purchase';
  const none = async () => [];
  const prisma = {
    purchaseFanout: { findUnique: async () => ({ created_at: at }), findMany: none },
    clientPurchase: {
      findMany: async () =>
        app
          ? [{ id: extra, stripe_checkout_session_id: 'pi_x', stripe_payment_intent_id: 'pi_x' }]
          : [],
    },
    user: { findUnique: async () => ({ email: 'client@example.com', created_at: at }) },
    guestCheckout: {
      findUnique: async () => null,
      findMany: async () => (app ? [] : [{ id: extra, stripe_payment_intent_id: 'pi_x' }]),
    },
    dripResolverMarker: { createMany: async () => ({ count: 1 }) },
  };
  const paid: ClientPurchase = stub({
    id: sale,
    client_user_id: uuid(90),
    coach_user_id: uuid(91),
    package_id: uuid(92),
    status: 'paid',
    billing_type: 'one_time',
    amount_cents: 1999,
    stripe_subscription_id: null,
    stripe_checkout_session_id: 'pi_sale',
    stripe_payment_intent_id: 'pi_sale',
    created_at: at,
    updated_at: at,
  });
  const stripe = { retrievePaymentIntent: async () => ({ id: 'pi_x', status: 'succeeded' }) };
  await closeOtherAttempts(stub({ prisma, stripe, logger: new Logger('test') }), paid);
}

/** A team sale of `sale` with the head coach's transfer, 25 hours old. */
function teamSale(sale: string) {
  const h = harness();
  const at = new Date(Date.now() - 25 * HOUR);
  seedPurchase(h.db, sale, at);
  Object.assign(h.db.state.connectTransfer[0], { id: TRANSFER, stripe_transfer_id: 'tr_sale' });
  return { ...h, at };
}
async function reviewAlert() {
  const h = teamSale(SALE);
  h.db.state.chargeRefund.push(refundRow(REFUND, SALE, h.at));
  await h.svc.retryPendingTransferReversals();
}
async function stuckAlert(runs = 1) {
  const h = teamSale(SALE);
  h.db.state.chargeDispute.push({
    id: DISPUTE,
    stripe_dispute_id: 'dp_1',
    purchase_id: SALE,
    stripe_charge_id: 'ch_sale',
    amount_cents: 2450,
    status: 'lost',
    ledger_reversed: true,
    closed_at: h.at,
    transfer_reversal_amount_cents: 122,
    transfer_reversal_first_attempt_at: h.at,
    transfer_reversal_last_attempt_at: null,
    transfer_reversed_at: null,
    transfer_reversal_stripe_id: null,
    created_at: h.at,
    updated_at: h.at,
  });
  h.reverseTransfer.mockRejectedValue(down());
  for (let run = 0; run < runs; run += 1) {
    await h.svc.retryPendingTransferReversals(new Date(Date.now() + run * HOUR));
  }
}
async function unattributedAlert() {
  const object = { id: 'tr_sale', amount_reversed: 100, reversed: false };
  await teamSale(SALE).svc.handle({ id: 'evt_1', type: 'transfer.reversed', data: { object } });
}
async function sweepAlert(thrown: unknown) {
  const refunds = { retryPendingTransferReversals: async () => Promise.reject(thrown) };
  const scheduler: RefundTransferReversalScheduler = Reflect.construct(
    RefundTransferReversalScheduler,
    [refunds],
  );
  await scheduler.handleCron();
}
/** The fifth and last try to make the account of a paid web checkout fails. */
async function noAccountAlert() {
  const row = { retry_count: 4, status: 'paid', stripe_payment_intent_id: 'pi_x' };
  const prisma = {
    guestCheckout: { findUnique: async () => row, updateMany: async () => ({ count: 1 }) },
    dripResolverMarker: { createMany: async () => ({ count: 1 }) },
  };
  const service: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [prisma]);
  await service['markRetryable'](EXTRA, 'supabase:AuthApiError');
}

describe('the six money alerts as they leave the server', () => {
  it.each<[string, () => Promise<unknown>, string, string[], Row]>([
    [
      'a1 paid twice, the second payment from the app',
      () => paidTwice('purchase', SALE, EXTRA),
      'ONE_TIME_PAID_TWICE',
      ['one-time-paid-twice', EXTRA],
      { purchase_id: SALE, paid_twice_id: EXTRA, paid_twice_kind: 'purchase', runbook: PAGE },
    ],
    [
      'a2 paid twice, the second payment from the web pay page',
      () => paidTwice('web_checkout', SALE, EXTRA),
      'ONE_TIME_PAID_TWICE',
      ['one-time-paid-twice', EXTRA],
      { purchase_id: SALE, paid_twice_id: EXTRA, paid_twice_kind: 'web_checkout', runbook: PAGE },
    ],
    [
      'a3 a refund whose head-coach share is still owed',
      reviewAlert,
      'REFUND_TRANSFER_REVERSAL_REVIEW',
      ['refund-transfer-reversal-review', REFUND],
      { purchase_id: SALE, charge_refund_id: REFUND, runbook: REFUND_PAGE },
    ],
    [
      'a4 a lost chargeback whose head-coach share is still owed',
      stuckAlert,
      'DISPUTE_TRANSFER_REVERSAL_STUCK',
      ['dispute-transfer-reversal-stuck', DISPUTE],
      { purchase_id: SALE, charge_dispute_id: DISPUTE, runbook: REFUND_PAGE },
    ],
    [
      'a5 a reversal no refund explains',
      unattributedAlert,
      'TRANSFER_REVERSAL_UNATTRIBUTED',
      ['transfer-reversal-unattributed', TRANSFER],
      { purchase_id: SALE, connect_transfer_id: TRANSFER, runbook: REFUND_PAGE },
    ],
    [
      'a6 the retry sweep itself fails',
      () => sweepAlert(down()),
      'REFUND_TRANSFER_REVERSAL_SWEEP_FAILED',
      ['refund-transfer-reversal-sweep-failed', 'stripe'],
      { error_class: 'stripe', runbook: PAGE },
    ],
    [
      'a10 a web payment without an account',
      noAccountAlert,
      'WEB_PAID_NO_ACCOUNT',
      ['web-paid-no-account', EXTRA],
      { web_checkout_id: EXTRA, stopped_at: 'login_service', runbook: PAGE },
    ],
  ])('%s: its ids, its own issue and its page', async (_name, raise, code, fingerprint, extra) => {
    await raise();
    const [event, ...rest] = await events();
    expect(rest).toEqual([]);
    expect(event).toMatchObject({ level: 'error', tags: { code } });
    expect(event.fingerprint).toEqual(fingerprint);
    expect(event.extra).toEqual(extra);
    const page = readFileSync(join(ROOT, PAGE), 'utf8');
    for (const word of [code, ...Object.keys(extra)]) expect(page).toContain(`\`${word}\``);
  });

  it('a7 two sales paid twice make two issues, and the same sale again joins its own', async () => {
    await paidTwice('purchase', SALE, EXTRA);
    await paidTwice('purchase', OTHER_SALE, OTHER_EXTRA);
    await paidTwice('purchase', SALE, EXTRA);
    const [first, second, again] = (await events()).map((e) => e.fingerprint);
    expect(first).toEqual(['one-time-paid-twice', EXTRA]);
    expect(second).toEqual(['one-time-paid-twice', OTHER_EXTRA]);
    expect(again).toEqual(first);
  });

  it('a8 a chargeback that stays stuck, seen by three sweeps, is one issue', async () => {
    await stuckAlert(3);
    const seen = (await events()).map((e) => e.fingerprint);
    expect(seen).toEqual(Array(3).fill(['dispute-transfer-reversal-stuck', DISPUTE]));
  });

  it.each([['ledger_write_conflict'], ['database'], ['unknown']])(
    'a9 a sweep that fails with %s says so and is its own issue',
    async (error_class) => {
      const thrown = {
        ledger_write_conflict: () => {
          const { LedgerWriteConflictError } = jest.requireActual(
            '../src/connect/fees/split-ledger.service',
          );
          return Object.create(LedgerWriteConflictError.prototype);
        },
        database: () =>
          new Prisma.PrismaClientKnownRequestError('x', { code: 'P1001', clientVersion: 'test' }),
        unknown: () => new Error('client@example.com'),
      }[error_class]!();
      await sweepAlert(thrown);
      expect(await events()).toEqual([
        expect.objectContaining({
          fingerprint: ['refund-transfer-reversal-sweep-failed', error_class],
          extra: { error_class, runbook: PAGE },
        }),
      ]);
    },
  );
});

describe('nothing else gets out with them', () => {
  const alert = (context: Row) => Sentry.captureMessage('one-time package paid twice', context);
  const secret = ['sk', 'live', '51HxAbCdEfGhIjKlMnOp'].join('_');
  const PRIVATE: Array<[string, unknown]> = [
    ['an email', 'client@example.com'],
    ['a name', 'Jane Doe'],
    ['a one-word name', 'jane'],
    ['a name written like a code', 'JANE_DOE'],
    ['a street address', '12 Main Street'],
    ['a link', 'https://example.com/pay?token=x'],
    ['a secret', secret],
    ['a Stripe id', 'pi_3AbCdEfGhIjKlMnOp'],
    ['an amount', '$19.99'],
    ['a number', 1999],
    ['free text', 'refund this one please'],
    ['an id with more behind it', `${EXTRA} client@example.com`],
    ['an id on the second line', `x\n${EXTRA}`],
    ['a list', [EXTRA]],
    ['an object', { id: EXTRA, email: 'client@example.com' }],
    ['nothing', null],
  ];
  const KEYS = [
    'purchase_id',
    'paid_twice_id',
    'charge_refund_id',
    'charge_dispute_id',
    'connect_transfer_id',
    'web_checkout_id',
    'paid_twice_kind',
    'error_class',
    'stopped_at',
    'runbook',
  ];

  it.each(PRIVATE)('b1 %s is dropped under every key an alert may carry', async (_name, value) => {
    alert({ extra: Object.fromEntries(KEYS.map((key) => [key, value])) });
    const [event] = await events();
    expect(event).not.toHaveProperty('extra');
  });

  it.each(PRIVATE)('b2 %s in a fingerprint drops the whole fingerprint', async (_name, value) => {
    alert(stub({ fingerprint: ['one-time-paid-twice', value] }));
    const [event] = await events();
    expect(event).not.toHaveProperty('fingerprint');
  });

  it.each(['login_service', 'coach_account', 'database', 'stripe', 'unknown'])(
    'b2b "%s" says where a web sale stopped, and the page explains it',
    async (stopped_at) => {
      alert({ extra: { stopped_at } });
      expect((await events())[0].extra).toEqual({ stopped_at });
      const page = readFileSync(join(ROOT, PAGE), 'utf8').split('- `stopped_at`:')[1];
      expect(page.split('\n1. ')[0]).toContain(`\`${stopped_at}\``);
    },
  );

  it('b3 a key that is not on the list is dropped, whatever it holds, and the ids beside it stay', async () => {
    const others = {
      client_user_id: uuid(90),
      email: 'client@example.com',
      amount_cents: 1999,
      first_attempt_at: new Date().toISOString(),
      invoice_id: 'in_1',
      export_id: uuid(80),
      constructor: EXTRA,
    };
    alert({ extra: { ...others, purchase_id: SALE }, user: { id: uuid(90) } });
    const [event] = await events();
    expect(event.extra).toEqual({ purchase_id: SALE });
    expect(event).not.toHaveProperty('user');
  });

  it('b4 an id does not pass under a code key, nor a code under an id key', async () => {
    alert({ extra: { runbook: EXTRA, error_class: EXTRA, purchase_id: 'purchase', x: 'stripe' } });
    expect((await events())[0]).not.toHaveProperty('extra');
  });

  it('b6 one of our ids in capitals is the same id: it passes, in the fingerprint too', async () => {
    const id = EXTRA.toUpperCase();
    alert({ extra: { paid_twice_id: id }, fingerprint: ['one-time-paid-twice', id] });
    expect((await events())[0]).toMatchObject({
      extra: { paid_twice_id: id },
      fingerprint: ['one-time-paid-twice', id],
    });
  });

  it('b5 a database failure keeps its closed form: no fingerprint, no ids', async () => {
    const failed = new Prisma.PrismaClientValidationError('private', { clientVersion: 'test' });
    Sentry.captureException(failed, {
      fingerprint: ['one-time-paid-twice', EXTRA],
      extra: { purchase_id: SALE },
    });
    const [event] = await events();
    expect(event).not.toHaveProperty('extra');
    expect(event).not.toHaveProperty('fingerprint');
    expect(event.exception.values).toEqual([
      { type: 'DatabaseRequestError', value: 'Database request failed' },
    ]);
  });
});

describe('every other event leaves as it did', () => {
  const base = { environment: 'test', level: 'error', platform: 'node', release: 'release-1' };
  const own = {
    service: 'growth-project-backend',
    runtime: 'node',
    environment: 'test',
    release: 'release-1',
  };

  it.each<[string, Row, Row]>([
    [
      'data export storage unavailable',
      { tags: { code: 'STORAGE_TIMEOUT', stage: 'link' }, extra: { export_id: uuid(80) } },
      { code: 'STORAGE_TIMEOUT', stage: 'link' },
    ],
    ['data export archive cleanup records stale', { extra: { count: 4 } }, {}],
    [
      'billing card pay intent settled past its key window',
      { tags: { code: 'CARD_PAY_SETTLED_WITHOUT_REPLAY' }, extra: { invoice_id: 'in_1' } },
      { code: 'CARD_PAY_SETTLED_WITHOUT_REPLAY' },
    ],
    [
      'trial conflict billed before cancel',
      { tags: { code: 'TRIAL_CONFLICT_SUPERSEDED', purchase_id: SALE } },
      { code: 'TRIAL_CONFLICT_SUPERSEDED' },
    ],
    ['roman.capacity_reached', { tags: { feature: 'roman', op: 'roman.turn' } }, {}],
  ])('c1 %s', async (message, context, tags) => {
    Sentry.captureMessage(message, { level: 'error', ...context });
    expect(await events()).toEqual([{ ...base, message, tags: { ...own, ...tags } }]);
  });

  it('c2 a failed request, with the status extra the filter adds', async () => {
    Sentry.withScope((scope) => {
      scope.setTag('http.method', 'GET');
      scope.setTag('http.path', '/v1/thing/:id');
      scope.setTag('request_id', 'request-1');
      scope.setExtra('responseStatus', 500);
      scope.setUser({ id: uuid(90), email: 'client@example.com' });
      Sentry.captureException(new Error('Unexpected failure'));
    });
    const [event] = await events();
    const tags = { 'http.method': 'GET', 'http.path': '/v1/thing/:id', request_id: 'request-1' };
    expect(Object.keys(event).sort()).toEqual([...Object.keys(base), 'exception', 'tags'].sort());
    expect(event).toMatchObject({ ...base, tags: { ...own, ...tags } });
    expect(event.exception.values[0]).toMatchObject({ value: 'Unexpected failure' });
  });
});

describe('the list and the code stay together', () => {
  const files = (dir: string): string[] =>
    readdirSync(dir, { withFileTypes: true }).flatMap((f) =>
      f.isDirectory()
        ? files(join(dir, f.name))
        : f.name.endsWith('.ts')
          ? [join(dir, f.name)]
          : [],
    );
  const alerts = files(join(ROOT, 'src'))
    .filter((f) => !f.endsWith('.spec.ts'))
    .map((f) => readFileSync(f, 'utf8'))
    .filter((text) => text.includes('Sentry.capture'))
    .flatMap((text) => [...text.matchAll(/fingerprint: \[\s*'([^']+)'/g)].map((m) => m[1]));

  it('e1 every fingerprint the server sets reaches Sentry', async () => {
    expect(alerts.length).toBeGreaterThanOrEqual(5);
    for (const name of alerts) Sentry.captureMessage(name, { fingerprint: [name, EXTRA] });
    expect((await events()).map((e) => e.fingerprint)).toEqual(alerts.map((n) => [n, EXTRA]));
  });

  it('e2 both pages an alert can name are in the repository', () => {
    for (const page of [PAGE, REFUND_PAGE]) expect(existsSync(join(ROOT, page))).toBe(true);
  });

  // MONEY-ALERTS-2-BE: what the page tells a person to look for is what the server writes.
  const text = (path: string) => readFileSync(join(ROOT, path), 'utf8').replace(/\s+/g, ' ');

  it('e3 the page quotes how the transfer of a sale names the payment and the team share', () => {
    const transfers = text('src/connect/fees/transfer-orchestrator.service.ts');
    for (const words of ['TGP coach payout for charge', 'TGP head-coach split for purchase']) {
      expect(transfers).toContain(`\`${words} \${`);
      expect(text(PAGE)).toContain(`"${words}"`);
    }
  });

  it('e5 the counts on the page are the number of alerts it covers', () => {
    const page = text(PAGE);
    const codes = new Set([...page.matchAll(/Code `([A-Z_]+)`/g)].map((m) => m[1]));
    const words = ['', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight'];
    const count = words[codes.size];
    expect(page).toContain(`This page covers ${count} alerts about money`);
    expect(page).toContain(`**Three of the ${count} come only from older sales,**`);
    expect(text(REFUND_PAGE)).toContain(`All ${count} money alerts: [money-alerts.md]`);
    expect(new Set(alerts).size).toBe(codes.size);
  });

  it('e4 the page names the two trial alerts, and the page it sends a person to has both', () => {
    const [trials, setup] = [
      'src/packages/trials/trial-conflict.service.ts',
      'docs/stripe-setup.md',
    ];
    for (const code of ['TRIAL_CONFLICT_CANCEL_FAILING', 'TRIAL_CONFLICT_SUPERSEDED']) {
      expect(text(trials)).toContain(`code: '${code}'`);
      for (const page of [setup, PAGE]) expect(text(page)).toContain(`\`${code}\``);
    }
    expect(text(PAGE)).toContain('(../stripe-setup.md)');
  });
});
