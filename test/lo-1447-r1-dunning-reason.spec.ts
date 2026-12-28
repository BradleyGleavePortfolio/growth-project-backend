/**
 * LO round 1, growth-project-backend#1447: the reason stored with a failed renewal is the one of that renewal. A cycle
 * that is over leaves nothing behind for the next one, and a pause that still stands is never written over.
 */
import type { ClientPurchase } from '@prisma/client';
import { DunningService } from '../src/checkout/dunning.service';

const make = (before: { status: string; last_failure_reason: string | null }) => {
  const row = { id: 'd1', purchase_id: 'p1', step_index: 3, failure_count: 1, ...before };
  const none = async () => ({ count: 0 });
  const prisma = {
    dunningState: {
      findUnique: async () => ({ ...row }),
      update: async ({ data }: { data: object }) => ({ ...Object.assign(row, data) }),
    },
    dunningAttempt: {
      count: async () => 1,
      findUnique: async () => null,
      findFirst: async () => null,
      create: async ({ data }: { data: object }) => data,
      deleteMany: none,
      updateMany: none,
    },
    paymentReminder: { findUnique: async () => null, create: async () => ({}) },
  };
  const service = new DunningService(prisma as never, {} as never);
  const purchase = { id: 'p1', client_user_id: 'c1' } as ClientPurchase;
  const fails = async (reason: string | null) => {
    await service.recordFailure({
      ...{ purchase, reason, stripe_invoice_id: 'in_1', amount_due_cents: 4900 },
      attempt_number: 1,
    });
    return row.last_failure_reason;
  };
  return fails;
};

describe.each(['charge_refunded', 'charge_disputed'])('LO-1447: %s', (mark) => {
  it('a new cycle without a card message does not take the reason of the one before', async () => {
    const fails = make({ status: 'resolved', last_failure_reason: mark });
    expect(await fails(null)).toBeNull();
  });
  it('and the next try with a message is stored', async () => {
    const fails = make({ status: 'resolved', last_failure_reason: mark });
    await fails(null);
    expect(await fails('Your card was declined.')).toBe('Your card was declined.');
  });
  it('pin: while the pause stands, a decline never writes over it', async () => {
    const fails = make({ status: 'active', last_failure_reason: mark });
    expect(await fails(null)).toBe(mark);
    expect(await fails('Your card was declined.')).toBe(mark);
  });
});
