/**
 * DEAUTH-MONEY-BE F1 (ruling OR-1221-K1): a coach who disconnects TGP from Stripe
 * (account.application.deauthorized sets ConnectAccount.deauthorized_at) leaves clients on
 * monthly plans, and Stripe does not cancel those subscriptions ("Subscriptions aren't
 * automatically canceled when you disconnect from the platform. You must cancel the
 * subscription after disconnection."). The 5-minute plan step ends each one the way a client's
 * own cancel does: renewal off and access to the end of the paid period; in dunning, or when the
 * renewal invoice is an unpaid draft Stripe cannot charge, the unpaid invoice voided and the plan
 * ended now. Nothing is sent. In memory: the dunning FakePrisma (plus the two relations the
 * where-clause walks) and the stateful fake Stripe (plus draft invoices and resume).
 */
import { Logger } from '@nestjs/common';
import { ClientBillingReconciler } from '../src/checkout/client-billing.reconciler';
import { ClientBillingService } from '../src/checkout/client-billing.service';
import { DunningService } from '../src/checkout/dunning.service';
import { DunningEscalationClassifier } from '../src/checkout/dunning-v2/dunning-escalation.classifier';
import { DunningV2Dispatcher } from '../src/checkout/dunning-v2/dunning-v2.dispatcher';
import { DunningV2Renderer } from '../src/checkout/dunning-v2/dunning-v2.renderer';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { DunningV2Telemetry } from '../src/checkout/dunning-v2/dunning-v2.telemetry';
import { planView } from '../src/checkout/subscription-plan';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { FakePrisma, type FakeModelName } from './support/dunning-v2-fake-prisma';
import { FakeStripeBilling } from './support/fake-stripe-billing';

type Row = Record<string, unknown>;
type Ended = { ended: number; ended_now: number; failed: number };

const DAY = 86_400_000;
// Whole seconds, as Stripe returns a period end.
const PERIOD_END = new Date(Math.floor((Date.now() + 20 * DAY) / 1000) * 1000);
const sec = (d: Date) => Math.floor(d.getTime() / 1000);
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stub = (v: unknown): any => v;

/** The dunning fake plus ClientPurchase.coach -> User and User.connect_account -> ConnectAccount. */
class DeauthFakePrisma extends FakePrisma {
  private static readonly REL: Record<
    string,
    Record<string, { model: FakeModelName; local: string; foreign: string }>
  > = {
    clientPurchase: { coach: { model: 'user', local: 'coach_user_id', foreign: 'id' } },
    user: { connect_account: { model: 'connectAccount', local: 'id', foreign: 'coach_user_id' } },
  };

  override matches(model: string, row: Row, where: Row | undefined): boolean {
    const rels = DeauthFakePrisma.REL[model];
    if (!where || !rels) return super.matches(model, row, where);
    const rest: Row = {};
    for (const [key, cond] of Object.entries(where)) {
      const rel = rels[key];
      if (!rel || cond === undefined) {
        rest[key] = cond;
        continue;
      }
      const related = this.store[rel.model].find((r) => r[rel.foreign] === row[rel.local]);
      // Prisma: a to-one filter is `{ is: X }` or a bare X; null means "no related row".
      const c = cond as Row | null;
      const inner = c !== null && 'is' in c ? (c.is as Row | null) : c;
      if (inner === null ? !!related : !related || !this.matches(rel.model, related, inner)) {
        return false;
      }
    }
    return super.matches(model, row, rest);
  }
}

/** The fake Stripe plus a renewal left as a draft, finalize (auto_advance=false) and resume. */
class DeauthStripe extends FakeStripeBilling {
  /** Errors the next finalize calls fail with before Stripe does anything. */
  readonly finalizeErrors: StripeConnectApiError[] = [];

  addDraft(id: string, subscription: string, amountDue: number): void {
    this.addInvoice({ id, subscription, amount_due: amountDue });
    Object.assign(this.invoices.get(id) as object, { status: 'draft' });
  }

  async finalizeInvoice(invoiceId: string): Promise<{ id?: string; status?: string }> {
    this.calls.push({ op: 'finalizeInvoice', args: invoiceId });
    const err = this.finalizeErrors.shift();
    if (err) throw err;
    const inv = this.invoices.get(invoiceId);
    if (!inv || String(inv.status) !== 'draft') {
      throw new StripeConnectApiError(
        'This invoice is already finalized.',
        400,
        null,
        'invalid_request_error',
      );
    }
    inv.status = 'open'; // auto_advance=false: finalized, no payment attempted
    return { id: inv.id, status: inv.status };
  }

  async resumeSubscription(args: { subscriptionId: string; idempotencyKey: string }) {
    this.calls.push({ op: 'resumeSubscription', key: args.idempotencyKey, args });
    const sub = this.subs.get(args.subscriptionId);
    if (!sub)
      throw new StripeConnectApiError(
        'No such subscription',
        404,
        'resource_missing',
        'invalid_request_error',
      );
    sub.cancel_at_period_end = false;
    return { ...sub };
  }

  writes(): string[] {
    const reads = new Set(['retrieveSubscription', 'retrieveInvoice', 'listOpenInvoices']);
    return this.calls.map((c) => c.op).filter((op) => !reads.has(op));
  }
}

