// LS-1319-1 seam S1 with growth-project-backend#1318 (DEAUTH-MONEY-BE). Evidence only:
// it needs #1318's settlement hold, so it is skipped on a tree without it (this branch alone)
// and runs on a merge of #1319 and #1318, where it passes at #1318 b35f4fb7.
//
// The row is set exactly as ConnectService.reconnectWithNewAccount leaves it (pinned by
// r1 of test/connect-followup-be.spec.ts): the new account id, deauthorized_at empty,
// charges, payouts and details off. Stripe refuses a transfer to an account whose
// transfers capability is not active yet (insufficient_capabilities_for_transfer).
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import {
  FakeStripe,
  asPrisma,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';

const COACH = 'coach-ls';

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

// #1318's hold is in the settlement service; without it there is nothing to show.
const withHold = ChargeSettlementService.toString().includes('payout waits until they reconnect');

(withHold ? it : it.skip)(
  'S1: after the swap the held payout is sent to the NEW account before it is ready; Stripe refuses it; after 6 attempts it ends failed',
  async () => {
    const { prisma, db } = makeSettlementPrisma();
    const stripe = new FakeStripe();
    const feePolicy = new FeePolicyService(asPrisma(prisma));
    const ledger = new SplitLedgerService(asPrisma(prisma));
    const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
    const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
    db.accounts.push({
      coach_user_id: COACH,
      stripe_account_id: 'acct_old',
      deauthorized_at: new Date(),
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: true,
    });
    const purchase = {
      id: 'cp-ls',
      coach_user_id: COACH,
      client_user_id: 'client-ls',
      package_id: 'pkg-ls',
      amount_cents: 4_900,
      currency: 'usd',
      billing_type: 'one_time',
      status: 'active',
      source: null,
      stripe_payment_intent_id: null,
      stripe_subscription_id: null,
      created_at: new Date('2026-10-01T12:00:00Z'),
    } as Row as ClientPurchase;
    db.purchases.push(purchase as Row);
    stripe.charges.set('ch_ls', makeCharge({ id: 'ch_ls', amount: 4_900, fee: 172 }));

    // b#1318 holds while the coach is disconnected.
    await svc.settleCharge({ purchase, charge_id: 'ch_ls' });
    expect(db.settlements[0]).toMatchObject({ status: 'awaiting_fee' });
    expect(stripe.createTransfer).not.toHaveBeenCalled();

    // "Connect Stripe again": the row as the swap leaves it.
    Object.assign(db.accounts[0], {
      stripe_account_id: 'acct_new',
      deauthorized_at: null,
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    });
    const realCreate = stripe.createTransfer.getMockImplementation()!;
    stripe.createTransfer.mockImplementation(async (args: Row) => {
      if (args.destination === 'acct_new' && !db.accounts[0].charges_enabled) {
        throw new StripeConnectApiError(
          'Your destination account needs to have at least one of the following capabilities enabled: transfers',
          400,
          'insufficient_capabilities_for_transfer',
          'invalid_request_error',
        );
      }
      return realCreate(args as never);
    });

    // The next 15-minute sweep: the hold no longer applies, the transfer goes to the new account.
    for (const s of db.settlements) s.updated_at = new Date(Date.now() - 120_000);
    await svc.runSettlementSweep(new Date());
    expect(stripe.createTransfer).toHaveBeenCalledTimes(1);
    expect(stripe.createTransfer.mock.calls[0][0]).toMatchObject({ destination: 'acct_new' });
    const tr = () => db.transfers.find((t) => t.destination_stripe_account_id === 'acct_new')!;
    expect(tr()).toMatchObject({ status: 'pending', attempts: 1 });

    // The coach has not finished Stripe: every retry is refused until the 6th, which is final.
    const delaysMin: number[] = [];
    let guard = 0;
    while (tr().status === 'pending' && guard++ < 10) {
      const before = Date.now();
      delaysMin.push(Math.round((tr().next_attempt_at.getTime() - before) / 60_000));
      await transfers.attempt(tr().id);
    }
    expect(tr()).toMatchObject({ status: 'failed', attempts: 6 });
    expect(delaysMin).toEqual([5, 15, 60, 240, 1440]);
    expect(delaysMin.reduce((a, b) => a + b, 0) / 60).toBeCloseTo(29.3, 1);
    expect(stripe.netTo('acct_new')).toBe(0);
    expect(stripe.netTo('acct_old')).toBe(0);
    // The settlement itself reads settled: no sweep picks it up again.
    expect(db.settlements[0].status).toBe('settled');
  },
);
