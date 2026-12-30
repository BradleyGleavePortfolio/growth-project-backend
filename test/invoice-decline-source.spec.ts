// STRIPE-WEBHOOK-GUARD-BE (OR-1221-G1, sweep finding F2). On Stripe API
// 2024-09-30.acacia an Invoice has no last_payment_error field: the decline
// lives on the invoice's PaymentIntent (last_payment_error.code, .decline_code,
// .message; https://docs.stripe.com/api/payment_intents/object). The
// invoice.payment_failed prefetch already reads the live invoice with
// payment_intent expanded (StripeConnectApiService.retrieveInvoice), so the
// decline is taken from there, with no extra Stripe call. Order: the
// prefetched PaymentIntent decline, then the old invoice read, then the
// generic fallback. `deliver` is the BillingService order: prefetch out of the
// transaction, then handle on it. Events use Stripe's real Event shape.
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { makeFakePrisma } from './support/b-recur-fakes';

const NOW = Math.floor(Date.now() / 1000);
const DAY = 86400;
const PERIOD = NOW + 30 * DAY;
const FALLBACK = 'invoice_payment_failed';

const DECLINE = {
  type: 'card_error',
  code: 'card_declined',
  decline_code: 'insufficient_funds',
  message: 'Your card has insufficient funds.',
  doc_url: 'https://docs.stripe.com/error-codes/card-declined',
};

type Row = Record<string, unknown>;

let seq = 0;
// invoice.payment_failed as an acacia destination sends it: payment_intent is
// an id and the invoice carries no last_payment_error.
function failedEvent(invoice: Row = {}): Row & { id: string; type: string; data: { object: Row } } {
  seq += 1;
  return {
    id: `evt_decline_${seq}`,
    object: 'event',
    api_version: '2024-09-30.acacia',
    created: NOW,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type: 'invoice.payment_failed',
    data: {
      object: {
        id: 'in_renew',
        object: 'invoice',
        subscription: 'sub_d',
        customer: 'cus_d',
        status: 'open',
        amount_due: 4900,
        attempt_count: 1,
        billing_reason: 'subscription_cycle',
        payment_intent: 'pi_renew',
        ...invoice,
      },
    },
  };
}

// The live invoice retrieveInvoice returns (payment_intent expanded).
function liveInvoice(paymentIntent: unknown): Row {
  return {
    id: 'in_renew',
    object: 'invoice',
    status: 'open',
    subscription: 'sub_d',
    payment_intent: paymentIntent,
  };
}

function expandedIntent(lastPaymentError: unknown): Row {
  return {
    id: 'pi_renew',
    object: 'payment_intent',
    status: 'requires_payment_method',
    client_secret: 'pi_renew_client_part',
    last_payment_error: lastPaymentError,
  };
}

