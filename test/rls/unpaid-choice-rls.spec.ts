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
import { closedPieces } from '../../src/checkout/dunning-v2/unpaid-plan-pieces';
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

(DB_URL ? describe : describe.skip)('UNPAID-CHOICE-BE', () => {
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

  describe('1: who waits', () => {
    it('only the client whose plan closed unpaid and whose other access is free packages of this coach', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley', 'free_package_claim');
      const others = {
        paid: await client(sam, 'Paid'),
        second: await client(sam, 'Second plan'),
        prepaid: await client(sam, 'Prepaid'),
        elsewhere: await client(sam, 'Free elsewhere'),
        theirs: await client(sam, 'Plan of Kim'),
        alone: await client(sam, 'No free package', null),
        moved: await client(sam, 'Moved'),
        archived: await client(sam, 'Archived'),
        deleted: await client(sam, 'Deleted'),
        early: await client(sam, 'Ended on day 3'),
      };
      const [refund, dispute] = [await client(sam, 'Refund'), await client(sam, 'Dispute')];
      await buy(sam.id, others.second.id, await pack(sam.id, 'Running'), {
        sub: `sub_${randomUUID()}`,
      });
      const prepaid = { source: 'invite_grant:prepaid' };
      await buy(sam.id, others.prepaid.id, await pack(sam.id, 'Paid by hand'), prepaid);
      const kim = await coach();
      // Given before the client came from Kim to Sam.
      const theirs = { client_user_id: others.elsewhere.id, coach_user_id: kim.id };
      const given = { status: 'paid', amount_cents: 0, source: GIFT, entitlement_active: true };
      const keys = { stripe_checkout_session_id: randomUUID(), idempotency_key: randomUUID() };
      await prisma.clientPurchase.create({
        data: { ...theirs, ...given, ...keys, package_id: kim.free },
      });
      const sold = { coach_user_id: kim.id, package_id: kim.paid };
      await prisma.clientPurchase.update({ where: { id: others.theirs.plan }, data: sold });
      jest.setSystemTime(on(0));
      for (const c of [riley, ...Object.values(others)]) await fail(c.sub);
      await app.get(DunningV2Service).pauseAfterFullRefund(refund.plan);
      await app.get(DunningV2Service).handleLateReversal({
        ...{
          purchaseId: dispute.plan,
          reversedChargeAt: new Date(),
          disputeId: `dp_${dispute.id}`,
        },
        chargeId: `ch_${dispute.id}`,
      });
      await day(3);
      await call(
        others.early.id,
        'POST',
        `/v1/checkout/subscriptions/${others.early.plan}/cancel`,
        {},
      );
      await day(9);
      expect(await list(sam.id)).toEqual({ total: 0, items: [] });
      const set = (id: string, data: object) => prisma.user.update({ where: { id }, data });
      await day(10);
      await settle(others.paid.sub);
      await set(others.moved.id, { coach_id: kim.id });
      await set(others.archived.id, { archived_at: new Date() });
      await set(others.deleted.id, { deleted_at: new Date() });
      expect(await list(sam.id)).toEqual({
        total: 1,
        items: [
          {
            id: riley.plan,
            client_id: riley.id,
            client_name: 'Riley',
            plan_name: PLAN,
            amount_cents: 4900,
            currency: 'usd',
            unpaid_since: on(0).toISOString(),
            closed_since: on(10).toISOString(),
            plan_ended: false,
            free_plan_names: [FREE],
            state: 'waiting',
          },
        ],
      });
      expect(await list(kim.id)).toEqual({ total: 0, items: [] });
      for (const c of [...Object.values(others), refund, dispute])
        expect([c.name, (await choose(sam.id, c.plan, 'remove')).status]).not.toEqual([
          c.name,
          200,
        ]);
      // The switch off: nobody waits, and nobody is removed.
      process.env.FEATURE_DUNNING_V2 = 'false';
      const off = [await list(sam.id), await choose(sam.id, riley.plan, 'remove')];
      process.env.FEATURE_DUNNING_V2 = 'true';
      expect(off).toEqual([{ total: 0, items: [] }, NOTHING]);
      // The payment service ends the plan by itself on day 14: Riley still waits, and the plan is said to be over.
      jest.setSystemTime(on(14));
      sub(riley.sub).status = 'canceled';
      const ended = {
        id: riley.sub,
        status: 'canceled',
        canceled_at: Math.floor(Date.now() / 1000),
      };
      await tell('customer.subscription.deleted', riley.sub, ended);
      expect((await list(sam.id)).items).toEqual([
        expect.objectContaining({ client_name: 'Riley', plan_ended: true, state: 'waiting' }),
      ]);
    });

    it('longest waiting first, the newest free package first, a hundred at most and all of them counted', async () => {
      const sam = await coach();
      const [late, early] = [await client(sam, 'Late'), await client(sam, 'Early')];
      await buy(sam.id, early.id, await pack(sam.id, 'Second gift'), { source: GIFT });
      jest.setSystemTime(on(0));
      await fail(early.sub);
      jest.setSystemTime(on(1));
      await fail(late.sub);
      await day(11);
      const { items } = await list(sam.id);
      expect(items.map((i) => i.client_name)).toEqual(['Early', 'Late']);
      expect(items[0].free_plan_names).toEqual(['Second gift', FREE]);
      const many = Array.from({ length: 101 }, () => ({ u: randomUUID(), p: randomUUID() }));
      const plain = { coach_id: sam.id, role: 'student' as const, name: 'Any' };
      await prisma.user.createMany({
        data: many.map(({ u }) => ({
          ...{ ...plain, id: u, supabase_id: u, email: `${u}@example.org` },
        })),
      });
      const bought = (id: string, u: string, package_id: string) => ({
        ...{ id, client_user_id: u, coach_user_id: sam.id, package_id },
        ...{ stripe_checkout_session_id: id, idempotency_key: id, entitlement_active: true },
      });
      await prisma.clientPurchase.createMany({
        data: many.flatMap(({ u, p }) => [
          { ...bought(p, u, sam.paid), amount_cents: 4900, status: 'past_due' },
          { ...bought(`g-${p}`, u, sam.free), amount_cents: 0, status: 'paid', source: GIFT },
        ]),
      });
      const cycle = { status: 'active', step_index: 3, locked_out_at: on(12) };
      await prisma.dunningState.createMany({
        data: many.map(({ p }) => ({ purchase_id: p, entered_at: on(2), ...cycle })),
      });
      jest.setSystemTime(on(13));
      const all = await list(sam.id);
      expect([all.total, all.items.length]).toEqual([103, 100]);
      expect(all.items.slice(0, 2).map((i) => i.client_name)).toEqual(['Early', 'Late']);
    });
  });

  describe('2: Keep', () => {
    it('changes nothing but the row and one audit row; a payment opens the plan, a later failure asks again', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      const before = await rows(riley.id);
      const first = await choose(sam.id, riley.plan, 'keep');
      const answer = {
        ...{ id: riley.plan, choice: 'keep', client_id: riley.id, client_name: 'Riley' },
        ...{ plan_name: PLAN, free_plan_names: [FREE], plan_ended: false },
        ...{ chosen_at: on(11).toISOString(), left: 0 },
      };
      expect(first).toEqual({ status: 200, json: answer });
      expect(await rows(riley.id)).toEqual(before);
      expect(calls).toEqual([]);
      const [row] = await choices(riley.id);
      expect(row).toMatchObject({
        ...{ purchase_id: riley.plan, cycle_entered_at: on(0), choice: 'keep' },
        ...{ coach_id: sam.id, client_id: riley.id, chosen_by: sam.id },
        ...{ chosen_at: on(11), done_at: on(11) },
      });
      const [audit] = await prisma.auditLog.findMany({ where: { target_user_id: riley.id } });
      expect(audit).toMatchObject({ actor_id: sam.id, tenant_coach_id: sam.id });
      expect(audit.metadata).toEqual({ choice: 'keep', purchase_ids: [riley.plan] });
      // The same tap again, an hour later: the same answer, nothing done twice. The other one: refused.
      jest.setSystemTime(Date.now() + 3_600_000);
      expect(await choose(sam.id, riley.plan, 'keep')).toEqual(first);
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(CHOSEN);
      expect(await audits(riley.id)).toHaveLength(1);
      expect(await list(sam.id)).toEqual({ total: 0, items: [] });
      await day(20);
      await settle(riley.sub);
      expect((await state(sam, riley)).plan).toEqual(['active', true, false]);
      expect((await call(riley.id, 'GET', '/v1/checkout/dunning')).json.state).toBe('none');
      expect(await names(sam.id)).toEqual([]);
      jest.setSystemTime(on(30));
      await fail(riley.sub);
      await day(39);
      expect(await names(sam.id)).toEqual([]);
      await day(41);
      expect(await names(sam.id)).toEqual(['Riley']);
      expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
      expect(await choices(riley.id)).toHaveLength(2);
    });
  });

  describe('3: Remove', () => {
    it('ends the plan without a charge, takes the free package back, archives, and leaves what Riley logged', async () => {
      const sam = await coach();
      const [riley, jordan] = [await client(sam, 'Riley'), await client(sam, 'Jordan')];
      const done = { workout_name: 'Row', workout_type: 'cardio', date: on(-1) };
      await prisma.workoutSession.create({ data: { user_id: riley.id, ...done } });
      const chat = { coach_id: sam.id, client_id: riley.id, sender_id: riley.id };
      await prisma.coachMessage.create({ data: { ...chat, body: 'See you on Monday' } });
      await unpaid(riley, jordan);
      const before = await logged(riley.id);
      expect(before.workouts).toHaveLength(1);
      const first = await choose(sam.id, riley.plan, 'remove');
      expect(first).toEqual({
        status: 200,
        json: {
          ...{ id: riley.plan, choice: 'remove', client_id: riley.id, client_name: 'Riley' },
          ...{ plan_name: PLAN, free_plan_names: [FREE], plan_ended: true },
          ...{ chosen_at: on(11).toISOString(), left: 1 },
        },
      });
      expect(calls).toEqual([`voidInvoice in_${riley.sub}_1`, `cancelSubscription ${riley.sub}`]);
      expect(await state(sam, riley)).toEqual(REMOVED);
      expect(await names(sam.id)).toEqual(['Jordan']);
      const { notices, ...rest } = await logged(riley.id);
      expect(rest).toEqual({ ...before, notices: undefined });
      // Nothing is sent to Riley: the notices that were there are read, and none came.
      expect(notices.map((n) => n.id).sort()).toEqual(before.notices.map((n) => n.id).sort());
      const written = ['coach.client_archived', 'entitlement.grant_revoked', 'unpaid_plan.chosen'];
      expect(await audits(riley.id)).toEqual(written);
      // The same tap again, and the payment service's own news of the end: nothing is done twice.
      jest.setSystemTime(Date.now() + 3_600_000);
      const news = {
        id: riley.sub,
        status: 'canceled',
        canceled_at: Math.floor(Date.now() / 1000),
      };
      await tell('customer.subscription.deleted', riley.sub, news);
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(first);
      expect(await choose(sam.id, riley.plan, 'keep')).toEqual(CHOSEN);
      expect(calls).toHaveLength(2);
      expect(await audits(riley.id)).toEqual(written);
      expect(await state(sam, riley)).toEqual(REMOVED);
      await hourlyJob();
      expect(await state(sam, riley)).toEqual(REMOVED);
    });

    it('8: two unpaid plans are one entry that names the longest unpaid, and one tap ends both', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      const club = `sub_${randomUUID()}`;
      const second = await buy(sam.id, riley.id, await pack(sam.id, 'Running club'), { sub: club });
      jest.setSystemTime(on(0));
      await fail(club);
      jest.setSystemTime(on(2));
      await fail(riley.sub);
      await day(11);
      // Until the second plan is closed too, it is a live one: Riley does not wait.
      expect(await list(sam.id)).toEqual({ total: 0, items: [] });
      await day(13);
      const { total, items } = await list(sam.id);
      expect([total, items.map((i) => i.plan_name)]).toEqual([1, ['Running club']]);
      const { status, json } = (await choose(sam.id, second, 'remove')) as Awaited<
        ReturnType<typeof call>
      >;
      expect([status, json.plan_name, json.left]).toEqual([200, 'Running club', 0]);
      expect([sub(club).status, sub(riley.sub).status]).toEqual(['canceled', 'canceled']);
      expect(await choices(riley.id)).toHaveLength(2);
      expect((await rows(riley.id)).purchases.map((p) => p.status).sort()).toEqual([
        ...['canceled', 'canceled', 'revoked'],
      ]);
    });

    it('8: Keep counts for both plans, and a plan that ended before is not one of them', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      const club = `sub_${randomUUID()}`;
      await buy(sam.id, riley.id, await pack(sam.id, 'Running club'), { sub: club });
      const old = `sub_${randomUUID()}`;
      const over = await buy(sam.id, riley.id, await pack(sam.id, 'Old plan'), { sub: old });
      jest.setSystemTime(on(0));
      for (const id of [riley.sub, club, old]) await fail(id);
      await day(3);
      await call(riley.id, 'POST', `/v1/checkout/subscriptions/${over}/cancel`, {});
      await day(10);
      expect(await choose(sam.id, over, 'keep')).toEqual(NOTHING);
      expect((await choose(sam.id, riley.plan, 'keep')).status).toBe(200);
      expect(await names(sam.id)).toEqual([]);
      expect((await choices(riley.id)).map((r) => r.choice)).toEqual(['keep', 'keep']);
    });
  });

  describe('4: the money comes meanwhile', () => {
    const cases: Array<[string, (sam: Sam, c: Client) => Promise<unknown>]> = [
      [
        'before the tap, and this server knows it',
        async (sam, c) => {
          await settle(c.sub);
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PAID);
        },
      ],
      [
        'before the tap, and the event has not come yet',
        async (sam, c) => {
          paid(c.sub);
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PAID);
        },
      ],
      [
        'between the row and the payment service, and this server knows it',
        async (sam, c) => {
          const real = ClientBillingService.prototype.cancelPlan;
          const spy = jest
            .spyOn(ClientBillingService.prototype, 'cancelPlan')
            .mockImplementation(async function (this: ClientBillingService, ...asked) {
              spy.mockRestore();
              await settle(c.sub);
              return real.apply(this, asked);
            });
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PAID);
        },
      ],
      [
        'between the row and the payment service',
        async (sam, c) => {
          once.set('listOpenInvoices', () => paid(c.sub));
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PAID);
        },
      ],
      [
        'between the list of the bills and the void',
        async (sam, c) => {
          once.set('voidInvoice', () => paid(c.sub));
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PAID);
        },
      ],
      [
        'after a Remove that got stuck, before the hourly job',
        async (sam, c) => {
          once.set('voidInvoice', () => {
            throw down();
          });
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PENDING);
          expect((await list(sam.id)).items.map((i) => i.state)).toEqual(['removing']);
          paid(c.sub);
          await hourlyJob();
        },
      ],
      [
        'after a Remove that got stuck, before the second tap',
        async (sam, c) => {
          once.set('voidInvoice', () => {
            throw down();
          });
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PENDING);
          paid(c.sub);
          expect(await choose(sam.id, c.plan, 'remove')).toEqual(PAID);
        },
      ],
    ];
    it.each(cases)('%s: the plan and its renewals stay on', async (_name, happens) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      await happens(sam, riley);
      expect(await state(sam, riley)).toEqual(WENT_ON);
      expect(calls.filter((c) => /cancel|CancelAt/i.test(c))).toEqual([]);
      expect(await audits(riley.id)).toEqual([]);
      // The payment event comes now, or once more, and the hourly job runs: nothing changes any more.
      await hears(riley.sub);
      await hourlyJob();
      expect(await state(sam, riley)).toEqual(WENT_ON);
      expect(await choose(sam.id, riley.plan, 'keep')).toEqual(PAID);
      // The next failure is a new cycle and asks again.
      jest.setSystemTime(on(40));
      await fail(riley.sub);
      await day(51);
      expect(await names(sam.id)).toEqual(['Riley']);
    });

    describe('two bills are open and only the older one is paid', () => {
      it.each([true, false])('the void was answered: %s', async (answered) => {
        const sam = await coach();
        const riley = await client(sam, 'Riley');
        await unpaid(riley);
        const { bills } = sub(riley.sub);
        bills.push({ id: `in_${riley.sub}_2`, status: 'open' });
        const older = () => void (bills[1].status = 'paid');
        const unknown = () => {
          once.set('retrieveInvoice', () => {
            throw down();
          });
          throw down();
        };
        once.set('voidInvoice', answered ? older : unknown);
        const first = await choose(sam.id, riley.plan, 'remove');
        if (!answered) {
          expect(first).toEqual(PENDING);
          older();
        }
        expect(answered ? first : await choose(sam.id, riley.plan, 'remove')).toEqual(PAID);
        expect(bills.map((b) => b.status)).toEqual(['paid', 'paid', 'open']);
        expect([sub(riley.sub).status, sub(riley.sub).cancel_at_period_end]).toEqual([
          ...['past_due', false],
        ]);
        const after = await state(sam, riley);
        expect([after.gift, after.archived, after.choice, after.open_operations]).toEqual([
          ...[['paid', true], false, [], 0],
        ]);
      });
    });

    describe('a Remove is stuck, two bills are open, and this server hears that Riley paid the older one', () => {
      type Tap = () => Promise<unknown>;
      const own = (c: Client) => () =>
        call(c.id, 'POST', `/v1/checkout/subscriptions/${c.plan}/cancel`, {});
      /** The newer bill is void, and the void of the older one fails; then Riley pays that one. */
      const voided = async (c: Client, tap: Tap) => {
        const { listOpenInvoices } = pay;
        pay.listOpenInvoices = async (id) => ((await listOpenInvoices(id)) as object[]).reverse();
        const second = () => {
          throw down();
        };
        once.set('voidInvoice', () => void once.set('voidInvoice', second));
        const answer = await tap();
        pay.listOpenInvoices = listOpenInvoices;
        expect(sub(c.sub).bills.map((b) => b.status)).toEqual(['paid', 'open', 'void']);
        await settle(c.sub);
        return answer;
      };
      /** Riley was paying in the app as Sam tapped, and the bank took one bill of the two. */
      const paying = async (c: Client, tap: Tap) => {
        let answer: unknown;
        await whilePaying(c, async () => {
          answer = await tap();
          sub(c.sub).bills[1].status = 'paid';
          await hears(c.sub);
        });
        return answer;
      };
      /** And then the bank declines the newer bill once more: a new cycle begins. */
      const declined = async (c: Client, tap: Tap) => {
        const answer = await paying(c, tap);
        const id = sub(c.sub).bills[2].id;
        const again = { ...CYCLE, id, attempt_count: 2, status: 'open' };
        await tell('invoice.payment_failed', c.sub, again);
        return answer;
      };
      const story = async (happens: typeof voided, ask: (sam: Sam, c: Client) => Tap) => {
        const sam = await coach();
        const riley = await client(sam, 'Riley');
        await unpaid(riley);
        sub(riley.sub).bills.push({ id: `in_${riley.sub}_2`, status: 'open' });
        const answer = await happens(riley, ask(sam, riley));
        const [cycle] = (await rows(riley.id)).cycles;
        return { sam, riley, answer, cycle: cycle.status };
      };
      const remove = (sam: Sam, c: Client) => () => choose(sam.id, c.plan, 'remove');
      const stories = [
        ['the void of it failed', voided, 'resolved', PAID],
        ['Riley was paying in the app', paying, 'resolved', PAID],
        ['Riley was paying in the app, and the newer one fails again', declined, 'active', NOTHING],
      ] as const;

      describe.each(['the hourly job', 'a second tap'])('%s leaves the paid plan alone', (who) => {
        it.each(stories)('%s', async (_name, happens, cycle, told) => {
          const told_of = await story(happens, remove);
          const { sam, riley } = told_of;
          expect([told_of.answer, told_of.cycle]).toEqual([PENDING, cycle]);
          const books = structuredClone(sub(riley.sub));
          if (who === 'a second tap') expect(await remove(sam, riley)()).toEqual(told);
          await hourlyJob();
          await hourlyJob();
          const after = await state(sam, riley);
          expect([after.gift, after.archived, after.pieces_to_come]).toEqual([
            ...[['paid', true], false, [1, 1]],
          ]);
          expect([after.choice, after.open_operations, after.cycle]).toEqual([
            ...[[], 0, [[cycle, false]]],
          ]);
          expect(after.plan.slice(1)).toEqual([true, false]);
          // Nothing was asked of the payment service any more, and nobody is told that a choice was made.
          expect(sub(riley.sub)).toEqual(books);
          expect(calls.filter((c) => /cancel|CancelAt/i.test(c))).toEqual([]);
          expect(await audits(riley.id)).toEqual([]);
        });
      });

      it('pin: a cancel of the own that got stuck the same way still ends the plan, as before', async () => {
        const { sam, riley, answer, cycle } = await story(voided, (_sam, c) => own(c));
        expect([answer, cycle]).toMatchObject([{ status: 503 }, 'resolved']);
        await hourlyJob();
        const after = await state(sam, riley);
        expect([after.plan, after.gift, after.archived]).toEqual([
          ...[['canceled', false, false], ['paid', true], false],
        ]);
        expect([after.open_operations, sub(riley.sub).status]).toEqual([0, 'canceled']);
      });
    });

    it('paid, and a dispute was opened meanwhile: the plan is left alone and stays a disputed one', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      once.set('voidInvoice', () => {
        throw down();
      });
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
      await app.get(DunningV2Service).handleLateReversal({
        ...{ purchaseId: riley.plan, reversedChargeAt: new Date(), disputeId: `dp_${riley.id}` },
        chargeId: `ch_${riley.id}`,
      });
      paid(riley.sub);
      // A dispute is another case: there is nothing to choose any more, and the hourly job leaves the paid plan alone.
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(NOTHING);
      await hourlyJob();
      expect(sub(riley.sub)).toMatchObject({ status: 'active', cancel_at_period_end: false });
      const after = await state(sam, riley);
      expect([after.gift, after.archived, after.choice, after.cycle]).toEqual([
        ...[['paid', true], false, [], [['active', false]]],
      ]);
    });

    it('a cancel that Riley began before the tap stays the one of Riley: paid, it still ends with the period', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      once.set('cancelSubscription', () => {
        throw down();
      });
      const own = `/v1/checkout/subscriptions/${riley.plan}/cancel`;
      expect((await call(riley.id, 'POST', own, {})).status).toBe(503);
      jest.setSystemTime(Date.now() + 60_000);
      // The bank takes the money of a new bill before the end came through.
      sub(riley.sub).bills.push({ id: `in_${riley.sub}_2`, status: 'paid' });
      sub(riley.sub).status = 'active';
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PAID);
      expect(sub(riley.sub).cancel_at_period_end).toBe(true);
      const after = await state(sam, riley);
      expect([after.plan, after.gift, after.archived, after.choice]).toEqual([
        ...[['active', true, true], ['paid', true], false, []],
      ]);
    });

    it('a new paid plan bought between the two halves: Riley stays, and the row is gone', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      const stop = jest
        .spyOn(PurchaseFanoutService.prototype, 'cancelPendingForPurchase')
        .mockImplementation(async (_id, reason) => {
          if (reason === 'grant_revoked') throw new Error('the database is gone');
          return 0;
        });
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
      stop.mockRestore();
      await buy(sam.id, riley.id, sam.paid, { sub: `sub_${randomUUID()}` });
      await hourlyJob();
      const after = await state(sam, riley);
      expect([after.gift, after.archived, after.choice, after.in_the_list]).toEqual([
        ...[['paid', true], false, [], false],
      ]);
    });
  });

  describe('5: the payment service or the database fails', () => {
    const fails = (what: string) => async (_c: Client) =>
      void once.set(what, () => {
        throw down();
      });
    /** `answer`, what Sam reads; `finished`: whether the row stands and the plan is on its way out. */
    const cases: Array<[string, object, (c: Client) => Promise<unknown>]> = [
      ['the list of the open bills', UNREACHABLE, fails('listOpenInvoices')],
      ['the void', PENDING, fails('voidInvoice')],
      ['the end of the plan', PENDING, fails('cancelSubscription')],
      [
        'the look after the void',
        PENDING,
        async (c) =>
          void once.set('voidInvoice', () => {
            once.set('retrieveSubscription', () => {
              throw down();
            });
            void c;
          }),
      ],
      [
        'the second half, once',
        PENDING,
        async () => {
          const real = PurchaseFanoutService.prototype.cancelPendingForPurchase;
          const spy = jest
            .spyOn(PurchaseFanoutService.prototype, 'cancelPendingForPurchase')
            .mockImplementation(async function (this: PurchaseFanoutService, id, reason, tx) {
              if (reason !== 'grant_revoked') return real.call(this, id, reason, tx);
              spy.mockRestore();
              throw new Error('the database is gone');
            });
        },
      ],
    ];
    describe.each(['the hourly job', 'a second tap'])('%s finishes it', (who) => {
      it.each(cases)('%s', async (_name, answer, breaks) => {
        const sam = await coach();
        const riley = await client(sam, 'Riley');
        await unpaid(riley);
        const before = await rows(riley.id);
        await breaks(riley);
        expect(await choose(sam.id, riley.plan, 'remove')).toEqual(answer);
        if (answer === UNREACHABLE) {
          // Nothing was changed and no row is left: Riley waits as before, and the job has nothing to finish.
          expect(await rows(riley.id)).toEqual(before);
          expect(await choices(riley.id)).toEqual([]);
          await hourlyJob();
          expect(await choices(riley.id)).toEqual([]);
          expect((await list(sam.id)).items.map((i) => i.state)).toEqual(['waiting']);
          expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
        } else {
          const { total, items } = await list(sam.id);
          expect([total, items.map((i) => [i.state, i.id])]).toEqual([
            1,
            [['removing', riley.plan]],
          ]);
          expect(await choose(sam.id, riley.plan, 'keep')).toEqual(CHOSEN);
          expect(await audits(riley.id)).toEqual([]);
          if (who === 'the hourly job') await hourlyJob();
          else expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
        }
        expect(await state(sam, riley)).toEqual(REMOVED);
        expect(await audits(riley.id)).toHaveLength(3);
        const again = (await choose(sam.id, riley.plan, 'remove')) as Awaited<
          ReturnType<typeof call>
        >;
        expect([again.status, again.json?.free_plan_names]).toEqual([200, [FREE]]);
      });
    });
  });

  it('5: a Remove that stands is not forgotten by a second failure, also when no step was taken yet', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    await whilePaying(riley, async () =>
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING),
    );
    expect((await rows(riley.id)).operations).toEqual([]);
    once.set('listOpenInvoices', () => {
      throw down();
    });
    // Not 502: Sam was told before that Riley is being removed.
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
    expect((await choices(riley.id)).map((r) => [r.choice, r.done_at])).toEqual([['remove', null]]);
    expect((await list(sam.id)).items.map((i) => i.state)).toEqual(['removing']);
    await hourlyJob();
    expect(await state(sam, riley)).toEqual(REMOVED);
  });

  it('5: the plan ends by itself and is refunded in full while a Remove is stuck: finished, and "refunded" stays', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    once.set('cancelSubscription', () => {
      throw down();
    });
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
    await ends(riley);
    await refund(riley);
    expect((await list(sam.id)).items.map((i) => i.state)).toEqual(['removing']);
    await hourlyJob();
    expect(await state(sam, riley)).toEqual({ ...REMOVED, plan: ['refunded', false, false] });
  });

  it('UNPAID-RARE-BE: the same, and Sam taps Remove again before the hourly job: "refunded" stays, the file stays open', async () => {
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
    for (const job of [async () => undefined, hourlyJob, hourlyJob]) {
      await job();
      expect(await state(sam, riley)).toEqual({ ...REMOVED, plan: ['refunded', false, false] });
      expect((await closedPieces(prisma, riley.id, new Date())).ids).toEqual([]);
    }
  });

  it('UNPAID-RARE-BE: a cancel of the own that got stuck, and the plan ended: the next tap leaves nothing to do', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    once.set('cancelSubscription', () => {
      throw down();
    });
    const tap = () => call(riley.id, 'POST', `/v1/checkout/subscriptions/${riley.plan}/cancel`, {});
    expect((await tap()).status).toBe(503);
    await ends(riley);
    expect((await state(sam, riley)).open_operations).toBe(1);
    expect((await tap()).json).toMatchObject({ outcome: 'already_ended' });
    const after = await state(sam, riley);
    expect([after.plan, after.open_operations]).toEqual([['canceled', false, false], 0]);
    await hourlyJob();
    expect(await state(sam, riley)).toEqual(after);
  });

  it('5 and 8: one plan ended and the other could not be: it goes on, it does not start again', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    const club = `sub_${randomUUID()}`;
    await buy(sam.id, riley.id, await pack(sam.id, 'Running club'), { sub: club });
    jest.setSystemTime(on(0));
    await fail(club);
    await fail(riley.sub);
    await day(11);
    once.set('cancelSubscription', () => {
      once.set('listOpenInvoices', () => {
        throw down();
      });
    });
    const { items } = await list(sam.id);
    const id = items[0].id as string;
    expect(await choose(sam.id, id, 'remove')).toEqual(PENDING);
    expect((await list(sam.id)).items.map((i) => i.state)).toEqual(['removing']);
    await hourlyJob();
    expect([sub(club).status, sub(riley.sub).status]).toEqual(['canceled', 'canceled']);
    expect((await choices(riley.id)).map((c) => c.done_at !== null)).toEqual([true, true]);
    expect((await rows(riley.id)).user.archived_at).not.toBeNull();
  });

  describe('6: two taps at once', () => {
    it('Remove twice: done once', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      const two = await Promise.all([1, 2].map(() => choose(sam.id, riley.plan, 'remove')));
      for (const one of two) if (one.status !== 200) expect(one).toEqual(PENDING);
      expect(two.map((t) => t.status)).toContain(200);
      expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
      expect(await state(sam, riley)).toEqual(REMOVED);
      expect(calls).toEqual([`voidInvoice in_${riley.sub}_1`, `cancelSubscription ${riley.sub}`]);
      expect(await audits(riley.id)).toHaveLength(3);
    });

    it('Keep and Remove: one wins, the other is told', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      const two = await Promise.all(
        ['keep', 'remove'].map((choice) => choose(sam.id, riley.plan, choice)),
      );
      expect(two.map((t) => t.status).sort()).toEqual([200, 409]);
      expect(two).toContainEqual(CHOSEN);
      const kept = two[0].status === 200;
      expect((await choices(riley.id)).map((r) => r.choice)).toEqual([kept ? 'keep' : 'remove']);
      expect((await state(sam, riley)).archived).toBe(!kept);
    });
  });

  it("7: nobody but Riley's own coach reads or chooses, and nothing else is accepted", async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    const other = (await coach()).id;
    jest.setSystemTime(on(11));
    const assistant = await person('coach', 'Assistant', sam.id);
    await prisma.teamSubCoachAssignment.create({
      data: { head_coach_id: sam.id, sub_coach_id: assistant },
    });
    const at = `${LIST}/${riley.plan}`;
    const code = async (who: string | null, method: string, path: string, body?: object) => {
      const { status, json } = await call(who, method, path, body);
      return [status, json?.code];
    };
    const remove = { choice: 'remove' };
    const blocked = [403, 'sub_coach_billing_blocked'];
    expect(await code(assistant, 'GET', LIST)).toEqual(blocked);
    expect(await code(assistant, 'POST', at, remove)).toEqual(blocked);
    expect((await code(riley.id, 'GET', LIST))[0]).toBe(403);
    expect((await code(riley.id, 'POST', at, remove))[0]).toBe(403);
    expect((await code(null, 'GET', LIST))[0]).toBe(401);
    expect((await code(null, 'POST', at, remove))[0]).toBe(401);
    expect(await list(other)).toEqual({ total: 0, items: [] });
    expect(await choose(other, riley.plan, 'remove')).toEqual(NOTHING);
    expect(await choose(sam.id, randomUUID(), 'remove')).toEqual(NOTHING);
    expect(await choose(sam.id, 'not-an-id', 'keep')).toEqual(NOTHING);
    expect(await choose(sam.id, riley.gift!, 'remove')).toEqual(NOTHING);
    for (const body of [
      {},
      { choice: 'archive' },
      { choice: ['remove'] },
      { ...remove, force: true },
    ])
      expect([body, (await code(sam.id, 'POST', at, body))[0]]).toEqual([body, 400]);
    expect([calls, await choices(riley.id)]).toEqual([[], []]);
    expect(await names(sam.id)).toEqual(['Riley']);
  });

  it('9: the doors of today answer and write as before', async () => {
    const sam = await coach();
    const [riley, jordan, kim] = [
      await client(sam, 'Riley'),
      await client(sam, 'Jordan'),
      await client(sam, 'Kim'),
    ];
    await unpaid(riley, jordan, kim);
    // A client's own cancel, paid meanwhile: the period is kept and the renewal is off.
    once.set('voidInvoice', () => paid(riley.sub));
    const own = `/v1/checkout/subscriptions/${riley.plan}/cancel`;
    const kept = await call(riley.id, 'POST', own, {});
    expect(kept.json).toMatchObject({ outcome: 'scheduled', paid_period_kept: true });
    expect((await state(sam, riley)).plan).toEqual(['active', true, true]);
    expect(sub(riley.sub).cancel_at_period_end).toBe(true);
    // The coach's cancel.
    const theirs = `/v1/coach/clients/${jordan.id}/payments/${jordan.plan}/cancel`;
    const ended = await call(sam.id, 'POST', theirs, { idempotency_key: randomUUID() });
    expect(ended.json.outcome).toBe('ended');
    // Revoke and archive: each its own answer and its own audit row.
    const revoke = { client_user_id: kim.id, reason: 'moved on' };
    const revoked = await call(sam.id, 'POST', '/v1/entitlements/grants/revoke', revoke);
    expect(revoked.json).toEqual({ revoked: 1, purchase_ids: [kim.gift] });
    const gift = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: kim.gift! } });
    expect(gift).toMatchObject({
      status: 'revoked',
      entitlement_active: false,
      canceled_at: on(11),
    });
    expect(gift.grant_metadata).toEqual({
      ...{
        revoked_at: on(11).toISOString(),
        revoked_by_user_id: sam.id,
        revoke_reason: 'moved on',
      },
    });
    const archived = await call(sam.id, 'POST', `/coach/clients/${kim.id}/archive`);
    expect(archived.status).toBe(200);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: kim.id } })).archived_at).toEqual(
      on(11),
    );
    const log = await prisma.auditLog.findMany({
      where: { target_user_id: kim.id },
      orderBy: { action: 'asc' },
    });
    expect(log.map((a) => [a.actor_id, a.tenant_coach_id, a.target_type, a.metadata])).toEqual(
      expect.arrayContaining([
        [sam.id, sam.id, 'user', null],
        [
          ...[sam.id, sam.id, 'client_purchase'],
          { source: GIFT, package_id: sam.free, reason: 'moved on' },
        ],
      ]),
    );
    expect(log).toHaveLength(2);
  });

  it('be the coach: 45 clients, three waiting: one removed, one kept, the third pays', async () => {
    const sam = await coach();
    const all: Client[] = [];
    for (let i = 0; i < 42; i++) all.push(await client(sam, `Client ${i + 1}`));
    const [riley, jordan, kim] = [
      await client(sam, 'Riley'),
      await client(sam, 'Jordan'),
      await client(sam, 'Kim'),
    ];
    await unpaid(riley, jordan, kim);
    const say = (what: string, got: unknown) =>
      process.stdout.write(`COACH ${what}: ${JSON.stringify(got)}\n`);
    const roster = async () =>
      prisma.user.count({ where: { coach_id: sam.id, role: 'student', archived_at: null } });
    say('the list', await list(sam.id));
    const removed = await choose(sam.id, riley.plan, 'remove');
    say('remove Riley', removed);
    const kept = await choose(sam.id, jordan.plan, 'keep');
    say('keep Jordan', kept);
    paid(kim.sub);
    const came = await choose(sam.id, kim.plan, 'remove');
    say('remove Kim, who has just paid', came);
    const last = await list(sam.id);
    say('the list', last);
    say('active clients', await roster());
    expect([removed.status, kept.status, came]).toEqual([200, 200, PAID]);
    expect([last, await roster()]).toEqual([{ total: 0, items: [] }, 44]);
  });

  describe('the table', () => {
    const text = (name: string) =>
      readFileSync(
        join(__dirname, '../../prisma/migrations/20270502015250_unpaid_plan_choice', name),
        'utf8',
      )
        .replace(/^\s*--.*$/gm, '')
        .split(/;\s*$/m)
        .map((s) => s.trim())
        .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));
    const apply = (name: string) =>
      prisma.$transaction(async (tx) => {
        for (const s of text(name)) await tx.$executeRawUnsafe(s);
      });

    it("is the server's alone, goes with the account, and one plan and cycle has one row", async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      await choose(sam.id, riley.plan, 'keep');
      const [row] = await choices(riley.id);
      expect(row).toBeTruthy();
      for (const role of ['anon', 'authenticated'])
        for (const sql of [
          'SELECT * FROM "UnpaidPlanChoice"',
          `UPDATE "UnpaidPlanChoice" SET "choice" = 'remove'`,
          'DELETE FROM "UnpaidPlanChoice"',
        ])
          await expect(
            prisma.$transaction(async (tx) => {
              await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
              const claims = JSON.stringify({ sub: riley.id, role });
              await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${claims}, true)`;
              await tx.$executeRaw`SELECT set_config('app.current_user_id', ${riley.id}, true)`;
              await tx.$queryRawUnsafe(sql);
            }),
          ).rejects.toThrow(/42501|permission denied/);
      const { id: _id, ...copy } = row;
      await expect(prisma.unpaidPlanChoice.create({ data: copy })).rejects.toThrow(/Unique/);
      const other = { ...copy, cycle_entered_at: on(1), choice: 'archive' };
      await expect(prisma.unpaidPlanChoice.create({ data: other })).rejects.toThrow();
      const rls = await prisma.$queryRaw<Array<{ on: boolean; forced: boolean }>>`
        SELECT relrowsecurity AS "on", relforcerowsecurity AS "forced" FROM pg_class
         WHERE oid = '"UnpaidPlanChoice"'::regclass`;
      expect(rls).toEqual([{ on: true, forced: true }]);
      await prisma.clientPurchase.delete({ where: { id: riley.plan } });
      expect(await choices(riley.id)).toEqual([]);
    });

    it('comes and goes with its migration and nothing else does', async () => {
      const tables = () =>
        prisma.$queryRaw<Array<{ name: string }>>`
          SELECT relname AS name FROM pg_class WHERE relnamespace = 'public'::regnamespace ORDER BY 1`;
      const before = await tables();
      await apply('down.sql');
      const without = await tables();
      expect(
        before.filter((b) => !without.some((w) => w.name === b.name)).map((t) => t.name),
      ).toEqual([
        'UnpaidPlanChoice',
        'UnpaidPlanChoice_client_id_idx',
        'UnpaidPlanChoice_coach_id_client_id_idx',
        'UnpaidPlanChoice_pkey',
        'UnpaidPlanChoice_purchase_id_cycle_entered_at_key',
      ]);
      await apply('migration.sql');
      expect(await tables()).toEqual(before);
    });
  });
});
