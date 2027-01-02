/**
 * CLOSED-PLAN-BE (owner, January 2 2027): "A client who stopped paying and comes back later: they pay one month, not all
 * the missed ones." The real webhook handler, dunning services, hourly sweep and card update against the Stripe that
 * remembers (test/support/fake-stripe-billing.ts), with a faked clock: ten unpaid days, two months away, and back.
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { ApprovedInvoiceDto } from '../src/checkout/client-billing.controller';
import {
  ClientBillingService,
  type CardUpdateResult,
  PaidMeanwhileError,
} from '../src/checkout/client-billing.service';
import { CoachClientPaymentsService } from '../src/checkout/coach-client-payments.service';
import { DunningService } from '../src/checkout/dunning.service';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { DunningV2Telemetry } from '../src/checkout/dunning-v2/dunning-v2.telemetry';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { FakePrisma } from './support/dunning-v2-fake-prisma';
import { FakeStripeBilling, type FakeSubscription } from './support/fake-stripe-billing';
import { partialDouble } from './support/typed-double';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';

const DAY = 24 * 60 * 60_000;
const T0 = new Date('2026-10-05T16:00:00.000Z');
const at = (days: number) => new Date(T0.getTime() + days * DAY);
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
const SUB = 'sub_dv2_client';
const PLAN = 'purchase-1';
const LINE = `return_${PLAN}`;
const OK = 'pm_new_ok';
const uuid = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;

// The Stripe that remembers stands in for the whole api service.
const stub = (v: unknown): any => v;

type World = ReturnType<typeof world>;
let seq = 0;

function world(sub: Partial<FakeSubscription> = {}, purchase: Record<string, unknown> = {}) {
  const db = new FakePrisma();
  const prisma = db.client();
  const stripe = new FakeStripeBilling();
  stripe.customers.set('cus_dv2_client', {
    id: 'cus_dv2_client',
    default_payment_method: 'pm_old',
  });
  stripe.subs.set(SUB, {
    ...{ id: SUB, status: 'active', customer: 'cus_dv2_client', default_payment_method: 'pm_old' },
    ...{ current_period_end: sec(at(0)), cancel_at_period_end: false, latest_invoice: null },
    ...{ price: 15000, interval: 'month', ...sub },
  });
  stripe.addCard('pm_old', 'decline', '0341');
  stripe.addCard(OK, 'ok', '4242');
  stripe.addCard('pm_bad', 'decline', '0002');
  stripe.addCard('pm_3ds', 'requires_action', '3155');
  const api = stub(stripe);
  const v2 = new DunningV2Service(prisma, new DunningV2Telemetry(), undefined, api);
  const v1 = new DunningService(prisma, api);
  const handler = new CheckoutWebhookHandlerService(
    ...([prisma, api, undefined, v1, undefined, undefined, undefined, v2] as const),
  );
  const billing = new ClientBillingService(prisma, api, v1, v2, undefined);
  db.seed('user', { id: 'coach-1', name: 'Morgan Coach', role: 'coach' });
  db.seed('user', { id: 'client-1', name: 'Avery Client', role: 'student', coach_id: 'coach-1' });
  db.seed('coachPackage', { id: 'pkg-1', coach_user_id: 'coach-1', billing_type: 'recurring' });
  db.seed('connectCustomer', {
    ...{ id: 'cc-1', client_user_id: 'client-1', stripe_customer_id: 'cus_dv2_client' },
  });
  db.seed('clientPurchase', {
    ...{ id: PLAN, client_user_id: 'client-1', coach_user_id: 'coach-1', package_id: 'pkg-1' },
    ...{ status: 'active', entitlement_active: true, billing_type: 'recurring', currency: 'usd' },
    ...{ amount_cents: 15000, stripe_subscription_id: SUB, cancel_at_period_end: false },
    ...{ access_expires_at: at(0), current_period_end: at(0), canceled_at: null },
    ...{ created_at: at(-60), ...purchase },
  });
  return { db, prisma, stripe, api, v2, handler, billing };
}

const plan = (w: World) => w.db.find('clientPurchase', { id: PLAN }) as Record<string, unknown>;
const cycle = (w: World) =>
  w.db.find('dunningState', { purchase_id: PLAN }) as Record<string, unknown>;
const open = (w: World) => [...w.stripe.invoices.values()].filter((i) => i.status === 'open');
const newest = (w: World) => [...w.stripe.invoices.keys()].pop() ?? '';
const clock = (when: Date) => jest.setSystemTime(when);

/** A Stripe event about the plan, as Stripe has it now unless the test says otherwise. */
async function event(w: World, type: string, object: Record<string, unknown>) {
  const name = type.startsWith('invoice') ? type : 'customer.subscription.updated.past_due';
  const dir = join(__dirname, 'fixtures', 'stripe', 'dunning-v2');
  const raw = JSON.parse(readFileSync(join(dir, `${name}.json`), 'utf8'));
  const data = { ...raw.data, object: { ...raw.data.object, ...object } };
  const out = await w.handler.handle({ ...raw, id: `evt_${(seq += 1)}`, data });
  for (let i = 0; i < 10; i += 1) await new Promise((r) => setImmediate(r));
  return out;
}
const subscriptionNow = (w: World) => event(w, 'subscription', { ...w.stripe.subs.get(SUB) });
const failed = (w: World, id: string) => event(w, 'invoice.payment_failed', { id });
const paid = (w: World, id: string, when: Date) =>
  event(w, 'invoice.paid', { id, status_transitions: { paid_at: sec(when) } });

