// @ts-nocheck
/**
 * PACKAGE-DAYS-BE: a package sends messages and check-ins on their day, at the coach's hour, on the client's clock,
 * once. Live on the replayed migration chain with the real services end to end, as the API runs them: coach Kim in New
 * York writes through PackageContentsService, a purchase is a row written here with the real fan-out on it (no
 * Stripe), "a tick" is one run of the real dispatcher at a moment we name, and a message goes through the real
 * MessagingService with the real block check, its emitter, NotificationsService and PushDeliveryService. Nothing is
 * sent to a phone. Everybody buys on a Monday that lies ahead, so no moment is behind the clock of the database.
 * Clients Maya, Ben and Ana are made up. "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import type { Prisma, ScheduledDrop } from '@prisma/client';
import { civilFromDayNumber, zonedParts, zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { MealPlanAssetResolver } from '../../src/packages/asset-resolvers/meal-plan.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('package-days-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const NY = 'America/New_York';
const LA = 'America/Los_Angeles';
/** Day 1: the first Monday that is at least two days ahead (day number 4 was a Monday). */
const TODAY = Math.floor(Date.now() / 86_400_000);
const MONDAY = TODAY + 2 + ((4 - ((TODAY + 2) % 7) + 7) % 7);
/** `wall` o'clock on day `day` of the plan, on the clock of `zone`. */
const on = (day: number, wall: string, zone = NY) => {
  const d = civilFromDayNumber(MONDAY + day - 1);
  const [hour, minute] = wall.split(':').map(Number);
  return zonedWallTimeToUtc(d.year, d.month, d.day, hour, minute, zone);
};
const reads = (at: Date, zone = NY) => {
  const p = zonedParts(at, zone);
  const day = Date.UTC(p.year, p.month - 1, p.day) / 86_400_000 - MONDAY + 1;
  return `day ${day} ${p.hour}:${String(p.minute).padStart(2, '0')}`;
};

/** The real push service; it writes its rows, on our clock, and nothing leaves for a phone. */
class Phones extends PushDeliveryService {
  autoDrain = false;
  time = on(1, '23:00');
  readonly rings: Array<{ who: string; kind: string; at: Date }> = [];
  protected now() {
    return this.time;
  }
  async enqueue(...[push, tx]: Parameters<PushDeliveryService['enqueue']>) {
    const answer = await super.enqueue(push, tx);
    this.rings.push({ who: push.userId, kind: push.kind, at: answer.notBefore });
    return answer;
  }
}

