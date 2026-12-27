/**
 * LS round 2, growth-project-backend#1447, on the harness of unpaid-choice-rls.spec.ts: the coach decides what happens with a client whose plan stayed unpaid (owner #203-E233): off the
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
import { closedPieces } from '../../src/checkout/dunning-v2/unpaid-plan-pieces';
import { PrismaService } from '../../src/prisma.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('ls-1447-r2-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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

(DB_URL ? describe : describe.skip)('LS round 2, growth-project-backend#1447', () => {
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

  // ── LS round 2: what this seat adds to the harness ───────────────────────
  pay.retrieveCharge = async (id: string) => ({
    ...{ id, amount: 4900, currency: 'usd', payment_intent: id.replace(/^ch\d*_/, 'pi_') },
  });
  pay.listChargeRefunds = async (id: string) => ({
    has_more: false,
    data: [
      { id: id.replace(/^ch\d*_/, 're_'), amount: 4900, currency: 'usd', status: 'succeeded' },
    ],
  });
  const row = (c: Client) =>
    prisma.clientPurchase.findUniqueOrThrow({ where: { id: c.plan }, include: { dunning: true } });
  const waits = async (sam: Sam, c: Client) => {
    const it = (await list(sam.id)).items.find((i) => i.client_id === (c.id as never));
    return it ? [it.state, it.plan_ended] : null;
  };
  const event = (type: string, object: object) =>
    app
      .get(BillingService)
      .handleEvent({ id: `evt_${randomUUID()}`, type, data: { object } } as never);
  const intent = async (c: Client) => {
    const data = { stripe_payment_intent_id: `pi_${c.plan}` };
    await prisma.clientPurchase.update({ where: { id: c.plan }, data });
    return data.stripe_payment_intent_id;
  };
  /** The other event the payment service sends of one full refund. */
  const refundUpdated = (c: Client) =>
    event('refund.updated', {
      ...{ id: `re_${c.plan}`, charge: `ch_${c.plan}`, amount: 4900, currency: 'usd' },
      status: 'succeeded',
    });
  const dispute = async (c: Client, n: string) => {
    const payment_intent = await intent(c);
    await event('charge.dispute.created', {
      ...{ id: `dp${n}_${c.plan}`, charge: `ch${n}_${c.plan}`, payment_intent, amount: 4900 },
      ...{ currency: 'usd', status: 'needs_response', reason: 'general' },
      created: Math.floor(Date.now() / 1000),
    });
  };
  const fails = (what: string) =>
    once.set(what, () => {
      throw down();
    });
  /** The files of the plan that this client may not open now. */
  const filesClosed = async (c: Client) => {
    const drops = await prisma.scheduledDrop.findMany({
      where: { client_purchase_id: c.plan, materialised_ref: { not: null } },
    });
    expect(drops.length).toBeGreaterThan(0);
    const { ids } = await closedPieces(prisma, c.id, new Date());
    return drops.filter((d) => ids.includes(d.materialised_ref as string)).length;
  };
  const endedUnpaid = async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    jest.setSystemTime(on(14));
    await ends(riley);
    return { sam, riley };
  };
  const say = (what: string, got: unknown) =>
    process.stdout.write(`LS ${what}: ${JSON.stringify(got)}\n`);

  describe('A: a Remove got stuck, the plan ended by itself and was refunded in full', () => {
    it.each(['the hourly job', 'a second tap, then the hourly job'])(
      '%s: "refunded" stays, the files stay open',
      async (who) => {
        const sam = await coach();
        const riley = await client(sam, 'Riley');
        await unpaid(riley);
        fails('cancelSubscription');
        expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
        await ends(riley);
        await refund(riley);
        if (who !== 'the hourly job') {
          expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
          expect([(await row(riley)).status, await filesClosed(riley)]).toEqual(['refunded', 0]);
        }
        await hourlyJob();
        await hourlyJob();
        const after = await state(sam, riley);
        say(`A ${who}`, [after.plan, after.open_operations, await filesClosed(riley)]);
        expect([
          after.plan[0],
          await filesClosed(riley),
          after.archived,
          after.open_operations,
        ]).toEqual([...['refunded', 0, true, 0]]);
      },
    );
  });

  describe('B: a Remove got stuck at the first void, two bills are open, and Riley pays the older one', () => {
    const stuck = async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      sub(riley.sub).bills.push({ id: `in_${riley.sub}_2`, status: 'open' });
      fails('voidInvoice');
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
      expect(sub(riley.sub).bills.map((b) => b.status)).toEqual(['paid', 'open', 'open']);
      sub(riley.sub).bills[1].status = 'paid';
      await hears(riley.sub);
      return { sam, riley };
    };
    it.each(['the hourly job', 'a second tap'])(
      'pin: this server heard of it, %s: the plan goes on',
      async (who) => {
        const { sam, riley } = await stuck();
        if (who === 'a second tap')
          expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PAID);
        await hourlyJob();
        const after = await state(sam, riley);
        expect([
          after.plan,
          after.gift,
          after.archived,
          after.choice,
          after.open_operations,
        ]).toEqual([...[['active', true, false], ['paid', true], false, [], 0]]);
      },
    );
    it.each(['the hourly job', 'a second tap'])(
      'and then the bank declines the newer one once more, %s: the plan goes on',
      async (who) => {
        const { sam, riley } = await stuck();
        const id = sub(riley.sub).bills[2].id;
        await tell('invoice.payment_failed', riley.sub, {
          ...CYCLE,
          id,
          attempt_count: 2,
          status: 'open',
        });
        const { status, entitlement_active, dunning } = await row(riley);
        say('B before the job', [status, entitlement_active, dunning?.status, dunning?.entered_at]);
        if (who === 'a second tap') say('B second tap', await choose(sam.id, riley.plan, 'remove'));
        await hourlyJob();
        const after = await state(sam, riley);
        say(`B ${who}`, after);
        expect([sub(riley.sub).status, after.plan[0] !== 'canceled', after.archived]).toEqual([
          ...['past_due', true, false],
        ]);
      },
    );
  });

  it('C: a Remove got stuck, Riley paid, and Sam gave the money back: a refunded plan, Riley stays', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    fails('voidInvoice');
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
    await settle(riley.sub);
    await refund(riley);
    const was = (await row(riley)).dunning;
    await hourlyJob();
    const after = await state(sam, riley);
    const now = (await row(riley)).dunning;
    say('C', [after, was?.last_failure_reason, now?.last_failure_reason]);
    expect([
      after.plan[0],
      after.gift,
      after.archived,
      after.choice,
      after.open_operations,
    ]).toEqual([...['refunded', ['paid', true], false, [], 0]]);
    expect(now?.last_failure_reason).toBe('charge_refunded');
  });

  describe('D: a plan that ended unpaid, and the news of its money', () => {
    it('one full refund told by both events, twice each: still asked about, and nothing of the cycle changes', async () => {
      const { sam, riley } = await endedUnpaid();
      await refund(riley);
      const before = await row(riley);
      await refundUpdated(riley);
      await refund(riley);
      await refundUpdated(riley);
      expect((await row(riley)).dunning).toEqual(before.dunning);
      expect([(await row(riley)).status, await waits(sam, riley)]).toEqual([
        ...['refunded', ['waiting', true]],
      ]);
    });
    it('two payments disputed: still asked about', async () => {
      const { sam, riley } = await endedUnpaid();
      await dispute(riley, '');
      expect(await waits(sam, riley)).toEqual(['waiting', true]);
      const before = await filesClosed(riley);
      await dispute(riley, '2');
      const { status, dunning } = await row(riley);
      say('D files closed before and after', [before, await filesClosed(riley)]);
      say('D two disputes', [
        status,
        dunning?.status,
        dunning?.last_failure_reason,
        await waits(sam, riley),
      ]);
      expect(await waits(sam, riley)).toEqual(['waiting', true]);
    });
    it('one payment refunded in full and an older one disputed: still asked about', async () => {
      const { sam, riley } = await endedUnpaid();
      await refund(riley);
      await dispute(riley, '2');
      const { status, dunning } = await row(riley);
      say('D refund, then a dispute', [status, dunning?.status, await waits(sam, riley)]);
      expect(await waits(sam, riley)).toEqual(['waiting', true]);
    });
    it('removed first, then refunded and told twice: the same answer to the same tap, nobody is locked', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      const first = await choose(sam.id, riley.plan, 'remove');
      expect(first.status).toBe(200);
      const before = (await row(riley)).dunning;
      await refund(riley);
      await refundUpdated(riley);
      expect((await row(riley)).dunning).toEqual(before);
      expect(await choose(sam.id, riley.plan, 'remove')).toEqual(first);
      expect(await choose(sam.id, riley.plan, 'keep')).toEqual(CHOSEN);
      await hourlyJob();
      expect(await state(sam, riley)).toEqual({ ...REMOVED, plan: ['refunded', false, false] });
      expect((await call(riley.id, 'GET', '/v1/checkout/dunning')).json.state).toBe('none');
      expect(await filesClosed(riley)).toBe(0);
    });
    it('kept first, then ended and refunded, told twice: not asked again', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      expect((await choose(sam.id, riley.plan, 'keep')).status).toBe(200);
      jest.setSystemTime(on(14));
      await ends(riley);
      await refund(riley);
      await refundUpdated(riley);
      expect([await waits(sam, riley), (await state(sam, riley)).gift]).toEqual([
        null,
        ['paid', true],
      ]);
    });
    it('two taps at once, Remove twice and then Remove beside Keep, on a refunded plan', async () => {
      const { sam, riley } = await endedUnpaid();
      await refund(riley);
      calls.length = 0;
      const two = await Promise.all([1, 2].map(() => choose(sam.id, riley.plan, 'remove')));
      say(
        'D two Removes',
        two.map((t) => t.status),
      );
      expect(two.map((t) => t.status)).toContain(200);
      for (const one of two) if (one.status !== 200) expect(one).toEqual(PENDING);
      expect(await audits(riley.id)).toHaveLength(3);
      expect([calls, (await row(riley)).status]).toEqual([[], 'refunded']);
      const kim = await endedUnpaid();
      await refund(kim.riley);
      const mix = await Promise.all(
        ['keep', 'remove'].map((c) => choose(kim.sam.id, kim.riley.plan, c)),
      );
      expect(mix.map((t) => t.status).sort()).toEqual([200, 409]);
    });
  });

  it("E: a refunded plan that waits is nobody else's: another coach, an assistant, the client, the coach after a move", async () => {
    const { sam, riley } = await endedUnpaid();
    await refund(riley);
    const kim = await coach();
    jest.setSystemTime(on(15));
    const assistant = await person('coach', 'Assistant', sam.id);
    await prisma.teamSubCoachAssignment.create({
      data: { head_coach_id: sam.id, sub_coach_id: assistant },
    });
    expect((await choose(assistant, riley.plan, 'remove')).status).toBe(403);
    expect((await choose(riley.id, riley.plan, 'keep')).status).toBe(403);
    expect((await choose(null, riley.plan, 'keep')).status).toBe(401);
    expect(await choose(kim.id, riley.plan, 'remove')).toEqual(NOTHING);
    await prisma.user.update({ where: { id: riley.id }, data: { coach_id: kim.id } });
    for (const who of [sam, kim]) {
      expect(await list(who.id)).toEqual({ total: 0, items: [] });
      expect(await choose(who.id, riley.plan, 'remove')).toEqual(NOTHING);
    }
    expect(await choices(riley.id)).toEqual([]);
    const odd = ['x'.repeat(5000), "' OR 1=1 --", '%00', '..%2F..'];
    const answers = [];
    for (const id of odd) {
      const got = await call(
        sam.id,
        'POST',
        `${LIST}/${id.includes('%') ? id : encodeURIComponent(id)}`,
        { choice: 'keep' },
      );
      answers.push([id.slice(0, 12), got.status]);
    }
    say('E odd ids', answers);
  });

  it('F: Riley cancels the unpaid plan while Sam is asked: it is over, and Sam still chooses', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    await unpaid(riley);
    jest.setSystemTime(on(12));
    const own = await call(riley.id, 'POST', `/v1/checkout/subscriptions/${riley.plan}/cancel`, {});
    expect(own.json.outcome).toBe('ended');
    expect(await waits(sam, riley)).toEqual(['waiting', true]);
    calls.length = 0;
    expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
    expect(calls).toEqual([]);
    expect(await state(sam, riley)).toEqual(REMOVED);
  });

  it('G: two plans of Sam, one paid: nobody is asked; when the paid one ends too, Sam is', async () => {
    const sam = await coach();
    const riley = await client(sam, 'Riley');
    const club = { ...riley, sub: `sub_${randomUUID()}` };
    club.plan = await buy(sam.id, riley.id, await pack(sam.id, 'Running club'), { sub: club.sub });
    await unpaid(riley);
    expect(await waits(sam, riley)).toBeNull();
    expect(await choose(sam.id, riley.plan, 'remove')).toEqual(NOTHING);
    jest.setSystemTime(on(16));
    await ends(club);
    expect(await waits(sam, riley)).toEqual(['waiting', false]);
    calls.length = 0;
    expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
    expect(calls).toEqual([`voidInvoice in_${riley.sub}_1`, `cancelSubscription ${riley.sub}`]);
  });

  it('H: the money and the tap in the same moment, ten times: who has paid keeps everything', async () => {
    const seen: unknown[] = [];
    for (let i = 0; i < 10; i++) {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      if (i % 2) {
        fails('voidInvoice');
        expect(await choose(sam.id, riley.plan, 'remove')).toEqual(PENDING);
      }
      paid(riley.sub);
      const [tap] = await Promise.all([
        choose(sam.id, riley.plan, 'remove'),
        hears(riley.sub),
        i % 3 ? app.get(ClientBillingReconciler).handleCron() : null,
      ]);
      seen.push([tap.status, (tap as { code?: string }).code]);
      await hourlyJob();
      expect(await state(sam, riley)).toEqual(WENT_ON);
      expect(await audits(riley.id)).toEqual([]);
    }
    say('H taps', seen);
  });

  describe('I: the migration', () => {
    const file = (name: string) =>
      readFileSync(
        join(__dirname, '../../prisma/migrations/20270502015250_unpaid_plan_choice', name),
        'utf8',
      );
    const text = (name: string) =>
      file(name)
        .replace(/^\s*--.*$/gm, '')
        .split(/;\s*$/m)
        .map((s) => s.trim())
        .filter((s) => s && !/^(BEGIN|COMMIT)$/i.test(s));
    const apply = (name: string) =>
      prisma.$transaction(
        async (tx) => {
          for (const s of text(name)) await tx.$executeRawUnsafe(s);
        },
        { timeout: 60_000 },
      );
    const there = async () =>
      (
        await prisma.$queryRaw<Array<{ n: bigint }>>`
        SELECT count(*) AS n FROM pg_class WHERE relname LIKE 'UnpaidPlanChoice%'`
      )[0].n;

    it('a table that stands with its choices is not touched by a second run; the way back twice; forward on full tables', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      expect((await choose(sam.id, riley.plan, 'keep')).status).toBe(200);
      await expect(apply('migration.sql')).rejects.toThrow(/already exists/);
      expect(await choices(riley.id)).toHaveLength(1);
      await apply('down.sql');
      await apply('down.sql');
      expect(Number(await there())).toBe(0);
      const many = Array.from({ length: 20_000 }, () => ({ u: randomUUID(), p: randomUUID() }));
      for (let i = 0; i < many.length; i += 2000) {
        const some = many.slice(i, i + 2000);
        await prisma.user.createMany({
          data: some.map(({ u }) => ({
            ...{
              id: u,
              supabase_id: u,
              email: `${u}@example.org`,
              role: 'student' as const,
              name: 'Any',
              coach_id: sam.id,
            },
          })),
        });
        await prisma.clientPurchase.createMany({
          data: some.map(({ u, p }) => ({
            ...{ id: p, client_user_id: u, coach_user_id: sam.id, package_id: sam.paid },
            ...{
              stripe_checkout_session_id: p,
              idempotency_key: p,
              amount_cents: 4900,
              status: 'active',
            },
          })),
        });
      }
      const t = performance.now();
      await apply('migration.sql');
      say('I forward on 20,000 clients and purchases, ms', Math.round(performance.now() - t));
      expect(await waits(sam, riley)).toEqual(['waiting', false]);
      expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(200);
    });

    it('a long write on the purchases: it gives up after its five seconds and leaves nothing behind', async () => {
      await apply('down.sql');
      let free: () => void = () => undefined;
      const held = new Promise<void>((r) => (free = r));
      const long = prisma.$transaction(
        async (tx) => {
          await tx.$executeRawUnsafe('LOCK TABLE "ClientPurchase" IN ROW EXCLUSIVE MODE');
          await held;
        },
        { timeout: 60_000 },
      );
      await expect(apply('migration.sql')).rejects.toThrow(/lock timeout|55P03/);
      expect(Number(await there())).toBe(0);
      free();
      await long;
      await apply('migration.sql');
      expect(Number(await there())).toBe(5);
    });

    it('no role of the app writes a choice, and a wiped account takes its rows along', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      expect((await choose(sam.id, riley.plan, 'keep')).status).toBe(200);
      const kim = (await coach()).id;
      const insert = `INSERT INTO "UnpaidPlanChoice" VALUES ('x','${riley.plan}', now(), '${sam.id}', '${riley.id}', 'remove', now(), '${sam.id}', null)`;
      const refused = [];
      for (const role of ['anon', 'authenticated'])
        for (const who of [riley.id, sam.id, kim])
          for (const sql of [
            insert,
            'SELECT * FROM "UnpaidPlanChoice"',
            'TRUNCATE "UnpaidPlanChoice"',
          ]) {
            const got = await prisma
              .$transaction(async (tx) => {
                await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
                await tx.$executeRaw`SELECT set_config('request.jwt.claims', ${JSON.stringify({ sub: who, role })}, true)`;
                await tx.$executeRaw`SELECT set_config('app.current_user_id', ${who}, true)`;
                await tx.$executeRawUnsafe(sql);
                return 'allowed';
              })
              .catch((e: Error) =>
                /42501|permission denied/.test(e.message) ? 'refused' : e.message,
              );
            refused.push(got);
          }
      expect(new Set(refused)).toEqual(new Set(['refused']));
      expect(refused).toHaveLength(18);
    });
  });
});
