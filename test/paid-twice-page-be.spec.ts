// FIX-1345-1 - "A client paid twice" in docs/runbooks/money-alerts.md, followed to the letter.
//
// `follow` is a person who does what the page says and nothing more: a rule that is not on the page
// is not kept. The sales, the refunds, the disputes, the coach's list and the client's access are the
// real services over the settlement doubles, so each case ends with what the client got back, whether
// the client is still in, and what the coach holds. No Stripe call.
import { Logger } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { readFileSync } from 'fs';
import { join } from 'path';
import {
  CoachClientPaymentsController,
  CoachSaleRefundController,
} from '../src/checkout/coach-client-payments.controller';
import { CoachClientPaymentsService } from '../src/checkout/coach-client-payments.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { NoActiveSubCoachGuard } from '../src/common/guards/no-active-sub-coach.guard';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import {
  asPrisma,
  FakeStripe,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';
import { stub } from './utils/trial-fakes';

const [COACH, CLIENT, PRICE] = ['coach-1', 'client-1', 10_000];
/** $100 less Stripe's fee ($3.20) and TGP's 2%. */
const [FEES, SHARE, DISPUTE_FEE] = [520, 9_480, 1_500];

/** The part of the page, without its line breaks. */
const PART = readFileSync(join(__dirname, '../docs/runbooks/money-alerts.md'), 'utf8')
  .split('## A client paid twice')[1]
  .split('\n## ')[0]
  .replace(/\s+/g, ' ');
const RULES = {
  stop: 'Stop if either of the two is already refunded in full, has a refund in progress, or has a dispute.',
  buttons: 'Stop if fewer than two payments of this package have a Refund button.',
  again: 'Look at both payments again just before you press.',
  rest: 'refund the rest of that same one',
  either: 'either one may go back',
  each: 'give back exactly each `paid_twice_id` and keep `purchase_id`',
  accept: 'choose **Accept dispute**',
  inquiry: 'refund that payment in full, and nothing else',
  answer: 'do not accept it and refund nothing',
  headCoach: 'On a team, only the head coach can press Refund.',
  hidden: 'The app does not show a dispute',
  lastCheck: 'in the app a payment with a dispute reads like a good one',
};
const says = (rule: keyof typeof RULES) => PART.includes(RULES[rule]);

