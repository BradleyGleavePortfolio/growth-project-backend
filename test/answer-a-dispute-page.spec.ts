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
