import { Logger } from '@nestjs/common';
import { AuditAction } from '../src/audit/audit.service';
import { BillingService } from '../src/billing/billing.service';

// Integration test: BillingService.handleEvent receives a Connect account.*
// event and forwards it to ConnectService.syncFromStripe / markDeauthorized.
// We verify the event is recorded once (idempotency) and the Connect handler
// is invoked with the right Stripe account id.

function makePrisma() {
  const processed: any[] = [];
  const stub: any = {
    _processed: processed,
    stripeProcessedEvent: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          processed.find((e) => e.stripe_event_id === where.stripe_event_id) ?? null,
      ),
      updateMany: jest.fn(async () => ({ count: 1 })),
      create: jest.fn(async ({ data }: any) => {
        if (processed.find((e) => e.stripe_event_id === data.stripe_event_id)) {
          const err: any = new Error('dup');
          err.code = 'P2002';
          throw err;
        }
        processed.push({ ...data, processed_at: new Date() });
        return data;
      }),
    },
    coachProfile: {
      findFirst: jest.fn(async () => null),
      findUnique: jest.fn(async () => null),
    },
    coachSubscription: {
      upsert: jest.fn(),
      update: jest.fn(),
      updateMany: jest.fn(async () => ({ count: 0 })),
    },
    invoice: { upsert: jest.fn(), findMany: jest.fn(async () => []) },
    paymentFailure: { create: jest.fn() },
  };
  stub.$transaction = jest.fn(async (cb: (tx: any) => Promise<any>) => cb(stub));
  return stub;
}

describe('BillingService — Connect webhook events', () => {
  let prisma: any;
  let connect: any;
  let svc: BillingService;

  beforeEach(() => {
    prisma = makePrisma();
    connect = {
      syncFromStripe: jest.fn(async () => null),
      markDeauthorized: jest.fn(async () => undefined),
    };
    svc = new BillingService(
      prisma,
      { capture: jest.fn(), identify: jest.fn() } as any,
      { write: jest.fn(async () => {}), list: jest.fn(async () => []) } as any,
      connect,
    );
  });

  it('forwards account.updated to ConnectService.syncFromStripe', async () => {
    const result = await svc.handleEvent({
      id: 'evt_account_1',
      type: 'account.updated',
      data: {
        object: {
          id: 'acct_abc',
          country: 'US',
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
        },
      },
    });
    expect(result.processed).toBe(true);
    expect(connect.syncFromStripe).toHaveBeenCalledWith('acct_abc');
    expect(connect.markDeauthorized).not.toHaveBeenCalled();
  });

  it('forwards capability.updated to ConnectService.syncFromStripe (uses obj.account)', async () => {
    // For capability.updated, `data.object` is the capability itself; the
    // parent account id is on `.account` rather than `.id`.
    const result = await svc.handleEvent({
      id: 'evt_capability_1',
      type: 'capability.updated',
      data: {
        object: {
          id: 'card_payments',
          account: 'acct_xyz',
          status: 'active',
        },
      },
    });
    expect(result.processed).toBe(true);
    expect(connect.syncFromStripe).toHaveBeenCalledWith('acct_xyz');
  });

  it('forwards account.application.deauthorized to ConnectService.markDeauthorized', async () => {
    const result = await svc.handleEvent({
      id: 'evt_deauth_1',
      type: 'account.application.deauthorized',
      data: { object: { id: 'acct_abc' } },
    });
    expect(result.processed).toBe(true);
    expect(connect.markDeauthorized).toHaveBeenCalledWith('acct_abc');
    expect(connect.syncFromStripe).not.toHaveBeenCalled();
  });

  it('is idempotent across duplicate Connect events', async () => {
    const event = {
      id: 'evt_repeat',
      type: 'account.updated',
      data: { object: { id: 'acct_abc' } },
    };
    const a = await svc.handleEvent(event);
    const b = await svc.handleEvent(event);
    expect(a.processed).toBe(true);
    expect(b.processed).toBe(false);
    expect(b.alreadyProcessed).toBe(true);
    expect(connect.syncFromStripe).toHaveBeenCalledTimes(1);
  });

  it('processes test-mode and live-mode events identically', async () => {
    // The handler does not branch on livemode — both modes go through the
    // same code path. We verify by sending two events that differ only in
    // the livemode flag.
    await svc.handleEvent({
      id: 'evt_test',
      type: 'account.updated',
      data: { object: { id: 'acct_test', livemode: false } },
    });
    await svc.handleEvent({
      id: 'evt_live',
      type: 'account.updated',
      data: { object: { id: 'acct_live', livemode: true } },
    });
    expect(connect.syncFromStripe).toHaveBeenNthCalledWith(1, 'acct_test');
    expect(connect.syncFromStripe).toHaveBeenNthCalledWith(2, 'acct_live');
  });
});

