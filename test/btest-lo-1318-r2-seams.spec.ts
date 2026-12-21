/**
 * btest LO-1318 round 2: the reconnect seams between DEAUTH-MONEY-BE (#1318) and
 * CONNECT-FOLLOWUP-BE (#1319), run on #1318's head merged with #1319's head.
 *
 * "Connect Stripe again" (#1319) makes the disconnected coach a new Express account and moves
 * the ConnectAccount row to it with deauthorized_at cleared, before that account can take
 * transfers or payouts (charges, payouts and details all off).
 *
 * S1: F2 holds a payout only while deauthorized_at is set. After the move the next sweep sends
 *     the held payout to the new account, Stripe refuses it (the account cannot take transfers
 *     yet), and after the transfer's six attempts it ends failed for a person to re-send. The
 *     payout must keep waiting until the seller can be paid, then go out on its own.
 * S2: F1 ends a plan only while the coach's row reads disconnected. A plan whose subscription
 *     still bills on behalf of the old account (ClientPurchase.stripe_destination_account) is no
 *     longer picked after the move: one not ended yet, a renewal draft Stripe will never charge,
 *     or one the client keeps with Keep my plan after the reconnect. Stripe leaves those renewals
 *     as drafts it never charges ("they remain drafts with auto_advance set to false"; "To
 *     continue collecting payment, you must reconnect with the disconnected account"), so the
 *     client keeps access for nothing and the coach is never paid for it.
 */
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { ClientBillingService } from '../src/checkout/client-billing.service';
import { DunningService } from '../src/checkout/dunning.service';
import { DunningEscalationClassifier } from '../src/checkout/dunning-v2/dunning-escalation.classifier';
import { DunningV2Dispatcher } from '../src/checkout/dunning-v2/dunning-v2.dispatcher';
import { DunningV2Renderer } from '../src/checkout/dunning-v2/dunning-v2.renderer';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { DunningV2Telemetry } from '../src/checkout/dunning-v2/dunning-v2.telemetry';
import { ConnectService } from '../src/connect/connect.service';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';
import { FakePrisma, type FakeModelName } from './support/dunning-v2-fake-prisma';
import { FakeStripeBilling } from './support/fake-stripe-billing';
import { FakeStripe, asPrisma, makeCharge, makeSettlementPrisma } from './utils/settlement-fakes';

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stub = (v: unknown): any => v;

const DAY = 86_400_000;
const PERIOD_END = new Date(Math.floor((Date.now() + 20 * DAY) / 1000) * 1000);
const sec = (d: Date) => Math.floor(d.getTime() / 1000);

/** Stripe's answer for a brand-new Express account: nothing on yet. */
function freshExpress(id: string): Row {
  return {
    id,
    object: 'account',
    type: 'express',
    country: 'US',
    default_currency: 'usd',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: false,
    requirements: {
      currently_due: ['external_account'],
      past_due: [],
      eventually_due: [],
      disabled_reason: 'requirements.past_due',
    },
  };
}

/** The same account once the coach finished onboarding and Stripe turned it on. */
function readyAccount(id: string): Row {
  return {
    ...freshExpress(id),
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    requirements: { currently_due: [], past_due: [], eventually_due: [], disabled_reason: null },
  };
}

/** Stripe for "Connect Stripe again": a new Express account, its link, its state on a read. */
function accountStripe(newAccount: string, state: { ready: boolean }) {
  return {
    isConfigured: () => true,
    createExpressAccount: jest.fn(async () => freshExpress(newAccount)),
    createAccountLink: jest.fn(async (args: { account: string }) => ({
      object: 'account_link',
      url: `https://onboarding.example.test/${args.account}`,
      expires_at: 1_900_000_000,
      created: 1_899_999_700,
    })),
    retrieveAccount: jest.fn(async (id: string) =>
      state.ready ? readyAccount(id) : freshExpress(id),
    ),
  };
}

const ENV_KEYS = ['FLY_APP_NAME', 'STRIPE_CONNECT_REFRESH_URL', 'STRIPE_CONNECT_RETURN_URL'];
const savedEnv: Record<string, string | undefined> = {};

