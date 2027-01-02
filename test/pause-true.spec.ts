// PAUSE-TRUE: a coach pauses a client's billing and reads "Nothing is charged while it is paused". The client read
// "Next charge of $99.00 a month on February 10" and "Renews Feb 10" all the same: the pause was kept nowhere. These
// walk the real services over one purchase and one Stripe double that holds the pause, as Stripe does.
import type { CoachPackage, User } from '@prisma/client';
import { CheckoutService } from '../src/checkout/checkout.service';
import { ClientBillingService } from '../src/checkout/client-billing.service';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { CoachClientPaymentsService } from '../src/checkout/coach-client-payments.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { DunningService } from '../src/checkout/dunning.service';
import { COACH_ACCOUNT_HOLD_REASON } from '../src/checkout/dunning-v2/coach-account-hold';
import { planView } from '../src/checkout/subscription-plan';
import { makeCheckoutHelpers, makeFakePrisma } from './support/b-recur-fakes';
import { FakePrisma } from './support/dunning-v2-fake-prisma';
import { FakeStripeBilling } from './support/fake-stripe-billing';

const DAY = 86_400;
const NOW = Math.floor(Date.now() / 1000);
const END = NOW + 20 * DAY;
const iso = (s: number) => new Date(s * 1000).toISOString();
const PAUSED = { behavior: 'void', resumes_at: null };
const NO_END = new Date('9999-12-31T00:00:00Z');
const KEY = '22222222-2222-4222-8222-222222222222';
const COACH = { id: 'coach', role: 'coach' } as unknown as User;
let seq = 0;

function world(over: Record<string, unknown> = {}) {
  const db = makeFakePrisma();
  db._packages.push({ id: 'pkg', name: 'Monthly coaching', billing_type: 'recurring', interval: 'month', interval_count: 1 });
  db._purchases.push({
    id: 'p1', package_id: 'pkg', client_user_id: 'client', coach_user_id: 'coach', amount_cents: 9900, currency: 'usd',
    billing_type: 'recurring', stripe_subscription_id: 'sub_1', stripe_checkout_session_id: 'sub_1', stripe_customer_id: 'cus_1',
    status: 'active', entitlement_active: true, trial_days: null, trial_started_at: null, trial_ends_at: null,
    current_period_end: new Date(END * 1000), access_expires_at: new Date((END + DAY) * 1000), cancel_at_period_end: false,
    canceled_at: null, last_error: null, source: null, checkout_terms: null, idempotency_key: 'k', card_on_file: true,
    billing_paused_until: null, created_at: new Date(1), updated_at: new Date(1),
    // The coach's view reads these with the row.
    package: { name: 'Monthly coaching' }, settlements: [], refunds: [],
    ...over,
  });
  const live: Record<string, unknown> = {
    id: 'sub_1', status: 'active', customer: 'cus_1', current_period_end: END, cancel_at_period_end: false,
    default_payment_method: 'pm_1', pause_collection: null,
  };
  const read = jest.fn(async () => ({ ...live }));
  const stripe: any = {
    retrieveSubscription: read,
    retrieveSubscriptionForCheckout: jest.fn(async () => ({ ...live })),
    pauseSubscriptionCollection: jest.fn(async () => ({ ...Object.assign(live, { pause_collection: { ...PAUSED } }) })),
    resumeSubscriptionCollection: jest.fn(async () => ({ ...Object.assign(live, { pause_collection: null }) })),
    resumeSubscription: jest.fn(async () => ({ ...Object.assign(live, { cancel_at_period_end: false }) })),
  };
  db.packageTrialConflict = { findMany: jest.fn(async () => []) };
  db.user.findMany = jest.fn(async () => []); // nobody has moved away
  const any = {} as any;
  const handler = new CheckoutWebhookHandlerService(db, stripe);
  const plans = new SubscriptionCheckoutService(db, stripe, any, { ready: true } as any, any, makeCheckoutHelpers(db) as any);
  const shop = Reflect.construct(CheckoutService, [db, stripe, {}, { ready: true }, {}, {}]) as CheckoutService;
  const coach = new CoachClientPaymentsService(db, stripe, any, any, { resolveHeadCoachId: async () => null } as any,
    { write: async () => undefined } as any);
  const notice = (object = live) => {
    seq += 1;
    return { id: `evt_${seq}`, type: 'customer.subscription.updated', data: { object: { ...object } } };
  };
  return {
    db, stripe, live, read, handler, plans, coach,
    row: () => db._purchases[0],
    notice,
    /** As the webhook route does it: Stripe is read first, then the notice is written. */
    deliver: async (e = notice()) => handler.handle(e, db, await handler.prefetchForOuterTx(e)),
    plan: async () => (await plans.listPlans('client'))[0],
    bought: async () => (await shop.listForClient('client')).items[0],
  };
}

