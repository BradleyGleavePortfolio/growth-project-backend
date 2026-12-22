// INQUIRY-CLOSED-BE: what a dispute or a bank inquiry leaves on a sale, whatever the order of
// Stripe's events. The real dispute handler, settlement, ledger and entitlement guard run on
// in-memory rows and a fake Stripe. The same walk as signed events on real PostgreSQL, a plan
// that repeats and two events at once: test/money-webhook-regrant.live.spec.ts.
import { Logger } from '@nestjs/common';
import { outstandingDisputes } from '../src/checkout/dunning-v2/dunning-v2.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { readPayDone } from '../src/storefront/pay-done';
import {
  FakeStripe,
  asPrisma,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';

const PRICE = 10_000;
const TAKEN = { amount: -PRICE, fee: 1_500 };
type Step = [type: 'created' | 'updated' | 'closed', status: string, id?: string, moved?: Row[]];

async function world(over: Row = {}) {
  const { prisma, db } = makeSettlementPrisma();
  const p = asPrisma(prisma);
  const stripe = new FakeStripe();
  const ledger = new SplitLedgerService(p);
  const transfers = new TransferOrchestratorService(p, stripe, ledger);
  const fees = new FeePolicyService(p);
  const settlements = new ChargeSettlementService(p, stripe, fees, ledger, transfers);
  const alert = jest.fn(async (_n: Row) => null);
  const handler: RefundDisputeHandlerService = Reflect.construct(RefundDisputeHandlerService, [
    ...[p, stripe, ledger, transfers, {}, { createNotification: alert }],
    ...[undefined, undefined, settlements],
  ]);
  db.accounts.push({ coach_user_id: 'coach', stripe_account_id: 'acct_coach' });
  const sale: Row = {
    ...{ id: 'sale', coach_user_id: 'coach', client_user_id: 'client', package_id: 'pkg' },
    ...{ amount_cents: PRICE, currency: 'usd', billing_type: 'one_time', status: 'paid' },
    ...{ entitlement_active: true, dunning: null, access_expires_at: null, source: null },
    ...{ stripe_payment_intent_id: null, stripe_subscription_id: null, created_at: new Date() },
    ...over,
  };
  db.purchases.push(sale);
  stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: PRICE, fee: 320 }));
  await Reflect.apply(settlements.settleCharge, settlements, [
    { purchase: sale, charge_id: 'ch_1' },
  ]);

  const tell = (type: string, object: Row) =>
    handler.handle({ id: `evt_${type}`, type, data: { object } });
  const send = async (...steps: Step[]) => {
    for (const [type, status, id = 'dp_1', moved = []] of steps) {
      const lines = moved.map((m, n) => ({ id: `txn_${id}_${n}`, amount: 0, fee: 0, ...m }));
      const object = { id, charge: 'ch_1', amount: PRICE, currency: 'usd', status };
      const sent = { ...object, reason: 'fraudulent', balance_transactions: lines };
      stripe.disputes.set(id, sent);
      await tell(`charge.dispute.${type}`, sent);
    }
  };
  const refund = async (amount: number) => {
    stripe.charges.get('ch_1')!.amount_refunded = amount;
    const data = [{ id: `re_${amount}`, amount, status: 'succeeded' }];
    const charge = { id: 'ch_1', amount: PRICE, amount_refunded: amount, refunds: { data } };
    await tell('charge.refunded', charge);
  };
  const guard: ClientEntitlementGuard = Reflect.construct(ClientEntitlementGuard, [
    p,
    { getAllAndOverride: () => false },
  ]);
  const none = () => undefined;
  const request = { getRequest: () => ({ user: { id: 'client', role: 'student' } }) };
  const context = { getHandler: none, getClass: none, switchToHttp: () => request };
  const access = (): Promise<boolean> =>
    Reflect.apply(guard.canActivate, guard, [context]).catch(() => false);
  const look = async () => `${sale.status}, ${(await access()) ? 'in' : 'out'}`;
  const dispute = (id = 'dp_1') => db.disputes!.find((d) => d.stripe_dispute_id === id);
  /** Every money row, without the clock columns, and what Stripe holds. */
  const money = () =>
    JSON.stringify(
      [db.settlements, db.ledger, db.transfers, db.recoveries, stripe.transfers, stripe.reversals],
      (key, value: unknown) => (/^(updated|adjusted)_at$/.test(key) ? undefined : value),
    );
  /** What the page after a web purchase says about this payment. */
  const webPage = async (): Promise<string> => {
    const [token, pi] = ['a'.repeat(21), 'pi_inquiryclosed'];
    const coach = { name: 'Coach' };
    const checkout = {
      ...{ guest_email: 'buyer@example.test', status: 'converted', created_at: new Date() },
      ...{ expires_at: new Date(), idempotency_key: 'k' },
      package: { share_token: token, name: 'Plan', coach },
    };
    const intent = { id: pi, client_secret: `${pi}_secret_x`, status: 'succeeded' };
    const deps = {
      db: {
        guestCheckout: { findUnique: async () => checkout },
        user: { findFirst: async () => null },
        chargeDispute: prisma.chargeDispute,
      },
      stripe: {
        retrievePaymentIntent: async () => ({ ...intent, latest_charge: 'ch_1' }),
        retrieveCharge: async () => ({ id: 'ch_1', refunded: false, disputed: true }),
      },
    };
    const query = { payment_intent: pi, payment_intent_client_secret: intent.client_secret };
    const page = await Reflect.apply(readPayDone, undefined, [deps, token, query]);
    return page.view.kind;
  };
  return { alert, db, dispute, handler, look, money, refund, sale, send, tell, webPage };
}

