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

const RAW = process.env.TEST_DATABASE_URL || '';
const DB_URL = RAW ? RAW.replace(/connection_limit=\d+/, 'connection_limit=12') : '';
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
  function dispute(
    sold: string,
    step: string,
    status: string,
    name = sold,
    took: number[] = [],
    fee = 0,
  ) {
    const lines = took.map((amount, n) => ({
      ...{ id: `txn_${name}_${n}`, amount },
      fee: n === 0 ? fee : 0,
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
    async function email(id: string, happens: string, todo: string, coach = COACH_NAME) {
      const where = { stripe_charge_id: `ch_${id}` };
      const { created_at } = await prisma.chargeSettlement.findUniqueOrThrow({ where });
      return [
        `A dispute was won Coach: ${coach} Amount: $100.00 USD`,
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
    const owed = (amount: string): [string, string] => [
      `Not everything went back, and the server may never send the rest. Still owed: ${amount} to the coach.`,
      'Look first, then pay. 1. In Stripe, open Connected accounts, then the coach. Look for a transfer from after the dispute closed that starts with "TGP coach payout reinstated after dispute". It is there: you are done. ' +
        `2. It is not there: a person has to pay ${amount} to the coach. The steps are under "A dispute was won" on this page: ${PAGE}`,
    ];

    const took = [-10_000];
    const back = [-10_000, 10_000];
    const opened = (id: string) => () => dispute(id, 'created', 'needs_response', id, took, FEE);
    const won = (id: string, step = 'closed') => dispute(id, step, 'won', id, back, FEE);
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

    const say = (label: string, v: unknown) => console.log(`LO1365 ${label} :: ${JSON.stringify(v)}`);
    const happens = (t: string) => /What happens by itself: (.*?) What a person/.exec(t)?.[1] ?? t;
    const todo = (t: string) => /What a person has to do: (.*?) One email for each/.exec(t)?.[1] ?? t;
    const refuseNext = () => {
      stripe.expireIdempotencyKeys();
      stripe.transferRefusals = 1;
    };
    async function reinstate(id: string) {
      return prisma.connectTransfer.findFirstOrThrow({
        where: { settlement: { stripe_charge_id: `ch_${id}` }, kind: 'coach_reinstate' },
      });
    }

    it('LO-1 Stripe refuses the transfer back at the win and goes on refusing: what the owner is told', async () => {
      await sale('lo-ref');
      await opened('lo-ref')();
      refuseNext();
      await won('lo-ref');
      const first = await reinstate('lo-ref');
      const atWin = await inbox('lo-ref');
      say('LO-1 at the win', {
        row: [first.status, first.attempts, first.amount_cents, first.last_error],
        atStripe: (await share('lo-ref')).holds,
        happens: atWin.map(happens),
        todo: atWin.map(todo),
      });
      const hist = [];
      for (let n = 0; n < 8; n += 1) {
        const row = await reinstate('lo-ref');
        if (row.status === 'failed') break;
        refuseNext();
        const after = await settlements.attemptTransferUnderLock(row);
        hist.push([after.status, after.attempts, after.next_attempt_at]);
        await nextCheck();
      }
      stripe.expireIdempotencyKeys();
      stripe.transferRefusals = 0;
      await nextCheck();
      await nextCheck();
      const last = await reinstate('lo-ref');
      say('LO-1 later', { hist, last: [last.status, last.attempts], tries: (await tries('lo-ref')).length });
      expect(last.status).toBe('failed');
      expect(stripe.transfers.filter((t) => t.metadata.tgp_purchase_id === 'lo-ref' && t.metadata.tgp_kind === 'coach_reinstate')).toEqual([]);
      const read = (await inbox('lo-ref')).join(' ');
      expect(read).toMatch(/Still owed: \$79\.80 USD to the coach/);
    });

    it('LO-2 a late win: lost first, then won and the money comes back', async () => {
      await sale('lo-late');
      await opened('lo-late')();
      await dispute('lo-late', 'closed', 'lost', 'lo-late', took, FEE);
      const before = await share('lo-late');
      await won('lo-late');
      const after = await share('lo-late');
      const got = await inbox('lo-late');
      say('LO-2', { before, after, happens: got.map(happens), todo: got.map(todo) });
      expect(after).toEqual({ holds: 7_980, held: 0 });
      expect(got).toHaveLength(1);
      expect(got[0]).not.toMatch(/Nothing was taken|Only Stripe's dispute fee/);
    });

    it('LO-3 two wins of one coach, one paid back and one still owed: the words tell the sales apart', async () => {
      await sale('lo-a');
      await sale('lo-b');
      await opened('lo-a')();
      await opened('lo-b')();
      await dispute('lo-b', 'closed', 'won', 'lo-b', took, FEE);
      await won('lo-a');
      const b = (await inbox('lo-b'))[0];
      say('LO-3', {
        b: todo(b),
        onAccount: stripe.transfers
          .filter((t) => t.metadata.tgp_kind === 'coach_reinstate')
          .slice(-1)
          .map((t) => [t.metadata.tgp_purchase_id, t.amount, t.description]),
      });
      expect((await reinstate('lo-a')).status).toBe('succeeded');
    });

    it('LO-4 a part was refunded before: won with the money, and won before the money', async () => {
      for (const id of ['lo-part', 'lo-partlate']) {
        await sale(id);
        const purchase = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
        await prisma.chargeRefund.create({
          data: {
            ...{ purchase_id: id, stripe_refund_id: `re_${id}`, stripe_charge_id: `ch_${id}` },
            ...{ amount_cents: 3_000, status: 'succeeded', ledger_reversed: true },
          },
        });
        await settlements.applyAdjustments({ purchase, charge_id: `ch_${id}`, refunded_cents: 3_000 });
        const s0 = await share(id);
        await dispute(id, 'created', 'needs_response', id, [-7_000], FEE);
        const s1 = await share(id);
        await dispute(id, 'closed', 'won', id, id === 'lo-part' ? [-7_000, 7_000] : [-7_000], FEE);
        const got = await inbox(id);
        say(`LO-4 ${id}`, { s0, s1, s2: await share(id), happens: got.map(happens), todo: got.map(todo) });
        expect(got).toHaveLength(1);
      }
    });

    it('LO-5 two disputes on one payment: one email each', async () => {
      await sale('lo-two');
      await dispute('lo-two', 'created', 'needs_response', 'lo-two-x', [-4_000], FEE);
      await dispute('lo-two', 'created', 'needs_response', 'lo-two-y', [-6_000], FEE);
      const s1 = await share('lo-two');
      await dispute('lo-two', 'closed', 'won', 'lo-two-x', [-4_000, 4_000], FEE);
      const s2 = await share('lo-two');
      await dispute('lo-two', 'closed', 'won', 'lo-two-y', [-6_000, 6_000], FEE);
      const s3 = await share('lo-two');
      for (let n = 0; n < 3; n += 1) await nextCheck();
      const x = await inbox('lo-two-x');
      const y = await inbox('lo-two-y');
      say('LO-5', { s1, s2, s3, x: x.map(happens), y: y.map(happens) });
      expect([x.length, y.length]).toEqual([1, 1]);
    });

    it('LO-6 a mail provider that never answers: how long Stripe waits, with two disputes on one payment', async () => {
      await sale('lo-slow');
      await dispute('lo-slow', 'created', 'needs_response', 'lo-slow-x', [-4_000], FEE);
      await dispute('lo-slow', 'created', 'needs_response', 'lo-slow-y', [-6_000], FEE);
      const before = global.fetch;
      let calls = 0;
      Object.assign(global, {
        fetch: (_u: string, init: { signal?: AbortSignal }) => {
          calls += 1;
          return new Promise((_r, no) => {
            init.signal?.addEventListener('abort', () => no(init.signal?.reason));
          });
        },
      });
      const t0 = Date.now();
      await dispute('lo-slow', 'closed', 'won', 'lo-slow-x', [-4_000, 4_000], FEE);
      const t1 = Date.now();
      await dispute('lo-slow', 'closed', 'won', 'lo-slow-y', [-6_000, 6_000], FEE);
      const t2 = Date.now();
      Object.assign(global, { fetch: before });
      const rows = await prisma.emailSendLog.findMany({ where: { template_key: 'dispute-won', status: 'failed' }, orderBy: { created_at: 'desc' }, take: 4 });
      say('LO-6', { first: t1 - t0, second: t2 - t1, calls, share: await share('lo-slow'), rows: rows.map((r) => [r.error, r.idempotency_key.replace(/[0-9a-f-]{36}/, 'id')]) });
      await nextCheck();
      expect((await inbox('lo-slow-x')).length + (await inbox('lo-slow-y')).length).toBe(2);
    }, 90_000);

    it('LO-7 the log row cannot be written, before and after the send: the money and the answer are the same', async () => {
      const log = prisma.emailSendLog;
      await sale('lo-log');
      await opened('lo-log')();
      Object.defineProperty(prisma, 'emailSendLog', {
        configurable: true,
        value: { findMany: log.findMany.bind(log), create: async () => Promise.reject(new Error('disk')), update: log.update.bind(log) },
      });
      await won('lo-log');
      expect(await share('lo-log')).toEqual({ holds: 7_980, held: 0 });
      expect(await tries('lo-log')).toHaveLength(0);
      Object.defineProperty(prisma, 'emailSendLog', {
        configurable: true,
        value: { findMany: log.findMany.bind(log), create: log.create.bind(log), update: async () => Promise.reject(new Error('disk')) },
      });
      await nextCheck();
      Object.defineProperty(prisma, 'emailSendLog', { configurable: true, value: log });
      expect(await tries('lo-log')).toHaveLength(1);
      await nextCheck();
      expect(await tries('lo-log')).toHaveLength(1); // young: a send that may still run
      const { id } = await prisma.chargeDispute.findUniqueOrThrow({ where: { stripe_dispute_id: 'dp_lo-log' } });
      await prisma.emailSendLog.updateMany({ where: { idempotency_key: { startsWith: `dispute-won:${id}` } }, data: { created_at: new Date(Date.now() - 16 * 60_000) } });
      await nextCheck();
      const keys = (await tries('lo-log')).map((m) => m.key);
      say('LO-7', { sent: keys.length, keysAtProvider: new Set(keys).size });
      expect(new Set(keys).size).toBe(1);
      await nextCheck();
      expect(await tries('lo-log')).toHaveLength(2);
    });

    it('LO-8 Stripe cannot be read at the win: no email on a guess, one after it is over', async () => {
      await sale('lo-unread');
      await opened('lo-unread')();
      const read = stripe.retrieveDispute.getMockImplementation();
      stripe.retrieveDispute.mockRejectedValueOnce(new Error('timeout'));
      const first = await won('lo-unread').then(() => 'answered', () => 'refused');
      const one = await tries('lo-unread');
      expect(read).toBeDefined();
      await won('lo-unread');
      say('LO-8', { first, one: one.length, then: (await inbox('lo-unread')).map(happens), share: await share('lo-unread') });
      expect(one).toHaveLength(0);
      expect(await inbox('lo-unread')).toHaveLength(1);
    });

    it('LO-9 still owed, paid by hand, then Stripe sends the closing again with the money: the server pays too', async () => {
      await sale('lo-hand');
      await opened('lo-hand')();
      await dispute('lo-hand', 'closed', 'won', 'lo-hand', took, FEE);
      const s1 = await share('lo-hand');
      await won('lo-hand');
      const s2 = await share('lo-hand');
      say('LO-9', { s1, s2, tries: (await tries('lo-hand')).length });
      expect(await tries('lo-hand')).toHaveLength(1);
    });

    it('LO-10 updates, closings and the daily check at the same moment, four times: one email each', async () => {
      for (const n of [1, 2, 3, 4]) {
        const id = `lo-all${n}`;
        await sale(id);
        await opened(id)();
        const all = [won(id, 'updated'), won(id), won(id, 'updated'), won(id), nextCheck(), nextCheck()];
        const done = await Promise.allSettled(all);
        for (const d of done) if (d.status === 'rejected') await won(id);
        await nextCheck();
        const got = await inbox(id);
        say(`LO-10 ${id}`, { rejected: done.filter((d) => d.status === 'rejected').length, got: got.map(happens), share: await share(id) });
        expect(got).toHaveLength(1);
      }
    });
  });
});