describe('PAUSE-TRUE: the client reads the pause', () => {
  it('the coach pauses: no next charge and no renewal date, the plan is marked paused; taking it off brings the date back', async () => {
    const w = world();
    expect(await w.plan()).toMatchObject({ state: 'active', next_charge_at: iso(END), billing_paused: false });
    await w.coach.pause(COACH, 'client', 'p1', KEY);
    expect(await w.plan()).toMatchObject({
      state: 'active', entitlement_active: true, next_charge_at: null, billing_paused: true, can_cancel: true,
      // Phones 11 and 12 say "Renews at $99.00 a month." of a plan without a next charge: the name above it says the rest.
      package_name: 'Monthly coaching. Billing is paused. Nothing is charged.', plan_name: 'Monthly coaching',
    });
    // Phones 11 and 12 build "Renews ..." from current_period_end and, without it, "Access until ..." from the other.
    expect(await w.bought()).toMatchObject({
      status: 'active', entitlement_active: true, current_period_end: null, access_expires_at: null, billing_paused: true,
    });
    await w.coach.resume(COACH, 'client', 'p1', KEY);
    expect(await w.plan()).toMatchObject({ next_charge_at: iso(END), billing_paused: false, package_name: 'Monthly coaching' });
    expect((await w.bought()).current_period_end).toEqual(new Date(END * 1000));
    // Access itself was never touched.
    expect(w.row()).toMatchObject({ status: 'active', entitlement_active: true, access_expires_at: new Date((END + DAY) * 1000) });
  });

  it('what is kept stays on the server', async () => {
    const w = world();
    await w.coach.pause(COACH, 'client', 'p1', KEY);
    expect(JSON.stringify([await w.plan(), await w.bought(), (await w.coach.list(COACH, 'client')).plans])).not.toContain('billing_paused_until');
  });

  it("paused in Stripe's own pages: the notice keeps it, also twice; off again the same way", async () => {
    const w = world({ billing_paused_until: new Date(0) });
    w.live.pause_collection = { ...PAUSED };
    const e = w.notice();
    await w.deliver(e);
    await w.deliver(e);
    expect(await w.plan()).toMatchObject({ next_charge_at: null, billing_paused: true });
    w.live.pause_collection = null;
    await w.deliver();
    expect(await w.plan()).toMatchObject({ next_charge_at: iso(END), billing_paused: false });
  });

  it('a pause notice that comes after the pause was taken off changes nothing: Stripe is read, not the letter', async () => {
    const w = world({ billing_paused_until: new Date(0) });
    const late = w.notice({ ...w.live, pause_collection: { ...PAUSED } });
    await w.deliver(late);
    expect(await w.plan()).toMatchObject({ next_charge_at: iso(END), billing_paused: false });
  });

  it('the coach pauses while an older notice is being written: the next look asks Stripe again', async () => {
    const w = world({ billing_paused_until: new Date(0) });
    const e = w.notice();
    const before = await w.handler.prefetchForOuterTx(e); // read while it still bills
    await w.coach.pause(COACH, 'client', 'p1', KEY);
    await w.handler.handle(e, w.db, before);
    expect(await w.plan()).toMatchObject({ next_charge_at: null, billing_paused: true });
  });

  it('a renewal notice while it is paused moves the access on, and the next date after the pause is the new one', async () => {
    const w = world();
    await w.coach.pause(COACH, 'client', 'p1', KEY);
    w.live.current_period_end = END + 30 * DAY;
    await w.deliver();
    expect(w.row()).toMatchObject({ current_period_end: new Date((END + 30 * DAY) * 1000), access_expires_at: new Date((END + 31 * DAY) * 1000) });
    expect(await w.plan()).toMatchObject({ next_charge_at: null, billing_paused: true });
    await w.coach.resume(COACH, 'client', 'p1', KEY);
    expect(await w.plan()).toMatchObject({ next_charge_at: iso(END + 30 * DAY), billing_paused: false });
  });

  it('a pause with an end: over before the next charge, that charge comes and is named; after it, none is', async () => {
    const w = world({ billing_paused_until: new Date(0) });
    w.live.pause_collection = { behavior: 'void', resumes_at: END - 5 * DAY };
    await w.deliver();
    expect(await w.plan()).toMatchObject({ next_charge_at: iso(END), billing_paused: false });
    w.live.pause_collection = { behavior: 'void', resumes_at: END + 5 * DAY };
    await w.deliver();
    expect(await w.plan()).toMatchObject({ next_charge_at: null, billing_paused: true });
    // The period that follows ends after the pause: its charge comes, without another word from Stripe.
    w.row().current_period_end = new Date((END + 30 * DAY) * 1000);
    expect(await w.plan()).toMatchObject({ next_charge_at: iso(END + 30 * DAY), billing_paused: false });
  });

  it('a plan from before this release: the first look asks Stripe once and keeps the answer', async () => {
    const w = world();
    w.live.pause_collection = { ...PAUSED };
    expect(await w.bought()).toMatchObject({ current_period_end: null, billing_paused: true });
    expect(await w.plan()).toMatchObject({ next_charge_at: null, billing_paused: true });
    expect(w.read).toHaveBeenCalledTimes(1);
    expect(w.row().billing_paused_until).toBeInstanceOf(Date);
  });

  it('a plan from before this release and Stripe does not answer: no date and no mark, and the next look asks again', async () => {
    const w = world();
    w.read.mockRejectedValueOnce(new Error('down')).mockRejectedValueOnce(new Error('down'));
    expect(await w.plan()).toMatchObject({ state: 'active', next_charge_at: null, billing_paused: false });
    expect(await w.bought()).toMatchObject({ current_period_end: null, billing_paused: false });
    expect(await w.plan()).toMatchObject({ next_charge_at: iso(END), billing_paused: false });
  });

  it("the coach's look keeps a pause set before this release", async () => {
    const w = world();
    w.live.pause_collection = { ...PAUSED };
    expect((await w.coach.list(COACH, 'client')).plans[0]).toMatchObject({ billing: 'paused' });
    w.read.mockRejectedValue(new Error('down'));
    expect(await w.plan()).toMatchObject({ next_charge_at: null, billing_paused: true });
  });

  it('a payment that failed before the pause is still owed: nobody reads "Nothing is charged", and no next charge is named', async () => {
    const w = world({ status: 'past_due' });
    Object.assign(w.live, { status: 'past_due', pause_collection: { ...PAUSED } });
    await w.deliver();
    expect(await w.plan()).toMatchObject({ state: 'past_due', next_charge_at: null, billing_paused: false });
    expect((await w.bought()).billing_paused).toBe(false);
  });

  it("a renewal held on the coach's own account is charged once that is ready: it is not told that nothing is", async () => {
    const held = { dunning: { status: 'active', last_failure_reason: COACH_ACCOUNT_HOLD_REASON } };
    const w = world({ status: 'past_due', billing_paused_until: NO_END, ...held });
    expect(await w.plan()).toMatchObject({ state: 'active', next_charge_at: null, billing_paused: false, package_name: 'Monthly coaching' });
    expect(await w.bought()).toMatchObject({ status: 'active', current_period_end: null, billing_paused: false });
  });

  it('a pause notice beside another write of the plan is kept, and that write stands', async () => {
    const w = world({ billing_paused_until: new Date(0) });
    w.live.pause_collection = { ...PAUSED };
    const e = w.notice();
    const before = await w.handler.prefetchForOuterTx(e);
    w.row().current_period_end = new Date((END + 30 * DAY) * 1000); // a renewal written meanwhile
    expect(await w.handler.handle(e, w.db, before)).toMatchObject({ reason: 'subscription_unchanged' });
    expect(w.row().current_period_end).toEqual(new Date((END + 30 * DAY) * 1000));
    expect(await w.plan()).toMatchObject({ next_charge_at: null, billing_paused: true });
  });

  it("the notice of a trial's end keeps a pause from before this release, so the reminder's sweep knows it too", async () => {
    const w = world({ status: 'trialing', trial_days: 7 });
    const sub = { ...w.live, status: 'trialing', trial_end: END, pause_collection: { ...PAUSED } };
    await w.handler.handle({ id: 'evt_end', type: 'customer.subscription.trial_will_end', data: { object: sub } }, w.db);
    expect(w.row().billing_paused_until).toEqual(NO_END);
  });

  it('a payment after which Stripe bills again takes a pause kept from before off; one that is still on stays', async () => {
    const w = world({ status: 'past_due', billing_paused_until: NO_END });
    const paid = () =>
      w.deliver({ ...w.notice({ id: 'in_1', subscription: 'sub_1', amount_paid: 9900, currency: 'usd' }), type: 'invoice.paid' });
    w.live.pause_collection = { ...PAUSED };
    await paid();
    expect(await w.plan()).toMatchObject({ state: 'active', next_charge_at: null, billing_paused: true });
    w.live.pause_collection = null;
    await paid();
    expect(await w.plan()).toMatchObject({ state: 'active', next_charge_at: iso(END), billing_paused: false });
  });

  it('the same when the client pays in the app, before any notice comes', async () => {
    const db = new FakePrisma();
    const stripe = new FakeStripeBilling();
    const api = stripe as any;
    stripe.customers.set('cus_1', { id: 'cus_1', default_payment_method: 'pm_old' });
    const sub = {
      id: 'sub_1', status: 'past_due', customer: 'cus_1', current_period_end: END, default_payment_method: 'pm_old',
      cancel_at_period_end: false, latest_invoice: null, pause_collection: null,
    };
    stripe.subs.set('sub_1', sub);
    stripe.addCard('pm_new', 'ok', '4242');
    stripe.addInvoice({ id: 'in_1', subscription: 'sub_1', amount_due: 9900, created: NOW });
    db.seed('user', { id: 'client', name: 'Pia Ellison', role: 'student' });
    db.seed('connectCustomer', { id: 'cc', client_user_id: 'client', stripe_customer_id: 'cus_1' });
    db.seed('clientPurchase', { ...world({ status: 'past_due', billing_paused_until: NO_END }).row() });
    const billing = new ClientBillingService(db.client(), api, new DunningService(db.client(), api));
    const before = process.env.STRIPE_PUBLISHABLE_KEY;
    process.env.STRIPE_PUBLISHABLE_KEY = 'pk_test_pause';
    try {
      const { setup_intent_id } = await billing.createCardSetup('client', KEY);
      stripe.confirmSetupIntentInSheet(setup_intent_id, 'pm_new');
      const { lines } = await billing.getPaymentQuote('client');
      expect(await billing.confirmCardUpdate('client', setup_intent_id, lines)).toMatchObject({ outcome: 'paid' });
    } finally {
      if (before === undefined) delete process.env.STRIPE_PUBLISHABLE_KEY;
      else process.env.STRIPE_PUBLISHABLE_KEY = before;
    }
    expect(db.find('clientPurchase', { id: 'p1' })).toMatchObject({ status: 'active', billing_paused_until: new Date(0) });
  });

  it('the client ends the plan while it is paused: it says when it ends; kept again, it is paused still', async () => {
    const w = world();
    await w.coach.pause(COACH, 'client', 'p1', KEY);
    w.live.cancel_at_period_end = true;
    await w.deliver();
    expect(await w.plan()).toMatchObject({ next_charge_at: null, access_ends_at: iso(END), billing_paused: false, can_resume: true });
    expect(await w.bought()).toMatchObject({ current_period_end: new Date(END * 1000), billing_paused: false });
    expect(await w.plans.resumePlan('client', 'p1', KEY)).toMatchObject({ next_charge_at: null, billing_paused: true });
  });

  it('a free trial paused in Stripe: the charge at its end is not named', () => {
    const row = { ...world().row(), status: 'trialing', trial_days: 7, billing_paused_until: new Date((END + DAY) * 1000) };
    expect(planView(row, { name: 'x' } as CoachPackage)).toMatchObject({
      state: 'trialing', next_charge_at: null, trial_ends_at: null, billing_paused: true,
    });
  });
});
