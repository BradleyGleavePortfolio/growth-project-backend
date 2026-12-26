/**
 * UNPAID-CHOICE-BE: the coach decides what happens with a client whose plan stayed unpaid (owner #203-E233): off the
 * active roster, or kept on the free package. Riley, coached by Sam (made up), has the free package "Getting started"
 * and the plan "Strength Coaching", whose renewal fails on day 0. Over HTTP through the real AppModule on the replayed
 * migration chain; the money comes as payment events to the real BillingService, the lock is the real day 10 sweep and
 * the hourly billing job is the real one. Stand-ins: the sign-in check (the bearer token is the user's id), the rate
 * limit and the payment service, which here keeps its own books: what is open, void or paid, and every call.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import 'reflect-metadata';
import { readFileSync } from 'fs';
import { join } from 'path';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { BillingService } from '../../src/billing/billing.service';
import { ClientBillingReconciler } from '../../src/checkout/client-billing.reconciler';
import { ClientBillingService } from '../../src/checkout/client-billing.service';
import { DunningV2Service } from '../../src/checkout/dunning-v2/dunning-v2.service';
import {
  StripeConnectApiError,
  StripeConnectApiService,
} from '../../src/connect/stripe-connect-api.service';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('unpaid-choice-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(300_000);

const DAY = 86_400_000;
/** Day 0: the renewal fails. After today: the database stamps `updated_at` by its own clock, which the job reads. */
const T0 = Date.parse('2027-10-05T16:00:00Z');
const on = (day: number) => new Date(T0 + day * DAY + 600_000);
const PLAN = 'Strength Coaching';
const FREE = 'Getting started';
const ACCOUNT = { charges_enabled: true, payouts_enabled: true, details_submitted: true };
const down = () => new StripeConnectApiError('no answer', 500, null, 'api_error');

interface Bill {
  id: string;
  status: 'open' | 'paid' | 'void';
}
interface Sub {
  status: string;
  cancel_at_period_end: boolean;
  bills: Bill[];
}

