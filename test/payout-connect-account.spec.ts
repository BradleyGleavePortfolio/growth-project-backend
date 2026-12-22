// STRIPE-WEBHOOK-GUARD-BE (OR-1221-G1, sweep finding F3). A Payout object has
// no account field (https://docs.stripe.com/api/payouts/object). For an event
// from a "Connected accounts" destination, Stripe names the coach's account on
// the event itself: "Each event for a connected account contains a top-level
// account property that identifies the connected account"
// (https://docs.stripe.com/connect/webhooks). Both payout routing paths take
// event.account first (when it is an acct_ id), then the old
// data.object.account read, then null. The router itself is a no-op while
// FEATURE_BANK_PAYOUTS_V2 is off; these tests stub it and check what it is given.
import { Logger } from '@nestjs/common';
import type { Request } from 'express';
import { signStripePayload } from '../src/billing/stripe-signature';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { PayoutRoutingService } from '../src/payouts-v2/payout-routing.service';
import { PayoutsV2WebhookController } from '../src/payouts-v2/payouts-v2-webhook.controller';

const SECRET = 'test-signing-secret-payout-account';
const NOW = Math.floor(Date.now() / 1000);

type Row = Record<string, unknown>;
type PayoutEvent = Row & { id: string; type: string; data: { object: Row } };

// A payout event in Stripe's real Connect shape: the account is top-level and
// the Payout object carries none.
function payoutEvent(
  type: 'payout.paid' | 'payout.failed',
  account: unknown,
  payout: Row = {},
  omitAccount = false,
): PayoutEvent {
  const evt: PayoutEvent = {
    id: `evt_${type}_1`,
    object: 'event',
    api_version: '2024-09-30.acacia',
    account,
    created: NOW,
    livemode: false,
    pending_webhooks: 1,
    request: { id: null, idempotency_key: null },
    type,
    data: {
      object: {
        id: 'po_1',
        object: 'payout',
        amount: 4200,
        arrival_date: NOW + 2 * 86400,
        automatic: true,
        balance_transaction: 'txn_1',
        created: NOW,
        currency: 'usd',
        destination: 'ba_1',
        failure_code: type === 'payout.failed' ? 'account_closed' : null,
        failure_message: type === 'payout.failed' ? 'The bank account has been closed.' : null,
        livemode: false,
        metadata: {},
        method: 'standard',
        source_type: 'card',
        status: type === 'payout.failed' ? 'failed' : 'paid',
        type: 'bank_account',
        ...payout,
      },
    },
  };
  if (omitAccount) delete evt.account;
  return evt;
}

function routerStub() {
  return {
    routePayoutWebhook: jest.fn(async () => ({
      routed: false,
      kind: 'STRIPE_EXPRESS',
      feeTier: 'card',
      action: 'noop',
      reason: 'flag_off',
    })),
  };
}

// Path 1: CheckoutWebhookHandlerService.handle -> firePayoutRouting.
async function viaCheckoutHandler(evt: PayoutEvent): Promise<unknown> {
  const router = routerStub();
  const svc = new CheckoutWebhookHandlerService(
    {} as unknown as ConstructorParameters<typeof CheckoutWebhookHandlerService>[0],
    {} as unknown as ConstructorParameters<typeof CheckoutWebhookHandlerService>[1],
    undefined,
    undefined,
    undefined,
    undefined,
    router as unknown as PayoutRoutingService,
  );
  await svc.handle(evt);
  expect(router.routePayoutWebhook).toHaveBeenCalledTimes(1);
  return (router.routePayoutWebhook.mock.calls[0] as unknown[])[0];
}

// Path 2: POST /v1/webhooks/payouts-v2/stripe-connect (signed).
async function viaPayoutsV2Controller(evt: PayoutEvent): Promise<unknown> {
  const router = routerStub();
  const controller = new PayoutsV2WebhookController(router as unknown as PayoutRoutingService);
  const raw = JSON.stringify(evt);
  const req = { rawBody: Buffer.from(raw, 'utf8') } as unknown as Request;
  await expect(
    controller.handle(req, signStripePayload({ payload: raw, secret: SECRET })),
  ).resolves.toMatchObject({ received: true });
  expect(router.routePayoutWebhook).toHaveBeenCalledTimes(1);
  return (router.routePayoutWebhook.mock.calls[0] as unknown[])[0];
}

const PATHS: Array<[string, (evt: PayoutEvent) => Promise<unknown>]> = [
  ['firePayoutRouting', viaCheckoutHandler],
  ['the payouts-v2 controller', viaPayoutsV2Controller],
];

describe('F3: payout routing finds the coach from the event account', () => {
  beforeEach(() => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    delete process.env.STRIPE_WEBHOOK_SECRET;
    jest.restoreAllMocks();
  });

  describe.each(PATHS)('through %s', (_name, route) => {
    it.each(['payout.paid', 'payout.failed'] as const)(
      '(p1, failed before) %s in the real Connect shape reaches the router with event.account',
      async (type) => {
        await expect(route(payoutEvent(type, 'acct_x'))).resolves.toEqual({
          connectedAccountId: 'acct_x',
          payoutId: 'po_1',
          eventType: type,
        });
      },
    );

    it('(p1, failed before) event.account wins over an old data.object.account', async () => {
      await expect(
        route(payoutEvent('payout.paid', 'acct_x', { account: 'acct_old_shape' })),
      ).resolves.toMatchObject({ connectedAccountId: 'acct_x' });
    });

    it('(p2) event.account missing: the old data.object.account read, as before', async () => {
      await expect(
        route(payoutEvent('payout.paid', undefined, { account: 'acct_old_shape' }, true)),
      ).resolves.toMatchObject({ connectedAccountId: 'acct_old_shape' });
    });

    it('(p2) event.account missing and no data.object.account: null, as before', async () => {
      await expect(route(payoutEvent('payout.failed', undefined, {}, true))).resolves.toEqual({
        connectedAccountId: null,
        payoutId: 'po_1',
        eventType: 'payout.failed',
      });
      await expect(route(payoutEvent('payout.failed', null))).resolves.toMatchObject({
        connectedAccountId: null,
      });
    });

    it.each([
      ['a non-acct_ string', 'cus_not_an_account'],
      ['an empty string', ''],
      ['a number', 42],
      ['an object', { id: 'acct_x' }],
    ])('(p2) a %s event.account is ignored', async (_label, account) => {
      await expect(
        route(payoutEvent('payout.paid', account, { account: 'acct_old_shape' })),
      ).resolves.toMatchObject({ connectedAccountId: 'acct_old_shape' });
      await expect(route(payoutEvent('payout.paid', account))).resolves.toMatchObject({
        connectedAccountId: null,
      });
    });
  });
});
