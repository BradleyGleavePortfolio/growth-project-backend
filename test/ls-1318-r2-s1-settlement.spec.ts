/**
 * LS-1318 round 2, seam S1: growth-project-backend#1318 (DEAUTH-MONEY-BE, this branch's first
 * parent) with #1319 (CONNECT-FOLLOWUP-BE, merged in for this run only).
 *
 * #1319: "Connect Stripe again" makes a disconnected coach a new Express account and, in the
 * same write, clears ConnectAccount.deauthorized_at, before the new account can take a transfer.
 *
 * src/connect/fees/charge-settlement.service.ts (F2) holds a disconnected seller's payout only
 * while deauthorized_at is set. The next 15-minute sweep after the reconnect sends the held payout
 * to the new account, which cannot take transfers until its onboarding is done: Stripe refuses it,
 * the orchestrator retries 6 times (about 29 hours) and then marks it failed for a person to
 * repay. The head-coach leg reads the same row the same way.
 *
 * Each case states what should happen; at this merge of the two heads each fails.
 * All ids are made up.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { ConnectService } from '../src/connect/connect.service';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { FakeStripe, asPrisma, makeCharge, makeSettlementPrisma } from './utils/settlement-fakes';

type Row = Record<string, unknown>;

const OLD = 'acct_test_old_closed';
const NEW = 'acct_test_new_express';

/** What markDeauthorized leaves on the row (src/connect/connect.service.ts). */
const disconnectedAccount = (coach: string, account: string): Row => ({
  coach_user_id: coach,
  stripe_account_id: account,
  country: 'US',
  default_currency: 'usd',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: true,
  requirements_due: null,
  disabled_reason: null,
  deauthorized_at: new Date(Date.now() - 3_600_000),
});

/** Stripe's answer for a brand-new Express account: nothing on until onboarding is done. */
const freshExpress = (id: string) => ({
  id,
  object: 'account',
  type: 'express',
  country: 'US',
  default_currency: 'usd',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  requirements: {
    currently_due: ['external_account', 'tos_acceptance.date'],
    past_due: [],
    eventually_due: [],
    disabled_reason: 'requirements.past_due',
  },
});

/** The Stripe calls ConnectService makes on "Connect Stripe again". */
function connectStripe() {
  return {
    isConfigured: () => true,
    createExpressAccount: jest.fn(async () => freshExpress(NEW)),
    retrieveAccount: jest.fn(async (id: string) => freshExpress(id)),
    createAccountLink: jest.fn(async (args: { account: string }) => ({
      object: 'account_link',
      url: `https://connect.stripe.com/setup/e/${args.account}`,
      expires_at: 1_900_000_000,
      created: 1_899_999_700,
    })),
  };
}

/** The coach taps "Connect Stripe again": #1319's swap, through the real ConnectService. */
async function reconnect(prisma: object, coach: string): Promise<void> {
  const connect: ConnectService = Reflect.construct(ConnectService, [prisma, connectStripe()]);
  await connect.createOnboardingLink(coach, {});
}

const savedApp = process.env.FLY_APP_NAME;
const savedReturn = process.env.STRIPE_CONNECT_RETURN_URL;
const savedRefresh = process.env.STRIPE_CONNECT_REFRESH_URL;
beforeEach(() => {
  process.env.FLY_APP_NAME = 'tgp-ls-1318-r2-test';
  delete process.env.STRIPE_CONNECT_RETURN_URL;
  delete process.env.STRIPE_CONNECT_REFRESH_URL;
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  if (savedApp === undefined) delete process.env.FLY_APP_NAME;
  else process.env.FLY_APP_NAME = savedApp;
  if (savedReturn !== undefined) process.env.STRIPE_CONNECT_RETURN_URL = savedReturn;
  if (savedRefresh !== undefined) process.env.STRIPE_CONNECT_REFRESH_URL = savedRefresh;
});

// ── S1: a held payout and the reconnect ─────────────────────────────────────

const COACH = 'coach-s1';
const HEAD = 'head-s1';
const CAPABILITY =
  'Your destination account needs to have at least one of the following capabilities enabled: transfers, crypto_transfers, legacy_payments';

