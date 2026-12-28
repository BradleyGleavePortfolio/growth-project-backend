/**
 * PACKAGE-DAYS-BE: a package sends messages and check-ins on their day, at the coach's hour, on the client's clock,
 * once. Live on the replayed migration chain with the real services end to end, as the API runs them: coach Kim in New
 * York writes through PackageContentsService, a purchase is a row written here with the real fan-out on it (no
 * Stripe), "a tick" is one run of the real dispatcher at a moment we name, and a message goes through the real
 * MessagingService with the real block check, its emitter, NotificationsService and PushDeliveryService. Nothing is
 * sent to a phone. Everybody buys on a Monday that lies ahead, so no moment is behind the clock of the database.
 * Clients Maya, Ben and Ana are made up. "pin:" cases are green on main and must stay green; the others are red there.
 * PACKAGE-REPEATS-BE adds, at the end, how often a text goes out and until when, its change and its pause.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import type { Prisma, ScheduledDrop } from '@prisma/client';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { AuditService } from '../../src/audit/audit.service';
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
import { localDate } from '../../src/packages/drip-fire-at';
import { DripTriggerService } from '../../src/packages/drip-trigger.service';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { PartialRefundDecisionService } from '../../src/regimes/partial-refund-decision.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { grantAllEgress } from '../ai-egress/ai-egress.fakes';
import { FakeSafetyIntakeSource } from '../roman/fixtures/roman-personas';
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

  describe('PACKAGE-REPEATS-BE', () => {
    const push = new PackagePushService(prisma, packages, registry, notifications);
    const day = 'relative_to_purchase';
    const weekly = (...weekdays: number[]) => ({ weekdays, every_weeks: 1 });
    const daily = { offset_days: 0, at: '07:00', repeat: { every_days: 1 } };
    const text = async (pkg: string, words: string, cadence_payload: object, check = false) =>
      (
        await contents.attach(kim, kim, pkg, {
          ...{ asset_type: 'auto_message', asset_id: check ? 'check_in' : 'message' },
          ...{ display_caption: words, cadence_kind: day, cadence_payload },
        })
      ).id;
    const change = (pkg: string, piece: string, cadence_payload: object, by = contents) =>
      by.patch(kim, pkg, piece, { cadence_kind: day, cadence_payload });
    const rowsOf = (sale: string) =>
      prisma.scheduledDrop.findMany({
        where: { client_purchase_id: sale },
        orderBy: [{ content_id: 'asc' }, { push_seq: 'asc' }],
      });
    const planOf = (row: ScheduledDrop) =>
      (row.cadence_payload as { plan: { on: string; n?: number } }).plan;
    /** 'day 3 7:00 delivered', by the hour each row waits for or went out at. */
    const chain = async (sale: string) =>
      (await rowsOf(sale)).map((r) => `${reads(r.fire_at!)} ${r.status}`);
    /** The same database, but a transaction is not closed before `until` is over, or goes through `as`. */
    const through = (
      until: () => Promise<unknown>,
      as = (tx: Prisma.TransactionClient): Prisma.TransactionClient => tx,
    ) =>
      new Proxy(prisma, {
        get: (db, key) =>
          key !== '$transaction'
            ? Reflect.get(db, key)
            : (run: (tx: Prisma.TransactionClient) => Promise<unknown>) =>
                db.$transaction(
                  async (tx) => {
                    const answer = await run(as(tx));
                    await until();
                    return answer;
                  },
                  { timeout: 20_000 },
                ),
      });

    const sell = async (coach: string, words: string, cadence_payload: object) => {
      const data = { coach_id: coach, name: 'Week 1', amount_cents: 4900 };
      const { id: pkg } = await prisma.coachPackage.create({ data });
      const piece = await contents.attach(coach, coach, pkg, {
        ...{ asset_type: 'auto_message', asset_id: 'message', display_caption: words },
        ...{ cadence_kind: day, cadence_payload },
      });
      return { pkg, piece };
    };
    /** `many` clients under way, each with one row that waits for `at` of day `n`. */
    const underWay = async (
      coach: string,
      { pkg, piece }: Awaited<ReturnType<typeof sell>>,
      many: number,
      n: number,
      at: string,
    ) => {
      const ids = Array.from({ length: many }, () => randomUUID());
      await prisma.user.createMany({
        data: ids.map((id) => ({
          ...{ id, supabase_id: id, email: `days-${id}@example.com`, name: 'Client' },
          ...{ role: 'student' as const, coach_id: coach },
        })),
      });
      await prisma.clientPurchase.createMany({
        data: ids.map((id) => ({
          ...{ id, client_user_id: id, coach_user_id: coach, package_id: pkg },
          ...{ amount_cents: 4900, status: 'paid' as const, entitlement_active: true },
          ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
          created_at: on(1, '23:00'),
        })),
      });
      const plan = { day1: localDate(on(1, '23:00'), NY), on: localDate(on(n, at), NY) };
      await prisma.scheduledDrop.createMany({
        data: ids.map((id) => ({
          ...{ client_purchase_id: id, content_id: piece.id, asset_type: 'auto_message' },
          ...{ asset_id: 'message', cadence_kind: day, display_caption: piece.display_caption },
          cadence_payload: { ...(piece.cadence_payload as object), plan },
          fire_at: on(n, at),
        })),
      });
      return ids;
    };

    const say = (name: string, v: unknown) => process.stdout.write(`LO ${name}: ${JSON.stringify(v)}\n`);
    const sinceDay = async (who: string) =>
      (await messages(who)).map((m) => m.body);

    it('L1 an archived client whose one-time plan has no end: nothing is sent in the name of Kim', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Time to weigh in.', daily);
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      for (const n of [2, 3]) await tick(on(n, '07:00'));
      const before = (await chat(maya)).length;
      await prisma.user.update({ where: { id: maya }, data: { archived_at: on(3, '12:00') } });
      for (let n = 4; n <= 33; n += 1) await tick(on(n, '07:00'));
      say('L1', { before, after_the_archive: (await chat(maya)).length - before, rings: phones.rings.filter((r) => r.who === maya).length, chain: (await chain(sale)).slice(-2) });
      expect((await chat(maya)).length).toBe(before);
    });

    it('L2 gone from the coach, back, and with another coach', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Morning.', daily);
      const lee = await person('Lee', NY, null);
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      await tick(on(2, '07:00'));
      await prisma.user.update({ where: { id: maya }, data: { coach_id: null } });
      for (const n of [3, 4, 5]) await tick(on(n, '07:00'));
      const gone = (await chat(maya)).length;
      await prisma.user.update({ where: { id: maya }, data: { coach_id: lee } });
      for (const n of [6, 7]) await tick(on(n, '07:00'));
      const moved = (await chat(maya)).length;
      await prisma.user.update({ where: { id: maya }, data: { coach_id: kim } });
      for (const n of [8, 9]) await tick(on(n, '07:00'));
      say('L2', { gone, moved, back: (await chat(maya)).length, chain: await chain(sale), alerts: await kimHears() });
      expect([gone, moved, (await chat(maya)).length]).toEqual([1, 1, 3]);
    });

    it('L5 the name in the first and in a later one; no name, no brackets', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Hey {first name}, how did it go? Rest well, [client name].', daily);
      const maya = await person('Maya Lopez', NY);
      const none = await person('', NY);
      const [a, b] = [await buy(maya, pkg), await buy(none, pkg)];
      for (const n of [2, 3]) await tick(on(n, '07:00'));
      say('L5', [await sinceDay(maya), await sinceDay(none)]);
      expect([...(await sinceDay(maya)), ...(await sinceDay(none))].join(' ')).not.toMatch(/[{}[\]]/);
      expect([a, b]).toHaveLength(2);
    });

    it('L7 a payment in dispute, then won; a renewing plan whose week ran out, then paid', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Morning.', daily);
      const [maya, ben] = [await person('Maya Lopez', NY), await person('Ben Ito', NY)];
      const [a, b] = [await buy(maya, pkg), await buy(ben, pkg)];
      await tick(on(2, '07:00'));
      await prisma.clientPurchase.update({ where: { id: a }, data: { status: 'disputed' } });
      await prisma.clientPurchase.update({ where: { id: b }, data: { access_expires_at: on(2, '12:00') } });
      for (const n of [3, 4, 5]) await tick(on(n, '07:00'));
      const during = [(await chat(maya)).length, (await chat(ben)).length];
      await prisma.clientPurchase.update({ where: { id: a }, data: { status: 'paid' } });
      await prisma.clientPurchase.update({ where: { id: b }, data: { access_expires_at: on(12, '12:00') } });
      for (const t of [on(5, '12:00'), on(5, '12:01'), on(6, '07:00'), on(7, '07:00')]) await tick(t);
      say('L7', { during, after: [(await chat(maya)).length, (await chat(ben)).length], a: await chain(a), b: await chain(b) });
      expect([during, (await chat(maya)).length, (await chat(ben)).length]).toEqual([[1, 1], 3, 3]);
    });

    it('L8 three weeks of Kim with 45 clients, four texts, on a table with 60,000 older rows', async () => {
      const pkg = await newPackage();
      const pieces = [
        await text(pkg, 'Morning.', daily),
        await text(pkg, 'Weigh in.', { offset_days: 0, at: '07:00', repeat: weekly(1, 4) }),
        await text(pkg, 'How was the week?', { offset_days: 6, at: '05:00', repeat: { every_days: 7 }, ends: { times: 2 } }, true),
        await text(pkg, 'Evening.', { offset_days: 0, at: '21:00', repeat: { every_days: 2 }, ends: { offset_days: 9 } }),
      ];
      const zones = [NY, LA, 'America/Chicago', 'America/Denver', 'Pacific/Honolulu'];
      const clients: string[] = [];
      const sales: string[] = [];
      for (let i = 0; i < 45; i += 1) clients.push(await person(`Client ${i}`, zones[i % 5]));
      for (const who of clients) sales.push(await buy(who, pkg));
      // A year and a half of rows of the first text that went out, for 110 other purchases of Kim.
      const old = await sell(kim, 'Old.', daily);
      const past = await underWay(kim, old, 110, 2, '07:00');
      await prisma.$executeRawUnsafe(`UPDATE "ScheduledDrop" SET status = 'canceled' WHERE content_id = '${old.piece.id}'`);
      await prisma.$executeRawUnsafe(`
        INSERT INTO "ScheduledDrop" (id, client_purchase_id, content_id, asset_type, asset_id, cadence_kind, cadence_payload, display_caption, fire_at, status, push_seq, updated_at)
        SELECT gen_random_uuid(), p.id, '${pieces[0]}', 'auto_message', 'message', 'relative_to_purchase', '{"offset_days":0}', 'x', now() - (g || ' days')::interval, 'delivered', g, now()
        FROM "ClientPurchase" p, generate_series(1, 545) g WHERE p.package_id = '${old.pkg}'`);
      await prisma.$executeRawUnsafe('ANALYZE "ScheduledDrop"');
      const total = await prisma.scheduledDrop.count();
      const moments = new Set<number>();
      const slow: Array<[string, number, number]> = [];
      let paused = false;
      for (let i = 0; i < 400; i += 1) {
        const next = await prisma.scheduledDrop.findFirst({
          where: { client_purchase_id: { in: sales }, status: 'pending', fire_at: { lte: on(21, '23:59') } },
          orderBy: { fire_at: 'asc' },
          select: { fire_at: true },
        });
        if (!next) break;
        const at = new Date(Math.max(next.fire_at!.getTime(), ...moments, 0));
        moments.add(at.getTime());
        if (!paused && at > on(12, '12:00')) {
          paused = true;
          await change(pkg, pieces[0], { ...daily, paused: true });
        }
        const due = await prisma.scheduledDrop.count({ where: { client_purchase_id: { in: sales }, status: 'pending', fire_at: { lte: at } } });
        const t0 = Date.now();
        await tick(at, cron, other);
        slow.push([reads(at), due, Date.now() - t0]);
      }
      const count: Record<string, Set<number>> = {};
      for (const who of clients) {
        const per: Record<string, number> = {};
        for (const m of await messages(who)) per[m.body!] = (per[m.body!] ?? 0) + 1;
        for (const [k, v] of Object.entries(per)) (count[k] ??= new Set()).add(v);
      }
      slow.sort((a, b) => b[2] - a[2]);
      say('L8', { total, count: Object.fromEntries(Object.entries(count).map(([k, v]) => [k, [...v]])), slowest: slow.slice(0, 4), ticks: slow.length });
      const waitingNow = await prisma.scheduledDrop.groupBy({ by: ['content_id', 'client_purchase_id'], where: { client_purchase_id: { in: sales }, status: 'pending' }, _count: true });
      expect(waitingNow.every((g) => g._count === 1)).toBe(true);
      const plan = await prisma.$queryRawUnsafe<Array<Record<string, string>>>(`EXPLAIN SELECT d.id FROM "ScheduledDrop" d WHERE d.content_id = '${pieces[0]}' AND d.status IN ('pending','dispatching') AND d.client_purchase_id IN (SELECT id FROM "ClientPurchase" WHERE client_user_id = '${clients[0]}' AND created_at > now())`);
      say('L8 plan', plan.map((r) => Object.values(r)[0]));
      expect(past).toHaveLength(110);
    }, 400_000);

    it('L10 what Kim can read: the settings, and to how many', async () => {
      const pkg = await newPackage();
      const piece = await text(pkg, 'Morning.', { ...daily, ends: { times: 5 } });
      const maya = await person('Maya Lopez', NY);
      await buy(maya, pkg);
      await buy(await person('Ben Ito', NY), pkg);
      const { cadence_payload } = (await prisma.coachPackageContent.findUnique({ where: { id: piece } }))!;
      say('L10', { cadence_payload, preview: await push.previewPush(kim, pkg, piece, { audience: 'all', mode: 'push_existing' }) });
    });
  });
});