function world() {
  const fake = new DeauthFakePrisma();
  const prisma = fake.client();
  const stripe = new DeauthStripe();
  const push = jest.fn(async () => true);
  const email = jest.fn(async () => ({ ok: true }));
  const createNotification = jest.fn(async () => ({ id: 'n-1' }));
  const telemetry = new DunningV2Telemetry();
  const dispatcher = new DunningV2Dispatcher(
    new DunningEscalationClassifier(),
    new DunningV2Renderer(),
    telemetry,
    stub({ pushToUser: push, pushToCoach: push, createNotification }),
    stub({ send: email }),
    stub({ emit: jest.fn(async () => undefined) }),
  );
  const v2 = new DunningV2Service(prisma, telemetry, dispatcher, stub(stripe));
  const v1 = new DunningService(prisma, stub(stripe));
  const billing = new ClientBillingService(prisma, stub(stripe), v1, v2, undefined);
  const reconciler = new ClientBillingReconciler(billing);
  for (const id of ['coach-1', 'coach-2', 'coach-3']) {
    fake.seed('user', { id, role: 'coach', deletion_confirmed_at: null, deleted_at: null });
  }
  // coach-1 and coach-2 have a Stripe account; coach-3 never connected one.
  fake.seed('connectAccount', {
    id: 'ca-1',
    coach_user_id: 'coach-1',
    stripe_account_id: 'acct_c1',
    deauthorized_at: null,
  });
  fake.seed('connectAccount', {
    id: 'ca-2',
    coach_user_id: 'coach-2',
    stripe_account_id: 'acct_c2',
    deauthorized_at: null,
  });
  return { fake, stripe, billing, reconciler, push, email, createNotification };
}
type World = ReturnType<typeof world>;

let created = 0;
/** A paid monthly plan: its Stripe subscription's latest invoice is paid. */
function plan(w: World, id: string, over: Row = {}): void {
  created += 1;
  const sub = `sub_${id}`;
  w.fake.seed('clientPurchase', {
    id,
    client_user_id: `client-${id}`,
    coach_user_id: 'coach-1',
    package_id: 'pkg-1',
    status: 'active',
    entitlement_active: true,
    billing_type: 'recurring',
    amount_cents: 4_900,
    currency: 'usd',
    stripe_subscription_id: sub,
    current_period_end: PERIOD_END,
    access_expires_at: PERIOD_END,
    cancel_at_period_end: false,
    canceled_at: null,
    moved_away_at: null,
    renewal_off_for_deletion_at: null,
    created_at: new Date(Date.UTC(2026, 9, 1) + created * 1_000),
    ...over,
  });
  w.stripe.subs.set(sub, {
    id: sub,
    status: String(over.status ?? 'active'),
    customer: 'cus_client',
    current_period_end: sec(PERIOD_END),
    default_payment_method: 'pm_1',
    cancel_at_period_end: over.cancel_at_period_end === true,
    latest_invoice: null,
  });
  w.stripe.addInvoice({
    id: `in_${id}_paid`,
    subscription: sub,
    amount_due: 4_900,
    status: 'paid',
    amount_paid: 4_900,
    amount_remaining: 0,
  });
}

const disconnect = (w: World, coach = 'coach-1') => {
  Object.assign(w.fake.find('connectAccount', { coach_user_id: coach }) as Row, {
    deauthorized_at: new Date(),
  });
};
const purchase = (w: World, id: string) => w.fake.find('clientPurchase', { id }) as Row;
const snapshot = (w: World) => JSON.stringify(w.fake.rows('clientPurchase'));

/** The new step, read by name so this file also runs at main, where it does not exist yet. */
function endDisconnected(billing: ClientBillingService): Promise<Ended> {
  const step = Reflect.get(billing, 'endPlansOfDisconnectedCoaches') as
    | ((this: ClientBillingService) => Promise<Ended>)
    | undefined;
  if (typeof step !== 'function') {
    throw new Error('ClientBillingService.endPlansOfDisconnectedCoaches does not exist');
  }
  return step.call(billing);
}

function nothingSent(w: World): void {
  expect(w.push).not.toHaveBeenCalled();
  expect(w.email).not.toHaveBeenCalled();
  expect(w.createNotification).not.toHaveBeenCalled();
  expect(w.fake.writes.filter((x) => x.model === 'notification' && x.op !== 'updateMany')).toEqual(
    [],
  );
}

