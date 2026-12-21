// AUDIT LO round 3 on b#1318 (DEAUTH-MONEY-BE), B1: FIX-1318-2 (c) holds a ready sub-coach's
// whole settlement whenever the head coach's ConnectAccount row reads charges, payouts or details
// false, not only after "Connect Stripe again". In production those columns are NOT NULL with
// default false, so every head coach who started payout setup and never finished, or whose payouts
// Stripe turned off, now holds each sub-coach's payout until the head coach fixes Stripe. At main
// and at round 2 (b35f4fb7) the sub-coach was paid on the first settle. The operator's fix-round 2
// decision (ctx#559 7923760170, item c) asked for the hold only "when the head coach's current
// account changed and is not ready", and said "A head coach who never onboarded stays a follow-up".
// Made-up ids only. In memory: the S-FEE settlement fakes.
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import {
  FakeStripe,
  asPrisma,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';

const SUB = 'coach-sub-r3';
const HEAD = 'coach-head-r3';
const SUB_ACCT = 'acct_test_sub_r3';
const HEAD_ACCT = 'acct_test_head_r3';

/** A ConnectAccount row as Prisma returns it: every column present (schema defaults false). */
const accountRow = (coach: string, account: string, over: Row = {}): Row => ({
  coach_user_id: coach,
  stripe_account_id: account,
  country: 'US',
  default_currency: 'usd',
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  requirements_due: null,
  disabled_reason: null,
  deauthorized_at: null,
  ...over,
});

function world(head: Row) {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  // The selling sub-coach: connected and ready, never disconnected.
  db.accounts.push(accountRow(SUB, SUB_ACCT));
  db.accounts.push(head);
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

describe('B1 (LO round 3): a ready sub-coach is paid on the first settle whatever the head coach Stripe state', () => {
  it('the head coach started payout setup and never finished (no reconnect): the sub-coach is paid now, as at round 2', async () => {
    const { db, stripe, svc, purchase } = world(
      accountRow(HEAD, HEAD_ACCT, {
        charges_enabled: false,
        payouts_enabled: false,
        details_submitted: false,
        disabled_reason: 'requirements.past_due',
      }),
    );
    const out = await svc.settleCharge({ purchase, charge_id: 'ch_test_r3' });
    expect(out.status).toBe('settled');
    expect(db.settlements[0]).toMatchObject({ status: 'settled' });
    expect(stripe.netTo(SUB_ACCT)).toBeGreaterThanOrEqual(8_980);
  });

  it('a ready head coach whose payouts Stripe turned off (no reconnect): the sub-coach is paid now, as at round 2', async () => {
    const { db, stripe, svc, purchase } = world(
      accountRow(HEAD, HEAD_ACCT, { payouts_enabled: false }),
    );
    const out = await svc.settleCharge({ purchase, charge_id: 'ch_test_r3' });
    expect(out.status).toBe('settled');
    expect(db.settlements[0]).toMatchObject({ status: 'settled' });
    expect(stripe.netTo(SUB_ACCT)).toBeGreaterThanOrEqual(8_980);
  });

  it('control: a ready head coach, both legs paid on the first settle', async () => {
    const { stripe, svc, purchase } = world(accountRow(HEAD, HEAD_ACCT));
    expect((await svc.settleCharge({ purchase, charge_id: 'ch_test_r3' })).status).toBe('settled');
    expect(stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(stripe.netTo(HEAD_ACCT)).toBe(500);
  });
});