/** The bill of October 5 fails, and ten days later the sweep closes the plan. */
async function closeIt(w: World) {
  const bill = w.stripe.renew(SUB);
  await subscriptionNow(w);
  await failed(w, bill.id);
  clock(at(10.01));
  expect((await w.v2.runSweep(new Date())).locked).toBe(1);
  await subscriptionNow(w);
  return bill.id;
}

/** Two months away: each period comes due at Stripe, and the sweep runs on. */
async function away(w: World, renewals = 2) {
  for (let i = 1; i <= renewals; i += 1) {
    clock(at(10 + 25 * i));
    w.stripe.renew(SUB);
    await subscriptionNow(w);
    await w.v2.runSweep(new Date());
  }
  clock(at(70));
}

async function comeBack(w: World, card: string, n = 1): Promise<CardUpdateResult> {
  const quote = await w.billing.getPaymentQuote('client-1');
  return confirm(w, await setup(w, card, n), quote.lines);
}
async function setup(w: World, card: string, n: number) {
  const { setup_intent_id } = await w.billing.createCardSetup('client-1', uuid(n));
  w.stripe.confirmSetupIntentInSheet(setup_intent_id, card);
  return setup_intent_id;
}
const confirm = (
  w: World,
  setupId: string,
  lines: Array<{ invoice_id: string; amount_cents: number; currency: string }>,
) => w.billing.confirmCardUpdate('client-1', setupId, lines);

/** Stripe does not answer, or says no. */
const noAnswer = () =>
  new StripeConnectApiError('Stripe API timed out', 503, 'request_timeout', 'api_error');
const refusal = (httpStatus: number, code: string | null) =>
  new StripeConnectApiError('refused', httpStatus, code, 'invalid_request_error');

const expectClosed = (w: World) => {
  expect(plan(w)).toMatchObject({ status: 'past_due', entitlement_active: false });
  expect(cycle(w)).toMatchObject({ status: 'active', locked_out_at: expect.any(Date) });
  expect(open(w)).toEqual([]);
  expect(w.stripe.subs.get(SUB)?.pause_collection).toEqual({ behavior: 'void' });
};

