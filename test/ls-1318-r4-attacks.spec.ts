// B-TEST LS-1318-4 (b#1318 review round 4, LS lens), on the PR head 4d055ba8. Test only; never merge.
// A1 is red at the head and green with main's charge-settlement.service.ts: a head coach who used
// "Connect Stripe again" long ago and has been paid on the new account since is still read as
// "account changed", so when Stripe later pauses only its payouts the ready sub-coach's whole
// payout waits (main pays both legs now). Every other case here is green at the head: A1b is the
// decision's hold (control), A6 pins that the earlier-transfer read is scoped to the head coach
// (a read without that scope survives the PR's own specs), and A2, A3, A4, A7, A8 and A9 are the
// lens attacks (two replaced accounts, a failed read mid-sweep, two settles at once, rows on the
// current account in any status, a later disconnect, an archived team assignment).
// All account and charge ids are made up.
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

const SUB = 'sub-r4';
const HEAD = 'head-r4';
const SUB_ACCT = 'acct_test_sub_r4';
const HEAD_A = 'acct_test_head_a';
const HEAD_B = 'acct_test_head_b';
const HEAD_C = 'acct_test_head_c';
const HEAD_HELD =
  "The head coach's new Stripe account cannot take payouts yet; the payout waits until it can.";
const READY: Row = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
};
const NOT_READY: Row = {
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  disabled_reason: 'requirements.past_due',
};
const row = (coach: string, account: string, over: Row = {}): Row => ({
  coach_user_id: coach,
  stripe_account_id: account,
  country: 'US',
  default_currency: 'usd',
  ...READY,
  requirements_due: null,
  deauthorized_at: null,
  ...over,
});

let n = 0;
const transferTo = (db: { transfers: Row[] }, coach: string, account: string, over: Row = {}) =>
  db.transfers.push({
    id: `tr-old-${(n += 1)}`,
    purchase_id: `cp-old-${n}`,
    settlement_id: null,
    kind: 'head_coach_split',
    destination_user_id: coach,
    destination_stripe_account_id: account,
    amount_cents: 245,
    currency: 'usd',
    status: 'succeeded',
    idempotency_key: `tgp-old-${n}`,
    created_at: new Date('2026-09-01T12:00:00Z'),
    ...over,
  });

