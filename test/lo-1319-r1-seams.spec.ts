// LO-1319-1 seams: growth-project-backend#1319 (CONNECT-FOLLOWUP-BE) merged with
// #1318 (DEAUTH-MONEY-BE). Runs only on a tree that has both: the reconnect swap
// from #1319 (ConnectService.createOnboardingLink) and the hold and plan step
// from #1318 (ChargeSettlementService seller hold, endPlansOfDisconnectedCoaches).
//
// S1: #1318 holds a disconnected seller's payout only while deauthorized_at is
// set. The swap clears it while the new account cannot take transfers yet, so
// the next sweep settles the held row and sends the payout to the new account.
// S2: #1318's plan step picks plans only while the row reads disconnected. A
// plan it has not ended when the coach reconnects is never picked again, and its
// Stripe subscription still names the old account.
//
// Each seam has an "is today" case (green on the merged tree, it records what
// happens) and a "wanted" case (red on the merged tree until #1318 carries the
// fix). Made-up ids only.
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { ClientBillingService } from '../src/checkout/client-billing.service';
import { DunningService } from '../src/checkout/dunning.service';
import { ConnectService } from '../src/connect/connect.service';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { FakePrisma, type FakeModelName } from './support/dunning-v2-fake-prisma';
import { FakeStripeBilling } from './support/fake-stripe-billing';
import {
  FakeStripe,
  asPrisma,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';

const COACH = 'coach-1';
const OLD = 'acct_1SeamOldClosed';
const NEW = 'acct_1SeamNewExpress';
const HELD =
  "The selling coach's Stripe account is disconnected; the payout waits until they reconnect.";
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stub = (v: unknown): any => v;

const ENV_KEYS = ['FLY_APP_NAME', 'STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'];
const savedEnv: Record<string, string | undefined> = {};
beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.STRIPE_CONNECT_REFRESH_URL;
  delete process.env.STRIPE_CONNECT_RETURN_URL;
  process.env.FLY_APP_NAME = 'tgp-lo-1319-seams';
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  for (const k of ENV_KEYS) {
    if (savedEnv[k] === undefined) delete process.env[k];
    else process.env[k] = savedEnv[k];
  }
  jest.restoreAllMocks();
});

/** Stripe's answer for a brand-new Express account: nothing on yet. */
const freshExpress = (id: string) => ({
  id,
  object: 'account',
  type: 'express',
  country: 'US',
  default_currency: 'usd',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  requirements: { currently_due: ['external_account'], disabled_reason: 'requirements.past_due' },
});

/** The Stripe calls ConnectService makes on the reconnect path. */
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

/** What markDeauthorized leaves on the coach's row. */
const disconnectedAccount = (): Row => ({
  id: 'ca-1',
  coach_user_id: COACH,
  stripe_account_id: OLD,
  country: 'US',
  default_currency: 'usd',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: true,
  requirements_due: null,
  disabled_reason: null,
  deauthorized_at: new Date('2026-12-20T10:00:00Z'),
});

// ---------------------------------------------------------------------------
// S1: the held payout and the new account
// ---------------------------------------------------------------------------

