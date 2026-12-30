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
import { ERASURE_MANIFEST } from '../../src/account-deletion/account-deletion.manifest';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { BillingService } from '../../src/billing/billing.service';
import { zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { DunningV2Service } from '../../src/checkout/dunning-v2/dunning-v2.service';
import {
  COACHES_A_RUN,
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

(DB_URL ? describe : describe.skip)('UNPAID-ALERT-BE', () => {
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

  it('the job runs once an hour, at 20 past', () => {
    expect(cron()?.cronTime.source).toBe('20 * * * *');
  });

  it.each(['the choice', 'the payment'])('1: once a day until %s', async (how) => {
    const sam = await coach();
    const riley = await client(sam, 'Riley Hart', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    await until(on('12-30 12:00'));
    const three = ['Dec 28, 9:20 AM', 'Dec 29, 9:20 AM', 'Dec 30, 9:20 AM'];
    expect(told(sam)).toEqual(three);
    expect(await bell(sam)).toEqual([`NEW: Riley's plan is unpaid ${NEXT}`]);
    if (how === 'the choice') expect(await choose(sam, riley.plan)).toBe(200);
    else {
      await pays(riley.sub);
      await until(on('12-30 13:00'));
    }
    // The last one no longer counts as unread, and none comes after it.
    expect(await bell(sam)).toEqual([`read: Riley's plan is unpaid ${NEXT}`]);
    await until(on('1-1 12:00'));
    expect(told(sam)).toEqual(three);
    // Somebody else, later: a new alert, and the old one stays as it was.
    await client(sam, 'Jordan', on('1-4 07:30'));
    starts(on('1-4 05:00'));
    await until(on('1-4 12:00'));
    expect(told(sam)).toEqual([...three, 'Jan 4, 9:20 AM']);
    expect((await bell(sam)).sort()).toEqual([
      `NEW: Jordan's plan is unpaid ${NEXT}`,
      `read: Riley's plan is unpaid ${NEXT}`,
    ]);
  });

  it('2: to read it, to clear the bell, to open the page or to leave it ends nothing', async () => {
    const sam = await coach();
    await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    const ways = [
      async () => call(sam, 'POST', `/notifications/${(await rows(sam))[0].id}/read`),
      async () => call(sam, 'POST', '/notifications/mark-all-read'),
      async () => opensHome(sam),
    ];
    for (const [i, way] of ways.entries()) {
      await until(on(`12-${28 + i} 10:00`));
      expect(await bell(sam)).toEqual([`NEW: Riley's plan is unpaid ${NEXT}`]);
      await way();
    }
    await until(on('12-31 10:00'));
    expect(told(sam)).toHaveLength(4);
    expect(await bell(sam)).toEqual([`NEW: Riley's plan is unpaid ${NEXT}`]);
  });

  it('3: one alert for all who wait, with their number; one who is being removed is answered', async () => {
    const sam = await coach();
    await client(sam, 'Riley', on('12-28 07:30'));
    const jordan = await client(sam, 'Jordan', on('12-28 07:00'));
    const kim = await client(sam, 'Kim', on('12-28 06:30'));
    starts(on('12-28 05:00'));
    const seen: unknown[] = [];
    const look = async (day: string) => {
      await until(on(`${day} 10:00`));
      seen.push([...(await bell(sam)), pushes(sam).slice(-1)[0].title, pushes(sam).length]);
    };
    await look('12-28');
    expect(await choose(sam, jordan.plan)).toBe(200);
    await look('12-29');
    stripeDown = true;
    expect(await choose(sam, kim.plan, 'remove')).toBe(503);
    await look('12-30');
    expect(seen).toEqual([
      [`NEW: 3 unpaid plans ${NEXT}`, 'Unpaid plans', 1],
      [`NEW: 2 unpaid plans ${NEXT}`, 'Unpaid plans', 2],
      [`NEW: Riley's plan is unpaid ${NEXT}`, 'Unpaid plan', 3],
    ]);
  });

  it.each([
    ['11 PM', '12-28 23:00', ['Dec 29, 9:20 AM']],
    ['9 PM', '12-28 21:00', ['Dec 29, 9:20 AM']],
    ['3 AM', '12-28 03:00', ['Dec 28, 9:20 AM', 'Dec 29, 9:20 AM']],
    ['3 PM', '12-28 15:00', ['Dec 28, 3:20 PM', 'Dec 29, 9:20 AM']],
    ['8 PM', '12-28 20:00', ['Dec 28, 8:20 PM', 'Dec 29, 9:20 AM']],
  ])('4: day 10 falls at %s', async (_at, closes, alerts) => {
    const sam = await coach();
    await client(sam, 'Riley', on(closes));
    starts(on('12-28 00:00'));
    await until(on('12-29 12:00'));
    expect(told(sam)).toEqual(alerts);
  });

  describe("5: on Sam's own clock", () => {
    it.each([
      ['Honolulu', 'Pacific/Honolulu', '9:20 AM'],
      ['New York', 'America/New_York', '9:20 AM'],
      ['Kolkata', 'Asia/Kolkata', '9:50 AM'],
    ])('%s', async (_city, zone, time) => {
      const sam = await coach(zone);
      await client(sam, 'Riley', on('12-28 03:00', zone));
      starts(on('12-28 00:00', zone));
      await until(on('12-29 12:00', zone));
      expect(told(sam, zone)).toEqual([`Dec 28, ${time}`, `Dec 29, ${time}`]);
    });

    it('no phone gave a zone: the one of the profile, else Los Angeles', async () => {
      const [profile, none] = [await coach(), await coach()];
      // The column's own default is nobody's zone.
      for (const id of [profile, none]) await flies(id, 'Europe/Berlin', null);
      const timezone = 'America/New_York';
      await prisma.coachProfile.update({ where: { user_id: profile }, data: { timezone } });
      for (const id of [profile, none]) await client(id, 'Riley', on('12-28 03:00'));
      starts(on('12-28 00:00'));
      await until(on('12-28 12:00'));
      expect([told(profile), told(none)]).toEqual([['Dec 28, 6:20 AM'], ['Dec 28, 9:20 AM']]);
    });

    it.each([
      ['back', '11', 1],
      ['forward', '3', 13],
    ])('the night the clocks go %s', async (_way, month, day) => {
      const sam = await coach();
      await client(sam, 'Riley', on(`${month}-${day} 05:30`));
      starts(on(`${month}-${day} 00:00`));
      await until(on(`${month}-${day + 2} 12:00`));
      const name = month === '11' ? 'Nov' : 'Mar';
      const days = [day, day + 1, day + 2];
      expect(told(sam)).toEqual(days.map((d) => `${name} ${d}, 9:20 AM`));
    });

    const flights: Array<[string, string, string, string, string]> = [
      // Told in the morning; three hours later it is 9:20 AM of the same day again.
      ['New York to Los Angeles', 'America/New_York', '03:00', LA, 'Dec 29, 9:20 AM'],
      // Told at 8:20 PM; 9:20 AM in New York is ten hours later, so it waits until twelve have gone by.
      ['Los Angeles to New York', LA, '20:00', 'America/New_York', 'Dec 29, 11:20 AM'],
      // The 28th comes a second time.
      ['Auckland to Honolulu', 'Pacific/Auckland', '03:00', 'Pacific/Honolulu', 'Dec 29, 9:20 AM'],
    ];
    it.each(flights)('a flight from %s', async (_flight, from, closes, to, next) => {
      const sam = await coach(from);
      await client(sam, 'Riley', on(`12-28 ${closes}`, from));
      starts(on('12-28 00:00', from));
      await until(on(closes === '20:00' ? '12-28 20:30' : '12-28 09:30', from));
      expect(told(sam)).toHaveLength(1);
      await flies(sam, to);
      const inBell = jest.spyOn(app.get(NotificationsService), 'createNotification');
      await until(on('12-29 12:00', to));
      const renewed = inBell.mock.calls.filter(([row]) => row.user_id === sam).length;
      inBell.mockRestore();
      // Nor is the row in the bell made new in between.
      expect([told(sam, to).slice(1), renewed]).toEqual([[next], 1]);
    });
  });

  it('6: only a coach whose phone has asked for the list is told, from the next hour that fits', async () => {
    const sam = await coach(undefined, false);
    await client(sam, 'Riley', on('12-28 03:00'));
    starts(on('12-28 00:00'));
    await until(on('12-29 13:00'));
    expect([told(sam), await bell(sam)]).toEqual([[], []]);
    const asked = () =>
      prisma.unpaidChoiceAlert.findMany({ where: { coach_id: sam }, select: { asked_at: true } });
    // The note fails once: the list is answered all the same, and the next opening writes it.
    const note = jest.spyOn(prisma.unpaidChoiceAlert, 'createMany');
    note.mockRejectedValueOnce(new Error('down'));
    expect([await opensHome(sam), await asked()]).toEqual([200, []]);
    const first = [{ asked_at: new Date(on('12-29 13:00')) }];
    expect([await opensHome(sam), await asked()]).toEqual([200, first]);
    await until(on('12-29 14:00'));
    expect(told(sam)).toEqual(['Dec 29, 1:20 PM']);
    await opensHome(sam);
    expect(await asked()).toEqual(first);
  });

  it('7: two machines at the same minute send one', async () => {
    const sam = await coach();
    await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    await until(on('12-28 09:00'));
    jest.setSystemTime(on('12-28 09:20'));
    // What the timer calls, without its own guard against a second start in one process.
    const [tick] = Reflect.get(cron()!, '_callbacks') as Array<() => Promise<void>>;
    const queue = jest.spyOn(app.get(PushDeliveryService), 'enqueue');
    await Promise.all([1, 2, 3, 4].map(() => tick()));
    expect(queue).toHaveBeenCalledTimes(1);
    queue.mockRestore();
    await app.get(PushDeliveryService).drain();
    expect([told(sam).length, (await bell(sam)).length]).toEqual([1, 1]);
    const queued = { user_id: sam, title: { startsWith: 'Unpaid' } };
    expect(await prisma.pushOutbox.count({ where: queued })).toBe(1);
  });

  it.each(['answers with an error', 'can not be handed anything'])(
    '7: the push service %s: the bell has it, and nothing is sent again that day',
    async (how) => {
      const sam = await coach();
      await client(sam, 'Riley', on('12-28 07:30'));
      starts(on('12-28 05:00'));
      pushDown = true;
      const queue = jest.spyOn(app.get(PushDeliveryService), 'enqueue');
      if (how !== 'answers with an error') queue.mockRejectedValue(new Error('down'));
      await until(on('12-28 20:59'));
      expect(await bell(sam)).toEqual([`NEW: Riley's plan is unpaid ${NEXT}`]);
      const mine = queue.mock.calls.filter(([p]) => p.userId === sam && /^Unpaid/.test(p.title));
      expect(mine).toHaveLength(1);
      queue.mockRestore();
      pushDown = false;
      await until(on('12-29 12:00'));
      expect(told(sam)).toEqual(['Dec 29, 9:20 AM']);
    },
  );

  it('one coach who can not be told holds up nobody, and is told the next hour', async () => {
    const [sam, alex] = [await coach(), await coach()];
    await client(sam, 'Riley', on('12-28 06:30'));
    await client(alex, 'Kim', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    await until(on('12-28 09:00'));
    const write = jest.spyOn(app.get(NotificationsService), 'createNotification');
    write.mockRejectedValueOnce(new Error('down'));
    await until(on('12-28 12:00'));
    write.mockRestore();
    expect([told(sam), told(alex)]).toEqual([['Dec 28, 10:20 AM'], ['Dec 28, 9:20 AM']]);
  });

  it('a run tells 500 coaches at the most, the longest waiting first; the others the next hour', async () => {
    expect(COACHES_A_RUN).toBe(500);
    const [late, early] = [await coach(), await coach()];
    await client(late, 'Riley', on('12-28 07:30'));
    await client(early, 'Kim', on('12-28 06:30'));
    jest.setSystemTime(on('12-28 09:20'));
    await sweep();
    const seen = [];
    for (let hour = 9; hour < 12; hour++) {
      jest.setSystemTime(on(`12-28 ${hour}:20`));
      await app.get(UnpaidAlertService).run(new Date(), 1);
      await app.get(PushDeliveryService).drain();
      seen.push(`${told(early).length} early, ${told(late).length} late`);
    }
    expect(seen).toEqual(['1 early, 0 late', '1 early, 1 late', '1 early, 1 late']);
  });

  describe('9: what stands on the lock screen, and what the switches do', () => {
    const switched = async (data: object) => {
      const sam = await coach();
      await flies(sam, LA);
      await prisma.notificationPreferences.update({ where: { user_id: sam }, data });
      await client(sam, 'Riley Hart', on('12-28 07:30'));
      starts(on('12-28 05:00'));
      await until(on('12-28 12:00'));
      return [pushes(sam).length, (await bell(sam)).length];
    };

    it('no name, no amount, no plan; the page it opens has no other parts', async () => {
      const sam = await coach();
      const riley = await client(sam, 'Riley Hart', on('12-28 07:30'));
      starts(on('12-28 05:00'));
      await until(on('12-28 12:00'));
      const [{ title, body, data }] = pushes(sam);
      expect({ title, body, data }).toEqual({
        ...{ title: 'Unpaid plan', body: NEXT },
        data: { kind: 'coach_alert', actionScreen: 'UnpaidChoices' },
      });
      const [row] = await rows(sam);
      expect(row).toMatchObject({ kind: 'coach_alert', channel: 'inapp', deep_link: null });
      expect(row.payload).toEqual({
        ...{ title: "Riley's plan is unpaid", actionScreen: 'UnpaidChoices' },
        client_id: riley.id,
      });
      // Riley is told nothing by it.
      expect(lock.filter((p) => p.to.includes(riley.id) && p.title.includes('Unpaid'))).toEqual([]);
    });

    it('a name that is missing or only an address is not written', async () => {
      const sam = await coach();
      const riley = await client(sam, 'riley@example.org', on('12-28 07:30'));
      starts(on('12-28 05:00'));
      await until(on('12-28 12:00'));
      expect(await bell(sam)).toEqual([`NEW: This client's plan is unpaid ${NEXT}`]);
      await prisma.user.update({ where: { id: riley.id }, data: { name: ' ' } });
      await until(on('12-29 12:00'));
      expect(await bell(sam)).toEqual([`NEW: This client's plan is unpaid ${NEXT}`]);
    });

    it.each([
      ['Mute all: it comes all the same', { muted: true }, [1, 1]],
      ['coach alerts off as a push', { coach_alert_push: false }, [0, 1]],
      ['coach alerts off in the app', { coach_alert_inapp: false }, [1, 0]],
    ])('%s', async (_what, data, got) => expect(await switched(data)).toEqual(got));
  });

  it.each([
    ['from Sam and paid it: nobody is asked any more', 'Sam', []],
    ['from another coach: Sam is still asked', 'Alex', ['Dec 28, 9:20 AM']],
  ])(
    'an unpaid plan that ended and was refunded; the client bought again %s',
    async (...[, by, alerts]) => {
      const [sam, alex] = [await coach(), await coach()];
      const riley = await client(sam, 'Riley', on('12-18 07:30'));
      await client(alex, 'Kim', on('12-28 07:30'));
      jest.setSystemTime(on('12-18 08:07'));
      await sweep();
      jest.setSystemTime(on('12-20 12:00'));
      books.set(riley.sub, 'canceled');
      const end = { id: riley.sub, status: 'canceled', canceled_at: Date.now() / 1000 };
      await tell('customer.subscription.deleted', riley.sub, end);
      // The status tells of the money from here on, and only the cycle of the end.
      await prisma.clientPurchase.update({
        where: { id: riley.plan },
        data: { status: 'refunded' },
      });
      const over = {
        source: 'invite_grant:prepaid',
        access_expires_at: new Date(on('12-27 12:00')),
      };
      await buy(riley.id, by === 'Sam' ? sam : alex, 'Four weeks', over);
      starts(on('12-28 05:00'));
      await until(on('12-28 12:00'));
      expect([told(sam), told(alex)]).toEqual([alerts, ['Dec 28, 9:20 AM']]);
    },
  );

  it("a client who goes to another coach takes the name out of Sam's bell at once", async () => {
    const [sam, alex] = [await coach(), await coach()];
    const riley = await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    await until(on('12-28 12:00'));
    expect(await bell(sam)).toHaveLength(1);
    await prisma.user.update({ where: { id: riley.id }, data: { coach_id: alex } });
    expect(await bell(sam)).toEqual([]);
    // Alex gives a free package too, and Sam's is over: Alex is told when, and only when, the list names Riley.
    const free = { client_user_id: riley.id, source: 'invite_grant:free' };
    const data = { access_expires_at: new Date() };
    await prisma.clientPurchase.updateMany({ where: free, data });
    await buy(riley.id, alex, 'Welcome', { source: free.source });
    await until(on('12-29 12:00'));
    const { total } = (await call(alex, 'GET', LIST)).json;
    expect([told(sam).length, told(alex).length]).toEqual([1, total]);
  });

  it('10: an account that is closing is told as on day 7; a deleted one keeps no row and hears nothing', async () => {
    const sam = await coach();
    const closing = { deletion_scheduled_at: new Date() };
    await prisma.user.update({ where: { id: sam }, data: closing });
    await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-25 08:00'));
    await until(on('12-28 12:00'));
    const mine = lock.filter((p) => p.to.includes(sam)).map((p) => p.title);
    expect(mine).toEqual(['Client update', 'Unpaid plan']);
    const erased = ERASURE_MANIFEST.filter((e) => e.model === 'UnpaidChoiceAlert');
    expect(erased.map((e) => [e.field, e.action.op])).toEqual([['coach_id', 'delete']]);
    await prisma.unpaidChoiceAlert.delete({ where: { coach_id: sam } });
    await until(on('12-30 12:00'));
    expect(told(sam)).toHaveLength(1);
  });

  it('with FEATURE_DUNNING_V2 off nothing is sent and nothing in the bell changes', async () => {
    const sam = await coach();
    await client(sam, 'Riley', on('12-28 07:30'));
    starts(on('12-28 05:00'));
    await until(on('12-28 12:00'));
    process.env.FEATURE_DUNNING_V2 = 'false';
    await until(on('12-29 12:00'));
    expect(told(sam)).toHaveLength(1);
    expect(await bell(sam)).toEqual([`NEW: Riley's plan is unpaid ${NEXT}`]);
  });

  // 8, and be the coach: ten days in a row, each looked at after ten in the morning.
  const day = (d: number) => (d <= 31 ? `Dec ${d}` : `Jan ${d - 31}`);
  const ten = [28, 29, 30, 31, 32, 33, 34, 35, 36, 37];
  it.each([
    ['one client', 1, 0, ten.map(() => 1)],
    ['three clients', 3, 0, ten.map(() => 3)],
    ['one client who pays on the sixth day', 1, 6, ten.map((_, i) => (i < 6 ? 1 : 0))],
  ])('8: ten days of Sam with %s', async (what, clients, paysOn, waiting) => {
    const sam = await coach();
    const all = [];
    for (const name of ['Riley', 'Jordan', 'Kim'].slice(0, clients))
      all.push(await client(sam, name, on('12-28 07:30')));
    starts(on('12-28 05:00'));
    process.stdout.write(`COACH ten days with ${what}\n`);
    for (const [i, d] of ten.entries()) {
      const before = pushes(sam).length;
      await until(on(`${d <= 31 ? `12-${d}` : `1-${d - 31}`} 10:00`));
      const screen = pushes(sam)
        .slice(before)
        .map((p) => `${says(p.at, LA)} | ${p.title} | ${p.body}`);
      const inBell = await rows(sam);
      const line = `COACH ${day(d)}, 10:00 AM. Lock screen: ${screen.join() || 'nothing'}. Bell: ${(await bell(sam)).join()}\n`;
      process.stdout.write(line);
      const n = waiting[i];
      expect(screen).toEqual(
        n ? [`${day(d)}, 9:20 AM | Unpaid plan${n > 1 ? 's' : ''} | ${NEXT}`] : [],
      );
      const title = clients > 1 ? '3 unpaid plans' : "Riley's plan is unpaid";
      expect(await bell(sam)).toEqual([`${n ? 'NEW' : 'read'}: ${title} ${NEXT}`]);
      // The one row carries the time of the last alert.
      const last = i > 0 && paysOn ? Math.min(d, 27 + paysOn) : d;
      if (i > 0) expect(says(Date.parse(inBell[0].created_at), LA)).toBe(`${day(last)}, 9:20 AM`);
      if (paysOn === i + 1) await pays(all[0].sub);
    }
  });

  describe('the table', () => {
    const apply = (name: string) =>
      prisma.$transaction(async (tx) => {
        const at = '../../prisma/migrations/20270502015700_unpaid_choice_alert';
        const text = readFileSync(join(__dirname, at, name), 'utf8').replace(/^\s*--.*$/gm, '');
        for (const s of text.split(/;\s*$/m).map((part) => part.trim()))
          if (s && !/^(BEGIN|COMMIT)$/i.test(s)) await tx.$executeRawUnsafe(s);
      });

    it("is the server's alone, and comes and goes with its migration", async () => {
      for (const role of ['anon', 'authenticated'])
        for (const sql of ['SELECT "coach_id" FROM', 'DELETE FROM'])
          await expect(
            prisma.$transaction(async (tx) => {
              await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
              await tx.$queryRawUnsafe(`${sql} "UnpaidChoiceAlert"`);
            }),
          ).rejects.toThrow(/42501|permission denied/);
      const tables = () =>
        prisma.$queryRaw<Array<{ name: string; forced: boolean }>>`
          SELECT relname AS name, relrowsecurity AND relforcerowsecurity AS forced FROM pg_class
           WHERE relnamespace = 'public'::regnamespace ORDER BY 1`;
      const before = await tables();
      expect(before.find((t) => t.name === 'UnpaidChoiceAlert')?.forced).toBe(true);
      await apply('down.sql');
      const left = new Set((await tables()).map((t) => t.name));
      expect(before.map((t) => t.name).filter((name) => !left.has(name))).toEqual([
        'UnpaidChoiceAlert',
        'UnpaidChoiceAlert_pkey',
      ]);
      await apply('migration.sql');
      expect(await tables()).toEqual(before);
    });
  });
});
