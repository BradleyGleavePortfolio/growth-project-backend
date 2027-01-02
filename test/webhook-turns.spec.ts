import { BillingService } from '../src/billing/billing.service';
import { TURN_LIMIT_MS, WEBHOOK_TRANSACTIONS_AT_ONCE } from '../src/billing/webhook-turns';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';

/**
 * ONE-POOL: a payment event holds its transaction and may ask for a further connection meanwhile.
 * With one pool for the whole app a burst must not take every place, or nobody else is answered.
 * The account setup after a web purchase does the same in a transaction of its own.
 */
const PACKAGE = { id: 'pkg', coach_id: 'coach', name: 'Plan', amount_cents: 5000, currency: 'usd' };
const buyer = (id: string) => ({
  id,
  package_id: PACKAGE.id,
  package: { ...PACKAGE, billing_type: 'one_time', coach: { id: 'coach', name: 'Coach' } },
  idempotency_key: id,
  guest_email: `${id}@example.com`,
  guest_name: 'Buyer',
  stripe_payment_intent_id: `pi_${id}`,
  status: 'paid',
});

function app(during: () => Promise<void>) {
  const seen = { open: 0, most: 0, done: 0 };
  const tx = {
    stripeProcessedEvent: { create: async () => ({}), updateMany: async () => ({ count: 1 }) },
    user: { upsert: async () => ({ id: 'user', coach_id: 'coach', role: 'student' }) },
    clientPurchase: { findFirst: async () => null, create: async () => ({ id: 'purchase' }) },
    guestCheckout: { updateMany: async () => ({ count: 1 }) },
  };
  const prisma = {
    stripeProcessedEvent: { findUnique: async () => null },
    guestCheckout: {
      findUnique: async ({ where }: { where: { id: string } }) => buyer(where.id),
    },
    connectAccount: { findUnique: async () => ({ stripe_account_id: 'acct_x' }) },
    $transaction: async (fn: (client: unknown) => Promise<unknown>) => {
      seen.open += 1;
      seen.most = Math.max(seen.most, seen.open);
      try {
        await during();
        await fn(tx);
        seen.done += 1;
      } finally {
        seen.open -= 1;
      }
    },
  };
  const none = {} as never;
  const admin = {
    createUser: async () => ({ data: { user: { id: 'login' } }, error: null }),
    generateLink: async () => ({
      data: { properties: { action_link: 'https://auth.example.com/verify' } },
      error: null,
    }),
  };
  const supabase = { getClient: () => ({ auth: { admin } }) };
  const noMail = { get: () => undefined };
  return {
    seen,
    payments: new BillingService(prisma as never, none, none),
    purchases: new GuestCheckoutService(
      prisma as never,
      none,
      supabase as never,
      noMail as never,
      none,
      none,
      none,
    ),
  };
}

const event = (i: number) => ({ id: `evt_${i}`, type: 'product.created', data: { object: {} } });
const pause = () => new Promise<void>((done) => setImmediate(done));
const times = <T>(n: number, make: (i: number) => T) =>
  Array.from({ length: n }, (_, i) => make(i));

describe('payment events take turns', () => {
  it('a burst is handled whole, a few transactions at a time', async () => {
    const { payments, seen } = app(pause);
    await Promise.all(times(40, (i) => payments.handleEvent(event(i))));
    expect(seen).toEqual({ open: 0, most: WEBHOOK_TRANSACTIONS_AT_ONCE, done: 40 });
  });

  it('an event that fails gives its turn back', async () => {
    let n = 0;
    const { payments, seen } = app(async () => {
      await pause();
      n += 1;
      if (n <= 2 * WEBHOOK_TRANSACTIONS_AT_ONCE) throw new Error('database away');
    });
    const all = await Promise.allSettled(times(20, (i) => payments.handleEvent(event(i))));
    expect(all.filter((r) => r.status === 'rejected')).toHaveLength(
      2 * WEBHOOK_TRANSACTIONS_AT_ONCE,
    );
    expect(seen.done).toBe(20 - 2 * WEBHOOK_TRANSACTIONS_AT_ONCE);
  });

  it('web purchases set up their accounts on the same turns as the payment events', async () => {
    const { payments, purchases, seen } = app(pause);
    await Promise.all([
      ...times(20, (i) => purchases.reconcilePaidCheckout(`buyer-${i}`)),
      ...times(20, (i) => payments.handleEvent(event(i))),
    ]);
    expect(seen).toEqual({ open: 0, most: WEBHOOK_TRANSACTIONS_AT_ONCE, done: 40 });
  });

  it('a web purchase whose setup fails gives its turn back', async () => {
    let n = 0;
    const { purchases, seen } = app(async () => {
      await pause();
      n += 1;
      if (n <= 2 * WEBHOOK_TRANSACTIONS_AT_ONCE) throw new Error('database away');
    });
    await Promise.all(times(20, (i) => purchases.reconcilePaidCheckout(`buyer-${i}`)));
    expect(seen.done).toBe(20 - 2 * WEBHOOK_TRANSACTIONS_AT_ONCE);
  });

  it('an event that waits for a mail service without an answer gives its turn back, once', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate'] });
    try {
      let n = 0;
      const answers: Array<() => void> = [];
      const { payments, seen } = app(() => {
        n += 1;
        if (n > WEBHOOK_TRANSACTIONS_AT_ONCE) return pause();
        return new Promise<void>((answer) => answers.push(answer));
      });
      const stuck = times(WEBHOOK_TRANSACTIONS_AT_ONCE, (i) => payments.handleEvent(event(i)));
      const five = times(5, (i) => payments.handleEvent(event(100 + i)));

      await jest.advanceTimersByTimeAsync(TURN_LIMIT_MS - 1);
      expect(seen.done).toBe(0);
      await jest.advanceTimersByTimeAsync(1);
      for (let i = 0; i < 20; i += 1) await pause();
      expect(seen.done).toBe(5);
      await Promise.all(five);

      // The answer comes late: the turns were given back already, so no fourth place opens.
      answers.forEach((answer) => answer());
      await Promise.all(stuck);
      seen.most = 0;
      await Promise.all(times(20, (i) => payments.handleEvent(event(200 + i))));
      expect(seen.most).toBe(WEBHOOK_TRANSACTIONS_AT_ONCE);
    } finally {
      jest.useRealTimers();
    }
  });
});