let warned: jest.SpyInstance;
beforeEach(() => {
  for (const level of ['log', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
  warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());
const said = () => warned.mock.calls.map(([line]) => String(line)).join('\n');

describe('what each closing status does to a one-time sale', () => {
  it.each([
    ['won', 'paid, in'],
    ['warning_closed', 'paid, in'],
    ['prevented', 'paid, in'],
    ['lost', 'chargeback_lost, out'],
    // The issuer sent the money back: the refund events decide, as before.
    ['charge_refunded', 'disputed, out'],
  ])('%s: the sale is %s', async (status, after) => {
    const w = await world();
    await w.send([
      'created',
      status === 'warning_closed' ? 'warning_needs_response' : 'needs_response',
    ]);
    expect(await w.look()).toBe('disputed, out');
    await w.send(['closed', status]);
    expect(await w.look()).toBe(after);
    expect(w.dispute()).toMatchObject({ status, closed_at: expect.any(Date) });
  });

  it('prevented has no closing event at Stripe: an update that says it gives access back', async () => {
    const w = await world();
    await w.send(['created', 'needs_response'], ['updated', 'prevented']);
    expect(await w.look()).toBe('paid, in');
  });

  it.each(['closed', 'updated', 'created'] as const)(
    'a status we do not know (%s): nothing changes and the log says so',
    async (type) => {
      const w = await world();
      await w.send(['created', 'needs_response', 'dp_1', [TAKEN]]);
      const row = () => ({ ...w.dispute(), updated_at: null });
      const before = [row(), await w.look(), w.money()];
      await w.send([type, 'brand_new_status', 'dp_1', [TAKEN, { amount: PRICE }]]);
      expect([row(), await w.look(), w.money()]).toEqual(before);
      expect(said()).toMatch(/brand_new_status.*dp_1.*nothing changed/);
      expect(w.alert).toHaveBeenCalledTimes(1);
    },
  );

  it.each(['warning_closed', 'prevented'])(
    'first heard of when it was %s already: the client stays in and the coach is asked nothing',
    async (status) => {
      const w = await world();
      await w.send(['created', status]);
      expect(await w.look()).toBe('paid, in');
      expect(w.alert).not.toHaveBeenCalled();
    },
  );

  it('a new dispute with a status we do not know is still a dispute: the coach is told', async () => {
    const w = await world();
    await w.send(['created', 'brand_new_status']);
    expect(await w.look()).toBe('disputed, out');
    expect(said()).toMatch(/brand_new_status.*dp_1.*recorded as a new dispute/);
    expect(w.alert).toHaveBeenCalledTimes(1);
    await w.send(['closed', 'won']);
    expect(await w.look()).toBe('paid, in');
  });
});

describe('a sale comes back only when every question on it closed in our favor', () => {
  it('one dispute is won while an inquiry is open: it waits for the inquiry', async () => {
    const w = await world();
    await w.send(['created', 'needs_response'], ['created', 'warning_needs_response', 'dp_2']);
    await w.send(['closed', 'won']);
    expect(await w.look()).toBe('disputed, out');
    await w.send(['closed', 'warning_closed', 'dp_2']);
    expect(await w.look()).toBe('paid, in');
  });

  it('a lost sale is never opened again by a later inquiry', async () => {
    const w = await world();
    await w.send(['created', 'needs_response'], ['closed', 'lost']);
    await w.send(['created', 'warning_needs_response', 'dp_2']);
    expect(await w.look()).toBe('chargeback_lost, out');
    await w.send(['closed', 'warning_closed', 'dp_2']);
    expect(await w.look()).toBe('chargeback_lost, out');
  });

  it('lost while an inquiry is open: the inquiry closing opens nothing', async () => {
    const w = await world();
    await w.send(['created', 'needs_response'], ['created', 'warning_needs_response', 'dp_2']);
    await w.send(['closed', 'lost'], ['closed', 'warning_closed', 'dp_2']);
    expect(await w.look()).toBe('chargeback_lost, out');
  });

  it('refunded in full during the inquiry: it stays refunded', async () => {
    const w = await world();
    await w.send(['created', 'warning_needs_response']);
    await w.refund(PRICE);
    await w.send(['closed', 'warning_closed'], ['created', 'warning_needs_response']);
    expect(await w.look()).toBe('refunded, out');
  });
});

describe('the order and the number of deliveries never change the end', () => {
  const orders = <T>(all: T[]): T[][] =>
    all.length < 2
      ? [all]
      : all.flatMap((x, i) => orders(all.filter((_, j) => j !== i)).map((rest) => [x, ...rest]));

  it.each([
    [
      'an inquiry that closes',
      ['warning_needs_response', 'warning_under_review', 'warning_closed'],
    ],
    ['a dispute won', ['needs_response', 'under_review', 'won']],
    ['a dispute lost', ['needs_response', 'under_review', 'lost']],
    [
      'an inquiry that becomes a dispute and is won',
      ['warning_needs_response', 'under_review', 'won'],
    ],
  ])('%s: six orders, each delivered twice', async (_name, [opened, moved, closed]) => {
    const steps: Step[] = [
      ['created', opened],
      ['updated', moved],
      ['closed', closed],
    ];
    const ends = new Set<string>();
    for (const order of orders(steps)) {
      const w = await world();
      await w.send(...order, ...order);
      const { status, closed_at, reason, amount_cents } = w.dispute()!;
      ends.add(JSON.stringify([await w.look(), status, !!closed_at, reason, amount_cents]));
      expect(w.alert.mock.calls.length).toBeLessThan(2);
    }
    const after = closed === 'lost' ? 'chargeback_lost, out' : 'paid, in';
    expect([...ends]).toEqual([JSON.stringify([after, closed, true, 'fraudulent', PRICE])]);
  });

  it('a question that closed, then came back under the same id and was lost: all 24 orders', async () => {
    const steps: Step[] = [
      ['created', 'warning_needs_response'],
      ['closed', 'warning_closed'],
      ['updated', 'needs_response'],
      ['closed', 'lost'],
    ];
    const ends = new Set<string>();
    for (const order of orders(steps)) {
      const w = await world();
      await w.send(...order);
      ends.add(`${await w.look()}, ${w.dispute()!.status}, ${!!w.dispute()!.closed_at}`);
    }
    expect([...ends]).toEqual(['chargeback_lost, out, lost, true']);
  });

  it('a closing for a charge that is not a sale of ours is left alone, as before', async () => {
    const w = await world();
    const object = { id: 'dp_9', charge: 'ch_other', status: 'warning_closed', amount: 1 };
    expect(await w.tell('charge.dispute.closed', object)).toEqual({ claimed: false });
    expect(w.db.disputes).toEqual([]);
  });
});

it('the page after a web purchase: under a question, then paid again, also when its opening arrives last', async () => {
  const w = await world();
  await w.send(['created', 'warning_needs_response']);
  expect(await w.webPage()).toBe('disputed');
  await w.send(['closed', 'warning_closed']);
  expect(await w.webPage()).toBe('paid');
  await w.send(['updated', 'warning_under_review'], ['created', 'warning_needs_response']);
  expect(await w.webPage()).toBe('paid');
});

describe('an inquiry that becomes a real dispute', () => {
  it('the same id: one alert, the sale stays disputed, and it ends as a dispute', async () => {
    const w = await world();
    await w.send(['created', 'warning_needs_response'], ['updated', 'needs_response']);
    expect(await w.look()).toBe('disputed, out');
    expect(w.alert).toHaveBeenCalledTimes(1);
    await w.send(['closed', 'lost']);
    expect(await w.look()).toBe('chargeback_lost, out');
  });

  it('the same id after the question closed: disputed again, and the last closing has its own time', async () => {
    const w = await world();
    await w.send(['created', 'warning_needs_response'], ['closed', 'warning_closed']);
    const first = w.dispute()!.closed_at;
    await w.send(['updated', 'needs_response']);
    expect(await w.look()).toBe('disputed, out');
    expect(w.dispute()).toMatchObject({ status: 'needs_response', closed_at: null });
    // The question's own closing, delivered again now, is old news.
    await w.send(['closed', 'warning_closed']);
    expect(await w.look()).toBe('disputed, out');
    await new Promise((r) => setTimeout(r, 5));
    await w.send(['closed', 'won']);
    expect(await w.look()).toBe('paid, in');
    expect(w.dispute()!.closed_at.getTime()).toBeGreaterThan(first.getTime());
    expect(w.alert).toHaveBeenCalledTimes(1);
  });

  it('the same id, and the loss arrives before the word that it became a dispute: the loss has its own time', async () => {
    const w = await world();
    await w.send(['created', 'warning_needs_response'], ['closed', 'warning_closed']);
    const first = w.dispute()!.closed_at;
    await new Promise((r) => setTimeout(r, 5));
    await w.send(['closed', 'lost'], ['updated', 'needs_response']);
    expect(await w.look()).toBe('chargeback_lost, out');
    expect(w.dispute()!.closed_at.getTime()).toBeGreaterThan(first.getTime());
  });

  it('a new id: one alert for each, and the sale waits for the dispute', async () => {
    const w = await world();
    await w.send(['created', 'warning_needs_response'], ['closed', 'warning_closed']);
    await w.send(['created', 'needs_response', 'dp_2'], ['updated', 'under_review', 'dp_2']);
    expect(await w.look()).toBe('disputed, out');
    const told = w.alert.mock.calls.map(([n]) => n.payload.stripe_dispute_id);
    expect(told).toEqual(['dp_1', 'dp_2']);
    await w.send(['closed', 'won', 'dp_2']);
    expect(await w.look()).toBe('paid, in');
  });
});

describe('an inquiry moves no money', () => {
  it('beside a real dispute on the same charge, what that dispute took stays recorded and held', async () => {
    const w = await world();
    await w.send(['created', 'needs_response', 'dp_1', [TAKEN]]);
    const before = w.money();
    expect(w.db.settlements[0]).toMatchObject({
      dispute_withdrawn_cents: PRICE,
      dispute_fee_cents: TAKEN.fee,
    });
    await w.send(
      ['created', 'warning_needs_response', 'dp_2'],
      ['updated', 'warning_under_review', 'dp_2'],
      ['closed', 'warning_closed', 'dp_2'],
    );
    expect(w.money()).toBe(before);
  });
});

it('a dispute that was prevented holds nothing against a plan that repeats', () => {
  const row = { stripe_dispute_id: 'dp_1', stripe_charge_id: 'ch_1' };
  const all = ['prevented', 'won', 'warning_closed', 'lost', 'needs_response'];
  const left = outstandingDisputes(
    all.map((status) => ({ ...row, status })),
    null,
  );
  expect(left.map((d) => d.status)).toEqual(['lost', 'needs_response']);
});
