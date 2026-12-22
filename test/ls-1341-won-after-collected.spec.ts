// LS review of #1341, round 1 (finding C1). A dispute takes weeks to decide, and the coach sells in
// the meantime, so the debt the dispute made is already collected when the bank decides for the
// coach. The win then pays the coach back more than the sale's own share: the share, plus what was
// collected. The ledger slice cannot hold more than its own amount (setLegPosition), and the
// collected recovery keeps its full amount, so the net counts money as owed that was paid back.
//
// The real settlement service moves the money over in-memory rows and the real Money service reads
// it. The payment service is a double; nothing leaves this process.
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { CoachMoneyService } from '../src/coach-money/coach-money.service';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { moneyReadPrisma } from './support/money-read-double';
import { StatefulPrisma } from './support/stateful-prisma';
import {
  FakeStripe,
  asPrisma,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';

const COACH = 'coach-1';
const ACCOUNT = 'acct_coach';

function world() {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const ledger = new SplitLedgerService(asPrisma(prisma));
  const settle = new ChargeSettlementService(
    asPrisma(prisma),
    stripe,
    new FeePolicyService(asPrisma(prisma)),
    ledger,
    new TransferOrchestratorService(asPrisma(prisma), stripe, ledger),
  );
  db.accounts.push({ coach_user_id: COACH, stripe_account_id: ACCOUNT });
  const store = new StatefulPrisma();
  const users: Row[] = [];
  const packages: Row[] = [];
  Object.assign(store.state, {
    clientPurchase: db.purchases,
    splitLedgerEntry: db.ledger,
    splitLedgerReversal: [],
    chargeRefund: db.refunds,
    chargeDispute: [],
    chargeSettlement: db.settlements,
    user: users,
    coachPackage: packages,
    payeeRecovery: db.recoveries,
  });
  const money: CoachMoneyService = Reflect.construct(CoachMoneyService, [moneyReadPrisma(store)]);
  const purchase = (id: string) => db.purchases.find((p) => p.id === id) as ClientPurchase;
  return {
    stripe,
    async sell(id: string, amount: number, fee: number) {
      users.push({ id: `client-${id}`, name: `Client ${id}`, coach_id: COACH });
      packages.push({ id: `pkg-${id}`, name: `Package ${id}` });
      db.purchases.push({
        id,
        coach_user_id: COACH,
        client_user_id: `client-${id}`,
        package_id: `pkg-${id}`,
        amount_cents: amount,
        currency: 'usd',
        billing_type: 'one_time',
        status: 'paid',
        entitlement_active: true,
        source: null,
        stripe_payment_intent_id: null,
        stripe_subscription_id: null,
        created_at: new Date(),
      });
      stripe.charges.set(`ch_${id}`, makeCharge({ id: `ch_${id}`, amount, fee }));
      await settle.settleCharge({ purchase: purchase(id), charge_id: `ch_${id}` });
    },
    async dispute(id: string, withdrawn: number, fee: number) {
      await settle.applyAdjustments({
        purchase: purchase(id),
        charge_id: `ch_${id}`,
        dispute: { withdrawn_cents: withdrawn, fee_cents: fee },
      });
    },
    /** What the coach's own account really received, less what is still owed. */
    kept: () =>
      stripe.netTo(ACCOUNT) -
      db.recoveries
        .filter((r) => r.status === 'open')
        .reduce((n, r) => n + Number(r.amount_cents) - Number(r.collected_cents), 0),
    async net() {
      const now = Date.now();
      const window = { from: new Date(now - 86_400_000), to: new Date(now + 86_400_000) };
      return (await money.getSummary(COACH, window, null)).totals.net_cents;
    },
    charge: async (id: string) => (await money.getChargeBreakdown(COACH, id)).breakdown,
  };
}

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

describe('LS #1341: a dispute won after its debt was collected from a later sale', () => {
  it('the control: before the bank decides, the net is what the coach kept', async () => {
    const w = world();
    await w.sell('a', 10_000, 320);
    await w.dispute('a', 10_000, 1_500);
    await w.sell('b', 4_900, 172);
    expect(w.kept()).toBe(4_630 - 2_020);
    expect(await w.net()).toBe(w.kept());
  });

  it('won, the 15.00 fee kept: 79.80 + 46.30 = 126.10', async () => {
    const w = world();
    await w.sell('a', 10_000, 320);
    await w.dispute('a', 10_000, 1_500);
    await w.sell('b', 4_900, 172);
    await w.dispute('a', 0, 1_500);
    expect(w.kept()).toBe(7_980 + 4_630);
    expect(await w.net()).toBe(w.kept());
  });

  it('won, the fee returned too: 94.80 + 46.30 = 141.10, as if there had been no dispute', async () => {
    const w = world();
    await w.sell('a', 10_000, 320);
    await w.dispute('a', 10_000, 1_500);
    await w.sell('b', 4_900, 172);
    await w.dispute('a', 0, 0);
    expect(w.kept()).toBe(9_480 + 4_630);
    expect(await w.net()).toBe(w.kept());
    expect(await w.charge('a')).toMatchObject({ net_cents: 9_480, owed_back_cents: 0 });
  });

  it('the pull-back was refused, 46.30 was collected, then the dispute was won', async () => {
    const w = world();
    await w.sell('a', 10_000, 320);
    w.stripe.failReversals = true;
    await w.dispute('a', 10_000, 1_500);
    w.stripe.failReversals = false;
    await w.sell('b', 4_900, 172);
    await w.dispute('a', 0, 1_500);
    expect(w.kept()).toBe(7_980 + 4_630);
    expect(await w.net()).toBe(w.kept());
  });
});
