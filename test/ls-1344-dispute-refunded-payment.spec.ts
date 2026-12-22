/**
 * B-TEST (LS lens, round 1, DISPUTE-RUNBOOK-BE). docs/runbooks/answer-a-dispute.md tells the reader to accept a dispute
 * when the payment never became a plan ("nothing to prove"). That is the payment the server itself asks to refund, so it
 * may already be refunded, and Stripe says a bank can open a dispute after a full refund. Accepting cannot be undone and
 * gives the money back a second time. The first two cases show the state is real and what it costs (green). The last one
 * is the page (red until it says to look for a refund before accepting).
 */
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
    const page = readFileSync(join(__dirname, '..', 'docs/runbooks/answer-a-dispute.md'), 'utf8');
    const paragraphs = page.split(/\n\s*\n/);
    const accept = paragraphs.findIndex((p) =>
      /accept the dispute|\*\*Accept dispute\*\*/i.test(p),
    );
    expect(accept).toBeGreaterThan(0);
    expect(paragraphs.slice(0, accept + 1).join('\n')).toMatch(
      /already[^.]{0,30}(refund|given back|gone back)|refund[^.]{0,40}already/i,
    );
  });
});
