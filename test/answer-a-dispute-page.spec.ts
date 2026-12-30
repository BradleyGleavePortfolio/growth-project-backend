// The page the TGP owner follows when a client's bank disputes a payment, docs/runbooks/answer-a-dispute.md.
// Accepting a dispute cannot be undone and gives the client the money, so a payment that was already refunded must never
// be led to "accept". The first two cases show with the real services that the state happens and what it costs. The rest
// read the page: the checks stand in the order a person does them, and each case is led to the right step.
import { readFileSync } from 'fs';
import { join } from 'path';
import type { ClientPurchase } from '@prisma/client';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import {
  FakeStripe,
  asPrisma,
  makeCharge,
  makeSettlementPrisma,
  type Row,
} from './utils/settlement-fakes';

const PAGE = 'docs/runbooks/answer-a-dispute.md';
const read = (file: string) => readFileSync(join(__dirname, '..', file), 'utf8');
const stub = <T>(v: unknown): T => v as T;
type Held = { holdForRefund(c: unknown): Promise<void> };
type Where = Record<string, unknown>;

describe('a dispute on a payment that was already refunded', () => {
  it('held for refund, refunded, then disputed: the server allows it and still asks the coach for proof', async () => {
    const row: Row = {
      id: 'gc-1',
      status: 'paid',
      stripe_payment_intent_id: 'pi_held',
      stripe_subscription_id: null,
      refunded_at: null,
      disputed_at: null,
      package: { coach_id: 'coach-1', name: 'Strength 12' },
    };
    const updateMany = async (a: { where: Where; data: Row }) => {
      const fits = Object.entries(a.where).every(([k, v]) => {
        if (v && typeof v === 'object' && 'in' in v)
          return stub<{ in: unknown[] }>(v).in.includes(row[k]);
        if (v && typeof v === 'object' && 'not' in v)
          return stub<{ not: unknown }>(v).not !== row[k];
        return row[k] === v;
      });
      if (fits) Object.assign(row, a.data);
      return { count: fits ? 1 : 0 };
    };
    const db: Row = {
      guestCheckout: { updateMany, findUnique: async () => row },
      clientPurchase: { updateMany: async () => ({ count: 0 }) },
    };
    db.$transaction = async (fn: (tx: unknown) => unknown) => fn(db);
    const said: string[] = [];
    const guest = Object.assign(Object.create(GuestCheckoutService.prototype), {
      prisma: db,
      notifications: { createNotification: async (n: { body: string }) => void said.push(n.body) },
      logger: { error: () => undefined, warn: () => undefined, log: () => undefined },
    });

    await stub<Held>(guest).holdForRefund(row);
    await stub<GuestCheckoutService>(guest).handleChargeRefunded('pi_held', 4_900, 4_900);
    expect(row.status).toBe('refunded');
    await stub<GuestCheckoutService>(guest).handleDisputeOpened('pi_held', 'fraudulent');

    expect(said).toHaveLength(3);
    expect(said[0]).toContain('nothing was delivered. The payment needs a refund.');
    expect(said[1]).toBe('Refund processed: $49.00 returned to client.');
    expect(said[2]).toContain('Email proof of your coaching');
    expect(row.status).toBe('disputed'); // our own record no longer reads "refunded"
  });

  it('a $49 sale refunded and then lost at the bank: the client has $98, and it is held from the coach', async () => {
    const { prisma, db } = makeSettlementPrisma();
    const stripe = new FakeStripe();
    const ledger = new SplitLedgerService(asPrisma(prisma));
    const transfers = new TransferOrchestratorService(asPrisma(prisma), stripe, ledger);
    const fees = new FeePolicyService(asPrisma(prisma));
    const svc = new ChargeSettlementService(asPrisma(prisma), stripe, fees, ledger, transfers);
    db.accounts.push({ coach_user_id: 'coach-1', stripe_account_id: 'acct_coach' });
    const purchase = stub<ClientPurchase>({
      id: 'cp-1',
      coach_user_id: 'coach-1',
      client_user_id: 'client-1',
      package_id: 'pkg-1',
      amount_cents: 4_900,
      currency: 'usd',
      billing_type: 'one_time',
      status: 'paid',
      source: null,
      stripe_payment_intent_id: 'pi_1',
      stripe_subscription_id: null,
      created_at: new Date('2026-12-01T12:00:00Z'),
    });
    db.purchases.push(stub<Row>(purchase));
    stripe.charges.set('ch_1', makeCharge({ id: 'ch_1', amount: 4_900, fee: 172 }));
    await svc.settleCharge({ purchase, charge_id: 'ch_1' });
    await svc.applyAdjustments({ purchase, charge_id: 'ch_1', refunded_cents: 4_900 });
    const owed = () =>
      db.recoveries
        .filter((r) => r.status === 'open')
        .reduce((sum, r) => sum + Number(r.amount_cents), 0);
    expect(owed()).toBe(270); // after the refund alone: the card fee and TGP's 2%
    await svc.applyAdjustments({
      purchase,
      charge_id: 'ch_1',
      refunded_cents: 4_900,
      dispute: { withdrawn_cents: 4_900, fee_cents: 1_500 },
      notice_event: 'dispute_lost',
    });
    expect(owed()).toBe(6_670); // the same $49 once more, and the $15 dispute fee
  });

  it('the page says to look for a refund before it says to accept', () => {
    const paragraphs = read(PAGE).split(/\n\s*\n/);
    const accept = paragraphs.findIndex((p) =>
      /accept the dispute|\*\*Accept dispute\*\*/i.test(p),
    );
    expect(accept).toBeGreaterThan(0);
    expect(paragraphs.slice(0, accept + 1).join('\n')).toMatch(
      /already[^.]{0,30}(refund|given back|gone back)|refund[^.]{0,40}already/i,
    );
  });
});