/** A renewal Stripe could not collect: past_due, its open invoice the latest, a dunning cycle open. */
function inDunning(w: World, id: string, status = 'past_due'): void {
  plan(w, id, { status });
  w.stripe.addInvoice({ id: `in_${id}_renewal`, subscription: `sub_${id}`, amount_due: 4_900 });
  w.fake.seed('dunningState', {
    id: `ds-${id}`,
    purchase_id: id,
    status: 'active',
    last_failure_reason: 'card_declined',
    client_canceled_at: null,
    abandoned_at: null,
    locked_out_at: null,
    next_attempt_at: null,
    cancel_scheduled_at: null,
    updated_at: new Date(),
  });
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('F1: the plans of a coach who disconnected Stripe stop renewing', () => {
  it('p1: an active monthly plan: renewal off once, access to the end of the paid period, the mark untouched, nothing sent', async () => {
    const w = world();
    plan(w, 'p1');
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.writes()).toEqual(['setCancelAtPeriodEnd']);
    expect(w.stripe.subs.get('sub_p1')).toMatchObject({
      status: 'active',
      cancel_at_period_end: true,
    });
    expect(purchase(w, 'p1')).toMatchObject({
      status: 'active',
      entitlement_active: true,
      cancel_at_period_end: true,
      current_period_end: PERIOD_END,
      access_expires_at: PERIOD_END,
      canceled_at: null,
      renewal_off_for_deletion_at: null,
    });
    // What the phone reads: no next charge, access ends at the period end
    // ("Ends <date>. Nothing more is charged.").
    expect(planView(stub(purchase(w, 'p1')), null)).toMatchObject({
      state: 'active',
      cancel_at_period_end: true,
      next_charge_at: null,
      access_ends_at: PERIOD_END.toISOString(),
    });
    expect(w.stripe.charges).toEqual([]);
    nothingSent(w);
  });

  it('p2: the same plan on a second run: no second Stripe call', async () => {
    const w = world();
    plan(w, 'p2');
    disconnect(w);
    await endDisconnected(w.billing);
    const calls = w.stripe.calls.length;
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 0 });
    expect(w.stripe.calls.length).toBe(calls);
  });

  it('p3: a plan in dunning: the open invoice is voided and the plan ends now, exactly as the client ending it would', async () => {
    const w = world();
    inDunning(w, 'p3');
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });

    const own = world();
    inDunning(own, 'p3');
    expect((await own.billing.cancelPlan('client-p3', 'p3')).outcome).toBe('ended');

    expect(w.stripe.writes()).toEqual(['voidInvoice', 'cancelSubscription']);
    expect(w.stripe.calls.map((c) => c.op)).toEqual(own.stripe.calls.map((c) => c.op));
    expect(w.stripe.invoices.get('in_p3_renewal')?.status).toBe('void');
    expect(w.stripe.subs.get('sub_p3')?.status).toBe('canceled');
    const shape = (x: World) => {
      const p = purchase(x, 'p3');
      const ds = x.fake.find('dunningState', { purchase_id: 'p3' }) as Row;
      return {
        status: p.status,
        entitlement_active: p.entitlement_active,
        cancel_at_period_end: p.cancel_at_period_end,
        canceled_at: p.canceled_at instanceof Date,
        access_ended: (p.access_expires_at as Date).getTime() <= Date.now(),
        dunning: ds.status,
        client_canceled: ds.client_canceled_at instanceof Date,
        renewal_off_for_deletion_at: p.renewal_off_for_deletion_at,
      };
    };
    expect(shape(w)).toEqual(shape(own));
    expect(shape(w)).toMatchObject({
      status: 'canceled',
      entitlement_active: false,
      access_ended: true,
      dunning: 'abandoned',
    });
    // The phone reads an ended plan ("This plan has ended. Nothing more is charged.").
    expect(planView(stub(purchase(w, 'p3')), null)).toMatchObject({
      state: 'ended',
      next_charge_at: null,
      can_resume: false,
    });
    expect(w.stripe.charges).toEqual([]);
    nothingSent(w);
  });

  describe('p4: the renewal invoice is an unpaid draft Stripe cannot charge', () => {
    const drafted = () => {
      const w = world();
      plan(w, 'p4');
      w.stripe.addDraft('in_p4_draft', 'sub_p4', 4_900);
      disconnect(w);
      return w;
    };
    const endedNow = (w: World) => {
      expect(w.stripe.subs.get('sub_p4')?.status).toBe('canceled');
      expect(w.stripe.callsOf('setCancelAtPeriodEnd')).toEqual([]);
      const p = purchase(w, 'p4');
      expect(p).toMatchObject({
        status: 'canceled',
        entitlement_active: false,
        cancel_at_period_end: false,
      });
      // Not the end of a period the client never paid for.
      expect((p.access_expires_at as Date).getTime()).toBeLessThanOrEqual(Date.now());
      expect(w.stripe.charges).toEqual([]);
      nothingSent(w);
    };

    it('the draft is finalized without a payment attempt, voided, and the plan ends now', async () => {
      const w = drafted();
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
      expect(w.stripe.writes()).toEqual(['finalizeInvoice', 'voidInvoice', 'cancelSubscription']);
      expect(w.stripe.invoices.get('in_p4_draft')?.status).toBe('void');
      endedNow(w);
    });

    it('Stripe refuses to finalize it (it cannot charge it either): the plan still ends now', async () => {
      const w = drafted();
      w.stripe.finalizeErrors.push(
        new StripeConnectApiError(
          'The account is not connected to your platform.',
          400,
          null,
          'invalid_request_error',
        ),
      );
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
      expect(w.stripe.writes()).toEqual(['finalizeInvoice', 'cancelSubscription']);
      endedNow(w);
    });

    it('Stripe is unavailable: the row is counted failed, nothing changes, and the next run ends it', async () => {
      const w = drafted();
      w.stripe.finalizeErrors.push(
        new StripeConnectApiError('Stripe API timed out', 503, 'request_timeout', 'api_error'),
      );
      const before = snapshot(w);
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 1 });
      expect(snapshot(w)).toBe(before);
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
      endedNow(w);
    });
  });

  it('p5: a coach still connected, and a coach who never connected: nothing changes', async () => {
    const w = world();
    plan(w, 'p5a', { coach_user_id: 'coach-2' });
    plan(w, 'p5b', { coach_user_id: 'coach-3' });
    inDunning(w, 'p5c');
    Object.assign(purchase(w, 'p5c'), { coach_user_id: 'coach-2' });
    const before = snapshot(w);
    await w.reconciler.handleMovedPlans();
    await w.reconciler.handleMovedPlans();
    expect(w.stripe.calls).toEqual([]);
    expect(snapshot(w)).toBe(before);
  });

  it('p6: a plan the client already cancelled, a canceled plan, a one-time purchase and a plan without a subscription: untouched', async () => {
    const w = world();
    plan(w, 'p6a', { cancel_at_period_end: true });
    plan(w, 'p6b', { status: 'canceled', entitlement_active: false, canceled_at: new Date() });
    plan(w, 'p6c', { billing_type: 'one_time', status: 'paid', stripe_subscription_id: null });
    plan(w, 'p6d', { stripe_subscription_id: null });
    disconnect(w);
    const before = snapshot(w);
    await w.reconciler.handleMovedPlans();
    expect(w.stripe.calls).toEqual([]);
    expect(snapshot(w)).toBe(before);
  });

  it('p7: a Stripe error on one row: that row is counted failed and retried next run; the others still end', async () => {
    const w = world();
    for (const id of ['p7a', 'p7b', 'p7c']) plan(w, id);
    disconnect(w);
    const real = w.stripe.setCancelAtPeriodEnd.bind(w.stripe);
    let failOnce = true;
    jest.spyOn(w.stripe, 'setCancelAtPeriodEnd').mockImplementation(async (args) => {
      if (args.subscriptionId === 'sub_p7b' && failOnce) {
        failOnce = false;
        throw new StripeConnectApiError(
          'Stripe API timed out',
          503,
          'request_timeout',
          'api_error',
        );
      }
      return real(args);
    });
    expect(await endDisconnected(w.billing)).toEqual({ ended: 2, ended_now: 0, failed: 1 });
    expect(['p7a', 'p7b', 'p7c'].map((id) => purchase(w, id).cancel_at_period_end)).toEqual([
      true,
      false,
      true,
    ]);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(purchase(w, 'p7b').cancel_at_period_end).toBe(true);
    expect(w.stripe.subs.get('sub_p7b')?.cancel_at_period_end).toBe(true);
  });
});

