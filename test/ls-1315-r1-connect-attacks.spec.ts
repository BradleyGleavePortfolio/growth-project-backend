import { Logger } from '@nestjs/common';
import { BillingService } from '../src/billing/billing.service';
import { StripeWebhookController } from '../src/billing/stripe-webhook.controller';
import { signStripePayload } from '../src/billing/stripe-signature';
import { ConnectService } from '../src/connect/connect.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import {
  isConnectAccountReadyForCheckout,
  isConnectAccountReadyForSale,
} from '../src/connect/connect-readiness';

// LS-1315-1 (review seat LS, round 1, b#1315 DEAUTH-EVENT-BE): attack cases
// for the Connect account handlers at the reviewed head. Every case is green
// at the head; X2 to X7 are red at main 954668dc (a real disconnect was never
// recorded there). Not a B-TEST: no case here fails at the head.
// - X5 pins that a failing markDeauthorized fails the delivery and rolls the
//   dedup row back (AUDIT C1: no other suite catches a swallowed error).
// - X7b pins today's behaviour for AUDIT C2 (builder follow-up 5): after a
//   disconnect, a Connect account event whose Stripe read still answers with
//   charges and payouts on turns the share-link predicate back to ready. A
//   fix would flip its last three expectations.

// A prisma stub whose $transaction rolls the dedup table back when the
// callback throws, like Postgres does.
function makePrisma(accounts: any[] = []) {
  let processed: any[] = [];
  const stub: any = {
    get _processed() {
      return processed;
    },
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
        processed.push({ ...data });
        return data;
      }),
    },
    connectAccount: {
      findUnique: jest.fn(
        async ({ where }: any) =>
          accounts.find((a) => Object.entries(where).every(([k, v]) => a[k] === v)) ?? null,
      ),
      update: jest.fn(async ({ where, data }: any) => {
        const row = accounts.find((a) => Object.entries(where).every(([k, v]) => a[k] === v));
        if (!row) throw new Error('not found');
        Object.assign(row, data);
        return { ...row };
      }),
    },
  };
  stub.$transaction = jest.fn(async (cb: (tx: any) => Promise<any>) => {
    const snapshot = [...processed];
    try {
      return await cb(stub);
    } catch (e) {
      processed = snapshot;
      throw e;
    }
  });
  return stub;
}

const APPLICATION = { id: 'ca_platform1', object: 'application', name: 'TGP' };
function deauth(id: string, account: unknown, object: any = { ...APPLICATION }) {
  return {
    id,
    object: 'event',
    type: 'account.application.deauthorized',
    livemode: true,
    account,
    data: { object },
  } as any;
}

function coachRow(over: Partial<any> = {}) {
  return {
    id: 'row-1',
    coach_user_id: 'coach-1',
    stripe_account_id: 'acct_coach1',
    country: 'US',
    default_currency: 'usd',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    requirements_due: null,
    disabled_reason: null,
    deauthorized_at: null as Date | null,
    created_at: new Date(),
    updated_at: new Date(),
    ...over,
  };
}

