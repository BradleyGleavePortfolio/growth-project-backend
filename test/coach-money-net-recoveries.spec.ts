// COACH-NET-BE: "Net to you" counts what a refund or a dispute cost the coach.
//
// A PayeeRecovery is what a reversal could not take back: TGP's 2%, every Stripe fee, and any
// share Stripe refused to reverse. It is held from the coach's next sales. The Money summary, its
// comparison, one charge's breakdown and the tax export left it out; the earnings summary did not.
//
// The money below is moved by the real settlement service over in-memory rows, then read by the
// real Money service. A 100.00 sale: Stripe 3.20, TGP 2.00, coach 94.80. A 49.00 sale: 1.72, 0.98,
// 46.30. The payment service is always a double; nothing leaves this process.
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import { CoachPaymentOpsController } from '../src/checkout/payment-ops.controller';
import {
  CoachMoneyService,
  MONEY_EXPORT_MAX_ROWS,
  type MoneyTotals,
} from '../src/coach-money/coach-money.service';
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
const HEAD = 'head-1';
const day = (d: string) => new Date(`2026-${d}T12:00:00.000Z`);
const month = (m: number) => ({
  from: new Date(Date.UTC(2026, m - 1, 1)),
  to: new Date(Date.UTC(2026, m, 1)),
});
const OCT = month(10);
const NOV = month(11);
const DEC = month(12);
const ALL = { from: OCT.from, to: DEC.to };
type Window = typeof OCT;

const FEES: Record<number, number> = { 10_000: 320, 4_900: 172 };

/** Only the clock is faked, so every row is dated when the case says it happened. */
beforeEach(() => {
  jest.useFakeTimers({
    now: day('10-01'),
    doNotFake: [
      'hrtime',
      'nextTick',
      'performance',
      'queueMicrotask',
      'setImmediate',
      'clearImmediate',
      'setInterval',
      'clearInterval',
      'setTimeout',
      'clearTimeout',
    ],
  });
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

function world(opts: { team?: boolean; withoutRecoveries?: boolean } = {}) {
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
  db.accounts.push({ coach_user_id: COACH, stripe_account_id: 'acct_coach' });
  if (opts.team) {
    db.accounts.push({ coach_user_id: HEAD, stripe_account_id: 'acct_head' });
    db.assignments.push({
      sub_coach_id: COACH,
      head_coach_id: HEAD,
      archived_at: null,
      created_at: new Date('2026-01-01T00:00:00Z'),
    });
  }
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
    ...(opts.withoutRecoveries ? {} : { payeeRecovery: db.recoveries }),
  });
  const money: CoachMoneyService = Reflect.construct(CoachMoneyService, [moneyReadPrisma(store)]);

  const chargeRow = (id: string, refunded = 0, currency = 'usd') => {
    const amount = db.purchases.find((p) => p.id === id)!.amount_cents as number;
    stripe.charges.set(
      `ch_${id}`,
      makeCharge({
        id: `ch_${id}`,
        amount,
        fee: FEES[amount],
        currency,
        amount_refunded: refunded,
      }),
    );
  };
  const purchase = (id: string) => db.purchases.find((p) => p.id === id) as ClientPurchase;

  return {
    db,
    users,
    money,
    async sell(id: string, amount: number, when: string, currency = 'usd') {
      jest.setSystemTime(day(when));
      users.push({ id: `client-${id}`, name: `Client ${id}`, coach_id: COACH });
      packages.push({ id: `pkg-${id}`, name: `Package ${id}` });
      db.purchases.push({
        id,
        coach_user_id: COACH,
        client_user_id: `client-${id}`,
        package_id: `pkg-${id}`,
        amount_cents: amount,
        currency,
        billing_type: 'one_time',
        status: 'paid',
        entitlement_active: true,
        source: null,
        stripe_payment_intent_id: null,
        stripe_subscription_id: null,
        created_at: day(when),
      });
      chargeRow(id, 0, currency);
      await settle.settleCharge({ purchase: purchase(id), charge_id: `ch_${id}` });
    },
    async refund(id: string, cents: number, when: string, currency = 'usd') {
      jest.setSystemTime(day(when));
      db.refunds.push({
        id: `refund-${id}`,
        purchase_id: id,
        stripe_charge_id: `ch_${id}`,
        amount_cents: cents,
        status: 'succeeded',
        posted_at: day(when),
        created_at: day(when),
      });
      chargeRow(id, cents, currency);
      await settle.applyAdjustments({
        purchase: purchase(id),
        charge_id: `ch_${id}`,
        refunded_cents: cents,
      });
    },
    async dispute(id: string, withdrawn: number, fee: number, when: string) {
      jest.setSystemTime(day(when));
      await settle.applyAdjustments({
        purchase: purchase(id),
        charge_id: `ch_${id}`,
        dispute: { withdrawn_cents: withdrawn, fee_cents: fee },
      });
    },
    /** Stripe refuses to pull a paid-out transfer back: the whole share becomes a debt. */
    refuseReversals() {
      stripe.failReversals = true;
    },
    totals: async (window: Window = ALL, who = COACH, currency = 'usd') =>
      (await money.getSummary(who, window, null, day('12-31'), currency)).totals,
    held: async (who = COACH) =>
      (await money.getSummary(who, ALL, null, day('12-31'), 'usd')).held_from_next_sale_cents,
    async earnings(who = COACH) {
      const controller: CoachPaymentOpsController = Reflect.construct(CoachPaymentOpsController, [
        prisma,
      ]);
      const req = { user: { id: who } } as Parameters<CoachPaymentOpsController['earnings']>[0];
      return (await controller.earnings(req, {})).summary;
    },
    async csv(window: Window = ALL, who = COACH, currency: string | null = 'usd') {
      const [head, ...lines] = (await money.exportCsv(who, window, currency)).trim().split('\r\n');
      const keys = head.split(',');
      return lines.map((l) => Object.fromEntries(l.split(',').map((v, i) => [keys[i], v])));
    },
  };
}