describe('CLOSED-PLAN-BE: a plan closed for not paying, and the way back', () => {
  const env = { ...process.env };
  beforeEach(() => {
    process.env['FEATURE_DUNNING_V2'] = 'true';
    process.env['STRIPE_PUBLISHABLE_KEY'] = 'pk_test_closed';
    jest.useFakeTimers({ now: T0, doNotFake: ['setImmediate', 'nextTick'] });
  });
  afterEach(() => jest.useRealTimers());
  afterAll(() => {
    process.env = env;
  });

  it('while it is closed no month is added and no card is tried; Stripe saying "active" opens nothing', async () => {
    const w = world();
    await closeIt(w);
    expectClosed(w);
    await away(w);
    expectClosed(w);
    expect(w.stripe.subs.get(SUB)?.status).toBe('active');
    expect([...w.stripe.invoices.values()].map((i) => i.status)).toEqual(['void', 'void', 'void']);
    expect(w.stripe.charges).toEqual([]);
  });

  it.each([
    ['weekly', { interval: 'week', price: 4000 }, 4000, at(77)],
    ['monthly', { interval: 'month', price: 15000 }, 15000, new Date('2027-01-14T16:00:00Z')],
    [
      'monthly with a discount',
      { interval: 'month', price: 11250 },
      11250,
      new Date('2027-01-14T16:00:00Z'),
    ],
    ['yearly', { interval: 'year', price: 120000 }, 120000, new Date('2027-12-14T16:00:00Z')],
  ] as const)(
    '%s: coming back costs one period, charged that day, running from that day',
    async (_name, sub, cents, end) => {
      const w = world(sub);
      await closeIt(w);
      await away(w);
      // The page's sentence ("... is charged to it right away") and its button name the same amount.
      expect((await w.v2.getClientStatus('client-1')).amount_cents).toBe(cents);
      const quote = await w.billing.getPaymentQuote('client-1');
      expect(quote.lines).toEqual([
        expect.objectContaining({ invoice_id: LINE, purchase_id: PLAN, amount_cents: cents }),
      ]);
      const res = await comeBack(w, OK);
      expect(res).toMatchObject({
        outcome: 'paid',
        amount_paid_cents: cents,
        access_restored: true,
      });
      expect(w.stripe.charges).toEqual([
        expect.objectContaining({ amount: cents, payment_method: OK }),
      ]);
      expect(plan(w)).toMatchObject({
        status: 'active',
        entitlement_active: true,
        current_period_end: end,
      });
      expect(cycle(w)).toMatchObject({
        status: 'resolved',
        locked_out_at: null,
        billing_paused_at: null,
      });
      // Then month by month as before.
      clock(end);
      expect(w.stripe.renew(SUB).status).toBe('paid');
      expect(w.stripe.charges).toHaveLength(2);
      await w.v2.runSweep(new Date());
      expect(w.stripe.subs.get(SUB)?.pause_collection).toBeNull();
    },
  );

  it('after a free trial: one month, and no second trial', async () => {
    const w = world({}, { trial_days: 7, trial_started_at: at(-7) });
    await closeIt(w);
    await away(w);
    expect(await comeBack(w, OK)).toMatchObject({ outcome: 'paid', amount_paid_cents: 15000 });
    expect(plan(w)).toMatchObject({ status: 'active', trial_started_at: at(-7) });
  });

  it('the card fails again: closed stays closed, no bill is left, and the next card pays one month', async () => {
    const w = world();
    await closeIt(w);
    await away(w);
    const res = await comeBack(w, 'pm_bad');
    expect(res).toMatchObject({
      outcome: 'declined',
      amount_paid_cents: 0,
      amount_due_cents: 15000,
    });
    expect(res.quote?.lines).toEqual([
      expect.objectContaining({ invoice_id: LINE, amount_cents: 15000 }),
    ]);
    expectClosed(w);
    expect(cycle(w).billing_paused_at).toBeInstanceOf(Date);
    const tried = newest(w);
    await failed(w, tried);
    await subscriptionNow(w);
    expectClosed(w);
    expect(await comeBack(w, OK, 2)).toMatchObject({ outcome: 'paid', amount_paid_cents: 15000 });
    expect(w.stripe.charges).toHaveLength(1);
  });

  it('two taps at once, and the same tap again, charge once', async () => {
    const w = world();
    await closeIt(w);
    await away(w);
    const { lines } = await w.billing.getPaymentQuote('client-1');
    const tap = await setup(w, OK, 1);
    const both = await Promise.allSettled([confirm(w, tap, lines), confirm(w, tap, lines)]);
    expect(both.filter((r) => r.status === 'fulfilled' && r.value.outcome === 'paid')).toHaveLength(
      1,
    );
    expect(await confirm(w, tap, lines)).toMatchObject({
      outcome: 'paid',
      amount_paid_cents: 15000,
    });
    await confirm(w, await setup(w, OK, 2), lines);
    expect(w.stripe.charges).toHaveLength(1);
  });

  it('a card update from before, sent once more after the plan closed, opens nothing', async () => {
    const w = world();
    const first = w.stripe.renew(SUB);
    await subscriptionNow(w);
    await failed(w, first.id);
    const { lines } = await w.billing.getPaymentQuote('client-1');
    expect(lines).toEqual([expect.objectContaining({ invoice_id: first.id })]);
    const early = await setup(w, OK, 1);
    expect(await confirm(w, early, lines)).toMatchObject({ outcome: 'paid' });
    w.stripe.addCard(OK, 'decline', '4242');
    clock(at(31));
    await failed(w, w.stripe.renew(SUB).id);
    clock(at(41.01));
    await w.v2.runSweep(new Date());
    const again = await confirm(w, early, lines);
    expect(again).toMatchObject({ outcome: 'approval_required', access_restored: false });
    expect(w.stripe.charges).toHaveLength(1);
    expectClosed(w);
  });

  it('a weekly plan owes two weeks on day ten: both bills are void, and coming back costs one week', async () => {
    const w = world({ interval: 'week', price: 4000 });
    const weeks = [w.stripe.renew(SUB)];
    await subscriptionNow(w);
    await failed(w, weeks[0].id);
    clock(at(7));
    weeks.push(w.stripe.renew(SUB));
    await failed(w, weeks[1].id);
    expect((await w.billing.getPaymentQuote('client-1')).lines).toHaveLength(2);
    clock(at(10.01));
    await w.v2.runSweep(new Date());
    expectClosed(w);
    expect(await comeBack(w, OK)).toMatchObject({ outcome: 'paid', amount_paid_cents: 4000 });
    expect(w.stripe.charges).toHaveLength(1);
  });

  it('the bank asks: the same bill is paid after the yes; without one the plan is closed again after an hour', async () => {
    const yes = world();
    await closeIt(yes);
    await away(yes);
    const asked = await comeBack(yes, 'pm_3ds');
    expect(asked).toMatchObject({ outcome: 'requires_action', amount_due_cents: 15000 });
    await yes.v2.runSweep(new Date());
    const [bill] = open(yes);
    yes.stripe.completeBankConfirmation(bill.id);
    await subscriptionNow(yes);
    await paid(yes, bill.id, new Date());
    expect(plan(yes)).toMatchObject({ status: 'active', entitlement_active: true });
    expect(yes.stripe.charges).toHaveLength(1);

    clock(T0);
    const no = world();
    await closeIt(no);
    await away(no);
    await comeBack(no, 'pm_3ds');
    // The bank says no: the plan stays closed as it is, no new ten days.
    const before = { ...cycle(no) };
    const said = { id: newest(no), billing_reason: 'subscription_update' };
    expect(await event(no, 'invoice.payment_failed', said)).toMatchObject({
      reason: 'plan_closed_unpaid',
    });
    expect(cycle(no)).toEqual(before);
    clock(at(70.05));
    await no.v2.runSweep(new Date());
    expectClosed(no);
    expect(no.stripe.charges).toEqual([]);
    expect((await no.billing.getPaymentQuote('client-1')).totals).toEqual([
      { currency: 'usd', amount_cents: 15000 },
    ]);
  });

  it('notices that come late, twice or in the wrong order open nothing and charge nothing', async () => {
    const w = world();
    const missed = await closeIt(w);
    await away(w);
    await failed(w, missed);
    await paid(w, 'in_september', at(-30));
    await subscriptionNow(w);
    expectClosed(w);
    await comeBack(w, OK);
    const back = newest(w);
    for (const late of [failed(w, missed), paid(w, back, new Date()), paid(w, back, new Date())])
      await late;
    expect(plan(w)).toMatchObject({ status: 'active', entitlement_active: true });
    expect(cycle(w).status).toBe('resolved');
    expect(w.stripe.charges).toHaveLength(1);
  });

  it("the old bill is paid from Stripe's mail while the plan closes: that is the payment, nothing more is charged", async () => {
    const w = world();
    w.stripe.beforeVoid = (id) => {
      w.stripe.beforeVoid = undefined;
      w.stripe.payByHand(id);
    };
    const bill = await closeIt(w);
    expect(w.stripe.subs.get(SUB)?.pause_collection).toBeNull();
    expect(await comeBack(w, OK)).toMatchObject({
      outcome: 'paid',
      amount_paid_cents: 0,
      access_restored: true,
    });
    await paid(w, bill, new Date());
    expect(w.stripe.charges).toEqual([expect.objectContaining({ invoice: bill, by: 'by_hand' })]);
    expect(plan(w)).toMatchObject({ status: 'active', entitlement_active: true });
  });

  it('a payment that opens a plan whose bills were already stopped starts the billing again', async () => {
    const w = world();
    await closeIt(w);
    await paid(w, 'in_paid_before_the_list', new Date());
    expect(plan(w).entitlement_active).toBe(true);
    await w.v2.runSweep(new Date());
    expect(w.stripe.subs.get(SUB)?.pause_collection).toBeNull();
    expect(cycle(w).billing_paused_at).toBeNull();
  });

  it('Stripe does not answer when the new month begins: nothing is charged, and the next try charges once', async () => {
    const w = world();
    await closeIt(w);
    await away(w);
    w.stripe.loseNextRestartReply = 1;
    expect(await comeBack(w, OK)).toMatchObject({ outcome: 'failed', amount_paid_cents: 0 });
    expect(w.stripe.charges).toEqual([]);
    expect(await comeBack(w, OK, 2)).toMatchObject({ outcome: 'paid', amount_paid_cents: 15000 });
    expect(w.stripe.charges).toHaveLength(1);
    expect(open(w)).toEqual([]);
  });

  it('a bill born void while the pause is lifted is asked for once more', async () => {
    const w = world();
    await closeIt(w);
    w.stripe.restartsBornVoid = 1;
    expect(await comeBack(w, OK)).toMatchObject({ outcome: 'paid', amount_paid_cents: 15000 });
    expect(w.stripe.charges).toHaveLength(1);
  });

  it('a price that rose since the page was opened is asked for again, not charged', async () => {
    const w = world();
    await closeIt(w);
    const { lines } = await w.billing.getPaymentQuote('client-1');
    Object.assign(w.stripe.subs.get(SUB) ?? {}, { price: 16000 });
    const res = await confirm(w, await setup(w, OK, 1), lines);
    expect(res).toMatchObject({ outcome: 'approval_required', amount_paid_cents: 0 });
    expect(res.quote?.lines).toEqual([
      expect.objectContaining({ invoice_id: LINE, amount_cents: 16000 }),
    ]);
    expect(w.stripe.charges).toEqual([]);
    expectClosed(w);
  });

  it.each([
    ['no upcoming invoice', 404, 'invoice_upcoming_none'],
    ['any other no', 400, null],
  ] as const)(
    'Stripe shows no price of a closed plan (%s): it is closed all the same, and the way back is open',
    async (_name, httpStatus, code) => {
      const w = world();
      w.stripe.previewPeriodFromToday = () => Promise.reject(refusal(httpStatus, code));
      await closeIt(w);
      expect(cycle(w).billing_paused_at).toBeInstanceOf(Date);
      await away(w);
      expectClosed(w);
      expect(w.stripe.callsOf('pauseSubscriptionCollection')).toHaveLength(1);
      expect((await w.billing.getPaymentQuote('client-1')).lines).toEqual([
        expect.objectContaining({ invoice_id: LINE, amount_cents: 15000 }),
      ]);
      expect(await comeBack(w, OK)).toMatchObject({ outcome: 'paid', amount_paid_cents: 15000 });
      expect(w.stripe.charges).toHaveLength(1);
      expect(plan(w)).toMatchObject({ status: 'active', entitlement_active: true });
    },
  );

  it('Stripe shows no price and it rose meanwhile: the true amount is asked for, then charged once', async () => {
    const w = world();
    w.stripe.previewPeriodFromToday = () => Promise.reject(refusal(404, 'invoice_upcoming_none'));
    await closeIt(w);
    await away(w);
    Object.assign(w.stripe.subs.get(SUB) ?? {}, { price: 16000 });
    const first = await comeBack(w, OK);
    expect(first).toMatchObject({ outcome: 'approval_required', amount_paid_cents: 0 });
    expect(w.stripe.charges).toEqual([]);
    expectClosed(w);
    const lines = first.quote?.lines ?? [];
    expect(lines).toEqual([expect.objectContaining({ invoice_id: LINE, amount_cents: 16000 })]);
    expect(await confirm(w, await setup(w, OK, 2), lines)).toMatchObject({
      outcome: 'paid',
      amount_paid_cents: 16000,
    });
    expect(w.stripe.charges).toHaveLength(1);
  });

  it('Stripe does not answer when the price is asked: nothing is stopped yet, the next sweep closes the plan', async () => {
    const w = world();
    const real = w.stripe.previewPeriodFromToday.bind(w.stripe);
    w.stripe.previewPeriodFromToday = () => Promise.reject(noAnswer());
    await closeIt(w);
    expect(w.stripe.callsOf('pauseSubscriptionCollection')).toEqual([]);
    expect(w.stripe.callsOf('voidInvoice')).toEqual([]);
    w.stripe.previewPeriodFromToday = real;
    await w.v2.runSweep(new Date());
    expectClosed(w);
  });

  it('the bank said yes and Stripe still shows the bill open: "not confirmed yet", and nothing is stopped', async () => {
    for (const status of ['succeeded', 'processing']) {
      clock(T0);
      const w = world();
      await closeIt(w);
      await away(w);
      const { lines } = await w.billing.getPaymentQuote('client-1');
      const tap = await setup(w, 'pm_3ds', 1);
      expect(await confirm(w, tap, lines)).toMatchObject({ outcome: 'requires_action' });
      const bill = newest(w);
      Object.assign(w.stripe.invoices.get(bill)?.payment_intent ?? {}, { status });
      const pauses = w.stripe.callsOf('pauseSubscriptionCollection').length;
      const res = await confirm(w, tap, lines);
      expect(res).toMatchObject({ outcome: 'payment_uncertain', amount_paid_cents: 0 });
      expect(res.message).toMatch(/is not confirmed yet/);
      expect(w.stripe.callsOf('pauseSubscriptionCollection')).toHaveLength(pauses);
      expect(w.stripe.invoices.get(bill)?.status).toBe('open');
      w.stripe.completeBankConfirmation(bill);
      await subscriptionNow(w);
      await paid(w, bill, new Date());
      expect(w.stripe.charges).toHaveLength(1);
      expect(plan(w)).toMatchObject({ status: 'active', entitlement_active: true });
      clock(at(70.05));
      await w.v2.runSweep(new Date());
      expect(w.stripe.subs.get(SUB)?.pause_collection).toBeNull();
    }
  });

  /** A month comes due in the moment the plan is paused: its bill is born open. Gives the id of that bill. */
  function bornAtThePause(w: World) {
    const pause = w.stripe.pauseSubscriptionCollection.bind(w.stripe);
    const born: string[] = [];
    w.stripe.pauseSubscriptionCollection = async (args) => {
      if (born.length === 0) born.push(w.stripe.renew(SUB).id);
      return pause(args);
    };
    return born;
  }

  it('a bill born while the plan closes is void too', async () => {
    const w = world();
    const born = bornAtThePause(w);
    await closeIt(w);
    expect(w.stripe.invoices.get(born[0])?.status).toBe('void');
    expectClosed(w);
  });

  it('Stripe stops answering behind the pause and a bill is paid: the next sweep starts the billing again', async () => {
    const w = world();
    const born = bornAtThePause(w);
    const drafts = w.stripe.listDraftInvoices.bind(w.stripe);
    w.stripe.listDraftInvoices = (id) =>
      born.length > 0 ? Promise.reject(noAnswer()) : drafts(id);
    await closeIt(w);
    expect(w.stripe.subs.get(SUB)?.pause_collection).toEqual({ behavior: 'void' });
    expect(cycle(w).billing_paused_at).toBeNull();
    w.stripe.listDraftInvoices = drafts;
    w.stripe.payByHand(born[0]);
    await paid(w, born[0], new Date());
    expect(plan(w)).toMatchObject({ status: 'active', entitlement_active: true });
    clock(at(10.1));
    await w.v2.runSweep(new Date());
    expect(w.stripe.subs.get(SUB)?.pause_collection).toBeNull();
    expect(cycle(w).billing_paused_at).toBeNull();
  });

  it('the old bill is paid while the plan closes and Stripe stops answering: the billing never rests', async () => {
    const w = world();
    w.stripe.beforeVoid = (id) => {
      w.stripe.beforeVoid = undefined;
      w.stripe.payByHand(id);
    };
    const resume = w.stripe.resumeSubscriptionCollection.bind(w.stripe);
    w.stripe.resumeSubscriptionCollection = () => Promise.reject(noAnswer());
    const bill = await closeIt(w);
    w.stripe.resumeSubscriptionCollection = resume;
    await paid(w, bill, new Date());
    expect(plan(w)).toMatchObject({ status: 'active', entitlement_active: true });
    for (const days of [11, 12]) {
      clock(at(days));
      await w.v2.runSweep(new Date());
    }
    expect(w.stripe.callsOf('pauseSubscriptionCollection')).toEqual([]);
    expect(w.stripe.subs.get(SUB)?.pause_collection ?? null).toBeNull();
    expect(w.stripe.charges).toHaveLength(1);
  });

  it('the same card goes on after a new price and the bank asks: the sweep leaves that bill alone', async () => {
    const w = world();
    await closeIt(w);
    const { lines } = await w.billing.getPaymentQuote('client-1');
    Object.assign(w.stripe.subs.get(SUB) ?? {}, { price: 16000 });
    const tap = await setup(w, 'pm_3ds', 1);
    const first = await confirm(w, tap, lines);
    expect(first).toMatchObject({ outcome: 'approval_required' });
    expect(await confirm(w, tap, first.quote?.lines ?? [])).toMatchObject({
      outcome: 'requires_action',
      amount_due_cents: 16000,
    });
    await w.v2.runSweep(new Date());
    expect(open(w).map((i) => i.id)).toEqual([newest(w)]);
    w.stripe.completeBankConfirmation(newest(w));
    await paid(w, newest(w), new Date());
    expect(plan(w)).toMatchObject({ status: 'active', entitlement_active: true });
    expect(w.stripe.charges).toHaveLength(1);
  });

  it('a plan closed before this went live, three bills open: one month, and the old bills are void', async () => {
    const w = world();
    await closeIt(w);
    Object.assign(cycle(w), { billing_paused_at: null });
    Object.assign(w.stripe.subs.get(SUB) ?? {}, { pause_collection: null, status: 'past_due' });
    for (const days of [30, 60]) {
      clock(at(days));
      await failed(w, w.stripe.renew(SUB).id);
    }
    expect(open(w)).toHaveLength(2);
    // Each renewal had given the closed plan its access flag back; the next notice takes it.
    plan(w).entitlement_active = true;
    await subscriptionNow(w);
    expect(plan(w)).toMatchObject({ status: 'past_due', entitlement_active: false });
    const before = { ...cycle(w) };
    expect(await comeBack(w, OK)).toMatchObject({ outcome: 'paid', amount_paid_cents: 15000 });
    expect(w.stripe.charges).toHaveLength(1);
    expect(open(w)).toEqual([]);
    expect(before.locked_out_at).toEqual(at(10.01));
  });

  it('a renewal still in draft when the plan closes is stopped too', async () => {
    const w = world();
    await closeIt(w);
    Object.assign(cycle(w), { billing_paused_at: null });
    w.stripe.addInvoice({ id: 'in_draft', subscription: SUB, amount_due: 15000, status: 'draft' });
    await w.v2.runSweep(new Date());
    expect(w.stripe.invoices.get('in_draft')?.status).toBe('void');
    expectClosed(w);
  });

  it("the coach's Remove and the client's own end still end a closed plan; a paid one is left alone", async () => {
    for (const whenPaid of ['leave', 'end_with_period'] as const) {
      clock(T0);
      const w = world();
      await closeIt(w);
      await away(w);
      const res = await w.billing.cancelPlan('client-1', PLAN, undefined, whenPaid);
      expect(res).toMatchObject({ outcome: 'ended', voided_invoice_count: 0 });
      expect(w.stripe.subs.get(SUB)?.status).toBe('canceled');
      expect((await w.billing.getPaymentQuote('client-1')).lines).toEqual([]);
      await w.v2.runSweep(new Date());
      expect(w.stripe.callsOf('resumeSubscriptionCollection')).toEqual([]);
    }
    clock(T0);
    const w = world();
    await closeIt(w);
    await comeBack(w, OK);
    await expect(w.billing.cancelPlan('client-1', PLAN, undefined, 'leave')).rejects.toThrow(
      PaidMeanwhileError,
    );
  });

  it("a dispute while the plan is closed: no way back by card, only the coach's restart", async () => {
    const w = world();
    await closeIt(w);
    Object.assign(cycle(w), { last_failure_reason: 'charge_disputed' });
    expect((await w.billing.getPaymentQuote('client-1')).lines).toEqual([]);
    await comeBack(w, OK);
    expect(w.stripe.charges).toEqual([]);
    expect(plan(w).entitlement_active).toBe(false);
  });

  it("an end set at Stripe's own page while the plan is closed is still seen", async () => {
    const w = world();
    await closeIt(w);
    Object.assign(w.stripe.subs.get(SUB) ?? {}, { cancel_at_period_end: true });
    await subscriptionNow(w);
    expect(plan(w)).toMatchObject({
      status: 'past_due',
      entitlement_active: false,
      cancel_at_period_end: true,
    });
  });

  it("the coach's page of the client offers no Resume on a closed plan: only the payment starts it again", async () => {
    const w = world();
    await closeIt(w);
    Object.assign(plan(w), { settlements: [], refunds: [], source: null });
    const none = stub({});
    const pay = new CoachClientPaymentsService(w.prisma, w.api, none, w.billing, none, none);
    const coach = partialDouble<Parameters<typeof pay.list>[0]>({ id: 'coach-1', role: 'coach' });
    const { plans } = await pay.list(coach, 'client-1');
    expect(plans).toEqual([
      expect.objectContaining({
        billing: 'running',
        actions: expect.objectContaining({ resume: false, pause: false, cancel: true }),
      }),
    ]);
  });

  it('the app may approve the line of a closed plan, and still nothing that is no bill', () => {
    const errors = (invoice_id: string) =>
      validateSync(
        plainToInstance(ApprovedInvoiceDto, { invoice_id, amount_cents: 15000, currency: 'usd' }),
      );
    expect(errors(`return_${uuid(1)}`)).toEqual([]);
    expect(errors('in_123abc')).toEqual([]);
    for (const no of ['return_', 'pi_123', `return_${uuid(1)} x`])
      expect(errors(no)).toHaveLength(1);
  });
});
