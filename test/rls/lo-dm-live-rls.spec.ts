// MONEY-WEBHOOK-124 B-WH-1 on real PostgreSQL (mwb-3-live-tests, gated on MWB3_TEST_DATABASE_URL).
// A client's plan was granted once, then locked for an unpaid renewal; the client pays. The
// real BillingService -> CheckoutWebhookHandlerService -> PurchaseFanoutService path must
// give access back on that delivery. Before the fix the repeat grant's coach-alert marker
// INSERT raised a unique violation inside the webhook transaction, PostgreSQL aborted it,
// and every Stripe delivery failed (25P02), so the client paid and stayed locked out.
// INQUIRY-CLOSED-BE (second block): a bank question or dispute on a sale, as signed Stripe events.
// DISPUTE-WON-ALERT-BE (in the second block): the email to the TGP owner when one of them is won.
import { Logger } from '@nestjs/common';
import type { ConfigService } from '@nestjs/config';
import type { Prisma } from '@prisma/client';
import { BillingService } from '../../src/billing/billing.service';
import { StripeWebhookController } from '../../src/billing/stripe-webhook.controller';
import { signStripePayload } from '../../src/billing/stripe-signature';
import { CheckoutModule } from '../../src/checkout/checkout.module';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { DunningV2Service } from '../../src/checkout/dunning-v2/dunning-v2.service';
import { RefundDisputeHandlerService } from '../../src/checkout/refund-dispute-handler.service';
import { CoachMoneyService } from '../../src/coach-money/coach-money.service';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { ChargeSettlementService } from '../../src/connect/fees/charge-settlement.service';
import { FeePolicyService } from '../../src/connect/fees/fee-policy.service';
import { SplitLedgerService } from '../../src/connect/fees/split-ledger.service';
import { TransferOrchestratorService } from '../../src/connect/fees/transfer-orchestrator.service';
import { StripeConnectApiService } from '../../src/connect/stripe-connect-api.service';
import { EmailService } from '../../src/email/email.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { bootstrapTestSchema } from '../utils/bootstrap-test-schema';
import { resetPublicSchema } from '../utils/reset-public-schema';
import { FakeStripe, makeCharge } from '../utils/settlement-fakes';

