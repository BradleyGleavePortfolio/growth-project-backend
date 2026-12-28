/**
 * LO round 1, growth-project-backend#1447: what has to be true for a client whose plan ended unpaid, whatever became of
 * the money afterwards, and for a renewal that fails after the coach started a plan again. The harness is the one of
 * test/rls/unpaid-choice-rls.spec.ts: the real AppModule on the replayed migrations, payment events to the real
 * BillingService, stand-ins for the sign-in check, the rate limit and the payment service.
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { BillingService } from '../../src/billing/billing.service';
import { ClientBillingReconciler } from '../../src/checkout/client-billing.reconciler';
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
  throw new Error('lo-1447-r1-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(45_000);
const mark = (s: string) =>
  process.env.LS_MARK && process.stderr.write(`MARK ${performance.now() | 0} ${s}\n`);

const DAY = 86_400_000;
/** Day 0: the renewal fails. After today: the database stamps `updated_at` by its own clock, which the job reads. */
const T0 = Date.parse('2027-10-05T16:00:00Z');
const on = (day: number) => new Date(T0 + day * DAY + 600_000);
const PLAN = 'Strength Coaching';
const FREE = 'Getting started';
const ACCOUNT = { charges_enabled: true, payouts_enabled: true, details_submitted: true };

interface Bill {
  id: string;
  status: 'open' | 'paid' | 'void';
}
interface Sub {
  status: string;
  cancel_at_period_end: boolean;
  bills: Bill[];
}

