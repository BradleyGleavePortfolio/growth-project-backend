// MONEY-WEBHOOK-124 B-WH-1 on real PostgreSQL (mwb-3-live-tests, gated on MWB3_TEST_DATABASE_URL).
// A client's plan was granted once, then locked for an unpaid renewal; the client pays. The
// real BillingService -> CheckoutWebhookHandlerService -> PurchaseFanoutService path must
// give access back on that delivery. Before the fix the repeat grant's coach-alert marker
// INSERT raised a unique violation inside the webhook transaction, PostgreSQL aborted it,
// and every Stripe delivery failed (25P02), so the client paid and stayed locked out.
// INQUIRY-CLOSED-BE (second block): a bank question or dispute on a sale, as signed Stripe events.
// DISPUTE-WON-ALERT-BE (in the second block): the email to the TGP owner when one of them is won.
import { readFileSync } from 'fs';
import { join } from 'path';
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

const DB_URL = (process.env.TEST_DATABASE_URL || '').replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(240_000);
const liveDescribe = DB_URL ? describe : describe.skip;
const [CLIENT, COACH, PKG, SUB] = ['l124-client', 'l124-coach', 'l124-pkg', 'sub_l124'];
const COACH_NAME = 'Sam Rivers';
const ACCOUNT = { coach_user_id: COACH, stripe_account_id: 'acct_icb', charges_enabled: true };
const PERIOD_END = Math.floor(Date.now() / 1000) + 30 * 86_400;

