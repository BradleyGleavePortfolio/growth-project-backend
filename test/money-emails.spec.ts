// MONEY-EMAILS-BE - the emails for a failed plan payment and for a checkout
// that was not finished, as the person gets them.
import { DunningService } from '../src/checkout/dunning.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { SUPPORT_EMAIL } from '../src/public-pages/trust-pages.html';
import {
  BUYER,
  SHARE,
  clockAt,
  failedPlanPayment,
  mailText,
  mailbox,
  unfinishedCheckout,
} from './support/money-emails';
import { hrefs } from './support/nudge-email-harness';
import { StatefulPrisma } from './support/stateful-prisma';
import { partialDouble } from './support/typed-double';

const LOGIN_PAGE = 'https://billing.stripe.com/p/login/test_page';
const FOOT = 'Questions? Reply to this email and it goes to TGP Fitness support.';
const SETTINGS = ['STRIPE_CUSTOMER_PORTAL_LOGIN_URL', 'FEATURE_DUNNING_V2'] as const;
const before = SETTINGS.map((name) => process.env[name]);
let open: Array<{ restore: () => void }> = [];

function opened<T extends { restore: () => void }>(world: T): T {
  open.push(world);
  return world;
}

beforeEach(() => {
  SETTINGS.forEach((name) => delete process.env[name]);
  clockAt('2026-10-22T18:00:00Z');
});
afterEach(() => {
  open.forEach((world) => world.restore());
  open = [];
  jest.useRealTimers();
  SETTINGS.forEach((name, i) => {
    if (before[i] === undefined) delete process.env[name];
    else process.env[name] = before[i];
  });
});

describe('the email for a failed plan payment', () => {
  /** The one email this payment sends. */
  async function mailFor(
    coach?: Parameters<typeof failedPlanPayment>[0],
    invoice?: Record<string, unknown>,
  ) {
    const world = opened(failedPlanPayment(coach));
    await world.send(invoice);
    expect(world.mails).toHaveLength(1);
    return world.mails[0];
  }
  const line = (html: string) => mailText(html)[2];

  it('says the amount, the day, the reason and where to change the card', async () => {
    process.env.STRIPE_CUSTOMER_PORTAL_LOGIN_URL = ` ${LOGIN_PAGE} `;
    const mail = await mailFor({}, { last_payment_error: { message: 'Your card has expired.' } });
    expect(mail.subject).toBe('Your payment did not go through');
    expect(mailText(mail.html)).toEqual([
      'Your payment did not go through',
      'Hi Sam,',
      'The payment of $49.00 for your TGP Fitness coach plan did not go through on October 22, 2026.',
      'The reason given: Your card has expired.',
      'You can change the card here:',
      'Change card',
      'The page belongs to Stripe. It asks for your email address and sends a code to it.',
      FOOT,
    ]);
    expect(hrefs(mail.html)).toEqual([LOGIN_PAGE]);
    expect(mail).toMatchObject({ to: 'sam@example.com', reply_to: SUPPORT_EMAIL });
  });

  it.each([
    ['not set', undefined],
    ['empty', ' '],
    ['another site', 'https://example.com/p/login/test_page'],
    ['not https', 'http://billing.stripe.com/p/login/test_page'],
    ['another page of Stripe', 'https://billing.stripe.com/p/session/test_page'],
  ])('login page %s: no button, a reply changes the card', async (_name, value) => {
    if (value !== undefined) process.env.STRIPE_CUSTOMER_PORTAL_LOGIN_URL = value;
    const mail = await mailFor();
    expect(mailText(mail.html)).toEqual([
      'Your payment did not go through',
      'Hi Sam,',
      'The payment of $49.00 for your TGP Fitness coach plan did not go through on October 22, 2026.',
      'To change the card, reply to this email.',
      FOOT,
    ]);
    expect(mail.html).not.toMatch(/<a\b|href/);
  });

  it('makes no reason up when Stripe gives none', async () => {
    const { html } = await mailFor();
    expect(html).not.toMatch(/reason|declined/i);
  });

  it('writes a large amount with a comma, and another currency by its name', async () => {
    expect(line((await mailFor({}, { amount_due: 123456 })).html)).toContain('of $1,234.56 for');
    expect(line((await mailFor({}, { currency: 'eur' })).html)).toContain('of 49.00 EUR for');
    expect(line((await mailFor({}, { currency: undefined })).html)).toContain('of $49.00 for');
  });

  it.each(['America/Los_Angeles', 'America/New_York', undefined])(
    'a payment at 04:30 UTC failed on the evening before (zone %s)',
    async (zone) => {
      clockAt('2026-11-24T04:30:00Z');
      expect(line((await mailFor({ zone })).html)).toContain('on November 23, 2026.');
    },
  );

  it('uses the zone of the coach, and Los Angeles without one', async () => {
    clockAt('2026-10-23T05:00:00Z');
    const day = async (zone?: string) => line((await mailFor({ zone })).html).slice(-17);
    expect(await day('America/New_York')).toBe('October 23, 2026.');
    expect(await day()).toBe('October 22, 2026.');
  });

  it('names the moment that is stored with the failure', async () => {
    const world = opened(failedPlanPayment());
    world.db.onFirst('coachSubscription', 'updateMany', () => clockAt('2026-10-23T18:00:00Z'));
    await world.send();
    expect(world.db.paymentFailure.rows[0].occurred_at).toEqual(new Date('2026-10-22T18:00:00Z'));
    expect(line(world.mails[0].html)).toContain('on October 22, 2026.');
  });

  it('still sends when the zone cannot be read', async () => {
    const world = opened(failedPlanPayment({ zone: 'America/New_York' }));
    world.db.notificationPreferences.findUnique = async () => {
      throw new Error('no answer');
    };
    await world.send();
    expect(line(world.mails[0].html)).toContain('on October 22, 2026.');
  });

  it('greets a coach without a name', async () => {
    expect(mailText((await mailFor({ name: null })).html)[1]).toBe('Hi,');
    expect(mailText((await mailFor({ name: '' })).html)[1]).toBe('Hi,');
  });

  it('goes to the billing address first', async () => {
    const mail = await mailFor({ billingEmail: 'books@example.com' });
    expect(mail.to).toBe('books@example.com');
  });

  it('goes out once for one event, under the key it always had', async () => {
    const world = opened(failedPlanPayment());
    await world.send();
    await world.send();
    // An event whose first delivery was rolled back after the email left.
    world.db.stripeProcessedEvent.rows.length = 0;
    await world.send();
    expect(world.mails).toHaveLength(1);
    expect(
      world.db.emailSendLog.rows.map((r: Record<string, unknown>) => r.idempotency_key),
    ).toEqual(['billing-payment-failed:evt_1']);
  });
});

