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

(DB_URL ? describe : describe.skip)('LO-1447 round 2', () => {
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
    retrieveCharge: async (id: string) => ({
      ...{ id, amount: 4900, currency: 'usd', payment_intent: id.replace('ch_', 'pi_') },
    }),
    listChargeRefunds: async (id: string) => ({
      data: [
        { id: id.replace('ch_', 're_'), amount: 4900, currency: 'usd', status: 'succeeded' },
      ],
      has_more: false,
    }),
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
  /** Riley is paying in the app: the pay screen holds the plan while `run` goes on. */
  const whilePaying = async (c: Client, run: () => Promise<unknown>) => {
    const where = { purchase_id: c.plan };
    const held = { holder: 'paying:app', holder_until: new Date(Date.now() + 120_000) };
    const create = { ...where, fence: 1, ...held };
    await prisma.clientBillingLease.upsert({ where, create, update: held });
    await run();
    const free = { holder: null, holder_until: null };
    await prisma.clientBillingLease.update({ where, data: free });
  };
  /** The payment service ends the plan by itself. */
  const ends = async (c: Client) => {
    sub(c.sub).status = 'canceled';
    const canceled_at = Math.floor(Date.now() / 1000);
    const news = { id: c.sub, status: 'canceled', canceled_at };
    await tell('customer.subscription.deleted', c.sub, news);
  };
  /** The coach gives the last payment back in full. */
  const refund = async (c: Client) => {
    const data = { stripe_payment_intent_id: `pi_${c.plan}` };
    await prisma.clientPurchase.update({ where: { id: c.plan }, data });
    const back = { id: `re_${c.plan}`, amount: 4900, status: 'succeeded' };
    await tell('charge.refunded', '', {
      ...{ id: `ch_${c.plan}`, amount: 4900, amount_refunded: 4900 },
      refunds: { data: [back], has_more: false },
    });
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

  // ── LO round 2: the stories ──────────────────────────────────────────────
  const say = (what: string, got: unknown) =>
    process.stdout.write(`STORY ${what}: ${JSON.stringify(got)}\n`);
  const charge = async (c: Client) => {
    const data = { stripe_payment_intent_id: `pi_${c.plan}` };
    await prisma.clientPurchase.update({ where: { id: c.plan }, data });
  };
  /** The other event the payment service sends for the same refund. */
  const refundUpdated = (c: Client) =>
    app.get(BillingService).handleEvent({
      ...{ id: `evt_${randomUUID()}`, type: 'charge.refund.updated' },
      data: {
        object: { id: `re_${c.plan}`, charge: `ch_${c.plan}`, amount: 4900, status: 'succeeded' },
      },
    } as never);
  const dispute = async (c: Client, type: string, status: string, n = 1) => {
    await charge(c);
    const nth = n === 1 ? '' : `_${n}`;
    return app.get(BillingService).handleEvent({
      ...{ id: `evt_${randomUUID()}`, type: `charge.dispute.${type}` },
      data: {
        object: {
          ...{ id: `dp${nth}_${c.plan}`, charge: `ch_${c.plan}`, payment_intent: `pi_${c.plan}` },
          ...{ amount: 4900, currency: 'usd', status, reason: 'general' },
          created: Math.floor(Date.now() / 1000),
        },
      },
    } as never);
  };
  const item = async (sam: Sam, c: Client) => {
    const i = (await list(sam.id)).items.find((x) => x.client_id === (c.id as never));
    return i
      ? { plan: i.plan_name, since: i.unpaid_since, ended: i.plan_ended, state: i.state }
      : null;
  };
  /** What every page says about one client, in one look. */
  const desk = async (sam: Sam, c: Client) => {
    const roster = async (status: string) =>
      ((await call(sam.id, 'GET', `/coach/clients?status=${status}&take=50`)).json as Array<{
        id: string;
      }>).some((r) => r.id === c.id);
    const money = await call(sam.id, 'GET', `/v1/coach/clients/${c.id}/payments`);
    const home = (await call(c.id, 'GET', '/v1/checkout/dunning')).json;
    const plan = await prisma.clientPurchase.findUniqueOrThrow({
      where: { id: c.plan },
      include: { dunning: true },
    });
    return {
      asked: await item(sam, c),
      money: (money.json?.plans ?? money.status) as unknown,
      home: [home.state, home.kind, home.plan_closed, home.lock_waived, home.access_ended],
      active: await roster('active'),
      archived: await roster('archived'),
      plan: [plan.status, plan.entitlement_active],
      cycle: plan.dunning && [plan.dunning.status, plan.dunning.last_failure_reason],
    };
  };
  const moneyOf = (d: { money: unknown }) =>
    Array.isArray(d.money)
      ? d.money.map((p: Record<string, unknown>) => [p.package_name, p.status, p.billing])
      : d.money;
  const look = async (name: string, sam: Sam, c: Client) => {
    const d = await desk(sam, c);
    say(name, { ...d, money: moneyOf(d) });
    return d;
  };

  it('S1 the renewal fails three times, then Riley pays by a new card after day 10', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    jest.setSystemTime(on(0));
    await fail(riley.sub);
    const { id } = sub(riley.sub).bills.slice(-1)[0];
    for (const [d, n] of [
      [3, 2],
      [5, 3],
    ]) {
      await day(d);
      const again = { ...CYCLE, id, attempt_count: n, status: 'open' };
      await tell('invoice.payment_failed', riley.sub, again);
    }
    await day(9);
    expect((await look('S1 day 9', sam, riley)).asked).toBeNull();
    await day(10);
    const ten = await look('S1 day 10', sam, riley);
    // Unpaid since the first try, not since the last one.
    expect(ten.asked).toMatchObject({ since: on(0).toISOString(), ended: false, state: 'waiting' });
    expect(ten.home).toEqual(['past_due', 'payment', true, true, false]);
    await day(12);
    await settle(riley.sub);
    const paidDesk = await look('S1 day 12, paid', sam, riley);
    expect(paidDesk.asked).toBeNull();
    expect(paidDesk.home[0]).toBe('none');
    expect([paidDesk.plan, paidDesk.active]).toEqual([['active', true], true]);
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PAID);
    expect(await state(sam, riley)).toEqual(WENT_ON);
  });

  describe.each(['keep', 'remove'])('S2 ended unpaid, refunded a week later, told three times; %s', (choice) => {
    it.each(['before the choice', 'after the choice'])('%s', async (when) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      await day(14);
      await ends(riley);
      await day(21);
      const money = async () => {
        await refund(riley);
        await refund(riley);
        await refundUpdated(riley);
      };
      if (when === 'before the choice') await money();
      const asked = await look(`S2 ${choice} ${when}, asked`, sam, riley);
      expect(asked.asked).toMatchObject({ plan: PLAN, ended: true, state: 'waiting' });
      expect(asked.home[0]).toBe('none');
      const got = await choose(sam.id, riley.plan, choice);
      expect(got).toMatchObject({ status: 200, json: { plan_ended: true, left: 0 } });
      if (when === 'after the choice') await money();
      for (let i = 0; i < 2; i++) await hourlyJob();
      await app.get(DunningV2Service).runSweep(new Date());
      const after = await look(`S2 ${choice} ${when}, after`, sam, riley);
      expect(after.asked).toBeNull();
      expect(after.home[0]).toBe('none');
      expect(after.plan).toEqual(['refunded', false]);
      expect([after.active, after.archived]).toEqual(
        choice === 'keep' ? [true, false] : [false, true],
      );
      expect(await choose(sam.id, riley.plan, choice)).toMatchObject({ status: 200 });
      const gift = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: riley.gift! } });
      expect(gift.entitlement_active).toBe(choice === 'keep');
      if (choice === 'remove') {
        // The coach takes Riley back: nobody asks again about the old plan.
        const back = await call(sam.id, 'POST', `/coach/clients/${riley.id}/unarchive`);
        expect(back.status).toBeLessThan(300);
        expect((await look('S2 back on the roster', sam, riley)).asked).toBeNull();
      }
      expect(calls.filter((c) => /void|cancel|Cancel|pause|pay/i.test(c))).toEqual([]);
    });
  });

  describe('S3 Riley ends the plan', () => {
    it('on day 5: never asked', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      jest.setSystemTime(on(0));
      await fail(riley.sub);
      await day(5);
      const own = `/v1/checkout/subscriptions/${riley.plan}/cancel`;
      expect((await call(riley.id, 'POST', own, {})).json).toMatchObject({ outcome: 'ended' });
      await day(11);
      const d = await look('S3 ended by Riley on day 5, day 11', sam, riley);
      expect([d.asked, d.active, d.home[0]]).toEqual([null, true, 'none']);
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(NOTHING);
    });
    it.each(['keep', 'remove'])('on day 12: asked, the plan is over; %s', async (choice) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      await day(12);
      const own = `/v1/checkout/subscriptions/${riley.plan}/cancel`;
      expect((await call(riley.id, 'POST', own, {})).json).toMatchObject({ outcome: 'ended' });
      const d = await look('S3 ended by Riley on day 12', sam, riley);
      expect(d.asked).toMatchObject({ ended: true, state: 'waiting' });
      calls.length = 0;
      const got = await choose(sam.id, riley.plan, choice);
      expect(got).toMatchObject({ status: 200, json: { plan_ended: true } });
      expect(calls).toEqual([]);
      const after = await look(`S3 day 12, ${choice}`, sam, riley);
      expect([after.asked, after.active]).toEqual([null, choice === 'keep']);
    });
  });

  it('S4 two plans of Sam, one paid: not asked until the paid one is over too', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    const club = `sub_${randomUUID()}`;
    const second = await buy(sam.id, riley.id, await pack(sam.id, 'Running club'), { sub: club });
    await unpaid(riley);
    const one = await look('S4 one paid, one closed', sam, riley);
    expect([one.asked, one.active]).toEqual([null, true]);
    for (const id of [riley.plan, second])
      for (const choice of ['keep', 'remove'])
        expect(await choose(sam.id, id, choice)).toEqual(NOTHING);
    expect([sub(club).status, sub(riley.sub).status]).toEqual(['active', 'past_due']);
    // The paid one ends as planned: now only the free package is left.
    await day(25);
    sub(club).status = 'canceled';
    await tell('customer.subscription.deleted', club, {
      ...{ id: club, status: 'canceled', canceled_at: Math.floor(Date.now() / 1000) },
    });
    expect((await look('S4 the paid one is over', sam, riley)).asked).toMatchObject({ plan: PLAN });
  });

  it('S5 two unpaid plans, Riley pays one on day 12: nobody asks, and both choices say so', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    const club = `sub_${randomUUID()}`;
    const second = await buy(sam.id, riley.id, await pack(sam.id, 'Running club'), { sub: club });
    jest.setSystemTime(on(0));
    await fail(riley.sub);
    await fail(club);
    await day(11);
    expect((await item(sam, riley))?.state).toBe('waiting');
    await day(12);
    await settle(club);
    expect(await item(sam, riley)).toBeNull();
    const answers = [
      await choose(sam.id, riley.plan, 'remove'),
      await choose(sam.id, second, 'remove'),
    ];
    say('S5 answers for the unpaid and for the paid one', answers);
    expect(answers).toEqual([NOTHING, PAID]);
    expect((await rows(riley.id)).user.archived_at).toBeNull();
    expect([sub(club).status, sub(riley.sub).status]).toEqual(['active', 'past_due']);
  });

  it('S6 a team: Sam is asked about a client Alex looks after, Alex is refused, and a plan Alex sold', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    const jordan = await client(sam, 'Jordan');
    const alex = await person('coach', 'Alex', sam.id);
    await prisma.coachProfile.create({ data: { user_id: alex, invite_code: `uc-${alex}` } });
    await prisma.teamSubCoachAssignment.create({
      data: { head_coach_id: sam.id, sub_coach_id: alex },
    });
    for (const c of [riley, jordan])
      await prisma.subCoachAssignment.create({
        data: { head_coach_id: sam.id, sub_coach_id: alex, client_id: c.id },
      });
    // Jordan bought the plan from Alex.
    await prisma.clientPurchase.update({
      where: { id: jordan.plan },
      data: { coach_user_id: alex },
    });
    await unpaid(riley, jordan);
    say('S6 Sam is asked', [await item(sam, riley), await item(sam, jordan)]);
    say('S6 the money page of Sam for the plan Alex sold', moneyOf(await desk(sam, jordan)));
    const theirs = await call(alex, 'GET', LIST);
    expect([theirs.status, theirs.json.code]).toEqual([403, 'sub_coach_billing_blocked']);
    expect((await call(alex, 'POST', `${LIST}/${riley.plan}`, { choice: 'remove' })).status).toBe(
      403,
    );
    expect(await item(sam, riley)).toMatchObject({ state: 'waiting' });
    expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
    const clientsOfAlex = (await call(alex, 'GET', '/coach/clients?take=50')).json as Array<{
      id: string;
    }>;
    expect(clientsOfAlex.map((c) => c.id)).toEqual([jordan.id]);
    say('S6 a plan Alex sold: is Sam asked', await item(sam, jordan));
  });

  it('S7 Riley buys the plan again after the unpaid one ended, pays it, and ends it months later', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    await day(14);
    await ends(riley);
    await day(16);
    const again = `sub_${randomUUID()}`;
    await buy(sam.id, riley.id, sam.paid, { sub: again });
    expect((await look('S7 bought again', sam, riley)).asked).toBeNull();
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(NOTHING);
    jest.setSystemTime(on(46));
    await tell('invoice.paid', again, {
      ...{ ...CYCLE, id: `in_${again}_1`, amount_paid: 4900, status: 'paid' },
    });
    jest.setSystemTime(on(76));
    await tell('customer.subscription.deleted', again, {
      ...{ id: again, status: 'canceled', canceled_at: Math.floor(Date.now() / 1000) },
    });
    const d = await look('S7 the paid one ended as planned', sam, riley);
    // Riley owes nothing and paid two months since: is Sam told that the plan is unpaid?
    expect(d.asked).toBeNull();
  });

  it('S8 a Remove is stuck, the plan ends and is refunded, a second tap finishes, then the hourly job', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    once.set('cancelSubscription', () => {
      throw down();
    });
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
    await ends(riley);
    await refund(riley);
    expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
    const tapped = await state(sam, riley);
    say('S8 after the second tap', tapped);
    await hourlyJob();
    await hourlyJob();
    const after = await state(sam, riley);
    say('S8 after the hourly job', after);
    expect([tapped.plan[0], after.plan[0], after.open_operations]).toEqual(['refunded', 'refunded', 0]);
  });

  it('S9 a Remove is stuck and Sam refunds the last payment while the plan still runs', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    once.set('voidInvoice', () => {
      throw down();
    });
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
    await refund(riley);
    await look('S9 refunded while removing', sam, riley);
    await hourlyJob();
    await hourlyJob();
    await look('S9 after the hourly job', sam, riley);
    say('S9 state', await state(sam, riley));
  });

  it('S10 ended unpaid, then the bank reverses two old payments: two disputes', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    await day(14);
    await ends(riley);
    await day(15);
    await dispute(riley, 'created', 'needs_response', 1);
    const one = await look('S10 one dispute', sam, riley);
    await dispute(riley, 'created', 'needs_response', 2);
    const two = await look('S10 two disputes', sam, riley);
    expect([one.asked?.state, two.asked?.state]).toEqual(['waiting', 'waiting']);
    expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
  });

  it('S11 ended unpaid, disputed, and the dispute is won', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    await day(14);
    await ends(riley);
    await dispute(riley, 'created', 'needs_response');
    await dispute(riley, 'closed', 'won');
    const d = await look('S11 won', sam, riley);
    expect(d.asked).toMatchObject({ ended: true, state: 'waiting' });
    expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
    expect(await item(sam, riley)).toBeNull();
  });

  it('S12 outside this change: a plan that never failed ends, and its refund is told twice', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley', null);
    jest.setSystemTime(on(1));
    await ends(riley);
    await day(2);
    await refund(riley);
    const one = await look('S12 told once', sam, riley);
    await refundUpdated(riley);
    const two = await look('S12 told twice', sam, riley);
    expect([one.home[0], two.home[0]]).toEqual(['none', 'none']);
  });

  it('S13 Sam keeps Riley, Riley buys a second plan, and that one stays unpaid too', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    expect((await choose(sam.id, riley.plan, 'keep')).status).toBe(200);
    const club = `sub_${randomUUID()}`;
    const second = await buy(sam.id, riley.id, await pack(sam.id, 'Running club'), { sub: club });
    expect(await item(sam, riley)).toBeNull();
    jest.setSystemTime(on(20));
    await fail(club);
    await day(30);
    await day(31);
    expect(await item(sam, riley)).toMatchObject({ plan: 'Running club', since: on(20).toISOString() });
    const got = await choose(sam.id, second, 'remove');
    say('S13 remove', got);
    expect(got).toMatchObject({ status: 200, json: { plan_name: 'Running club', left: 0 } });
    expect([sub(club).status, sub(riley.sub).status]).toEqual(['canceled', 'canceled']);
    expect((await choices(riley.id)).map((r) => r.choice).sort()).toEqual(['keep', 'remove']);
  });

  it('S14 locked with no other package on day 10; Sam gives the free one on day 12: now Sam is asked', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley', null);
    await unpaid(riley);
    expect((await look('S14 locked', sam, riley)).asked).toBeNull();
    await day(12);
    await buy(sam.id, riley.id, sam.free, { source: GIFT });
    expect(await item(sam, riley)).toMatchObject({ plan: PLAN, state: 'waiting' });
    expect((await choose(sam.id, riley.plan, 'keep')).status).toBe(200);
  });
});
