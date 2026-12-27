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
jest.setTimeout(300_000);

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

(DB_URL ? describe : describe.skip)('LO-1447 round 1', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=8') } },
  });
  let app: INestApplication;
  let base = '';

  // ── The payment service's own books ──────────────────────────────────────
  const subs = new Map<string, Sub>();
  const calls: string[] = [];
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
  const cases: Array<[string, string, (c: Client) => Promise<void>]> = [
    ['refunded in full', 'refunded', refunded],
    ['disputed', 'disputed', disputed],
    ['a dispute lost', 'chargeback_lost', lost],
  ];

  describe('a plan that ended unpaid, and then its last payment went back', () => {
    const story = async (happens: (c: Client) => Promise<void>) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      jest.setSystemTime(on(14));
      await ended(riley);
      jest.setSystemTime(on(15));
      await happens(riley);
      calls.length = 0;
      return { sam, riley };
    };

    it.each(cases)('%s: whoever is on the list can be removed', async (_name, status, happens) => {
      const { sam, riley } = await story(happens);
      expect((await row(riley)).status).toBe(status);
      // Only the choice or the payment ends the waiting (DECISION after round 1); a refund is neither.
      expect(await waits(sam, riley)).toMatchObject({ state: 'waiting' });
      expect(await choose(sam.id, riley.plan, 'remove')).toMatchObject({ status: 200 });
      expect(await waits(sam, riley)).toBeNull();
      const user = await prisma.user.findUniqueOrThrow({ where: { id: riley.id } });
      const gift = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: riley.gift! } });
      expect([user.archived_at !== null, gift.entitlement_active]).toEqual([true, false]);
      // What became of the money still stands on the plan, and nobody was charged.
      expect((await row(riley)).status).toBe(status);
      expect(calls.filter((c) => c.startsWith('pay'))).toEqual([]);
    });

    it.each(cases)('%s: the coach reads that the plan is over', async (_name, _status, happens) => {
      const { sam, riley } = await story(happens);
      expect(await waits(sam, riley)).toMatchObject({ plan_ended: true });
      const kept = await choose(sam.id, riley.plan, 'keep');
      expect(kept).toMatchObject({ status: 200, json: { plan_ended: true, left: 0 } });
    });

    it('pin: only a Remove reads the end from the cycle, the own cancel of a client is answered as before', async () => {
      const { riley } = await story(disputed);
      const path = `/v1/checkout/subscriptions/${riley.plan}/cancel`;
      expect((await call(riley.id, 'POST', path, {})).json).toMatchObject({ outcome: 'scheduled' });
    });

    it('ended by the coach on the money page, then refunded in full: Remove leaves "refunded" on the plan', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      jest.setSystemTime(on(12));
      const path = `/v1/coach/clients/${riley.id}/payments/${riley.plan}/cancel`;
      const key = { idempotency_key: randomUUID() };
      expect(await call(sam.id, 'POST', path, key)).toMatchObject({ status: 200 });
      jest.setSystemTime(on(15));
      await refunded(riley);
      expect(await waits(sam, riley)).toMatchObject({ plan_ended: true, state: 'waiting' });
      expect(await choose(sam.id, riley.plan, 'remove')).toMatchObject({ status: 200 });
      expect((await row(riley)).status).toBe('refunded');
    });

    it('refunded in full, and the payment service tells it twice: still asked about, once per choice', async () => {
      const { sam, riley } = await story(refunded);
      const before = await row(riley);
      await refunded(riley);
      expect((await row(riley)).dunning).toEqual(before.dunning);
      expect(await waits(sam, riley)).toMatchObject({ plan_ended: true, state: 'waiting' });
      expect(await choose(sam.id, riley.plan, 'keep')).toMatchObject({ status: 200 });
      await refunded(riley);
      expect(await waits(sam, riley)).toBeNull();
    });

    it('refunded in full while it was unpaid and not ended yet: a refund, nobody is asked', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      expect(await waits(sam, riley)).not.toBeNull();
      await refunded(riley);
      expect(await waits(sam, riley)).toBeNull();
      await ended(riley);
      expect(await waits(sam, riley)).toBeNull();
    });
  });

  describe('a plan the coach started again, whose later renewal fails', () => {
    const CARD = {
      last_payment_error: { code: 'card_declined', message: 'Your card was declined.' },
    };
    /** A try of the renewal that fails: the first on day 0, the next one on day 3. */
    const declined = async (c: Client, attempt_count: number, why: object) => {
      const s = sub(c.sub);
      if (attempt_count === 1)
        s.bills.push({ id: `in_${c.sub}_${s.bills.length}`, status: 'open' });
      s.status = 'past_due';
      const { id } = s.bills.slice(-1)[0];
      await tell('invoice.payment_failed', c.sub, {
        ...{ ...CYCLE, id, attempt_count, status: 'open', ...why },
      });
    };
    const again = async (happens: (c: Client) => Promise<void>) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      jest.setSystemTime(Date.parse('2027-10-03T14:00:00Z'));
      await happens(riley);
      expect((await row(riley)).entitlement_active).toBe(false);
      jest.setSystemTime(Date.parse('2027-10-04T14:00:00Z'));
      const path = `/v1/coach/purchases/${riley.plan}/dispute-restart`;
      expect(await call(sam.id, 'POST', path, {})).toMatchObject({ status: 200 });
      expect((await row(riley)).entitlement_active).toBe(true);
      jest.setSystemTime(on(0));
      return { sam, riley };
    };
    const tries: Array<[string, object[]]> = [
      ['no card message', [{}]],
      ['no card message, then one', [{}, CARD]],
      ['a card message (pin)', [CARD]],
    ];
    const before = [
      ['refunded in full', refunded],
      ['disputed', disputed],
    ] as const;
    const all = before.flatMap(([was, happens]) =>
      tries.map(([name, whys]) => [was, name, happens, whys] as const),
    );

    it.each(all)(
      '%s, %s: a payment on day 4 gives the plan back',
      async (_was, _n, happens, whys) => {
        const { riley } = await again(happens);
        for (const [i, why] of whys.entries()) {
          await day(3 * i);
          await declined(riley, i + 1, why);
        }
        await day(4);
        await settle(riley.sub);
        const { status, entitlement_active, dunning } = await row(riley);
        expect([status, entitlement_active, dunning?.status]).toEqual(['active', true, 'resolved']);
      },
    );

    it.each(all)(
      '%s, %s: unpaid on day 11, the coach is asked',
      async (_was, _n, happens, whys) => {
        const { sam, riley } = await again(happens);
        for (const [i, why] of whys.entries()) {
          await day(3 * i);
          await declined(riley, i + 1, why);
        }
        await day(10);
        await day(11);
        expect(await waits(sam, riley)).toMatchObject({ plan_name: PLAN, state: 'waiting' });
      },
    );
  });

  describe('UNPAID-RARE-BE: a plan that is over, and what comes after it', () => {
    const home = async (c: Client) => (await call(c.id, 'GET', '/v1/checkout/dunning')).json.state;
    const pauses = () => calls.filter((c) => /pause/i.test(c)).length;
    const closed = async (c: Client) => (await closedPieces(prisma, c.id, new Date())).ids.length;
    /** The same full refund, told by the other event the payment service sends. */
    const toldAgain = (c: Client) =>
      event('refund.updated', {
        ...{ id: `re_${c.plan}`, charge: `ch_${c.plan}`, amount: 4900, currency: 'usd' },
        status: 'succeeded',
      });
    const older = (c: Client) => dispute(c, 'created', 'needs_response', '2');
    const partly = (c: Client) => refund(c, 1000);
    const asksForTheEnd = async (c: Client) => {
      const got = await call(c.id, 'POST', `/v1/checkout/subscriptions/${c.plan}/cancel`, {});
      expect(got.json).toMatchObject({ outcome: 'scheduled' });
    };

    const ends: Array<[string, (c: Client) => Promise<void>]> = [
      ['at once', ended],
      ['at once, after its end was asked for', async (c) => { await asksForTheEnd(c); expect((await row(c)).cancel_at_period_end).toBe(true); await ended(c); }],
      [
        'with its paid period',
        async (c) => {
          await asksForTheEnd(c);
          jest.setSystemTime(on(31));
          await ended(c);
        },
      ],
    ];
    const news: Array<[string, Array<(c: Client) => Promise<unknown>>]> = [
      ['refunded in full, told twice', [refunded, toldAgain]],
      ['two payments disputed', [disputed, older]],
      ['refunded in full, and an older payment disputed', [refunded, older]],
      ['disputed, and then refunded in full', [disputed, refunded]],
      ['a part refunded', [partly]],
      ['a dispute won', [closes('won')]],
      ['a dispute lost', [lost]],
    ];
    describe.each(ends)('a plan that never failed ended %s', (_how, end) => {
      it.each(news)('%s: Home tells of no lock, and nothing is paused', async (_name, happens) => {
        const riley = await client(await coach(), 'Riley', null);
        jest.setSystemTime(on(1));
        await end(riley);
        jest.setSystemTime(Date.now() + DAY);
        calls.length = 0;
        for (const one of happens) {
          await one(riley);
          expect([await home(riley), (await row(riley)).dunning]).toEqual(['none', null]);
        }
        expect(pauses()).toBe(0);
      });
    });

    it.each([
      ['a part refunded pauses nothing', partly, ['none', null]],
      ['a dispute pauses it, also when it is won', closes('won'), ['locked', 'active']],
      ['a dispute pauses it, also when it is lost', lost, ['locked', 'active']],
    ])('pin: a running plan, %s', async (_name, happens, then) => {
      const riley = await client(await coach(), 'Riley', null);
      jest.setSystemTime(on(1));
      await happens(riley);
      expect([await home(riley), (await row(riley)).dunning?.status ?? null]).toEqual(then);
    });

    const write = (c: Client, data: object) =>
      prisma.clientPurchase.update({ where: { id: c.plan }, data });
    /** The guest checkout hears of a refund too, and writes it on the plan without a pause. */
    const otherDoor = (c: Client) => write(c, { status: 'refunded', entitlement_active: false });
    const running: Array<[string, Array<(c: Client) => Promise<unknown>>]> = [
      ['runs on', []],
      ['runs out with its paid period', [asksForTheEnd]],
      ['goes on after its end was taken back', [(c) => write(c, { canceled_at: new Date() })]],
      ['runs on, refunded in the books by another door first', [otherDoor]],
      ['runs out, refunded in the books by another door first', [asksForTheEnd, otherDoor]],
    ];
    it.each(running)(
      'pin: a plan that %s is paused by a full refund, and stays so',
      async (_n, before) => {
        const riley = await client(await coach(), 'Riley', null);
        jest.setSystemTime(on(1));
        for (const one of before) await one(riley);
        jest.setSystemTime(on(2));
        calls.length = 0;
        for (const told of [refunded, toldAgain]) {
          await told(riley);
          const { status, dunning } = await row(riley);
          expect([status, dunning?.status, dunning?.last_failure_reason]).toEqual([
            ...['refunded', 'active', 'charge_refunded'],
          ]);
          expect([dunning?.entered_at, await home(riley)]).toEqual([on(2), 'locked']);
        }
        expect(pauses()).toBeGreaterThan(0);
      },
    );

    /** Asked for outside the app: the plan was to run until day 30. */
    const wasToRunOut = { cancel_at_period_end: true, current_period_end: on(30) };
    it.each([
      ['two payments disputed', disputed, 1, {}],
      ['refunded in full, and an older payment disputed', refunded, 0, {}],
      ['before a later end that was asked for, then the same', refunded, 0, wasToRunOut],
    ])('ended unpaid, %s: all stays until the choice', async (_n, first, pieces, asked) => {
      const sam = await coach();
      const riley = await client(sam, 'Riley');
      await unpaid(riley);
      await write(riley, asked);
      jest.setSystemTime(on(14));
      await ended(riley);
      jest.setSystemTime(on(15));
      await first(riley);
      const { dunning } = await row(riley);
      expect([await home(riley), await closed(riley)]).toEqual(['none', pieces]);
      await older(riley);
      expect([await home(riley), await closed(riley)]).toEqual(['none', pieces]);
      expect((await row(riley)).dunning).toEqual(dunning);
      expect(await waits(sam, riley)).toMatchObject({ plan_ended: true, state: 'waiting' });
      expect(await choose(sam.id, riley.plan, 'remove')).toMatchObject({ status: 200 });
      expect(await waits(sam, riley)).toBeNull();
    });

    describe('Riley came back after an unpaid plan', () => {
      const CARD_PLAN = () => ({ sub: `sub_${randomUUID()}` });
      const HAND = () => ({ source: 'invite_grant:prepaid' });
      const FREE_ONE = () => ({ source: GIFT });
      interface Turn {
        how: () => Bought;
        /** The day Riley gets the second one. */
        at?: number;
        paid?: boolean;
        from?: 'another coach';
        oldRunsOn?: boolean;
        then?: (c: Client) => Promise<unknown>;
      }
      /** The first plan stays unpaid from day 0 on and ends on day 14; the second one is over on day 76. */
      const story = async ({ how, at = 16, paid = true, from, oldRunsOn, then }: Turn) => {
        const [sam, alex] = [await coach(), await coach()];
        const [riley, jordan] = [await client(sam, 'Riley'), await client(sam, 'Jordan')];
        const second: Client = { ...riley };
        const buys = async () => {
          jest.setSystemTime(on(at));
          const got = how();
          second.plan = await buy(sam.id, riley.id, sam.paid, got);
          if (from) await write(second, { coach_user_id: alex.id, package_id: alex.paid });
          if ('source' in got) return;
          second.sub = got.sub;
          // What the settlement writes for a bill that was paid.
          const slice = { kind: 'destination', payee_user_id: sam.id, amount_cents: 4900 };
          const data = { ...slice, purchase_id: second.plan, status: 'posted' };
          if (paid) await prisma.splitLedgerEntry.create({ data });
        };
        jest.setSystemTime(on(0));
        await fail(riley.sub);
        await fail(jordan.sub);
        if (at < 10) await buys();
        await day(10);
        await day(11);
        jest.setSystemTime(on(14));
        if (!oldRunsOn) await ended(riley);
        await ended(jordan);
        if (at > 10) await buys();
        if (then) await then(second);
        else {
          jest.setSystemTime(on(76));
          if (second.sub !== riley.sub) await ended(second);
          else await write(second, { access_expires_at: on(75) });
        }
        // Whoever did not come back is asked about in every story.
        expect(await waits(sam, jordan)).toMatchObject({ state: 'waiting' });
        return { sam, riley, second };
      };

      it.each<[string, Turn]>([
        ['a plan by card', { how: CARD_PLAN }],
        ['a package paid by hand', { how: HAND }],
      ])('%s, paid and over as planned: nobody asks about the old one', async (_n, turn) => {
        const { sam, riley } = await story(turn);
        expect(await waits(sam, riley)).toBeNull();
        const gone = { status: 404, code: 'UNPAID_CHOICE_NOT_FOUND' };
        expect(await choose(sam.id, riley.plan, 'remove')).toEqual(gone);
      });

      it('the second plan was paid once and then stays unpaid: Sam is asked about that one only', async () => {
        const then = async (c: Client) => {
          jest.setSystemTime(on(46));
          await fail(c.sub);
          await day(56);
          await day(57);
        };
        const { sam, riley, second } = await story({ how: CARD_PLAN, then });
        expect(await waits(sam, riley)).toMatchObject({ id: second.plan, plan_ended: false });
        expect(await choose(sam.id, second.plan, 'keep')).toMatchObject({ status: 200 });
        expect(await waits(sam, riley)).toBeNull();
      });

      it.each<[string, Turn]>([
        ['a plan that was never paid', { how: CARD_PLAN, paid: false }],
        ['a paid plan that was refunded in full', { how: CARD_PLAN, then: refunded }],
        ['a free package', { how: FREE_ONE, then: async () => undefined }],
        ['a paid plan of another coach', { how: CARD_PLAN, from: 'another coach' }],
        ['a paid plan bought before the old one had closed', { how: CARD_PLAN, at: 5 }],
        ['a paid package, and the old plan has not ended', { how: HAND, oldRunsOn: true }],
      ])('pin: %s settles nothing, Sam is still asked', async (_n, turn) => {
        const { sam, riley } = await story(turn);
        expect(await waits(sam, riley)).toMatchObject({ id: riley.plan, state: 'waiting' });
      });
    });
  });
});