describe('p8: the 5-minute plan step runs it', () => {
  const zero = { ended: 0, ended_now: 0, failed: 0 };
  const fakeBilling = (order: string[]) => ({
    endPlansLeftByMove: jest.fn(async () => (order.push('move'), { ended: 0, failed: 0 })),
    syncPlansOfLeavingCoaches: jest.fn(
      async () => (order.push('leaving'), { ended: 0, resumed: 0, failed: 0 }),
    ),
    endPlansOfDisconnectedCoaches: jest.fn(async () => (order.push('disconnected'), zero)),
  });
  const lines = (spy: jest.SpyInstance) => spy.mock.calls.map(([m]) => String(m)).join('\n');

  it('after the leaving-coach step, and logs a line only when something changed', async () => {
    const order: string[] = [];
    const billing = fakeBilling(order);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const reconciler = new ClientBillingReconciler(stub(billing));
    await reconciler.handleMovedPlans();
    expect(order).toEqual(['move', 'leaving', 'disconnected']);
    expect(lines(log)).not.toContain('disconnected_coach');

    billing.endPlansOfDisconnectedCoaches.mockResolvedValueOnce({
      ended: 2,
      ended_now: 1,
      failed: 1,
    });
    await reconciler.handleMovedPlans();
    expect(lines(log)).toContain(
      '{"event":"client_billing.disconnected_coach_plans_completed","ended":2,"ended_now":1,"failed":1}',
    );
  });

  it('one step throwing does not stop the others, and the next run still goes', async () => {
    const order: string[] = [];
    const billing = fakeBilling(order);
    const error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
    const reconciler = new ClientBillingReconciler(stub(billing));
    billing.endPlansLeftByMove.mockRejectedValueOnce(new Error('db down'));
    await reconciler.handleMovedPlans();
    expect(order).toContain('disconnected');

    order.length = 0;
    billing.endPlansOfDisconnectedCoaches.mockImplementationOnce(async () => {
      order.push('disconnected');
      throw new Error('db down');
    });
    await expect(reconciler.handleMovedPlans()).resolves.toBeUndefined();
    expect(order).toEqual(['move', 'leaving', 'disconnected']);
    expect(lines(error)).toContain('disconnected coach plans: fatal error');

    order.length = 0;
    await reconciler.handleMovedPlans();
    expect(order).toEqual(['move', 'leaving', 'disconnected']);
  });
});

describe('p9: a leaving coach who also disconnected', () => {
  it('the plan ends once, and staying never turns renewal back on while the account is disconnected', async () => {
    // At main: the leaving-coach step turns renewal off and marks the plan; when the coach
    // then cancels the deletion its "back" step resumes the subscription, so the plan of a
    // disconnected coach renews again.
    const w = world();
    plan(w, 'p9');
    Object.assign(w.fake.find('user', { id: 'coach-1' }) as Row, {
      deletion_confirmed_at: new Date(),
    });
    disconnect(w);
    await w.reconciler.handleMovedPlans();
    expect(purchase(w, 'p9').cancel_at_period_end).toBe(true);

    // The coach cancels the deletion; the Stripe account stays disconnected.
    Object.assign(w.fake.find('user', { id: 'coach-1' }) as Row, { deletion_confirmed_at: null });
    await w.reconciler.handleMovedPlans();
    await w.reconciler.handleMovedPlans();
    expect(w.stripe.callsOf('resumeSubscription')).toEqual([]);
    expect(w.stripe.callsOf('setCancelAtPeriodEnd')).toHaveLength(1);
    expect(w.stripe.subs.get('sub_p9')?.cancel_at_period_end).toBe(true);
    expect(purchase(w, 'p9')).toMatchObject({
      status: 'active',
      cancel_at_period_end: true,
      renewal_off_for_deletion_at: null,
    });
    nothingSent(w);
  });
});