(DB_URL ? describe : describe.skip)('LO round 2, live', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const phones = new Phones(prisma, stub<never>(quiet));
  const notifications = new NotificationsService(prisma, undefined, undefined, phones);
  const scope = new SubCoachScopeService(prisma);
  const rscope = new ResolverSubCoachScope(scope);
  const realtime = {
    channel: () => ({ httpSend: async () => ({ success: true }) }),
    removeChannel: async () => 'ok',
  };
  const supabase = Object.assign(Object.create(SupabaseService.prototype) as SupabaseService, {
    getClient: () => realtime,
  });
  const [analytics, ptm, audit, ai] = stub<[never, never, never, never]>(Array(4).fill(quiet));
  const emitter = new MessageReceivedEmitter(notifications);
  const safety = new MessagesSafetyService(prisma, audit, analytics);
  const messaging = new MessagingService(
    ...([prisma, supabase, analytics, ptm, emitter, audit, ai, safety, scope] as const),
  );
  const registry = new AssignableAssetResolverRegistry([
    new WorkoutAssetResolver(
      new WorkoutBuilderService(prisma, undefined, scope),
      rscope,
      new ProgramDeliveryService(prisma),
    ),
    new MealPlanAssetResolver(prisma, rscope),
    new AutoMessageAssetResolver(messaging, rscope, prisma),
  ]);
  const packages = new PackagesService(prisma, scope);
  const contents = new PackageContentsService(prisma, packages, scope, audit);
  const fanout = new PurchaseFanoutService(registry, undefined, undefined, prisma);
  const cron = new DripDispatcherCron(prisma, registry, notifications);
  const other = new DripDispatcherCron(prisma, registry, notifications);
  const kim: string = randomUUID();

  const person = async (name: string, zone: string | null, coach_id: string | null = kim) => {
    const id = name === 'Kim' ? kim : randomUUID();
    const role = coach_id ? 'student' : 'coach';
    await prisma.user.create({
      data: { id, supabase_id: id, email: `days-${id}@example.com`, name, role, coach_id },
    });
    if (zone)
      await prisma.notificationPreferences.create({
        data: { user_id: id, timezone: zone, timezone_updated_at: new Date() },
      });
    return id;
  };
  const newPackage = async () =>
    (
      await prisma.coachPackage.create({
        data: { coach_id: kim, name: 'Week 1', amount_cents: 4900 },
      })
    ).id;
  type Text = { day?: number; at?: string; check?: boolean };
  /** Kim adds a text on Day `day` of the plan, as the app does. */
  const add = async (pkg: string, text: string, { day, at, check }: Text = {}) =>
    (
      await contents.attach(kim, kim, pkg, {
        asset_type: 'auto_message',
        asset_id: check ? 'check_in' : 'message',
        display_caption: text,
        cadence_kind: day ? 'relative_to_purchase' : 'immediate',
        cadence_payload: day ? { offset_days: day - 1, ...(at && { at }) } : {},
      })
    ).id;
  /** What a message or a purchase leaves running (the bell, the inbox row): the calls still open. */
  let open = 0;
  const follow = (service: object, name: string) => {
    const real: unknown = Reflect.get(service, name);
    if (typeof real !== 'function') throw new Error(`nothing to wait for: ${name}`);
    Reflect.set(service, name, async (...args: unknown[]) => {
      open += 1;
      try {
        return await Reflect.apply(real, service, args);
      } finally {
        open -= 1;
      }
    });
  };
  for (const name of ['isThreadMutedFor', 'resolveSenderName']) follow(messaging, name);
  for (const name of ['createNotification', 'sendPush']) follow(notifications, name);
  follow(emitter, 'emit');
  /** Until none is open. The next of a chain opens in the same turn, before this looks again. */
  const settled = async () => {
    do {
      await new Promise((resolve) => setTimeout(resolve, 5));
    } while (open > 0);
  };
  /** The payment service says that this purchase is paid, at `at`. */
  const entitled = async (id: string, who: string, at: Date, as = <T>(tx: T) => tx) => {
    const ctx = { coachId: kim, clientId: who, purchaseTime: at };
    await prisma.$transaction(
      (tx) => fanout.onPurchaseEntitled({ id }, { entrypoint: 'in_app_hosted', ...ctx }, as(tx)),
      { timeout: 20_000 },
    );
  };
  /** The purchase: its row and the fan-out in one transaction. */
  const buy = async (
    who: string,
    pkg: string,
    at = on(1, '23:00'),
    as = (tx: Prisma.TransactionClient) => tx,
  ) => {
    const id = randomUUID();
    phones.time = at;
    const row = {
      ...{ id, client_user_id: who, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
      ...{ status: 'paid' as const, entitlement_active: true, created_at: at },
      ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
    };
    const ctx = { coachId: kim, clientId: who, purchaseTime: at };
    await prisma.$transaction(
      async (tx) => {
        const sale = await tx.clientPurchase.create({ data: row });
        await fanout.onPurchaseEntitled(sale, { entrypoint: 'in_app_hosted', ...ctx }, as(tx));
      },
      { timeout: 20_000 },
    );
    fanout.flushAlerts(id);
    await settled();
    return id;
  };
  const tick = async (at: Date, ...workers: DripDispatcherCron[]) => {
    phones.time = at;
    await Promise.all((workers.length ? workers : [cron]).map((w) => w.runOnce(at)));
    await settled();
  };
  const messages = (who: string) =>
    prisma.coachMessage.findMany({
      where: { client_id: who },
      orderBy: { created_at: 'asc' },
      include: { card: true },
    });
  /** The dispatcher runs at each moment a row of `sale` is due, up to `end`; answers with when and what came. */
  const until = async (sale: string, who: string, end: Date, zone = NY) => {
    const came: string[] = [];
    let seen = (await messages(who)).length;
    let now = new Date(0);
    for (let i = 0; i < 40; i++) {
      const next = await prisma.scheduledDrop.findFirst({
        where: { client_purchase_id: sale, status: 'pending', fire_at: { lte: end } },
        orderBy: { fire_at: 'asc' },
      });
      if (!next) return came;
      now = new Date(Math.max(next.fire_at!.getTime(), now.getTime(), on(1, '23:00').getTime()));
      await tick(now);
      const news = (await messages(who)).slice(seen);
      seen += news.length;
      came.push(...news.map((m) => `${reads(now, zone)} ${m.body}`));
    }
    throw new Error('it never ends');
  };
  const chat = async (who: string) => (await messages(who)).map((m) => m.body);
  const state = async (sale: string) =>
    (
      await prisma.scheduledDrop.findMany({
        where: { client_purchase_id: sale },
        orderBy: { display_caption: 'asc' },
      })
    ).map((d) => `${d.display_caption}: ${d.status}`);
  const kimHears = () =>
    prisma.notification.count({ where: { user_id: kim, kind: 'coach_alert' as never } });
  const refund = (sale: string) =>
    prisma.$transaction(async (tx) => {
      const data = { status: 'refunded' as const, entitlement_active: false };
      await tx.clientPurchase.update({ where: { id: sale }, data });
      await fanout.cancelPendingForPurchase(sale, 'refund', tx);
    });

  beforeAll(() => person('Kim', NY, null));
  afterAll(() => prisma.$disconnect());


  const HNL = 'Pacific/Honolulu';
  const say = (line: string) => process.stdout.write(`LO2 ${line}\n`);
  const zoneOf = (who: string, timezone: string) =>
    prisma.notificationPreferences.upsert({
      where: { user_id: who },
      create: { user_id: who, timezone, timezone_updated_at: new Date() },
      update: { timezone, timezone_updated_at: new Date() },
    });
  const rowOf = (sale: string) =>
    prisma.scheduledDrop.findFirstOrThrow({ where: { client_purchase_id: sale } });
  const clean = () => prisma.coachProfile.deleteMany({ where: { user_id: kim } });
  beforeEach(async () => {
    await clean();
    await zoneOf(kim, NY);
  });

  it('ten days of three clients who join with the code of a coach in Los Angeles, a tick each half hour', async () => {
    await zoneOf(kim, LA);
    const pkg = await newPackage();
    await add(pkg, 'now');
    await add(pkg, 'D1', { day: 1 });
    await add(pkg, 'D2 5:00', { day: 2, at: '05:00' });
    await add(pkg, 'D3 18:30', { day: 3, at: '18:30' });
    await add(pkg, 'D5', { day: 5 });
    await add(pkg, 'D7 5:00 check', { day: 7, at: '05:00', check: true });
    await add(pkg, 'D8 check', { day: 8, check: true });
    await add(pkg, 'D10 23:59', { day: 10, at: '23:59' });
    const people = [
      { name: 'Maya', zone: NY, gives: on(1, '13:00') },
      { name: 'Hana', zone: HNL, gives: on(2, '06:30') }, // between the two looks at D2
      { name: 'Ben', zone: null as string | null, gives: on(99, '00:00') },
    ];
    const buyers: Array<{ name: string; zone: string | null; gives: Date; who: string; sale: string }> = [];
    for (const p of people) {
      const who = await person(p.name, null);
      buyers.push({ ...p, who, sale: await buy(who, pkg, on(1, '12:00')) });
    }
    const date = new Date((MONDAY + 7) * 86_400_000);
    await prisma.checkIn.create({ data: { user_id: buyers[0].who, coach_id: kim, date, soreness: 0 } });
    const came: Record<string, string[]> = { Maya: [], Hana: [], Ben: [] };
    const seen: Record<string, number> = {};
    for (let t = on(1, '12:00').getTime(); t <= on(11, '23:30').getTime(); t += 30 * 60_000) {
      const at = new Date(t);
      for (const b of buyers) if (b.zone && t >= b.gives.getTime() && t < b.gives.getTime() + 30 * 60_000) await zoneOf(b.who, b.zone);
      if (t % (24 * 3_600_000) === 0 || (await prisma.scheduledDrop.count({ where: { client_purchase: { package_id: pkg }, status: 'pending', fire_at: { lte: at } } }))) await tick(at, cron, other);
      for (const b of buyers) {
        const all = await messages(b.who);
        for (const m of all.slice(seen[b.who] ?? 0)) came[b.name].push(`${m.body} = ${reads(at, b.zone ?? LA)}`);
        seen[b.who] = all.length;
      }
    }
    for (const b of buyers) {
      say(`WALK ${b.name} (${b.zone ?? 'no zone, coach LA'}): ${came[b.name].join(' | ')}`);
      say(`WALK ${b.name} rings: ${phones.rings.filter((r) => r.who === b.who).map((r) => reads(r.at, b.zone ?? LA)).join(' | ')}`);
      say(`WALK ${b.name} state: ${(await state(b.sale)).join(' | ')}`);
    }
    expect(came.Maya.map((c) => c.split(' = ')[0]).filter((c, i, a) => a.indexOf(c) !== i)).toEqual([]);
  }, 300_000);

  it('the money back between the two looks: nothing comes, the row is canceled', async () => {
    await zoneOf(kim, LA);
    for (const how of ['the refund path', 'the purchase alone']) {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2, at: '05:00' });
      const maya = await person('Maya Lopez', null);
      const sale = await buy(maya, pkg, on(1, '12:00'));
      await zoneOf(maya, HNL);
      const first = reads((await rowOf(sale)).fire_at!);
      await tick(on(2, '05:00'), cron, other);
      const second = reads((await rowOf(sale)).fire_at!, HNL);
      if (how === 'the refund path') await refund(sale);
      else await prisma.clientPurchase.update({ where: { id: sale }, data: { status: 'refunded', entitlement_active: false } });
      await tick(on(2, '05:00', HNL), cron, other);
      await tick(on(3, '05:00', HNL), other);
      say(`REFUND ${how}: first look ${first} NY, then ${second} HNL, chat ${JSON.stringify(await chat(maya))}, ${await state(sale)}`);
      expect([await chat(maya), await state(sale)]).toEqual([[], ['Day two.: canceled']]);
    }
  });

  it('a server that was away between the two looks, and another one that takes over: once, never early', async () => {
    await zoneOf(kim, LA);
    const pkg = await newPackage();
    await add(pkg, 'Day two.', { day: 2, at: '05:00' });
    const maya = await person('Maya Lopez', null);
    const sale = await buy(maya, pkg, on(1, '12:00'));
    // No server at 5:00 in New York; the new one starts at 6:20 there.
    await tick(on(2, '06:20'), new DripDispatcherCron(prisma, registry, notifications));
    expect([await chat(maya), (await rowOf(sale)).attempt_count]).toEqual([[], 0]);
    await zoneOf(maya, HNL);
    await tick(on(2, '05:00', LA), new DripDispatcherCron(prisma, registry, notifications), cron);
    expect(await chat(maya)).toEqual([]);
    await tick(on(2, '05:01', HNL), new DripDispatcherCron(prisma, registry, notifications), cron, other);
    expect([await chat(maya), phones.rings.filter((r) => r.who === maya).length]).toEqual([['Day two.'], 1]);
  });

  it('inside the purchase: how many statements, a lock on the rows it reads, and each of the four failing', async () => {
    const pkg = await newPackage();
    for (let d = 2; d < 12; d++) await add(pkg, `Day ${d}.`, { day: d });
    // Counted: what the zone reads ask of the transaction.
    const asked: string[] = [];
    let failAt = 0;
    const as = (tx: Prisma.TransactionClient) =>
      new Proxy(tx, {
        get: (t, k) => {
          const table = Reflect.get(t, k);
          if (!['notificationPreferences', 'coachProfile', 'user'].includes(String(k))) return table;
          return new Proxy(table as object, {
            get: (d, m) => {
              const call = Reflect.get(d, m) as (a: unknown) => unknown;
              if (m !== 'findUnique') return call;
              return (args: { where: { user_id?: string; id?: string } }) => {
                const id = args.where.user_id ?? args.where.id;
                asked.push(`${String(k)} of ${id === kim ? 'Kim' : 'the client'}`);
                if (asked.length === failAt) return tx.$queryRawUnsafe('SELECT 1 / 0');
                return Reflect.apply(call, d, [args]);
              };
            },
          });
        },
      });
    const none = async () => prisma.notificationPreferences.deleteMany({ where: { user_id: kim } });
    await none();
    const maya = await person('Maya Lopez', null);
    await buy(maya, pkg, on(1, '12:00'), as);
    say(`READS no zone anywhere: ${asked.length}: ${asked.join(', ')}`);
    const all = asked.length;
    for (let n = 1; n <= all; n++) {
      const ana = await person('Ana Ruiz', null);
      asked.length = 0;
      failAt = n;
      const undone = await buy(ana, pkg, on(1, '12:00'), as).then(() => 'stands', () => 'undone');
      const left = await prisma.clientPurchase.count({ where: { client_user_id: ana } });
      failAt = 0;
      asked.length = 0;
      const sale = await buy(ana, pkg, on(1, '12:00'), as);
      const rows = await prisma.scheduledDrop.count({ where: { client_purchase_id: sale } });
      say(`READ ${n} fails: ${undone}, purchases left ${left}; second try: ${rows} rows`);
      expect([left, rows]).toEqual([undone === 'stands' ? 1 : 0, 10]);
    }
    // Somebody writes the very rows the purchase reads, and does not finish.
    await zoneOf(kim, LA);
    await prisma.coachProfile.upsert({ where: { user_id: kim }, create: { user_id: kim, timezone: '', invite_code: `lo2-${kim}` }, update: {} }).catch(() => undefined);
    const ben = await person('Ben Ito', null);
    let release = () => undefined as void;
    const held = new Promise<void>((r) => (release = r));
    let ready = () => undefined as void;
    const locked = new Promise<void>((r) => (ready = r));
    const other_tx = prisma.$transaction(
      async (tx) => {
        await tx.notificationPreferences.update({ where: { user_id: kim }, data: { timezone: NY } });
        await tx.coachProfile.updateMany({ where: { user_id: kim }, data: { timezone: NY } });
        await tx.user.update({ where: { id: kim }, data: { name: 'Kim B' } });
        await tx.user.update({ where: { id: ben }, data: { name: 'Ben B' } });
        ready();
        await held;
      },
      { timeout: 30_000 },
    );
    await locked;
    const t0 = performance.now();
    const sale = await Promise.race([
      buy(ben, pkg, on(1, '12:00')),
      new Promise<string>((r) => setTimeout(() => r('WAITS'), 8_000)),
    ]);
    say(`LOCK: the purchase ${sale === 'WAITS' ? 'WAITS' : 'stands'} after ${Math.round(performance.now() - t0)} ms`);
    release();
    await other_tx;
    expect(sale).not.toBe('WAITS');
  }, 120_000);

  it('a row of the server of today, without a plan: at its own moment, as now', async () => {
    const pkg = await newPackage();
    await add(pkg, 'Old row.', { day: 3 });
    for (const zone of [HNL, null]) {
      const maya = await person('Maya Lopez', zone);
      const sale = await buy(maya, pkg, on(1, '03:10'));
      const { id } = await rowOf(sale);
      // As main writes it: 48 hours after the purchase, and no plan.
      await prisma.scheduledDrop.update({ where: { id }, data: { cadence_payload: { offset_days: 2 }, fire_at: on(3, '03:10') } });
      await tick(on(3, '03:09'));
      const before = await chat(maya);
      await tick(on(3, '03:10'), cron, other);
      expect([before, await chat(maya), (await rowOf(sale)).fire_at]).toEqual([[], ['Old row.'], on(3, '03:10')]);
    }
  });

  it('one read of the zone fails at the first look (coach in New York, client in Los Angeles since): what comes, and when', async () => {
    const pkg = await newPackage();
    await add(pkg, 'Day two.', { day: 2, at: '05:00' });
    const maya = await person('Maya Lopez', null);
    const sale = await buy(maya, pkg, on(1, '12:00'));
    await zoneOf(maya, LA);
    let n = 0;
    const away = new Proxy(prisma, {
      get: (t, k) =>
        k === 'notificationPreferences' && n++ === 0
          ? { findUnique: async () => { throw new Error('the pool is full'); } }
          : Reflect.get(t, k),
    });
    const at = on(2, '05:00');
    phones.time = at;
    await new DripDispatcherCron(away, registry, notifications).runOnce(at);
    await settled();
    say(`FAILREAD live: at ${reads(at, LA)} in Los Angeles the chat has ${JSON.stringify(await chat(maya))}, ${await state(sale)}, rings ${phones.rings.filter((r) => r.who === maya).map((r) => reads(r.at, LA))}`);
  });

  it('locked over the early look, paid 10 and a half hours after the hour in Los Angeles: what comes', async () => {
    await zoneOf(kim, LA);
    for (const [zone, before] of [[LA, false], [LA, true]] as const) {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2, at: '05:00' });
      const maya = await person('Maya Lopez', before ? zone : null);
      const sale = await buy(maya, pkg, on(1, '12:00'));
      await zoneOf(maya, zone);
      await prisma.dunningState.create({ data: { purchase_id: sale, status: 'active', locked_out_at: on(1, '20:00') } as never });
      await tick(on(2, '05:00'));
      await tick(on(2, '05:00', LA));
      await prisma.dunningState.delete({ where: { purchase_id: sale } });
      await tick(on(2, '15:30', LA));
      say(`LATE zone known at the purchase ${before}: ${JSON.stringify(await chat(maya))} ${await state(sale)}`);
    }
  });
});