liveDescribe('LS-1365-2 attack', () => {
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
  let orchestrator: TransferOrchestratorService;
  let AlertClass: any;
  let mailer: EmailService;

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
    orchestrator = transfers;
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
      `Look first, then pay. 1. In Stripe, open Connected accounts, then the coach. Look for a transfer from after the dispute closed with the text "TGP coach payout reinstated after dispute (purchase ${id})" and an amount of ${amount} or less. Another id is another sale, and one transfer counts for one dispute only. It is there: you are done. ` +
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

    const H = 3_600_000;
    const say = (label: string, value: unknown) =>
      process.stdout.write(`LS2b| ${label}: ${JSON.stringify(value)}\n`);
    const kindOf = (text: string) =>
      /cannot tell/.test(text)
        ? 'T4'
        : /Still owed: (\$[\d.]+)/.test(text)
          ? `T3 ${/Still owed: (\$[\d.]+)/.exec(text)?.[1]}`
          : /goes back to the coach/.test(text)
            ? 'T2'
            : 'T1';
    async function shop(id: string) {
      const coach = `co-${id}`;
      const address = `${coach}@example.test`;
      await prisma.user.create({
        data: { id: coach, supabase_id: coach, email: address, name: `Shop ${id}` },
      });
      const account = { stripe_account_id: `acct_${coach}`, charges_enabled: true };
      await prisma.connectAccount.create({ data: { coach_user_id: coach, ...account } });
      return coach;
    }
    async function rows(id: string) {
      const where = { purchase_id: id };
      const orderBy = { created_at: 'asc' as const };
      const sale = await prisma.chargeSettlement.findFirstOrThrow({ where });
      const sent = await prisma.connectTransfer.findMany({ where, orderBy });
      const held = await prisma.payeeRecovery.findMany({ where: { settlement: where }, orderBy });
      const slices = await prisma.splitLedgerEntry.findMany({ where, orderBy: { kind: 'asc' } });
      const told = await prisma.payoutAdjustmentNotice.findMany({
        where: { settlement: where },
        orderBy,
      });
      return {
        sale: [sale.status, sale.dispute_withdrawn_cents, sale.dispute_fee_cents, sale.target_coach_net_cents],
        flagged: !!sale.reconcile_requested_at,
        transfers: sent.map((t) =>
          [t.kind, t.status, t.amount_cents, t.reversed_amount_cents, t.netted_recovery_cents, t.attempts].join(' '),
        ),
        holds: held.map((r) => `${r.status} ${r.amount_cents} ${r.collected_cents}`),
        slices: slices.map((s) => `${s.kind} ${s.status} ${s.amount_cents} ${s.reversed_cents}`),
        notices: told.map((n) => `${n.event} ${n.held_cents} ${n.reinstated_cents}`),
        stripe: stripe.transfers
          .filter((t) => t.metadata?.tgp_purchase_id === id)
          .map((t) => t.amount),
      };
    }
    type How = 'ok' | 'once' | 'six' | 'never' | 'blind' | 'lost';
    function start(how: How) {
      Object.assign(stripe, {
        transferRefusals: how === 'once' ? 1 : how === 'six' ? 9_999 : 0,
        transferNetworkFailures: how === 'never' || how === 'blind' ? 9_999 : 0,
        transferResponsesLost: how === 'lost' ? 1 : 0,
        failListTransfers: how === 'blind' || how === 'lost',
      });
    }
    const calm = () => {
      start('ok');
      orchestrator.clock = () => new Date();
    };
    afterEach(calm);
    /**
     * The days after a win, minute by minute as production has them: the sweep each 15 minutes, the
     * daily check at 11:00, Stripe forgetting a used key after 24 hours.
     */
    async function days(id: string, how: How, untilCheck: number, win: () => Promise<void>) {
      const t0 = Date.now();
      let now = t0;
      let born = t0;
      orchestrator.clock = () => new Date(now);
      start(how);
      await win();
      const mail: Array<[string, number]> = [];
      const status: string[] = [];
      const note = async () => {
        const got = await inbox(id);
        for (const text of got.slice(mail.length)) {
          mail.push([kindOf(text), Math.round(((now - t0) / H) * 100) / 100]);
          const last = (await rows(id)).transfers.pop() ?? '';
          status.push(last.split(' ').slice(0, 2).join(' '));
        }
      };
      await note();
      const first = t0 + untilCheck * H;
      for (let n = -Math.floor((untilCheck * 60) / 15); n <= 96 * 5; n += 1) {
        now = first + n * 15 * 60_000;
        if (now <= t0) continue;
        if (now - t0 >= 30 * H && how === 'lost') stripe.failListTransfers = false;
        if (n % 96 === 0) {
          await alert?.tellOwnerOfMissed(new Date(now));
          await note();
        }
        const due = (await orchestrator.findDueTransfers(new Date(now), 500)).filter(
          (t) => t.purchase_id === id,
        );
        if (due.length > 0 && now - born >= 24 * H) {
          stripe.expireIdempotencyKeys();
          born = now;
        }
        for (const row of due) await settlements.attemptTransferUnderLock(row);
      }
      calm();
      return { mail, status, end: await rows(id) };
    }
    const TIMES = [0.25, 6, 18, 23.75];

    it.each<[How, string, number, number]>([
      ['ok', 'T2', 0, 0],
      ['once', 'T2', 29, 55],
      ['six', 'T3 $79.80', 29, 55],
      ['never', 'T4', 72, 96],
      ['blind', 'T4', 72, 96],
      ['lost', 'T2', 0, 55],
    ])('A %s: one email, %s, on the right day, and the money rows as without the email', async (how, kind, from, to) => {
      const seen: unknown[] = [];
      for (const [n, wait] of TIMES.entries()) {
        const id = `a-${how}-${n}`;
        await sale(id, false, await shop(id));
        await opened(id)();
        const got = await days(id, how, wait, () => won(id));
        seen.push([wait, got.mail, got.status]);
        say(`A ${how} ${wait}h`, { mail: got.mail, status: got.status, end: got.end.transfers });
        if (n === 1) {
          const ctl = `${id}-ctl`;
          await sale(ctl, false, await shop(ctl));
          await opened(ctl)();
          const wired = disputes as unknown as { wonAlert?: unknown };
          const was = wired.wonAlert;
          const daily = alert;
          wired.wonAlert = undefined;
          alert = undefined;
          const plain = await days(ctl, how, wait, () => won(ctl)).finally(() => {
            wired.wonAlert = was;
            alert = daily;
          });
          expect(plain.mail).toEqual([]);
          expect(got.end).toEqual(plain.end);
          say(`A ${how} rows with and without the email are the same`, got.end);
        }
        expect(got.mail.map(([k]) => k)).toEqual([kind]);
        expect(got.mail[0][1]).toBeGreaterThanOrEqual(from);
        expect(got.mail[0][1]).toBeLessThanOrEqual(to);
      }
      say(`A ${how}`, seen);
    });

    it.each<[How, string]>([
      ['six', 'T3 $79.80'],
      ['never', 'T4'],
    ])('B lost first, won 20 days later, transfer back %s: %s', async (how, kind) => {
      const id = `b-${how}`;
      await sale(id, false, await shop(id));
      await opened(id)();
      await dispute(id, 'closed', 'lost', id, took, FEE);
      await prisma.chargeDispute.update({
        where: { stripe_dispute_id: `dp_${id}` },
        data: { closed_at: new Date(Date.now() - 20 * 24 * H) },
      });
      const got = await days(id, how, 6, () => won(id));
      say(`B ${how}`, got);
      expect(got.mail.map(([k]) => k)).toEqual([kind]);
      expect(got.mail[0][1]).toBeGreaterThan(how === 'six' ? 29 : 72);
    });

    it('B an inquiry that closed 20 days before, then a dispute under the same id, never answered: T4 after three days', async () => {
      const id = 'b-inq';
      await sale(id, false, await shop(id));
      await dispute(id, 'created', 'warning_needs_response', id, []);
      await dispute(id, 'closed', 'warning_closed', id, []);
      await prisma.chargeDispute.update({
        where: { stripe_dispute_id: `dp_${id}` },
        data: { closed_at: new Date(Date.now() - 20 * 24 * H) },
      });
      await opened(id)();
      const got = await days(id, 'never', 6, () => won(id));
      say('B inquiry', got);
      expect(got.mail.map(([k]) => k)).toEqual(['T4']);
      expect(got.mail[0][1]).toBeGreaterThan(72);
    });

    it.each<[How, string]>([
      ['once', 'T1'],
      ['six', 'T3 $94.80'],
    ])("C the sale's own first transfer still waits when a win is heard first, %s: %s", async (how, kind) => {
      const id = `c-${how}`;
      const coach = await shop(id);
      const got = await days(id, how, 6, async () => {
        await sale(id, false, coach);
        await dispute(id, 'closed', 'won', id, back, 0);
      });
      say(`C ${how}`, got);
      expect(got.mail.map(([k]) => k)).toEqual([kind]);
    });

    it('D after "Still owed" for a transfer that failed for good, the same win again moves no money and sends no email', async () => {
      const id = 'd-again';
      await sale(id, false, await shop(id));
      await opened(id)();
      const got = await days(id, 'six', 6, () => won(id));
      expect(got.mail.map(([k]) => k)).toEqual(['T3 $79.80']);
      stripe.expireIdempotencyKeys();
      for (const step of ['updated', 'closed', 'funds_reinstated']) await won(id, step);
      await nextCheck();
      const end = await rows(id);
      say('D', end);
      expect(end.stripe.filter((a) => a === 7_980)).toEqual([]);
      expect(await inbox(id)).toHaveLength(1);
    });

    it.each(['sent back', 'only held'])(
      'E the server stops after the win is written and before the money step, and 11:00 comes before Stripe sends it again (share %s): nobody is asked to pay money that comes by itself',
      async (how) => {
        const id = how === 'only held' ? 'e-held' : 'e-sent';
        await sale(id, false, await shop(id));
        if (how === 'only held') stripe.failReversals = true;
        await opened(id)().finally(() => (stripe.failReversals = false));
        const dies = jest
          .spyOn(settlements, 'applyAdjustments')
          .mockRejectedValueOnce(new Error('the process ended here'));
        await won(id).catch(() => undefined);
        dies.mockRestore();
        await alert?.tellOwnerOfMissed(new Date());
        const at11 = await inbox(id);
        const before = stripe.transfers.length;
        await won(id); // Stripe sends the notice again
        const end = await rows(id);
        await alert?.tellOwnerOfMissed(new Date(Date.now() + 24 * H));
        say(`E ${how}`, { inTheEnd: (await inbox(id)).map(kindOf), at11: at11.map(kindOf), sent: stripe.transfers.length - before, end });
        expect(at11.map(kindOf)).toEqual([]);
      },
    );

    it.each([
      ['a second under 24 hours', 24 * H - 1_000],
      ['a second over 24 hours', 24 * H + 1_000],
    ])(
      'F the daily check sends "Still owed", the answer of the mail provider is lost, the next daily check comes %s later: one email',
      async (_case, gap) => {
        const id = gap > 24 * H ? 'f-over' : 'f-under';
        await sale(id, false, await shop(id));
        await opened(id)();
        await dispute(id, 'closed', 'won', id, took, FEE); // before the money is back
        // The provider keeps a key for 24 hours; the first answer is lost after it took the email.
        let now = Date.now();
        const keys = new Map<string, number>();
        const delivered: string[] = [];
        let lose = true;
        Object.assign(global, {
          fetch: async (_u: string, init: { body: string; headers: Record<string, string> }) => {
            const key = init.headers['Idempotency-Key'];
            const at = keys.get(key);
            if (at === undefined || now - at >= 24 * H) {
              keys.set(key, now);
              delivered.push(kindOf(words(JSON.parse(init.body).html)));
            }
            if (lose) {
              lose = false;
              throw new Error('socket closed');
            }
            return new Response('{"id":"mail-1"}', { status: 200 });
          },
        });
        const only = (mine: string) =>
          prisma.chargeDispute.findMany({ where: { stripe_dispute_id: { not: `dp_${mine}` } } });
        for (const d of await only(id)) {
          await prisma.emailSendLog.upsert({
            where: { idempotency_key: `dispute-won:${d.id}` },
            create: {
              ...{ idempotency_key: `dispute-won:${d.id}`, template_key: 'dispute-won' },
              ...{ recipient_email: OWNER, status: 'sent' },
            },
            update: { status: 'sent' },
          });
        }
        await alert?.tellOwnerOfMissed(new Date(now));
        now += gap;
        await alert?.tellOwnerOfMissed(new Date(now));
        now += 24 * H;
        await alert?.tellOwnerOfMissed(new Date(now));
        say(`F ${_case}`, delivered);
        expect(delivered).toEqual(['T3 $100.00']);
      },
    );

    it('G two months of one plan are won, one share goes back and one is refused for good: what step 1 finds', async () => {
      const id = 'g-plan';
      const coach = await shop(id);
      await sale(id, true, coach);
      const purchase = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
      stripe.charges.set('ch_g-two', makeCharge({ id: 'ch_g-two', amount: 10_000, fee: 320 }));
      await settlements.settleCharge({ purchase, charge_id: 'ch_g-two' });
      await opened(id)();
      await opened('g-two')();
      await won(id);
      const one = await inbox(id);
      start('six');
      await won('g-two');
      for (let n = 0; n < 9; n += 1) {
        stripe.expireIdempotencyKeys();
        const row = await prisma.connectTransfer.findFirst({
          where: { purchase_id: id, status: 'pending' },
        });
        if (row) await settlements.attemptTransferUnderLock(row);
      }
      calm();
      await nextCheck();
      const two = await inbox('g-two');
      const there = stripe.transfers.filter(
        (t) => t.metadata?.tgp_purchase_id === id && t.metadata?.tgp_kind === 'coach_reinstate',
      );
      say('G', { one: one.map(kindOf), two, there: there.map((t) => t.amount) });
      expect(two.map(kindOf)).toEqual(['T3 $100.00']);
      // What step 1 asks for: this text with this id, and this amount or less.
      const most = 10_000;
      const passes = there.filter((t) => t.amount <= most).length;
      say('G transfers of the other month that pass step 1', passes);
      expect(passes).toBe(0);
    });

    it('J the sale is refunded in full while the transfer back waits, and then it fails for good', async () => {
      const id = 'j-refund';
      await sale(id, false, await shop(id));
      await opened(id)();
      const got = await days(id, 'six', 6, async () => {
        await won(id);
        const { id: purchase_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
        await prisma.chargeRefund.create({
          data: {
            ...{ purchase_id, stripe_refund_id: `re_${id}`, stripe_charge_id: `ch_${id}` },
            ...{ amount_cents: 10_000, status: 'succeeded' },
          },
        });
        const purchase = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
        await settlements.applyAdjustments({ purchase, charge_id: `ch_${id}`, refunded_cents: 10_000 });
      });
      say('J', got);
      expect(got.mail).toHaveLength(1);
    });

    it('H the transfer got through late: two machines and two notices at one moment, six times, one email each', async () => {
      const second = new PrismaService({ datasources: { db: { url: DB_URL } } });
      await second.$connect();
      const config = {
        get: (key: string) =>
          (({ EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: 're_x', EMAIL_FROM_ADDRESS: 'TGP <noreply@example.com>' }) as Record<string, string>)[key],
      };
      const other = Reflect.construct(AlertClass, [
        second,
        Reflect.construct(EmailService, [second, config]),
      ]);
      const counts: number[] = [];
      for (let n = 0; n < 6; n += 1) {
        const id = `h-${n}`;
        await sale(id, false, await shop(id));
        await opened(id)();
        start(n % 2 ? 'six' : 'once');
        await won(id);
        expect(await inbox(id)).toEqual([]);
        for (let i = 0; i < 9; i += 1) {
          stripe.expireIdempotencyKeys();
          const row = await prisma.connectTransfer.findFirst({
            where: { purchase_id: id, status: 'pending' },
          });
          if (row) await settlements.attemptTransferUnderLock(row);
        }
        calm();
        const at = new Date(Date.now() + 40 * H);
        await Promise.allSettled([
          alert?.tellOwnerOfMissed(at),
          other.tellOwnerOfMissed(at),
          won(id),
          alert?.tellOwnerOfMissed(at),
          other.tellOwnerOfMissed(at),
          won(id, 'updated'),
        ]);
        await alert?.tellOwnerOfMissed(new Date(+at + 24 * H));
        counts.push((await inbox(id)).length);
      }
      await second.$disconnect();
      say('H', counts);
      expect(counts).toEqual([1, 1, 1, 1, 1, 1]);
    });

    it('I the four texts of the body are the texts the code sends, word for word', async () => {
      const body: Record<string, string> = JSON.parse(
        readFileSync(join(__dirname, 'ls1365r2-body.json'), 'utf8'),
      );
      const T = {
        ...{ destination_user_id: 'c', kind: 'coach_net', status: 'succeeded', amount_cents: 9_480 },
        ...{ netted_recovery_cents: 0, reversed_amount_cents: 0 },
      };
      const S = {
        ...{ coach_user_id: 'c', head_coach_user_id: null, status: 'settled', currency: 'usd' },
        ...{ gross_cents: 10_000, stripe_fee_cents: 320, platform_fee_cents: 200, refunded_cents: 0 },
        ...{ head_coach_split_cents: 0, coach_net_cents: 9_480, dispute_withdrawn_cents: 0 },
        ...{ dispute_fee_cents: 0, created_at: new Date('2026-12-22T10:00:00Z') },
        ...{ reconcile_requested_at: null, transfers: [T], recoveries: [], notices: [] as object[] },
      };
      const taken = { ...T, reversed_amount_cents: 9_480 };
      const again = { ...T, kind: 'coach_reinstate', amount_cents: 7_980 };
      const disputed = { ...S, dispute_fee_cents: 1_500, notices: [{ id: 'n' }] };
      const cases: Record<string, [object, string]> = {
        T1: [S, 'Sam Rivers'],
        T2: [{ ...disputed, transfers: [taken, again] }, 'Sam Rivers'],
        T3: [{ ...disputed, transfers: [taken, { ...again, status: 'failed' }] }, 'Sam Rivers'],
        T4: [{ ...disputed, transfers: [taken, { ...again, status: 'pending' }] }, 'Sam Rivers'],
        T3del: [{ ...disputed, transfers: [taken, { ...again, status: 'failed' }] }, 'Deleted user'],
      };
      const got: Record<string, string> = {};
      for (const [name, [settled, coachName]] of Object.entries(cases)) {
        mails = [];
        const row = {
          ...{ id: `row-${name}`, stripe_charge_id: 'x', amount_cents: 10_000, currency: 'usd' },
          purchase_id: '3f0c2b7e-5d14-4a86-9c1b-7e2a90d4c611',
          ...{ closed_at: new Date(0), updated_at: new Date(0), ledger_reversed: false },
          purchase: {
            created_at: new Date('2026-12-22T10:00:00Z'),
            coach: { id: '8a1d6f42-0b7c-4e35-a9d8-51c3f6e2b704', name: coachName, email: null },
          },
        };
        const one = Reflect.construct(AlertClass, [
          {
            chargeDispute: { findMany: async () => [row] },
            emailSendLog: { findMany: async () => [] },
            chargeSettlement: { findUnique: async () => settled },
          },
          mailer,
        ]);
        await one.tellOwnerOfMissed(new Date());
        got[name] = words(mails[0]?.html ?? '');
      }
      const foot =
        ' One email for each dispute that is won, sent to the address in the server setting OWNER_ALERT_EMAIL. It holds no client name, card detail or Stripe id.';
      for (const name of Object.keys(cases)) {
        say(`I ${name}`, got[name] === body[name] + foot);
        expect(got[name]).toBe(body[name] + foot);
      }
    });
  });
});