/** The same client paid for the same package: a sale for each id, all at the same price. */
async function paid(...ids: string[]) {
  const { prisma, db } = makeSettlementPrisma();
  const stripe = new FakeStripe();
  const p = asPrisma(prisma);
  const [fees, ledger] = [new FeePolicyService(p), new SplitLedgerService(p)];
  const transfers = new TransferOrchestratorService(p, stripe, ledger);
  const settlements = new ChargeSettlementService(p, stripe, fees, ledger, transfers);
  const notifications = { createNotification: async () => null };
  const handler: RefundDisputeHandlerService = Reflect.construct(RefundDisputeHandlerService, [
    ...[p, stripe, ledger, transfers, {}, notifications, undefined, undefined, settlements],
  ]);
  db.accounts.push({ coach_user_id: COACH, stripe_account_id: 'acct_coach' });
  const charged = (id: string) =>
    stripe.charges.set(`ch_${id}`, makeCharge({ id: `ch_${id}`, amount: PRICE, fee: 320 }));
  for (const id of ids) {
    const sale: Row = {
      ...{ id, coach_user_id: COACH, client_user_id: CLIENT, package_id: 'pkg' },
      ...{ package: { name: 'Plan' }, amount_cents: PRICE, currency: 'usd', source: null },
      ...{ billing_type: 'one_time', status: 'paid', entitlement_active: true, dunning: null },
      ...{ access_expires_at: null, current_period_end: null, created_at: new Date() },
      ...{ stripe_payment_intent_id: null, stripe_subscription_id: null },
    };
    db.purchases.push(sale);
    charged(id);
    await settlements.settleCharge({ purchase: stub(sale), charge_id: `ch_${id}` });
  }

  // Stripe: a refund and a dispute as its Dashboard shows them, and the events the server gets.
  const refunds = new Map<string, Row>();
  const disputes = new Map<string, Row>();
  const tell = (type: string, object: Row) =>
    handler.handle(
      stub({ id: `evt_${type}_${object.id}_${object.status}`, type, data: { object } }),
    );
  const refunded = (id: string, amount: number, status: string) => {
    const charge = stripe.charges.get(`ch_${id}`)!;
    charge.amount_refunded = (charge.amount_refunded ?? 0) + amount;
    const refund = { id: `re_${id}_${charge.amount_refunded}`, amount, status };
    refunds.set(id, { ...refund, full: charge.amount_refunded >= PRICE });
    return refund;
  };
  let nextRefund = 'succeeded';
  Object.assign(stripe, {
    createRefund: async ({ charge_id, amount }: Row) =>
      refunded(charge_id.slice('ch_'.length), amount, nextRefund),
  });
  const refundArrives = (id: string) => {
    const refund = refunds.get(id)!;
    refund.status = 'succeeded';
    const charge = { id: `ch_${id}`, amount: PRICE, amount_refunded: refund.amount };
    return tell('charge.refunded', { ...charge, refunds: { data: [refund] } });
  };
  const inDashboard = async (id: string) => {
    refunded(id, PRICE, 'succeeded');
    await refundArrives(id);
  };
  const dispute = async (type: string, id: string, status: string, moved: Row[]) => {
    const balance_transactions = moved.map((m, n) => ({ id: `txn_${id}_${n}`, ...m }));
    const object = { id: `dp_${id}`, charge: `ch_${id}`, amount: PRICE, currency: 'usd', status };
    disputes.set(id, { ...object, balance_transactions });
    stripe.disputes.set(object.id, stub({ ...object, balance_transactions }));
    await tell(`charge.dispute.${type}`, { ...object, balance_transactions });
  };
  const taken = { amount: -PRICE, fee: DISPUTE_FEE };
  const chargeback = (id: string) => dispute('created', id, 'needs_response', [taken]);
  const inquiry = (id: string) => dispute('created', id, 'warning_needs_response', []);
  const accept = (id: string) => dispute('closed', id, 'lost', [taken]);
  /** Our answer reaches the bank, and the bank agrees. */
  const answer = (id: string) =>
    disputes.get(id)!.status.startsWith('warning_')
      ? dispute('closed', id, 'warning_closed', [])
      : dispute('closed', id, 'won', [taken, { amount: PRICE, fee: 0 }]);

  // The app: the coach's list of this client's payments, and its Refund button.
  const list = async ({ where }: { where: Row }) =>
    db.purchases
      .filter((r) => r.client_user_id === where.client_user_id && (!where.id || r.id === where.id))
      .map((r) => ({
        ...r,
        settlements: db.settlements.filter((s) => s.purchase_id === r.id),
        refunds: db.refunds.filter((x) => x.purchase_id === r.id),
      }));
  const app: CoachClientPaymentsService = Reflect.construct(CoachClientPaymentsService, [
    { clientPurchase: { findMany: list }, user: { findMany: async () => [] } },
    ...[stripe, handler, {}, { resolveHeadCoachId: async () => null }, { write: async () => null }],
  ]);
  const coach = stub<Parameters<typeof app.list>[0]>({ id: COACH, role: 'coach' });
  const plans = async () => (await app.list(coach, CLIENT)).plans;
  const buttons = async () =>
    (await plans()).filter((x) => x.actions.refund).map((x) => x.purchase_id);
  const inApp = async (id: string, { status = 'succeeded', amount_cents }: Row = {}) => {
    nextRefund = status;
    const body = { idempotency_key: `${id}-${amount_cents}`, charge_id: `ch_${id}`, amount_cents };
    await app.refund(coach, CLIENT, id, body);
  };

  const guard = new ClientEntitlementGuard(p, stub({ getAllAndOverride: () => false }));
  const request = { getRequest: () => ({ user: { id: CLIENT, role: 'student' } }) };
  const none = () => undefined;
  const context = { getHandler: none, getClass: none, switchToHttp: () => request };
  const access = () => guard.canActivate(stub(context)).catch(() => false);
  const outcome = async () => {
    const sum = (rows: Row[], of: (r: Row) => number) => rows.reduce((n, r) => n + of(r), 0);
    const byBank = (d: Row) => -sum(d.balance_transactions, (t) => t.amount);
    return {
      client_got_back:
        sum([...stripe.charges.values()], (c) => c.amount_refunded ?? 0) +
        sum([...disputes.values()], byBank),
      access: await access(),
      coach_holds: stripe.netTo('acct_coach'),
      held_from_next_sale: sum(db.recoveries, (r) => r.amount_cents - r.collected_cents),
    };
  };
  return {
    ...{ charged, refunds, disputes, refundArrives, inDashboard, chargeback, inquiry, accept },
    ...{ answer, plans, buttons, inApp, access, outcome },
  };
}
type World = Awaited<ReturnType<typeof paid>>;