/** FIX-1318-1: an open latest invoice with money due is an unpaid renewal too. */
function endedNow(w: World, id: string): void {
  expect(w.stripe.subs.get(`sub_${id}`)?.status).toBe('canceled');
  expect(w.stripe.callsOf('setCancelAtPeriodEnd')).toEqual([]);
  const p = purchase(w, id);
  expect(p).toMatchObject({
    status: 'canceled',
    entitlement_active: false,
    cancel_at_period_end: false,
  });
  // Not the end of a period the client never paid for.
  expect((p.access_expires_at as Date).getTime()).toBeLessThanOrEqual(Date.now());
  expect(w.stripe.charges).toEqual([]);
  nothingSent(w);
}

/** Renewal off, the paid period kept: what a client's own cancel outside dunning does. */
function renewalOff(w: World, id: string): void {
  expect(w.stripe.subs.get(`sub_${id}`)).toMatchObject({
    status: 'active',
    cancel_at_period_end: true,
  });
  expect(purchase(w, id)).toMatchObject({
    status: 'active',
    entitlement_active: true,
    cancel_at_period_end: true,
    current_period_end: PERIOD_END,
    access_expires_at: PERIOD_END,
    canceled_at: null,
  });
  expect(w.stripe.charges).toEqual([]);
  nothingSent(w);
}

/** The renewal's open invoice, its payment intent in the given state. */
function openRenewal(
  w: World,
  id: string,
  amountDue: number,
  piStatus = 'requires_payment_method',
) {
  return w.stripe.addInvoice({
    id: `in_${id}_open`,
    subscription: `sub_${id}`,
    amount_due: amountDue,
    payment_intent: {
      id: `pi_${id}`,
      status: piStatus,
      client_secret: `pi_${id}_secret_test`,
    },
  });
}

describe('p10: a renewal F1 finalized, left open by a failed 2A cancel, ends now on the next run (LS C1 = LO C1)', () => {
  const failListOnce = (err: Error) => (w: World) => {
    jest.spyOn(w.stripe, 'listOpenInvoices').mockImplementationOnce(async () => {
      throw err;
    });
  };
  const cases: Array<[string, (w: World) => void | (() => void)]> = [
    [
      'a Stripe 500 on the open-invoice list',
      failListOnce(new StripeConnectApiError('Stripe API 500', 500, null, 'api_error')),
    ],
    [
      'a Stripe 429 on the open-invoice list',
      failListOnce(new StripeConnectApiError('slow down', 429, 'rate_limit', 'rate_limit_error')),
    ],
    [
      'a timeout on the open-invoice list',
      failListOnce(
        new StripeConnectApiError(
          'Stripe API timed out after 10000ms',
          503,
          'request_timeout',
          'api_connection_error',
        ),
      ),
    ],
    [
      'the purchase lease held by another action',
      (w) => {
        w.fake.seed('clientBillingLease', {
          purchase_id: 'p10',
          holder: 'paying:another-action',
          holder_until: new Date(Date.now() + 60_000),
          fence: 1,
        });
        return () => {
          Object.assign(w.fake.find('clientBillingLease', { purchase_id: 'p10' }) as Row, {
            holder: null,
            holder_until: null,
          });
        };
      },
    ],
    [
      'the finalize reply lost after Stripe finalized it',
      (w) => {
        const real = w.stripe.finalizeInvoice.bind(w.stripe);
        jest.spyOn(w.stripe, 'finalizeInvoice').mockImplementationOnce(async (id: string) => {
          await real(id);
          throw new StripeConnectApiError(
            'Stripe API timed out after 10000ms',
            503,
            'request_timeout',
            'api_connection_error',
          );
        });
      },
    ],
  ];

  it.each(cases)('%s: one void, no renewal-off, the row ends canceled', async (_name, fail) => {
    const w = world();
    plan(w, 'p10');
    w.stripe.addDraft('in_p10_draft', 'sub_p10', 4_900);
    disconnect(w);
    const release = fail(w);

    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 1 });
    // Stripe finalized the renewal (auto_advance=false, no payment attempted); nothing else moved.
    expect(w.stripe.invoices.get('in_p10_draft')?.status).toBe('open');
    expect(w.stripe.writes()).toEqual(['finalizeInvoice']);
    expect(purchase(w, 'p10')).toMatchObject({ status: 'active', cancel_at_period_end: false });

    if (release) release();
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
    // Not finalized twice; the open invoice voided once; never renewal-off.
    expect(w.stripe.writes()).toEqual(['finalizeInvoice', 'voidInvoice', 'cancelSubscription']);
    expect(w.stripe.callsOf('voidInvoice')).toHaveLength(1);
    expect(w.stripe.invoices.get('in_p10_draft')?.status).toBe('void');
    endedNow(w, 'p10');
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 0 });
  });
});

