// "A client paid twice" in docs/runbooks/money-alerts.md, followed to the letter.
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
  one: 'Give back one payment, never both. One person does all the steps, and nobody else refunds.',
  find: 'Open both payments in the Stripe Dashboard, as above.',
  keepId: '`purchase_id`: the payment to keep.',
  backId: '`paid_twice_id`: the payment to give back.',
  stop: 'Stop if either of the two is already refunded in full, has a refund in progress, or has a dispute.',
  isBack:
    '**Refunded in full:** press nothing more, unless it was refunded for another alert (step 3, last line).',
  wait: 'Press nothing more, and look again until it has arrived.',
  failed: 'If it failed, it does not count: start again at step 1.',
  toTheEnd: '**A dispute or an inquiry:** go to the end of this part.',
  bothBack:
    '**Both refunded or in progress, or access off with no dispute:** tell engineering at once',
  buttons: 'Stop if fewer than two payments of this package have a Refund button.',
  nothing: 'have a Refund button.** Press nothing and ask engineering.',
  headCoach: 'On a team, only the head coach can press Refund.',
  look: 'Ask that coach, or on a team the head coach, to look and not to press Refund.',
  again: 'Look at both payments again just before you press. Then refund one in full:',
  rest: 'refund the rest of that same one',
  either: '**One alert, and both cost the same: either one may go back.**',
  press: 'press **Refund** beside one of the two.',
  keepsIn: 'That is about this purchase only: the other one keeps the client in.',
  amounts:
    '**They cost different amounts, or it is not your client:** refund `paid_twice_id` in the Dashboard.',
  anyAlert: 'More than one alert for this client and package, whatever `purchase_id` they carry:',
  oneEach: 'one refund for each alert: one payment always stays.',
  each: 'give back exactly each `paid_twice_id`',
  otherAlert: 'A refund made for the other alert is no reason to stop.',
  lastCheck: 'Check both again, in the Dashboard too.',
  reads:
    'The kept one reads "Paid once. Nothing more is charged." and the other one "Refunded in full, so access to this plan has ended."',
  stillMoving: 'While it says "refund in progress", go by step 1.',
  alarm: 'Both went back, and neither one for another alert? Tell engineering at once.',
  hidden:
    "The client's **Payments** page does not show a dispute; the coach's Money page and Needs attention do.",
  first: 'One goes back, never both. Take the first line that fits:',
  question: 'An inquiry counts too: that is a question from the bank, before any money is taken.',
  won: '**You already won the dispute:** it is over and does not count. No other reason to stop in step 1? Go on with step 2.',
  whenRefunded: '**Either one was refunded, or its refund is in progress:** do not accept it',
  answer: 'do not accept it and refund nothing',
  proof: 'That refund is part of your proof.',
  bank: '[Answer the bank](answer-a-dispute.md#5-answer-the-bank)',
  coachProof: "once, with the coach's proof too (section 4 there).",
  stillOff: 'until the bank agrees. Still off then',
  access:
    'Access can be off until the bank agrees. Still off then, or the bank did not agree? Tell engineering.',
  onlyOne:
    '**Both have one, or one was lost before:** accept only one of them, ever, and answer the other one.',
  lost: 'A lost one counts as accepted: nothing more goes back.',
  inquiries: 'Of two inquiries, refund only one.',
  sameAccess: 'While the bank looks at the other one, access is off, as in the line above.',
  bothLost: 'Both lost? Tell engineering at once.',
  whenInquiry:
    '**An inquiry, no refund of either one, not even in progress, and no dispute on the other one:** in the Dashboard',
  inquiry: 'refund that payment in full, and nothing else',
  tellBank: 'Say so in your answer to the bank. Access still off? Tell engineering.',
  whenDispute:
    '**A dispute, no refund of either one, not even in progress, and no dispute on the other one:** open',
  accept: 'choose **Accept dispute**',
  notOther: 'It cannot be undone. Do not refund the other one.',
  accepted: 'Do not refund the other one. Access still off? Tell engineering.',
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

  // Stripe: refunds and disputes as its Dashboard shows them, and the events the server gets.
  const refunds = new Map<string, Row[]>();
  const disputes = new Map<string, Row>();
  const tell = (type: string, object: Row) =>
    handler.handle(
      stub({ id: `evt_${type}_${object.id}_${object.status}`, type, data: { object } }),
    );
  const sum = (rows: Row[], of: (r: Row) => number) => rows.reduce((n, r) => n + of(r), 0);
  const refundsOf = (id: string, status: string) =>
    (refunds.get(id) ?? []).filter((r) => r.status === status);
  /** What arrived, and whether some is still on its way. */
  const back = (id: string) => sum(refundsOf(id, 'succeeded'), (r) => r.amount);
  const moving = (id: string) => refundsOf(id, 'pending').length > 0;
  const refunded = (id: string, amount: number, status: string) => {
    const mine = refunds.get(id) ?? [];
    const refund = { id: `re_${id}_${mine.length}`, charge: `ch_${id}`, amount, status };
    refunds.set(id, [refund, ...mine]);
    stripe.refundsByCharge.set(`ch_${id}`, stub(refunds.get(id)));
    stripe.charges.get(`ch_${id}`)!.amount_refunded =
      back(id) + (status === 'pending' ? amount : 0);
    return refund;
  };
  let nextRefund = 'succeeded';
  Object.assign(stripe, {
    createRefund: async ({ charge_id, amount }: Row) =>
      refunded(charge_id.slice('ch_'.length), amount, nextRefund),
  });
  /** A refund on its way arrives, or fails: Stripe holds one for up to 45 days. */
  const refundEnds = (id: string, status = 'succeeded') => {
    const refund = refundsOf(id, 'pending')[0];
    refund.status = status;
    stripe.charges.get(`ch_${id}`)!.amount_refunded = back(id);
    return tell('charge.refund.updated', { ...refund });
  };
  /** A refund that had arrived comes back: rare for a card, and up to 30 days later. */
  const comesBack = async (id: string) => {
    const refund = refundsOf(id, 'succeeded')[0];
    refund.status = 'failed';
    stripe.charges.get(`ch_${id}`)!.amount_refunded = back(id);
    await tell('charge.refund.updated', { ...refund });
  };
  const inDashboard = async (id: string) => {
    refunded(id, PRICE - back(id), 'succeeded');
    const charge = { id: `ch_${id}`, amount: PRICE, amount_refunded: back(id) };
    await tell('charge.refunded', { ...charge, refunds: { data: refunds.get(id) } });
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
  const is = (id: string, ...statuses: string[]) => statuses.includes(disputes.get(id)?.status);
  const asks = (id: string) => is(id, 'warning_needs_response', 'warning_closed');
  const open = (id: string) => is(id, 'warning_needs_response', 'needs_response');
  /** Our answer reaches the bank, and the bank agrees or not. A decided dispute takes no answer. */
  const answer = async (id: string, agrees = true) => {
    if (!open(id)) return;
    if (asks(id)) await dispute('closed', id, 'warning_closed', []);
    else if (!agrees)
      await accept(id); // the money stays with the client, as after an accept
    else await dispute('closed', id, 'won', [taken, { amount: PRICE, fee: 0 }]);
  };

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
    const byBank = (d: Row) => -sum(d.balance_transactions, (t) => t.amount);
    return {
      client_got_back:
        [...refunds.keys()].reduce((n, id) => n + back(id), 0) +
        sum([...disputes.values()], byBank),
      access: await access(),
      coach_holds: stripe.netTo('acct_coach'),
      held_from_next_sale: sum(db.recoveries, (r) => r.amount_cents - r.collected_cents),
    };
  };
  return {
    ...{ charged, back, moving, refundEnds, comesBack, inDashboard },
    ...{ chargeback, inquiry, accept, answer },
    ...{ is, asks, open, disputes, plans, buttons, inApp, access, outcome },
  };
}
type World = Awaited<ReturnType<typeof paid>>;