const owedBack = (t: object): number => Number(Reflect.get(t, 'owed_back_cents') ?? 0);
/** The Money screen's rows, in the order the screen adds them. */
const rowsAddUpTo = (t: MoneyTotals) =>
  t.gross_cents -
  t.processing_cents -
  t.platform_fee_cents -
  t.head_coach_split_cents -
  t.refunded_cents +
  t.head_coach_income_cents -
  owedBack(t);
const cents = (decimal: string) => Math.round(Number(decimal) * 100);
const netColumn = (rows: Array<Record<string, string>>) =>
  rows.reduce((n, r) => n + cents(r.net_to_you), 0);

/** Every surface at once: the summary, its own rows, the earnings summary and the tax export. */
async function expectNet(w: ReturnType<typeof world>, net: number, owed: number, who = COACH) {
  const t = await w.totals(ALL, who);
  expect(t).toMatchObject({ net_cents: net, owed_back_cents: owed });
  expect(rowsAddUpTo(t)).toBe(net);
  expect((await w.earnings(who)).net_cents).toBe(net);
  expect(netColumn(await w.csv(ALL, who))).toBe(net);
}

describe('COACH-NET-BE: the Money summary net', () => {
  it('no refund: 100.00 - 3.20 - 2.00 = 94.80, nothing owed back', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await expectNet(w, 9_480, 0);
    expect(await w.held()).toBe(0);
  });

  it('full refund, fees still open: 100.00 - 3.20 - 2.00 - 94.80 - 5.20 = -5.20', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    expect(w.db.recoveries).toMatchObject([{ amount_cents: 520, status: 'open' }]);
    await expectNet(w, -520, 520);
    expect(await w.held()).toBe(520);
  });

  it('the same debt after a later sale collected it: 149.00 in, net 46.30 - 5.20 = 41.10', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    await w.sell('b', 4_900, '10-20');
    expect(w.db.recoveries).toMatchObject([
      { amount_cents: 520, collected_cents: 520, status: 'collected' },
    ]);
    // The coach was paid 46.30 - 5.20; nothing is held any more and the net still says why.
    await expectNet(w, 4_110, 520);
    expect(await w.held()).toBe(0);
  });

  it('the net is the same before and after the debt is collected', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    await w.sell('b', 4_900, '10-20');
    const after = await w.totals();
    Object.assign(w.db.recoveries[0], { status: 'open', collected_cents: 0 });
    expect(await w.totals()).toEqual(after);
    expect(after.net_cents).toBe(4_110);
    expect(await w.held()).toBe(520);
  });

  it('half collected: a 100.00 debt with 46.30 taken counts once, 100.00, never 153.70', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    w.refuseReversals();
    await w.refund('a', 10_000, '10-10');
    await w.sell('b', 4_900, '10-20');
    expect(w.db.recoveries).toMatchObject([
      { amount_cents: 10_000, collected_cents: 4_630, status: 'open' },
    ]);
    // 94.80 + 46.30 - 100.00 = 41.10; still held from the next sale: 100.00 - 46.30 = 53.70.
    await expectNet(w, 4_110, 10_000);
    expect(await w.held()).toBe(5_370);
  });

  it('a lost dispute with a 15.00 fee: 0 kept, 3.20 + 2.00 + 15.00 = 20.20 owed', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.dispute('a', 10_000, 1_500, '10-10');
    await expectNet(w, -2_020, 2_020);
  });

  it('a won dispute releases the debt: 94.80 less the kept 15.00 fee = 79.80, owed back 0', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.dispute('a', 10_000, 1_500, '10-10');
    await w.dispute('a', 0, 1_500, '10-25');
    expect(w.db.recoveries).toMatchObject([{ amount_cents: 0, status: 'released' }]);
    await expectNet(w, 7_980, 0);
  });

  it('a dispute won back in part: the row holds 10.20 of 20.20, and only that counts', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.dispute('a', 10_000, 1_500, '10-10');
    // 10.00 comes back: it goes to the debt first (20.20 - 10.00).
    await w.dispute('a', 9_000, 1_500, '10-25');
    expect(w.db.recoveries).toMatchObject([{ amount_cents: 1_020, status: 'open' }]);
    await expectNet(w, -1_020, 1_020);
  });

  it('two currencies: a usd debt never lowers the eur net, and the other way round', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.sell('e', 4_900, '10-06', 'eur');
    await w.refund('a', 10_000, '10-10');
    expect(await w.totals(ALL, COACH, 'usd')).toMatchObject({
      net_cents: -520,
      owed_back_cents: 520,
    });
    expect(await w.totals(ALL, COACH, 'eur')).toMatchObject({
      net_cents: 4_630,
      owed_back_cents: 0,
    });
    expect((await w.csv(ALL, COACH, 'eur')).map((r) => r.type)).toEqual(['sale']);
    const both = await w.csv(ALL, COACH, null);
    expect(both.filter((r) => r.type === 'owed_back').map((r) => r.currency)).toEqual(['USD']);
  });

  it("a head coach's own debt on a sub-coach's sale is the head coach's, not the sub-coach's", async () => {
    const w = world({ team: true });
    await w.sell('a', 10_000, '10-05');
    const share = w.db.ledger.find((e) => e.kind === 'head_coach_split')!.amount_cents as number;
    expect(share).toBe(500);
    w.refuseReversals();
    await w.refund('a', 10_000, '10-10');
    // Head coach: 5.00 of team income, all of it owed back. Sub-coach: 89.80 less 89.80 and 5.20.
    await expectNet(w, 0, 500, HEAD);
    await expectNet(w, -520, 9_500);
    const [team] = (await w.csv(ALL, HEAD)).filter((r) => r.type === 'owed_back');
    // The sub-coach's client is never named to the head coach.
    expect(team).toMatchObject({ client: '', charge_id: 'a', net_to_you: '-5.00' });
  });

  it('a debt with no sale in its window puts that window below 0, dated when it was made', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.dispute('a', 10_000, 1_500, '11-10');
    const oct = await w.totals(OCT);
    const nov = await w.totals(NOV);
    expect(oct).toMatchObject({ net_cents: 9_480, owed_back_cents: 0 });
    expect(nov).toMatchObject({
      gross_cents: 0,
      net_cents: -9_480 - 2_020,
      owed_back_cents: 2_020,
    });
    expect([rowsAddUpTo(oct), rowsAddUpTo(nov)]).toEqual([oct.net_cents, nov.net_cents]);
    expect(netColumn(await w.csv(NOV))).toBe(nov.net_cents);
  });

  it('the comparison window subtracts its own debts, and the change follows', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    await w.sell('b', 4_900, '11-05');
    const out = await w.money.getSummary(COACH, NOV, OCT, day('12-31'));
    expect(out.compare_totals).toMatchObject({ net_cents: -520, owed_back_cents: 520 });
    expect(out.totals).toMatchObject({ net_cents: 4_630, owed_back_cents: 0 });
    expect(out.change_cents).toBe(5_150);
  });

  it('an empty account: every number 0, owed back 0', async () => {
    const w = world();
    await expectNet(w, 0, 0);
  });

  it('a server without the recoveries table: the net as today and no number to show', async () => {
    const w = world({ withoutRecoveries: true });
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    expect(await w.totals()).toMatchObject({ net_cents: 0, owed_back_cents: null });
    expect(await w.held()).toBeNull();
    expect((await w.csv()).map((r) => r.type)).toEqual(['sale', 'refund']);
    expect((await w.money.getChargeBreakdown(COACH, 'a')).breakdown).toMatchObject({
      net_cents: 0,
      owed_back_cents: null,
    });
  });
});