function world(head: Row, headAccount = HEAD_B) {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  db.accounts.push(row(SUB, SUB_ACCT));
  db.accounts.push(row(HEAD, headAccount, head));
  db.assignments.push({
    sub_coach_id: SUB,
    head_coach_id: HEAD,
    archived_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
  });
  const purchase = {
    id: 'cp-r4',
    coach_user_id: SUB,
    client_user_id: 'client-r4',
    package_id: 'pkg-r4',
    amount_cents: 10_000,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: 'sub_test_r4',
    stripe_destination_account: SUB_ACCT,
    created_at: new Date('2026-10-01T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);
  stripe.charges.set('ch_r4', makeCharge({ id: 'ch_r4', amount: 10_000, fee: 320 }));
  const settle = () => svc.settleCharge({ purchase, charge_id: 'ch_r4', invoice_id: 'in_r4' });
  const age = () => {
    for (const s of db.settlements) s.updated_at = new Date(Date.now() - 120_000);
  };
  const headRow = () => db.accounts.find((a) => a.coach_user_id === HEAD) as Row;
  return { prisma, db, stripe, svc, purchase, settle, age, headRow };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('LS-1318-4 attacks', () => {
  it('A1: a head coach who reconnected long ago and has been paid on the new account since; Stripe now pauses only its payouts: both are paid now (8,980 and 500), as at main', async () => {
    const w = world({ payouts_enabled: false });
    transferTo(w.db, HEAD, HEAD_A, { created_at: new Date('2026-06-01T12:00:00Z') });
    transferTo(w.db, HEAD, HEAD_B, { created_at: new Date('2026-09-01T12:00:00Z') });
    transferTo(w.db, HEAD, HEAD_B, { created_at: new Date('2026-11-01T12:00:00Z') });
    expect((await w.settle()).status).toBe('settled');
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_B)).toBe(500);
  });

  it('A1b (by the decision): a head coach whose new account has never been paid and is not ready is held', async () => {
    const w = world(NOT_READY);
    transferTo(w.db, HEAD, HEAD_A);
    expect(await w.settle()).toMatchObject({ status: 'awaiting_fee', reason: HEAD_HELD });
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
  });

  it('A2: two replaced accounts (A, then B, now C not ready): held; once C is ready one sweep pays C and the sub-coach once, A and B nothing', async () => {
    const w = world(NOT_READY, HEAD_C);
    transferTo(w.db, HEAD, HEAD_A);
    transferTo(w.db, HEAD, HEAD_B, { status: 'failed' });
    expect(await w.settle()).toMatchObject({ status: 'awaiting_fee', reason: HEAD_HELD });
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(0);
    Object.assign(w.headRow(), READY);
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(0);
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_C)).toBe(500);
    expect(w.stripe.netTo(HEAD_A)).toBe(0);
    expect(w.stripe.netTo(HEAD_B)).toBe(0);
    expect(w.stripe.createTransfer).toHaveBeenCalledTimes(2);
  });

  it('A3: the earlier-transfer read fails mid-sweep: nothing moves, the row stays awaiting, and the next sweep pays once', async () => {
    const w = world(NOT_READY);
    transferTo(w.db, HEAD, HEAD_A);
    const table = (w.prisma as unknown as Row).connectTransfer;
    const real = table.findFirst;
    table.findFirst = jest.fn(async () => {
      throw new Error('connection reset');
    });
    await expect(w.settle()).rejects.toThrow('connection reset');
    expect(w.db.settlements[0]).toMatchObject({ status: 'awaiting_fee' });
    expect(w.db.ledger).toEqual([]);
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    w.age();
    const swept = await w.svc.runSettlementSweep(new Date());
    expect(swept.settled).toBe(0);
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    table.findFirst = real;
    Object.assign(w.headRow(), READY);
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_B)).toBe(500);
  });

  it('A4: two settles at once after the head coach is ready: one settles, each leg is paid once', async () => {
    const w = world(NOT_READY);
    transferTo(w.db, HEAD, HEAD_A, { status: 'reversed' });
    expect((await w.settle()).status).toBe('awaiting_fee');
    Object.assign(w.headRow(), READY);
    const outs = await Promise.all([w.settle(), w.settle(), w.svc.runSettlementSweep(new Date())]);
    const statuses = [outs[0].status, outs[1].status].sort();
    expect(statuses).toContain('settled');
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_B)).toBe(500);
    expect(w.db.transfers.filter((t) => t.settlement_id)).toHaveLength(2);
  });

  it('A6: the sub-coach was paid before on its own account (any production team has such rows); a head coach who never finished setup and never reconnected: the sub-coach is paid now, as at main', async () => {
    const w = world(NOT_READY);
    transferTo(w.db, SUB, SUB_ACCT, { kind: 'coach_net' });
    transferTo(w.db, 'another-coach', 'acct_test_other', { kind: 'coach_net' });
    expect((await w.settle()).status).toBe('settled');
    expect(w.stripe.netTo(SUB_ACCT)).toBeGreaterThanOrEqual(8_980);
  });

  it('A7: an earlier transfer row to the head coach on the current account only (any status) is no change: not held', async () => {
    const w = world(NOT_READY);
    transferTo(w.db, HEAD, HEAD_B, { status: 'failed' });
    transferTo(w.db, HEAD, HEAD_B, { status: 'reversed' });
    expect((await w.settle()).status).toBe('settled');
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
  });

  it('A8: a held settlement, then the head coach disconnects the new account too: the sub-coach keeps the split (9,480), nothing to the head', async () => {
    const w = world(NOT_READY);
    transferTo(w.db, HEAD, HEAD_A);
    expect((await w.settle()).status).toBe('awaiting_fee');
    Object.assign(w.headRow(), {
      deauthorized_at: new Date(),
      charges_enabled: false,
      payouts_enabled: false,
    });
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    expect(w.stripe.netTo(SUB_ACCT)).toBe(9_480);
    expect(w.stripe.netTo(HEAD_A)).toBe(0);
    expect(w.stripe.netTo(HEAD_B)).toBe(0);
  });

  it('A9: a held settlement, then the team assignment is archived: the sub-coach is paid the whole coach share', async () => {
    const w = world(NOT_READY);
    transferTo(w.db, HEAD, HEAD_A);
    expect((await w.settle()).status).toBe('awaiting_fee');
    w.db.assignments[0].archived_at = new Date();
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    expect(w.stripe.netTo(SUB_ACCT)).toBe(9_480);
    expect(w.stripe.netTo(HEAD_B)).toBe(0);
  });
});