/** What the page says to stop for: each part counts only when the sentence has it. */
const STOP = /Stop if either of the two[^.]*\./.exec(PART)?.[0] ?? '';

type Alert = [keep: string, twice: string];
interface Reading {
  alerts?: Alert[];
  /** What someone else does between the first look and the press. */
  meanwhile?: () => Promise<void>;
  /** How a refund on its way ends. */
  ends?: 'succeeded' | 'failed';
  /** What the bank says to our answer. */
  agrees?: boolean;
  /** What this reader already gave back for an earlier alert. */
  before?: string[];
}

/**
 * One alert at a time, as the page says. `told`: the page sent the reader to engineering. `pressed`:
 * the payments this reader refunded or accepted a dispute on.
 */
async function follow(w: World, reading: Reading = {}) {
  const { alerts = [['keep', 'twice']], meanwhile, ends = 'succeeded', agrees = true } = reading;
  /** What this reader refunded: for the next alert that is no reason to stop. */
  const forAnAlert = new Set<string>(reading.before);
  const pressed: string[] = [];
  let told = false;
  /** "Tell engineering", when the page says so there. */
  const engineering = (rule: keyof typeof RULES) => {
    told ||= says(rule);
  };
  const gone = (id: string) => w.back(id) >= PRICE || w.is(id, 'lost');
  const giveBack = (id: string, how: World['inDashboard'] = w.inDashboard) => {
    forAnAlert.add(id);
    pressed.push(id);
    return how(id);
  };
  const accept = (id: string) => {
    pressed.push(id);
    return w.accept(id);
  };
  const accessOff = async (rule: keyof typeof RULES) => {
    if (!(await w.access())) engineering(rule);
  };

  /** The end of the part: the first line that fits. */
  const theBankAsks = async (two: Alert, disputed: string[]) => {
    const waiting = disputed.filter(w.open);
    const answerAll = async (ids: string[]) => {
      for (const id of ids) await w.answer(id, agrees);
      if (two.every((id) => w.is(id, 'lost'))) engineering('bothLost');
      if (!agrees && ids.length > 0) engineering('access');
      await accessOff('stillOff');
    };
    const proof = two.some((id) => w.back(id) > 0);
    // A refund in progress is no refund yet, unless the page says that it counts.
    if ((proof || (says('whenRefunded') && two.some(w.moving))) && says('answer'))
      return answerAll(waiting);
    const wasLost = two.some((id) => w.is(id, 'lost'));
    if ((disputed.length > 1 || wasLost) && says('onlyOne')) {
      const lost = wasLost && says('lost');
      const taken = lost ? undefined : waiting.find((id) => !w.asks(id));
      // Of two inquiries, one that is still open first.
      const asked = lost || taken || !says('inquiries') ? undefined : (waiting[0] ?? disputed[0]);
      if (taken) await accept(taken);
      if (asked) await giveBack(asked);
      return answerAll(waiting.filter((id) => id !== taken && id !== asked));
    }
    for (const id of disputed.filter((x) => w.asks(x) || w.open(x))) {
      if (w.asks(id) && says('inquiry')) await giveBack(id);
      else await (says('accept') && !w.asks(id) ? accept(id) : w.answer(id, agrees));
      await accessOff(w.asks(id) ? 'tellBank' : 'accepted');
    }
  };

  /** Steps 1 and 2. */
  const look = async (two: Alert): Promise<'go on' | 'stop' | 'again'> => {
    const counts = (id: string) => !(forAnAlert.has(id) && says('otherAlert'));
    const disputed = two.filter((id) => w.disputes.has(id) && !(w.is(id, 'won') && says('won')));
    const moving = two.filter((id) => counts(id) && w.moving(id));
    const full = two.some((id) => counts(id) && w.back(id) >= PRICE);
    const bank = disputed.length > 0 && STOP.includes('has a dispute');
    const wait = moving.length > 0 && STOP.includes('a refund in progress');
    if (two.every((id) => counts(id) && (w.moving(id) || w.back(id) >= PRICE)))
      engineering('bothBack');
    if (bank) await theBankAsks(two, disputed);
    if (wait) {
      for (const id of moving) await w.refundEnds(id, ends);
      if (ends === 'succeeded') await accessOff(bank ? 'stillOff' : 'bothBack');
      return ends === 'failed' && says('wait') && says('failed') ? 'again' : 'stop';
    }
    if (full && !bank) await accessOff('bothBack');
    if (bank || (full && STOP.includes('already refunded in full'))) return 'stop';
    if (!says('buttons') || (await w.buttons()).length >= 2) return 'go on';
    engineering('nothing');
    return 'stop';
  };

  /** Step 3. */
  const press = async (two: Alert) => {
    const part = two.find((id) => w.back(id) > 0 && w.back(id) < PRICE);
    if (part && says('rest')) return giveBack(part, w.inApp);
    if (alerts.length > 1 && says('each')) return giveBack(two[1]);
    const offered = await w.buttons();
    // "Either one may go back": the cases below come both ways round.
    return giveBack(two.find((id) => offered.includes(id) && !w.open(id))!, w.inApp);
  };

  for (const two of alerts) {
    let next = await look(two);
    if (next === 'again') next = await look(two);
    if (next !== 'go on') continue;
    await meanwhile?.();
    if (says('again') && (await look(two)) !== 'go on') continue;
    const others = new Set(forAnAlert);
    await press(two);
    // Step 5. Without the second half of the sentence, a pair refunded for two alerts is an alarm.
    const forAnother = says('alarm') && two.some((id) => others.has(id));
    if (two.every(gone) && !forAnother) told = true;
  }
  return { told, pressed };
}
/** Three payments: which one an alert says to keep depends on when each payment was recorded. */
const THREE: Array<[string, Alert[]]> = [
  [
    'one payment to keep',
    [
      ['keep', 'twice'],
      ['keep', 'third'],
    ],
  ],
  [
    'one payment to keep, the other order',
    [
      ['keep', 'third'],
      ['keep', 'twice'],
    ],
  ],
  [
    'the one to keep is given back for the other alert',
    [
      ['keep', 'third'],
      ['third', 'twice'],
    ],
  ],
  [
    'the same, the other order',
    [
      ['third', 'twice'],
      ['keep', 'third'],
    ],
  ],
];
/** One payment went back, the client is in, and the coach holds the share of one sale. */
const ONE_BACK = {
  client_got_back: PRICE,
  access: true,
  coach_holds: SHARE,
  held_from_next_sale: FEES,
};
const PART_BACK = 3_000;
/** Every state in which the reader can find a payment. */
const STATES = {
  untouched: async () => undefined,
  'partly refunded': (w, id) => w.inApp(id, { amount_cents: PART_BACK }),
  'refund in progress': (w, id) => w.inApp(id, { status: 'pending' }),
  refunded: (w, id) => w.inDashboard(id),
  'refund failed': async (w, id) => {
    await w.inApp(id, { status: 'pending' });
    await w.refundEnds(id, 'failed');
  },
  'refund came back': async (w, id) => {
    await w.inDashboard(id);
    await w.comesBack(id);
  },
  inquiry: (w, id) => w.inquiry(id),
  'inquiry closed': async (w, id) => {
    await w.inquiry(id);
    await w.answer(id);
  },
  'open dispute': (w, id) => w.chargeback(id),
  'dispute won': async (w, id) => {
    await w.chargeback(id);
    await w.answer(id);
  },
  'dispute lost': async (w, id) => {
    await w.chargeback(id);
    await w.accept(id);
  },
} satisfies Record<string, (w: World, id: string) => Promise<unknown>>;
type State = keyof typeof STATES;
const NAMES = Object.keys(STATES) as State[];
const PAIRS = NAMES.flatMap((a, n) => NAMES.slice(n).map((b): [State, State] => [a, b]));
/** What the client ends with, where that is not one payment back. */
const [BOTH, MORE] = [2 * PRICE, PRICE + PART_BACK];
const OTHERWISE: Record<string, number> = {
  // Both were back or on their way before anyone opened the page: it presses nothing more.
  'refund in progress, refund in progress': BOTH,
  'refund in progress, refunded': BOTH,
  'refund in progress, dispute lost': BOTH,
  'refunded, refunded': BOTH,
  'refunded, dispute lost': BOTH,
  'dispute lost, dispute lost': BOTH,
  // A part came back on top of the one payment.
  'partly refunded, partly refunded': MORE,
  'partly refunded, refund in progress': MORE,
  'partly refunded, refunded': MORE,
  'partly refunded, dispute lost': MORE,
  // The bank is told of the part refund, and nothing more goes back.
  'partly refunded, inquiry': PART_BACK,
  'partly refunded, inquiry closed': PART_BACK,
  'partly refunded, open dispute': PART_BACK,
  // A refund that came back left fewer than two buttons: engineering gives one back.
  'untouched, refund came back': 0,
  'partly refunded, refund came back': PART_BACK,
  'refund failed, refund came back': 0,
  'refund came back, refund came back': 0,
  'refund came back, dispute won': 0,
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
      // The client's Payments page shows it like a good payment, only without the button.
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

  it.each([
    ['keep', 'twice', 'chargeback'],
    ['twice', 'keep', 'chargeback'],
    ['keep', 'twice', 'inquiry'],
    ['twice', 'keep', 'inquiry'],
  ] as const)(
    'the refund of %s is still in progress and the bank steps in for %s (%s): it is answered, and one payment goes back',
    async (onItsWay, disputed, bank) => {
      const w = await paid('keep', 'twice');
      await w.inApp(onItsWay, { status: 'pending' });
      await w[bank](disputed);
      await follow(w);
      expect(w.back(onItsWay)).toBe(PRICE);
      expect((await w.outcome()).client_got_back).toBe(PRICE);
    },
  );

  it('the bank took both: one dispute is accepted, ever, and the other one is answered', async () => {
    const w = await paid('keep', 'twice');
    await w.chargeback('keep');
    await w.chargeback('twice');
    await follow(w);
    await follow(w);
    expect(await w.outcome()).toMatchObject({ client_got_back: PRICE, access: true });
  });

  it.each(['keep', 'twice'])(
    'the refund of %s fails after days: the page starts again, and one payment goes back',
    async (id) => {
      const w = await paid('keep', 'twice');
      await w.inApp(id, { status: 'pending' });
      await follow(w, { ends: 'failed' });
      expect(await w.outcome()).toEqual(ONE_BACK);
    },
  );

  // Both ways round; a refund on its way arrives, or fails.
  it.each(PAIRS)(
    'one payment %s, the other one %s: it ends as in the table above, never with both back by the page',
    async (a, b) => {
      const pair = `${a}, ${b}`;
      const ways = pair.includes('in progress')
        ? (['succeeded', 'failed'] as const)
        : ([undefined] as const);
      for (const [keep, twice] of a === b
        ? [[a, b]]
        : [
            [a, b],
            [b, a],
          ]) {
        for (const ends of ways) {
          const w = await paid('keep', 'twice');
          await STATES[keep](w, 'keep');
          await STATES[twice](w, 'twice');
          const { told, pressed } = await follow(w, { ends });
          const { client_got_back, access } = await w.outcome();
          const ended = ends === 'failed' ? pair.replaceAll('in progress', 'failed') : pair;
          const expected = OTHERWISE[ended] ?? PRICE;
          // One press at most, and nobody is left without the plan and without a next step.
          expect({ keep, ends, pressed: pressed.length < 2 }).toEqual({
            keep,
            ends,
            pressed: true,
          });
          expect({ keep, ends, next: access || told }).toEqual({ keep, ends, next: true });
          expect({ keep, ends, client_got_back }).toEqual({
            keep,
            ends,
            client_got_back: expected,
          });
          // After an inquiry that closed, access waits for the server's own fix (INQUIRY-CLOSED-BE).
          // A refund that came back leaves its sale ended: engineering is told (above).
          if (!/inquiry|came back/.test(pair)) expect(access).toBe(expected < BOTH);
        }
      }
    },
  );

  it.each(THREE)(
    'three payments, %s, one of them in any state: never all three back',
    async (_name, alerts) => {
      for (const id of ['keep', 'twice', 'third']) {
        for (const state of NAMES) {
          const w = await paid('keep', 'twice', 'third');
          await STATES[state](w, id);
          await follow(w, { alerts });
          const { client_got_back, access } = await w.outcome();
          // One payment short at worst: the page stops when the one to keep already went back.
          const sums = [PRICE, 2 * PRICE, 2 * PRICE + PART_BACK];
          expect({ id, state, access, in: sums.includes(client_got_back) }).toEqual({
            ...{ id, state, access: true, in: true },
          });
        }
      }
    },
  );

  it('a part of one was given back: the rest of that same one goes back', async () => {
    const w = await paid('keep', 'twice');
    await w.inApp('twice', { amount_cents: 3_000 });
    expect(await w.buttons()).toEqual(['keep', 'twice']);
    await follow(w);
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it('someone else refunds one between the look and the press: nothing more goes back', async () => {
    const w = await paid('keep', 'twice');
    await follow(w, { meanwhile: () => w.inDashboard('twice') });
    expect(await w.outcome()).toEqual(ONE_BACK);
  });

  it.each(THREE)('three payments, %s: two go back and one stays paid', async (_name, alerts) => {
    const w = await paid('keep', 'twice', 'third');
    expect((await follow(w, { alerts })).told).toBe(false); // both of a pair can be back, one for each alert
    expect(w.back('keep')).toBe(0);
    expect(await w.outcome()).toEqual({
      ...ONE_BACK,
      client_got_back: 2 * PRICE,
      held_from_next_sale: 2 * FEES,
    });
  });

  it('the first alert was closed with its payment to keep, then a second alert comes: one more goes back, and one always stays', async () => {
    const w = await paid('keep', 'twice', 'third');
    await w.inApp('keep');
    const { told, pressed } = await follow(w, { alerts: [['keep', 'third']], before: ['keep'] });
    expect({ told, pressed }).toEqual({ told: false, pressed: ['third'] });
    const two = { client_got_back: 2 * PRICE, held_from_next_sale: 2 * FEES };
    expect(await w.outcome()).toEqual({ ...ONE_BACK, ...two });
    expect(says('oneEach')).toBe(true); // the alert that is closed has had its refund
  });

  it.each([
    ['refunded', 'open dispute'],
    ['refund in progress', 'open dispute'],
    ['dispute lost', 'open dispute'],
    ['open dispute', 'open dispute'],
  ] as const)(
    'one payment %s, the other one %s, and the bank does not agree with our answer: engineering is told, and nothing more is pressed',
    async (a, b) => {
      for (const [keep, twice] of [
        [a, b],
        [b, a],
      ]) {
        const w = await paid('keep', 'twice');
        await STATES[keep](w, 'keep');
        await STATES[twice](w, 'twice');
        const { told, pressed } = await follow(w, { agrees: false });
        expect({ told, pressed: pressed.length }).toEqual({ told: true, pressed: a === b ? 1 : 0 });
        expect(await w.outcome()).toMatchObject({ client_got_back: BOTH, access: false });
      }
    },
  );

  it.each(['keep', 'twice'])(
    'the refund of %s came back weeks later and the bank took the other one: that dispute is accepted, access stays off, and engineering is told',
    async (id) => {
      const w = await paid('keep', 'twice');
      await STATES['refund came back'](w, id);
      const other = id === 'keep' ? 'twice' : 'keep';
      await w.chargeback(other);
      expect(await follow(w)).toEqual({ told: true, pressed: [other] });
      expect(await w.outcome()).toMatchObject({ client_got_back: PRICE, access: false });
    },
  );

  it('a web payment that never became a sale: nothing is pressed, and once engineering gives it back the sale stays', async () => {
    const w = await paid('keep');
    w.charged('web');
    expect(await w.buttons()).toEqual(['keep']);
    await follow(w, { alerts: [['keep', 'web']] });
    const untouched = { ...ONE_BACK, client_got_back: 0, held_from_next_sale: 0 };
    expect(await w.outcome()).toEqual(untouched);
    await w.inDashboard('web');
    expect(await w.outcome()).toEqual({ ...untouched, client_got_back: PRICE });
  });

  it('the way to the bank goes to the section of the dispute page that answers it, not to its top', () => {
    expect(says('bank')).toBe(true);
    // The section gets this name with growth-project-backend#1344; from then on its number has to match.
    const page = readFileSync(join(__dirname, '../docs/runbooks/answer-a-dispute.md'), 'utf8');
    const section = /^## (\d+)\. Answer the bank$/m.exec(page);
    if (section) expect(PART).toContain(`answer-a-dispute.md#${section[1]}-answer-the-bank`);
    // The coach's proof has its own section there.
    const proof = /^## (\d+)\. Collect proof from the coach$/m.exec(page)?.[1];
    expect(PART).toContain(`the coach's proof too (section ${proof} there)`);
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