/** What the page says to stop for: each part counts only when the sentence has it. */
const STOP = /Stop if either of the two[^.]*\./.exec(PART)?.[0] ?? '';

/**
 * One alert at a time, as the page says. `meanwhile` is what someone else does between the first
 * look and the press.
 */
async function follow(w: World, alerts = ['twice'], meanwhile = async () => {}) {
  for (const twice of alerts) {
    const two = ['keep', twice];
    const answerOrAccept = async (id: string) => {
      const refunded = two.some((x) => w.refunds.has(x));
      const asks = w.disputes.get(id)!.status.startsWith('warning_');
      if (refunded && says('answer')) await w.answer(id);
      else if (asks && says('inquiry')) await w.inDashboard(id);
      else await (says('accept') && !asks ? w.accept(id) : w.answer(id));
    };
    const stop = async (): Promise<boolean> => {
      const disputed = two.find((id) => w.disputes.has(id));
      if (disputed && STOP.includes('has a dispute')) {
        await answerOrAccept(disputed);
        return true;
      }
      const back = two.map((id) => w.refunds.get(id)).find((r) => r?.full);
      if (back?.status === 'succeeded' && STOP.includes('already refunded in full')) return true;
      if (back?.status === 'pending' && STOP.includes('a refund in progress')) return true;
      return says('buttons') && (await w.buttons()).length < 2;
    };
    if (await stop()) continue;
    await meanwhile();
    if (says('again') && (await stop())) continue;
    const part = two.find((id) => w.refunds.has(id));
    if (part && says('rest')) {
      await w.inApp(part);
      continue;
    }
    if (alerts.length > 1 && says('each')) {
      await w.inDashboard(twice);
      continue;
    }
    // "Either one may go back": the worst choice the app offers, never the disputed one.
    const offered = await w.buttons();
    await w.inApp(offered.find((id) => two.includes(id) && !w.disputes.has(id))!);
  }
}
/** One payment went back, the client is in, and the coach holds the share of one sale. */
const ONE_BACK = {
  client_got_back: PRICE,
  access: true,
  coach_holds: SHARE,
  held_from_next_sale: FEES,
};
const BY_THE_BANK = { ...ONE_BACK, held_from_next_sale: FEES + DISPUTE_FEE };

beforeEach(() => {
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});
afterEach(() => jest.restoreAllMocks());

