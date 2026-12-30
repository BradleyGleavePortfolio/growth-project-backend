// DEAUTH-HOLD-FIX-BE (DECISION 7928606566 on b#1318; AUDIT LS round 4 B1 = AUDIT LO round 4 C1,
// and LS round 4 C1). The head-coach hold of FIX-1318-3 waits a ready sub-coach's whole payout
// when the head coach used "Connect Stripe again" and the new account cannot take payouts yet.
// At b#1318's head its signal was "any earlier transfer to the head coach went to another
// account", which never expires: once the head coach has been paid on the new account, a later
// Stripe pause on that account held the sub-coach's whole payout again, where main pays both legs.
// The hold now reads the head coach's most recent transfer only: it waits while that transfer
// went to another account than the head coach has now, and the current account is not ready.
// t1 is LS's case A1, t3 its case A6 (the scope pin). In memory: the S-FEE settlement fakes
// (test/utils/settlement-fakes.ts). Every account and charge id here is made up.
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

const SUB = 'sub-hf';
const HEAD = 'head-hf';
const OTHER = 'other-coach-hf';
const SUB_ACCT = 'acct_test_sub_hf';
const OTHER_ACCT = 'acct_test_other_hf';
/** The head coach's first account, the one after "Connect Stripe again", and a third one. */
const HEAD_A = 'acct_test_head_hf_a';
const HEAD_B = 'acct_test_head_hf_b';
const HEAD_C = 'acct_test_head_hf_c';
const HEAD_HELD =
  "The head coach's new Stripe account cannot take payouts yet; the payout waits until it can.";

const READY: Row = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
};
/** What b#1319's swap writes to the row: the new account, nothing enabled yet. */
const NOT_READY: Row = {
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  disabled_reason: 'requirements.past_due',
};
/** Onboarded, then Stripe turned off only the payouts. */
const PAYOUTS_PAUSED: Row = { payouts_enabled: false };

