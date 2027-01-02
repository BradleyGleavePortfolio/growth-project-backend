// MONEY-WALK: what "Your plans" says of a plan that is closed. A plan that ten unpaid days closed said
// "Confirming this plan with Stripe. It shows here within a minute." for ever; so did a plan with a free trial
// that a refund or a dispute paused.
import type { ClientPurchase } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { planView } from '../src/checkout/subscription-plan';
import { ConnectModuleState } from '../src/connect/connect.module-state';
import { makeCheckoutHelpers, makeFakePrisma, makeFakeStripe } from './support/b-recur-fakes';
import { partialDouble } from './support/typed-double';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const row = (over: Record<string, unknown>) => ({
  ...{ id: 'pur_1', client_user_id: CLIENT, coach_user_id: COACH, package_id: 'pkg_1' },
  ...{ billing_type: 'recurring', amount_cents: 9950, currency: 'usd', checkout_terms: null },
  ...{ stripe_subscription_id: 'sub_1', status: 'past_due', entitlement_active: false },
  ...{ trial_started_at: null, trial_days: null, cancel_at_period_end: false, canceled_at: null },
  ...{ current_period_end: new Date('2027-06-28T18:31:26Z'), created_at: new Date('2027-02-28') },
  ...over,
});
const view = (over: Record<string, unknown>) => planView(partialDouble<ClientPurchase>(row(over)), null);

describe('MONEY-WALK: a closed plan on Your plans', () => {
  it.each(['past_due', 'unpaid'])('%s without access reads as a payment that failed, and can be ended', (status) => {
    expect(view({ status })).toMatchObject({
      state: 'past_due',
      entitlement_active: false,
      can_cancel: true,
      last_payment_error: 'Your last payment did not go through.',
    });
  });

  it('control: a first payment still on its way is confirming', () => {
    for (const status of ['pending', 'incomplete']) expect(view({ status }).state).toBe('confirming');
  });

  it('a paused plan is not listed, with a free trial or without one; an unpaid one is', async () => {
    const db = makeFakePrisma();
    const trial = { trial_started_at: new Date('2027-05-05'), trial_days: 7 };
    db._purchases.push(
      row({ id: 'unpaid' }),
      row({ id: 'refunded', status: 'refunded', ...trial }),
      row({ id: 'disputed', status: 'disputed', ...trial }),
      row({ id: 'lost', status: 'chargeback_lost', ...trial }),
      row({ id: 'refunded-no-trial', status: 'refunded' }),
      row({ id: 'in-trial', status: 'trialing', entitlement_active: true, ...trial }),
    );
    const service = new SubscriptionCheckoutService(
      db,
      makeFakeStripe(),
      partialDouble({}),
      Object.assign(new ConnectModuleState(), { ready: true }),
      partialDouble({}),
      partialDouble<CheckoutService>(makeCheckoutHelpers(db)),
    );
    const ids = (await service.listPlans(CLIENT)).map((p) => p.purchase_id);
    expect(ids.sort()).toEqual(['in-trial', 'unpaid']);
  });
});