describe('a client paid twice: the page, followed to the letter', () => {
  it('neither payment was touched: one goes back', async () => {
    const w = await paid('keep', 'twice');
    expect(await w.buttons()).toEqual(['keep', 'twice']);
    await follow(w);
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it.each(['keep', 'twice'])(
    'both cost the same and only %s goes back: the page allows either, and both end the same',
    async (id) => {
      const w = await paid('keep', 'twice');
      await w.inApp(id);
      expect(await w.outcome()).toEqual(ONE_BACK);
      expect(says('either')).toBe(true);
    },
  );

  it.each(['keep', 'twice'])('%s is already refunded: nothing more goes back', async (id) => {
    const w = await paid('keep', 'twice');
    await w.inDashboard(id);
    await follow(w);
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it.each(['keep', 'twice'])(
    'the refund of %s is still in progress: nothing more goes back',
    async (id) => {
      const w = await paid('keep', 'twice');
      await w.inApp(id, { status: 'pending' });
      expect(await w.buttons()).toHaveLength(1);
      await follow(w);
      await w.refundArrives(id);
      expect(await w.outcome()).toEqual(ONE_BACK);
    },
  );

  it.each(['keep', 'twice'])(
    'the bank already took %s back: that dispute is accepted and the other one stays paid',
    async (id) => {
      const w = await paid('keep', 'twice');
      await w.chargeback(id);
      expect(await w.buttons()).toHaveLength(1); // beside the payment that has to stay
      await follow(w);
      expect(await w.outcome()).toEqual(BY_THE_BANK);
      // The app shows a dispute like a good payment, only without the button.
      const shown = (await w.plans()).find((x) => x.purchase_id === id)!;
      expect(shown).toMatchObject({ billing: 'one_time', actions: { refund: false } });
      expect(shown.status).not.toBe('refunded');
      expect(says('hidden')).toBe(true);
    },
  );

  it.each(['keep', 'twice'])(
    'the bank only asks about %s: that one is refunded and the other one stays paid',
    async (id) => {
      const w = await paid('keep', 'twice');
      await w.inquiry(id);
      expect(await w.buttons()).toHaveLength(2); // no money moved, so the app cannot tell
      await follow(w);
      expect(await w.outcome()).toEqual(ONE_BACK);
    },
  );

  it.each([
    ['keep', 'twice'],
    ['twice', 'keep'],
  ])(
    '%s was refunded and the bank took %s: the dispute is answered, and access is back once it is won',
    async (gone, disputed) => {
      const w = await paid('keep', 'twice');
      await w.inApp(gone);
      await w.chargeback(disputed);
      expect(await w.access()).toBe(false);
      await follow(w);
      // The share that comes back with the win pays what was held.
      const held = BY_THE_BANK.held_from_next_sale;
      const share = { coach_holds: SHARE - held, held_from_next_sale: 0 };
      expect(await w.outcome()).toEqual({ ...ONE_BACK, ...share });
    },
  );

  it('one was refunded and the bank then took the same one: the dispute is answered, and the other stays paid', async () => {
    const w = await paid('keep', 'twice');
    await w.inDashboard('twice');
    await w.chargeback('twice');
    await follow(w);
    expect(await w.outcome()).toEqual(BY_THE_BANK);
  });

  it('a part of one was given back: the rest of that same one goes back', async () => {
    const w = await paid('keep', 'twice');
    await w.inApp('twice', { amount_cents: 3_000 });
    expect(await w.buttons()).toEqual(['keep', 'twice']);
    await follow(w);
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it('someone else refunds one between the look and the press: nothing more goes back', async () => {
    const w = await paid('keep', 'twice');
    await follow(w, ['twice'], () => w.inDashboard('twice'));
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it.each([[['twice', 'third']], [['third', 'twice']]])(
    'three payments and two alerts, in the order %j: two go back and one stays paid',
    async (alerts) => {
      const w = await paid('keep', 'twice', 'third');
      await follow(w, alerts);
      expect(await w.outcome()).toEqual({
        ...ONE_BACK,
        client_got_back: 2 * PRICE,
        held_from_next_sale: 2 * FEES,
      });
    },
  );

  it('a web payment that never became a sale: nothing is pressed, and once engineering gives it back the sale stays', async () => {
    const w = await paid('keep');
    w.charged('web');
    expect(await w.buttons()).toEqual(['keep']);
    await follow(w, ['web']);
    const untouched = { ...ONE_BACK, client_got_back: 0, held_from_next_sale: 0 };
    expect(await w.outcome()).toEqual(untouched);
    await w.inDashboard('web');
    expect(await w.outcome()).toEqual({ ...untouched, client_got_back: PRICE });
  });

  it.each(Object.entries(RULES))('the page keeps the %s rule: %s', (_name, words) => {
    expect(PART).toContain(words);
  });

  it('a coach under a head coach is refused on both refund routes, as the page says', () => {
    for (const routes of [CoachClientPaymentsController, CoachSaleRefundController]) {
      expect(Reflect.getMetadata(GUARDS_METADATA, routes)).toContain(NoActiveSubCoachGuard);
    }
    expect(says('headCoach')).toBe(true);
  });
});
