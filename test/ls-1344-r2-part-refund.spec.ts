// docs/runbooks/answer-a-dispute.md, a dispute on a payment that was refunded in part. The refund proves only its own
// part. The rest of the money needs the coach's proof, and the bank takes one answer, so the page must not send the
// reader past the coach and the proof (sections 3 and 4). The first case shows with the real services what that costs.
import { readFileSync } from 'fs';
import { join } from 'path';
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

const stub = <T>(v: unknown): T => v as T;

/** A $200 sale, $50 given back, then the bank takes the full $200: what the coach holds once the bank has decided. */
async function coachHolds(keptByTheBank: number): Promise<number> {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const fees = new FeePolicyService(asPrisma(prisma));
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, fees, ledger, transfers);
  db.accounts.push({ coach_user_id: 'coach-1', stripe_account_id: 'acct_coach' });
  const purchase = stub<ClientPurchase>({
    id: 'cp-1',
    coach_user_id: 'coach-1',
    client_user_id: 'client-1',
    package_id: 'pkg-1',
    amount_cents: 20_000,
    currency: 'usd',
    billing_type: 'one_time',
    status: 'paid',
    source: null,
    stripe_payment_intent_id: 'pi_1',
    stripe_subscription_id: null,
    created_at: new Date('2026-12-01T12:00:00Z'),
  });
  db.purchases.push(stub<Row>(purchase));
  stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 20_000, fee: 610 }));
  await svc.settleCharge({ purchase, charge_id: 'ch_1' });
  const sale = { purchase, charge_id: 'ch_1', refunded_cents: 5_000 };
  await svc.applyAdjustments(sale);
  for (const withdrawn_cents of [20_000, keptByTheBank]) {
    await svc.applyAdjustments({ ...sale, dispute: { withdrawn_cents, fee_cents: 1_500 } });
  }
  const sent = db.transfers
    .filter((t) => t.status === 'succeeded')
    .reduce((n, t) => n + Number(t.amount_cents) - Number(t.reversed_amount_cents), 0);
  const owed = db.recoveries
    .filter((r) => r.status === 'open')
    .reduce((n, r) => n + Number(r.amount_cents) - Number(r.collected_cents), 0);
  return sent - owed;
}

describe('a dispute on a payment that was refunded in part', () => {
  it('only the refunded $50 proved: the coach loses the other $150, which proof of coaching could have kept', async () => {
    const refundProvedOnly = await coachHolds(15_000);
    const allProved = await coachHolds(0);
    expect(refundProvedOnly).toBe(-2_510);
    expect(allProved).toBe(12_490);
  });

  it('the page keeps the reader on the way to the coach and the proof', () => {
    const page = readFileSync(join(__dirname, '../docs/runbooks/answer-a-dispute.md'), 'utf8');
    const start = page.indexOf('## 2. Look for a refund');
    const refund = page.slice(start, page.indexOf('\n## 3', start)).replace(/\s+/g, ' ');
    expect(refund).toMatch(/\bpart\b/);
    expect(refund).toMatch(/section(s 3 and)? 4|proof from the coach|the coach's proof/i);
  });
});
