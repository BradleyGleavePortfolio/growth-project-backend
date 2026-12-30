/**
 * CHECKOUT-LINK-BE: the way back into a checkout goes to the buyer's own inbox. Both routes that
 * ask for it (…/checkout/resume and …/checkout/send-recovery-link) give the same answer for every
 * address, at once; the email goes out behind the answer.
 */
import type { Request, Response } from 'express';
// First: it stands in for `jose`, which the controller loads.
import { BUYER, SHARE, unfinishedCheckout } from './support/money-emails';
import { StorefrontPublicController } from '../src/storefront/storefront-public.controller';

const ROUTES = ['resumeGuestCheckout', 'sendRecoveryLink'] as const;
let world: ReturnType<typeof unfinishedCheckout>;

function open(checkout: Record<string, unknown> = {}) {
  world = unfinishedCheckout({ checkout: { stripe_payment_intent_id: 'pi_1', ...checkout } });
  const limiter = { checkAndIncrement: async () => ({ allowed: true, count: 1 }) };
  const [none, req] = [{} as never, { headers: {}, ip: '203.0.113.7' } as unknown as Request];
  const controller = new StorefrontPublicController(
    none,
    none,
    world.recovery,
    none,
    limiter as never,
    none,
    none,
  );
  return (route: (typeof ROUTES)[number], guest_email: string) =>
    controller[route](SHARE, { guest_email }, req, { setHeader: jest.fn() } as unknown as Response);
}
afterEach(() => world.restore());

describe.each(ROUTES)('the way back into a checkout: %s', (route) => {
  it('the answer is the same for every address', async () => {
    for (const status of ['pending', 'paid']) {
      const ask = open({ status });
      for (const address of [BUYER, 'kim@example.com']) {
        await expect(ask(route, address)).resolves.toEqual({ sent: true });
      }
      world.restore();
    }
  });

  it('the answer waits for no email', async () => {
    const ask = open();
    jest.spyOn(world.recovery, 'mailRecoveryLink').mockReturnValue(new Promise(() => undefined));
    const later = new Promise((done) => setTimeout(done, 200, 'waits'));
    await expect(Promise.race([ask(route, BUYER), later])).resolves.toEqual({ sent: true });
  });

  it('the buyer gets the email with the link', async () => {
    const ask = open();
    await ask(route, BUYER);
    await jest.mocked(world.recovery.mailRecoveryLink).mock.results.at(-1)?.value;
    expect(world.mails).toEqual([expect.objectContaining({ to: BUYER })]);
  });
});
