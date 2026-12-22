// MONEY-WEBHOOK-124 B-WH-1 on real PostgreSQL (mwb-3-live-tests, gated on MWB3_TEST_DATABASE_URL).
// A client's plan was granted once, then locked for an unpaid renewal; the client pays. The
// real BillingService -> CheckoutWebhookHandlerService -> PurchaseFanoutService path must
// give access back on that delivery. Before the fix the repeat grant's coach-alert marker
// INSERT raised a unique violation inside the webhook transaction, PostgreSQL aborted it,
// and every Stripe delivery failed (25P02), so the client paid and stayed locked out.
// INQUIRY-CLOSED-BE (second block): a bank question or dispute on a sale, as signed Stripe events.
import type { Prisma } from '@prisma/client';
import { BillingService } from '../src/billing/billing.service';
import { StripeWebhookController } from '../src/billing/stripe-webhook.controller';
import { signStripePayload } from '../src/billing/stripe-signature';
import { CheckoutService } from '../src/checkout/checkout.service';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { RefundDisputeHandlerService } from '../src/checkout/refund-dispute-handler.service';
import { CoachMoneyService } from '../src/coach-money/coach-money.service';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { ChargeSettlementService } from '../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { PrismaService } from '../src/prisma.service';
import { bootstrapTestSchema } from './utils/bootstrap-test-schema';
import { resetPublicSchema } from './utils/reset-public-schema';
import { FakeStripe, makeCharge } from './utils/settlement-fakes';

const DB_URL = process.env.MWB3_TEST_DATABASE_URL || '';
const liveDescribe = DB_URL ? describe : describe.skip;
const [CLIENT, COACH, PKG, SUB] = ['l124-client', 'l124-coach', 'l124-pkg', 'sub_l124'];
const PERIOD_END = Math.floor(Date.now() / 1000) + 30 * 86_400;

class StripeStub extends StripeConnectApiService {
  sub = {
    id: SUB,
    status: 'active',
    customer: 'cus_l124',
    current_period_end: PERIOD_END,
    cancel_at_period_end: false,
    canceled_at: null,
    default_payment_method: 'pm_l124',
    metadata: {},
  };
  retrieveSubscription = jest.fn(async (): Promise<any> => this.sub);
  retrieveSubscriptionForCheckout = jest.fn(async (): Promise<any> => this.sub);
}

liveDescribe('MONEY-WEBHOOK-124 B-WH-1 repeat grant on real PostgreSQL', () => {
  let prisma: PrismaService;
  let billing: BillingService;
  const splits = { onChargeSucceeded: jest.fn(async () => undefined) };

  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    await prisma.$connect();
    await resetPublicSchema(prisma);
    await bootstrapTestSchema(prisma);
    for (const id of [CLIENT, COACH]) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name: id },
      });
    }
    await prisma.coachPackage.create({
      data: { id: PKG, coach_id: COACH, name: 'Monthly coaching', amount_cents: 4900 },
    });
    const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
    // Reflect.construct keeps the partial doubles untyped without a banned cast.
    const handler: CheckoutWebhookHandlerService = Reflect.construct(
      CheckoutWebhookHandlerService,
      [prisma, new StripeStub(), splits, undefined, undefined, fanout],
    );
    billing = Reflect.construct(BillingService, [
      prisma,
      { capture: jest.fn(), identify: jest.fn() },
      { write: jest.fn(async () => undefined), list: jest.fn(async () => []) },
      undefined,
      handler,
    ]);
  }, 180_000);
  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  it('a locked-out client pays the overdue renewal: invoice.paid gives access back on the first delivery', async () => {
    await prisma.clientPurchase.create({
      data: {
        id: 'cp-l124',
        client_user_id: CLIENT,
        coach_user_id: COACH,
        package_id: PKG,
        amount_cents: 4900,
        billing_type: 'recurring',
        stripe_subscription_id: SUB,
        stripe_checkout_session_id: SUB,
        stripe_customer_id: 'cus_l124',
        idempotency_key: 'cp-l124',
        status: 'unpaid',
        entitlement_active: false,
      },
    });
    // The first grant ran the fan-out and claimed the coach's "new purchase" alert.
    await prisma.purchaseFanout.create({
      data: { purchase_id: 'cp-l124', entrypoint: 'in_app_ps', state: 'succeeded' },
    });
    await prisma.dripResolverMarker.create({
      data: { purpose: 'coach_new_purchase', purchase_id: 'cp-l124', content_id: '-' },
    });

    const paid = {
      id: 'evt_l124_paid',
      type: 'invoice.paid',
      data: {
        object: {
          id: 'in_l124',
          subscription: SUB,
          amount_paid: 4900,
          currency: 'usd',
          charge: 'ch_l124',
        },
      },
    };
    await expect(billing.handleEvent(paid)).resolves.toEqual({ processed: true });

    const row = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: 'cp-l124' } });
    expect(row).toMatchObject({ status: 'active', entitlement_active: true });
    const done = await prisma.stripeProcessedEvent.findUniqueOrThrow({
      where: { stripe_event_id: 'evt_l124_paid' },
    });
    expect(done.handler_completed_at).toBeInstanceOf(Date);
    expect(splits.onChargeSucceeded).toHaveBeenCalledWith(
      expect.objectContaining({ invoice_amount_cents: 4900, invoice_charge_id: 'ch_l124' }),
    );
    expect(
      await prisma.dripResolverMarker.count({
        where: { purchase_id: 'cp-l124', purpose: 'coach_new_purchase' },
      }),
    ).toBe(1);
  });
});