jest.setTimeout(240_000);
const DB_URL = (process.env.TEST_DATABASE_URL || '').replace(/connection_limit=\d+/, 'connection_limit=10');
const liveDescribe = DB_URL ? describe : describe.skip;
const [CLIENT, COACH, PKG, SUB] = ['l124-client', 'l124-coach', 'l124-pkg', 'sub_l124'];
const COACH_NAME = 'Sam Rivers';
const ACCOUNT = { coach_user_id: COACH, stripe_account_id: 'acct_icb', charges_enabled: true };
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
  let disputes: RefundDisputeHandlerService;
  let alert: { tellOwnerOfMissed(now: Date): Promise<void> } | undefined;
  let seq = 0;

  beforeAll(async () => {
    process.env.STRIPE_WEBHOOK_SECRET = SECRET;
    process.env.FEATURE_DUNNING_V2 = 'true';
    prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    await prisma.$connect();
    await resetPublicSchema(prisma);
    await bootstrapTestSchema(prisma);
    await prisma.user.create({
      data: { id: COACH, supabase_id: COACH, email: `${COACH}@example.test`, name: COACH_NAME },
    });
    await prisma.connectAccount.create({
      data: ACCOUNT,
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
    // The owner's email: the service the module really provides, over the real EmailService.
    const settings: Record<string, string> = {
      ...{ EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: 're_test_fake' },
      EMAIL_FROM_ADDRESS: 'TGP <noreply@example.com>',
    };
    const config = { get: (key: string) => settings[key] };
    const email: EmailService = Reflect.construct(EmailService, [prisma, config as ConfigService]);
    const provided: Array<{ name?: string }> = Reflect.getMetadata('providers', CheckoutModule);
    const Alert = provided.find((p) => p.name === 'DisputeWonAlertService');
    if (typeof Alert === 'function') alert = Reflect.construct(Alert, [prisma, email]);
    disputes = Reflect.construct(RefundDisputeHandlerService, [
      ...[prisma, stripe, ledger, transfers, {}, { createNotification: alerts }],
      ...[undefined, undefined, settlements, undefined, dunning, alert],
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

  async function sale(id: string, recurring = false, coach = COACH) {
    await prisma.user.create({
      data: {
        ...{ id: `c-${id}`, supabase_id: id, email: `${id}@example.test`, name: id },
        coach_id: coach,
      },
    });
    const purchase = await prisma.clientPurchase.create({
      data: {
        ...{ id, client_user_id: `c-${id}`, coach_user_id: coach, package_id: PKG },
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
  function dispute(
    sold: string,
    step: string,
    status: string,
    name = sold,
    took: number[] = [],
    ...fees: number[]
  ) {
    const lines = took.map((amount, n) => ({
      ...{ id: `txn_${name}_${n}`, amount },
      fee: fees[n] ?? 0,
    }));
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

  describe('the coach restarted the plan over this dispute: a later event never ends it again', () => {
    const restart = async (id: string) => {
      await prisma.dunningDisputeObligation.updateMany({
        where: { stripe_dispute_id: `dp_${id}` },
        data: { restarted_at: new Date() },
      });
      const open = { status: 'active', entitlement_active: true };
      await prisma.clientPurchase.update({ where: { id }, data: open });
    };

    it('the same opening arrives again', async () => {
      await sale('again', true);
      const opened = () => dispute('again', 'created', 'needs_response', 'again', [-10_000]);
      const seen = await walk('again', [opened, () => restart('again'), opened]);
      expect(seen).toEqual(['active, in', 'disputed, out', 'active, in', 'active, in']);
    });

    it('the closing is the first event that reaches the sale', async () => {
      await sale('unseen', true);
      const opened = () => dispute('unseen', 'created', 'needs_response', 'unseen', [-10_000]);
      const lost = () => dispute('unseen', 'closed', 'lost', 'unseen', [-10_000]);
      const forget = async () => {
        await prisma.chargeDispute.delete({ where: { stripe_dispute_id: 'dp_unseen' } });
      };
      const seen = await walk('unseen', [opened, () => restart('unseen'), forget, lost]);
      expect(seen.slice(2)).toEqual(['active, in', 'active, in', 'active, in']);
    });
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

  // The email leaves through the real EmailService; only the mail provider's one POST is doubled.
  describe('DISPUTE-WON-ALERT-BE: one email to the TGP owner when a dispute is won', () => {
    const saved = { fetch: global.fetch, to: process.env.OWNER_ALERT_EMAIL };
    const OWNER = 'owner.alerts@example.com';
    const PAGE =
      'https://github.com/BradleyGleavePortfolio/growth-project-backend/blob/main/docs/runbooks/money-alerts.md#a-dispute-was-won';
    const FEE = 1_500;
    interface Mail {
      to: string;
      subject: string;
      html: string;
      key: string;
      accepted: boolean;
    }
    let provider: 'up' | 'down' = 'up';
    let mails: Mail[] = [];
    let day = 0;
    let warned: jest.SpyInstance;

    beforeEach(() => {
      process.env.OWNER_ALERT_EMAIL = OWNER;
      provider = 'up';
      mails = [];
      warned = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
      const post = async (
        _url: string,
        init: { body: string; headers: Record<string, string> },
      ) => {
        const accepted = provider === 'up';
        mails.push({ ...JSON.parse(init.body), key: init.headers['Idempotency-Key'], accepted });
        return new Response(accepted ? '{"id":"mail-1"}' : '{}', { status: accepted ? 200 : 503 });
      };
      Object.assign(global, { fetch: post });
    });
    afterEach(() => {
      warned.mockRestore();
      Object.assign(global, { fetch: saved.fetch });
      if (saved.to === undefined) delete process.env.OWNER_ALERT_EMAIL;
      else process.env.OWNER_ALERT_EMAIL = saved.to;
    });

    /** The next daily check. */
    const nextCheck = async () => {
      day += 1;
      await alert?.tellOwnerOfMissed(new Date(Date.now() + day * 86_400_000));
    };
    const words = (html: string) =>
      html
        .replace(/<[^>]+>/g, ' ')
        .replace(/&quot;/g, '"')
        .replace(/&#x27;/g, "'")
        .replace(/\s+/g, ' ')
        .trim();
    /** Every try to email the owner about this dispute, in order. */
    async function tries(name: string) {
      const where = { stripe_dispute_id: `dp_${name}` };
      const { id } = await prisma.chargeDispute.findUniqueOrThrow({ where });
      return mails.filter((m) => m.key.startsWith(`dispute-won:${id}`));
    }
    /** What the owner reads about this dispute: the text of every accepted email. */
    const inbox = async (name: string) =>
      (await tries(name)).filter((m) => m.accepted).map((m) => words(m.html));
    async function email(
      id: string,
      happens: string,
      todo: string,
      [coach, coachId] = [COACH_NAME, COACH],
    ) {
      const where = { stripe_charge_id: `ch_${id}` };
      const { created_at } = await prisma.chargeSettlement.findUniqueOrThrow({ where });
      return [
        `A dispute was won Coach: ${coach}. The coach id is ${coachId}. Amount: $100.00 USD`,
        `Payment made on: ${created_at.toISOString().slice(0, 10)} (UTC)`,
        `What happens by itself: ${happens} What a person has to do: ${todo}`,
        'One email for each dispute that is won, sent to the address in the server setting OWNER_ALERT_EMAIL. It holds no client name, card detail or Stripe id.',
      ].join(' ');
    }
    const UNTOUCHED =
      "Nothing was taken from the coach's share for this dispute, so nothing has to go back.";
    const BACK =
      "The coach's share goes back to the coach: the server sends what it took and lifts what it held.";
    const FEE_STAYS =
      ' Stripe kept its dispute fee of $15.00 USD, so that part does not come back.';
    const owed = (id: string, amount: string): [string, string] => [
      `Not everything went back, and the server may never send the rest. Still owed: ${amount} to the coach.`,
      `Look first, then pay. 1. In Stripe, open Connected accounts, then the coach. Look for a transfer from after this email with the text "TGP coach payout reinstated after dispute (purchase ${id})" and an amount of ${amount} or less. Another id is another sale, and one transfer counts for one dispute only. It is there: you are done. ` +
        `2. It is not there: a person has to pay ${amount} to the coach. The steps are under "A dispute was won" on this page: ${PAGE}`,
    ];

    const took = [-10_000];
    const back = [-10_000, 10_000];
    const opened = (id: string) => () => dispute(id, 'created', 'needs_response', id, took, FEE);
    const won = (id: string, step = 'closed') => dispute(id, step, 'won', id, back, FEE);
    /** A coach with a Stripe account and no other sale: nothing is netted from elsewhere. */
    async function newCoach(id: string, name = 'Kim Vale') {
      const coach = `co-${id}`;
      const address = `${coach}@example.test`;
      await prisma.user.create({ data: { id: coach, supabase_id: coach, email: address, name } });
      const account = { stripe_account_id: `acct_${coach}`, charges_enabled: true };
      await prisma.connectAccount.create({ data: { coach_user_id: coach, ...account } });
      return coach;
    }
    /** While Stripe refuses to take a share back, it is only held from later sales. */
    const refusing = async (event: () => Promise<void>) => {
      stripe.failReversals = true;
      await event().finally(() => (stripe.failReversals = false));
    };
    /** What the coach holds of this sale at Stripe, and what is still held back from later sales. */
    async function share(id: string) {
      const of = { settlement: { stripe_charge_id: `ch_${id}` } };
      const sent = await prisma.connectTransfer.findMany({ where: of });
      const held = await prisma.payeeRecovery.findMany({ where: { ...of, status: 'open' } });
      const sum = (cents: number[]) => cents.reduce((a, b) => a + b, 0);
      return {
        holds: sum(sent.map((t) => t.amount_cents - t.reversed_amount_cents)),
        held: sum(held.map((r) => r.amount_cents - r.collected_cents)),
      };
    }

    it('won after it opened: the share is paid back by the server, and the email says so', async () => {
      await sale('w-open');
      await opened('w-open')();
      expect(await share('w-open')).toEqual({ holds: 0, held: 2_020 });
      expect(mails).toEqual([]);
      await won('w-open');
      expect(await share('w-open')).toEqual({ holds: 7_980, held: 0 });
      expect(await inbox('w-open')).toEqual([await email('w-open', BACK + FEE_STAYS, 'Nothing.')]);
      const [sent] = await tries('w-open');
      expect(sent).toMatchObject({ to: OWNER, subject: 'A dispute was won' });
      expect(sent.html).not.toMatch(/c-w-open|w-open@|ch_|dp_|acct_|txn_/);
    });

    it('an update says won, then the closing, then the same closing again: one email', async () => {
      await sale('w-twice');
      await opened('w-twice')();
      for (const step of ['updated', 'closed', 'closed']) await won('w-twice', step);
      expect(await inbox('w-twice')).toHaveLength(1);
      expect(await tries('w-twice')).toHaveLength(1);
    });

    it('the closing is heard before the opening: one email, and nothing was ever taken', async () => {
      await sale('w-first');
      await dispute('w-first', 'closed', 'won', 'w-first', back);
      await dispute('w-first', 'created', 'needs_response', 'w-first', back);
      expect(await inbox('w-first')).toEqual([await email('w-first', UNTOUCHED, 'Nothing.')]);
    });

    it('five notices of the win at once: one email', async () => {
      await sale('w-five');
      await opened('w-five')();
      const answers = await Promise.allSettled([1, 2, 3, 4, 5].map(() => won('w-five')));
      // Stripe sends a notice again that it got no answer for.
      for (const a of answers) if (a.status === 'rejected') await won('w-five');
      expect(await inbox('w-five')).toHaveLength(1);
      expect(await share('w-five')).toEqual({ holds: 7_980, held: 0 });
    });

    it.each(['lost', 'warning_closed', 'prevented'])('closed as %s: no email', async (status) => {
      await sale(`n-${status}`);
      await opened(`n-${status}`)();
      await dispute(`n-${status}`, 'closed', status, `n-${status}`, took, FEE);
      await nextCheck();
      expect(await tries(`n-${status}`)).toEqual([]);
    });

    it('the setting is missing: the log says it, and the next daily check sends it once it is set', async () => {
      await sale('w-unset');
      await opened('w-unset')();
      delete process.env.OWNER_ALERT_EMAIL;
      await won('w-unset');
      await nextCheck();
      expect(await tries('w-unset')).toEqual([]);
      expect(warned.mock.calls.flat().join(' ')).toMatch(/DISPUTE_WON_NO_EMAIL reason=unset/);
      process.env.OWNER_ALERT_EMAIL = OWNER;
      await nextCheck();
      expect(await inbox('w-unset')).toHaveLength(1);
      await nextCheck();
      expect(await tries('w-unset')).toHaveLength(1);
    });

    it('the mail provider is down: the money is right, Stripe gets its answer, the daily check sends it', async () => {
      await sale('w-down');
      await opened('w-down')();
      provider = 'down';
      await won('w-down');
      expect(await share('w-down')).toEqual({ holds: 7_980, held: 0 });
      expect(await look('w-down')).toBe('paid, in');
      expect(await inbox('w-down')).toEqual([]);
      expect(warned.mock.calls.flat().join(' ')).toMatch(/DISPUTE_WON_EMAIL_FAILED status=failed/);
      expect(warned.mock.calls.flat().join(' ')).not.toContain(OWNER);
      provider = 'up';
      await nextCheck();
      await nextCheck();
      expect(await inbox('w-down')).toEqual([await email('w-down', BACK + FEE_STAYS, 'Nothing.')]);
      const keys = (await tries('w-down')).map((m) => m.key);
      expect([keys.length, new Set(keys).size]).toEqual([2, 1]); // the provider sees one message
    });

    it('the server stops between the commit and the email: the daily check sends it', async () => {
      await sale('w-stop');
      await opened('w-stop')();
      const stopped = jest.spyOn(disputes, 'deliverPayoutNotices').mockResolvedValueOnce(undefined);
      await won('w-stop');
      stopped.mockRestore();
      expect(await tries('w-stop')).toEqual([]);
      await nextCheck();
      expect(await inbox('w-stop')).toEqual([await email('w-stop', BACK + FEE_STAYS, 'Nothing.')]);
    });

    it.each([
      ['no name', ''],
      ['only an email address as the name', `${COACH}@example.test`],
      ['deleted the account', 'Deleted user'],
    ])('the coach has %s: the email says so and gives our own coach id', async (_case, name) => {
      const gone = name === 'Deleted user';
      const id = gone ? 'w-deleted' : name ? 'w-address' : 'w-noname';
      await sale(id);
      await prisma.user.update({ where: { id: COACH }, data: { name } });
      try {
        await opened(id)();
        await won(id);
      } finally {
        await prisma.user.update({ where: { id: COACH }, data: { name: COACH_NAME } });
      }
      const nobody: [string, string] = [gone ? name : 'no name saved', COACH];
      const text = await email(id, BACK + FEE_STAYS, 'Nothing.', nobody);
      expect(await inbox(id)).toEqual([text]);
    });

    it('the share was already collected from a later sale: the server pays all of it back', async () => {
      await sale('w-paid');
      await opened('w-paid')();
      await sale('w-later');
      expect(await share('w-paid')).toEqual({ holds: 0, held: 0 });
      expect(await share('w-later')).toEqual({ holds: 7_460, held: 0 });
      await won('w-paid');
      expect(await share('w-paid')).toEqual({ holds: 10_000, held: 0 });
      expect(await inbox('w-paid')).toEqual([await email('w-paid', BACK + FEE_STAYS, 'Nothing.')]);
    });

    it('the coach has no Stripe account any more: the email says how much is owed and who pays', async () => {
      await sale('w-gone');
      await opened('w-gone')();
      await prisma.connectAccount.delete({ where: { coach_user_id: COACH } });
      try {
        await won('w-gone');
      } finally {
        await prisma.connectAccount.create({ data: ACCOUNT });
      }
      expect(await tries('w-gone')).toEqual([]);
      await nextCheck();
      const text = await email('w-gone', ...owed('w-gone', '$79.80 USD'));
      expect(await inbox('w-gone')).toEqual([text]);
    });

    it('Stripe refuses the transfer back until it has failed for good: the email says how much is owed', async () => {
      await sale('w-refused');
      await opened('w-refused')();
      const where = {
        settlement: { stripe_charge_id: 'ch_w-refused' },
        kind: 'coach_reinstate' as const,
      };
      const sentBack = () => prisma.connectTransfer.findFirstOrThrow({ where });
      stripe.transferRefusals = 99; // the balance TGP has available is too low
      try {
        await won('w-refused');
        await alert?.tellOwnerOfMissed(new Date());
        expect(await tries('w-refused')).toEqual([]); // Stripe may still take it: nobody can tell yet
        for (let n = 0; n < 9 && (await sentBack()).status === 'pending'; n += 1) {
          stripe.expireIdempotencyKeys(); // a day later Stripe answers anew
          await settlements.attemptTransferUnderLock(await sentBack());
        }
      } finally {
        stripe.transferRefusals = 0;
      }
      expect((await sentBack()).status).toBe('failed');
      await alert?.tellOwnerOfMissed(new Date()); // the next check, not three days later
      await nextCheck();
      const text = await email('w-refused', ...owed('w-refused', '$79.80 USD'));
      expect(await inbox('w-refused')).toEqual([text]);
    });

    it('Stripe takes the transfer back only later: one email, once the money went', async () => {
      await sale('w-slow');
      await opened('w-slow')();
      const where = { settlement: { stripe_charge_id: 'ch_w-slow' }, kind: 'coach_reinstate' };
      const sentBack = () => prisma.connectTransfer.findFirstOrThrow({ where });
      stripe.transferRefusals = 1;
      await won('w-slow');
      await won('w-slow', 'updated'); // the same win again, while the transfer waits
      expect((await sentBack()).status).toBe('pending');
      expect(await tries('w-slow')).toEqual([]);
      stripe.expireIdempotencyKeys();
      await settlements.attemptTransferUnderLock(await sentBack());
      await nextCheck();
      await nextCheck();
      expect(await inbox('w-slow')).toEqual([await email('w-slow', BACK + FEE_STAYS, 'Nothing.')]);
    });

    // Stripe says won in an update, and the closing brings the money a moment later.
    it.each([
      ['the share had been sent back', 'w-sent', 'Kim Vale'],
      ['the share was only held, so the server lifts the hold', 'w-held', 'Robin Hale'],
      ['the coach owes on another sale, so it is netted', 'w-net', 'Lee Ford'],
    ])('won before the money, then with it, %s: nobody is asked to pay', async (_c, id, name) => {
      const coach = await newCoach(id, name);
      await sale(id, false, coach);
      if (id === 'w-held') await refusing(opened(id));
      else await opened(id)();
      if (id === 'w-net') {
        await sale('w-net-debt', false, coach);
        await refusing(opened('w-net-debt'));
      }
      await dispute(id, 'updated', 'won', id, took, FEE);
      const atFirst = await tries(id);
      const before = stripe.transfers.length;
      await won(id);
      await nextCheck();
      expect(atFirst).toEqual([]);
      expect(stripe.transfers.length - before).toBe(id === 'w-sent' ? 1 : 0);
      const text = await email(id, BACK + FEE_STAYS, 'Nothing.', [name, coach]);
      expect(await inbox(id)).toEqual([text]);
    });

    it('Stripe says won before the money is back: the email says how much is owed and who pays', async () => {
      await sale('w-late');
      await opened('w-late')();
      await dispute('w-late', 'closed', 'won', 'w-late', took, FEE);
      expect(await share('w-late')).toEqual({ holds: 0, held: 2_020 });
      expect(await tries('w-late')).toEqual([]);
      await nextCheck();
      const text = await email('w-late', ...owed('w-late', '$100.00 USD'));
      expect(await inbox('w-late')).toEqual([text]);
    });

    // DISPUTE-MENDS-BE: the row says won, the server stops, and the money step never ran.
    it.each([
      ['the share had been sent back', 'w-cut'],
      ['the share was only held, so no transfer will ever be there', 'w-cut-held'],
    ])(
      'the server stops in the middle of a win, and 11:00 comes before Stripe sends it again, %s: nobody is asked to pay',
      async (_c, id) => {
        const coach = await newCoach(id);
        await sale(id, false, coach);
        await (id === 'w-cut' ? opened(id)() : refusing(opened(id)));
        const before = stripe.transfers.length;
        const stops = jest
          .spyOn(settlements, 'applyAdjustments')
          .mockRejectedValueOnce(new Error('the server stopped here'));
        await won(id).catch(() => undefined);
        stops.mockRestore();
        const row = { where: { stripe_dispute_id: `dp_${id}` } };
        expect(await prisma.chargeDispute.findUniqueOrThrow(row)).toMatchObject({ status: 'won' });
        expect((await share(id)).held).toBeGreaterThan(0); // the money step did not run
        await alert?.tellOwnerOfMissed(new Date());
        expect(await tries(id)).toEqual([]);

        await won(id); // Stripe sends the notice again
        await nextCheck();
        // Only the fee that Stripe kept stays held; a transfer back is smaller by it instead.
        expect((await share(id)).held).toBe(id === 'w-cut' ? 0 : FEE);
        expect(stripe.transfers.length - before).toBe(id === 'w-cut' ? 1 : 0);
        const text = await email(id, BACK + FEE_STAYS, 'Nothing.', ['Kim Vale', coach]);
        expect(await inbox(id)).toEqual([text]);
      },
    );

    it('two months of one plan are won, the first share goes back and the second is refused for good: the email never takes the one for the other', async () => {
      const coach = await newCoach('w-month-1');
      await sale('w-month-1', true, coach);
      const purchase = await prisma.clientPurchase.findUniqueOrThrow({
        where: { id: 'w-month-1' },
      });
      const second = { id: 'ch_w-month-2', amount: 10_000, fee: 320 };
      stripe.charges.set(second.id, makeCharge(second));
      await settlements.settleCharge({ purchase, charge_id: second.id });
      await opened('w-month-1')();
      await opened('w-month-2')();
      await won('w-month-1');
      const where = {
        settlement: { stripe_charge_id: second.id },
        kind: 'coach_reinstate' as const,
      };
      const sentBack = () => prisma.connectTransfer.findFirstOrThrow({ where });
      stripe.transferRefusals = 99;
      try {
        await won('w-month-2');
        for (let n = 0; n < 9 && (await sentBack()).status === 'pending'; n += 1) {
          stripe.expireIdempotencyKeys();
          await settlements.attemptTransferUnderLock(await sentBack());
        }
      } finally {
        stripe.transferRefusals = 0;
      }
      await nextCheck();
      // The transfer of the first month has this purchase id and a smaller amount: only the time tells.
      const metadata = { tgp_purchase_id: 'w-month-1', tgp_kind: 'coach_reinstate' };
      expect(stripe.transfers.slice(-1)).toMatchObject([{ amount: 5_960, metadata }]);
      const [text] = await inbox('w-month-2');
      expect(text).toContain('Still owed: $100.00 USD to the coach.');
      expect(text).toContain(
        'Look for a transfer from after this email with the text "TGP coach payout reinstated after dispute (purchase w-month-1)" and an amount of $100.00 USD or less.',
      );
      expect(await inbox('w-month-2')).toHaveLength(1);
    });

    it('Stripe gives its dispute fee back too, a later sale had paid the hold, and the transfer back gets no answer: the email names its amount', async () => {
      const coach = await newCoach('w-fee');
      await sale('w-fee', false, coach);
      await opened('w-fee')();
      await sale('w-fee-later', false, coach);
      stripe.transferNetworkFailures = 99;
      try {
        await dispute('w-fee', 'closed', 'won', 'w-fee', back, FEE, -FEE);
      } finally {
        stripe.transferNetworkFailures = 0;
      }
      const where = { purchase_id: 'w-fee', kind: 'coach_reinstate', status: 'pending' } as const;
      expect(await prisma.connectTransfer.findFirst({ where })).toMatchObject({
        amount_cents: 11_500,
      });
      expect(await tries('w-fee')).toEqual([]);
      const threeDays = 3 * 86_400_000 + 60_000;
      await alert?.tellOwnerOfMissed(new Date(Date.now() + threeDays));
      const texts = await inbox('w-fee');
      expect(texts).toHaveLength(1);
      expect(texts[0]).toContain('The server cannot tell if the coach has the whole share back.');
      expect(texts[0]).toContain(
        'Look for a transfer from after the dispute closed with the text "TGP coach payout reinstated after dispute (purchase w-fee)" and an amount of $115.00 USD or less.',
      );
    });


    // LO seat: what the owner reads and on which day.
    const HOUR = 3_600_000;
    const at = (h: number, m: number) => h + m / 60;
    const TIMES: Array<[string, number]> = [
      ['11:01', at(23, 59)],
      ['17:00', 18],
      ['22:59', at(12, 1)],
      ['23:01', at(11, 59)],
      ['10:59', at(0, 1)],
    ];
    const LIVES: Array<[string, RegExp, number[]]> = [
      ['taken at once', /The coach's share goes back/, [0, 0, 0, 0, 0]],
      ['refused for good', /Still owed: \$79\.80 USD/, [at(47, 59), 42, at(36, 1), at(35, 59), at(48, 1)]],
      ['never answered', /cannot tell/, [at(95, 59), 90, at(84, 1), at(83, 59), at(72, 1)]],
      ['not back at Stripe', /Still owed: \$100\.00 USD/, [at(23, 59), 18, at(12, 1), at(35, 59), at(24, 1)]],
    ];
    it.each(
      LIVES.flatMap(([what, text, hours], n) =>
        TIMES.map(([clock, first], k) => [clock, what, text, first, hours[k], `lo-t-${n}-${k}`] as const),
      ),
    )('LO won at %s UTC, the money %s', async (_clock, what, text, first, hours, id) => {
      const coach = await newCoach(id);
      await sale(id, false, coach);
      await opened(id)();
      if (what === 'refused for good') stripe.transferRefusals = 99;
      if (what === 'never answered') stripe.transferNetworkFailures = 99;
      let told: number | undefined;
      try {
        if (what === 'not back at Stripe') await dispute(id, 'closed', 'won', id, took, FEE);
        else await won(id);
        const row = await prisma.chargeDispute.findUniqueOrThrow({ where: { stripe_dispute_id: `dp_${id}` } });
        if ((await inbox(id)).length) told = 0;
        for (let day = 0; day < 5 && told === undefined; day += 1) {
          const h = first + 24 * day;
          if (what === 'refused for good' && h >= 29) {
            const where = { settlement: { stripe_charge_id: `ch_${id}` }, kind: 'coach_reinstate' as const };
            const back1 = () => prisma.connectTransfer.findFirstOrThrow({ where });
            for (let n = 0; n < 9 && (await back1()).status === 'pending'; n += 1) {
              stripe.expireIdempotencyKeys();
              await settlements.attemptTransferUnderLock(await back1());
            }
            expect((await back1()).status).toBe('failed');
          }
          await alert?.tellOwnerOfMissed(new Date(+row.closed_at! + h * HOUR));
          if ((await inbox(id)).length) told = h;
        }
      } finally {
        stripe.transferRefusals = 0;
        stripe.transferNetworkFailures = 0;
      }
      expect(told).toBeCloseTo(hours, 5);
      expect(told).toBeLessThanOrEqual(96);
      const got = await inbox(id);
      expect(got).toHaveLength(1);
      expect(got[0]).toMatch(text);
    });

    it('LO two months of one plan, the money of both is not back at Stripe: what tells the two emails apart', async () => {
      const coach = await newCoach('lo-two-1');
      await sale('lo-two-1', true, coach);
      const purchase = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: 'lo-two-1' } });
      const second = { id: 'ch_lo-two-2', amount: 10_000, fee: 320 };
      stripe.charges.set(second.id, makeCharge(second));
      await settlements.settleCharge({ purchase, charge_id: second.id });
      const months: Array<[string, string]> = [['lo-two-1', '2026-11-03'], ['lo-two-2', '2026-12-03']];
      for (const [name, day1] of months)
        await prisma.chargeSettlement.update({
          where: { stripe_charge_id: `ch_${name}` },
          data: { created_at: new Date(`${day1}T15:00:00Z`) },
        });
      for (const [name] of months) await opened(name)();
      for (const [name] of months) await dispute(name, 'closed', 'won', name, took, FEE);
      await nextCheck();
      const [one] = await inbox('lo-two-1');
      const [two] = await inbox('lo-two-2');
      console.log(`LO-OUT one: ${one}\nLO-OUT two: ${two}`);
      expect(one).not.toBe(two);
      // Everything but the day of the payment is the same, word for word.
      expect(one.replace('2026-11-03', 'DAY')).toBe(two.replace('2026-12-03', 'DAY'));
    });

    it('LO the mail service took the email and its answer was lost, the owner pays by hand: the next day the same words, and the payment by hand is older than they are', async () => {
      const coach = await newCoach('lo-again');
      await sale('lo-again', false, coach);
      await opened('lo-again')();
      await dispute('lo-again', 'closed', 'won', 'lo-again', took, FEE);
      const real = global.fetch;
      Object.assign(global, {
        fetch: async (url: string, init: { body: string; headers: Record<string, string> }) => {
          await Reflect.apply(real, global, [url, init]);
          throw new Error('socket closed after the mail service took it');
        },
      });
      const base = Date.now();
      await alert?.tellOwnerOfMissed(new Date(base + 13 * HOUR));
      Object.assign(global, { fetch: real });
      expect(await inbox('lo-again')).toHaveLength(1);
      // The owner pays by hand in the Dashboard: no text of the server, no row in our books.
      stripe.transfers.push({
        ...{ id: 'tr_by_hand', amount: 10_000, currency: 'usd', destination: `acct_${coach}` },
        ...{ source_transaction: undefined, transfer_group: null, metadata: {} },
        created: Math.floor((base + 15 * HOUR) / 1000),
      });
      await alert?.tellOwnerOfMissed(new Date(base + 37 * HOUR));
      const both = await inbox('lo-again');
      expect(both).toHaveLength(2);
      expect(both[1]).toBe(both[0]);
      expect(both[1]).toContain('Still owed: $100.00 USD to the coach.');
      expect(both[1]).toContain('a person has to pay $100.00 USD to the coach');
      expect(both[1]).toContain('Look for a transfer from after this email');
    });

    it('LO won twice over: a notice that comes again does not make an old win young', async () => {
      const coach = await newCoach('lo-young');
      await sale('lo-young', false, coach);
      await opened('lo-young')();
      await dispute('lo-young', 'closed', 'won', 'lo-young', took, FEE);
      const where = { stripe_dispute_id: 'dp_lo-young' };
      const old = new Date(Date.now() - 20 * HOUR);
      await prisma.chargeDispute.update({ where, data: { closed_at: old } });
      await dispute('lo-young', 'closed', 'won', 'lo-young', took, FEE); // Stripe sends it once more
      expect(await tries('lo-young')).toEqual([]);
      await alert?.tellOwnerOfMissed(new Date());
      expect((await inbox('lo-young')).join()).toContain('Still owed: $100.00 USD');
    });

    it('a plan that repeats: the day of the month that was disputed, not the day it was bought', async () => {
      await sale('w-plan', true);
      const month = { created_at: new Date('2026-12-03T23:30:00Z') };
      const bought = { created_at: new Date('2026-10-03T23:30:00Z') };
      await prisma.chargeSettlement.update({
        where: { stripe_charge_id: 'ch_w-plan' },
        data: month,
      });
      await prisma.clientPurchase.update({ where: { id: 'w-plan' }, data: bought });
      await opened('w-plan')();
      await won('w-plan');
      expect((await inbox('w-plan')).join()).toContain('Payment made on: 2026-12-03 (UTC)');
    });
  });
});