describe('LS-1315-1 attacks on the Connect account handlers (b#1315)', () => {
  let warn: jest.SpyInstance;
  let error: jest.SpyInstance;
  beforeEach(() => {
    warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    error = jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
  });
  afterEach(() => {
    warn.mockRestore();
    error.mockRestore();
  });

  function billingWith(prisma: any, connect: any) {
    const audit = { write: jest.fn(async () => {}), list: jest.fn(async () => []) };
    const svc = new BillingService(
      prisma,
      { capture: jest.fn(), identify: jest.fn() } as any,
      audit as any,
      connect,
    );
    return { svc, audit };
  }

  it.each([
    ['an array', ['acct_x']],
    ['an object', { id: 'acct_x' }],
    ['true', true],
    ['leading space', ' acct_x'],
    ['upper case', 'ACCT_X'],
  ])('X1 event account %s on the application shape reaches nothing', async (_n, account) => {
    const connect = { syncFromStripe: jest.fn(), markDeauthorized: jest.fn() };
    const { svc, audit } = billingWith(makePrisma(), connect);
    const r = await svc.handleEvent(deauth('evt_x1', account));
    expect(r.processed).toBe(true);
    expect(connect.markDeauthorized).not.toHaveBeenCalled();
    expect(audit.write).not.toHaveBeenCalled();
  });

  it('X1b the bare prefix acct_ is passed through (no row matches it)', async () => {
    const accounts = [coachRow()];
    const prisma = makePrisma(accounts);
    const connect = new ConnectService(prisma, { retrieveAccount: jest.fn() } as any);
    const spy = jest.spyOn(connect, 'markDeauthorized');
    const { svc } = billingWith(prisma, connect);
    const r = await svc.handleEvent(deauth('evt_x1b', 'acct_'));
    expect(r.processed).toBe(true);
    expect(spy).toHaveBeenCalledWith('acct_');
    expect(accounts[0].deauthorized_at).toBeNull();
  });

  it('X2 a real disconnect for an acct id with no coach row logs and finishes (no throw, no redelivery loop)', async () => {
    const accounts = [coachRow()];
    const prisma = makePrisma(accounts);
    const connect = new ConnectService(prisma, { retrieveAccount: jest.fn() } as any);
    const { svc, audit } = billingWith(prisma, connect);
    const r = await svc.handleEvent(deauth('evt_x2', 'acct_unknown'));
    expect(r.processed).toBe(true);
    expect(prisma.connectAccount.update).not.toHaveBeenCalled();
    expect(accounts[0].deauthorized_at).toBeNull();
    expect(warn).toHaveBeenCalledWith(
      'markDeauthorized: no ConnectAccount mirror for acct_unknown',
    );
    expect(audit.write).toHaveBeenCalledTimes(1);
    expect(prisma._processed.map((p: any) => p.stripe_event_id)).toEqual(['evt_x2']);
  });

  it('X3 a real disconnect marks the right coach row end to end (real ConnectService), other coach untouched', async () => {
    const accounts = [
      coachRow(),
      coachRow({ id: 'row-2', coach_user_id: 'coach-2', stripe_account_id: 'acct_coach2' }),
    ];
    const prisma = makePrisma(accounts);
    const connect = new ConnectService(prisma, { retrieveAccount: jest.fn() } as any);
    const { svc } = billingWith(prisma, connect);
    await svc.handleEvent(deauth('evt_x3', 'acct_coach1'));
    expect(accounts[0].deauthorized_at).toBeInstanceOf(Date);
    expect(accounts[0].charges_enabled).toBe(false);
    expect(accounts[0].payouts_enabled).toBe(false);
    expect(isConnectAccountReadyForSale(accounts[0])).toBe(false);
    expect(accounts[1].deauthorized_at).toBeNull();
    expect(accounts[1].charges_enabled).toBe(true);
  });

  it('X4 two deliveries of the same event at once: one marks, one is a duplicate', async () => {
    const connect = { syncFromStripe: jest.fn(), markDeauthorized: jest.fn(async () => undefined) };
    const { svc } = billingWith(makePrisma(), connect);
    const e = deauth('evt_x4', 'acct_coach1');
    const [a, b] = await Promise.all([svc.handleEvent(e), svc.handleEvent(e)]);
    expect([a.processed, b.processed].sort()).toEqual([false, true]);
    expect(connect.markDeauthorized).toHaveBeenCalledTimes(1);
  });

  it('X5 markDeauthorized throws: the delivery fails, the dedup row rolls back, the redelivery marks', async () => {
    const prisma = makePrisma();
    const connect = {
      syncFromStripe: jest.fn(),
      markDeauthorized: jest
        .fn()
        .mockRejectedValueOnce(new Error('db down'))
        .mockResolvedValueOnce(undefined),
    };
    const { svc, audit } = billingWith(prisma, connect);
    const e = deauth('evt_x5', 'acct_coach1');
    await expect(svc.handleEvent(e)).rejects.toThrow('db down');
    expect(prisma._processed).toEqual([]);
    expect(audit.write).not.toHaveBeenCalled();
    const again = await svc.handleEvent(e);
    expect(again.processed).toBe(true);
    expect(connect.markDeauthorized).toHaveBeenCalledTimes(2);
    expect(connect.markDeauthorized).toHaveBeenLastCalledWith('acct_coach1');
  });

  it('X6 signed with the connected-accounts secret through the controller: the event account survives to markDeauthorized', async () => {
    const saved = { ...process.env };
    process.env.STRIPE_WEBHOOK_SECRET = 'test-platform-signing-key-0001';
    process.env.STRIPE_CONNECT_WEBHOOK_SECRET = 'test-connect-signing-key-0002';
    try {
      for (const secret of ['test-connect-signing-key-0002', 'test-platform-signing-key-0001']) {
        const connect = {
          syncFromStripe: jest.fn(),
          markDeauthorized: jest.fn(async () => undefined),
        };
        const { svc } = billingWith(makePrisma(), connect);
        const ctrl = new StripeWebhookController(svc as never);
        const raw = JSON.stringify(deauth('evt_x6', 'acct_coach1'));
        const out = await ctrl.stripe(
          { rawBody: Buffer.from(raw, 'utf8') } as never,
          signStripePayload({ payload: raw, secret }),
        );
        expect(out).toEqual(expect.objectContaining({ processed: true }));
        expect(connect.markDeauthorized).toHaveBeenCalledWith('acct_coach1');
      }
    } finally {
      process.env = saved;
    }
  });

  describe('X7 follow-up 5: a disconnect, then account.updated / capability.updated for the same account', () => {
    async function run(type: string, retrieve: jest.Mock) {
      const accounts = [coachRow()];
      const prisma = makePrisma(accounts);
      const connect = new ConnectService(prisma, { retrieveAccount: retrieve } as any);
      const { svc } = billingWith(prisma, connect);
      await svc.handleEvent(deauth('evt_d', 'acct_coach1'));
      expect(accounts[0].deauthorized_at).toBeInstanceOf(Date);
      const object =
        type === 'account.updated'
          ? { id: 'acct_coach1', object: 'account', charges_enabled: true, payouts_enabled: true }
          : { id: 'card_payments', object: 'capability', account: 'acct_coach1', status: 'active' };
      await svc.handleEvent({
        id: 'evt_u',
        object: 'event',
        type,
        livemode: true,
        account: 'acct_coach1',
        data: { object },
      } as any);
      return accounts[0];
    }

    it.each(['account.updated', 'capability.updated'])(
      'X7a %s when Stripe refuses the read after the disconnect: stays off',
      async (type) => {
        const retrieve = jest.fn(async () => {
          throw new StripeConnectApiError(
            'no access',
            403,
            'account_invalid',
            'invalid_request_error',
          );
        });
        const row = await run(type, retrieve);
        expect(retrieve).toHaveBeenCalledWith('acct_coach1');
        expect(row.charges_enabled).toBe(false);
        expect(row.payouts_enabled).toBe(false);
        expect(isConnectAccountReadyForCheckout(row)).toBe(false);
        expect(isConnectAccountReadyForSale(row)).toBe(false);
      },
    );

    it.each(['account.updated', 'capability.updated'])(
      'X7b %s when Stripe still answers charges and payouts on: the share link predicate reads ready again (today)',
      async (type) => {
        const retrieve = jest.fn(async () => ({
          id: 'acct_coach1',
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
          requirements: { disabled_reason: null },
        }));
        const row = await run(type, retrieve);
        expect(row.deauthorized_at).toBeInstanceOf(Date);
        expect(isConnectAccountReadyForSale(row)).toBe(false);
        // today's behaviour: re-enabled for the share link, guest checkout and the renewal hold
        expect(row.charges_enabled).toBe(true);
        expect(row.payouts_enabled).toBe(true);
        expect(isConnectAccountReadyForCheckout(row)).toBe(true);
      },
    );
  });
});
