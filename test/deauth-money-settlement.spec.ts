// DEAUTH-MONEY-BE F2 (ruling OR-1221-K1): a charge paid before the selling coach disconnected
// TGP from Stripe and settled after it. Stripe refuses a transfer to a disconnected account, so
// the money would sit in the platform balance with no automatic way out. Settlement now holds the
// payout (the row stays awaiting and the 15-minute sweeper retries it) until the coach
// reconnects, and a disconnected HEAD coach is treated like a head coach with no account under the
// existing rule (the selling sub-coach keeps the split; TGP never keeps more than its own fee).
// In memory: the S-FEE settlement fakes (test/utils/settlement-fakes.ts).
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import {
  FakeStripe,
  Table,
  asPrisma,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';

const COACH = 'coach-1';
const HEAD = 'head-1';
const HELD =
  "The selling coach's Stripe account is disconnected; the payout waits until they reconnect.";

function setup(
  opts: {
    seller?: 'connected' | 'disconnected' | 'none';
    head?: 'connected' | 'disconnected';
  } = {},
) {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  const seller = opts.seller ?? 'connected';
  if (seller !== 'none') {
    db.accounts.push({
      coach_user_id: COACH,
      stripe_account_id: 'acct_coach',
      deauthorized_at: seller === 'disconnected' ? new Date() : null,
    });
  }
  if (opts.head) {
    db.assignments.push({
      sub_coach_id: COACH,
      head_coach_id: HEAD,
      archived_at: null,
      created_at: new Date('2026-01-01T00:00:00Z'),
    });
    db.accounts.push({
      coach_user_id: HEAD,
      stripe_account_id: 'acct_head',
      deauthorized_at: opts.head === 'disconnected' ? new Date() : null,
    });
  }
  const purchase = {
    id: 'cp-1',
    coach_user_id: COACH,
    client_user_id: 'client-1',
    package_id: 'pkg-1',
    amount_cents: 4_900,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: 'sub_1',
    created_at: new Date('2026-10-01T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);
  const age = () => {
    for (const s of db.settlements) s.updated_at = new Date(Date.now() - 120_000);
  };
  return { db, stripe, svc, transfers, purchase, age };
}

beforeEach(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => jest.restoreAllMocks());

describe('F2: the payout of a disconnected selling coach waits for the reconnect', () => {
  it('s1: no transfer is made; the row stays awaiting with the disconnect diagnostic, also on the sweep', async () => {
    const { db, stripe, svc, purchase, age } = setup({ seller: 'disconnected' });
    stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
    const out = await svc.settleCharge({ purchase, charge_id: 'ch_1', invoice_id: 'in_1' });
    expect(out).toMatchObject({ status: 'awaiting_fee', reason: HELD });
    expect(db.settlements).toHaveLength(1);
    expect(db.settlements[0]).toMatchObject({ status: 'awaiting_fee', last_error: HELD });
    expect(stripe.createTransfer).not.toHaveBeenCalled();
    expect(db.transfers).toEqual([]);
    expect(db.ledger).toEqual([]);

    age();
    const swept = await svc.runSettlementSweep(new Date());
    expect(swept.settled).toBe(0);
    expect(stripe.createTransfer).not.toHaveBeenCalled();
    expect(db.settlements[0]).toMatchObject({ status: 'awaiting_fee', last_error: HELD });
  });

  it('s2: after the coach reconnects with a new account, the next sweep pays the new account the normal split', async () => {
    const { db, stripe, svc, purchase, age } = setup({ seller: 'disconnected' });
    stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
    await svc.settleCharge({ purchase, charge_id: 'ch_1', invoice_id: 'in_1' });
    Object.assign(db.accounts[0], { deauthorized_at: null, stripe_account_id: 'acct_coach_new' });
    age();
    const swept = await svc.runSettlementSweep(new Date());
    expect(swept.settled).toBe(1);
    expect(stripe.createTransfer).toHaveBeenCalledTimes(1);
    expect(stripe.createTransfer.mock.calls[0][0]).toMatchObject({
      amount: 4_630,
      destination: 'acct_coach_new',
      source_transaction: 'ch_1',
      idempotencyKey: 'tgp-settle-ch_1-coach',
    });
    expect(stripe.netTo('acct_coach_new')).toBe(4_630);
    expect(stripe.netTo('acct_coach')).toBe(0);
    expect(db.settlements[0]).toMatchObject({
      status: 'settled',
      platform_fee_cents: 98,
      stripe_fee_cents: 172,
      coach_net_cents: 4_630,
      last_error: null,
    });
  });

  it('s3: a disconnected head coach is treated like one with no account: the sub-coach keeps the split, nothing is held', async () => {
    const { db, stripe, svc, purchase } = setup({ head: 'disconnected' });
    stripe.charges.set('ch_team', makeCharge({ id: 'ch_team', amount: 10_000, fee: 320 }));
    const out = await svc.settleCharge({
      purchase: { ...purchase, amount_cents: 10_000 },
      charge_id: 'ch_team',
    });
    expect(out.status).toBe('settled');
    expect(stripe.netTo('acct_coach')).toBe(9_480);
    expect(stripe.netTo('acct_head')).toBe(0);
    expect(stripe.createTransfer.mock.calls.map((c) => c[0].destination)).toEqual(['acct_coach']);
    expect(db.settlements[0]).toMatchObject({
      status: 'settled',
      head_coach_bps: 0,
      head_coach_split_cents: 0,
      head_coach_user_id: null,
      platform_fee_cents: 200,
    });
  });

  it('s3 control: a connected head coach still gets the split', async () => {
    const { stripe, svc, purchase } = setup({ head: 'connected' });
    stripe.charges.set('ch_team', makeCharge({ id: 'ch_team', amount: 10_000, fee: 320 }));
    await svc.settleCharge({
      purchase: { ...purchase, amount_cents: 10_000 },
      charge_id: 'ch_team',
    });
    expect(stripe.netTo('acct_coach')).toBe(8_980);
    expect(stripe.netTo('acct_head')).toBe(500);
  });

  it('s4: the no-account and charge-not-succeeded paths are unchanged', async () => {
    const none = setup({ seller: 'none' });
    none.stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
    expect(
      await none.svc.settleCharge({ purchase: none.purchase, charge_id: 'ch_1' }),
    ).toMatchObject({
      status: 'awaiting_fee',
      reason:
        'The selling coach has no connected Stripe account; the payout waits until they finish payout setup.',
    });
    expect(none.stripe.createTransfer).not.toHaveBeenCalled();

    for (const seller of ['connected', 'disconnected'] as const) {
      const pending = setup({ seller });
      const charge = makeCharge({ id: 'ch_p', amount: 4_900, fee: 172 });
      pending.stripe.charges.set('ch_p', { ...charge, status: 'pending' });
      expect(
        await pending.svc.settleCharge({ purchase: pending.purchase, charge_id: 'ch_p' }),
      ).toMatchObject({
        status: 'awaiting_fee',
        reason: 'The charge is pending; it settles once Stripe reports it succeeded.',
      });
      expect(pending.stripe.createTransfer).not.toHaveBeenCalled();
    }
  });
});

// FIX-1318-2 (B1 and LO C1 of round 2): "Connect Stripe again" (b#1319, CONNECT-FOLLOWUP-BE)
// gives a disconnected coach a new Express account in the SAME ConnectAccount row: the account id
// changes, deauthorized_at goes back to null, and charges, payouts and details stay false until
// onboarding is done. Simulated with fixtures only; this branch never carries b#1319.
const NEW_HELD =
  "The selling coach's new Stripe account cannot take payouts yet; the payout waits until it can.";
const HEAD_HELD =
  "The head coach's new Stripe account cannot take payouts yet; the payout waits until it can.";

/** What b#1319's swap writes to the row. */
const swapToNewAccount = (row: Row, account: string) =>
  Object.assign(row, {
    stripe_account_id: account,
    deauthorized_at: null,
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: false,
    disabled_reason: 'requirements.past_due',
  });
/** Onboarding done and the row re-read from Stripe (account sync or the coach's payout screen). */
const onboarded = (row: Row) =>
  Object.assign(row, {
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    disabled_reason: null,
  });

/** A held sale made on the seller's first account, and Stripe refusing a not-ready account. */
function heldThenSwapped() {
  const w = setup({ seller: 'disconnected' });
  Object.assign(w.purchase, { stripe_destination_account: 'acct_coach' });
  w.stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
  const ready = { value: false };
  const send = w.stripe.createTransfer.getMockImplementation();
  w.stripe.createTransfer.mockImplementation(async (args) => {
    if (args.destination === 'acct_coach_new' && !ready.value) {
      if (args.beforeSend) args.beforeSend();
      throw new StripeConnectApiError(
        'Your destination account needs to have at least one of the following capabilities enabled: transfers.',
        400,
        'insufficient_capabilities_for_transfer',
        'invalid_request_error',
      );
    }
    return (send as NonNullable<typeof send>)(args);
  });
  const nowReady = () => {
    ready.value = true;
    onboarded(w.db.accounts[0]);
  };
  return { ...w, nowReady };
}

describe('s6: a held payout after "Connect Stripe again" moved the seller to a new account (B1)', () => {
  it('s6a: still held while the new account cannot take payouts, then the next sweep pays it the normal split', async () => {
    const w = heldThenSwapped();
    expect(
      await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_1', invoice_id: 'in_1' }),
    ).toMatchObject({ status: 'awaiting_fee', reason: HELD });
    swapToNewAccount(w.db.accounts[0], 'acct_coach_new');

    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(0);
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    expect(w.db.transfers).toEqual([]);
    expect(w.db.ledger).toEqual([]);
    expect(w.db.settlements[0]).toMatchObject({ status: 'awaiting_fee', last_error: NEW_HELD });

    w.nowReady();
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    expect(w.stripe.netTo('acct_coach_new')).toBe(4_630);
    expect(w.stripe.netTo('acct_coach')).toBe(0);
    expect(w.db.settlements[0]).toMatchObject({
      status: 'settled',
      coach_net_cents: 4_630,
      last_error: null,
    });
  });

  it('s6b: onboarding that takes longer than the six transfer attempts still reaches the coach with no person', async () => {
    const w = heldThenSwapped();
    await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_1', invoice_id: 'in_1' });
    swapToNewAccount(w.db.accounts[0], 'acct_coach_new');
    const sweepAndRetry = async () => {
      w.age();
      await w.svc.runSettlementSweep(new Date());
      for (const t of w.db.transfers.filter((x) => x.status === 'pending')) {
        await w.transfers.attempt(String(t.id));
      }
    };
    for (let i = 0; i < 6; i += 1) await sweepAndRetry();
    expect(w.db.transfers.filter((t) => t.status === 'failed')).toEqual([]);
    expect(w.db.settlements[0]).toMatchObject({ status: 'awaiting_fee', last_error: NEW_HELD });

    w.nowReady();
    for (let i = 0; i < 3; i += 1) await sweepAndRetry();
    expect(w.stripe.netTo('acct_coach_new')).toBe(4_630);
    expect(w.db.ledger.filter((e) => e.status === 'failed')).toEqual([]);
  });

  it('s6c control: a sale made on the account the seller still has is not held by readiness (unchanged)', async () => {
    const { db, stripe, svc, purchase } = setup();
    Object.assign(purchase, { stripe_destination_account: 'acct_coach' });
    Object.assign(db.accounts[0], { charges_enabled: false, payouts_enabled: false });
    stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
    expect(await svc.settleCharge({ purchase, charge_id: 'ch_1' })).toMatchObject({
      status: 'settled',
    });
    expect(stripe.netTo('acct_coach')).toBe(4_630);
  });
});

/** FIX-1318-3: a transfer the coach was paid before, on the account given (an older sale's leg). */
const paidBefore = (db: { transfers: Row[] }, coach: string, account: string) =>
  db.transfers.push({
    id: `tr-before-${account}`,
    purchase_id: 'cp-before',
    settlement_id: null,
    kind: 'head_coach_split',
    destination_user_id: coach,
    destination_stripe_account_id: account,
    amount_cents: 245,
    currency: 'usd',
    status: 'succeeded',
    idempotency_key: `tgp-before-${account}`,
    created_at: new Date('2026-09-01T12:00:00Z'),
  });

describe('s7: a head coach moved to a new account that cannot take payouts yet (LO C1)', () => {
  it('the whole settlement waits, the head share never goes to the sub-coach; once ready both are paid', async () => {
    const { db, stripe, svc, purchase, age } = setup({ head: 'disconnected' });
    // FIX-1318-3: the head coach was paid a split on the old account before "Connect Stripe again".
    paidBefore(db, HEAD, 'acct_head');
    const head = db.accounts.find((a) => a.coach_user_id === HEAD) as Row;
    swapToNewAccount(head, 'acct_head_new');
    Object.assign(purchase, { amount_cents: 10_000 });
    stripe.charges.set('ch_team', makeCharge({ id: 'ch_team', amount: 10_000, fee: 320 }));
    expect(await svc.settleCharge({ purchase, charge_id: 'ch_team' })).toMatchObject({
      status: 'awaiting_fee',
      reason: HEAD_HELD,
    });
    expect(stripe.createTransfer).not.toHaveBeenCalled();
    expect(db.transfers.map((t) => t.id)).toEqual(['tr-before-acct_head']);
    expect(db.ledger).toEqual([]);

    onboarded(head);
    age();
    expect((await svc.runSettlementSweep(new Date())).settled).toBe(1);
    expect(stripe.netTo('acct_coach')).toBe(8_980);
    expect(stripe.netTo('acct_head_new')).toBe(500);
    expect(stripe.netTo('acct_head')).toBe(0);
  });
});

// FIX-1318-3 (round 3 B1, AUDIT LO 7926338318 and AUDIT LS 7926531491): ConnectAccount's readiness
// columns are NOT NULL with default false, so "a readiness field reads false" alone is not a
// reconnect. The head-coach hold applies only when the head coach's account changed: an earlier
// transfer to the head coach went to another account than the one the row has now. Every other
// head coach keeps main's path. These rows are shaped as Prisma returns them (every column).
const SUB_R3 = 'sub-r3';
const HEAD_R3 = 'head-r3';
const SUB_R3_ACCT = 'acct_sub_r3';
const HEAD_R3_ACCT = 'acct_head_r3';
const READY: Row = {
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
};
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

/** A ready sub-coach selling 100.00 on its own account, under a head coach whose row is given. */
function team(head: Row, opts: { headTakesTransfers?: boolean; paidBeforeOn?: string } = {}) {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  if (opts.headTakesTransfers === false) {
    // Like Stripe: a transfer to an account whose transfers capability is not active is refused.
    const send = stripe.createTransfer.getMockImplementation();
    stripe.createTransfer.mockImplementation(async (args) => {
      if (args.destination === HEAD_R3_ACCT) {
        if (args.beforeSend) args.beforeSend();
        throw new StripeConnectApiError(
          'Your destination account needs to have at least one of the following capabilities enabled: transfers.',
          400,
          'insufficient_capabilities_for_transfer',
          'invalid_request_error',
        );
      }
      return (send as NonNullable<typeof send>)(args);
    });
  }
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  db.accounts.push(accountRow(SUB_R3, SUB_R3_ACCT));
  db.accounts.push(accountRow(HEAD_R3, HEAD_R3_ACCT, head));
  db.assignments.push({
    sub_coach_id: SUB_R3,
    head_coach_id: HEAD_R3,
    archived_at: null,
    created_at: new Date('2026-01-01T00:00:00Z'),
  });
  if (opts.paidBeforeOn) paidBefore(db, HEAD_R3, opts.paidBeforeOn);
  const purchase = {
    id: 'cp-r3',
    coach_user_id: SUB_R3,
    client_user_id: 'client-r3',
    package_id: 'pkg-r3',
    amount_cents: 10_000,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: 'sub_r3',
    stripe_destination_account: SUB_R3_ACCT,
    created_at: new Date('2026-10-01T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);
  stripe.charges.set('ch_r3', makeCharge({ id: 'ch_r3', amount: 10_000, fee: 320 }));
  const settle = () => svc.settleCharge({ purchase, charge_id: 'ch_r3' });
  return { db, stripe, svc, purchase, settle };
}
const NEVER_ONBOARDED: Row = {
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  disabled_reason: 'requirements.past_due',
};

describe('s8: a ready sub-coach is paid now when the head coach account never changed (round 3 B1)', () => {
  describe('ported from btest/LO-1318-r3 (test/btest-lo-1318-r3-head-hold.spec.ts)', () => {
    it('s8a: the head coach started payout setup and never finished (no reconnect): the sub-coach is paid now, as at round 2', async () => {
      const { db, stripe, settle } = team(NEVER_ONBOARDED);
      expect((await settle()).status).toBe('settled');
      expect(db.settlements[0]).toMatchObject({ status: 'settled' });
      expect(stripe.netTo(SUB_R3_ACCT)).toBeGreaterThanOrEqual(8_980);
    });

    it('s8b: a ready head coach whose payouts Stripe turned off (no reconnect): the sub-coach is paid now, as at round 2', async () => {
      const { db, stripe, settle } = team({ payouts_enabled: false });
      expect((await settle()).status).toBe('settled');
      expect(db.settlements[0]).toMatchObject({ status: 'settled' });
      expect(stripe.netTo(SUB_R3_ACCT)).toBeGreaterThanOrEqual(8_980);
    });

    it('s8c control: a ready head coach, both legs paid on the first settle', async () => {
      const { stripe, settle } = team({});
      expect((await settle()).status).toBe('settled');
      expect(stripe.netTo(SUB_R3_ACCT)).toBe(8_980);
      expect(stripe.netTo(HEAD_R3_ACCT)).toBe(500);
    });
  });

  describe('ported from btest/LS-1318-r3 (test/ls-1318-r3-head-hold.spec.ts)', () => {
    it('s8d: the head coach started payout setup and never finished it: the sub-coach is paid 8,980 now, as at main', async () => {
      const { stripe, settle } = team(NEVER_ONBOARDED, { headTakesTransfers: false });
      expect((await settle()).status).not.toBe('awaiting_fee');
      expect(stripe.netTo(SUB_R3_ACCT)).toBe(8_980);
    });

    it('s8e: the head coach is onboarded and Stripe paused only its payouts: both are paid now (8,980 and 500), as at main', async () => {
      const { stripe, settle } = team({ payouts_enabled: false });
      expect((await settle()).status).toBe('settled');
      expect(stripe.netTo(SUB_R3_ACCT)).toBe(8_980);
      expect(stripe.netTo(HEAD_R3_ACCT)).toBe(500);
    });

    it('s8f control: a ready head coach, both paid now (unchanged)', async () => {
      const { stripe, settle } = team({});
      expect((await settle()).status).toBe('settled');
      expect(stripe.netTo(SUB_R3_ACCT)).toBe(8_980);
      expect(stripe.netTo(HEAD_R3_ACCT)).toBe(500);
    });
  });
});

describe('s9: the guards of the head-coach hold (LS N6)', () => {
  it('s9a: a disconnected head coach (the row markDeauthorized writes) is not held, even after an earlier transfer to another account: the sub-coach keeps the split', async () => {
    const { db, stripe, settle } = team(
      { deauthorized_at: new Date(), charges_enabled: false, payouts_enabled: false },
      { paidBeforeOn: 'acct_head_r3_old' },
    );
    expect((await settle()).status).toBe('settled');
    expect(stripe.netTo(SUB_R3_ACCT)).toBe(9_480);
    expect(stripe.netTo(HEAD_R3_ACCT)).toBe(0);
    expect(db.settlements[0]).toMatchObject({ head_coach_bps: 0, head_coach_user_id: null });
  });

  it.each(['charges_enabled', 'payouts_enabled', 'details_submitted'])(
    's9b: after an earlier transfer to another account, %s false on its own holds the whole settlement',
    async (field) => {
      const { db, stripe, settle } = team({ [field]: false }, { paidBeforeOn: 'acct_head_r3_old' });
      expect(await settle()).toMatchObject({ status: 'awaiting_fee', reason: HEAD_HELD });
      expect(db.settlements[0]).toMatchObject({ status: 'awaiting_fee', last_error: HEAD_HELD });
      expect(stripe.createTransfer).not.toHaveBeenCalled();
      expect(db.ledger).toEqual([]);
    },
  );

  it('s9c: an earlier transfer to the same account as now is no change: not held, the split goes as at main', async () => {
    const { stripe, settle } = team(NEVER_ONBOARDED, { paidBeforeOn: HEAD_R3_ACCT });
    expect((await settle()).status).toBe('settled');
    expect(stripe.netTo(SUB_R3_ACCT)).toBe(8_980);
    expect(stripe.createTransfer.mock.calls.map((c) => c[0].destination).sort()).toEqual(
      [HEAD_R3_ACCT, SUB_R3_ACCT].sort(),
    );
  });

  it('s9d: a ready head coach with an earlier transfer to another account is paid the split now (no hold)', async () => {
    const { stripe, settle } = team({}, { paidBeforeOn: 'acct_head_r3_old' });
    expect((await settle()).status).toBe('settled');
    expect(stripe.netTo(SUB_R3_ACCT)).toBe(8_980);
    expect(stripe.netTo(HEAD_R3_ACCT)).toBe(500);
    expect(stripe.netTo('acct_head_r3_old')).toBe(0);
  });

  it('s9e: only an explicit false counts: a row without the readiness fields keeps the split after an earlier transfer to another account (round 2 MG)', async () => {
    const { db, stripe, svc, purchase } = setup({ head: 'connected' });
    paidBefore(db, HEAD, 'acct_head_old');
    stripe.charges.set('ch_team', makeCharge({ id: 'ch_team', amount: 10_000, fee: 320 }));
    const out = await svc.settleCharge({
      purchase: { ...purchase, amount_cents: 10_000 },
      charge_id: 'ch_team',
    });
    expect(out.status).toBe('settled');
    expect(stripe.netTo('acct_coach')).toBe(8_980);
    expect(stripe.netTo('acct_head')).toBe(500);
  });
});

describe('s5: the settlement fakes compare an empty date the way Postgres does', () => {
  const table = () =>
    new Table(
      [
        { id: 'empty', at: null },
        { id: 'early', at: new Date('2026-12-01T00:00:00Z') },
        { id: 'late', at: new Date('2026-12-31T00:00:00Z') },
      ],
      { prefix: 't' },
    );
  const ids = async (where: Row) => (await table().findMany({ where })).map((r) => r.id);
  const mid = new Date('2026-12-15T00:00:00Z');

  it('lte and lt skip NULL rows', async () => {
    expect(await ids({ at: { lte: mid } })).toEqual(['early']);
    expect(await ids({ at: { lt: mid } })).toEqual(['early']);
  });

  it('gte and gt skip NULL rows', async () => {
    expect(await ids({ at: { gte: mid } })).toEqual(['late']);
    expect(await ids({ at: { gt: mid } })).toEqual(['late']);
  });

  it('a settlement never asked to reconcile is not counted as an overdue request', async () => {
    const { prisma, db } = makeSettlementPrisma();
    await prisma.chargeSettlement.create({
      data: { stripe_charge_id: 'ch_1', purchase_id: 'cp-1' },
    });
    expect(db.settlements[0].reconcile_requested_at).toBeNull();
    expect(
      await prisma.chargeSettlement.count({
        where: { reconcile_requested_at: { lte: new Date() } },
      }),
    ).toBe(0);
  });
});