describe('the page leads each case to the right step', () => {
  const page = () => read(PAGE).replace(/\s+/g, ' ');

  it('the clock, the refund, the coach, the proof, the answer, afterwards: in that order', () => {
    const order = [
      'the exact date and time the answer is due',
      'look for an earlier refund',
      "on behalf of the coach's connected account",
      'Ask for:',
      '**Respond to dispute**',
      'Afterwards',
    ].map((words) => page().indexOf(words));
    expect(order).not.toContain(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it.each([
    [
      'all or part refunded: not accepted, answered with the refund',
      /All or part of it was already refunded:\*\* do not accept\.[^*]*the date and the amount of the refund as the proof/,
    ],
    [
      'accept is only for a payment with no refund',
      /\*\*Accept dispute\*\* only when the client should have the money back and nothing was refunded/,
    ],
    [
      'never became a plan: how to tell, and only then accept',
      /never became a plan[^.]*\.[^*]*See all charges[^*]*"Refund needed"[^*]*not refunded[^*]*\*\*A dispute:\*\* accept it/,
    ],
    [
      'an inquiry: not accepted, refunded in full',
      /\*\*An inquiry:\*\* do not accept it\. Refund the payment in full/,
    ],
    [
      'less than two days left: write at once, answer without waiting',
      /Less than two days left:\*\*[^*]*write to the coach at once[^*]*before the time runs out/,
    ],
    [
      'a web sale: name and email first, then amount, date and coach',
      /web pay page:\*\*[^*]*buyer's name and email\. Match those first, then the amount, the date and the coach/,
    ],
    [
      'proof is asked at the address on the account',
      /the coach's email is on it\. Write to that address, not to whoever sent the proof/,
    ],
    [
      'a plan that repeats: by name, the amount and deadline under Needs attention',
      /plan that repeats:\*\* match by the client's name\.[^*]*Money, Needs attention/,
    ],
    [
      'both ways to answer name what they cost',
      /manual answer[^.]*fee[^.]*\. Smart Disputes[^.]*percentage[^.]*if you win/,
    ],
    [
      "a coach's own purchase: not for this page, not accepted for want of a plan",
      /No connected account on the payment:\*\*[^*]*coach's own purchase from TGP[^*]*not for it[^*]*no reason to accept/,
    ],
    [
      'inquiries: the ready Workflow is published before the first live sale',
      /Before the first live sale[^#]*Workflow[^#]*disputes\/how-disputes-work#inquiries[^#]*publish it/,
    ],
    [
      'a share that comes back: where to look, never by hand',
      /Never reverse or send the coach's share by hand\..*"TGP coach payout reinstated after dispute"/,
    ],
  ])('%s', (_case, words) => {
    expect(page()).toMatch(words);
  });

  it.each([
    [
      'TGP coach payout reinstated after dispute',
      'src/connect/fees/transfer-orchestrator.service.ts',
    ],
    ['Refund needed', 'src/storefront/guest-checkout.service.ts'],
    ['Deleted user', 'src/account-deletion/account-deletion.service.ts'],
  ])('the words "%s" are the words the server sends', (words, file) => {
    expect(page()).toContain(`"${words}"`);
    expect(read(file)).toContain(words);
  });

  it('the live switch links to it, and promises no access back on a plan that repeats', () => {
    const setup = read('docs/stripe-setup.md');
    const live = setup.slice(
      setup.indexOf('#### The live switch'),
      setup.indexOf('1. Do not start'),
    );
    expect(live).toContain('(runbooks/answer-a-dispute.md#before-the-first-live-sale)');
    expect(read(PAGE)).toMatch(/^## Before the first live sale$/m);
    const closed = /- `charge\.dispute\.closed`:[^`]*/.exec(setup)?.[0].replace(/\s+/g, ' ');
    expect(closed).toMatch(/plan that repeats[^.]*only the coach's restart/);
    expect(closed).not.toContain('a won dispute restores access');
  });
});

describe('the page keeps every answer whole, because the bank takes only one', () => {
  const text = () => read(PAGE).replace(/\s+/g, ' ');
  /** One numbered section of the page, from its heading to the next one. */
  const section = (n: number) => {
    const page = read(PAGE);
    const start = page.indexOf(`\n## ${n}. `);
    const next = page.indexOf('\n## ', start + 1);
    return page.slice(start, next < 0 ? undefined : next).replace(/\s+/g, ' ');
  };

  it('a payment refunded in part: the reader still gets to the coach and the proof', () => {
    expect(section(2)).toMatch(/\bpart\b/);
    expect(section(2)).toMatch(/section(s 3 and)? 4|proof from the coach|the coach's proof/i);
  });

  it.each<[string, () => string, RegExp]>([
    [
      'only all of it refunded goes straight to the answer; after a part, one answer holds the refund and the proof',
      () => section(2),
      /All of it: go to section 5\. - Only a part: go on\. The refund proves only that part\.[^-]*coach's proof[^-]*one answer/,
    ],
    [
      "the client's other payments are looked at, and a client who paid twice is sent to the money alerts page",
      () => section(2),
      /Search Stripe for the client's email\..*the client's other payments too\..*Paid twice for one package.*\(money-alerts\.md#a-client-paid-twice\)/,
    ],
    [
      'a refund in progress counts as a refund',
      () => section(2),
      /look for an earlier refund\. One in progress counts too\./,
    ],
    [
      'paid twice, one refunded, being refunded or lost before: nothing more goes back',
      () => section(2),
      /one payment goes back, never both: - One was refunded, is being refunded or lost a dispute: do not accept, do not refund\./,
    ],
    [
      'paid twice, both disputed: one is accepted, never both, and the other one is answered',
      () => section(2),
      /Both are disputed: accept one, never both\. Go on, and answer the other\./,
    ],
    [
      'paid twice and none of these: accepted, or an inquiry refunded',
      () => section(2),
      /None of these: the client is right\. Accept the dispute, or refund an inquiry in full in the Dashboard/,
    ],
    [
      'no alert: a second sale or the next month of a plan is not taken for paid twice',
      () => section(2),
      /a second sale or the next month of a plan: ask the coach/,
    ],
    [
      'the coach is written to once the client is known, in section 3',
      () => section(3),
      /Find the client:.*Write to the coach now\. Name the client, the amount and the day/,
    ],
    [
      'never became a plan: the amount and the day decide too, not only the name',
      () => section(3),
      /never became a plan.*Disputed, no row fits this payment, by name or by amount and day\. The name can differ:.*A plan that repeats shows the day it was bought/,
    ],
    [
      'accepted on a plan that repeats and never started: its subscription is canceled with no refund',
      () => section(3),
      /accept it\..*\*\*It repeats:\*\*[^*]*cancel its subscription in Stripe too, at once and with no refund/,
    ],
    [
      'an inquiry is refunded in the Dashboard, where the plan never started and at the accept button',
      () => `${section(3)}${section(5)}`,
      /Refund the payment in full in the Dashboard.*For an inquiry, refund the payment in full in the Dashboard instead/,
    ],
    [
      'a win, or an inquiry closed in our favor, gives access back on a one-time sale by itself',
      () => section(6),
      /A win, or an inquiry closed in our favor, gives it back on a one-time sale\. A plan that repeats needs the coach's restart/,
    ],
    [
      'an inquiry on a payment made twice: refunded in full, and the bank is told',
      () => section(2),
      /or refund an inquiry in full in the Dashboard and say so in your answer/,
    ],
    [
      'while TGP waits for the coach, the coach does not press Refund on the other payment',
      () => section(2),
      /ask the coach in section 3 before you accept, and not to press Refund/,
    ],
    [
      'the other payment went back already: that is proof, and the answer still has to go out',
      () => section(2),
      /do not accept, do not refund\. Go on\. It is proof too\./,
    ],
    [
      'the subscription is canceled only after the payment was accepted or refunded',
      () => section(3),
      /\*\*It repeats:\*\* once you accept or refund, cancel its subscription/,
    ],
    [
      'all or a part of it: counted against what the bank asks for',
      () => section(2),
      /Count against what the bank asks for, which can be more than this payment: - All of it: go to section 5/,
    ],
    [
      'the answer holds the proof and any refund',
      () => section(5),
      /add the proof \(section 4\) and any refund/,
    ],
    [
      'an answer to an inquiry does not answer the dispute after it',
      () => section(5),
      /A dispute after it needs a new answer\./,
    ],
    [
      'accept is not for a payment whose twin was refunded',
      () => section(5),
      /nothing was refunded, not even a second payment for the same package\./,
    ],
    [
      "a coach's own purchase: the bank still gets an answer in time",
      () => section(7),
      /Ask engineering what was delivered, then do section 5 in time\./,
    ],
    [
      'the email about a win: one line leads to its page',
      () => section(6),
      /\*\*Won:\*\*[^*]*emails you[^*]*Only when the email says "Still owed" does a person pay: see [^*]*\(money-alerts\.md#a-dispute-was-won\)/,
    ],
    [
      'the email about a win can come days after it',
      () => section(6),
      /\*\*Won:\*\* [^*]*releases the hold, and emails you, up to four days later\./,
    ],
    [
      'dispute prevention waits until its events are proven in test mode',
      () => text(),
      /Do not sign up for Stripe's dispute prevention before engineering has proven its "prevented" events in test mode\./,
    ],
    [
      'lost after a part was refunded: the reader looks at what the bank gave back',
      () => section(6),
      /\*\*Lost:\*\*[^*]*If a part was refunded before, Stripe can still give that part back/,
    ],
    [
      'control, already on the page: a refund that failed or was canceled does not count',
      () => section(2),
      /No refund, or one that failed or was canceled:\*\* go on\./,
    ],
    [
      'control, already on the page: not sure and no time to ask means answer, not accept',
      () => text(),
      /accept it\. Not sure, and no time to ask\? Do not accept\. Answer\./,
    ],
    [
      'control, already on the page: at the accept button an inquiry is refunded in full instead',
      () => section(5),
      /\*\*Accept dispute\*\* only when.*For an inquiry, refund the payment in full/,
    ],
  ])('%s', (_case, where, words) => {
    expect(where()).toMatch(words);
  });

  it('the check for a payment that never became a plan stands before the wait of a day, also when time is short', () => {
    const check = text().indexOf('never became a plan,**');
    expect(check).toBeGreaterThan(text().indexOf('## 3. '));
    expect(check).toBeLessThan(text().indexOf('## 4. '));
    expect(check).toBeLessThan(text().indexOf('nothing has arrived after a day'));
    expect(text()).toMatch(/Less than two days left:\*\*[^*]*Do sections 2 and 3 now/);
  });

  it('the heading it links to exists, and the alert has the words the server sends', () => {
    expect(text()).toContain('"one-time package paid twice"');
    expect(read('src/checkout/close-other-attempts.ts')).toContain("'one-time package paid twice'");
    expect(read('docs/runbooks/money-alerts.md')).toMatch(/^## A client paid twice$/m);
  });

  it('it stays short, and names nothing from the code', () => {
    expect(read(PAGE).trimEnd().split('\n').length).toBeLessThanOrEqual(108);
    expect(read(PAGE)).not.toMatch(/`|src\/|settlement record/);
  });
});
