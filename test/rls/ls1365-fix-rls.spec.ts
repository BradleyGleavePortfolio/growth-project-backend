jest.mock('../../src/checkout/dispute-won-alert.service', () => jest.requireActual('../../src/checkout/ls-fix'));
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
const DB_URL = RAW.replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(120_000);
const liveDescribe = DB_URL ? describe : describe.skip;
const [CLIENT, COACH, PKG, SUB] = ['l124-client', 'l124-coach', 'l124-pkg', 'sub_l124'];
const COACH_NAME = 'Sam Rivers';
const ACCOUNT = { coach_user_id: COACH, stripe_account_id: 'acct_icb', charges_enabled: true };
const PERIOD_END = Math.floor(Date.now() / 1000) + 30 * 86_400;

liveDescribe('LS-1365 FIX TRIED', () => {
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
  let AlertClass: any;
  let mailer: EmailService;
  let orchestrator: TransferOrchestratorService;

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
    AlertClass = Alert;
    mailer = email;
    orchestrator = transfers;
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

  describe('mail', () => {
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
    let provider: 'up' | 'down' | 'hang' = 'up';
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
        init: { body: string; headers: Record<string, string>; signal?: AbortSignal },
      ) => {
        if (provider === 'hang') {
          await new Promise((_ok, no) => {
            const t = setTimeout(() => no(new Error('60 seconds')), 60_000);
            init.signal?.addEventListener('abort', () => {
              clearTimeout(t);
              no(new Error('aborted'));
            });
          });
        }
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

    const say = (label: string, value: unknown) =>
      process.stdout.write(`LSFIX ${label}: ${JSON.stringify(value)}\n`);
    async function rows(id: string) {
      const of = { settlement: { stripe_charge_id: `ch_${id}` } };
      const orderBy = { created_at: 'asc' as const };
      const sent = await prisma.connectTransfer.findMany({ where: of, orderBy });
      const held = await prisma.payeeRecovery.findMany({ where: of, orderBy });
      return {
        transfers: sent.map(
          (t) =>
            `${t.kind} ${t.status} ${t.amount_cents} back ${t.reversed_amount_cents} netted ${t.netted_recovery_cents}`,
        ),
        holds: held.map((r) => `${r.status} ${r.amount_cents} collected ${r.collected_cents}`),
      };
    }
    async function shop(id: string, name: string) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name },
      });
      await prisma.connectAccount.create({
        data: { coach_user_id: id, stripe_account_id: `acct_${id}`, charges_enabled: true },
      });
    }

    it('F1 the transfer back is refused, then fails for good: the owner is told what is owed', async () => {
      await shop('co-f1', 'Alex Stone');
      await sale('f1', false, 'co-f1');
      await opened('f1')();
      stripe.transferRefusals = 99;
      await won('f1');
      say('F1 at the win', { rows: await rows('f1'), inbox: await inbox('f1') });
      const clock = orchestrator.clock;
      try {
        for (let n = 1; n <= 8; n += 1) {
          orchestrator.clock = () => new Date(Date.now() + n * 26 * 3_600_000);
          stripe.expireIdempotencyKeys();
          const back1 = await prisma.connectTransfer.findFirstOrThrow({
            where: { settlement: { stripe_charge_id: 'ch_f1' }, kind: 'coach_reinstate' },
          });
          if (back1.status !== 'pending') break;
          await settlements.attemptTransferUnderLock(back1);
        }
      } finally {
        orchestrator.clock = clock;
        stripe.transferRefusals = 0;
      }
      await nextCheck();
      await nextCheck();
      say('F1 two checks later', { rows: await rows('f1'), tries: (await tries('f1')).length });
      expect((await inbox('f1')).join('\n')).toContain('Still owed: $79.80 USD to the coach');
    });

    it('F2 the share was only held; won is heard before the money is back, the closing with it: nobody is asked to pay', async () => {
      await shop('co-f2', 'Robin Hale');
      await sale('f2', false, 'co-f2');
      stripe.failReversals = true;
      await opened('f2')();
      stripe.failReversals = false;
      say('F2 opened', await rows('f2'));
      await dispute('f2', 'updated', 'won', 'f2', took, FEE);
      await won('f2');
      await nextCheck();
      say('F2 end', { rows: await rows('f2'), inbox: await inbox('f2') });
      expect(stripe.netTo('acct_co-f2')).toBe(9_480);
      expect((await inbox('f2')).join('\n')).not.toMatch(/a person has to pay/);
    });

    it('F2b the same with a share that was sent back by the coach', async () => {
      await shop('co-f2b', 'Kim Vale');
      await sale('f2b', false, 'co-f2b');
      await opened('f2b')();
      await dispute('f2b', 'updated', 'won', 'f2b', took, FEE);
      await won('f2b');
      say('F2b end', { rows: await rows('f2b'), inbox: await inbox('f2b') });
      expect((await inbox('f2b')).join('\n')).not.toMatch(/a person has to pay/);
    });

    it('F2c the coach owes on another sale: the share that comes back is netted, no transfer exists', async () => {
      await shop('co-f2c', 'Lee Ford');
      await sale('f2c', false, 'co-f2c');
      await opened('f2c')();
      await sale('f2c-debt', false, 'co-f2c');
      stripe.failReversals = true;
      await opened('f2c-debt')();
      stripe.failReversals = false;
      await dispute('f2c', 'updated', 'won', 'f2c', took, FEE);
      const before = stripe.transfers.length;
      await won('f2c');
      say('F2c end', { rows: await rows('f2c'), inbox: await inbox('f2c') });
      expect(stripe.transfers.length).toBe(before);
      expect((await inbox('f2c')).join('\n')).not.toMatch(/a person has to pay/);
    });

    it('L3 lost, then the bank changes it to won: the share went back and the email says so', async () => {
      await shop('co-l3', 'Noa Reed');
      await sale('l3', false, 'co-l3');
      await opened('l3')();
      await dispute('l3', 'closed', 'lost', 'l3', took, FEE);
      await won('l3');
      say('L3 end', { rows: await rows('l3'), inbox: await inbox('l3') });
      expect(await inbox('l3')).toHaveLength(1);
      expect((await inbox('l3'))[0]).toContain(BACK);
    });

    it('L4 the daily check of two machines and two notices at the same moment, ten times: one email each', async () => {
      const second = new PrismaService({ datasources: { db: { url: DB_URL } } });
      const alert2: any = Reflect.construct(AlertClass, [second, Reflect.construct(EmailService, [second, Reflect.get(mailer, 'config')])]);
      await shop('co-l4', 'Ira Moss');
      const seen: number[] = [];
      try {
        for (let n = 0; n < 10; n += 1) {
          const id = `l4-${n}`;
          await sale(id, false, 'co-l4');
          await opened(id)();
          const stopped = jest.spyOn(disputes, 'deliverPayoutNotices').mockResolvedValueOnce(undefined);
          await won(id);
          stopped.mockRestore();
          const now = new Date();
          await Promise.all([
            alert?.tellOwnerOfMissed(now),
            alert2.tellOwnerOfMissed(now),
            Reflect.get(alert as object, 'tellOwner').call(alert, `ch_${id}`),
            alert2.tellOwner(`ch_${id}`),
          ]);
          seen.push((await tries(id)).length);
        }
      } finally {
        await second.$disconnect();
      }
      say('L4', seen);
      expect(seen).toEqual(Array(10).fill(1));
    }, 120_000);

    it('L5 two disputes on one payment, and two shops: one email for each dispute', async () => {
      await shop('co-l5a', 'Ann Pike');
      await shop('co-l5b', 'Ben Cole');
      await sale('l5a', false, 'co-l5a');
      await sale('l5b', false, 'co-l5b');
      const half = (name: string, step: string, status: string, lines: number[]) =>
        dispute('l5a', step, status, name, lines, FEE);
      await half('l5a-1', 'created', 'needs_response', [-5_000]);
      await half('l5a-2', 'created', 'needs_response', [-5_000]);
      say('L5 both open', await rows('l5a'));
      await half('l5a-1', 'closed', 'won', [-5_000, 5_000]);
      say('L5 first won', { rows: await rows('l5a'), one: await inbox('l5a-1') });
      await half('l5a-2', 'closed', 'won', [-5_000, 5_000]);
      say('L5 second won', { rows: await rows('l5a'), two: await inbox('l5a-2') });
      await opened('l5b')();
      await won('l5b');
      await nextCheck();
      expect(await inbox('l5a-1')).toHaveLength(1);
      expect(await inbox('l5a-2')).toHaveLength(1);
      expect(await inbox('l5b')).toEqual([await email('l5b', BACK + FEE_STAYS, 'Nothing.', 'Ben Cole')]);
    });

    it('L6 a part refund before the dispute, won with and without the money back', async () => {
      for (const id of ['l6', 'l6-late']) {
        await shop(`co-${id}`, 'Gus Lane');
        await sale(id, false, `co-${id}`);
        const refund = { id: `re_${id}`, amount: 3_000, status: 'succeeded' };
        stripe.charges.get(`ch_${id}`)!.amount_refunded = 3_000;
        const charge = { id: `ch_${id}`, amount: 10_000, amount_refunded: 3_000 };
        await post('charge.refunded', { ...charge, refunds: { data: [refund] } });
        await dispute(id, 'created', 'needs_response', id, [-7_000], FEE);
        await dispute(id, 'closed', 'won', id, id === 'l6' ? [-7_000, 7_000] : [-7_000], FEE);
        say(id, { rows: await rows(id), inbox: await inbox(id) });
      }
      // 100 - 30 - 3.20 - 2 - 15 = 49.80
      expect(stripe.netTo('acct_co-l6')).toBe(4_980);
      expect((await inbox('l6-late')).join()).toContain('Still owed: $70.00 USD to the coach');
    });

    it('L7 the mail provider hangs for 60 seconds: the money and the answer are the same, 8 seconds later', async () => {
      await shop('co-l7', 'Uma West');
      await sale('l7', false, 'co-l7');
      await opened('l7')();
      provider = 'hang';
      const t0 = Date.now();
      await won('l7');
      const took7 = Date.now() - t0;
      provider = 'up';
      say('L7', { ms: took7, rows: await rows('l7') });
      expect(took7).toBeLessThan(12_000);
      expect(await share('l7')).toEqual({ holds: 7_980, held: 0 });
      await nextCheck();
      expect(await inbox('l7')).toHaveLength(1);
    }, 90_000);

    it('L8 the log row cannot be written, or cannot be finished: the money is the same, one message at the provider', async () => {
      await prisma.$executeRawUnsafe(
        `CREATE OR REPLACE FUNCTION ls_no() RETURNS trigger AS $$ BEGIN RAISE EXCEPTION 'no'; END $$ LANGUAGE plpgsql`,
      );
      for (const when of ['INSERT', 'UPDATE']) {
        const id = `l8-${when.toLowerCase()}`;
        await shop(`co-${id}`, 'Pat Dunn');
        await sale(id, false, `co-${id}`);
        await opened(id)();
        await prisma.$executeRawUnsafe(
          `CREATE TRIGGER ls_no BEFORE ${when} ON "EmailSendLog" FOR EACH ROW EXECUTE FUNCTION ls_no()`,
        );
        try {
          await won(id);
        } finally {
          await prisma.$executeRawUnsafe('DROP TRIGGER ls_no ON "EmailSendLog"');
        }
        expect(await share(id)).toEqual({ holds: 7_980, held: 0 });
        await prisma.$executeRaw`UPDATE "EmailSendLog" SET created_at = created_at - interval '16 minutes' WHERE status = 'sending'`;
        await nextCheck();
        const all = await tries(id);
        say(id, { tries: all.length, keys: new Set(all.map((m) => m.key)).size });
        expect(new Set(all.map((m) => m.key)).size).toBe(1);
      }
    });

    it('L10 the coach deleted the account while the dispute was open: the owner can tell which coach', async () => {
      await shop('co-l10', 'Eve Hart');
      await sale('l10', false, 'co-l10');
      await opened('l10')();
      // account-deletion.service.ts:851 writes this; the Stripe account row is kept.
      await prisma.user.update({
        where: { id: 'co-l10' },
        data: { name: 'Deleted user', email: 'deleted-co-l10@example.test', deleted_at: new Date() },
      });
      await dispute('l10', 'closed', 'won', 'l10', took, FEE);
      say('L10', await inbox('l10'));
      expect((await inbox('l10')).join()).toContain('co-l10');
    });

    it('L11 a question that becomes a dispute under the same id and is won: one email', async () => {
      await shop('co-l11', 'Ida Fox');
      await sale('l11', false, 'co-l11');
      await dispute('l11', 'created', 'warning_needs_response');
      await dispute('l11', 'closed', 'warning_closed');
      expect(await tries('l11')).toEqual([]);
      await dispute('l11', 'updated', 'needs_response', 'l11', took, FEE);
      await won('l11', 'updated');
      await won('l11');
      await nextCheck();
      expect(await inbox('l11')).toEqual([await email('l11', BACK + FEE_STAYS, 'Nothing.', 'Ida Fox')]);
    });

    it('L12 Stripe cannot be read at the win: no email from a half state, one email in the end', async () => {
      await shop('co-l12', 'Max Hill');
      await sale('l12', false, 'co-l12');
      await opened('l12')();
      stripe.retrieveDispute.mockRejectedValueOnce(new Error('down'));
      await expect(won('l12')).rejects.toBeDefined();
      const atOnce = (await tries('l12')).length;
      await won('l12');
      say('L12', { atOnce, inbox: await inbox('l12') });
      expect(atOnce).toBe(0);
      await nextCheck();
      expect(await inbox('l12')).toHaveLength(1);
    });

    it('L14 200 newer wins that were told hide an older one that was not', async () => {
      await shop('co-l14', 'Joy Webb');
      await sale('l14', false, 'co-l14');
      await opened('l14')();
      const stopped = jest.spyOn(disputes, 'deliverPayoutNotices').mockResolvedValueOnce(undefined);
      await won('l14');
      stopped.mockRestore();
      const ids = Array.from({ length: 200 }, (_x, n) => `l14-row-${n}`);
      await prisma.chargeDispute.createMany({
        data: ids.map((id) => ({
          ...{ id, purchase_id: 'l14', stripe_dispute_id: `dp_${id}`, stripe_charge_id: 'ch_none' },
          ...{ amount_cents: 1, status: 'won', updated_at: new Date(Date.now() + 60_000) },
        })),
      });
      await prisma.emailSendLog.createMany({
        data: ids.map((id) => ({
          ...{ idempotency_key: `dispute-won:${id}`, template_key: 'dispute-won' },
          ...{ recipient_email: OWNER, status: 'sent' },
        })),
      });
      await alert?.tellOwnerOfMissed(new Date());
      say('L14', (await tries('l14')).length);
      expect(await inbox('l14')).toHaveLength(1);
    });
  });
});