(DB_URL ? describe : describe.skip)('LO-1447 refunded after the end', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=8') } },
  });
  let app: INestApplication;
  let base = '';

  // ── The payment service's own books ──────────────────────────────────────
  const subs = new Map<string, Sub>();
  const calls: string[] = [];
  /** What happens at the payment service just before a call is answered, once; a throw is its answer. */
  const once = new Map<string, () => void>();
  let hook: ((key: string) => Promise<void> | void) | null = null;
  const sub = (id: string): Sub => {
    if (!subs.has(id))
      subs.set(id, {
        ...{ status: 'active', cancel_at_period_end: false },
        bills: [{ id: `in_${id}_0`, status: 'paid' }],
      });
    return subs.get(id)!;
  };
  const bill = (id: string) =>
    sub(id.split('_').slice(1, -1).join('_')).bills.find((b) => b.id === id)!;
  const shown = (id: string) => ({
    ...{ id, status: sub(id).status, cancel_at_period_end: sub(id).cancel_at_period_end },
    latest_invoice: sub(id).bills.slice(-1)[0].id,
    current_period_end: T0 / 1000 + 30 * 86_400,
  });
  const invoiceOf = (b: Bill) => ({
    ...{ id: b.id, status: b.status, currency: 'usd', amount_due: 4900 },
    amount_remaining: b.status === 'open' ? 4900 : 0,
  });
  const pay: Record<string, (arg: never) => Promise<unknown>> = {
    retrieveSubscription: async (id: string) => shown(id),
    retrieveInvoice: async (id: string) => invoiceOf(bill(id)),
    listOpenInvoices: async (id: string) =>
      sub(id)
        .bills.filter((b) => b.status === 'open')
        .map(invoiceOf),
    voidInvoice: async (id: string) => {
      const b = bill(id);
      if (b.status !== 'open')
        throw new StripeConnectApiError('not open', 400, 'invoice', 'invalid');
      b.status = 'void';
      return invoiceOf(b);
    },
    cancelSubscription: async (id: string) => {
      sub(id).status = 'canceled';
      return shown(id);
    },
    setCancelAtPeriodEnd: async ({ subscriptionId }: { subscriptionId: string }) => {
      sub(subscriptionId).cancel_at_period_end = true;
      return shown(subscriptionId);
    },
    retrieveAccount: async (id: string) => ({ id, ...ACCOUNT }),
    retrieveCharge: async (id: string) => ({ id, payment_intent: id.replace('ch_', 'pi_'), amount: 4900 }),
  };
  const READS = /^(retrieve|list)/;
  const payments = new Proxy(pay, {
    get: (t, key) => {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      return async (arg: never) => {
        if (!READS.test(key)) calls.push(`${key} ${typeof arg === 'string' ? arg : ''}`.trim());
        const first = once.get(key);
        once.delete(key);
        first?.();
        if (hook) await hook(String(key));
        return t[key] ? t[key](arg) : {};
      };
    },
  });
  /** The client's bank pays what is open: the payment service knows it, this server does not yet. */
  const paid = (id: string) => {
    for (const b of sub(id).bills) if (b.status === 'open') b.status = 'paid';
    sub(id).status = 'active';
  };

  // ── Asking the server ────────────────────────────────────────────────────
  const call = async (who: string | null, method: string, path: string, body?: object) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(who && { authorization: `Bearer ${who}` }),
      },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, json: JSON.parse((await res.text()) || 'null') };
  };
  const LIST = '/v1/coach/unpaid-choices';
  const list = async (sam: string) => {
    const got = await call(sam, 'GET', LIST);
    expect(got.status).toBe(200);
    return got.json as { total: number; items: Array<Record<string, never>> };
  };
  const names = async (sam: string) => (await list(sam)).items.map((i) => i.client_name);
  const choose = async (sam: string | null, id: string, choice: string) => {
    const got = await call(sam, 'POST', `${LIST}/${id}`, { choice });
    return got.status === 200 ? got : { status: got.status, code: got.json.code as string };
  };
  const PAID = { status: 409, code: 'PAID_MEANWHILE' };
  const CHOSEN = { status: 409, code: 'CHOICE_ALREADY_MADE' };
  const NOTHING = { status: 404, code: 'UNPAID_CHOICE_NOT_FOUND' };
  const UNREACHABLE = { status: 502, code: 'STRIPE_UNREACHABLE' };
  const PENDING = { status: 503, code: 'REMOVE_PENDING' };

  // ── The people ───────────────────────────────────────────────────────────
  const person = async (
    role: 'coach' | 'student',
    name: string,
    coach_id: string | null = null,
  ) => {
    const id = randomUUID();
    const email = `${name}-${id}@example.org`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
    const born = { user_id: id, date_of_birth: new Date('1990-01-01') };
    if (role === 'student') await prisma.userProfile.create({ data: born });
    return id;
  };
  const file = async (coach_id: string, title: string) => {
    const at = { storage_key: randomUUID(), status: 'ready', provider: 'supabase' };
    return (await prisma.coachMediaAsset.create({ data: { coach_id, kind: 'pdf', title, ...at } }))
      .id;
  };
  /** A package with one file at once and one that comes on day 41. */
  const pack = async (sam: string, name: string) => {
    const { id } = await prisma.coachPackage.create({
      data: { coach_id: sam, name, amount_cents: 4900 },
    });
    const cadences = [
      { cadence_kind: 'immediate', cadence_payload: {} },
      { cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 40 } },
    ];
    for (const [i, cadence] of cadences.entries()) {
      const title = `${name} ${i + 1}`;
      await app.get(PackageContentsService).attach(sam, sam, id, {
        ...{ asset_type: 'pdf', asset_id: await file(sam, title), display_title: title },
        ...cadence,
      });
    }
    return id;
  };
  type Bought = { sub: string } | { source: string };
  const buy = async (sam: string, riley: string, pkg: string, how: Bought) => {
    const id = randomUUID();
    const who = { client_user_id: riley, coach_user_id: sam, package_id: pkg };
    const plan = { status: 'active', billing_type: 'recurring', amount_cents: 4900 };
    const terms =
      'sub' in how
        ? { ...plan, stripe_subscription_id: how.sub }
        : { status: 'paid', billing_type: 'one_time', amount_cents: 0, source: how.source };
    const keys = { stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` };
    const ctx = { entrypoint: 'in_app_hosted' as const, coachId: sam, clientId: riley };
    await prisma.$transaction(
      async (tx) => {
        const data = { id, ...who, ...terms, ...keys, entitlement_active: true };
        const purchase = await tx.clientPurchase.create({ data });
        const when = { purchaseTime: new Date() };
        await app.get(PurchaseFanoutService).onPurchaseEntitled(purchase, { ...ctx, ...when }, tx);
      },
      { timeout: 20_000 },
    );
    return id;
  };
  type Sam = Awaited<ReturnType<typeof coach>>;
  type Client = Awaited<ReturnType<typeof client>>;
  const coach = async () => {
    jest.setSystemTime(Date.parse('2027-10-02T14:00:00Z'));
    once.clear();
    calls.length = 0;
    const id = await person('coach', 'Sam');
    await prisma.coachProfile.create({ data: { user_id: id, invite_code: `uc-${id}` } });
    const account = { coach_user_id: id, stripe_account_id: `acct_${id}` };
    await prisma.connectAccount.create({ data: { ...account, ...ACCOUNT } });
    return { id, paid: await pack(id, PLAN), free: await pack(id, FREE) };
  };
  const GIFT = 'invite_grant:free';
  /** A client of Sam with the plan and, unless said otherwise, the free package. */
  const client = async (sam: Sam, name: string, free: string | null = GIFT) => {
    const id = await person('student', name, sam.id);
    const key = `sub_${randomUUID()}`;
    const plan = await buy(sam.id, id, sam.paid, { sub: key });
    jest.setSystemTime(Date.now() + 60_000);
    const gift = free && (await buy(sam.id, id, sam.free, { source: free }));
    return { id, name, plan, sub: key, gift: gift || null };
  };

  // ── Time and money ───────────────────────────────────────────────────────
  const tell = (type: string, id: string, object: object) =>
    app.get(BillingService).handleEvent({
      ...{ id: `evt_${randomUUID()}`, type },
      data: { object: { subscription: id, currency: 'usd', amount_due: 4900, ...object } },
    });
  const CYCLE = { billing_reason: 'subscription_cycle' };
  /** The renewal is declined: a new bill stands open. */
  const fail = async (id: string) => {
    const s = sub(id);
    s.bills.push({ id: `in_${id}_${s.bills.length}`, status: 'open' });
    s.status = 'past_due';
    const { id: bill } = s.bills.slice(-1)[0];
    await tell('invoice.payment_failed', id, {
      ...{ ...CYCLE, id: bill, attempt_count: 1, status: 'open' },
    });
  };
  /** The payment event of what was paid arrives here. */
  const hears = async (id: string) => {
    const { id: bill } = sub(id)
      .bills.filter((b) => b.status === 'paid')
      .slice(-1)[0];
    await tell('invoice.paid', id, { ...CYCLE, id: bill, amount_paid: 4900, status: 'paid' });
  };
  const settle = async (id: string) => {
    paid(id);
    await hears(id);
  };
  const day = async (d: number) => {
    jest.setSystemTime(on(d));
    await app.get(DunningV2Service).runSweep(new Date());
  };
  const hourlyJob = async () => {
    jest.setSystemTime(Date.now() + 3_600_000);
    await app.get(ClientBillingReconciler).handleCron();
  };
  /** Everyone's renewal fails on day 0 and stays unpaid until day 11. */
  const unpaid = async (...clients: Client[]) => {
    jest.setSystemTime(on(0));
    for (const c of clients) await fail(c.sub);
    await day(10);
    await day(11);
    calls.length = 0;
  };

  // ── What is true afterwards ──────────────────────────────────────────────
  const rows = async (id: string) => {
    const [mine, orderBy] = [{ client_user_id: id }, { id: 'asc' as const }];
    const of = { purchase: mine };
    return {
      user: await prisma.user.findUniqueOrThrow({ where: { id } }),
      purchases: await prisma.clientPurchase.findMany({ where: mine, orderBy }),
      cycles: await prisma.dunningState.findMany({ where: of, orderBy }),
      operations: await prisma.clientBillingOperation.findMany({ where: of, orderBy }),
      drops: await prisma.scheduledDrop.findMany({ where: { client_purchase: mine }, orderBy }),
      ...(await logged(id)),
    };
  };
  const logged = async (id: string) => ({
    files: await prisma.clientAssetGrant.findMany({ where: { client_id: id } }),
    workouts: await prisma.workoutSession.findMany({ where: { user_id: id } }),
    messages: await prisma.coachMessage.findMany({ where: { client_id: id } }),
    notices: await prisma.notification.findMany({ where: { user_id: id } }),
  });
  const choices = (id: string) => prisma.unpaidPlanChoice.findMany({ where: { client_id: id } });
  const audits = (id: string) =>
    prisma.auditLog
      .findMany({ where: { target_user_id: id }, orderBy: { created_at: 'asc' } })
      .then((all) => all.map((a) => a.action).sort());
  /** The state in words, the same however a Remove came to its end. */
  const state = async (sam: Sam, c: Client) => {
    const { user, purchases, cycles, operations, drops } = await rows(c.id);
    const one = (id: string | null) => purchases.find((p) => p.id === id);
    const waiting = (id: string | null) =>
      drops.filter((d) => d.client_purchase_id === id && d.status === 'pending').length;
    const [plan, gift] = [one(c.plan), one(c.gift)];
    const books = sub(c.sub);
    return {
      plan: [plan?.status, plan?.entitlement_active, plan?.cancel_at_period_end],
      gift: [gift?.status, gift?.entitlement_active],
      pieces_to_come: [waiting(c.plan), waiting(c.gift)],
      cycle: cycles.map((d) => [d.status, d.client_canceled_at !== null]),
      open_operations: operations.filter((o) => !o.completed_at).length,
      archived: user.archived_at !== null,
      choice: (await choices(c.id)).map((r) => [r.choice, r.done_at !== null]),
      books: [books.status, books.cancel_at_period_end, books.bills.map((b) => b.status).join()],
      in_the_list: (await names(sam.id)).includes(c.name as never),
    };
  };
  const REMOVED = {
    plan: ['canceled', false, false],
    gift: ['revoked', false],
    pieces_to_come: [0, 0],
    cycle: [['abandoned', true]],
    open_operations: 0,
    archived: true,
    choice: [['remove', true]],
    books: ['canceled', false, 'paid,void'],
    in_the_list: false,
  };
  /** Riley paid while the choice was under way: the plan and its renewals go on, nothing was taken. */
  const WENT_ON = {
    plan: ['active', true, false],
    gift: ['paid', true],
    pieces_to_come: [1, 1],
    cycle: [['resolved', false]],
    open_operations: 0,
    archived: false,
    choice: [],
    books: ['active', false, 'paid,paid'],
    in_the_list: false,
  };

  beforeAll(async () => {
    process.env.FEATURE_DUNNING_V2 = 'true';
    process.env.FEATURE_COACH_PAYMENT_ACTIONS = 'true';
    // Only the date is held still.
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    jest.useFakeTimers({ now: T0, doNotFake: [...timers, ...ticks, 'performance', 'hrtime'] });
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    const verify = async (id: string) => ({ sub: id });
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(JwksVerifierService)
      .useValue({ verify, verifyForDeletionReceipt: verify })
      .overrideProvider(StripeConnectApiService)
      .useValue(payments)
      .compile();
    app = ref.createNestApplication({ logger: false });
    const checks = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(checks));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
  });
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.FEATURE_DUNNING_V2;
    delete process.env.FEATURE_COACH_PAYMENT_ACTIONS;
    await app?.close();
    await prisma.$disconnect();
  });


  const say = (what: string, got: unknown) => process.stdout.write(`LO ${what}: ${JSON.stringify(got)}\n`);
  const endedByStripe = async (c: Client) => {
    sub(c.sub).status = 'canceled';
    await tell('customer.subscription.deleted', c.sub, { id: c.sub, status: 'canceled', canceled_at: Math.floor(Date.now() / 1000) });
  };
  const refundedInFull = async (c: Client) => {
    const charge = `ch_${c.plan}`;
    await prisma.clientPurchase.update({ where: { id: c.plan }, data: { stripe_payment_intent_id: `pi_${c.plan}` } });
    await app.get(BillingService).handleEvent({
      ...{ id: `evt_${randomUUID()}`, type: 'charge.refunded' },
      data: { object: { id: charge, amount: 4900, amount_refunded: 4900, refunded: true, currency: 'usd', payment_intent: `pi_${c.plan}`, refunds: { has_more: false, data: [{ id: `re_${c.plan}`, amount: 4900, status: 'succeeded', charge }] } } },
    } as never);
  };
  const disputed = async (c: Client) => {
    const charge = `ch_${c.plan}`;
    await prisma.clientPurchase.update({ where: { id: c.plan }, data: { stripe_payment_intent_id: `pi_${c.plan}` } });
    await app.get(BillingService).handleEvent({
      ...{ id: `evt_${randomUUID()}`, type: 'charge.dispute.created' },
      data: { object: { id: `dp_${c.plan}`, charge, payment_intent: `pi_${c.plan}`, amount: 4900, currency: 'usd', status: 'needs_response', reason: 'fraudulent', created: Math.floor(Date.now() / 1000) } },
    } as never);
  };
  const tell3 = async (what: string, sam: Sam, c: Client) => {
    const row = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: c.plan }, include: { dunning: true } });
    say(`${what}: rows`, [row.status, row.dunning?.status, row.dunning?.last_failure_reason, row.dunning?.locked_out_at !== null, row.dunning?.client_canceled_at !== null]);
    say(`${what}: the list`, (await list(sam.id)).items.map((i) => [i.client_name, i.plan_name, i.state, 'plan_ended', i.plan_ended]));
  };
  it.each([
    ['ended by the payment service on day 14, refunded in full on day 15', async (_s: Sam, c: Client) => { jest.setSystemTime(on(14)); await endedByStripe(c); jest.setSystemTime(on(15)); await refundedInFull(c); }],
    ['ended by the payment service on day 14, disputed on day 15', async (_s: Sam, c: Client) => { jest.setSystemTime(on(14)); await endedByStripe(c); jest.setSystemTime(on(15)); await disputed(c); }],
    ['ended by the coach on the money page on day 12, refunded in full on day 15', async (s: Sam, c: Client) => {
      jest.setSystemTime(on(12));
      const got = await call(s.id, 'POST', `/v1/coach/clients/${c.id}/payments/${c.plan}/cancel`, { idempotency_key: randomUUID() });
      say('the money page cancel', [got.status, got.json.outcome]);
      jest.setSystemTime(on(15));
      await refundedInFull(c);
    }],
  ] as Array<[string, (s: Sam, c: Client) => Promise<void>]>)('LO: %s', async (what, happens) => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    await happens(sam, riley);
    await tell3(`${what}: before`, sam, riley);
    calls.length = 0;
    for (const n of [1, 2]) {
      say(`${what}: Remove, tap ${n}`, await choose(sam.id, riley.plan, 'remove'));
      await hourlyJob();
    }
    say(`${what}: calls`, calls);
    await tell3(`${what}: after`, sam, riley);
    const after = await state(sam, riley);
    say(`${what}: state`, after);
  });

  it('LO: Riley cancels while a Remove is stuck, that cancel is stuck too, then the money comes', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    const held = { holder: randomUUID(), holder_until: new Date(Date.now() + 60_000), fence: 1 };
    await prisma.clientBillingLease.upsert({ where: { purchase_id: riley.plan }, create: { purchase_id: riley.plan, ...held }, update: held });
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
    await prisma.clientBillingLease.update({ where: { purchase_id: riley.plan }, data: { holder: null, holder_until: null } });
    jest.setSystemTime(Date.now() + 60_000);
    once.set('voidInvoice', () => {
      throw down();
    });
    const own = await call(riley.id, 'POST', `/v1/checkout/subscriptions/${riley.plan}/cancel`, {});
    say('own cancel', [own.status, own.json?.code]);
    paid(riley.sub);
    await hourlyJob();
    say('own cancel lost?', await state(sam, riley));
  });
});
