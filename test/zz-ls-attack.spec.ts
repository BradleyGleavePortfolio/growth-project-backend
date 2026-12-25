import { EmailTemplateKey } from '../src/email/email.types';
import { chargeQuote, isRecurringPackage } from '../src/checkout/checkout.service';
import { packageTrialDays, planPriceFor } from '../src/checkout/subscription-plan';
import { payPageTerms } from '../src/storefront/pay-page.html';
import { hrefs } from './support/nudge-email-harness';
import { BUYER, clockAt, failedPlanPayment, mailText, unfinishedCheckout } from './support/money-emails';

const LOGIN = 'https://billing.stripe.com/p/login/test_page';
const KEY = 'STRIPE_CUSTOMER_PORTAL_LOGIN_URL';
const worlds: Array<{ restore: () => void }> = [];
const open = <T extends { restore: () => void }>(w: T): T => (worlds.push(w), w);
beforeEach(() => {
  delete process.env[KEY];
  clockAt('2026-10-22T18:00:00Z');
});
afterEach(() => {
  worlds.splice(0).forEach((w) => w.restore());
  jest.useRealTimers();
  delete process.env[KEY];
});
const show = (name: string, v: unknown) => process.stdout.write(`SEEN ${name} | ${JSON.stringify(v)}\n`);
const coachMail = async (coach = {}, invoice = {}) => {
  const w = open(failedPlanPayment(coach));
  await w.send(invoice);
  return w;
};
const buyerMail = async (row = {}) => {
  const w = open(unfinishedCheckout(row));
  await w.send();
  return w;
};

describe('typed text is never html', () => {
  const evil = '<a href="https://evil.example">Win</a> & \'x\' "y" `z` {{billing_portal_url}}';
  it('coach name and the reason of Stripe', async () => {
    const w = await coachMail({ name: evil }, { last_payment_error: { message: evil } });
    expect(hrefs(w.mails[0].html)).toEqual([]);
    expect(w.mails[0].html).not.toMatch(/<a\b/);
    show('coach', mailText(w.mails[0].html));
  });
  it('buyer name and package name', async () => {
    const w = await buyerMail({ checkout: { guest_name: evil, package_snapshot: { name: evil, price_cents: 4900, currency: 'usd', billing_type: 'one_time' } } });
    expect(hrefs(w.mails[0].html)).toHaveLength(1);
    expect(w.mails[0].html).not.toContain('<a href="https://evil');
    show('buyer', mailText(w.mails[0].html));
  });
});

describe('the login address', () => {
  it.each([
    ['a space inside', 'https://billing.stripe.com/p/login/te st'],
    ['two lines', `${LOGIN}\nhttps://evil.example`],
    ['a quote', `${LOGIN}"onclick="x`],
    ['no page at the end', 'https://billing.stripe.com/p/login/'],
    ['the address inside another one', `https://evil.example/?u=${LOGIN}`],
    ['another host', 'https://billing.stripe.com.evil.example/p/login/x'],
    ['user part', 'https://billing.stripe.com@evil.example/p/login/x'],
    ['a session', 'https://billing.stripe.com/p/session/live_x'],
    ['capitals', 'HTTPS://BILLING.STRIPE.COM/p/login/x'],
  ])('%s', async (name, value) => {
    process.env[KEY] = value;
    const w = await coachMail();
    const raw = [...w.mails[0].html.matchAll(/href="([^"]*)"/g)].map((m) => m[1]);
    show(`login ${name}`, raw);
    for (const h of raw) expect(h.startsWith('https://billing.stripe.com/p/login/')).toBe(true);
    expect(w.mails).toHaveLength(1);
  });
  it.each([
    ['a space inside', 'https://billing.stripe.com/p/login/te st'],
    ['no page at the end', 'https://billing.stripe.com/p/login/'],
  ])('GAP: %s gives no button', async (_n, value) => {
    process.env[KEY] = value;
    expect(hrefs((await coachMail()).mails[0].html)).toEqual([]);
  });
});