(DB_URL ? describe : describe.skip)('LS-1471 round 1', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=8') } },
  });
  let app: INestApplication;
  let base = '';

  // ── The payment service's own books ──────────────────────────────────────
  const subs = new Map<string, Sub>();
  const calls: string[] = [];
  const once = new Map<string, () => void>();
  const down = () => new StripeConnectApiError('no answer', 500, null, 'api_error');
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
    resumeSubscriptionCollection: async ({ subscriptionId }: { subscriptionId: string }) =>
      shown(subscriptionId),
    setCancelAtPeriodEnd: async ({ subscriptionId }: { subscriptionId: string }) => {
      sub(subscriptionId).cancel_at_period_end = true;
      return shown(subscriptionId);
    },
    retrieveAccount: async (id: string) => ({ id, ...ACCOUNT }),
    retrieveCharge: async (id: string) => ({
      id,
      payment_intent: id.replace(/^ch\d*_/, 'pi_'),
      amount: 4900,
    }),
    listChargeRefunds: async (id: string) => ({
      has_more: false,
      data: [{ id: id.replace('ch_', 're_'), amount: 4900, currency: 'usd', status: 'succeeded' }],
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
    mark(`> ${method} ${path}`);
    const res = await fetch(`${base}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(who && { authorization: `Bearer ${who}` }),
      },
      body: body && JSON.stringify(body),
    });
    mark(`< ${res.status}`);
    return { status: res.status, json: JSON.parse((await res.text()) || 'null') };
  };
  const LIST = '/v1/coach/unpaid-choices';
  const list = async (sam: string) => {
    const got = await call(sam, 'GET', LIST);
    expect(got.status).toBe(200);
    return got.json as { total: number; items: Array<Record<string, never>> };
  };
  const choose = async (sam: string | null, id: string, choice: string) => {
    const got = await call(sam, 'POST', `${LIST}/${id}`, { choice });
    return got.status === 200 ? got : { status: got.status, code: got.json.code as string };
  };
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
        // The database would stamp the day of the sale by its own clock.
        const sold = { created_at: new Date(), entitlement_active: true };
        const data = { id, ...who, ...terms, ...keys, ...sold };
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
    mark(`day ${d}`);
    jest.setSystemTime(on(d));
    await app.get(DunningV2Service).runSweep(new Date());
  };
  /** Everyone's renewal fails on day 0 and stays unpaid until day 11. */
  const unpaid = async (...clients: Client[]) => {
    jest.setSystemTime(on(0));
    for (const c of clients) await fail(c.sub);
    await day(10);
    await day(11);
    calls.length = 0;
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

  // ── What became of the money ─────────────────────────────────────────────
  const row = (c: Client) =>
    prisma.clientPurchase.findUniqueOrThrow({ where: { id: c.plan }, include: { dunning: true } });
  const waits = async (sam: Sam, c: Client) =>
    (await list(sam.id)).items.find((i) => i.client_id === (c.id as never)) ?? null;
  const event = (type: string, object: object) =>
    app
      .get(BillingService)
      .handleEvent({ id: `evt_${randomUUID()}`, type, data: { object } } as never);
  const intent = async (c: Client) => {
    const stripe_payment_intent_id = `pi_${c.plan}`;
    await prisma.clientPurchase.update({
      where: { id: c.plan },
      data: { stripe_payment_intent_id },
    });
    return stripe_payment_intent_id;
  };
  /** The payment service gives up on the renewal and ends the plan. */
  const ended = async (c: Client) => {
    sub(c.sub).status = 'canceled';
    const canceled_at = Math.floor(Date.now() / 1000);
    await tell('customer.subscription.deleted', c.sub, {
      ...{ id: c.sub, status: 'canceled', canceled_at },
    });
  };
  const refund = async (c: Client, amount: number) => {
    const [payment_intent, charge] = [await intent(c), `ch_${c.plan}`];
    const back = { id: `re_${c.plan}`, amount, status: 'succeeded', charge };
    await event('charge.refunded', {
      ...{ id: charge, amount: 4900, amount_refunded: amount, refunded: amount === 4900 },
      ...{ currency: 'usd', payment_intent, refunds: { has_more: false, data: [back] } },
    });
  };
  const refunded = (c: Client) => refund(c, 4900);
  /** `n` is another payment of the same plan. */
  const dispute = async (c: Client, type: string, status: string, n = '') => {
    const [payment_intent, charge] = [await intent(c), `ch${n}_${c.plan}`];
    await event(`charge.dispute.${type}`, {
      ...{ id: `dp${n}_${c.plan}`, charge, payment_intent, amount: 4900, currency: 'usd', status },
      ...{ reason: 'general', created: Math.floor(Date.now() / 1000) },
    });
  };
  const disputed = (c: Client) => dispute(c, 'created', 'needs_response');
  const closes = (how: string) => async (c: Client) => {
    await disputed(c);
    await dispute(c, 'closed', how);
  };
  const lost = closes('lost');
  const hourlyJob = async () => {
    jest.setSystemTime(Date.now() + 3_600_000);
    await app.get(ClientBillingReconciler).handleCron();
  };
  const home = async (c: Client) => (await call(c.id, 'GET', '/v1/checkout/dunning')).json.state;
  const pauses = () => calls.filter((c) => /pause/i.test(c)).length;
  const closedIds = async (c: Client) => (await closedPieces(prisma, c.id, new Date())).ids.length;
  const write = (c: Client, data: object) =>
    prisma.clientPurchase.update({ where: { id: c.plan }, data });
  const toldAgain = (c: Client) =>
    event('refund.updated', {
      ...{ id: `re_${c.plan}`, charge: `ch_${c.plan}`, amount: 4900, currency: 'usd' },
      status: 'succeeded',
    });
  const askEnd = async (c: Client) =>
    (await call(c.id, 'POST', `/v1/checkout/subscriptions/${c.plan}/cancel`, {})).json;
  const ops = async (c: Client) =>
    (await prisma.clientBillingOperation.findMany({ where: { purchase_id: c.plan } })).map((o) => [
      o.kind,
      o.phase,
      o.completed_at !== null,
    ]);
  const NEWS: Record<string, (c: Client) => Promise<unknown>> = {
    refunded,
    toldAgain,
    d1: disputed,
    d1won: (c) => dispute(c, 'closed', 'won'),
    d1upd: (c) => dispute(c, 'updated', 'under_review'),
    d2: (c) => dispute(c, 'created', 'needs_response', '2'),
    d2lost: (c) => dispute(c, 'closed', 'lost', '2'),
    d3won: (c) => dispute(c, 'closed', 'won', '3'),
    d3: (c) => dispute(c, 'created', 'needs_response', '3'),
    endedAgain: ended,
  };
  const dice = (seed: number) => () => {
    seed = (seed * 1103515245 + 12345) % 2147483648;
    return seed / 2147483648;
  };
  const shuffled = (seed: number, n: number) => {
    const roll = dice(seed);
    const keys = Object.keys(NEWS);
    return Array.from({ length: n }, () => keys[Math.floor(roll() * keys.length)]);
  };

  describe('1 repetition and order', () => {
    it.each([1, 2, 3, 4, 5, 6, 7, 8])(
      'never failed, ended at once (odd) or with the period (even): ten of any news, seed %s',
      async (seed) => {
        const riley = await client(await coach(), 'Riley', null);
        jest.setSystemTime(on(1));
        if (seed % 2 === 0) {
          await askEnd(riley);
          jest.setSystemTime(on(31));
        }
        await ended(riley);
        calls.length = 0;
        const told: string[] = [];
        for (const what of shuffled(seed, 10)) {
          jest.setSystemTime(Date.now() + 3_600_000);
          told.push(what);
          await NEWS[what](riley);
          expect([told.join(), await home(riley), (await row(riley)).dunning]).toEqual([
            ...[told.join(), 'none', null],
          ]);
        }
        await day(80);
        await hourlyJob();
        expect([await home(riley), pauses()]).toEqual(['none', 0]);
      },
    );

    it.each([11, 12, 13, 14])('ended unpaid: ten of any news, seed %s', async (seed) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      jest.setSystemTime(on(14));
      await ended(riley);
      const { dunning } = await row(riley);
      calls.length = 0;
      const told: string[] = [];
      for (const what of shuffled(seed, 10)) {
        jest.setSystemTime(Date.now() + 3_600_000);
        told.push(what);
        await NEWS[what](riley);
        const now = await row(riley);
        expect([told.join(), await home(riley), now.dunning, now.entitlement_active]).toEqual([
          ...[told.join(), 'none', dunning, false],
        ]);
        expect([told.join(), await waits(sam, riley)]).toEqual([
          told.join(),
          expect.objectContaining({ plan_ended: true, state: 'waiting' }),
        ]);
      }
      expect(pauses()).toBe(0);
      expect(await choose(sam.id, riley.plan, 'keep')).toMatchObject({ status: 200 });
      await disputed(riley);
      await dispute(riley, 'created', 'needs_response', '9');
      expect(await waits(sam, riley)).toBeNull();
    });

    it('a running plan refunded (paused), then ended, then told ten times: no lock stays', async () => {
      const riley = await client(await coach(), 'Riley', null);
      jest.setSystemTime(on(1));
      await refunded(riley);
      expect(await home(riley)).toBe('locked');
      jest.setSystemTime(on(2));
      await ended(riley);
      const { dunning } = await row(riley);
      const first = await home(riley);
      calls.length = 0;
      for (let i = 0; i < 5; i += 1) {
        await toldAgain(riley);
        await refunded(riley);
      }
      expect((await row(riley)).dunning).toEqual(dunning);
      expect([first, await home(riley), dunning?.status, pauses()]).toEqual([
        ...['none', 'none', 'abandoned', 0],
      ]);
    });

    it('a coach started a refunded plan again; it ends; the old refund is told again', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley', null);
      jest.setSystemTime(on(1));
      await refunded(riley);
      const path = `/v1/coach/purchases/${riley.plan}/dispute-restart`;
      expect(await call(sam.id, 'POST', path, {})).toMatchObject({ status: 200 });
      jest.setSystemTime(on(3));
      await ended(riley);
      await toldAgain(riley);
      await toldAgain(riley);
      await dispute(riley, 'created', 'needs_response', '2');
      expect([await home(riley), (await row(riley)).dunning?.status]).toEqual([
        ...['none', 'abandoned'],
      ]);
    });
    it('three at once on a plan that is over', async () => {
      const riley = await client(await coach(), 'Riley', null);
      jest.setSystemTime(on(1));
      await ended(riley);
      await intent(riley);
      calls.length = 0;
      const got = await Promise.allSettled([
        ...[refunded(riley), toldAgain(riley), NEWS.d1(riley), NEWS.d2(riley), refunded(riley)],
      ]);
      await toldAgain(riley);
      const bad = got.filter((g) => g.status === 'rejected').length;
      expect([await home(riley), (await row(riley)).dunning, pauses()]).toEqual(['none', null, 0]);
      expect(bad).toBeLessThan(5);
    });
  });

  describe('1b the end and the refund in the same moment', () => {
    it.each([1, 2, 3, 4, 5, 6])('told side by side, try %s', async () => {
      const riley = await client(await coach(), 'Riley', null);
      jest.setSystemTime(on(1));
      await intent(riley);
      const got = await Promise.allSettled([refunded(riley), ended(riley)]);
      await toldAgain(riley);
      await day(5);
      const { status, dunning } = await row(riley);
      expect([
        got.map((g) => g.status),
        status,
        dunning?.status ?? 'none',
        await home(riley),
      ]).toEqual([
        ['fulfilled', 'fulfilled'],
        expect.any(String),
        expect.not.stringMatching('active'),
        'none',
      ]);
    });

    it('the end is written while the refund is being applied', async () => {
      const riley = await client(await coach(), 'Riley', null);
      jest.setSystemTime(on(1));
      await intent(riley);
      let telling: Promise<unknown> = Promise.resolve();
      await prisma.$transaction(
        async (tx) => {
          // The end holds the row of the plan, as its own handler does, and the refund arrives now.
          await tx.$queryRaw`SELECT "id" FROM "ClientPurchase" WHERE "id" = ${riley.plan} FOR UPDATE`;
          telling = refunded(riley).catch((e: Error) => e);
          await new Promise((go) => setTimeout(go, 1_500));
          await tx.clientPurchase.update({
            where: { id: riley.plan },
            data: { status: 'canceled', entitlement_active: false, canceled_at: new Date() },
          });
        },
        { timeout: 20_000 },
      );
      await telling;
      await toldAgain(riley);
      await day(5);
      const { status, dunning } = await row(riley);
      console.log('SAME MOMENT', status, dunning?.status, dunning?.last_failure_reason);
      expect([await home(riley), dunning?.status ?? 'none']).toEqual(['none', 'none']);
    });

    it('note: a lock that an older server wrote on a plan that is over stays', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley', null);
      jest.setSystemTime(on(1));
      await ended(riley);
      await refunded(riley);
      const at = { entered_at: on(2), locked_out_at: on(2), last_failure_at: on(2), step_index: 4 };
      await prisma.dunningState.create({
        data: {
          purchase_id: riley.plan,
          status: 'active',
          last_failure_reason: 'charge_refunded',
          ...at,
        },
      });
      const before = await home(riley);
      await toldAgain(riley);
      await day(40);
      const path = `/v1/coach/purchases/${riley.plan}/dispute-restart`;
      console.log(
        'OLD LOCK',
        before,
        await home(riley),
        JSON.stringify(await call(sam.id, 'POST', path, {})),
      );
    });
  });

  describe('2 the second Remove tap and the own cancel', () => {
    const stuck = async (refundIt = true) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      once.set('cancelSubscription', () => {
        throw down();
      });
      expect((await choose(sam.id, riley.plan, 'remove')).status).toBe(503);
      jest.setSystemTime(on(12));
      await ended(riley);
      if (refundIt) await refunded(riley);
      return { sam, riley };
    };
    const over = async (c: Client) => [(await row(c)).status, await ops(c), await closedIds(c)];
    const DONE = ['refunded', [['cancel', 'ended', true]], 0];

    it('two Remove taps and the hourly job at once', async () => {
      const { sam, riley } = await stuck();
      jest.setSystemTime(on(13));
      const got = await Promise.all([
        choose(sam.id, riley.plan, 'remove'),
        choose(sam.id, riley.plan, 'remove'),
        app.get(ClientBillingReconciler).handleCron(),
      ]);
      expect(got.slice(0, 2).map((g) => g!.status)).toEqual([200, 200]);
      await hourlyJob();
      expect(await over(riley)).toEqual(DONE);
      const choices = await prisma.unpaidPlanChoice.findMany({ where: { client_id: riley.id } });
      expect(choices.map((c) => [c.choice, c.done_at !== null])).toEqual([['remove', true]]);
      const audits = await prisma.auditLog
        .count({
          where: { target_id: riley.plan, action: 'unpaid_plan.chosen' as never },
        })
        .catch(() => -1);
      console.log('AUDITS', audits);
    });

    it('the client taps the own cancel after the refund, a Remove stuck', async () => {
      const { sam, riley } = await stuck();
      const said = await askEnd(riley);
      console.log(
        'OWN CANCEL AFTER REFUND',
        JSON.stringify(said),
        JSON.stringify(await over(riley)),
      );
      expect((await over(riley))[0]).toBe('refunded');
      expect((await over(riley))[2]).toBe(0);
      expect(await choose(sam.id, riley.plan, 'remove')).toMatchObject({ status: 200 });
    });

    it('the own cancel got stuck, the plan ended and was refunded: hourly job', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      once.set('cancelSubscription', () => {
        throw down();
      });
      await askEnd(riley);
      jest.setSystemTime(on(12));
      await ended(riley);
      await refunded(riley);
      const before = await over(riley);
      await hourlyJob();
      console.log('OWN STUCK, HOURLY', JSON.stringify(before), JSON.stringify(await over(riley)));
      expect((await over(riley))[0]).toBe('refunded');
      expect((await over(riley))[2]).toBe(0);
    });
  });

  describe('4 what settles the old plan', () => {
    const base4 = async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      jest.setSystemTime(on(14));
      await ended(riley);
      expect(await waits(sam, riley)).not.toBeNull();
      return { sam, riley };
    };
    const SOLD = (sam: Sam, c: Client, over: object) => {
      const id = randomUUID();
      const keys = { stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` };
      const who = { client_user_id: c.id, coach_user_id: sam.id, package_id: sam.paid };
      const one = { status: 'paid', billing_type: 'one_time', amount_cents: 4900 };
      const when = { created_at: on(16), entitlement_active: false };
      return prisma.clientPurchase.create({
        data: { id, ...who, ...keys, ...one, ...when, ...over } as never,
      });
    };
    const slice = (purchase_id: string, sam: Sam) =>
      prisma.splitLedgerEntry.create({
        data: {
          ...{ kind: 'destination', payee_user_id: sam.id, amount_cents: 4900 },
          ...{ purchase_id, status: 'posted' },
        },
      });
    const closing = new Date(T0 + 600_000 + 10 * DAY);
    const rows4: Array<[string, boolean, object, ('slice' | 'half' | 'open' | 'lost')?]> = [
      ['paid once, over', true, { access_expires_at: on(20) }],
      ['still waiting for its payment', false, { status: 'pending' }],
      ['a trial that never billed', false, { status: 'canceled', billing_type: 'recurring' }],
      ['a trial that runs', false, { status: 'trialing', billing_type: 'recurring' }],
      ['declined', false, { status: 'payment_failed' }],
      ['expired attempt', false, { status: 'expired' }],
      ['no price and no source', false, { amount_cents: 0 }],
      ['free claim', false, { amount_cents: 0, source: 'free_package_claim' }],
      [
        'by hand, revoked',
        false,
        { amount_cents: 0, source: 'invite_grant:prepaid', status: 'revoked' },
      ],
      ['half refunded', true, {}, 'half'],
      ['a dispute open', true, { status: 'disputed' }, 'open'],
      ['a dispute lost', false, { status: 'chargeback_lost' }, 'lost'],
      ['the very millisecond of the closing', false, { created_at: closing }],
      ['one millisecond later', true, { created_at: new Date(closing.getTime() + 1) }],
      ['begun before the closing, paid after it', false, { created_at: on(9) }],
    ];
    it.each(rows4)('%s: settles %s', async (_n, settles, over, money) => {
      const { sam, riley } = await base4();
      const cycle = (await row(riley)).dunning!;
      expect(cycle.entered_at!.getTime() + 10 * DAY).toBe(closing.getTime());
      jest.setSystemTime(on(40));
      const b = await SOLD(sam, riley, over);
      if (money) await slice(b.id, sam);
      if (money === 'open' || money === 'lost')
        await prisma.chargeDispute.create({
          data: {
            ...{
              purchase_id: b.id,
              stripe_dispute_id: `dpx_${b.id}`,
              stripe_charge_id: `chx_${b.id}`,
            },
            ...{ amount_cents: 4900, currency: 'usd' },
            status: money === 'open' ? 'needs_response' : 'lost',
          },
        });
      if (money === 'half')
        await prisma.chargeRefund.create({
          data: {
            ...{
              purchase_id: b.id,
              stripe_refund_id: `rex_${b.id}`,
              stripe_charge_id: `chx_${b.id}`,
            },
            ...{ amount_cents: 2450, currency: 'usd', status: 'succeeded' },
          } as never,
        });
      expect((await waits(sam, riley)) === null).toBe(settles);
      const got = await choose(sam.id, riley.plan, 'keep');
      expect(got.status).toBe(settles ? 404 : 200);
    });

    it('two purchases at once, one refunded: settled; both refunded: asked again', async () => {
      const { sam, riley } = await base4();
      jest.setSystemTime(on(40));
      const [a, b] = await Promise.all([SOLD(sam, riley, {}), SOLD(sam, riley, {})]);
      expect(await waits(sam, riley)).toBeNull();
      await prisma.clientPurchase.update({ where: { id: a.id }, data: { status: 'refunded' } });
      expect(await waits(sam, riley)).toBeNull();
      await prisma.clientPurchase.update({ where: { id: b.id }, data: { status: 'refunded' } });
      expect(await waits(sam, riley)).not.toBeNull();
    });

    it('two old plans, one ended and one not: only the one that runs is asked about', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      const key = `sub_${randomUUID()}`;
      const pkg = await pack(sam.id, 'Second');
      const other: Client = {
        ...riley,
        sub: key,
        plan: await buy(sam.id, riley.id, pkg, { sub: key }),
      };
      await unpaid(riley, other);
      jest.setSystemTime(on(14));
      await ended(riley);
      jest.setSystemTime(on(40));
      await SOLD(sam, riley, {});
      expect(await waits(sam, riley)).toMatchObject({ id: other.plan, plan_ended: false });
      expect(await choose(sam.id, riley.plan, 'remove')).toMatchObject({ status: 404 });
      expect(await choose(sam.id, other.plan, 'remove')).toMatchObject({ status: 200 });
      expect(await waits(sam, riley)).toBeNull();
      expect((await row(other)).status).toBe('canceled');
    });

    it('another coach asks for it, before and after', async () => {
      const { riley } = await base4();
      const alex = await coach();
      jest.setSystemTime(on(16));
      expect(await choose(alex.id, riley.plan, 'remove')).toMatchObject({ status: 404 });
      expect((await list(alex.id)).total).toBe(0);
      expect(await choose(riley.id, riley.plan, 'remove')).toMatchObject({ status: 403 });
      expect(await choose(null, riley.plan, 'remove')).toMatchObject({ status: 401 });
    });

    it('Riley buys while Sam taps Remove', async () => {
      const { sam, riley } = await base4();
      jest.setSystemTime(on(16));
      const [got] = await Promise.all([
        choose(sam.id, riley.plan, 'remove'),
        SOLD(sam, riley, { entitlement_active: true, access_expires_at: on(60) }),
      ]);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: riley.id } });
      console.log('REMOVE WHILE BUYING', JSON.stringify(got), user.archived_at !== null);
      await hourlyJob();
      expect((await list(sam.id)).total).toBe(0);
    });
  });

  describe('5 ended at once after a later end had been asked for', () => {
    it.each([
      ['refund told twice', ['refunded', 'toldAgain']],
      ['two disputes', ['d1', 'd2']],
    ])('%s', async (_n, told) => {
      const riley = await client(await coach(), 'Riley', null);
      jest.setSystemTime(on(1));
      await askEnd(riley);
      jest.setSystemTime(on(3));
      await ended(riley);
      const seen: unknown[] = [];
      for (const t of told) {
        await NEWS[t](riley);
        seen.push(await home(riley));
      }
      const r = await row(riley);
      console.log(
        'CASE5',
        _n,
        JSON.stringify([seen, r.status, r.cancel_at_period_end, r.canceled_at]),
      );
      expect(seen).toEqual(['none', 'none']);
    });
  });
});
