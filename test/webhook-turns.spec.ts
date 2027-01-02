import { BillingService } from '../src/billing/billing.service';
import { WEBHOOK_TRANSACTIONS_AT_ONCE } from '../src/billing/webhook-turns';

/**
 * ONE-POOL: a payment event holds its transaction and may ask for a further connection meanwhile.
 * With one pool for the whole app a burst must not take every place, or nobody else is answered.
 */
function billing(during: () => Promise<void>) {
  const seen = { open: 0, most: 0, done: 0 };
  const prisma = {
    stripeProcessedEvent: { findUnique: async () => null },
    $transaction: async (fn: (tx: unknown) => Promise<unknown>) => {
      seen.open += 1;
      seen.most = Math.max(seen.most, seen.open);
      try {
        await during();
        await fn({
          stripeProcessedEvent: {
            create: async () => ({}),
            updateMany: async () => ({ count: 1 }),
          },
        });
        seen.done += 1;
      } finally {
        seen.open -= 1;
      }
    },
  };
  const none = {} as never;
  return { service: new BillingService(prisma as never, none, none), seen };
}

const event = (i: number) => ({ id: `evt_${i}`, type: 'product.created', data: { object: {} } });
const pause = () => new Promise<void>((done) => setImmediate(done));

describe('payment events take turns', () => {
  it('a burst is handled whole, a few transactions at a time', async () => {
    const { service, seen } = billing(pause);
    await Promise.all(Array.from({ length: 40 }, (_, i) => service.handleEvent(event(i))));
    expect(seen).toEqual({ open: 0, most: WEBHOOK_TRANSACTIONS_AT_ONCE, done: 40 });
  });

  it('an event that fails gives its turn back', async () => {
    let n = 0;
    const { service, seen } = billing(async () => {
      await pause();
      n += 1;
      if (n <= 2 * WEBHOOK_TRANSACTIONS_AT_ONCE) throw new Error('database away');
    });
    const all = await Promise.allSettled(
      Array.from({ length: 20 }, (_, i) => service.handleEvent(event(i))),
    );
    expect(all.filter((r) => r.status === 'rejected')).toHaveLength(
      2 * WEBHOOK_TRANSACTIONS_AT_ONCE,
    );
    expect(seen.done).toBe(20 - 2 * WEBHOOK_TRANSACTIONS_AT_ONCE);
  });
});