describe('p11: an open latest invoice', () => {
  it('with money due on a plan not in dunning: no finalize, voided, the plan ends now', async () => {
    const w = world();
    plan(w, 'p11a');
    openRenewal(w, 'p11a', 4_900);
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
    expect(w.stripe.writes()).toEqual(['voidInvoice', 'cancelSubscription']);
    expect(w.stripe.invoices.get('in_p11a_open')?.status).toBe('void');
    endedNow(w, 'p11a');
  });

  it('of $0: renewal off, the period kept (option A), the invoice left alone', async () => {
    const w = world();
    plan(w, 'p11b');
    openRenewal(w, 'p11b', 0);
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.writes()).toEqual(['setCancelAtPeriodEnd']);
    expect(w.stripe.invoices.get('in_p11b_open')?.status).toBe('open');
    renewalOff(w, 'p11b');
  });

  it.each(['past_due', 'unpaid'])(
    'of a %s plan: the unchanged dunning path (no fence read, no finalize), voided and ended now',
    async (status) => {
      const w = world();
      inDunning(w, 'p11c', status);
      disconnect(w);
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
      // runDunningCancel's own first call: the fence never read this plan.
      expect(w.stripe.calls[0]?.op).toBe('listOpenInvoices');
      expect(w.stripe.writes()).toEqual(['voidInvoice', 'cancelSubscription']);
      expect(w.stripe.invoices.get('in_p11c_renewal')?.status).toBe('void');
      expect(purchase(w, 'p11c')).toMatchObject({ status: 'canceled', entitlement_active: false });
      expect(w.stripe.charges).toEqual([]);
      nothingSent(w);
    },
  );

  describe('whose payment is still in flight: skipped this run, decided on the next', () => {
    const inFlight = (piStatus: string) => {
      const w = world();
      plan(w, 'p11d');
      openRenewal(w, 'p11d', 4_900, piStatus);
      disconnect(w);
      return w;
    };
    const skipped = async (w: World) => {
      const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
      const before = snapshot(w);
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 0 });
      expect(w.stripe.writes()).toEqual([]);
      expect(snapshot(w)).toBe(before);
      expect(w.stripe.invoices.get('in_p11d_open')?.status).toBe('open');
      expect(log.mock.calls.map(([m]) => String(m)).join('\n')).toContain(
        'disconnected coach: renewal payment in flight, left for the next run purchase=p11d',
      );
    };

    it.each(['processing', 'requires_capture'])(
      'payment %s, then it fails: the next run voids it and ends the plan now',
      async (piStatus) => {
        const w = inFlight(piStatus);
        await skipped(w);
        Object.assign(
          (w.stripe.invoices.get('in_p11d_open') as { payment_intent: Row }).payment_intent,
          {
            status: 'requires_payment_method',
          },
        );
        expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
        expect(w.stripe.writes()).toEqual(['voidInvoice', 'cancelSubscription']);
        endedNow(w, 'p11d');
      },
    );

    it.each(['processing', 'requires_capture'])(
      'payment %s, then it lands: the next run keeps the period the client paid for',
      async (piStatus) => {
        const w = inFlight(piStatus);
        await skipped(w);
        const inv = w.stripe.invoices.get('in_p11d_open') as unknown as Row & {
          payment_intent: Row;
        };
        Object.assign(inv, { status: 'paid', amount_paid: 4_900, amount_remaining: 0 });
        Object.assign(inv.payment_intent, { status: 'succeeded' });
        expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
        expect(w.stripe.writes()).toEqual(['setCancelAtPeriodEnd']);
        renewalOff(w, 'p11d');
      },
    );
  });
});

describe('p12: the guards LS N2 found unpinned', () => {
  it('oldest first, 100 per run: of 101 plans the newest waits for the next run', async () => {
    const w = world();
    const base = Date.UTC(2026, 10, 1);
    // Seeded newest first, so only the query's order can put the oldest first.
    for (let i = 100; i >= 0; i -= 1) {
      plan(w, `p12a-${i}`, { created_at: new Date(base + i * 60_000) });
    }
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 100, ended_now: 0, failed: 0 });
    expect(purchase(w, 'p12a-0').cancel_at_period_end).toBe(true);
    expect(purchase(w, 'p12a-99').cancel_at_period_end).toBe(true);
    expect(purchase(w, 'p12a-100').cancel_at_period_end).toBe(false);
    const order = w.stripe
      .callsOf('setCancelAtPeriodEnd')
      .map((c) => (c.args as { subscriptionId: string }).subscriptionId);
    expect(order.slice(0, 2)).toEqual(['sub_p12a-0', 'sub_p12a-1']);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(purchase(w, 'p12a-100').cancel_at_period_end).toBe(true);
  });

  it('a $0 renewal draft is not fenced: renewal off, the period kept, nothing finalized', async () => {
    const w = world();
    plan(w, 'p12b');
    w.stripe.addDraft('in_p12b_draft', 'sub_p12b', 0);
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.writes()).toEqual(['setCancelAtPeriodEnd']);
    expect(w.stripe.invoices.get('in_p12b_draft')?.status).toBe('draft');
    renewalOff(w, 'p12b');
  });

  it.each(['draft', 'open'])(
    'a plan already set to end at period end (leaving-coach mark) with an unpaid %s renewal is not ended now',
    async (kind) => {
      const w = world();
      plan(w, 'p12c', { cancel_at_period_end: true, renewal_off_for_deletion_at: new Date() });
      if (kind === 'draft') w.stripe.addDraft('in_p12c_renewal', 'sub_p12c', 4_900);
      else openRenewal(w, 'p12c', 4_900);
      disconnect(w);
      expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
      // The client's own cancel: the mark cleared, renewal already off, no Stripe call at all.
      expect(w.stripe.calls).toEqual([]);
      expect(purchase(w, 'p12c').renewal_off_for_deletion_at).toBeNull();
      renewalOff(w, 'p12c');
    },
  );

  it.each([
    [429, 'rate_limit', 'rate_limit_error'],
    [500, null, 'api_error'],
    [502, null, 'api_error'],
  ])(
    'finalize answers %i: the row is counted failed, nothing changes, the next run ends it',
    async (httpStatus, code, type) => {
      const w = world();
      plan(w, 'p12d');
      w.stripe.addDraft('in_p12d_draft', 'sub_p12d', 4_900);
      disconnect(w);
      w.stripe.finalizeErrors.push(
        new StripeConnectApiError(`Stripe API ${httpStatus}`, httpStatus, code, type),
      );
      const before = snapshot(w);
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 1 });
      expect(snapshot(w)).toBe(before);
      expect(w.stripe.writes()).toEqual(['finalizeInvoice']);
      expect(w.stripe.invoices.get('in_p12d_draft')?.status).toBe('draft');
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
      expect(w.stripe.writes()).toEqual([
        'finalizeInvoice',
        'finalizeInvoice',
        'voidInvoice',
        'cancelSubscription',
      ]);
      endedNow(w, 'p12d');
    },
  );
});

