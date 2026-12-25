import { hrefs } from './support/nudge-email-harness';
import { clockAt, failedPlanPayment, unfinishedCheckout } from './support/money-emails';

const TYPED = '<a href="https://example.com">x</a>';
const KEY = 'STRIPE_CUSTOMER_PORTAL_LOGIN_URL';
beforeEach(() => clockAt('2026-10-22T18:00:00Z'));
afterEach(() => {
  delete process.env[KEY];
  jest.useRealTimers();
});

it('the name of a coach and the reason of Stripe are text', async () => {
  for (const [coach, invoice] of [
    [{ name: TYPED }, {}],
    [{}, { last_payment_error: { message: TYPED } }],
  ]) {
    const world = failedPlanPayment(coach);
    await world.send(invoice);
    world.restore();
    expect(hrefs(world.mails[0].html)).toEqual([]);
  }
});

it('the name of a buyer is text', async () => {
  const world = unfinishedCheckout({ checkout: { guest_name: TYPED } });
  await world.send();
  world.restore();
  expect(hrefs(world.mails[0].html)).toHaveLength(1);
});

it.each(['https://billing.stripe.com/p/login/te st', 'https://billing.stripe.com/p/login/'])(
  'login page %s: no button',
  async (value) => {
    process.env[KEY] = value;
    const world = failedPlanPayment();
    await world.send();
    world.restore();
    expect(hrefs(world.mails[0].html)).toEqual([]);
  },
);