describe('odd data of the invoice still sends one email', () => {
  it.each([
    ['no amount', { amount_due: undefined }],
    ['nothing due', { amount_due: 0 }],
    ['yen', { amount_due: 4900, currency: 'jpy' }],
    ['currency null', { currency: null }],
    ['reason empty', { last_payment_error: { message: '' } }],
    ['reason without words', { last_payment_error: {} }],
    ['error null', { last_payment_error: null }],
  ])('%s', async (name, invoice) => {
    const w = await coachMail({}, invoice);
    expect(w.mails).toHaveLength(1);
    show(`invoice ${name}`, mailText(w.mails[0].html).slice(2, 4));
  });
  it('names of blanks', async () => {
    const w = await coachMail({ name: '   ' });
    show('coach of blanks', mailText(w.mails[0].html)[1]);
    expect(w.mails[0].html).not.toMatch(/undefined|null|NaN/);
  });
  it('a zone the coach gave on the phone goes first, a broken one is passed over', async () => {
    const w = open(failedPlanPayment({ zone: 'America/New_York' }));
    w.db.notificationPreferences.rows.push({ user_id: 'coach-1', timezone: 'Asia/Tokyo', timezone_updated_at: new Date() });
    await w.send();
    expect(mailText(w.mails[0].html)[2]).toContain('October 23, 2026');
    const b = open(failedPlanPayment({ zone: 'Mars/Base' }));
    await b.send();
    expect(b.mails).toHaveLength(1);
    expect(mailText(b.mails[0].html)[2]).toContain('October 22, 2026');
  });
});

describe('how many', () => {
  it('two deliveries of one event at one time are one email, and a key of before the release holds', async () => {
    const w = open(failedPlanPayment());
    await Promise.allSettled([w.send(), w.send()]);
    expect(w.mails).toHaveLength(1);
    const old = open(failedPlanPayment());
    old.db.emailSendLog.rows.push({ id: 'old', idempotency_key: 'billing-payment-failed:evt_1', template_key: 'payment-failed', recipient_email: 'sam@example.com', created_at: new Date() });
    await old.send();
    expect(old.mails).toHaveLength(0);
  });
  it('a provider that is down does not fail the event, nor the answer to the buyer', async () => {
    const w = open(failedPlanPayment());
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('down'));
    await expect(w.send()).resolves.toBeDefined();
    const u = open(unfinishedCheckout());
    jest.spyOn(global, 'fetch').mockRejectedValue(new Error('down'));
    await expect(u.send()).resolves.toEqual({ sent: true });
  });
  it('a link asked for in the minute of the release, sent by the old template, is not sent twice', async () => {
    const w = open(unfinishedCheckout());
    const minute = Math.floor(Date.now() / 60_000);
    w.db.emailSendLog.rows.push({ id: 'old', idempotency_key: `checkout-recovery:checkout-1:${minute}`, template_key: 'payment-reminder', recipient_email: BUYER, created_at: new Date() });
    await w.send();
    expect(w.mails).toHaveLength(0);
  });
  it('two old and one new, then a fourth in capitals: no more than three', async () => {
    const w = open(unfinishedCheckout());
    for (const n of [1, 2]) w.db.emailSendLog.rows.push({ id: `o${n}`, idempotency_key: `checkout-recovery:old:${n}`, template_key: 'payment-reminder', recipient_email: BUYER, created_at: new Date('2026-10-22T17:30:00Z') });
    await w.send(BUYER.toUpperCase());
    clockAt('2026-10-22T18:02:00Z');
    await w.send(BUYER.toUpperCase());
    expect(w.mails).toHaveLength(1);
  });
});

