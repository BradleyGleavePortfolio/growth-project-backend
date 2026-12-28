/**
 * UNPAID-ALERT-BE: once a day the coach is told of a plan that stayed unpaid, until the coach chooses or the client
 * pays (owner #203-E232, #203-E233). Sam is the coach; Riley, Jordan and Kim are clients whose plan closed on day 10
 * and who have a free package (all made up). The hours go by one after the other: the real day 10 sweep at 7 past, the
 * real alert job at 20 past and the real push outbox after it; the bell, the list and the choice are asked over HTTP.
 * Stand-ins: the sign-in check (the bearer token is the user's id), the rate limit, the payment service and the push
 * service, which here writes down what stands on Sam's lock screen. Gate: TEST_DATABASE_URL (CI=true without it fails).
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
import { zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { DunningV2Service } from '../../src/checkout/dunning-v2/dunning-v2.service';
import {

  UnpaidAlertService,
} from '../../src/checkout/unpaid-choice/unpaid-alert.service';
import {
  StripeConnectApiError,
  StripeConnectApiService,
} from '../../src/connect/stripe-connect-api.service';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { ExpoHttpError } from '../../src/notifications/push/expo-push-client';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { PrismaService } from '../../src/prisma.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('unpaid-alert-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(300_000);

const [HOUR, DAY] = [3_600_000, 86_400_000];
const LA = 'America/Los_Angeles';
const READY = { charges_enabled: true, payouts_enabled: true, details_submitted: true };
const NEXT = 'Choose what happens next.';
/** "12-28 09:20" on somebody's clock, in the winter of 2031: after today, as the database's own clock says. */
const on = (when: string, zone = LA) => {
  const [month, day, hour, minute] = when.split(/[- :]/).map(Number);
  return zonedWallTimeToUtc(month > 6 ? 2031 : 2032, month, day, hour, minute, zone).getTime();
};
const says = (ms: number, zone: string) =>
  new Intl.DateTimeFormat('en-US', {
    ...{ timeZone: zone, month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' },
  })
    .format(ms)
    .replace(/\u202f/g, ' ');

(DB_URL ? describe : describe.skip)('LS 1458 r1', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=8') } },
  });
  let app: INestApplication;
  let base = '';

  // ── The payment service and the push service ─────────────────────────────
  const books = new Map<string, 'past_due' | 'active' | 'canceled'>();
  let stripeDown = false;
  const shown = (id: string) => ({
    ...{ id, status: books.get(id), cancel_at_period_end: false, latest_invoice: `in_${id}` },
    current_period_end: on('1-20 12:00') / 1000,
  });
  const invoice = (id: string) => {
    const paid = books.get(id.slice(3)) === 'active';
    const due = { currency: 'usd', amount_due: 4900, amount_remaining: paid ? 0 : 4900 };
    return { id, status: paid ? 'paid' : 'open', ...due };
  };
  const pay: Record<string, (id: string) => unknown> = {
    retrieveSubscription: shown,
    retrieveInvoice: invoice,
    listOpenInvoices: (id) => (books.get(id) === 'past_due' ? [invoice(`in_${id}`)] : []),
    retrieveAccount: (id) => ({ id, ...READY }),
    voidInvoice: (id) => ({ ...invoice(id), status: 'void' }),
  };
  const payments = new Proxy(pay, {
    get: (t, key) => {
      if (typeof key === 'symbol' || key === 'then') return undefined;
      return async (id: string) => {
        if (stripeDown && key === 'cancelSubscription')
          throw new StripeConnectApiError('no answer', 500, null, 'api_error');
        return t[key]?.(id) ?? {};
      };
    },
  });
  type Push = Record<'to' | 'title' | 'body', string> & { data: object };
  const lock: Array<Push & { at: number }> = [];
  let pushDown = false;
  const phones = {
    send: async ([{ to, title, body, data }]: Push[]) => {
      if (pushDown) throw new ExpoHttpError(503, true, null);
      lock.push({ to, title, body, data, at: Date.now() });
      return [{ status: 'ok', id: randomUUID() }];
    },
    getReceipts: async () => ({}),
  };

  // ── Asking the server ────────────────────────────────────────────────────
  const call = async (who: string, method: string, path: string, body?: object) => {
    const res = await fetch(`${base}${path}`, {
      method,
      headers: { 'content-type': 'application/json', authorization: `Bearer ${who}` },
      body: body && JSON.stringify(body),
    });
    return { status: res.status, json: JSON.parse((await res.text()) || 'null') };
  };
  const LIST = '/v1/coach/unpaid-choices';
  /** Sam's Home opens on a phone that has the page. */
  const opensHome = async (sam: string) => (await call(sam, 'GET', LIST)).status;
  const choose = async (sam: string, id: string, choice = 'keep') =>
    (await call(sam, 'POST', `${LIST}/${id}`, { choice })).status;
  type Row = Record<'id' | 'body' | 'created_at', string> &
    Record<'read_at', string | null> & { payload: Record<string, unknown> | null };
  /** The alert's rows in Sam's bell; the ones of day 7 and others are left out. */
  const rows = async (sam: string) => {
    const { json } = await call(sam, 'GET', '/notifications?limit=100');
    return (json.items as Row[]).filter((r) => r.payload?.actionScreen === 'UnpaidChoices');
  };
  const bell = async (sam: string) =>
    (await rows(sam)).map((r) => `${r.read_at ? 'read' : 'NEW'}: ${r.payload?.title} ${r.body}`);
  const pushes = (sam: string) =>
    lock.filter((p) => p.to.includes(sam) && p.title.startsWith('Unpaid plan'));
  const told = (sam: string, zone = LA) => pushes(sam).map((p) => says(p.at, zone));

  // ── The people ───────────────────────────────────────────────────────────
  const person = async (role: 'coach' | 'student', name: string, coach_id?: string) => {
    const id = randomUUID();
    const who = { id, supabase_id: id, email: `${id}@example.org`, name, role, coach_id };
    await prisma.user.create({ data: { ...who, expo_push_token: `ExponentPushToken[${id}]` } });
    return id;
  };
  /** Sam's phone gives its zone; without a time it is only what the column holds by default. */
  const flies = async (user_id: string, timezone: string, given_at: Date | null = new Date()) => {
    const given = { timezone, timezone_updated_at: given_at };
    const create = { user_id, ...given };
    await prisma.notificationPreferences.upsert({ where: { user_id }, create, update: given });
  };
  const coach = async (zone?: string, asks = true) => {
    const id = await person('coach', 'Sam');
    await prisma.coachProfile.create({ data: { user_id: id, invite_code: `ua-${id}` } });
    const account = { coach_user_id: id, stripe_account_id: `acct_${id}`, ...READY };
    await prisma.connectAccount.create({ data: account });
    if (zone) await flies(id, zone);
    if (asks) expect(await opensHome(id)).toBe(200);
    return id;
  };
  const tell = (type: string, id: string, object: object) =>
    app.get(BillingService).handleEvent({
      ...{ id: `evt_${randomUUID()}`, type },
      data: {
        object: {
          ...{ id: `in_${id}`, subscription: id, billing_reason: 'subscription_cycle' },
          ...{ currency: 'usd', amount_due: 4900, ...object },
        },
      },
    });
  const buy = async (client_user_id: string, coach_id: string, name: string, terms: object) => {
    const pkg = await prisma.coachPackage.create({ data: { coach_id, name, amount_cents: 4900 } });
    const key = randomUUID();
    const keys = { stripe_checkout_session_id: `cs_${key}`, idempotency_key: key };
    const who = { client_user_id, coach_user_id: coach_id, package_id: pkg.id };
    // The database would stamp the day of the sale by its own clock.
    const sale = { created_at: new Date(), amount_cents: 4900, status: 'paid' };
    const data = { ...who, ...keys, ...sale, entitlement_active: true, ...terms };
    return (await prisma.clientPurchase.create({ data })).id;
  };
  /** A client of Sam with a free package and a plan whose renewal failed ten days before `closes`. */
  const client = async (sam: string, name: string, closes: number) => {
    jest.setSystemTime(closes - 10 * DAY);
    const id = await person('student', name, sam);
    const sub = `sub_${randomUUID()}`;
    await buy(id, sam, 'Getting started', { source: 'invite_grant:free' });
    const plan = await buy(id, sam, 'Strength Coaching', {
      ...{ status: 'active', billing_type: 'recurring', stripe_subscription_id: sub },
    });
    books.set(sub, 'past_due');
    await tell('invoice.payment_failed', sub, { attempt_count: 1, status: 'open' });
    return { id, plan, sub };
  };
  const pays = async (sub: string) => {
    books.set(sub, 'active');
    await tell('invoice.paid', sub, { amount_paid: 4900, status: 'paid' });
  };

  // ── The hours ────────────────────────────────────────────────────────────
  const cron = () => app.get(SchedulerRegistry).getCronJobs().get('unpaid-plan-alert');
  const alertJob = async () => {
    await cron()?.fireOnTick();
    await app.get(PushDeliveryService).drain();
  };
  const sweep = () => app.get(DunningV2Service).runSweep(new Date());
  /** From now to `end`, hour by hour. */
  const until = async (end: number) => {
    const start = Date.now();
    for (let hour = Math.floor(start / HOUR) * HOUR; hour <= end; hour += HOUR)
      for (const [minute, job] of [[7, sweep] as const, [20, alertJob] as const]) {
        const at = hour + minute * 60_000;
        if (at <= start || at > end) continue;
        jest.setSystemTime(at);
        await job();
      }
    jest.setSystemTime(end);
  };
  /** The clients' plans have closed by `from`; nothing before it is looked at. */
  const starts = (from: number) => jest.setSystemTime(from);

  beforeAll(async () => {
    process.env.FEATURE_COACH_PAYMENT_ACTIONS = 'true';
    // Only the date is held still.
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    const doNotFake = [...timers, ...ticks, 'performance' as const, 'hrtime' as const];
    jest.useFakeTimers({ now: on('10-1 12:00'), doNotFake });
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
    app.useGlobalPipes(new ValidationPipe({ whitelist: true, transform: true }));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const outbox = app.get(PushDeliveryService);
    outbox.autoDrain = false;
    // No module gives the outbox its client, so the stand-in is put in by hand: nothing leaves this machine.
    Reflect.set(outbox, 'client', phones);
    expect(Reflect.get(outbox, 'client')).toBe(phones);
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
  });
  beforeEach(async () => {
    [stripeDown, pushDown, process.env.FEATURE_DUNNING_V2] = [false, false, 'true'];
    lock.length = 0;
    // Nobody of an earlier case waits any more.
    await prisma.dunningState.updateMany({
      data: { status: 'resolved', resolved_at: new Date() },
    });
  });
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.FEATURE_DUNNING_V2;
    delete process.env.FEATURE_COACH_PAYMENT_ACTIONS;
    await app?.close();
    await prisma.$disconnect();
  });


  const say = (line: string) => process.stdout.write(`LS1458 ${line}\n`);
  const tick = () => (Reflect.get(cron()!, '_callbacks') as Array<() => Promise<void>>)[0]();
  const drain = () => app.get(PushDeliveryService).drain();
  const warned = () => jest.spyOn(Reflect.get(app.get(UnpaidAlertService), 'logger') as { warn: (m: string) => void }, 'warn');

  it('A1 a coach who asked, then took a seat in another team: the page is refused, so no alert goes on', async () => {
    const [sam, head] = [await coach(), await person('coach', 'Avery')];
    const riley = await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    await until(on('12-28 12:00'));
    expect(told(sam)).toHaveLength(1);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: head, sub_coach_id: sam } });
    await until(on('12-31 12:00'));
    const list = await call(sam, 'GET', LIST);
    const choice = await choose(sam, riley.plan);
    say(`A1 list ${list.status} ${JSON.stringify(list.json)} choose ${choice} told ${told(sam).join(', ')} bell ${await bell(sam)}`);
    expect({ list: list.status, choice, told: told(sam).length }).toEqual({ list: 403, choice: 403, told: 1 });
  });

  it.each(['choice', 'payment'])('A2 a push that waits for a retry is not sent after the %s', async (how) => {
    const sam = await coach();
    const riley = await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    pushDown = true;
    await until(on('12-28 09:20'));
    pushDown = false;
    jest.setSystemTime(on('12-28 09:20') + 20_000);
    if (how === 'choice') expect(await choose(sam, riley.plan)).toBe(200);
    else await pays(riley.sub);
    jest.setSystemTime(on('12-28 09:21'));
    await drain();
    say(`A2 ${how}: list ${(await call(sam, 'GET', LIST)).json.total}, lock screen at 9:21 ${pushes(sam).map((p) => p.title).join() || 'nothing'}`);
    expect(pushes(sam)).toEqual([]);
  });

  it('A3 a choice made while the run is on its way: no alert for it', async () => {
    const [early, late] = [await coach(), await coach()];
    await client(early, 'Kim', on('12-28 06:30'));
    const riley = await client(late, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    await until(on('12-28 09:00'));
    jest.setSystemTime(on('12-28 09:20'));
    const service = app.get(NotificationsService);
    const real = service.pushToUser.bind(service);
    let answered = 0;
    const spy = jest.spyOn(service, 'pushToUser').mockImplementation(async (...args) => {
      if (args[0] === early) answered = await choose(late, riley.plan);
      return real(...args);
    });
    await tick();
    spy.mockRestore();
    await drain();
    const after = await bell(late);
    say(`A3 choose ${answered}, late told ${told(late).join() || 'nothing'}, bell ${after.join() || 'empty'}`);
    await until(on('12-28 11:00'));
    say(`A3 an hour later the bell says ${(await bell(late)).join()}`);
    expect([answered, told(late), after]).toEqual([200, [], []]);
  });

  it.each(['choice', 'payment'])('A4 the bell does not go on naming a client after the %s while another waits', async (how) => {
    const sam = await coach();
    const riley = await client(sam, 'Riley', on('12-28 07:30'));
    await client(sam, 'Jordan', on('12-28 15:00'));
    starts(on('12-28 05:00'));
    await until(on('12-28 16:00'));
    expect(await bell(sam)).toEqual([`NEW: Riley's plan is unpaid ${NEXT}`]);
    if (how === 'choice') expect(await choose(sam, riley.plan)).toBe(200);
    else await pays(riley.sub);
    await until(on('12-28 23:00'));
    const night = await bell(sam);
    await until(on('12-29 10:00'));
    say(`A4 ${how}: at 11 PM the bell says ${night.join()}; the next day ${(await bell(sam)).join()}`);
    expect(night).not.toContain(`NEW: Riley's plan is unpaid ${NEXT}`);
  });

  it('A5 choice, payment and two machines in the same minute: the choice always answers, one push at most, over at the next run', async () => {
    const warn = warned();
    const people: Array<{ sam: string; riley: Awaited<ReturnType<typeof client>> }> = [];
    for (let i = 0; i < 12; i++) {
      const sam = await coach();
      people.push({ sam, riley: await client(sam, 'Riley', on('12-28 07:30')) });
    }
    starts(on('12-28 05:00'));
    await until(on('12-29 09:00'));
    jest.setSystemTime(on('12-29 09:20'));
    const answers = await Promise.all([
      tick(),
      tick(),
      ...people.map(async ({ sam, riley }, i) => {
        await new Promise((r) => setTimeout(r, i * 12));
        return i % 2 ? pays(riley.sub) : choose(sam, riley.plan);
      }),
      tick(),
    ]);
    await drain();
    say(`A5 choices ${answers.filter((a) => typeof a === 'number').join()} warned ${JSON.stringify(warn.mock.calls)}`);
    say(`A5 pushes on the 29th ${people.map(({ sam }) => told(sam).length - 1).join()}`);
    await until(on('12-29 10:30'));
    const bells = await Promise.all(people.map(({ sam }) => bell(sam)));
    warn.mockRestore();
    expect(answers.filter((a) => typeof a === 'number')).toEqual(Array(6).fill(200));
    for (const { sam } of people) expect(told(sam).length).toBeLessThanOrEqual(2);
    for (const b of bells) {
      expect(b.length).toBeGreaterThanOrEqual(1);
      expect(b.filter((line) => line.startsWith('NEW'))).toEqual([]);
    }
  });

  it('A6 a new zone every hour for six days: never two on one date, never two in 12 hours', async () => {
    const zones = ['Pacific/Kiritimati', 'Pacific/Honolulu', 'Asia/Kolkata', LA, 'Asia/Kathmandu', 'Europe/London', 'Pacific/Pago_Pago', 'Australia/Lord_Howe'];
    const sam = await coach(LA);
    await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    let seed = 7;
    const dates: string[] = [];
    for (let h = 0; h < 144; h++) {
      seed = (seed * 1103515245 + 12345) % 2147483648;
      const zone = zones[seed % zones.length];
      const before = pushes(sam).length;
      await flies(sam, zone);
      await until(on('12-28 05:00') + (h + 1) * HOUR);
      for (const p of pushes(sam).slice(before))
        dates.push(new Intl.DateTimeFormat('en-CA', { timeZone: zone }).format(p.at));
    }
    const at = pushes(sam).map((p) => p.at);
    say(`A6 told ${at.length} times on ${dates.join()}`);
    expect(new Set(dates).size).toBe(dates.length);
    for (let i = 1; i < at.length; i++) expect(at[i] - at[i - 1]).toBeGreaterThanOrEqual(12 * HOUR);
    expect(at.length).toBeGreaterThanOrEqual(4);
  });

  it('A7 the old server beside the new one: a coach is deleted by plain SQL and the row goes too; up, down and up are quick', async () => {
    const [sam, alex] = [await person('coach', 'Sam'), await coach(undefined, false)];
    await prisma.coachProfile.create({ data: { user_id: sam, invite_code: `ua-${sam}` } });
    expect(await opensHome(sam)).toBe(200);
    expect(await prisma.unpaidChoiceAlert.count({ where: { coach_id: sam } })).toBe(1);
    await prisma.$executeRaw`DELETE FROM "User" WHERE "id" = ${sam}`;
    expect(await prisma.unpaidChoiceAlert.count({ where: { coach_id: sam } })).toBe(0);
    const apply = async (name: string) => {
      const from = performance.now();
      await prisma.$transaction(async (tx) => {
        const at = '../../prisma/migrations/20270502015700_unpaid_choice_alert';
        const text = readFileSync(join(__dirname, at, name), 'utf8').replace(/^\s*--.*$/gm, '');
        for (const s of text.split(/;\s*$/m).map((part) => part.trim()))
          if (s && !/^(BEGIN|COMMIT)$/i.test(s)) await tx.$executeRawUnsafe(s);
      });
      return Math.round(performance.now() - from);
    };
    const ms = [await apply('down.sql'), await apply('down.sql')];
    // A new server whose table is gone: the list still answers and a choice is still taken.
    const riley = await client(alex, 'Riley', on('12-28 07:30'));
    jest.setSystemTime(on('12-28 08:07'));
    await sweep();
    const list = await call(alex, 'GET', LIST);
    const chosen = await choose(alex, riley.plan);
    await tick();
    ms.push(await apply('migration.sql'));
    say(`A7 down, down, up in ms ${ms.join()}; without the table: list ${list.status} total ${list.json.total}, choose ${chosen}`);
    expect([list.status, list.json.total, chosen]).toEqual([200, 1, 200]);
  });

  it('A8 a plan an assistant sold, whose phone never asked: what the job asks the database leaves it out', async () => {
    const [sam, assistant] = [await coach(), await coach(undefined, false)];
    const riley = await client(sam, 'Riley', on('12-28 07:30'));
    await prisma.clientPurchase.update({ where: { id: riley.plan }, data: { coach_user_id: assistant } });
    jest.setSystemTime(on('12-28 08:07'));
    await sweep();
    const seller = { coach: { unpaid_choice_alert: { isNot: null } } };
    const found = await prisma.dunningState.count({ where: { purchase_id: riley.plan, purchase: seller } });
    const all = await prisma.dunningState.count({ where: { purchase_id: riley.plan } });
    say(`A8 cycles of the plan ${all}, of them read by the job ${found}; Sam has asked, the seller has not`);
    expect([all, found]).toEqual([1, 0]);
  });
});