describe('p13: the renewal-off log line says why (LO N1)', () => {
  it('F1 adds cause coach_disconnected; a client ending the plan writes the same event without it', async () => {
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    const scheduled = () =>
      log.mock.calls
        .map(([m]) => String(m))
        .filter((m) => m.startsWith('{"event":"billing.client_cancel_scheduled"'))
        .map((m) => JSON.parse(m) as Row);
    const line = {
      event: 'billing.client_cancel_scheduled',
      purchase_id: 'p13',
      access_ends_at: PERIOD_END.toISOString(),
    };

    const at = { created_at: new Date(Date.UTC(2026, 9, 1)) };
    const w = world();
    plan(w, 'p13', at);
    disconnect(w);
    await endDisconnected(w.billing);
    expect(scheduled()).toEqual([{ ...line, cause: 'coach_disconnected' }]);

    log.mockClear();
    const own = world();
    plan(own, 'p13', at);
    await own.billing.cancelPlan('client-p13', 'p13');
    expect(scheduled()).toEqual([line]);
    // The rows the two paths write are the same.
    expect(purchase(own, 'p13')).toEqual(purchase(w, 'p13'));
  });
});

// FIX-1318-2 (B2 of round 2): "Connect Stripe again" (b#1319, CONNECT-FOLLOWUP-BE) moves the
// coach's SAME ConnectAccount row to a new Express account: the account id changes,
// deauthorized_at goes back to null, and charges, payouts and details stay false until onboarding
// is done. A plan sold before keeps the old account (stripe_destination_account, its
// on_behalf_of), which Stripe never charges again. Simulated with fixtures only.
describe('p14: plans still billing on behalf of the old account after "Connect Stripe again"', () => {
  const onOld = { stripe_destination_account: 'acct_c1' };
  /** What b#1319's swap writes to the row. */
  const reconnect = (w: World, coach = 'coach-1', account = 'acct_c1_new') =>
    Object.assign(w.fake.find('connectAccount', { coach_user_id: coach }) as Row, {
      stripe_account_id: account,
      deauthorized_at: null,
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
      disabled_reason: 'requirements.past_due',
    });

  it('p14a: a plan F1 had not reached when the coach reconnected: renewal off on the next run, once', async () => {
    const w = world();
    plan(w, 'p14a', onOld);
    disconnect(w);
    reconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.writes()).toEqual(['setCancelAtPeriodEnd']);
    renewalOff(w, 'p14a');
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 0 });
    expect(w.stripe.writes()).toEqual(['setCancelAtPeriodEnd']);
  });

  it('p14b: a renewal Stripe left as a draft on the old account: voided and the plan ends now', async () => {
    const w = world();
    plan(w, 'p14b', onOld);
    disconnect(w);
    reconnect(w);
    w.stripe.addDraft('in_p14b_draft', 'sub_p14b', 4_900);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
    expect(w.stripe.writes()).toEqual(['finalizeInvoice', 'voidInvoice', 'cancelSubscription']);
    expect(w.stripe.invoices.get('in_p14b_draft')?.status).toBe('void');
    endedNow(w, 'p14b');
  });

  it('p14c: Keep my plan after the reconnect: renewal goes off again on the next run', async () => {
    const w = world();
    plan(w, 'p14c', onOld);
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    reconnect(w);
    await w.stripe.resumeSubscription({ subscriptionId: 'sub_p14c', idempotencyKey: 'keep-p14c' });
    Object.assign(purchase(w, 'p14c'), { cancel_at_period_end: false });
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.subs.get('sub_p14c')?.cancel_at_period_end).toBe(true);
    renewalOff(w, 'p14c');
  });

  it('p14d: of 101 plans the first run ends 100; after the reconnect the next run still ends the last', async () => {
    const w = world();
    for (let i = 0; i <= 100; i += 1) plan(w, `p14d-${i}`, onOld);
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 100, ended_now: 0, failed: 0 });
    expect(purchase(w, 'p14d-100').cancel_at_period_end).toBe(false);
    reconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(purchase(w, 'p14d-100').cancel_at_period_end).toBe(true);
  });

  it('p14e: both picks share one limit of 100 per run, each oldest first', async () => {
    const w = world();
    const base = Date.UTC(2026, 10, 1);
    // coach-1 disconnected (first pick); coach-2 reconnected (second pick), seeded newest first.
    for (let i = 0; i < 60; i += 1) plan(w, `p14e-a${i}`, { created_at: new Date(base + i) });
    for (let i = 59; i >= 0; i -= 1) {
      plan(w, `p14e-b${i}`, {
        coach_user_id: 'coach-2',
        stripe_destination_account: 'acct_c2',
        created_at: new Date(base + 1_000 + i),
      });
    }
    disconnect(w);
    reconnect(w, 'coach-2', 'acct_c2_new');
    expect(await endDisconnected(w.billing)).toEqual({ ended: 100, ended_now: 0, failed: 0 });
    const off = (p: string) =>
      w.fake
        .rows('clientPurchase')
        .filter((r) => String(r.id).startsWith(p) && r.cancel_at_period_end === true)
        .map((r) => r.id);
    expect(off('p14e-a')).toHaveLength(60);
    expect(off('p14e-b').sort()).toEqual(Array.from({ length: 40 }, (_, i) => `p14e-b${i}`).sort());
    expect(await endDisconnected(w.billing)).toEqual({ ended: 20, ended_now: 0, failed: 0 });
    expect(off('p14e-b')).toHaveLength(60);
  });

  it('p14f control: a plan sold on the new account, or on the account its coach still has, is left alone', async () => {
    const w = world();
    plan(w, 'p14f-new', { stripe_destination_account: 'acct_c1_new' });
    plan(w, 'p14f-same', { coach_user_id: 'coach-2', stripe_destination_account: 'acct_c2' });
    plan(w, 'p14f-none', { coach_user_id: 'coach-2' });
    disconnect(w);
    reconnect(w);
    const before = snapshot(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 0, failed: 0 });
    expect(w.stripe.calls).toEqual([]);
    expect(snapshot(w)).toBe(before);
  });
});