beforeEach(() => {
  for (const k of ENV_KEYS) savedEnv[k] = process.env[k];
  delete process.env.STRIPE_CONNECT_REFRESH_URL;
  delete process.env.STRIPE_CONNECT_RETURN_URL;
  process.env.FLY_APP_NAME = 'tgp-btest-lo-1318-r2';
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

// ── S1: the held payout and the new account ──────────────────────────────────

const SELLER = 'coach-1';
const OLD_ACCT = 'acct_seller_old';
const NEW_ACCT = 'acct_seller_new';

function settlementWorld() {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const feePolicy = new FeePolicyService(asPrisma(prisma));
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
  const svc = new ChargeSettlementService(asPrisma(prisma), stripe, feePolicy, ledger, transfers);
  // What markDeauthorized leaves: the row stays, marked, charges and payouts off.
  db.accounts.push({
    id: 'ca-1',
    coach_user_id: SELLER,
    stripe_account_id: OLD_ACCT,
    country: 'US',
    default_currency: 'usd',
    charges_enabled: false,
    payouts_enabled: false,
    details_submitted: true,
    requirements_due: null,
    disabled_reason: null,
    deauthorized_at: new Date(Date.now() - 3_600_000),
  });
  const purchase = {
    id: 'cp-1',
    coach_user_id: SELLER,
    client_user_id: 'client-1',
    package_id: 'pkg-1',
    amount_cents: 4_900,
    currency: 'usd',
    billing_type: 'recurring',
    status: 'active',
    source: null,
    stripe_payment_intent_id: null,
    stripe_subscription_id: 'sub_1',
    stripe_destination_account: OLD_ACCT,
    created_at: new Date('2026-10-01T12:00:00Z'),
  } as Row as ClientPurchase;
  db.purchases.push(purchase as Row);

  const account = { ready: false };
  const connect: ConnectService = Reflect.construct(ConnectService, [
    {
      connectAccount: prisma.connectAccount,
      user: { findUnique: jest.fn(async () => ({ email: null })) },
    },
    accountStripe(NEW_ACCT, account),
  ]);
  // Stripe refuses a transfer to an account that cannot take transfers yet.
  const create = stripe.createTransfer.getMockImplementation();
  stripe.createTransfer.mockImplementation(async (args) => {
    if (args.destination === NEW_ACCT && !account.ready) {
      if (args.beforeSend) args.beforeSend();
      throw new StripeConnectApiError(
        'Your destination account needs to have at least one of the following capabilities enabled: transfers.',
        400,
        'insufficient_capabilities_for_transfer',
        'invalid_request_error',
      );
    }
    return (create as NonNullable<typeof create>)(args);
  });
  const age = () => {
    for (const s of db.settlements) s.updated_at = new Date(Date.now() - 120_000);
  };
  /** One pass of the transfer sweeper over every pending transfer. */
  const retryTransfers = async () => {
    for (const t of db.transfers.filter((x) => x.status === 'pending')) {
      await transfers.attempt(String(t.id));
    }
  };
  return { db, stripe, svc, transfers, purchase, connect, account, age, retryTransfers };
}

describe('S1: a held payout after "Connect Stripe again" (#1319) moved the seller to a new account', () => {
  it('waits while the new account cannot be paid, then pays it the normal split once it can', async () => {
    const w = settlementWorld();
    w.stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
    expect(
      await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_1', invoice_id: 'in_1' }),
    ).toMatchObject({ status: 'awaiting_fee' });

    // The coach taps "Connect Stripe again": a new Express account, nothing on yet.
    await w.connect.createOnboardingLink(SELLER);
    expect(w.db.accounts[0]).toMatchObject({
      stripe_account_id: NEW_ACCT,
      deauthorized_at: null,
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
    });

    // The next 15-minute sweep: the payout must still wait.
    w.age();
    await w.svc.runSettlementSweep(new Date());
    expect(w.stripe.createTransfer).not.toHaveBeenCalled();
    expect(w.db.transfers).toEqual([]);
    expect(w.db.settlements[0]).toMatchObject({ status: 'awaiting_fee' });

    // The coach finishes onboarding and the row reads ready: the next sweep pays.
    w.account.ready = true;
    await w.connect.syncFromStripe(NEW_ACCT);
    w.age();
    expect((await w.svc.runSettlementSweep(new Date())).settled).toBe(1);
    expect(w.stripe.netTo(NEW_ACCT)).toBe(4_630);
    expect(w.stripe.netTo(OLD_ACCT)).toBe(0);
  });

  it('reaches the coach with no person even when onboarding takes longer than the six transfer attempts', async () => {
    const w = settlementWorld();
    w.stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
    await w.svc.settleCharge({ purchase: w.purchase, charge_id: 'ch_1', invoice_id: 'in_1' });
    await w.connect.createOnboardingLink(SELLER);

    // About 29 hours of sweeps while Stripe has not turned the new account on yet.
    for (let i = 0; i < 6; i += 1) {
      w.age();
      await w.svc.runSettlementSweep(new Date());
      await w.retryTransfers();
    }
    expect(w.db.transfers.filter((t) => t.status === 'failed')).toEqual([]);

    // Two days later the account is on; the sweeps that follow must pay the coach.
    w.account.ready = true;
    await w.connect.syncFromStripe(NEW_ACCT);
    for (let i = 0; i < 3; i += 1) {
      w.age();
      await w.svc.runSettlementSweep(new Date());
      await w.retryTransfers();
    }
    expect(w.stripe.netTo(NEW_ACCT)).toBe(4_630);
    expect(w.db.ledger.filter((e) => e.status === 'failed')).toEqual([]);
  });
});

// ── S2: plans that still bill on behalf of the old account ───────────────────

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

/** The fake Stripe plus a renewal left as a draft, finalize (auto_advance=false) and resume. */
class SeamStripe extends FakeStripeBilling {
  addDraft(id: string, subscription: string, amountDue: number): void {
    this.addInvoice({ id, subscription, amount_due: amountDue });
    Object.assign(this.invoices.get(id) as object, { status: 'draft' });
  }

  async finalizeInvoice(invoiceId: string): Promise<{ id?: string; status?: string }> {
    this.calls.push({ op: 'finalizeInvoice', args: invoiceId });
    const inv = this.invoices.get(invoiceId);
    if (!inv || String(inv.status) !== 'draft') {
      throw new StripeConnectApiError(
        'This invoice is already finalized.',
        400,
        null,
        'invalid_request_error',
      );
    }
    inv.status = 'open';
    return { id: inv.id, status: inv.status };
  }

  async resumeSubscription(args: { subscriptionId: string; idempotencyKey: string }) {
    this.calls.push({ op: 'resumeSubscription', key: args.idempotencyKey, args });
    const sub = this.subs.get(args.subscriptionId);
    if (!sub)
      throw new StripeConnectApiError(
        'No such subscription',
        404,
        'resource_missing',
        'invalid_request_error',
      );
    sub.cancel_at_period_end = false;
    return { ...sub };
  }
}

type Ended = { ended: number; ended_now: number; failed: number };

function plansWorld() {
  const fake = new SeamFakePrisma();
  const prisma = fake.client();
  const stripe = new SeamStripe();
  const telemetry = new DunningV2Telemetry();
  const push = jest.fn(async () => true);
  const dispatcher = new DunningV2Dispatcher(
    new DunningEscalationClassifier(),
    new DunningV2Renderer(),
    telemetry,
    stub({ pushToUser: push, pushToCoach: push, createNotification: jest.fn() }),
    stub({ send: jest.fn() }),
    stub({ emit: jest.fn(async () => undefined) }),
  );
  const v2 = new DunningV2Service(prisma, telemetry, dispatcher, stub(stripe));
  const v1 = new DunningService(prisma, stub(stripe));
  const billing = new ClientBillingService(prisma, stub(stripe), v1, v2, undefined);
  fake.seed('user', {
    id: 'coach-1',
    role: 'coach',
    deletion_confirmed_at: null,
    deleted_at: null,
  });
  fake.seed('connectAccount', {
    id: 'ca-1',
    coach_user_id: 'coach-1',
    stripe_account_id: 'acct_c1',
    country: 'US',
    default_currency: 'usd',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    requirements_due: null,
    disabled_reason: null,
    deauthorized_at: null,
  });
  const connect: ConnectService = Reflect.construct(ConnectService, [
    prisma,
    accountStripe('acct_c1_new', { ready: false }),
  ]);
  return { fake, stripe, billing, connect };
}
type PlansWorld = ReturnType<typeof plansWorld>;

/** A paid monthly plan whose subscription bills on behalf of the coach's first account. */
function plan(w: PlansWorld, id: string): void {
  const sub = `sub_${id}`;
  w.fake.seed('clientPurchase', {
    id,
    client_user_id: `client-${id}`,
    coach_user_id: 'coach-1',
    package_id: 'pkg-1',
    status: 'active',
    entitlement_active: true,
    billing_type: 'recurring',
    amount_cents: 4_900,
    currency: 'usd',
    stripe_subscription_id: sub,
    stripe_destination_account: 'acct_c1',
    current_period_end: PERIOD_END,
    access_expires_at: PERIOD_END,
    cancel_at_period_end: false,
    canceled_at: null,
    moved_away_at: null,
    renewal_off_for_deletion_at: null,
    created_at: new Date(Date.UTC(2026, 9, 1)),
  });
  w.stripe.subs.set(sub, {
    id: sub,
    status: 'active',
    customer: 'cus_client',
    current_period_end: sec(PERIOD_END),
    default_payment_method: 'pm_1',
    cancel_at_period_end: false,
    latest_invoice: null,
  });
  w.stripe.addInvoice({
    id: `in_${id}_paid`,
    subscription: sub,
    amount_due: 4_900,
    status: 'paid',
    amount_paid: 4_900,
    amount_remaining: 0,
  });
}

const disconnect = (w: PlansWorld) =>
  Object.assign(w.fake.find('connectAccount', { coach_user_id: 'coach-1' }) as Row, {
    deauthorized_at: new Date(),
  });
const purchase = (w: PlansWorld, id: string) => w.fake.find('clientPurchase', { id }) as Row;
const endDisconnected = (w: PlansWorld): Promise<Ended> =>
  w.billing.endPlansOfDisconnectedCoaches();

/** "Connect Stripe again" (#1319): the row moves to a new account and reads connected. */
async function reconnect(w: PlansWorld): Promise<void> {
  await w.connect.createOnboardingLink('coach-1');
  expect(w.fake.find('connectAccount', { coach_user_id: 'coach-1' })).toMatchObject({
    stripe_account_id: 'acct_c1_new',
    deauthorized_at: null,
  });
}

describe('S2: plans that still bill on behalf of the old account after "Connect Stripe again" (#1319)', () => {
  it('a plan F1 had not ended yet when the coach reconnected: renewal off on the next run', async () => {
    const w = plansWorld();
    plan(w, 'r1');
    disconnect(w);
    await reconnect(w); // within the 5 minutes before F1's next run
    expect(await endDisconnected(w)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.subs.get('sub_r1')?.cancel_at_period_end).toBe(true);
    expect(purchase(w, 'r1')).toMatchObject({ cancel_at_period_end: true, status: 'active' });
  });

  it('a renewal Stripe left as a draft on the old account: the plan ends now', async () => {
    const w = plansWorld();
    plan(w, 'r2');
    disconnect(w);
    await reconnect(w);
    // The period rolled: Stripe drafts the renewal and never charges it (on_behalf_of disconnected).
    w.stripe.addDraft('in_r2_draft', 'sub_r2', 4_900);
    expect(await endDisconnected(w)).toEqual({ ended: 0, ended_now: 1, failed: 0 });
    expect(w.stripe.invoices.get('in_r2_draft')?.status).toBe('void');
    expect(purchase(w, 'r2')).toMatchObject({ status: 'canceled', entitlement_active: false });
  });

  it('Keep my plan after the reconnect: renewal goes off again on the next run, as while disconnected', async () => {
    const w = plansWorld();
    plan(w, 'r3');
    disconnect(w);
    expect(await endDisconnected(w)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    await reconnect(w);
    // The client taps Keep my plan (resumePlan has no account check): Stripe renewal back on.
    await w.stripe.resumeSubscription({ subscriptionId: 'sub_r3', idempotencyKey: 'keep-r3' });
    Object.assign(purchase(w, 'r3'), { cancel_at_period_end: false });
    expect(await endDisconnected(w)).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.subs.get('sub_r3')?.cancel_at_period_end).toBe(true);
  });

  it('control: a plan sold on the new account after the reconnect is left alone', async () => {
    const w = plansWorld();
    disconnect(w);
    await reconnect(w);
    plan(w, 'r4');
    Object.assign(purchase(w, 'r4'), { stripe_destination_account: 'acct_c1_new' });
    expect(await endDisconnected(w)).toEqual({ ended: 0, ended_now: 0, failed: 0 });
    expect(w.stripe.calls).toEqual([]);
  });
});
