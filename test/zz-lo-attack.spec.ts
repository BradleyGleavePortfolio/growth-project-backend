import { spawnSync } from 'child_process';
import { chargeQuote, isRecurringPackage } from '../src/checkout/checkout.service';
import { packageTrialDays, planPriceFor } from '../src/checkout/subscription-plan';
import { payPageTerms } from '../src/storefront/pay-page.html';
import { clockAt, failedPlanPayment, mailText, unfinishedCheckout } from './support/money-emails';
import { hrefs } from './support/nudge-email-harness';

const LOGIN = 'https://billing.stripe.com/p/login/test_page';
const out: string[] = [];
const show = (title: string, mail: { subject: string; html: string; to: string }) =>
  out.push(`MAIL | ${title}\n  to ${mail.to} | subject: ${mail.subject}\n${mailText(mail.html).map((l) => `  > ${l}`).join('\n')}\n  links: ${hrefs(mail.html).join(' ') || 'none'}`);
afterEach(() => { jest.useRealTimers(); delete process.env.STRIPE_CUSTOMER_PORTAL_LOGIN_URL; });
afterAll(() => { process.stdout.write(`\n${out.join('\n')}\n`); });

describe('LO: the coach at 9:30 in the evening in New York', () => {
  for (const link of [true, false]) for (const reason of ['Your card has expired.', undefined]) {
    it(`link ${link}, reason ${reason}`, async () => {
      clockAt('2026-10-23T01:30:00Z');
      if (link) process.env.STRIPE_CUSTOMER_PORTAL_LOGIN_URL = LOGIN;
      const w = failedPlanPayment({ name: 'Sam Lee' });
      w.db.notificationPreferences.rows.push({ user_id: 'coach-1', timezone: 'America/New_York', timezone_updated_at: new Date() });
      await w.send(reason ? { last_payment_error: { message: reason } } : {});
      w.restore();
      show(`coach, 9:30 PM New York, link ${link}, reason ${reason}`, w.mails[0]);
      const text = mailText(w.mails[0].html).join('\n');
      expect(text).toContain('$49.00');
      expect(text).toContain('on October 22, 2026.');
      expect(hrefs(w.mails[0].html)).toEqual(link ? [LOGIN] : []);
      expect(text.includes('The reason given')).toBe(!!reason);
      expect(text).not.toMatch(/undefined|null|NaN|\{\{| {2}/);
    });
  }
  it.each([['the address as the name', 'sam@example.com'], ['spaces as the name', '  '], ['an html name', '<i>Sam</i>']])('%s', async (_t, name) => {
    clockAt('2026-10-23T01:30:00Z');
    const w = failedPlanPayment({ name });
    await w.send();
    w.restore();
    out.push(`NAME | ${JSON.stringify(name)} reads ${JSON.stringify(mailText(w.mails[0].html)[1])} | html ${w.mails[0].html.match(/<p>Hi[^\n]*/)?.[0]}`);
  });
  it('an invoice without an amount', async () => {
    const w = failedPlanPayment();
    await w.send({ amount_due: undefined });
    w.restore();
    out.push(`AMOUNT | none in the event reads ${mailText(w.mails[0].html)[2]}`);
  });
});

const base = { id: 'p', name: 'Strength Plan', amount_cents: 4900, currency: 'usd', billing_type: 'one_time', interval: null, interval_count: 1, trial_days: 0, recurring_amount_cents: null, recurring_interval: null, recurring_interval_count: null };
const cases: Record<string, unknown>[] = [
  {}, { amount_cents: 50 }, { amount_cents: 123456 }, { amount_cents: 99999999 },
  ...['week', 'month', 'year'].flatMap((interval) => [1, 2, 3, 12].map((interval_count) => ({ billing_type: 'recurring', interval, interval_count }))),
  { billing_type: 'recurring', interval: 'month', trial_days: 14 },
  ...['week', 'month', 'year'].flatMap((recurring_interval) => [null, 1, 3].map((recurring_interval_count) => ({ recurring_amount_cents: 1900, recurring_interval, recurring_interval_count }))),
  { recurring_amount_cents: 0, recurring_interval: 'month', recurring_interval_count: 1 },
  { recurring_amount_cents: 1900, recurring_interval: null },
];
describe('LO: the price of the email is the price of the pay page', () => {
  it.each(cases.map((c) => [JSON.stringify(c), c] as const))('%s', async (title, change) => {
    const pkg = { ...base, ...change } as never as Parameters<typeof chargeQuote>[0];
    const trial = packageTrialDays(pkg);
    const plan = isRecurringPackage(pkg) ? planPriceFor(pkg, trial) : null;
    const quote = chargeQuote(pkg, trial);
    // As storefront.service.ts builds it for the page.
    const terms = payPageTerms({ due_today_cents: quote.due_today_cents, trial_days: trial || null,
      recurring: plan && quote.first_charge_at ? { amount_cents: plan.amount_cents, interval: plan.interval, interval_count: plan.interval_count, one_time_cents: plan.one_time_cents, next_charge_at: quote.first_charge_at } : null } as never);
    // As guest-checkout.service.ts keeps it.
    const w = unfinishedCheckout({ package: { ...pkg, id: 'package-1' }, checkout: { package_snapshot: { name: pkg.name, price_cents: pkg.amount_cents, currency: pkg.currency, billing_type: pkg.billing_type, interval: pkg.interval ?? null, interval_count: pkg.interval_count ?? null, trial_days: trial } } });
    await w.send();
    w.restore();
    const said = mailText(w.mails[0].html)[2];
    out.push(`PRICE | ${title} | page: ${terms.price} | email: ${said}`);
    expect(said).toBe(`You started to buy Strength Plan for ${plan ? terms.price : terms.price.replace(/ once$/, '')}. You can finish it here:`);
  });
  it('a trial, a full name, and a coach who changed the price meanwhile', async () => {
    const w = unfinishedCheckout({ checkout: { guest_name: 'Alex Doe' } });
    await w.send();
    w.restore();
    show('buyer, monthly plan', w.mails[0]);
  });
});

it('LO: the real link: once, twice, after 15 minutes', () => {
  const r = spawnSync('npx', ['ts-node', '--transpile-only', 'lo/real-link.ts'], { encoding: 'utf8', env: { ...process.env, NODE_ENV: 'test' } });
  out.push(r.stdout.split('\n').filter((l) => l.startsWith('LINK')).join('\n') || `LINK none: ${r.stderr.slice(0, 1500)}`);
  expect(r.stdout).toContain('LINK | open at once, then again | +0s | opens c1');
  expect(r.stdout).toContain('LINK | open at once, then again | +1s | refused');
  expect(r.stdout).toContain('LINK | open after 14 min 50 s | +890s | opens c1');
  expect(r.stdout).toContain('LINK | open after 15 min 10 s | +910s | refused');
}, 120000);