function settlementWorld(opts: { head?: boolean } = {}) {
  const { prisma, db } = makeSettlementPrisma();
  // ConnectService reads the coach's email for the new account.
  Object.assign(prisma, { user: { findUnique: jest.fn(async () => ({ email: null })) } });
  const stripe = new FakeStripe();
  // Like Stripe: an account takes a transfer only once its onboarding is done.
  const canTakeTransfers = new Set<string>(['acct_test_seller_ok', 'acct_test_head_ok']);
  const real = stripe.createTransfer.getMockImplementation();
  stripe.createTransfer.mockImplementation(async (args) => {
    if (!canTakeTransfers.has(args.destination)) {
      if (args.beforeSend) args.beforeSend();
      throw new StripeConnectApiError(
        CAPABILITY,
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
  const purchase = {
    id: 'cp-s1',
    coach_user_id: COACH,
    client_user_id: 'client-s1',
    package_id: 'pkg-s1',
    amount_cents: opts.head ? 10_000 : 4_900,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: 'sub_test_s1',
    created_at: new Date('2026-10-01T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);
  const age = () => {
    for (const s of db.settlements) s.updated_at = new Date(Date.now() - 120_000);
  };
  /** The coach finishes Stripe onboarding of the new account. */
  const onboarded = (coach: string) => {
    const row = db.accounts.find((a) => a.coach_user_id === coach) as Row;
    Object.assign(row, {
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
      disabled_reason: null,
    });
    canTakeTransfers.add(String(row.stripe_account_id));
  };
  return { prisma, db, stripe, svc, transfers, purchase, age, onboarded };
}

describe('S1: a payout held for a disconnected seller is not sent to the new account before it can take it', () => {
  it('held while disconnected, still held after "Connect Stripe again" until onboarding is done, then paid to the new account', async () => {
    const w = settlementWorld();
    w.db.accounts.push(disconnectedAccount(COACH, OLD));
    w.stripe.charges.set('ch_test_s1', makeCharge({ id: 'ch_test_s1', amount: 4_900, fee: 172 }));

    // Paid before the disconnect, settled after it: F2 holds it.
    const held = await w.svc.settleCharge({
      purchase: w.purchase,
      charge_id: 'ch_test_s1',
      invoice_id: 'in_test_s1',
    });
    expect(held.status).toBe('awaiting_fee');

    // The coach taps "Connect Stripe again" (#1319): a new Express account, the mark cleared.
    await reconnect(w.prisma, COACH);
    expect(w.db.accounts[0]).toMatchObject({
      stripe_account_id: NEW,
      deauthorized_at: null,
      charges_enabled: false,
      payouts_enabled: false,
    });

    // The next 15-minute sweep: the new account cannot take a transfer yet, so nothing is sent
    // and the payout stays held (no transfer row for the orchestrator to fail after 6 tries).
    w.age();
    await w.svc.runSettlementSweep(new Date());
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    expect(w.db.transfers).toEqual([]);
    expect(w.db.settlements[0]).toMatchObject({ status: 'awaiting_fee' });

    // Onboarding done: the next sweep pays the new account the normal split, the old one nothing.
    w.onboarded(COACH);
    w.age();
    await w.svc.runSettlementSweep(new Date());
    expect(w.stripe.netTo(NEW)).toBe(4_630);
    expect(w.stripe.netTo(OLD)).toBe(0);
    expect(w.db.settlements[0]).toMatchObject({ status: 'settled', coach_net_cents: 4_630 });
  });

  it('a head coach who taps "Connect Stripe again" gets no transfer to the new account before it can take one', async () => {
    const w = settlementWorld({ head: true });
    w.db.accounts.push({
      ...disconnectedAccount(COACH, 'acct_test_seller_ok'),
      charges_enabled: true,
      payouts_enabled: true,
      deauthorized_at: null,
    });
    w.db.assignments.push({
      sub_coach_id: COACH,
      head_coach_id: HEAD,
      archived_at: null,
      created_at: new Date('2026-01-01T00:00:00Z'),
    });
    w.db.accounts.push(disconnectedAccount(HEAD, OLD));
    await reconnect(w.prisma, HEAD);
    w.stripe.charges.set(
      'ch_test_s1h',
      makeCharge({ id: 'ch_test_s1h', amount: 10_000, fee: 320 }),
    );
    await w.svc.settleCharge({
      purchase: w.purchase,
      charge_id: 'ch_test_s1h',
      invoice_id: 'in_test_s1h',
    });
    const sentToNew = w.stripe.createTransfer.mock.calls.filter((c) => c[0].destination === NEW);
    expect(sentToNew).toEqual([]);
    expect(w.db.transfers.filter((t) => t.destination_stripe_account_id === NEW)).toEqual([]);
  });
});