describe('the email for a checkout that was not finished', () => {
  const plan = (snapshot: Record<string, unknown>) => ({
    checkout: {
      package_snapshot: {
        name: 'Strength Plan',
        price_cents: 4900,
        currency: 'usd',
        billing_type: 'one_time',
        ...snapshot,
      },
    },
  });
  async function mailFor(row?: Parameters<typeof unfinishedCheckout>[0]) {
    const world = opened(unfinishedCheckout(row));
    await expect(world.send()).resolves.toEqual({ sent: true });
    expect(world.mails).toHaveLength(1);
    return world.mails[0];
  }
  const line = (html: string) => mailText(html)[2];

  it('says what was started, what it costs and how long the link works', async () => {
    const mail = await mailFor();
    expect(mail.subject).toBe('Your checkout is not finished yet');
    expect(mailText(mail.html)).toEqual([
      'Your checkout is not finished yet',
      'Hi Alex,',
      'You started to buy Strength Plan for $49.00 a month. You can finish it here:',
      'Finish checkout',
      "The link works once, for 15 minutes. After that, open your coach's link again.",
      'If you did not start this, you can ignore this email.',
      FOOT,
    ]);
    expect(mail).toMatchObject({ to: BUYER, reply_to: SUPPORT_EMAIL });
    expect(mail.subject + mail.html).not.toMatch(/renew|due|subscription|card on file/i);
  });

  it('its one link opens this checkout, for the 15 minutes the email names', async () => {
    const [link, ...more] = hrefs((await mailFor()).html);
    expect(more).toEqual([]);
    const [page, token] = link.split('/checkout/resume/');
    expect(page).toBe(`https://app.trygrowthproject.com/api/v1/packages/public/join/${SHARE}`);
    expect(JSON.parse(Buffer.from(token, 'base64url').toString())).toEqual({
      st: SHARE,
      em: BUYER,
      gid: 'checkout-1',
      type: 'checkout_recovery',
      runs_out: '900s',
    });
  });

  const second = {
    recurring_amount_cents: 1900,
    recurring_interval: 'month',
    recurring_interval_count: 1,
  };
  const every3 = { billing_type: 'recurring', interval: 'month', interval_count: 3 };
  it.each([
    ['a price paid once', plan({}), '$49.00'],
    ['a plan', plan({ ...every3, interval_count: 1 }), '$49.00 a month'],
    ['a plan every 3 months', plan(every3), '$49.00 every 3 months'],
    ['a plan without a count', plan({ ...every3, interval_count: null }), '$49.00 a month'],
    ['both parts', { ...plan({}), package: second }, '$19.00 a month, plus $49.00 once'],
    [
      'both parts, every 3 months',
      { ...plan({}), package: { ...second, recurring_interval_count: 3 } },
      '$19.00 every 3 months, plus $49.00 once',
    ],
    [
      'a second part of nothing',
      { ...plan({}), package: { ...second, recurring_amount_cents: 0 } },
      '$49.00',
    ],
    ['a large price', plan({ price_cents: 123456 }), '$1,234.56'],
    ['another currency', plan({ currency: 'eur' }), '49.00 EUR'],
  ])('%s reads as on the pay page', async (_name, row, price) => {
    expect(line((await mailFor(row)).html)).toBe(
      `You started to buy Strength Plan for ${price}. You can finish it here:`,
    );
  });

  it.each([
    ['nothing was kept', { checkout: { package_snapshot: null } }],
    ['no price', plan({ price_cents: undefined })],
    ['a price that is no number', plan({ price_cents: '4900' })],
    ['a price of nothing', plan({ price_cents: 0 })],
    ['a plan without its period', plan({ billing_type: 'recurring', interval: null })],
  ])('%s: the sentence has no price', async (_name, row) => {
    expect(line((await mailFor(row)).html)).toBe(
      'You started to buy Strength Plan. You can finish it here:',
    );
  });

  it('names the package as it was at the checkout, else as it is now', async () => {
    const now = { package: { name: 'New Name' } };
    expect(line((await mailFor({ ...plan({}), ...now })).html)).toContain('buy Strength Plan for');
    expect(line((await mailFor({ ...plan({ name: undefined }), ...now })).html)).toContain(
      'buy New Name for',
    );
  });

  it('shows an html sign in a name as text', async () => {
    const { html } = await mailFor(plan({ name: '<b>Lift</b> & Run' }));
    expect(html).toContain('<strong>&lt;b&gt;Lift&lt;/b&gt; &amp; Run</strong> for');
  });

  it('sends nothing when no checkout is open', async () => {
    const past = new Date('2026-10-22T17:59:00Z');
    for (const checkout of [{ status: 'converted' }, { expires_at: past }]) {
      const world = opened(unfinishedCheckout({ checkout }));
      await expect(world.send()).resolves.toEqual({ sent: true });
      expect(world.mails).toEqual([]);
    }
  });

  const sentRow = (n: number, row: Record<string, unknown> = {}) => ({
    id: `row-${n}`,
    idempotency_key: `checkout-recovery:earlier:${n}`,
    template_key: 'checkout-unfinished',
    recipient_email: BUYER,
    created_at: new Date('2026-10-22T17:10:00Z'),
    ...row,
  });
  it.each([
    ['of this email', {}, 0],
    ['sent before the release, under the old template', { template_key: 'payment-reminder' }, 0],
    ['more than an hour old', { created_at: new Date('2026-10-22T16:59:00Z') }, 1],
    ['to another buyer', { recipient_email: 'kim@example.com' }, 1],
  ])('three in the last hour %s', async (_name, row, sent) => {
    const world = opened(unfinishedCheckout());
    world.db.emailSendLog.rows.push(...[1, 2, 3].map((n) => sentRow(n, row)));
    await expect(world.send()).resolves.toEqual({ sent: true });
    expect(world.mails).toHaveLength(sent);
  });

  it('counts only the emails of this service, and lets a third one go', async () => {
    const world = opened(unfinishedCheckout());
    const other = { idempotency_key: 'dunning:other', template_key: 'payment-reminder' };
    world.db.emailSendLog.rows.push(sentRow(1), sentRow(2), sentRow(3, other));
    await world.send();
    expect(world.mails).toHaveLength(1);
  });

  it('two in one minute are one email, under the key it always had', async () => {
    const world = opened(unfinishedCheckout());
    await world.send();
    await world.send();
    expect(world.mails).toHaveLength(1);
    const minute = Date.parse('2026-10-22T18:00:00Z') / 60_000;
    expect(world.db.emailSendLog.rows).toMatchObject([
      { idempotency_key: `checkout-recovery:checkout-1:${minute}`, recipient_email: BUYER },
    ]);
    clockAt('2026-10-22T18:01:00Z');
    await world.send();
    expect(world.mails).toHaveLength(2);
  });
});

it('a payment reminder outside the four steps says that the payment failed', async () => {
  process.env.FEATURE_DUNNING_V2 = 'false';
  const db = new StatefulPrisma();
  for (const name of ['user', 'clientPurchase', 'dunningState', 'dunningAttempt']) db.model(name);
  db.user.rows.push({ id: 'client-1', email: 'kim@example.com', name: 'Kim' });
  db.clientPurchase.rows.push({ id: 'purchase-1', client_user_id: 'client-1', currency: 'usd' });
  db.dunningState.rows.push({
    id: 'state-1',
    purchase_id: 'purchase-1',
    status: 'active',
    step_index: 0,
    last_failed_amount_cents: 4900,
  });
  const box = opened(mailbox(db));
  const stripe = partialDouble<StripeConnectApiService>();
  await new DunningService(box.prisma, stripe, box.email).adminTriggerImmediate('purchase-1');
  expect(db.emailSendLog.rows).toMatchObject([{ template_key: 'payment-reminder-soft' }]);
  expect(mailText(box.mails[0].html).join(' ')).toMatch(/your most recent payment of \$49\.00/);
  expect(box.mails[0].html).not.toContain('will renew on');
});
