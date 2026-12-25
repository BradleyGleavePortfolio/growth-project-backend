// @ts-nocheck
// LO lens, throwaway: never merged.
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
import { PackagePushService } from '../../src/packages/package-push.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

import { AssignableAssetResolverRegistry as MainRegistry } from '../../src/packages_main/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver as MainAuto } from '../../src/packages_main/asset-resolvers/auto-message.resolver';
import { MealPlanAssetResolver as MainMeal } from '../../src/packages_main/asset-resolvers/meal-plan.resolver';
import { ResolverSubCoachScope as MainScope } from '../../src/packages_main/asset-resolvers/sub-coach-scope.helper';
import { DripDispatcherCron as MainCron } from '../../src/packages_main/drip-dispatcher.cron';
import { PackagePushService as MainPush } from '../../src/packages_main/package-push.service';
import { PurchaseFanoutService as MainFanout } from '../../src/packages_main/purchase-fanout.service';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('package-days-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const NY = 'America/New_York';
const LA = 'America/Los_Angeles';
const HNL = 'Pacific/Honolulu';
const PHX = 'America/Phoenix';
const CHI = 'America/Chicago';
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

(DB_URL ? describe : describe.skip)('LO 1430: ten days of a package, live', () => {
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


  const say = (line: string) => process.stdout.write(`LO ${line}\n`);
  const pushes = new PackagePushService(prisma, packages, registry, notifications);
  const mainRegistry = new MainRegistry([
    new MainMeal(prisma, new MainScope(scope)),
    new MainAuto(messaging, new MainScope(scope), prisma),
  ] as never);
  const mainFanout = new MainFanout(mainRegistry, undefined, undefined, prisma);
  const mainCron = new MainCron(prisma, mainRegistry, notifications);
  const mainPush = new MainPush(prisma, packages, mainRegistry, notifications);
  const REAL = ['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'setImmediate', 'clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'];
  const clock = (at: Date) => {
    jest.useFakeTimers({ doNotFake: REAL as never, now: at });
    phones.time = at;
  };
  afterEach(() => jest.useRealTimers());
  const piece = (package_id: string, asset_type: string, asset_id: string, display_title: string, offset_days?: number) =>
    prisma.coachPackageContent.create({
      data: {
        package_id, asset_type, asset_id, display_title,
        cadence_kind: offset_days === undefined ? 'immediate' : 'relative_to_purchase',
        cadence_payload: offset_days === undefined ? {} : { offset_days },
      },
    });
  /** The dispatcher at each moment any row of the package is due; writes down who got what and when. */
  const run = async (pkg: string, zones: Record<string, string>, start: Date, end: Date, how: { cron?: DripDispatcherCron; at?: Array<[Date, () => Promise<unknown>]> } = {}) => {
    const came: Record<string, string[]> = Object.fromEntries(Object.keys(zones).map((k) => [k, []]));
    const seen: Record<string, number> = {};
    for (const who of Object.keys(zones)) seen[who] = (await messages(who)).length;
    const does = [...(how.at ?? [])];
    let now = start;
    for (let i = 0; i < 300; i++) {
      const next = await prisma.scheduledDrop.findFirst({
        where: { client_purchase: { package_id: pkg, entitlement_active: true }, status: 'pending', fire_at: { lte: end } },
        orderBy: { fire_at: 'asc' },
      });
      const due = next && new Date(Math.max(next.fire_at!.getTime(), now.getTime()));
      if (does.length && (!due || does[0][0] <= due)) {
        now = does[0][0];
        await does.shift()![1]();
        continue;
      }
      if (!due) return came;
      now = due;
      await tick(now, how.cron ?? cron);
      for (const [who, zone] of Object.entries(zones)) {
        const all = await messages(who);
        came[who].push(...all.slice(seen[who]).map((m) => `${reads(now, zone)} ${m.body}${m.card ? ' [card]' : ''}`));
        seen[who] = all.length;
      }
    }
    throw new Error('it never ends');
  };
  const rings = (who: string, zone: string) => phones.rings.filter((r) => r.who === who).map((r) => `${reads(r.at, zone)} ${r.kind}`);

  beforeAll(async () => {
    await person('Kim', NY, null);
    // As sign-up writes it (auth.service.ts): no time zone in the profile.
    await prisma.coachProfile.create({ data: { user_id: kim, invite_code: `lo-${kim}` } });
  });
  afterAll(() => prisma.$disconnect());

  it('1 the table: ten days, five clients in four zones, 5 AM, 9 AM and 6:30 PM', async () => {
    const pkg = await newPackage();
    const meals = await prisma.dailyMealPlan.create({ data: { coach_id: kim, name: 'Meals' } });
    await add(pkg, 'now {first name}');
    await add(pkg, 'd1', { day: 1 });
    await piece(pkg, 'meal_plan', meals.id, 'the day plan', 1);
    await add(pkg, 'd2 5AM', { day: 2, at: '05:00' });
    await add(pkg, 'd3 6:30PM', { day: 3, at: '18:30' });
    await contents.attach(kim, kim, pkg, {
      asset_type: 'auto_message', asset_id: 'message', display_caption: 'date d4 5AM',
      cadence_kind: 'fixed_calendar', cadence_payload: { release_at: on(4, '09:00').toISOString(), at: '05:00' },
    });
    await add(pkg, 'd5', { day: 5 });
    await add(pkg, 'd7 5AM check', { day: 7, at: '05:00', check: true });
    await add(pkg, 'd8 check', { day: 8, check: true });
    await add(pkg, 'd10 23:59', { day: 10, at: '23:59' });
    const who: Array<[string, string, string]> = [
      ['Maya Lopez', NY, '23:00'],
      ['Ben Ito', LA, '03:00'],
      ['Hana Kai', HNL, '08:59'],
      ['Pam Reed', PHX, '23:59'],
      ['Ana Ruiz', NY, '12:00'],
    ];
    const zones: Record<string, string> = {};
    const ids: string[] = [];
    const sales: string[] = [];
    const buys: Array<[Date, () => Promise<unknown>]> = [];
    for (const [name, zone, wall] of who) {
      const id = await person(name, zone);
      ids.push(id);
      zones[id] = zone;
      const at = new Date(on(1, wall, zone).getTime() + (wall === '23:59' ? 50_000 : 0));
      const i = ids.length - 1;
      buys.push([at, async () => { sales[i] = await buy(id, pkg, at); }]);
    }
    buys.push([on(4, '12:00'), () => refund(sales[4])]);
    buys.push([on(8, '04:00'), () => prisma.checkIn.create({ data: { user_id: ids[0], coach_id: kim, date: new Date((MONDAY + 7) * 86_400_000), soreness: 0 } })]);
    buys.sort((a, b) => a[0].getTime() - b[0].getTime());
    // What is sent inside a purchase is read by the count at its end, so start with nothing seen.
    const came = await run(pkg, zones, on(1, '00:00'), on(16, '12:00'), { at: buys });
    const plans = await prisma.scheduledDrop.findMany({ where: { client_purchase: { package_id: pkg }, asset_type: 'meal_plan' }, include: { client_purchase: true } });
    ids.forEach((id, i) => {
      say(`T1 ${who[i][0]} (${who[i][1]}, bought ${who[i][2]})`);
      came[id].forEach((l) => say(`T1   chat ${l}`));
      say(`T1   rings ${rings(id, zones[id]).join(' ; ')}`);
      const p = plans.find((d) => d.client_purchase.client_user_id === id)!;
      say(`T1   day plan ${reads(p.fire_at!, zones[id])} ${p.status}`);
    });
    const rest = ['day 2 5:00 d2 5AM', 'day 3 18:30 d3 6:30PM', 'day 4 5:00 date d4 5AM', 'day 5 9:00 d5', 'day 7 5:00 d7 5AM check [card]', 'day 8 9:00 d8 check [card]', 'day 10 23:59 d10 23:59'];
    const text = (id: string) => came[id].filter((l) => !/ now /.test(l));
    expect((await chat(ids[0]))[0]).toBe('now Maya');
    expect(text(ids[0])).toEqual(['day 1 23:00 d1', ...rest.filter((l) => !/d8/.test(l))]);
    expect(text(ids[1])).toEqual(['day 1 9:00 d1', ...rest]);
    expect(text(ids[2])).toEqual(['day 1 9:00 d1', ...rest]);
    expect(text(ids[3])).toEqual(['day 1 23:59 d1', ...rest]);
    expect(text(ids[4])).toEqual(['day 1 12:00 d1', ...rest.slice(0, 3)]);
    // One message each, one ring each, none in the night.
    for (const id of ids) {
      const said = await chat(id);
      expect(new Set(said).size).toBe(said.length);
      const rang = phones.rings.filter((r) => r.who === id && r.kind === 'message_received');
      expect(rang).toHaveLength(said.length);
      for (const r of phones.rings.filter((x) => x.who === id)) {
        const h = zonedParts(r.at, zones[id]).hour;
        expect(h >= 8 && h < 21).toBe(true);
      }
    }
  });

  it.each([['head'], ['main']])('2 by hand, as the app in the store sends it: Friday picked in New York is Friday for every client (%s)', async (which) => {
    const pkg = await newPackage();
    const zones: Record<string, string> = {};
    for (const [name, zone] of [['Maya Lopez', NY], ['Cal Dunn', CHI], ['Ben Ito', LA], ['Hana Kai', HNL]] as const) {
      const id = await person(name, zone);
      zones[id] = zone;
      await buy(id, pkg, on(1, '10:00'));
    }
    const words = await add(pkg, 'See you Friday', { day: 3 });
    clock(on(2, '10:00'));
    // PushConfirmModal of the store build: the picked day is its midnight on the coach's phone.
    const picked = on(5, '00:00');
    const by = which === 'main' ? mainPush : pushes;
    const answer = await by.pushContentToExistingBuyers(kim, pkg, words, { audience: 'active', mode: 'push_existing', notify: true, fireAt: picked } as never);
    jest.useRealTimers();
    const came = await run(pkg, zones, on(2, '10:00'), on(9, '12:00'), { cron: which === 'main' ? (mainCron as never) : cron });
    for (const [id, zone] of Object.entries(zones)) say(`T2 ${which} ${zone}: chat ${came[id].join(',')} | rings ${rings(id, zone).join(',')}`);
    say(`T2 ${which} answer ${JSON.stringify(answer)}`);
    if (which === 'head')
      expect(Object.values(came)).toEqual(Array(4).fill(['day 5 9:00 See you Friday']));
  });

  it.each([
    ['the coach and the client in New York', NY, NY],
    ['the coach in Los Angeles, the client in New York', LA, NY],
    ['the coach in New York, the client in Los Angeles', NY, LA],
  ])('3 a buyer from the web link, who opens the app half an hour later: %s', async (_who, coachZone, clientZone) => {
    await prisma.notificationPreferences.update({ where: { user_id: kim }, data: { timezone: coachZone } });
    const pkg = await newPackage();
    await add(pkg, 'd2 5AM', { day: 2, at: '05:00' });
    await add(pkg, 'd3 6:30PM', { day: 3, at: '18:30' });
    const maya = await person('Maya Lopez', null);
    await buy(maya, pkg, on(1, '10:00', clientZone));
    const zone = { timezone: clientZone, timezone_source: 'device', timezone_updated_at: new Date() };
    await prisma.notificationPreferences.upsert({ where: { user_id: maya }, create: { user_id: maya, ...zone }, update: zone });
    const came = await run(pkg, { [maya]: clientZone }, on(1, '10:00', clientZone), on(9, '12:00'));
    say(`T3 coach ${coachZone} client ${clientZone}: ${came[maya].join(', ')} | rings ${rings(maya, clientZone).join(', ')}`);
    await prisma.notificationPreferences.update({ where: { user_id: kim }, data: { timezone: NY } });
    expect(came[maya]).toEqual(['day 2 5:00 d2 5AM', 'day 3 18:30 d3 6:30PM']);
  });

  it.each([['06:10', 'day 2 8:00'], ['23:30', 'day 3 8:00'], ['14:00', 'day 2 14:00']])('4 "Right away" by hand today at %s: in the chat now, one ring at %s', async (wall, ring) => {
    const pkg = await newPackage();
    const maya = await person('Maya Lopez', NY);
    await buy(maya, pkg, on(1, '10:00'));
    const words = await add(pkg, 'Now.');
    clock(on(2, wall));
    await pushes.pushContentToExistingBuyers(kim, pkg, words, { audience: 'active', mode: 'push_existing', notify: true, fireAt: new Date() });
    await settled();
    const inside = await chat(maya);
    jest.useRealTimers();
    await tick(new Date(on(2, wall).getTime() + 60_000));
    await tick(on(3, '09:00'));
    expect([inside, await chat(maya), rings(maya, NY)]).toEqual([['Now.'], ['Now.'], [`${ring} message_received`]]);
  });

  it('5 a purchase of 20 pieces: its statements on main and here', async () => {
    const pkg = await newPackage();
    const meals = await prisma.dailyMealPlan.create({ data: { coach_id: kim, name: 'Meals' } });
    for (let i = 0; i < 8; i++) await add(pkg, `day ${i}`, { day: i + 2 });
    await add(pkg, 'first', { day: 1 });
    await add(pkg, 'check', { check: true });
    await add(pkg, 'hello');
    for (let i = 0; i < 9; i++) await piece(pkg, 'meal_plan', meals.id, `plan ${i}`, i);
    const counted = new PrismaService({ datasources: { db: { url: DB_URL } }, log: [{ emit: 'event', level: 'query' }] } as never);
    let lines: string[] = [];
    (counted as never as { $on: (e: string, f: (q: { query: string }) => void) => void }).$on('query', (q) => lines.push(q.query));
    const counts: Record<string, number> = {};
    for (const [which, by, zone] of [['main', mainFanout, NY], ['head', fanout, NY], ['main, no zone', mainFanout, null], ['head, no zone', fanout, null]] as const) {
      const maya = await person('Maya Lopez', zone);
      const id = randomUUID();
      const at = on(1, '23:00');
      phones.time = at;
      await prisma.clientPurchase.create({ data: { id, client_user_id: maya, coach_user_id: kim, package_id: pkg, amount_cents: 4900, status: 'paid', entitlement_active: true, created_at: at, stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` } });
      lines = [];
      const t0 = Date.now();
      await counted.$transaction((tx) => by.onPurchaseEntitled({ id }, { entrypoint: 'in_app_hosted', coachId: kim, clientId: maya, purchaseTime: at }, tx as never), { timeout: 20_000 });
      const ms = Date.now() - t0;
      await settled();
      counts[which] = lines.length;
      const reads20 = lines.filter((l) => /FROM "public"\."(PurchaseFanout|NotificationPreferences|CoachProfile)"/.test(l)).length;
      say(`T5 ${which}: ${lines.length} statements, ${ms} ms, in the chat after it: ${(await chat(maya)).length}, reads of fan-out row, preferences, profile: ${reads20}`);
    }
    await counted.$disconnect();
    expect(counts.head - counts.main).toBeLessThan(10);
  });

  it('6 the way back: rows written here, taken by the server of main; and the other way round', async () => {
    const pkg = await newPackage();
    await add(pkg, 'a right away');
    await add(pkg, 'b day 3', { day: 3, at: '18:30' });
    const gone = await add(pkg, 'c removed', { day: 4 });
    await add(pkg, 'd check', { day: 5, at: '05:00', check: true });
    const maya = await person('Maya Lopez', NY);
    const sale = await buy(maya, pkg);
    await contents.softDelete(kim, pkg, gone);
    // The payment is told again to the old server: no second row, no second message.
    await prisma.$transaction((tx) => mainFanout.onPurchaseEntitled({ id: sale }, { entrypoint: 'in_app_hosted', coachId: kim, clientId: maya, purchaseTime: on(1, '23:05') }, tx as never), { timeout: 20_000 });
    const back = await run(pkg, { [maya]: NY }, on(1, '23:05'), on(12, '12:00'), { cron: mainCron as never });
    say(`T6 written here, sent by main: ${back[maya].join(', ')} | ${(await state(sale)).join(', ')}`);

    const old = await newPackage();
    await prisma.coachPackageContent.createMany({ data: [{ package_id: old, asset_type: 'auto_message', asset_id: 'message', display_caption: 'x day 3', cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 2 } }] });
    const ben = await person('Ben Ito', LA);
    const id = randomUUID();
    await prisma.clientPurchase.create({ data: { id, client_user_id: ben, coach_user_id: kim, package_id: old, amount_cents: 4900, status: 'paid', entitlement_active: true, created_at: on(1, '20:00', LA), stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` } });
    await prisma.$transaction((tx) => mainFanout.onPurchaseEntitled({ id }, { entrypoint: 'in_app_hosted', coachId: kim, clientId: ben, purchaseTime: on(1, '20:00', LA) }, tx as never), { timeout: 20_000 });
    const forth = await run(old, { [ben]: LA }, on(1, '20:00', LA), on(12, '12:00'));
    say(`T6 written by main, sent here: ${forth[ben].join(', ')}`);
    expect(back[maya]).toContain('day 3 18:30 b day 3');
    expect(forth[ben]).toEqual(['day 3 20:00 x day 3']);
  });

  it('7 the read of the zone fails once in the gate: what happens to a text of 9 AM', async () => {
    const pkg = await newPackage();
    await add(pkg, 'day 2', { day: 2 });
    const maya = await person('Maya Lopez', NY);
    const sale = await buy(maya, pkg);
    let failed = 0;
    const flaky = new Proxy(prisma, {
      get: (t, k) =>
        k === 'notificationPreferences' && failed === 0
          ? { findUnique: async () => { failed += 1; throw new Error('pool timeout'); } }
          : Reflect.get(t, k),
    });
    await tick(on(2, '09:00'), new DripDispatcherCron(flaky as never, registry, notifications));
    const row = await prisma.scheduledDrop.findFirstOrThrow({ where: { client_purchase_id: sale } });
    say(`T7 failed ${failed}: row ${row.status} at ${reads(row.fire_at!, NY)} New York`);
    const came = await run(pkg, { [maya]: NY }, on(2, '09:01'), on(4, '12:00'));
    say(`T7 it comes ${came[maya].join(', ')}`);
    expect(await chat(maya)).toEqual(['day 2']);
  });

  it('8 the same package bought again while the first one runs', async () => {
    const pkg = await newPackage();
    await add(pkg, 'a right away');
    await add(pkg, 'b day 5', { day: 5 });
    await add(pkg, 'c day 20', { day: 20 });
    const maya = await person('Maya Lopez', NY);
    await buy(maya, pkg, on(1, '10:00'));
    const second: Array<[Date, () => Promise<unknown>]> = [[on(8, '10:00'), () => buy(maya, pkg, on(8, '10:00'))]];
    const came = await run(pkg, { [maya]: NY }, on(1, '10:00'), on(40, '12:00'), { at: second });
    say(`T8 ${came[maya].join(', ')}`);
  });

  it('9 each new read that fails inside the purchase undoes it; the second try stands', async () => {
    const pkg = await newPackage();
    await add(pkg, 'a right away');
    await add(pkg, 'b day 2', { day: 2 });
    for (const [model, op] of [['purchaseFanout', 'findUnique'], ['notificationPreferences', 'findUnique'], ['coachProfile', 'findUnique'], ['user', 'findUnique']] as const) {
      const maya = await person('Maya Lopez', model === 'coachProfile' || model === 'user' ? null : NY);
      let hit = 0;
      const as = (tx: Prisma.TransactionClient) =>
        new Proxy(tx, {
          get: (t, k) => {
            const real = Reflect.get(t, k);
            if (k !== model) return real;
            return new Proxy(real as object, { get: (m, f) => (f === op && hit === 0 ? () => ((hit += 1), tx.$queryRawUnsafe('SELECT 1 / 0')) : Reflect.get(m, f)) });
          },
        });
      const first = await buy(maya, pkg, on(1, '10:00'), as).then(() => 'stands', (e) => `undone (${String(e.message).split('\n').pop()?.slice(0, 90)})`);
      const left = await prisma.clientPurchase.count({ where: { client_user_id: maya } });
      const sale = await buy(maya, pkg, on(1, '10:01'));
      say(`T9 ${model}: hit ${hit}, first ${first}, sales left ${left}, then ${(await state(sale)).join(', ')}, chat ${(await chat(maya)).length}`);
      expect([hit, left, await chat(maya)]).toEqual([1, 0, ['a right away']]);
    }
  });

  it('10 forty-five clients in three zones: each one message at 9 AM, one ring', async () => {
    const pkg = await newPackage();
    await add(pkg, 'good morning', { day: 2 });
    const zones: Record<string, string> = {};
    for (let i = 0; i < 45; i++) {
      const zone = [NY, CHI, LA][i % 3];
      const id = await person(`Client ${i}`, zone);
      zones[id] = zone;
      await buy(id, pkg, on(1, ['23:00', '03:00', '08:59'][i % 3], zone));
    }
    const t0 = Date.now();
    const came = await run(pkg, zones, on(1, '23:59', LA), on(4, '12:00'), { cron });
    say(`T10 45 clients, ${Date.now() - t0} ms`);
    expect(Object.values(came)).toEqual(Array(45).fill(['day 2 9:00 good morning']));
    for (const [id, zone] of Object.entries(zones)) expect(rings(id, zone)).toEqual(['day 2 9:00 message_received']);
  });
});