describe('COACH-NET-BE: one charge and the tax export', () => {
  it("one charge's rows add up: its own debt, not another charge's", async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    await w.sell('b', 4_900, '10-20');
    const a = (await w.money.getChargeBreakdown(COACH, 'a')).breakdown;
    expect(a).toMatchObject({ refunded_cents: 9_480, owed_back_cents: 520, net_cents: -520 });
    expect(
      10_000 -
        a.processing_cents -
        a.platform_fee_cents -
        a.head_coach_split_cents -
        a.refunded_cents -
        owedBack(a),
    ).toBe(a.net_cents);
    // The sale that paid the debt off still earned its full 46.30.
    expect((await w.money.getChargeBreakdown(COACH, 'b')).breakdown).toMatchObject({
      owed_back_cents: 0,
      net_cents: 4_630,
    });
  });

  it("a sub-coach's charge never shows the head coach's debt", async () => {
    const w = world({ team: true });
    await w.sell('a', 10_000, '10-05');
    w.refuseReversals();
    await w.refund('a', 10_000, '10-10');
    expect((await w.money.getChargeBreakdown(COACH, 'a')).breakdown).toMatchObject({
      head_coach_split_cents: 500,
      owed_back_cents: 9_500,
      net_cents: -520,
    });
  });

  it('one export row per debt: dated, named, no client amounts, net_to_you below 0', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    const rows = await w.csv();
    expect(rows.map((r) => [r.type, r.net_to_you])).toEqual([
      ['sale', '94.80'],
      ['refund', '-94.80'],
      ['owed_back', '-5.20'],
    ]);
    expect(rows[2]).toMatchObject({
      charge_id: 'a',
      stripe_charge_id: 'ch_a',
      client: 'Client a',
      package: 'Package a',
      currency: 'USD',
      client_paid: '',
      client_refunded: '',
      processing_fee: '0.00',
      tgp_fee: '0.00',
      head_coach_share: '0.00',
    });
    expect(rows[2].date_utc.slice(0, 10)).toBe('2026-10-10');
  });

  it('more debts than one file holds: the same too-large answer as for ledger rows', async () => {
    const w = world();
    for (let i = 0; i <= MONEY_EXPORT_MAX_ROWS; i += 1) {
      w.db.recoveries.push({
        id: `pr-${i}`,
        settlement_id: 'cs-none',
        payee_user_id: COACH,
        amount_cents: 1,
        collected_cents: 0,
        currency: 'usd',
        status: 'open',
        created_at: day('10-10'),
      });
    }
    w.db.settlements.push({ id: 'cs-none', purchase_id: 'none', stripe_charge_id: 'ch_none' });
    await expect(w.csv()).rejects.toMatchObject({
      response: { code: 'MONEY_EXPORT_TOO_LARGE' },
    });
  });

  it('a client who moved away: the debt keeps its amount and name, not the package', async () => {
    const w = world();
    await w.sell('a', 10_000, '10-05');
    await w.refund('a', 10_000, '10-10');
    w.users[0].coach_id = 'coach-2';
    const rows = await w.csv();
    expect(rows.map((r) => [r.type, r.client, r.package])).toEqual([
      ['sale', 'Client a', ''],
      ['refund', 'Client a', ''],
      ['owed_back', 'Client a', ''],
    ]);
  });
});

