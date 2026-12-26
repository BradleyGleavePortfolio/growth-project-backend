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

(DB_URL ? describe : describe.skip)('PACKAGE-DAYS-BE: on its day, at its hour, live', () => {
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

  /* LS round 2 of #1430: inside the purchase, and the money back between the two looks. */
  const say = (line: string) => process.stdout.write(`LS2| ${line}\n`);
  const phoneOfKim = async (timezone: string | null) => {
    await prisma.notificationPreferences.deleteMany({ where: { user_id: kim } });
    if (timezone)
      await prisma.notificationPreferences.create({
        data: { user_id: kim, timezone, timezone_updated_at: new Date() },
      });
  };
  const giveZone = (user_id: string, timezone: string) =>
    prisma.notificationPreferences.create({
      data: { user_id, timezone, timezone_updated_at: new Date() },
    });
  /** The reads of the zone inside the purchase, counted; the one at `fail` is a real database error. */
  const watch = (fail = -1) => {
    const read: string[] = [];
    const as = (tx: Prisma.TransactionClient) =>
      new Proxy(tx, {
        get: (t, k) => {
          const real = Reflect.get(t, k);
          if (!['notificationPreferences', 'coachProfile', 'user'].includes(String(k))) return real;
          return new Proxy(real, {
            get: (m, f) => {
              const call = Reflect.get(m, f);
              if (f !== 'findUnique') return call;
              return (args: never) => {
                read.push(String(k));
                if (read.length - 1 === fail) return t.$queryRawUnsafe('SELECT 1 / 0');
                return Reflect.apply(call, m, [args]);
              };
            },
          });
        },
      });
    return { read, as };
  };
  const sales = (who: string) => prisma.clientPurchase.count({ where: { client_user_id: who } });

  it.each([
    ['Kim gave none at all', null, 1],
    ['Kim gave none at all, 20 texts', null, 20],
    ['the phone of Kim is in New York', NY, 1],
  ])('LS2 C: reads of a zone inside the purchase: %s', async (what, zone, texts) => {
    await phoneOfKim(zone);
    const pkg = await newPackage();
    for (let i = 0; i < texts; i++) await add(pkg, `Text ${i}.`, { day: 2 + i });
    const counts: string[] = [];
    for (const own of [LA, null]) {
      const { read, as } = watch();
      const maya = await person('Maya Lopez', own);
      const from = Date.now();
      const sale = await buy(maya, pkg, on(1, '23:00'), as);
      counts.push(`client zone ${own}: ${read.length} (${read.join(' ')}) in ${Date.now() - from} ms`);
      expect(await prisma.scheduledDrop.count({ where: { client_purchase_id: sale } })).toBe(texts);
    }
    say(`C ${what}: ${counts.join('; ')}`);
    await phoneOfKim(NY);
  });

  it('LS2 C: each of those reads fails in the database once: the sale is undone whole, the second try stands, once', async () => {
    await phoneOfKim(null);
    const pkg = await newPackage();
    await add(pkg, 'Right away.');
    await add(pkg, 'Day two.', { day: 2 });
    const out: string[] = [];
    for (let nth = 0; nth < 12; nth++) {
      const { read, as } = watch(nth);
      const maya = await person('Maya Lopez', null);
      const failed = await buy(maya, pkg, on(1, '23:00'), as).then(
        () => false,
        () => true,
      );
      if (read.length <= nth) {
        out.push(`${nth}: no such read, sale ${failed ? 'undone' : 'stands'}`);
        break;
      }
      const left = await sales(maya);
      const sale = await buy(maya, pkg);
      const came = await until(sale, maya, on(9, '12:00'), LA);
      out.push(`${nth} ${read[nth]}: undone ${failed}, sales left ${left}, then ${came.join()}`);
      expect([failed, left, await chat(maya)]).toEqual([true, 0, ['Right away.', 'Day two.']]);
    }
    out.forEach((line) => say(`C fails ${line}`));
    await phoneOfKim(NY);
  });

  it('LS2 C: somebody else holds the rows of Kim and of Maya, not saved yet: the purchase does not wait', async () => {
    const pkg = await newPackage();
    await add(pkg, 'Day two.', { day: 2 });
    const maya = await person('Maya Lopez', null);
    await prisma.notificationPreferences.create({ data: { user_id: maya } });
    await prisma.coachProfile.upsert({
      where: { user_id: kim },
      create: { user_id: kim, invite_code: `days-${kim}` },
      update: { timezone: null },
    });
    const holder = new PrismaService({ datasources: { db: { url: DB_URL } } });
    let free = () => undefined as void;
    const wait = new Promise<void>((resolve) => (free = resolve));
    let held = () => undefined as void;
    const ready = new Promise<void>((resolve) => (held = resolve));
    const hold = holder.$transaction(
      async (tx) => {
        await tx.notificationPreferences.update({ where: { user_id: kim }, data: { timezone: LA } });
        await tx.notificationPreferences.update({ where: { user_id: maya }, data: { timezone: LA } });
        await tx.coachProfile.update({ where: { user_id: kim }, data: { timezone: LA } });
        await tx.user.update({ where: { id: kim }, data: { name: 'Kim' } });
        held();
        await wait;
      },
      { timeout: 30_000 },
    );
    await ready;
    const from = Date.now();
    const timer = setTimeout(free, 8_000);
    const sale = await buy(maya, pkg);
    const took = Date.now() - from;
    clearTimeout(timer);
    free();
    await hold;
    await holder.$disconnect();
    say(`C rows held by another save: the purchase took ${took} ms`);
    expect(took).toBeLessThan(4_000);
    expect(await prisma.scheduledDrop.count({ where: { client_purchase_id: sale } })).toBe(1);
    await prisma.coachProfile.update({ where: { user_id: kim }, data: { timezone: null } });
    await phoneOfKim(NY);
  });

  it('LS2 C: no zone at the purchase, held at the early look, the money back, then the zone: nothing comes', async () => {
    await phoneOfKim(NY);
    const pkg = await newPackage();
    await add(pkg, 'Day two.', { day: 2, at: '05:00' });
    await add(pkg, 'Day three.', { day: 3, at: '18:30' });
    const maya = await person('Maya Lopez', null);
    const ben = await person('Ben Ito', null);
    const [sale, other2] = [await buy(maya, pkg), await buy(ben, pkg)];
    await giveZone(maya, LA);
    await giveZone(ben, LA);
    const look = on(2, '05:00');
    await Promise.all([cron, other].map((c) => c.runOnce(look)));
    await settled();
    const rows = await prisma.scheduledDrop.findMany({
      where: { client_purchase_id: { in: [sale, other2] }, display_caption: 'Day two.' },
    });
    expect(rows.map((r) => [r.status, r.attempt_count, reads(r.fire_at!, LA)])).toEqual(
      Array(2).fill(['pending', 0, 'day 2 5:00']),
    );
    await refund(sale);
    expect(await until(sale, maya, on(9, '12:00'), LA)).toEqual([]);
    expect(await until(other2, ben, on(9, '12:00'), LA)).toEqual(['day 2 5:00 Day two.', 'day 3 18:30 Day three.']);
    expect([await chat(maya), await state(sale)]).toEqual([[], ['Day three.: canceled', 'Day two.: canceled']]);
    expect(phones.rings.filter((r) => r.who === maya)).toEqual([]);
  });
});