/** A ConnectAccount row shaped as Prisma returns it (every column). */
const accountRow = (coach: string, account: string, over: Row = {}): Row => ({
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
/** A transfer made before this sale (an older sale's leg), to the coach and account given. */
const paidBefore = (
  db: { transfers: Row[] },
  coach: string,
  account: string,
  at: string,
  over: Row = {},
) => {
  n += 1;
  db.transfers.push({
    id: `tr-hf-before-${n}`,
    purchase_id: `cp-hf-before-${n}`,
    settlement_id: null,
    kind: 'head_coach_split',
    destination_user_id: coach,
    destination_stripe_account_id: account,
    amount_cents: 245,
    currency: 'usd',
    status: 'succeeded',
    idempotency_key: `tgp-hf-before-${n}`,
    created_at: new Date(at),
    ...over,
  });
};

/** A ready sub-coach selling 100.00 on its own account, under a head coach on the account given. */
function team(head: Row, headAccount: string) {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  db.accounts.push(accountRow(SUB, SUB_ACCT));
  db.accounts.push(accountRow(HEAD, headAccount, head));
  db.assignments.push({
    sub_coach_id: SUB,
    head_coach_id: HEAD,
    archived_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
  });
  const purchase = {
    id: 'cp-hf',
    coach_user_id: SUB,
    client_user_id: 'client-hf',
    package_id: 'pkg-hf',
    amount_cents: 10_000,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: 'sub_test_hf',
    stripe_destination_account: SUB_ACCT,
    created_at: new Date('2026-10-01T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);
  /** One charge of 100.00 (Stripe fee 3.20) on the plan, settled now. */
  const settle = (charge: string) => {
    if (!stripe.charges.has(charge)) {
      stripe.charges.set(charge, makeCharge({ id: charge, amount: 10_000, fee: 320 }));
    }
    return svc.settleCharge({ purchase, charge_id: charge, invoice_id: `in_${charge}` });
  };
  const age = () => {
    for (const s of db.settlements) s.updated_at = new Date(Date.now() - 120_000);
  };
  const headRow = () => db.accounts.find((a) => a.coach_user_id === HEAD) as Row;
  return { db, stripe, svc, settle, age, headRow };
}

/** What main asks of Stripe for this sale: the sub-coach's net, then the head coach's split. */
const mainTransfers = (charge: string, headAccount: string) => [
  {
    amount: 8_980,
    destination: SUB_ACCT,
    source_transaction: charge,
    idempotencyKey: `tgp-settle-${charge}-coach`,
  },
  {
    amount: 500,
    destination: headAccount,
    source_transaction: charge,
    idempotencyKey: `tgp-settle-${charge}-head_coach`,
  },
];
const askedOfStripe = (stripe: FakeStripe) =>
  stripe.createTransfer.mock.calls.map(([a]) => ({
    amount: a.amount,
    destination: a.destination,
    source_transaction: a.source_transaction,
    idempotencyKey: a.idempotencyKey,
  }));

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('t1: a head coach already paid on the new account is not held again (LS round 4 B1, case A1)', () => {
  it('t1a: reconnected once, paid on the new account since, Stripe now pauses only its payouts: both legs are paid now, as at main', async () => {
    const w = team(PAYOUTS_PAUSED, HEAD_B);
    paidBefore(w.db, HEAD, HEAD_A, '2026-06-01T12:00:00Z');
    paidBefore(w.db, HEAD, HEAD_B, '2026-09-01T12:00:00Z');
    paidBefore(w.db, HEAD, HEAD_B, '2026-11-01T12:00:00Z');
    expect(await w.settle('ch_hf_1')).toMatchObject({ status: 'settled' });
    expect(askedOfStripe(w.stripe)).toEqual(mainTransfers('ch_hf_1', HEAD_B));
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_B)).toBe(500);
    expect(w.stripe.netTo(HEAD_A)).toBe(0);
    expect(w.db.settlements[0]).toMatchObject({
      status: 'settled',
      head_coach_user_id: HEAD,
      coach_net_cents: 8_980,
      last_error: null,
    });
  });

  it('t1b: held while the new account is not ready, paid once it is, and a later pause on it no longer holds the next sale', async () => {
    const w = team(NOT_READY, HEAD_B);
    paidBefore(w.db, HEAD, HEAD_A, '2026-06-01T12:00:00Z');
    expect(await w.settle('ch_hf_1')).toMatchObject({ status: 'awaiting_fee', reason: HEAD_HELD });
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();

    Object.assign(w.headRow(), READY);
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    expect(askedOfStripe(w.stripe)).toEqual(mainTransfers('ch_hf_1', HEAD_B));

    // Months later Stripe pauses the new account's payouts; the next renewal settles now.
    Object.assign(w.headRow(), PAYOUTS_PAUSED);
    w.stripe.createTransfer.mockClear();
    expect(await w.settle('ch_hf_2')).toMatchObject({ status: 'settled' });
    expect(askedOfStripe(w.stripe)).toEqual(mainTransfers('ch_hf_2', HEAD_B));
    expect(w.stripe.netTo(SUB_ACCT)).toBe(17_960);
    expect(w.stripe.netTo(HEAD_B)).toBe(1_000);
    expect(w.stripe.netTo(HEAD_A)).toBe(0);
  });
});

describe('t2: the hold still works while the new account has not been paid yet', () => {
  it('t2a: reconnected, never paid on the new account, which is not ready: the whole settlement waits; once ready both legs are paid once', async () => {
    const w = team(NOT_READY, HEAD_B);
    paidBefore(w.db, HEAD, HEAD_A, '2026-06-01T12:00:00Z');
    paidBefore(w.db, HEAD, HEAD_A, '2026-09-01T12:00:00Z');
    expect(await w.settle('ch_hf_1')).toMatchObject({ status: 'awaiting_fee', reason: HEAD_HELD });
    expect(w.db.settlements[0]).toMatchObject({ status: 'awaiting_fee', last_error: HEAD_HELD });
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    expect(w.db.transfers).toHaveLength(2);
    expect(w.db.ledger).toEqual([]);

    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(0);
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();

    Object.assign(w.headRow(), READY);
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(0);
    expect(askedOfStripe(w.stripe)).toEqual(mainTransfers('ch_hf_1', HEAD_B));
    expect(w.stripe.netTo(HEAD_A)).toBe(0);
  });

  it('t2b: a second reconnect: paid on A, then on B, now on C, which is not ready and never paid: held', async () => {
    const w = team(NOT_READY, HEAD_C);
    paidBefore(w.db, HEAD, HEAD_A, '2026-06-01T12:00:00Z');
    paidBefore(w.db, HEAD, HEAD_B, '2026-09-01T12:00:00Z');
    expect(await w.settle('ch_hf_1')).toMatchObject({ status: 'awaiting_fee', reason: HEAD_HELD });
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    expect(w.db.ledger).toEqual([]);
  });
});

describe("t3: only the head coach's own transfers count (LS round 4 C1, case A6)", () => {
  it('t3a: the sub-coach and another coach were paid on their own accounts; the head coach never finished setup and never reconnected: the sub-coach is paid now', async () => {
    const w = team(NOT_READY, HEAD_B);
    paidBefore(w.db, SUB, SUB_ACCT, '2026-09-01T12:00:00Z', { kind: 'coach_net' });
    paidBefore(w.db, OTHER, OTHER_ACCT, '2026-11-01T12:00:00Z', { kind: 'coach_net' });
    expect(await w.settle('ch_hf_1')).toMatchObject({ status: 'settled' });
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(askedOfStripe(w.stripe)).toEqual(mainTransfers('ch_hf_1', HEAD_B));
  });

  it('t3b: the head coach was last paid on its current account; other coaches were paid later on theirs; payouts paused: both legs paid now', async () => {
    const w = team(PAYOUTS_PAUSED, HEAD_B);
    paidBefore(w.db, HEAD, HEAD_B, '2026-06-01T12:00:00Z');
    paidBefore(w.db, SUB, SUB_ACCT, '2026-09-01T12:00:00Z', { kind: 'coach_net' });
    paidBefore(w.db, OTHER, OTHER_ACCT, '2026-11-01T12:00:00Z', { kind: 'coach_net' });
    expect(await w.settle('ch_hf_1')).toMatchObject({ status: 'settled' });
    expect(askedOfStripe(w.stripe)).toEqual(mainTransfers('ch_hf_1', HEAD_B));
    expect(w.stripe.netTo(HEAD_B)).toBe(500);
  });
});

describe('t4: a head coach who never reconnected keeps main path (s8e, kept green)', () => {
  it('t4: every earlier transfer on the account it has today, payouts paused: both legs paid now, as at main', async () => {
    const w = team(PAYOUTS_PAUSED, HEAD_B);
    paidBefore(w.db, HEAD, HEAD_B, '2026-06-01T12:00:00Z');
    paidBefore(w.db, HEAD, HEAD_B, '2026-09-01T12:00:00Z', { status: 'failed' });
    paidBefore(w.db, HEAD, HEAD_B, '2026-11-01T12:00:00Z', { kind: 'coach_net' });
    expect(await w.settle('ch_hf_1')).toMatchObject({ status: 'settled' });
    expect(askedOfStripe(w.stripe)).toEqual(mainTransfers('ch_hf_1', HEAD_B));
    expect(w.stripe.netTo(SUB_ACCT)).toBe(8_980);
    expect(w.stripe.netTo(HEAD_B)).toBe(500);
  });
});