function settlementWorld() {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  db.accounts.push(disconnectedAccount());
  const purchase = {
    id: 'cp-1',
    coach_user_id: COACH,
    client_user_id: 'client-1',
    package_id: 'pkg-1',
    amount_cents: 4_900,
    currency: 'usd',
    billing_type: 'one_time',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: null,
    // Checkout records the account the sale was made for (the old one).
    stripe_destination_account: OLD,
    created_at: new Date('2026-12-19T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);
  stripe.charges.set('ch_seam', makeCharge({ id: 'ch_seam', amount: 4_900, fee: 172 }));
  // Stripe refuses a transfer to an account whose transfers capability is not
  // active yet (the repo's own code for it: transfer-orchestrator.service.ts).
  const newAccountReady = { value: false };
  const send = stripe.createTransfer.getMockImplementation();
  if (!send) throw new Error('FakeStripe.createTransfer has no implementation');
  stripe.createTransfer.mockImplementation(async (args) => {
    if (args.destination === NEW && !newAccountReady.value) {
      if (args.beforeSend) args.beforeSend();
      throw new StripeConnectApiError(
        'Your destination account needs to have at least one of the following capabilities enabled: transfers, crypto_transfers, legacy_payments',
        400,
        'insufficient_capabilities_for_transfer',
        'invalid_request_error',
      );
    }
    return send(args);
  });
  const connectPrisma = {
    ...prisma,
    user: { findUnique: jest.fn(async () => ({ email: 'coach-saved-email' })) },
  };
  const cstripe = connectStripe();
  const connect: ConnectService = Reflect.construct(ConnectService, [connectPrisma, cstripe]);
  const age = () => {
    for (const s of db.settlements) s.updated_at = new Date(Date.now() - 120_000);
  };
  return { db, stripe, svc, transfers, connect, cstripe, purchase, age, newAccountReady };
}

async function heldThenReconnected(w: ReturnType<typeof settlementWorld>) {
  // #1318: the disconnected seller's payout is held.
  const held = await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_seam' });
  expect(held).toMatchObject({ status: 'awaiting_fee', reason: HELD });
  expect(w.stripe.createTransfer).not.toHaveBeenCalled();
  // #1319: "Connect Stripe again" moves the row to a new, not-ready account.
  const link = await w.connect.createOnboardingLink(COACH, { createIfMissing: true });
  expect(link.url).toContain(NEW);
  expect(w.db.accounts[0]).toMatchObject({
    stripe_account_id: NEW,
    deauthorized_at: null,
    charges_enabled: false,
    payouts_enabled: false,
  });
  // The next 15-minute sweep.
  w.age();
  return w.svc.runSettlementSweep(new Date());
}

describe('S1: a held payout after the coach reconnects with a new account', () => {
  it('is today: the next sweep settles the held row and sends the payout to the new account, which Stripe refuses; after 6 attempts (about 29 hours) it ends failed and needs a person', async () => {
    const w = settlementWorld();
    const swept = await heldThenReconnected(w);

    expect(swept.settled).toBe(1);
    expect(w.db.settlements[0]).toMatchObject({ status: 'settled', coach_net_cents: 4_630 });
    expect(w.stripe.createTransfer).toHaveBeenCalledTimes(1);
    expect(w.stripe.createTransfer.mock.calls[0][0]).toMatchObject({
      destination: NEW,
      amount: 4_630,
    });
    expect(w.stripe.netTo(NEW)).toBe(0);
    expect(w.db.transfers).toHaveLength(1);
    expect(w.db.transfers[0]).toMatchObject({
      status: 'pending',
      destination_stripe_account_id: NEW,
      attempts: 1,
    });
    expect(String(w.db.transfers[0].last_error)).toContain('SFEE_TRANSFER_ACCOUNT_RESTRICTED');

    // The coach has not finished Stripe: every retry is refused until the
    // last one, which ends the transfer failed.
    const first = new Date(w.db.transfers[0].last_attempt_at as Date).getTime();
    let guard = 0;
    while (w.db.transfers[0].status === 'pending' && guard < 10) {
      guard += 1;
      const at = new Date(w.db.transfers[0].next_attempt_at as Date);
      w.transfers.clock = () => at;
      await w.transfers.attempt(String(w.db.transfers[0].id));
    }
    const last = new Date(w.db.transfers[0].last_attempt_at as Date).getTime();
    expect(w.db.transfers[0]).toMatchObject({ status: 'failed', attempts: 6 });
    expect(Math.round((last - first) / 60_000)).toBe(5 + 15 + 60 + 240 + 1440);
    expect(w.stripe.netTo(NEW)).toBe(0);
    expect(w.stripe.netTo(OLD)).toBe(0);
  });

  it('wanted (#1318 fix): while the new account cannot take payouts, the sweep keeps the payout held and sends nothing; once it can, the next sweep pays it', async () => {
    const w = settlementWorld();
    const swept = await heldThenReconnected(w);

    expect(swept.settled).toBe(0);
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    expect(w.db.settlements[0]).toMatchObject({ status: 'awaiting_fee' });
    expect(w.db.transfers).toEqual([]);

    // Stripe turns the new account on and the mirror reads it.
    w.newAccountReady.value = true;
    Object.assign(w.db.accounts[0], {
      charges_enabled: true,
      payouts_enabled: true,
      details_submitted: true,
    });
    w.age();
    const later = await w.svc.runSettlementSweep(new Date());
    expect(later.settled).toBe(1);
    expect(w.stripe.netTo(NEW)).toBe(4_630);
    expect(w.stripe.netTo(OLD)).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// S2: a plan #1318 has not ended yet when the coach reconnects
// ---------------------------------------------------------------------------

/** The dunning fake plus ClientPurchase.coach -> User and User.connect_account -> ConnectAccount. */
class SeamFakePrisma extends FakePrisma {
  private static readonly REL: Record<
    string,
    Record<string, { model: FakeModelName; local: string; foreign: string }>
  > = {
    clientPurchase: { coach: { model: 'user', local: 'coach_user_id', foreign: 'id' } },
    user: { connect_account: { model: 'connectAccount', local: 'id', foreign: 'coach_user_id' } },
  };

  override matches(model: string, row: Row, where: Row | undefined): boolean {
    const rels = SeamFakePrisma.REL[model];
    if (!where || !rels) return super.matches(model, row, where);
    const rest: Row = {};
    for (const [key, cond] of Object.entries(where)) {
      const rel = rels[key];
      if (!rel || cond === undefined) {
        rest[key] = cond;
        continue;
      }
      const related = this.store[rel.model].find((r) => r[rel.foreign] === row[rel.local]);
      const c = cond as Row | null;
      const inner = c !== null && 'is' in c ? (c.is as Row | null) : c;
      if (inner === null ? !!related : !related || !this.matches(rel.model, related, inner)) {
        return false;
      }
    }
    return super.matches(model, row, rest);
  }
}

const PERIOD_END = new Date(Math.floor((Date.now() + 20 * 86_400_000) / 1000) * 1000);

function planWorld(plans: number) {
  const fake = new SeamFakePrisma();
  const prisma = fake.client();
  const stripe = new FakeStripeBilling();
  const v1 = new DunningService(prisma, stub(stripe));
  const billing = new ClientBillingService(prisma, stub(stripe), v1, stub({}), undefined);
  fake.seed('user', {
    id: COACH,
    role: 'coach',
    email: 'coach-saved-email',
    deletion_confirmed_at: null,
    deleted_at: null,
  });
  fake.seed('connectAccount', disconnectedAccount());
  const base = Date.UTC(2026, 10, 1);
  for (let i = 0; i < plans; i += 1) {
    const id = `seam-plan-${i}`;
    fake.seed('clientPurchase', {
      id,
      client_user_id: `client-${i}`,
      coach_user_id: COACH,
      package_id: 'pkg-1',
      status: 'active',
      entitlement_active: true,
      billing_type: 'recurring',
      amount_cents: 4_900,
      currency: 'usd',
      stripe_subscription_id: `sub_${id}`,
      stripe_destination_account: OLD,
      current_period_end: PERIOD_END,
      access_expires_at: PERIOD_END,
      cancel_at_period_end: false,
      canceled_at: null,
      moved_away_at: null,
      renewal_off_for_deletion_at: null,
      created_at: new Date(base + i * 60_000),
    });
    stripe.subs.set(`sub_${id}`, {
      id: `sub_${id}`,
      status: 'active',
      customer: 'cus_client',
      current_period_end: Math.floor(PERIOD_END.getTime() / 1000),
      default_payment_method: 'pm_1',
      cancel_at_period_end: false,
      latest_invoice: null,
    });
  }
  const cstripe = connectStripe();
  const connect: ConnectService = Reflect.construct(ConnectService, [prisma, cstripe]);
  const plan = (i: number) => fake.find('clientPurchase', { id: `seam-plan-${i}` }) as Row;
  return { fake, stripe, billing, connect, plan };
}

describe('S2: a plan of a disconnected coach that the 5-minute step has not ended yet', () => {
  it('is today: 101 plans, the first run ends 100, the coach reconnects, and the last plan is never picked again; its subscription still names the old account', async () => {
    const w = planWorld(101);
    expect(await w.billing.endPlansOfDisconnectedCoaches()).toEqual({
      ended: 100,
      ended_now: 0,
      failed: 0,
    });
    expect(w.plan(100).cancel_at_period_end).toBe(false);

    await w.connect.createOnboardingLink(COACH, { createIfMissing: true });
    expect(w.fake.find('connectAccount', { coach_user_id: COACH })).toMatchObject({
      stripe_account_id: NEW,
      deauthorized_at: null,
    });

    expect(await w.billing.endPlansOfDisconnectedCoaches()).toEqual({
      ended: 0,
      ended_now: 0,
      failed: 0,
    });
    expect(w.plan(100)).toMatchObject({
      status: 'active',
      cancel_at_period_end: false,
      stripe_destination_account: OLD,
    });
    expect(w.stripe.subs.get('sub_seam-plan-100')?.cancel_at_period_end).toBe(false);
  });

  it("wanted (#1318 fix): a plan whose subscription names an account that is no longer the coach's is still ended after the reconnect", async () => {
    const w = planWorld(1);
    // The coach reconnects before the 5-minute step's next run.
    await w.connect.createOnboardingLink(COACH, { createIfMissing: true });

    const out = await w.billing.endPlansOfDisconnectedCoaches();

    expect(out.ended + out.ended_now).toBe(1);
    expect(w.plan(0).cancel_at_period_end).toBe(true);
  });
});
