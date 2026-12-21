/**
 * LS-1318 round 3, B1: growth-project-backend#1318 (DEAUTH-MONEY-BE) at 3b7ce344.
 *
 * FIX-1318-2 (LO C1) holds the WHOLE settlement of a sub-coach's sale while the head coach's
 * ConnectAccount row reads charges_enabled, payouts_enabled or details_submitted explicitly false
 * (src/connect/fees/charge-settlement.service.ts :710-727). The aim was a head coach whose account
 * was replaced by "Connect Stripe again" (b#1319). But those columns are NOT NULL with default
 * false, so the same hold also catches a head coach whose account was never replaced:
 *   - a head coach who started payout setup and never finished it (the row is made at "Get paid");
 *   - a head coach whose onboarding is done but whose payouts Stripe paused.
 * In both, the selling sub-coach is connected and ready, yet its own share now waits with the
 * head coach's, for as long as the head coach's row reads not ready. At main 954668dc the
 * sub-coach is paid its share at once. The fix-round 2 decision (SNAPSHOT 7923760170) keeps a
 * head coach who never onboarded as it is today.
 *
 * Each case states what should happen. At 3b7ce344 the two B1 cases fail; at main they pass.
 * The control passes at both. All ids are made up.
 */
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

const SUB = 'sub-coach-r3';
const HEAD = 'head-coach-r3';
const SUB_ACCT = 'acct_test_r3_sub';
const HEAD_ACCT = 'acct_test_r3_head';

const READY = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
};

/** A ready sub-coach on the account it sold on, its head coach's row as given, a 100.00 sale. */
function team(head: Row, opts: { headTakesTransfers: boolean }) {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  // Like Stripe: a transfer to an account whose transfers capability is not active is refused.
  const real = stripe.createTransfer.getMockImplementation();
  stripe.createTransfer.mockImplementation(async (args) => {
    if (args.destination === HEAD_ACCT && !opts.headTakesTransfers) {
      if (args.beforeSend) args.beforeSend();
      throw new StripeConnectApiError(
        'Your destination account needs to have at least one of the following capabilities enabled: transfers.',
        400,
        'insufficient_capabilities_for_transfer',
        'invalid_request_error',
      );
    }
    return (real as NonNullable<typeof real>)(args);
  });
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  db.accounts.push({
    coach_user_id: SUB,
    stripe_account_id: SUB_ACCT,
    deauthorized_at: null,
    ...READY,
  });
  db.accounts.push({
    coach_user_id: HEAD,
    stripe_account_id: HEAD_ACCT,
    deauthorized_at: null,
    ...head,
  });
  db.assignments.push({
    sub_coach_id: SUB,
    head_coach_id: HEAD,
    archived_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
  });
  const purchase = {
    id: 'cp-r3',
    coach_user_id: SUB,
    client_user_id: 'client-r3',
    package_id: 'pkg-r3',
    amount_cents: 10_000,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: 'sub_test_r3',
    stripe_destination_account: SUB_ACCT,
    created_at: new Date('2026-10-01T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);
  stripe.charges.set('ch_test_r3', makeCharge({ id: 'ch_test_r3', amount: 10_000, fee: 320 }));
  return { db, stripe, svc, purchase };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('B1: a ready sub-coach is paid its own share when its head coach was never disconnected or replaced', () => {
  it('the head coach started payout setup and never finished it: the sub-coach is paid 8,980 now, as at main', async () => {
    const w = team(
      {
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        disabled_reason: 'requirements.past_due',
      },
      { headTakesTransfers: false },
    );
    const out = await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_test_r3' });
    expect(out.status).not.toBe('awaiting_fee');
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
  });

  it('the head coach is onboarded and Stripe paused only its payouts: both are paid now (8,980 and 500), as at main', async () => {
    const w = team({ ...READY, payouts_enabled: false }, { headTakesTransfers: true });
    const out = await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_test_r3' });
    expect(out.status).toBe('settled');
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_ACCT)).toBe(500);
  });

  it('control: a ready head coach, both paid now (unchanged)', async () => {
    const w = team(READY, { headTakesTransfers: true });
    const out = await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_test_r3' });
    expect(out.status).toBe('settled');
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_ACCT)).toBe(500);
  });
});