describe('p15: the fence cases LS N1 found unpinned (round 2 MY5, MY7, MY8)', () => {
  it.each(['requires_action', 'requires_confirmation'])(
    'an open renewal whose payment is %s is not in flight: voided and the plan ends now',
    async (piStatus) => {
      const w = world();
      plan(w, 'p15a');
      openRenewal(w, 'p15a', 4_900, piStatus);
      disconnect(w);
      expect(await endDisconnected(w.billing)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
      expect(w.stripe.writes()).toEqual(['voidInvoice', 'cancelSubscription']);
      endedNow(w, 'p15a');
    },
  );

  it.each([
    ['an uncollectible latest invoice', { status: 'uncollectible' }],
    ['an open invoice with nothing remaining (amount_due set)', { amount_remaining: 0 }],
  ])('%s is not fenced: renewal off, the period kept, the invoice left alone', async (_n, over) => {
    const w = world();
    plan(w, 'p15b');
    Object.assign(openRenewal(w, 'p15b', 4_900), over);
    disconnect(w);
    expect(await endDisconnected(w.billing)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.writes()).toEqual(['setCancelAtPeriodEnd']);
    renewalOff(w, 'p15b');
  });
});

describe('p16: the second pick reads every page of connected accounts (LS C1)', () => {
  it('450 connected coaches: replaced accounts on pages 1 and 3 are both found, oldest first across pages; healthy plans on page 2 are never touched', async () => {
    const w = world();
    const base = Date.UTC(2026, 8, 1);
    const coach = (i: number) => `pc-${String(i).padStart(3, '0')}`;
    // With coach-1 and coach-2 the connected accounts are 452, read 200 per page by coach id:
    // pc-005 is on page 1, pc-250 on page 2 and pc-440 on page 3.
    for (let i = 0; i < 450; i += 1) {
      w.fake.seed('user', {
        id: coach(i),
        role: 'coach',
        deletion_confirmed_at: null,
        deleted_at: null,
      });
      w.fake.seed('connectAccount', {
        id: `ca-${coach(i)}`,
        coach_user_id: coach(i),
        stripe_account_id: `acct_${coach(i)}`,
        deauthorized_at: null,
      });
    }
    // Healthy and oldest of all: 30 plans on the account pc-250 still has.
    for (let i = 0; i < 30; i += 1) {
      plan(w, `p16-h${i}`, {
        coach_user_id: coach(250),
        stripe_destination_account: `acct_${coach(250)}`,
        created_at: new Date(base + i),
      });
    }
    // Page 3 (pc-440) holds the older replaced-account plans, page 1 (pc-005) the newer ones.
    for (let i = 0; i < 60; i += 1) {
      plan(w, `p16-c${i}`, {
        coach_user_id: coach(440),
        stripe_destination_account: `acct_${coach(440)}`,
        created_at: new Date(base + 1_000 + i),
      });
      plan(w, `p16-a${i}`, {
        coach_user_id: coach(5),
        stripe_destination_account: `acct_${coach(5)}`,
        created_at: new Date(base + 10_000 + i),
      });
    }
    for (const i of [5, 440]) {
      Object.assign(w.fake.find('connectAccount', { coach_user_id: coach(i) }) as Row, {
        stripe_account_id: `acct_${coach(i)}_new`,
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
      });
    }
    const off = (p: string) =>
      w.fake
        .rows('clientPurchase')
        .filter((r) => String(r.id).startsWith(p) && r.cancel_at_period_end === true)
        .map((r) => String(r.id))
        .sort();
    const ids = (p: string, n: number) => Array.from({ length: n }, (_, i) => `${p}${i}`).sort();

    expect(await endDisconnected(w.billing)).toEqual({ ended: 100, ended_now: 0, failed: 0 });
    expect(off('p16-c')).toEqual(ids('p16-c', 60));
    expect(off('p16-a')).toEqual(ids('p16-a', 40));
    expect(off('p16-h')).toEqual([]);

    expect(await endDisconnected(w.billing)).toEqual({ ended: 20, ended_now: 0, failed: 0 });
    expect(off('p16-a')).toEqual(ids('p16-a', 60));
    expect(off('p16-h')).toEqual([]);
    for (let i = 0; i < 30; i += 1) {
      expect(w.stripe.subs.get(`sub_p16-h${i}`)?.cancel_at_period_end).toBe(false);
    }
  });
});