// The real webhook door (signature, dedup row, transaction) down to the real settlement, dunning
// v2, entitlement guard and coach money reads. Each walk says, after every event, what the sale
// is and what the client's access check answers.
liveDescribe('INQUIRY-CLOSED-BE a bank question that closes, on real PostgreSQL', () => {
  const SECRET = 'inquiry-closed-be-test-secret';
  const saved = { secret: process.env.STRIPE_WEBHOOK_SECRET, v2: process.env.FEATURE_DUNNING_V2 };
  const stripe = new FakeStripe();
  const alerts = jest.fn(async (_n: { payload: { stripe_dispute_id: string } }) => undefined);
  let prisma: PrismaService;
  let door: StripeWebhookController;
  let settlements: ChargeSettlementService;
  let guard: ClientEntitlementGuard;
  let seq = 0;

  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    process.env.FEATURE_DUNNING_V2 = 'true';
    prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    await prisma.$connect();
    await resetPublicSchema(prisma);
    await bootstrapTestSchema(prisma);
    await prisma.user.create({
      data: { id: COACH, supabase_id: COACH, email: `${COACH}@example.test`, name: COACH },
    });
    await prisma.connectAccount.create({
      data: { coach_user_id: COACH, stripe_account_id: 'acct_icb', charges_enabled: true },
    });
    await prisma.coachPackage.create({
      data: { id: PKG, coach_id: COACH, name: 'Plan', amount_cents: 10_000 },
    });
    Object.assign(stripe, {
      pauseSubscriptionCollection: async () => ({ status: 'active' }),
      listOpenInvoices: async () => [],
    });
    const ledger = new SplitLedgerService(prisma);
    const transfers = new TransferOrchestratorService(prisma, stripe, ledger);
    const fees = new FeePolicyService(prisma);
    settlements = new ChargeSettlementService(prisma, stripe, fees, ledger, transfers);
    const quiet = { lockoutEntered: jest.fn(), reversalDetected: jest.fn() };
    const send = { dispatchStepDetailed: async () => ({ decision: {}, results: {} }) };
    const dunning = Reflect.construct(DunningV2Service, [prisma, quiet, send, stripe]);
    const disputes = Reflect.construct(RefundDisputeHandlerService, [
      ...[prisma, stripe, ledger, transfers, {}, { createNotification: alerts }],
      ...[undefined, undefined, settlements, undefined, dunning],
    ]);
    const none = undefined;
    const checkout = Reflect.construct(CheckoutWebhookHandlerService, [
      ...[prisma, stripe, none, none, disputes, none, none, dunning],
    ]);
    const analytics = { capture: jest.fn(), identify: jest.fn() };
    const audit = { write: async () => undefined, list: async () => [] };
    door = new StripeWebhookController(
      Reflect.construct(BillingService, [prisma, analytics, audit, none, checkout]),
    );
    guard = Reflect.construct(ClientEntitlementGuard, [prisma, { getAllAndOverride: () => false }]);
  }, 180_000);
  afterAll(async () => {
    for (const [key, was] of [
      ['STRIPE_WEBHOOK_SECRET', saved.secret],
      ['FEATURE_DUNNING_V2', saved.v2],
    ] as const) {
      if (was === undefined) delete process.env[key];
      else process.env[key] = was;
    }
    if (prisma) await prisma.$disconnect();
  });
  beforeEach(() => alerts.mockClear());

  async function sale(id: string, recurring = false) {
    await prisma.user.create({
      data: {
        ...{ id: `c-${id}`, supabase_id: id, email: `${id}@example.test`, name: id },
        coach_id: COACH,
      },
    });
    const purchase = await prisma.clientPurchase.create({
      data: {
        ...{ id, client_user_id: `c-${id}`, coach_user_id: COACH, package_id: PKG },
        ...{ amount_cents: 10_000, entitlement_active: true, idempotency_key: id },
        ...{ stripe_checkout_session_id: `cs_${id}`, status: recurring ? 'active' : 'paid' },
        billing_type: recurring ? 'recurring' : 'one_time',
        stripe_subscription_id: recurring ? `sub_${id}` : null,
      },
    });
    stripe.charges.set(`ch_${id}`, makeCharge({ id: `ch_${id}`, amount: 10_000, fee: 320 }));
    await settlements.settleCharge({ purchase, charge_id: `ch_${id}` });
  }
  async function post(type: string, object: Record<string, unknown>) {
    const event = { id: `evt_icb_${(seq += 1)}`, api_version: '2024-09-30.acacia', type };
    const payload = JSON.stringify({ ...event, data: { object } });
    const answer: unknown = await Reflect.apply(door.stripe, door, [
      { rawBody: Buffer.from(payload, 'utf8') },
      signStripePayload({ payload, secret: SECRET }),
    ]);
    expect(answer).toMatchObject({ processed: true });
  }
  /** A question or dispute event, with Stripe's own copy moved to the same state first. */
  function dispute(sold: string, step: string, status: string, name = sold, took: number[] = []) {
    const lines = took.map((amount, n) => ({ id: `txn_${name}_${n}`, amount, fee: 0 }));
    const object = {
      ...{ id: `dp_${name}`, charge: `ch_${sold}`, amount: 10_000, currency: 'usd', status },
      balance_transactions: lines,
    };
    stripe.disputes.set(object.id, object);
    return post(`charge.dispute.${step}`, object);
  }
  const access = (id: string): Promise<boolean> => {
    const request = { getRequest: () => ({ user: { id: `c-${id}`, role: 'student' } }) };
    const none = () => undefined;
    const context = { getHandler: none, getClass: none, switchToHttp: () => request };
    return Reflect.apply(guard.canActivate, guard, [context]).catch(() => false);
  };
  async function look(id: string) {
    const { status } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
    return `${status}, ${(await access(id)) ? 'in' : 'out'}`;
  }
  async function walk(id: string, events: Array<() => Promise<void>>) {
    const seen = [await look(id)];
    for (const event of events) {
      await event();
      seen.push(await look(id));
    }
    return seen;
  }
  /** Every money row of a sale, and every transfer and reversal Stripe holds. */
  async function money(id: string) {
    const where = { purchase_id: id };
    const orderBy = { id: 'asc' as const };
    const of = { settlement: where };
    return JSON.stringify([
      await prisma.chargeSettlement.findMany({ where, orderBy, omit: { updated_at: true } }),
      await prisma.splitLedgerEntry.findMany({ where, orderBy }),
      await prisma.connectTransfer.findMany({ where, orderBy }),
      await prisma.payeeRecovery.findMany({ where: of, orderBy }),
      [stripe.transfers, stripe.reversals],
    ]);
  }

  it('one question, closed in our favor: access goes and comes back, the money never moves, and nothing says disputed', async () => {
    await sale('one');
    const before = await money('one');
    const seen = await walk('one', [
      () => dispute('one', 'created', 'warning_needs_response'),
      () => dispute('one', 'updated', 'warning_under_review'),
      () => dispute('one', 'closed', 'warning_closed'),
    ]);
    expect(seen).toEqual(['paid, in', 'disputed, out', 'disputed, out', 'paid, in']);
    expect(await money('one')).toBe(before);
    expect(alerts).toHaveBeenCalledTimes(1);
    // What the coach's Money and Disputed lists and the client's Plans page read.
    const coach = new CoachMoneyService(prisma);
    const { charges } = await coach.listCharges(COACH, { status: 'all' });
    expect(charges.find((c) => c.id === 'one')).toMatchObject({ state: 'paid' });
    expect((await coach.listCharges(COACH, { status: 'disputed' })).charges).toEqual([]);
    const plans: CheckoutService = Reflect.construct(CheckoutService, [prisma]);
    const { items } = await plans.listForClient('c-one');
    expect(items).toMatchObject([{ status: 'paid', entitlement_active: true }]);
  });

  it('two open: the sale waits for the last one', async () => {
    await sale('two');
    const seen = await walk('two', [
      () => dispute('two', 'created', 'warning_needs_response', 'two-a'),
      () => dispute('two', 'created', 'warning_needs_response', 'two-b'),
      () => dispute('two', 'closed', 'warning_closed', 'two-a'),
      () => dispute('two', 'closed', 'warning_closed', 'two-b'),
    ]);
    const out = 'disputed, out';
    expect(seen).toEqual(['paid, in', out, out, out, 'paid, in']);
  });

  it('a part was refunded before: access comes back and the refund stays recorded', async () => {
    await sale('part');
    const refund = { id: 're_part', amount: 3_000, status: 'succeeded' };
    stripe.charges.get('ch_part')!.amount_refunded = 3_000;
    const charge = { id: 'ch_part', amount: 10_000, amount_refunded: 3_000 };
    await post('charge.refunded', { ...charge, refunds: { data: [refund] } });
    const before = await money('part');
    const seen = await walk('part', [
      () => dispute('part', 'created', 'warning_needs_response'),
      () => dispute('part', 'closed', 'warning_closed'),
    ]);
    expect(seen).toEqual(['paid, in', 'disputed, out', 'paid, in']);
    expect(await money('part')).toBe(before);
    const kept = await prisma.chargeRefund.findMany({ where: { purchase_id: 'part' } });
    expect(kept).toMatchObject([{ amount_cents: 3_000, status: 'succeeded' }]);
  });

  it('a plan that repeats: only the coach gives access back, in either order of events', async () => {
    await sale('plan', true);
    const opened = () => dispute('plan', 'created', 'warning_needs_response');
    const closed = () => dispute('plan', 'closed', 'warning_closed');
    const out = 'disputed, out';
    expect(await walk('plan', [opened, closed])).toEqual(['active, in', out, out]);
    await sale('plan-late', true);
    const seen = await walk('plan-late', [
      () => dispute('plan-late', 'closed', 'warning_closed'),
      () => dispute('plan-late', 'created', 'warning_needs_response'),
    ]);
    expect(seen).toEqual(['active, in', out, out]);
    await sale('plan-mid', true);
    const mixed = await walk('plan-mid', [
      () => dispute('plan-mid', 'updated', 'warning_under_review'),
      () => dispute('plan-mid', 'closed', 'warning_closed'),
      () => dispute('plan-mid', 'created', 'warning_needs_response'),
    ]);
    expect(mixed[3]).toBe(out);
  });

  it('closed first, then the update and the opening: the client stays in and no alert goes out', async () => {
    await sale('late');
    const seen = await walk('late', [
      () => dispute('late', 'closed', 'warning_closed'),
      () => dispute('late', 'updated', 'warning_under_review'),
      () => dispute('late', 'created', 'warning_needs_response'),
    ]);
    expect(seen).toEqual(['paid, in', 'paid, in', 'paid, in', 'paid, in']);
    expect(alerts).not.toHaveBeenCalled();
  });

  it('two questions close at the same moment: the sale is paid again', async () => {
    await sale('both');
    for (const name of ['both-a', 'both-b']) {
      await dispute('both', 'created', 'warning_needs_response', name);
    }
    await Promise.all(
      ['both-a', 'both-b'].map((name) => dispute('both', 'closed', 'warning_closed', name)),
    );
    expect(await look('both')).toBe('paid, in');
  });

  // Dunning v2 takes the sale's lock before the handler runs and lets it go again. It is off here,
  // so that the two events really meet in the handler.
  describe('two events meet in the handler', () => {
    // Holds the row and looks at the locks on connections of its own: the events may need every
    // connection of the server's pool (5 on a small machine).
    let other: PrismaService;
    beforeAll(() => {
      process.env.FEATURE_DUNNING_V2 = 'false';
      other = new PrismaService({ datasources: { db: { url: DB_URL } } });
    });
    afterAll(async () => {
      process.env.FEATURE_DUNNING_V2 = 'true';
      await other.$disconnect();
    });

    /** Wait until `n` statements wait for a lock, for 2 seconds at most. */
    async function waiting(n: number, over = () => false) {
      for (let i = 0; i < 80 && !over(); i += 1) {
        const [{ now }] = await other.$queryRaw<Array<{ now: number }>>`SELECT count(*)::int AS now
          FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
        if (now >= n) return;
        await new Promise((r) => setTimeout(r, 25));
      }
    }
    /** Both events arrive while something else holds the row: they go on in this order. */
    async function meet(
      hold: (tx: Prisma.TransactionClient) => Promise<unknown>,
      first: () => Promise<void>,
      second: () => Promise<void>,
    ) {
      const running: Array<Promise<void>> = [];
      await other.$transaction(
        async (tx) => {
          await hold(tx);
          running.push(first());
          await waiting(1);
          running.push(second());
          await waiting(2);
        },
        { timeout: 20_000 },
      );
      await Promise.all(running);
    }
    const row = (name: string) =>
      prisma.chargeDispute.findUniqueOrThrow({ where: { stripe_dispute_id: `dp_${name}` } });

    it('a second dispute opens while the first one is won: the sale stays disputed', async () => {
      await sale('race');
      await dispute('race', 'created', 'needs_response', 'race-a', [-10_000]);
      const run = prisma.$transaction.bind(prisma);
      let closing: Promise<void> | null = null;
      // Hold the opening's transaction, its writes done, until the closing waits for it or is over.
      const held = (fn: (tx: unknown) => Promise<{ stripe_dispute_id?: string } | undefined>) =>
        run(async (tx) => {
          const out = await fn(tx);
          if (out?.stripe_dispute_id !== 'dp_race-b' || closing) return out;
          let over = false;
          const back = [-10_000, 10_000];
          closing = dispute('race', 'closed', 'won', 'race-a', back).then(() => void (over = true));
          await waiting(1, () => over);
          return out;
        });
      Object.assign(prisma, { $transaction: held });
      try {
        await dispute('race', 'created', 'warning_needs_response', 'race-b');
        await closing;
      } finally {
        Object.assign(prisma, { $transaction: run });
      }
      expect(closing).not.toBeNull();
      expect(await look('race')).toBe('disputed, out');
    });

    it('an update and the closing: the update is late and changes nothing', async () => {
      await sale('meet');
      await dispute('meet', 'created', 'needs_response', 'meet', [-10_000]);
      await meet(
        (tx) => tx.$queryRaw`SELECT id FROM "ChargeDispute"
          WHERE stripe_dispute_id = 'dp_meet' FOR UPDATE`,
        () => dispute('meet', 'closed', 'won', 'meet', [-10_000, 10_000]),
        () => dispute('meet', 'updated', 'under_review', 'meet', [-10_000]),
      );
      expect(await row('meet')).toMatchObject({ status: 'won', closed_at: expect.any(Date) });
      expect(await look('meet')).toBe('paid, in');
    });

    it('the opening and the closing, neither recorded yet: the client stays in', async () => {
      await sale('new');
      await meet(
        (tx) => tx.$queryRaw`SELECT id FROM "ClientPurchase" WHERE id = 'new' FOR UPDATE`,
        () => dispute('new', 'created', 'warning_needs_response'),
        () => dispute('new', 'closed', 'warning_closed'),
      );
      expect(await row('new')).toMatchObject({ status: 'warning_closed' });
      expect(await look('new')).toBe('paid, in');
    });
  });
});
