// LS lens, round 2 of #1345: the end of "A client paid twice" (docs/runbooks/money-alerts.md), "One of
// the two has a dispute", read to the letter on the real refund, dispute, settlement and access code.
//
// The first line there says "Nothing was refunded yet: ... Accept dispute. It cannot be undone." Step 1
// of the same page keeps "refunded" and "a refund in progress" apart, so with one refund still on its
// way nothing was refunded yet, and the page says to accept. Stripe holds a card refund as pending until
// the balance covers it, for up to 45 days (docs.stripe.com/refunds). Both payments then go back.
// The same line sends both back when each payment has its own dispute.
import { Logger } from '@nestjs/common';
import { readFileSync } from 'fs';
import { join } from 'path';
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
const DISPUTE_PART = readFileSync(join(__dirname, '../docs/runbooks/money-alerts.md'), 'utf8')
  .split('**One of the two has a dispute.**')[1]
  .split('\n## ')[0]
  .replace(/\s+/g, ' ');
/** The part has to name each state before a reader can act on it. */
const NAMES_REFUND_ON_ITS_WAY = /in progress|on its way|pending/i.test(DISPUTE_PART);
const NAMES_TWO_DISPUTES =
  /both[^.]{0,40}disput|disput[^.]{0,40}both|two disputes|other one[^.]{0,20}disput|disput[^.]{0,20}other one/i.test(
    DISPUTE_PART,
  );

async function paidTwice() {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const p = asPrisma(prisma);
  const [fees, ledger] = [new FeePolicyService(p), new SplitLedgerService(p)];
  const transfers = new TransferOrchestratorService(p, stripe, ledger);
  const settlements = new ChargeSettlementService(p, stripe, fees, ledger, transfers);
  const notices = { createNotification: async () => null };
  const handler: RefundDisputeHandlerService = Reflect.construct(RefundDisputeHandlerService, [
    ...[p, stripe, ledger, transfers, {}, notices, undefined, undefined, settlements],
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
  const back = new Map<string, number>();
  const tell = (type: string, object: Row) =>
    handler.handle(
      stub({ id: `evt_${type}_${object.id}_${object.status}`, type, data: { object } }),
    );
  const refund = async (id: string, status: string) => {
    stripe.charges.get(`ch_${id}`)!.amount_refunded = PRICE;
    if (status === 'succeeded') back.set(`refund ${id}`, PRICE);
    const data = [{ id: `re_${id}`, amount: PRICE, status }];
    stripe.refundsByCharge.set(`ch_${id}`, data);
    const charge = { id: `ch_${id}`, amount: PRICE, amount_refunded: PRICE, status };
    await tell('charge.refunded', { ...charge, refunds: { data, has_more: false } });
  };
  const dispute = async (type: string, id: string, status: string, moved: number[]) => {
    const balance_transactions = moved.map((amount, n) => ({
      ...{ id: `txn_${id}_${n}`, amount, fee: n ? 0 : 1_500 },
    }));
    const object = { id: `dp_${id}`, charge: `ch_${id}`, amount: PRICE, currency: 'usd', status };
    stripe.disputes.set(object.id, stub({ ...object, balance_transactions }));
    back.set(`bank ${id}`, -moved.reduce((n, x) => n + x, 0));
    await tell(`charge.dispute.${type}`, { ...object, balance_transactions });
  };
  const guard = new ClientEntitlementGuard(p, stub({ getAllAndOverride: () => false }));
  const request = { getRequest: () => ({ user: { id: CLIENT, role: 'student' } }) };
  const none = () => undefined;
  const context = { getHandler: none, getClass: none, switchToHttp: () => request };
  return {
    refund,
    bankTakes: (id: string) => dispute('created', id, 'needs_response', [-PRICE]),
    accept: (id: string) => dispute('closed', id, 'lost', [-PRICE]),
    answerAndWin: (id: string) => dispute('closed', id, 'won', [-PRICE, PRICE]),
    outcome: async () => ({
      client_got_back: [...back.values()].reduce((n, x) => n + x, 0),
      access: await guard.canActivate(stub(context)).catch(() => false),
    }),
  };
}
const ONE_BACK = { client_got_back: PRICE, access: true };

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

describe('a client paid twice and the bank steps in: the end of the page, to the letter', () => {
  it('control: one dispute and nothing else: accepting it gives one payment back', async () => {
    const w = await paidTwice();
    await w.bankTakes('twice');
    await w.accept('twice');
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it.each([
    ['keep', 'twice'],
    ['twice', 'keep'],
  ])(
    'the refund of %s is still in progress and the bank takes %s: one payment goes back',
    async (onItsWay, disputed) => {
      const w = await paidTwice();
      await w.refund(onItsWay, 'pending');
      await w.bankTakes(disputed);
      // "Nothing was refunded yet" is true, unless the page names a refund in progress here too.
      await (NAMES_REFUND_ON_ITS_WAY ? w.answerAndWin(disputed) : w.accept(disputed));
      await w.refund(onItsWay, 'succeeded');
      expect(await w.outcome()).toEqual(ONE_BACK);
    },
  );

  it('the bank takes both: one payment goes back', async () => {
    const w = await paidTwice();
    await w.bankTakes('keep');
    await w.bankTakes('twice');
    await w.accept('twice');
    // Nothing was refunded here either, so the same line sends the second one back too.
    await (NAMES_TWO_DISPUTES ? w.answerAndWin('keep') : w.accept('keep'));
    expect(await w.outcome()).toEqual(ONE_BACK);
  });
});