// DEAUTH-EVENT-BE (OR-1221-D1): the same handlers fed events in Stripe's real
// shape. Every event for a connected account carries a top-level `account`
// that names the connected account (docs.stripe.com/connect/webhooks). For
// account.application.deauthorized the data object is the Application, whose
// id is the platform's ca_ id and which has no account field
// (docs.stripe.com/api/events/types). For account.updated the data object is
// the Account (its id is the event's account); for capability.updated it is a
// Capability whose `account` is the event's account. The suite above keeps the
// older fixture shapes (no top-level `account`).
type HandledEvent = Parameters<BillingService['handleEvent']>[0];
// The handler's event type lists only id, type and data; Stripe also sends
// `object`, `livemode` and, for a connected account, `account`. The fixtures
// carry them, and a subtype needs no cast to reach handleEvent.
type RealStripeEvent = HandledEvent & {
  object: 'event';
  livemode: boolean;
  account?: unknown;
};
function realEvent(event: RealStripeEvent): HandledEvent {
  return event;
}

const APPLICATION = { id: 'ca_platform1', object: 'application', name: 'TGP' };

describe("BillingService — Connect events in Stripe's real shape (DEAUTH-EVENT-BE)", () => {
  let prisma: any;
  let connect: any;
  let audit: any;
  let svc: BillingService;
  let warn: jest.SpyInstance;

  beforeEach(() => {
    prisma = makePrisma();
    connect = {
      syncFromStripe: jest.fn(async () => null),
      markDeauthorized: jest.fn(async () => undefined),
    };
    audit = { write: jest.fn(async () => {}), list: jest.fn(async () => []) };
    svc = new BillingService(
      prisma,
      { capture: jest.fn(), identify: jest.fn() } as any,
      audit,
      connect,
    );
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  });

  afterEach(() => {
    warn.mockRestore();
  });

  const accountCalls = () => [
    ...connect.markDeauthorized.mock.calls.map((c: unknown[]) => c[0]),
    ...connect.syncFromStripe.mock.calls.map((c: unknown[]) => c[0]),
  ];

  it('d1: account.application.deauthorized marks the account named on the event (the data object is the application)', async () => {
    const result = await svc.handleEvent(
      realEvent({
        id: 'evt_deauth_real1',
        object: 'event',
        type: 'account.application.deauthorized',
        livemode: true,
        account: 'acct_real1',
        data: { object: { ...APPLICATION } },
      }),
    );
    expect(result.processed).toBe(true);
    expect(connect.markDeauthorized).toHaveBeenCalledTimes(1);
    expect(connect.markDeauthorized).toHaveBeenCalledWith('acct_real1');
    expect(connect.syncFromStripe).not.toHaveBeenCalled();
    expect(audit.write).toHaveBeenCalledTimes(1);
    expect(audit.write).toHaveBeenCalledWith({
      action: AuditAction.BILLING_SUBSCRIPTION_CANCELED,
      actorId: null,
      actorRole: 'system',
      targetUserId: null,
      targetType: 'connect_account',
      targetId: 'acct_real1',
      tenantCoachId: null,
      metadata: {
        stripe_event_id: 'evt_deauth_real1',
        stripe_event_type: 'account.application.deauthorized',
        stripe_account_id: 'acct_real1',
      },
    });
    expect(warn).not.toHaveBeenCalledWith(expect.stringContaining('missing account id'));
  });

  it('d2: the application shape with no event account logs the missing id and calls nothing', async () => {
    const result = await svc.handleEvent(
      realEvent({
        id: 'evt_deauth_noacct',
        object: 'event',
        type: 'account.application.deauthorized',
        livemode: true,
        data: { object: { id: 'ca_platform1', object: 'application' } },
      }),
    );
    expect(result.processed).toBe(true);
    expect(warn).toHaveBeenCalledWith(
      'Connect deauthorized event evt_deauth_noacct missing account id',
    );
    expect(connect.markDeauthorized).not.toHaveBeenCalled();
    expect(connect.syncFromStripe).not.toHaveBeenCalled();
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('d3: the older fixture shape (an account id as the data object id, no event account) still marks that account', async () => {
    const result = await svc.handleEvent({
      id: 'evt_deauth_old',
      type: 'account.application.deauthorized',
      data: { object: { id: 'acct_abc' } },
    });
    expect(result.processed).toBe(true);
    expect(connect.markDeauthorized).toHaveBeenCalledTimes(1);
    expect(connect.markDeauthorized).toHaveBeenCalledWith('acct_abc');
    expect(audit.write).toHaveBeenCalledWith(
      expect.objectContaining({ targetType: 'connect_account', targetId: 'acct_abc' }),
    );
  });

  it.each([
    {
      name: 'account.updated (the data object is the Account)',
      event: {
        id: 'evt_account_real',
        type: 'account.updated',
        account: 'acct_a',
        object: { id: 'acct_a', object: 'account', charges_enabled: true, payouts_enabled: true },
      },
      expected: 'acct_a',
    },
    {
      name: 'capability.updated (the data object is a Capability)',
      event: {
        id: 'evt_capability_real',
        type: 'capability.updated',
        account: 'acct_b',
        object: { id: 'card_payments', object: 'capability', account: 'acct_b', status: 'active' },
      },
      expected: 'acct_b',
    },
  ])('d4: $name in the real shape still syncs $expected', async ({ event, expected }) => {
    const result = await svc.handleEvent(
      realEvent({
        id: event.id,
        object: 'event',
        type: event.type,
        livemode: true,
        account: event.account,
        data: { object: event.object },
      }),
    );
    expect(result.processed).toBe(true);
    expect(connect.syncFromStripe).toHaveBeenCalledTimes(1);
    expect(connect.syncFromStripe).toHaveBeenCalledWith(expected);
    expect(connect.markDeauthorized).not.toHaveBeenCalled();
    expect(audit.write).toHaveBeenCalledWith({
      action: AuditAction.BILLING_SUBSCRIPTION_UPDATED,
      actorId: null,
      actorRole: 'system',
      targetUserId: null,
      targetType: 'connect_account',
      targetId: expected,
      tenantCoachId: null,
      metadata: {
        stripe_event_id: event.id,
        stripe_event_type: event.type,
        stripe_account_id: expected,
      },
    });
  });

  it('d5: a real deauthorized event delivered twice is processed once', async () => {
    const event = realEvent({
      id: 'evt_deauth_twice',
      object: 'event',
      type: 'account.application.deauthorized',
      livemode: true,
      account: 'acct_real1',
      data: { object: { ...APPLICATION } },
    });
    const first = await svc.handleEvent(event);
    const second = await svc.handleEvent(event);
    expect(first.processed).toBe(true);
    expect(second.processed).toBe(false);
    expect(second.alreadyProcessed).toBe(true);
    expect(connect.markDeauthorized).toHaveBeenCalledTimes(1);
    expect(connect.markDeauthorized).toHaveBeenCalledWith('acct_real1');
    expect(audit.write).toHaveBeenCalledTimes(1);
  });

  it.each([
    {
      name: 'a number on a deauthorized application event',
      type: 'account.application.deauthorized',
      account: 12345,
      object: { ...APPLICATION },
      expected: null,
    },
    {
      name: 'an empty string on a deauthorized application event',
      type: 'account.application.deauthorized',
      account: '',
      object: { ...APPLICATION },
      expected: null,
    },
    {
      name: 'the application id itself on a deauthorized application event',
      type: 'account.application.deauthorized',
      account: 'ca_platform1',
      object: { ...APPLICATION },
      expected: null,
    },
    {
      name: 'null with an account id as the data object id',
      type: 'account.application.deauthorized',
      account: null,
      object: { id: 'acct_fallback' },
      expected: 'acct_fallback',
    },
    {
      name: 'an empty string with an account id as the data object id',
      type: 'account.application.deauthorized',
      account: '',
      object: { id: 'acct_fallback' },
      expected: 'acct_fallback',
    },
    {
      name: 'a non-account id with an account id as the data object id',
      type: 'account.application.deauthorized',
      account: 'cus_notanaccount',
      object: { id: 'acct_fallback' },
      expected: 'acct_fallback',
    },
    {
      name: 'a number on account.updated',
      type: 'account.updated',
      account: 42,
      object: { id: 'acct_a', object: 'account' },
      expected: 'acct_a',
    },
    {
      name: 'an empty string on capability.updated',
      type: 'capability.updated',
      account: '',
      object: { id: 'card_payments', object: 'capability', account: 'acct_b' },
      expected: 'acct_b',
    },
  ])(
    'd6: an event account that is not an account id ($name) falls back to the data object',
    async ({ type, account, object, expected }) => {
      const result = await svc.handleEvent(
        realEvent({
          id: 'evt_bad_account',
          object: 'event',
          type,
          livemode: true,
          account,
          data: { object },
        }),
      );
      expect(result.processed).toBe(true);
      for (const id of accountCalls()) {
        expect(typeof id === 'string' && id.startsWith('acct_')).toBe(true);
      }
      if (expected === null) {
        expect(accountCalls()).toEqual([]);
        expect(audit.write).not.toHaveBeenCalled();
        expect(warn).toHaveBeenCalledWith(expect.stringContaining('missing account id'));
      } else {
        expect(accountCalls()).toEqual([expected]);
        expect(audit.write).toHaveBeenCalledWith(
          expect.objectContaining({ targetType: 'connect_account', targetId: expected }),
        );
      }
    },
  );

  it.each([
    {
      type: 'account.updated',
      object: { id: 'acct_object', object: 'account' },
      called: 'syncFromStripe',
    },
    {
      type: 'capability.updated',
      object: { id: 'card_payments', object: 'capability', account: 'acct_object' },
      called: 'syncFromStripe',
    },
    {
      type: 'account.application.deauthorized',
      object: { id: 'acct_object' },
      called: 'markDeauthorized',
    },
  ])(
    "d7: $type with two different account ids uses the event's account over the data object",
    async ({ type, object, called }) => {
      const result = await svc.handleEvent(
        realEvent({
          id: 'evt_two_accounts',
          object: 'event',
          type,
          livemode: true,
          account: 'acct_event',
          data: { object },
        }),
      );
      expect(result.processed).toBe(true);
      expect(accountCalls()).toEqual(['acct_event']);
      expect(connect[called]).toHaveBeenCalledWith('acct_event');
      expect(audit.write).toHaveBeenCalledWith(
        expect.objectContaining({ targetType: 'connect_account', targetId: 'acct_event' }),
      );
    },
  );
});