describe('odd data of the checkout still sends one email', () => {
  it.each([
    ['snapshot is text', 'x'],
    ['snapshot is a list', []],
    ['currency null', { name: 'P', price_cents: 4900, currency: null, billing_type: 'one_time' }],
    ['below zero', { name: 'P', price_cents: -5, currency: 'usd', billing_type: 'one_time' }],
    ['count as text', { name: 'P', price_cents: 4900, currency: 'usd', billing_type: 'recurring', interval: 'month', interval_count: '3' }],
    ['period empty', { name: 'P', price_cents: 4900, currency: 'usd', billing_type: 'recurring', interval: '', interval_count: 1 }],
    ['a week', { name: 'P', price_cents: 4900, currency: 'usd', billing_type: 'recurring', interval: 'week', interval_count: 2 }],
    ['a free trial', { name: 'P', price_cents: 4900, currency: 'usd', billing_type: 'recurring', interval: 'month', interval_count: 1, trial_days: 7 }],
    ['name of blanks', { name: '  ', price_cents: 4900, currency: 'usd', billing_type: 'one_time' }],
  ])('%s', async (name, package_snapshot) => {
    const w = await buyerMail({ checkout: { package_snapshot } });
    expect(w.mails).toHaveLength(1);
    expect(w.mails[0].html).not.toMatch(/undefined|null|NaN/);
    show(`checkout ${name}`, mailText(w.mails[0].html)[2]);
  });
});

it('the price is the one of the pay page, for every shape a package can have', async () => {
  let n = 0;
  const odd: string[] = [];
  for (const amount_cents of [1999, 4900, 123456, 100000000])
    for (const own of [null, ['week', 1], ['month', 1], ['month', 3], ['year', 1], ['year', 2]] as const)
      for (const two of [null, [1999, 'week', 1], [2500, 'month', 6], [120000, 'year', 1]] as const) {
        if (own && two) continue;
        const pkg: any = {
          amount_cents, currency: 'usd', billing_type: own ? 'recurring' : 'one_time', interval: own?.[0] ?? null, interval_count: own?.[1] ?? 1,
          recurring_amount_cents: two?.[0] ?? null, recurring_interval: two?.[1] ?? null, recurring_interval_count: two?.[2] ?? null, trial_days: 0,
        };
        const trial = packageTrialDays(pkg);
        const quote = chargeQuote(pkg, trial);
        const plan = isRecurringPackage(pkg) ? planPriceFor(pkg, trial) : null;
        const page = payPageTerms({ due_today_cents: quote.due_today_cents, trial_days: null, recurring: plan && { ...plan, next_charge_at: quote.first_charge_at } } as any).price;
        const { mails } = await buyerMail({
          checkout: { package_snapshot: { name: 'P', price_cents: amount_cents, currency: 'usd', billing_type: pkg.billing_type, interval: pkg.interval, interval_count: pkg.interval_count } },
          package: { recurring_amount_cents: pkg.recurring_amount_cents, recurring_interval: pkg.recurring_interval, recurring_interval_count: pkg.recurring_interval_count },
        });
        const said = mailText(mails[0].html)[2].replace(/^You started to buy P for /, '').replace(/\. You can finish it here:$/, '');
        n += 1;
        if (said !== (plan ? page : page.replace(/ once$/, ''))) odd.push(`${said} <> ${page}`);
      }
  show('shapes', n);
  expect(odd).toEqual([]);
});

it('every branch of both templates has no empty place', () => {
  const w = open(failedPlanPayment());
  const pick = (all: Record<string, string>) => {
    const keys = Object.keys(all);
    return Array.from({ length: 1 << keys.length }, (_, i) => Object.fromEntries(keys.filter((_k, b) => i & (1 << b)).map((k) => [k, all[k]])));
  };
  let n = 0;
  const look = (key: any, data: Record<string, unknown>) => {
    const { html } = w.email.render(key, data);
    n += 1;
    expect(html).not.toMatch(/<strong>\s*<\/strong>|href=""| {2}(for|on|did)| \.|\bof\s+for\b/);
    for (const l of mailText(html)) expect(l).not.toMatch(/ {2}| ,| \./);
  };
  for (const d of pick({ recipient_name: 'Sam', failure_reason: 'Expired.', billing_portal_url: LOGIN })) look(EmailTemplateKey.PAYMENT_FAILED, { amount_display: '$1.00', attempted_at: 'May 1, 2027', ...d });
  for (const d of pick({ recipient_name: 'Alex', amount_display: '$1.00' })) look(EmailTemplateKey.CHECKOUT_UNFINISHED, { package_name: 'P', resume_url: LOGIN, ...d });
  expect(n).toBe(12);
});