describe('COACH-NET-BE: the 12-22 test mode run', () => {
  // The run's totals are on record: eight charges, 217.94 paid = coach 204.92 + TGP 4.30 + Stripe
  // 8.72; the Money net read 142.03, the coach's real money was 111.94, 30.09 apart. The record
  // has no per-charge split, so these eight are made to add up to exactly those totals.
  const SALES: Array<[gross: number, stripeFee: number, tgp: number, takenBack: number]> = [
    [1_999, 88, 39, 1_872],
    [1_999, 88, 39, 0],
    [1_999, 88, 39, 0],
    [1_999, 88, 39, 0],
    [1_999, 88, 39, 0],
    [1_999, 88, 39, 0],
    [4_900, 172, 98, 4_417],
    [4_900, 172, 98, 0],
  ];
  const DEBTS = [127, 1_627, 1_255];

  it('eight charges, 204.92 in transfers: net 111.94, not 142.03, on both screens', async () => {
    const w = world();
    const at = day('12-22');
    SALES.forEach(([gross, stripeFee, tgp, takenBack], i) => {
      const id = `run-${i}`;
      w.db.purchases.push({
        id,
        coach_user_id: COACH,
        source: null,
        client_user_id: 'c',
        package_id: 'p',
      });
      w.db.settlements.push({
        id: `cs-${i}`,
        purchase_id: id,
        coach_user_id: COACH,
        stripe_charge_id: `ch_${id}`,
      });
      const slice = (
        kind: string,
        amount_cents: number,
        reversed_cents: number,
        payee: string | null,
      ) => ({
        id: `${id}-${kind}`,
        purchase_id: id,
        kind,
        payee_user_id: payee,
        amount_cents,
        reversed_cents,
        currency: 'usd',
        stripe_charge_id: `ch_${id}`,
        status: reversed_cents === amount_cents ? 'reversed' : 'posted',
        posted_at: at,
        reversed_at: reversed_cents > 0 ? at : null,
        created_at: at,
      });
      w.db.ledger.push(
        slice('destination', gross - stripeFee - tgp, takenBack, COACH),
        slice('application_fee', tgp, 0, null),
        slice('stripe_fee', stripeFee, 0, null),
      );
    });
    DEBTS.forEach((amount_cents, i) =>
      w.db.recoveries.push({
        id: `pr-${i}`,
        settlement_id: `cs-${i}`,
        payee_user_id: COACH,
        amount_cents,
        collected_cents: amount_cents,
        currency: 'usd',
        status: 'collected',
        created_at: at,
      }),
    );
    const t = await w.totals();
    expect(t).toMatchObject({
      gross_cents: 21_794,
      platform_fee_cents: 430,
      processing_cents: 872,
    });
    expect(t.gross_cents - t.platform_fee_cents - t.processing_cents).toBe(20_492);
    expect(t.gross_cents - t.platform_fee_cents - t.processing_cents - t.refunded_cents).toBe(
      14_203,
    );
    await expectNet(w, 11_194, 3_009);
    expect(await w.held()).toBe(0);
  });
});