function harness(purchase: Row = {}) {
  const prisma = makeFakePrisma();
  prisma._packages.push({ id: 'pkg', billing_type: 'recurring', interval: 'month' });
  prisma._purchases.push({
    id: 'cp_d',
    client_user_id: 'client',
    coach_user_id: 'coach',
    package_id: 'pkg',
    amount_cents: 4900,
    currency: 'usd',
    billing_type: 'recurring',
    stripe_checkout_session_id: 'sub_d',
    stripe_subscription_id: 'sub_d',
    stripe_payment_intent_id: 'pi_first',
    stripe_customer_id: 'cus_d',
    status: 'active',
    entitlement_active: true,
    cancel_at_period_end: false,
    current_period_end: new Date(PERIOD * 1000),
    canceled_at: null,
    trial_days: null,
    trial_started_at: null,
    last_error: null,
    created_at: new Date(Date.now() - 60_000),
    updated_at: new Date(Date.now() - 60_000),
    ...purchase,
  });
  let invoice: Row = liveInvoice(expandedIntent(DECLINE));
  const stripe = {
    retrieveInvoice: jest.fn(async () => ({ ...invoice })),
    retrieveSubscription: jest.fn(async () => ({
      id: 'sub_d',
      status: 'past_due',
      latest_invoice: 'in_renew',
    })),
    retrievePaymentIntent: jest.fn(async () => {
      throw new Error('no PaymentIntent read is expected');
    }),
    retrieveCharge: jest.fn(async () => {
      throw new Error('no Charge read is expected');
    }),
  };
  const dunning = {
    recordFailure: jest.fn(async () => ({})),
    recordResolution: jest.fn(async () => null),
    terminate: jest.fn(async () => null),
  };
  const svc = new CheckoutWebhookHandlerService(
    prisma,
    stripe as unknown as ConstructorParameters<typeof CheckoutWebhookHandlerService>[1],
    undefined,
    dunning as unknown as ConstructorParameters<typeof CheckoutWebhookHandlerService>[3],
  );
  const deliver = async (e: ReturnType<typeof failedEvent>) =>
    svc.handle(e, prisma, await svc.prefetchForOuterTx(e));
  const stripeCalls = () => Object.values(stripe).reduce((n, fn) => n + fn.mock.calls.length, 0);
  return {
    svc,
    prisma,
    stripe,
    dunning,
    deliver,
    stripeCalls,
    row: () => prisma._purchases[0] as Row,
    reason: () =>
      (dunning.recordFailure.mock.calls[0] as unknown[] | undefined)?.[0] as Row | undefined,
    setInvoice: (i: Row) => {
      invoice = i;
    },
  };
}

// A first checkout attempt (never entitled): only the decline message is kept.
const FIRST_ATTEMPT: Row = {
  status: 'pending',
  entitlement_active: false,
  current_period_end: null,
};

