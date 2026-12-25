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

const DB_URL = (process.env.TEST_DATABASE_URL || '').replace(/connection_limit=\d+/, 'connection_limit=10');
jest.setTimeout(240_000);
const liveDescribe = DB_URL ? describe : describe.skip;
const [CLIENT, COACH, PKG, SUB] = ['l124-client', 'l124-coach', 'l124-pkg', 'sub_l124'];
const COACH_NAME = 'Sam Rivers';
const ACCOUNT = { coach_user_id: COACH, stripe_account_id: 'acct_icb', charges_enabled: true };
const PERIOD_END = Math.floor(Date.now() / 1000) + 30 * 86_400;

liveDescribe('LS-1401-1 attack, the email', () => {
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
      `Look first, then pay. 1. In Stripe, open Connected accounts, then the coach. Look for a transfer from after this email with the text "TGP coach payout reinstated after dispute (purchase ${id})" and an amount of ${amount} or less. Another id is another sale, and one transfer counts for one dispute only. It is there: you are done. ` +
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
      process.stdout.write(`LS| ${label}: ${JSON.stringify(value)}\n`);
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
    const at = (id: string) => ({ where: { stripe_dispute_id: `dp_${id}` } });
    const rowOf = (id: string) => prisma.chargeDispute.findUniqueOrThrow(at(id));
    const M = 60_000;
    /** Every other dispute of this file counts as told: a daily check reads them all. */
    async function alone(ids: string[]) {
      const others = await prisma.chargeDispute.findMany({
        where: { stripe_dispute_id: { notIn: ids.map((id) => `dp_${id}`) } },
      });
      for (const d of others)
        await prisma.emailSendLog.upsert({
          where: { idempotency_key: `dispute-won:${d.id}` },
          create: {
            ...{ idempotency_key: `dispute-won:${d.id}`, template_key: 'dispute-won' },
            ...{ recipient_email: OWNER, status: 'sent' },
          },
          update: { status: 'sent' },
        });
    }
    const early = (id: string, step = 'closed') => dispute(id, step, 'won', id, took, FEE);
    /** The process ends after the row says won and before the money step. */
    async function cut(id: string, step = 'closed') {
      const dies = jest
        .spyOn(settlements, 'applyAdjustments')
        .mockRejectedValueOnce(new Error('the process ended here'));
      await won(id, step).catch(() => undefined);
      dies.mockRestore();
      expect(await rowOf(id)).toMatchObject({ status: 'won' });
    }
    /** `sent`: the share came back to TGP. `held`: Stripe refused that, so it is only held. */
    async function openedAs(how: string, id: string) {
      stripe.failReversals = how === 'held';
      await opened(id)().finally(() => (stripe.failReversals = false));
    }
    /** The two other machines and this one, each with its own database pool. */
    const second = async () => {
      const db = new PrismaService({ datasources: { db: { url: DB_URL } } });
      await db.$connect();
      const settings: Record<string, string> = {
        ...{ EMAIL_TRANSPORT: 'resend', RESEND_API_KEY: 're_x' },
        EMAIL_FROM_ADDRESS: 'TGP <noreply@example.com>',
      };
      const config = { get: (key: string) => settings[key] };
      const mail = Reflect.construct(EmailService, [db, config]);
      return { db, alert: Reflect.construct(AlertClass, [db, mail]) as NonNullable<typeof alert> };
    };

    it('a1 an owed win waits at least 12 hours and never 36: every distance to 11:00 UTC', async () => {
      const seen: Array<[string, number, string]> = [];
      const distances: Array<[string, number]> = [
        ['1 minute', M],
        ['6 h', 6 * H],
        ['12 h less 1 ms', 12 * H - 1],
        ['12 h', 12 * H],
        ['12 h 1 min', 12 * H + M],
        ['23 h 59 min', 24 * H - M],
      ];
      for (const [n, [name, first]] of distances.entries()) {
        const id = `a1-${n}`;
        await sale(id, false, await shop(id));
        await opened(id)();
        await early(id);
        await alone([id]);
        const t0 = +(await rowOf(id)).closed_at!;
        for (let day = 0; day < 5; day += 1) {
          await alert?.tellOwnerOfMissed(new Date(t0 + first + day * 24 * H));
          const got = await inbox(id);
          if (got.length > 0 && !seen[n]) seen[n] = [name, (first + day * 24 * H) / H, kindOf(got[0])];
        }
        expect(await inbox(id)).toHaveLength(1);
      }
      say('a1', seen);
      for (const [, hours, kind] of seen) {
        expect(kind).toBe('T3 $100.00');
        expect(hours).toBeGreaterThanOrEqual(12);
        expect(hours).toBeLessThan(36);
      }
    });

    it.each(['closed', 'updated', 'lost first'].flatMap((w) => ['sent', 'held'].map((h) => [w, h])))(
      'a2 the server stops between the row and the money (%s, share %s), and the notice comes again before, during, after the check: no payment is asked for',
      async (way, how) => {
        const all: unknown[] = [];
        for (const when of ['before', 'during', 'during', 'during', 'after']) {
          const id = `a2-${way.slice(0, 2)}-${how}-${when}-${all.length}`;
          await sale(id, false, await shop(id));
          await openedAs(how, id);
          if (way === 'lost first') {
            await dispute(id, 'closed', 'lost', id, took, FEE);
            const closed_at = new Date(Date.now() - 20 * 24 * H);
            await prisma.chargeDispute.update({ ...at(id), data: { closed_at } });
          }
          const step = way === 'updated' ? 'updated' : 'closed';
          await cut(id, step);
          await alone([id]);
          const check = () => alert?.tellOwnerOfMissed(new Date(Date.now() + 11 * H));
          const again = () => won(id, step);
          if (when === 'before') await again().then(check);
          if (when === 'after') await check()?.then(again);
          if (when === 'during') {
            const [, got] = await Promise.allSettled([check(), again()]);
            if (got.status === 'rejected') await again();
          }
          for (const day of [1, 2, 3, 4])
            await alert?.tellOwnerOfMissed(new Date(Date.now() + 11 * H + day * 24 * H));
          const { transfers, holds } = await rows(id);
          all.push([when, (await inbox(id)).map(kindOf), transfers, holds]);
        }
        say(`a2 ${way} ${how}`, all);
        // After a loss the sale has no notice of a win, so the email says that nothing was taken.
        const kind = way === 'lost first' ? 'T1' : 'T2';
        expect(all.map((one) => (one as unknown[][])[1])).toEqual(all.map(() => [kind]));
      },
    );

    it.each(['updated', 'lost first'])(
      'a3 a win without a closing time of its own (%s), money missing, the row written again every 10 hours for 0, 1, 2 and 3 days: how long the owner hears nothing',
      async (way) => {
        const seen: unknown[] = [];
        for (const days of [0, 1, 2, 3]) {
          const id = `a3-${way.slice(0, 2)}-${days}`;
          await sale(id, false, await shop(id));
          await opened(id)();
          if (way === 'lost first') await dispute(id, 'closed', 'lost', id, took, FEE);
          const step = way === 'updated' ? 'updated' : 'closed';
          await early(id, step);
          await alone([id]);
          const t0 = +(await rowOf(id)).updated_at;
          let told = 0;
          for (let h = 1; h <= 8 * 24 && !told; h += 1) {
            if (h % 10 === 0 && h <= days * 24) {
              await early(id, step);
              await prisma.chargeDispute.update({ ...at(id), data: { updated_at: new Date(t0 + h * H) } });
            }
            if (h % 24 === 11) await alert?.tellOwnerOfMissed(new Date(t0 + h * H));
            if ((await inbox(id)).length > 0) told = h;
          }
          seen.push([`${days} days`, told, (await inbox(id)).map(kindOf)]);
        }
        say(`a3 ${way}`, seen);
        expect(seen.map((one) => (one as unknown[])[2])).toEqual(seen.map(() => ['T3 $100.00']));
        expect((seen[0] as number[])[1]).toBeLessThan(36);
      },
    );

    it('a3b with a closing of its own, the row written again and again moves nothing', async () => {
      const id = 'a3b';
      await sale(id, false, await shop(id));
      await opened(id)();
      await early(id);
      const t0 = +(await rowOf(id)).closed_at!;
      await alone([id]);
      let told = 0;
      for (let h = 1; h <= 96 && !told; h += 1) {
        if (h % 5 === 0) {
          await early(id, h % 2 ? 'updated' : 'closed');
          await prisma.chargeDispute.update({ ...at(id), data: { updated_at: new Date(t0 + h * H) } });
        }
        if (h % 24 === 11) await alert?.tellOwnerOfMissed(new Date(t0 + h * H));
        if ((await inbox(id)).length > 0) told = h;
      }
      say('a3b', told);
      expect(told).toBe(35);
    });

    it.each<[string, Array<[string, string, number]>, boolean, string, string]>([
      ['one for the coach', [['coach_reinstate', 'pending', 7_980]], false, 'usd', '$79.80 USD'],
      [
        'the coach and the head coach',
        [['head_coach_reinstate', 'pending', 500], ['coach_reinstate', 'pending', 7_980]],
        ...([false, 'usd', '$79.80 USD'] as const),
      ],
      [
        'three, the head coach has the largest, larger than the dispute',
        [['coach_reinstate', 'pending', 7_980], ['head_coach_reinstate', 'pending', 11_500], ['coach_reinstate', 'pending', 600]],
        ...([false, 'usd', '$115.00 USD'] as const),
      ],
      [
        'one waits, and a larger one arrived already',
        [['coach_reinstate', 'pending', 600], ['coach_reinstate', 'succeeded', 9_000]],
        ...([false, 'usd', '$6.00 USD'] as const),
      ],
      ['one waits while the sweep works on the sale', [['coach_reinstate', 'pending', 7_980]], true, 'usd', '$79.80 USD'],
      ['one waits, in euros', [['coach_reinstate', 'pending', 7_980]], false, 'eur', '79.80 EUR'],
      ['none waits, the sweep works', [['coach_reinstate', 'failed', 11_500]], true, 'usd', '$100.00 USD'],
    ])('a4 %s: "cannot tell" names the largest that waits', async (name, waiting, sweeps, currency, most) => {
      const id = `a4-${name.replace(/\W+/g, '-').slice(0, 30)}`;
      const coach = await shop(id);
      await sale(id, false, coach);
      await opened(id)();
      await early(id);
      await alone([id]);
      const settled = await prisma.chargeSettlement.findFirstOrThrow({ where: { purchase_id: id } });
      const like = await prisma.connectTransfer.findFirstOrThrow({ where: { settlement_id: settled.id } });
      for (const [n, [kind, status, amount_cents]] of waiting.entries()) {
        const { id: _i, created_at: _c, updated_at: _u, ledger_entry_id: _l, stripe_transfer_id: _s, ...rest } = like;
        const own = { kind, status, amount_cents, reversed_amount_cents: 0, idempotency_key: `${id}-${n}` };
        await prisma.connectTransfer.create({ data: { ...rest, ...own } as never });
      }
      await prisma.chargeSettlement.update({
        where: { id: settled.id },
        data: { currency, reconcile_requested_at: sweeps ? new Date() : null },
      });
      const from = +(await rowOf(id)).closed_at!;
      const waits = waiting.some(([, status]) => status === 'pending');
      if (waits) {
        await alert?.tellOwnerOfMissed(new Date(from + 72 * H - 1));
        expect(await tries(id)).toEqual([]);
      }
      await alert?.tellOwnerOfMissed(new Date(from + 72 * H));
      const [text] = await inbox(id);
      say(`a4 ${name}`, /an amount of (.*?) or less/.exec(text)?.[1]);
      expect(kindOf(text)).toBe('T4');
      expect(text).toContain('from after the dispute closed with the text');
      expect(text).toContain(`an amount of ${most} or less`);
    });

    it('a5 the provider takes the email and its answer is lost: how many come, with which keys and texts', async () => {
      const table: unknown[] = [];
      for (const [name, gap, comes] of [
        ['a check a day later', 24 * H, false],
        ['a check a minute less than a day later', 24 * H - M, false],
        ['the money came between the two', 24 * H, true],
      ] as const) {
        const id = `a5-${table.length}`;
        await sale(id, false, await shop(id));
        await opened(id)();
        await early(id);
        await alone([id]);
        const keys = new Map<string, [number, string]>();
        const got: string[] = [];
        const sent: string[] = [];
        let now = +(await rowOf(id)).closed_at! + 13 * H;
        let lose = true;
        Object.assign(global, {
          fetch: async (_u: string, init: { body: string; headers: Record<string, string> }) => {
            const key = init.headers['Idempotency-Key'];
            sent.push(key);
            const [when, body] = keys.get(key) ?? [0, ''];
            const fresh = now - when >= 24 * H;
            // As the provider's own page says: a known key with another text is refused.
            if (!fresh && body !== init.body) return new Response('{}', { status: 409 });
            if (fresh) {
              keys.set(key, [now, init.body]);
              got.push(kindOf(words(JSON.parse(init.body).html)));
            }
            if (lose) {
              lose = false;
              throw new Error('socket closed');
            }
            return new Response('{"id":"mail-1"}', { status: 200 });
          },
        });
        await alert?.tellOwnerOfMissed(new Date(now));
        if (comes) await won(id);
        for (const step of [gap, 24 * H, 24 * H]) {
          now += step;
          await alert?.tellOwnerOfMissed(new Date(now));
        }
        table.push([name, got, sent.length, new Set(sent).size]);
      }
      say('a5', table);
      expect(table.map((one) => (one as unknown[])[1])).toEqual([
        ['T3 $100.00', 'T3 $100.00'], // the page: the same email twice, pay once
        ['T3 $100.00'],
        ['T3 $100.00', 'T2'],
      ]);
      // One key for each text: another text is never refused as an old one, the same text always is.
      expect(table.map((one) => (one as unknown[])[3])).toEqual([1, 1, 2]);
    });

    it('a6 two machines at one moment, half a day and more after the win, five times: one email each', async () => {
      const other = await second();
      const counts: unknown[] = [];
      for (let n = 0; n < 5; n += 1) {
        const id = `a6-${n}`;
        await sale(id, false, await shop(id));
        await opened(id)();
        await early(id);
        await alone([id]);
        const when = new Date(+(await rowOf(id)).closed_at! + 12 * H);
        const machines = [alert, other.alert, alert, other.alert];
        await Promise.all(machines.map((one) => one?.tellOwnerOfMissed(when)));
        await Promise.all(machines.map((one) => one?.tellOwnerOfMissed(new Date(+when + 24 * H))));
        counts.push([(await tries(id)).length, (await inbox(id)).map(kindOf)]);
      }
      await other.db.$disconnect();
      say('a6', counts);
      expect(counts).toEqual(counts.map(() => [1, ['T3 $100.00']]));
    });

    it('a7 the first check after the half day fails, or the first two: hours until the owner reads it', async () => {
      const seen: unknown[] = [];
      for (const fails of [0, 1, 2]) {
        const id = `a7-${fails}`;
        await sale(id, false, await shop(id));
        await opened(id)();
        await early(id);
        await alone([id]);
        const t0 = +(await rowOf(id)).closed_at!;
        for (let day = 0; day < 5; day += 1) {
          provider = day >= 1 && day <= fails ? 'down' : 'up';
          await alert?.tellOwnerOfMissed(new Date(t0 + 12 * H - 1 + day * 24 * H));
          if ((await inbox(id)).length > 0) {
            seen.push([fails, Math.round(12 + day * 24), (await inbox(id)).map(kindOf)]);
            break;
          }
        }
      }
      say('a7', seen);
      expect(seen).toEqual([
        [0, 36, ['T3 $100.00']],
        [1, 60, ['T3 $100.00']],
        [2, 84, ['T3 $100.00']],
      ]);
    });

    it('a8 the money rows of a win are the same with the email service and without it: stopped, young, owed, waiting', async () => {
      const wired = disputes as unknown as { wonAlert?: unknown };
      const story = async (id: string, kind: string) => {
        await sale(id, false, await shop(id));
        await openedAs(kind === 'stopped, only held' ? 'held' : 'sent', id);
        const run = async (n: number) => {
          await alone([id]);
          await alert?.tellOwnerOfMissed(new Date(Date.now() + n * H));
        };
        if (kind === 'owed') await early(id);
        else if (kind === 'waiting') {
          start('never');
          await won(id);
          calm();
        } else await cut(id);
        await run(11);
        if (kind.startsWith('stopped')) await won(id);
        for (const n of [35, 59, 83, 107]) await run(n);
        return rows(id);
      };
      for (const [n, kind] of ['stopped', 'stopped, only held', 'owed', 'waiting'].entries()) {
        const withIt = await story(`a8-${n}-with`, kind);
        const [was, daily] = [wired.wonAlert, alert];
        [wired.wonAlert, alert] = [undefined, undefined];
        const without = await story(`a8-${n}-none`, kind).finally(() => {
          [wired.wonAlert, alert] = [was, daily];
        });
        say(`a8 ${kind}`, [withIt.transfers, withIt.holds]);
        expect(withIt).toEqual(without);
      }
    });

    it('a9 two months of one plan are both won and both owed: what tells the second email from the same email twice', async () => {
      const id = 'a9-plan';
      const coach = await shop(id);
      await sale(id, true, coach);
      const purchase = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
      stripe.charges.set('ch_a9-two', makeCharge({ id: 'ch_a9-two', amount: 10_000, fee: 320 }));
      await settlements.settleCharge({ purchase, charge_id: 'ch_a9-two' });
      await prisma.chargeSettlement.update({
        where: { stripe_charge_id: `ch_${id}` },
        data: { created_at: new Date('2026-11-20T10:00:00Z') },
      });
      await opened(id)();
      await opened('a9-two')();
      await early(id);
      await early('a9-two');
      await alone([id, 'a9-two']);
      await alert?.tellOwnerOfMissed(new Date(Date.now() + 13 * H));
      const [one, two] = [await inbox(id), await inbox('a9-two')];
      const day = / Payment made on: \S+ \(UTC\)/;
      say('a9', { one: one[0], two: two[0] });
      expect([one.length, two.length]).toEqual([1, 1]);
      expect(one[0]).not.toBe(two[0]);
      // Two payments are owed, and the two emails are the same but for the day of the payment.
      expect(one[0].replace(day, '')).toBe(two[0].replace(day, ''));
    });
  });
});
