// btest for growth-project-backend#1345, LS round 1, finding B1.
//
// The page "A client paid twice" is followed as a person reads it: step 1 says when to stop, step 2
// says that either payment may go back and that the coach presses Refund beside one of the two. The
// sales, the refund, the chargeback, the coach's list and the client's access are the real services
// over the settlement doubles. No Stripe call.
import { Logger } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
import { CoachClientPaymentsService } from '../src/checkout/coach-client-payments.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import {
  asPrisma,
  FakeStripe,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';
import { stub } from './utils/trial-fakes';

const [COACH, CLIENT, PRICE] = ['coach-1', 'client-1', 10_000];
const PAGE = readFileSync(join(__dirname, '../docs/runbooks/money-alerts.md'), 'utf8');
/** Step 1 of "A client paid twice": the only place that says when nothing may be refunded. */
const STEP_1 = PAGE.split('## A client paid twice')[1].split('\n1. ')[1].split('\n2. ')[0];

/** The same client paid for the same package twice: 'keep' and 'twice', the same price. */
async function paidTwice() {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const p = asPrisma(prisma);
  const [fees, ledger] = [new FeePolicyService(p), new SplitLedgerService(p)];
  const transfers = new TransferOrchestratorService(p, stripe, ledger);
  const settlements = new ChargeSettlementService(p, stripe, fees, ledger, transfers);
  const notifications = { createNotification: async () => null };
  const handler: RefundDisputeHandlerService = Reflect.construct(RefundDisputeHandlerService, [
    ...[p, stripe, ledger, transfers, {}, notifications, undefined, undefined, settlements],
  ]);
  db.accounts.push({ coach_user_id: COACH, stripe_account_id: 'acct_coach' });
  for (const id of ['keep', 'twice']) {
    const sale: Row = {
      ...{ id, coach_user_id: COACH, client_user_id: CLIENT, package_id: 'pkg' },
      ...{ package: { name: 'Plan' }, amount_cents: PRICE, currency: 'usd', source: null },
      ...{ billing_type: 'one_time', status: 'paid', entitlement_active: true, dunning: null },
      ...{ access_expires_at: null, current_period_end: null, created_at: new Date() },
      ...{ stripe_payment_intent_id: null, stripe_subscription_id: null },
    };
    db.purchases.push(sale);
    stripe.charges.set(`ch_${id}`, makeCharge({ id: `ch_${id}`, amount: PRICE, fee: 320 }));
    await settlements.settleCharge({ purchase: stub(sale), charge_id: `ch_${id}` });
  }

  let refundStatus = 'succeeded';
  Object.assign(stripe, {
    createRefund: async ({ charge_id, amount }: Row) => {
      // As at Stripe: the charge itself says how much of it went back.
      const charge = stripe.charges.get(charge_id);
      if (charge) charge.amount_refunded = (charge.amount_refunded ?? 0) + amount;
      return { id: `re_${charge_id}`, amount, status: refundStatus };
    },
  });
  const list = async ({ where }: { where: Row }) =>
    db.purchases
      .filter((r) => r.client_user_id === where.client_user_id && (!where.id || r.id === where.id))
      .map((r) => ({
        ...r,
        settlements: db.settlements.filter((s) => s.purchase_id === r.id),
        refunds: db.refunds.filter((x) => x.purchase_id === r.id),
      }));
  const app: CoachClientPaymentsService = Reflect.construct(CoachClientPaymentsService, [
    { clientPurchase: { findMany: list }, user: { findMany: async () => [] } },
    ...[stripe, handler, {}, { resolveHeadCoachId: async () => null }, { write: async () => null }],
  ]);
  const coach = stub<Parameters<typeof app.list>[0]>({ id: COACH, role: 'coach' });
  /** The sales with a Refund button in the app. */
  const refundable = async () =>
    (await app.list(coach, CLIENT)).plans.filter((x) => x.actions.refund).map((x) => x.purchase_id);
  const refund = (id: string, status = 'succeeded') => {
    refundStatus = status;
    return app.refund(coach, CLIENT, id, { idempotency_key: id, charge_id: `ch_${id}` });
  };
  /** Stripe tells the server that the refund went through. */
  const refundArrives = (id: string) => {
    const refunds = { data: [{ id: `re_ch_${id}`, amount: PRICE, status: 'succeeded' }] };
    const object = { id: `ch_${id}`, amount: PRICE, amount_refunded: PRICE, refunds };
    return handler.handle(stub({ id: `evt_${id}`, type: 'charge.refunded', data: { object } }));
  };
  /** The client's bank takes this payment back. */
  const chargeback = (id: string) => {
    const balance_transactions = [{ id: `txn_dp_${id}`, amount: -PRICE, fee: 1_500 }];
    stripe.disputes.set(`dp_${id}`, stub({ id: `dp_${id}`, balance_transactions }));
    const money = { amount: PRICE, currency: 'usd', balance_transactions };
    const object = { id: `dp_${id}`, charge: `ch_${id}`, status: 'needs_response', ...money };
    const event = { id: `evt_dp_${id}`, type: 'charge.dispute.created', data: { object } };
    return handler.handle(stub(event));
  };
  const guard = new ClientEntitlementGuard(p, stub({ getAllAndOverride: () => false }));
  const request = { getRequest: () => ({ user: { id: CLIENT, role: 'student' } }) };
  const none = () => undefined;
  const context = { getHandler: none, getClass: none, switchToHttp: () => request };
  const outcome = async () => ({
    given_back: db.settlements.reduce(
      (n, s) => n + (s.refunded_cents ?? 0) + (s.dispute_withdrawn_cents ?? 0),
      0,
    ),
    access: await guard.canActivate(stub(context)).catch(() => false),
  });
  return { refundable, refund, refundArrives, chargeback, outcome };
}
const ONE_BACK = { given_back: PRICE, access: true };

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

describe('A client paid twice: the page, followed to the letter', () => {
  it('neither payment was touched: one goes back, the client keeps access', async () => {
    const w = await paidTwice();
    expect(await w.refundable()).toEqual(['keep', 'twice']);
    await w.refund('keep');
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it('B1 the bank already took one of the two back: the page stops, so not both are given back', async () => {
    const w = await paidTwice();
    await w.chargeback('twice');
    // The app has one Refund button left, beside the payment to keep.
    expect(await w.refundable()).toEqual(['keep']);
    if (!/chargeback|disput/i.test(STEP_1)) await w.refund('keep');
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it('B1 the refund of one of the two is still in progress: the page stops, so not both are given back', async () => {
    const w = await paidTwice();
    await w.refund('keep', 'pending');
    expect(await w.refundable()).toEqual(['twice']);
    if (!/in progress|pending|on its way/i.test(STEP_1)) await w.refund('twice');
    await w.refundArrives('keep');
    expect(await w.outcome()).toEqual(ONE_BACK);
  });
});