describe('F2: a renewal decline keeps its real reason (acacia invoice shape)', () => {
  it('(d1, failed before) the stored last_error and dunning reason come from the expanded PaymentIntent', async () => {
    const h = harness();
    const result = await h.deliver(failedEvent());
    expect(result).toMatchObject({ claimed: true, purchase_id: 'cp_d' });
    expect(h.row().status).toBe('past_due');
    expect(h.row().last_error).toBe('card_declined');
    expect(h.dunning.recordFailure).toHaveBeenCalledTimes(1);
    expect(h.reason()).toMatchObject({
      stripe_invoice_id: 'in_renew',
      reason: 'Your card has insufficient funds.',
    });
  });

  it('(d1, failed before) a declined first attempt stores the decline code, never the message (C-690-1: the client reads last_error)', async () => {
    const h = harness(FIRST_ATTEMPT);
    const result = await h.deliver(failedEvent({ billing_reason: 'subscription_create' }));
    expect(result).toMatchObject({ reason: 'first_attempt_declined' });
    expect(h.row().last_error).toBe('card_declined');
    expect(h.dunning.recordFailure).not.toHaveBeenCalled();
  });

  it('(d1, failed before) the prefetch carries the decline it read: code, decline_code and message', async () => {
    const h = harness();
    const pre = await h.svc.prefetchForOuterTx(failedEvent());
    expect(pre).toMatchObject({
      failedInvoiceStatus: 'open',
      failedInvoiceDecline: {
        code: 'card_declined',
        decline_code: 'insufficient_funds',
        message: 'Your card has insufficient funds.',
      },
    });
  });

  it.each([
    ['a plain id', 'pi_renew'],
    ['null', null],
    ['expanded with no last_payment_error', expandedIntent(null)],
  ])('(d2) payment_intent as %s: the generic fallback, as before', async (_label, pi) => {
    const h = harness();
    h.setInvoice(liveInvoice(pi));
    await h.deliver(failedEvent());
    expect(h.row().status).toBe('past_due');
    expect(h.row().last_error).toBe(FALLBACK);
    expect(h.reason()).toMatchObject({ reason: null });

    const first = harness(FIRST_ATTEMPT);
    first.setInvoice(liveInvoice(pi));
    await first.deliver(failedEvent({ billing_reason: 'subscription_create' }));
    expect(first.row().last_error).toBe(FALLBACK);
  });

  it('(d3) the old invented shape (last_payment_error on the invoice) still works when the live PaymentIntent has none', async () => {
    const h = harness();
    h.setInvoice(liveInvoice(expandedIntent(null)));
    await h.deliver(
      failedEvent({
        last_payment_error: { code: 'expired_card', message: 'Your card has expired.' },
      }),
    );
    expect(h.row().last_error).toBe('expired_card');
    expect(h.reason()).toMatchObject({ reason: 'Your card has expired.' });
  });

  it('(d3, failed before) when both exist, the live PaymentIntent wins', async () => {
    const h = harness();
    await h.deliver(
      failedEvent({
        last_payment_error: { code: 'expired_card', message: 'Your card has expired.' },
      }),
    );
    expect(h.row().last_error).toBe('card_declined');
    expect(h.reason()).toMatchObject({ reason: 'Your card has insufficient funds.' });
  });

  it('(d3, failed before) a PaymentIntent code that is not a plain Stripe code is never stored as last_error', async () => {
    const h = harness();
    h.setInvoice(
      liveInvoice(
        expandedIntent({ code: 'Card Declined <b>', message: 'Your card was declined.' }),
      ),
    );
    await h.deliver(failedEvent());
    expect(h.row().last_error).toBe(FALLBACK);
    expect(h.reason()).toMatchObject({ reason: 'Your card was declined.' });
  });

  // LO-1316-1 C2: Stripe says a decline message can be shown to users only
  // for card errors; any other type carries developer text that can name
  // object ids. The coach card shows the dunning reason, else last_error
  // (coach-money.service.ts getAttention), so neither may hold that text.
  it.each([
    ['api_error', null, 'pi_fakeapierr1'],
    ['invalid_request_error', 'resource_missing', 'pm_fakeinvalid2'],
    ['idempotency_error', 'idempotency_key_in_use', 'pi_fakeidem3'],
  ])(
    '(d5, failed before) a decline of type %s: its message never reaches the coach card or last_error; the code or the fallback shows',
    async (type, code, objectId) => {
      const error = { type, code, message: `The request failed for ${objectId}.` };
      const h = harness();
      h.setInvoice(liveInvoice(expandedIntent(error)));
      const pre = await h.svc.prefetchForOuterTx(failedEvent());
      expect(pre.failedInvoiceDecline).toEqual({ code, decline_code: null, message: null });
      await h.deliver(failedEvent());
      expect(h.row().status).toBe('past_due');
      expect(h.row().last_error).toBe(code ?? FALLBACK);
      expect(h.reason()).toMatchObject({ reason: null });
      const coachCard = String(h.reason()?.reason ?? h.row().last_error);
      expect(coachCard).toBe(code ?? FALLBACK);
      expect(coachCard).not.toContain(objectId);

      const first = harness(FIRST_ATTEMPT);
      first.setInvoice(liveInvoice(expandedIntent(error)));
      await first.deliver(failedEvent({ billing_reason: 'subscription_create' }));
      expect(first.row().last_error).toBe(code ?? FALLBACK);
    },
  );

  it('(d4) the prefetch makes no extra Stripe call: one invoice read, one subscription read, nothing else', async () => {
    const h = harness();
    await h.deliver(failedEvent());
    expect(h.stripe.retrieveInvoice).toHaveBeenCalledTimes(1);
    expect(h.stripe.retrieveInvoice).toHaveBeenCalledWith('in_renew');
    expect(h.stripe.retrieveSubscription).toHaveBeenCalledTimes(1);
    expect(h.stripe.retrievePaymentIntent).not.toHaveBeenCalled();
    expect(h.stripeCalls()).toBe(2);
  });

  it('(d4) a failed invoice read still redelivers, with no decline guessed', async () => {
    const h = harness();
    h.stripe.retrieveInvoice.mockRejectedValueOnce(new Error('stripe down'));
    const e = failedEvent();
    const pre = await h.svc.prefetchForOuterTx(e);
    expect(pre).toEqual({ failedInvoiceStatus: null });
    await expect(h.svc.handle(e, h.prisma, pre)).rejects.toThrow(/redeliver/);
    expect(h.row().status).toBe('active');
    expect(h.row().last_error).toBeNull();
  });
});
