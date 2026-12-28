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

(DB_URL ? describe : describe.skip)('LS seat, 1479, live', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=9') } },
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

  const say = (...all: unknown[]) =>
    process.stdout.write(
      `LS ${all.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ')}\n`,
    );
  jest.setTimeout(240_000);

  it('LS L2: bought twice, the second one is refunded: does the first one, live and paid, go on', async () => {
    const pkg = await newPackage();
    await text(pkg, 'Morning.', daily);
    const maya = await person('Maya Lopez', NY);
    const first = await buy(maya, pkg);
    await tick(on(2, '07:00'));
    const second = await buy(maya, pkg, on(2, '12:00'));
    await tick(on(3, '07:00'));
    await refund(second);
    for (const n of [4, 5, 6, 7]) await tick(on(n, '07:00'));
    say('L2', await chain(first), await chain(second), (await chat(maya)).length);
    expect((await chat(maya)).length).toBe(6);
  });

  it('LS L4: everything at once on 24 clients: no transaction is lost, one waits, nothing after a refund', async () => {
    const { pkg, piece } = await sell(kim, 'Morning.', daily);
    const ids = await underWay(kim, { pkg, piece }, 24, 2, '07:00');
    const decisions = new PartialRefundDecisionService(prisma, fanout);
    const refunds = await Promise.all(
      ids.slice(8, 12).map(async (id) => {
        const stripe_refund_id = `re_${randomUUID()}`;
        await prisma.partialRefundDecision.create({
          data: { client_purchase_id: id, stripe_refund_id },
        });
        return stripe_refund_id;
      }),
    );
    const wrong: string[] = [];
    const safe = (what: string, p: Promise<unknown>) =>
      p.catch(
        (e: Error) => void wrong.push(`${what}: ${e.message.replace(/\s+/g, ' ').slice(-160)}`),
      );
    const lines: string[] = [];
    const real = process.stdout.write.bind(process.stdout);
    const out = jest.spyOn(process.stdout, 'write').mockImplementation((chunk: never) => {
      if (/not taken/.test(String(chunk))) lines.push(String(chunk));
      return real(chunk);
    });
    const err = jest.spyOn(process.stderr, 'write').mockImplementation((chunk: never) => {
      if (/not taken/.test(String(chunk))) lines.push(String(chunk));
      return true;
    });
    for (let n = 2; n <= 7; n += 1) {
      const at = n % 2 ? '06:30' : '07:00';
      await Promise.all([
        safe('tick', tick(on(n, '07:00'), cron, other)),
        safe('tick', tick(on(n, '07:01'), other, cron)),
        safe('change', change(pkg, piece.id, { ...daily, at })),
        safe('change', change(pkg, piece.id, { ...daily, at: '08:00' })),
        ...ids.slice(n * 2 - 4, n * 2 - 2).map((id) => safe('refund', refund(id))),
        ...(n < 6
          ? [safe('rest off', decisions.decide(kim, refunds[n - 2], 'unassign_drops'))]
          : []),
        safe(
          'press',
          push.pushContentToExistingBuyers(kim, pkg, piece.id, {
            ...{
              audience: 'active' as const,
              mode: 'push_existing' as const,
              fireAt: new Date(),
              notify: true,
            },
          }),
        ),
      ]);
    }
    out.mockRestore();
    err.mockRestore();
    await tick(on(8, '06:00'));
    await tick(on(8, '06:01'));
    const waits = await Promise.all(
      ids.map((id) =>
        prisma.scheduledDrop.count({
          where: { client_purchase_id: id, status: { in: ['pending', 'dispatching'] } },
        }),
      ),
    );
    const days = await Promise.all(
      ids.map(async (id) => {
        const on_ = (await rowsOf(id))
          .filter((r) => r.status === 'delivered')
          .map((r) => planOf(r).on);
        return new Set(on_).size === on_.length;
      }),
    );
    say(
      'L4 errors',
      wrong,
      'not taken',
      lines.length,
      'waiting',
      waits,
      'no day twice',
      days.every(Boolean),
    );
    const said = async () =>
      Promise.all(ids.slice(0, 12).map(async (id) => (await chat(id)).length));
    const left = await prisma.scheduledDrop.findMany({
      where: {
        client_purchase_id: { in: ids.slice(0, 12) },
        status: { in: ['pending', 'dispatching'] },
      },
    });
    say(
      'L4 left',
      left.map((r) => [
        ids.indexOf(r.client_purchase_id),
        r.push_seq,
        r.status,
        r.fire_at,
        r.cadence_payload,
        r.failure_reason,
      ]),
    );
    const before = await said();
    for (let n = 8; n <= 12; n += 1) await tick(on(n, '12:00'));
    say('L4 said', before, await said());
    say(
      'L4 ends',
      (await prisma.scheduledDrop.findMany({ where: { id: { in: left.map((r) => r.id) } } })).map(
        (r) => [r.status, r.failure_reason],
      ),
    );
    expect(await said()).toEqual(before);
    expect(waits.slice(12)).toEqual(Array(12).fill(1));
    expect(days.every(Boolean)).toBe(true);
  });

  it('LS L7: bought again before the first one is over: what comes until the first day of the new one', async () => {
    const pkg = await newPackage();
    await text(
      pkg,
      'How was the week?',
      { offset_days: 14, at: '07:00', repeat: { every_days: 7 } },
      true,
    );
    const maya = await person('Maya Lopez', NY);
    const first = await buy(maya, pkg);
    for (let n = 2; n <= 29; n += 1) await tick(on(n, '07:00'));
    const second = await buy(maya, pkg, on(29, '12:00'));
    for (let n = 30; n <= 31; n += 1) await tick(on(n, '07:00'));
    for (let n = 1; n <= 20; n += 1)
      await tick(new Date(on(31, '07:00').getTime() + n * 86_400_000));
    say('L7', await chain(first), await chain(second), (await chat(maya)).length);
  });

  it('LS L8: the press and the refund in one second, 30 times', async () => {
    const { pkg, piece } = await sell(kim, 'Morning.', daily);
    const ids = await underWay(kim, { pkg, piece }, 30, 2, '07:00');
    await prisma.scheduledDrop.deleteMany({ where: { content_id: piece.id } });
    await tick(on(2, '12:00'));
    for (const id of ids)
      await Promise.all([
        refund(id),
        push.pushContentToExistingBuyers(kim, pkg, piece.id, {
          ...{
            audience: 'cohort' as const,
            cohortPurchaseIds: [id],
            mode: 'push_existing' as const,
          },
          ...{ fireAt: new Date(), notify: true },
        }),
      ]);
    const where = { content_id: piece.id };
    const left = await prisma.scheduledDrop.count({ where: { ...where, status: 'pending' } });
    for (let n = 3; n <= 6; n += 1) await tick(on(n, '12:00'));
    const states = await prisma.scheduledDrop.groupBy({
      by: ['status', 'failure_reason'],
      where,
      _count: true,
    });
    const said = await Promise.all(ids.map(async (id) => (await chat(id)).length));
    say(
      'L8 left',
      left,
      states,
      'said',
      said.reduce((a, b) => a + b, 0),
    );
    expect(said.reduce((a, b) => a + b, 0)).toBe(0);
  });
});
