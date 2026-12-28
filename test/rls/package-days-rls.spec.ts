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

  // ACCEPTANCE: printed on main and here before it compares. What main refuses is written down, and the walk goes on.
  it('the walk: Maya buys on Monday at 23:00 in New York', async () => {
    const own = { coach_id: kim, name: 'Strength base', is_template: true };
    const program = await prisma.workoutProgram.create({
      data: { ...own, owner_user_id: kim, weeks: 1, days_per_week: 1 },
    });
    await prisma.workoutPlan.create({
      data: { ...own, type: 'strength', program_id: program.id, week_index: 0, day_index: 0 },
    });
    const meals = await prisma.dailyMealPlan.create({ data: { coach_id: kim, name: 'Meals' } });
    const pkg = await newPackage();
    const table: string[] = [];
    const piece = (asset_type: string, asset_id: string, title: string, offset_days?: number) =>
      prisma.coachPackageContent.create({
        data: {
          ...{ package_id: pkg, asset_type, asset_id, display_title: title },
          cadence_kind: offset_days ? 'relative_to_purchase' : 'immediate',
          cadence_payload: offset_days ? { offset_days } : {},
        },
      });
    const text = async (words: string, when: Text) =>
      add(pkg, words, when).catch(() => {
        table.push(`Kim cannot pick ${when.at} for Day ${when.day}`);
        return add(pkg, words, { ...when, at: undefined });
      });
    await piece('workout_program', program.id, 'the program');
    await text('Hi {first name}, good to have you here.', { day: 1 });
    await piece('meal_plan', meals.id, 'the day plan', 1);
    const sore = 'Hey {client name}. Today you might feel pretty sore, if so, let me know.';
    await text(sore, { day: 3, at: '18:30' });
    await text('How was week one?', { day: 7, at: '05:00', check: true });
    const later = await text('Old words.', { day: 12 });
    await text('Never.', { day: 14 });

    const maya = await person('Maya Lopez', NY);
    const sale = await buy(maya, pkg);
    let [said, rang] = [0, 0];
    const given = new Set<string>();
    const look = async (at: Date) => {
      const news = (await messages(maya)).slice(said);
      said += news.length;
      const rings = phones.rings.filter((r) => r.who === maya).slice(rang);
      rang += rings.length;
      const things = await prisma.scheduledDrop.findMany({
        where: { client_purchase_id: sale, materialised_ref: { not: null } },
      });
      const fresh = things.filter((d) => d.asset_type !== 'auto_message' && !given.has(d.id));
      fresh.forEach((d) => given.add(d.id));
      const inbox = await prisma.notification.count({ where: { user_id: maya, channel: 'inapp' } });
      const cells = [
        reads(at),
        [
          ...fresh.map((d) => d.display_title),
          ...news.map((m) => `"${m.body}"${m.card ? ` with a ${m.card.card_type} card` : ''}`),
        ].join(', ') || 'nothing',
        `rings: ${rings.map((r) => reads(r.at)).join(', ') || 'none'}`,
        `inbox: ${inbox}`,
      ];
      table.push(cells.join(' | '));
    };
    const walk = async (end: Date) => {
      let now = on(1, '23:00');
      for (let i = 0; i < 20; i++) {
        const next = await prisma.scheduledDrop.findFirst({
          where: { client_purchase_id: sale, status: 'pending', fire_at: { lte: end } },
          orderBy: { fire_at: 'asc' },
        });
        if (!next) return;
        now = new Date(Math.max(next.fire_at!.getTime(), now.getTime()));
        await tick(now);
        await look(now);
      }
    };
    await walk(on(10, '23:59'));
    await contents.patch(kim, pkg, later, { display_caption: 'New words, {first name}.' });
    table.push('Kim changes the words of Day 12');
    await walk(on(13, '12:00'));
    await refund(sale);
    table.push('Maya gets the money back');
    await walk(on(20, '12:00'));
    await tick(on(14, '23:00'));
    await look(on(14, '23:00'));
    process.stdout.write(table.map((line) => `WALK ${line}\n`).join(''));

    const hey = 'Hey Maya. Today you might feel pretty sore, if so, let me know.';
    expect(table).toEqual([
      'day 1 23:00 | the program, "Hi Maya, good to have you here." | rings: day 2 8:00, day 2 8:00 | inbox: 2',
      'day 2 0:00 | the day plan | rings: day 2 8:00 | inbox: 3',
      `day 3 18:30 | "${hey}" | rings: day 3 18:30 | inbox: 4`,
      'day 7 5:00 | "How was week one?" with a check_in card | rings: day 7 8:00 | inbox: 5',
      'Kim changes the words of Day 12',
      'day 12 9:00 | "New words, Maya." | rings: day 12 9:00 | inbox: 6',
      'Maya gets the money back',
      'day 14 23:00 | nothing | rings: none | inbox: 6',
    ]);
  });

  it('1, 2: Ben buys the same in Los Angeles: the same day and hour there', async () => {
    const pkg = await newPackage();
    await add(pkg, 'Day three.', { day: 3, at: '18:30' });
    const ben = await person('Ben Ito', LA);
    const sale = await buy(ben, pkg, on(1, '23:00', LA));
    expect(await until(sale, ben, on(9, '12:00'), LA)).toEqual(['day 3 18:30 Day three.']);
  });

  it('2, 3: Maya joins, and the phone gives its zone an hour later: each text at its hour in New York', async () => {
    const pkg = await newPackage();
    await add(pkg, 'Day two.', { day: 2, at: '05:00' });
    await add(pkg, 'Day three.', { day: 3, at: '18:30' });
    // The profile of Kim has no zone, as after a sign-up; the phone of Kim has given one.
    const maya = await person('Maya Lopez', null);
    const sale = await buy(maya, pkg, on(1, '12:00'));
    await tick(on(1, '23:00'));
    await prisma.notificationPreferences.create({
      data: { user_id: maya, timezone: NY, timezone_updated_at: new Date() },
    });
    const came = await until(sale, maya, on(9, '12:00'));
    expect(came).toEqual(['day 2 5:00 Day two.', 'day 3 18:30 Day three.']);
  });

  it('5, 6, 24: Maya blocks Kim: the purchase stands, nothing comes, Kim is told nothing', async () => {
    const pkg = await newPackage();
    await add(pkg, 'a right away');
    await add(pkg, 'b day two', { day: 2 });
    const maya = await person('Maya Lopez', NY);
    await prisma.userBlock.create({ data: { blocker_id: maya, blocked_id: kim } });
    const before = await kimHears();
    const sale = await buy(maya, pkg);
    await tick(on(1, '23:01'));
    await until(sale, maya, on(9, '12:00'));
    expect([await chat(maya), await state(sale), (await kimHears()) - before]).toEqual([
      [],
      ['a right away: skipped', 'b day two: skipped'],
      0,
    ]);
  });

  it('23, attack e: Kim blocks Maya, Ana leaves and comes back, Ben moves to another coach', async () => {
    const pkg = await newPackage();
    await add(pkg, 'a', { day: 2 });
    await add(pkg, 'b', { day: 4 });
    const lee = await person('Lee', NY, null);
    const [maya, ana, ben] = [
      await person('Maya Lopez', NY),
      await person('Ana Ruiz', NY),
      await person('Ben Ito', NY),
    ];
    const sales = [await buy(maya, pkg), await buy(ana, pkg), await buy(ben, pkg)];
    const before = await kimHears();
    const belongs = (id: string, coach_id: string | null) =>
      prisma.user.update({ where: { id }, data: { coach_id } });
    await prisma.userBlock.create({ data: { blocker_id: kim, blocked_id: maya } });
    await belongs(ana, null);
    await belongs(ben, lee);
    await tick(on(2, '09:00'));
    await belongs(ana, kim);
    await tick(on(4, '09:00'));
    expect([await chat(maya), await chat(ana), await chat(ben)]).toEqual([[], ['b'], []]);
    expect(await Promise.all(sales.map(state))).toEqual([
      ['a: skipped', 'b: skipped'],
      ['a: skipped', 'b: delivered'],
      ['a: skipped', 'b: skipped'],
    ]);
    expect((await kimHears()) - before).toBe(0);
  });

  describe('attack a: one message, one ring', () => {
    const planned = async () => {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const row = () =>
        prisma.scheduledDrop.findFirstOrThrow({ where: { client_purchase_id: sale } });
      return { maya, row };
    };
    const once = async (maya: string, row: () => Promise<ScheduledDrop>) =>
      expect([
        await chat(maya),
        phones.rings.filter((r) => r.who === maya).length,
        (await row()).status,
      ]).toEqual([['Day two.'], 1, 'delivered']);

    it('two dispatchers on one row, before and after a flight west', async () => {
      const { maya, row } = await planned();
      await prisma.notificationPreferences.update({
        where: { user_id: maya },
        data: { timezone: 'Pacific/Honolulu' },
      });
      await tick(on(2, '09:00'), cron, other);
      expect([await chat(maya), (await row()).status, (await row()).attempt_count]).toEqual([
        [],
        'pending',
        0,
      ]);
      expect((await row()).fire_at).toEqual(on(2, '09:00', 'Pacific/Honolulu'));
      await tick(on(2, '09:00', 'Pacific/Honolulu'), cron, other);
      await once(maya, row);
    });

    it.each([
      ['after the take', false],
      ['after the send, before the row is settled', true],
    ])('a dispatcher dies %s', async (_when, sent) => {
      const { maya, row } = await planned();
      if (sent) await tick(on(2, '09:00'));
      const { id } = await row();
      await prisma.scheduledDrop.update({
        where: { id },
        data: { status: 'dispatching', locked_at: on(2, '09:00'), materialised_ref: null },
      });
      await tick(on(2, '09:06'), cron, other);
      await once(maya, row);
    });
  });

  it('attack b, c: locked for 20 days, then paid: no old text, no welcome added since, the later days go on', async () => {
    const pkg = await newPackage();
    await add(pkg, 'a day 3', { day: 3 });
    await add(pkg, 'b day 30', { day: 30 });
    const maya = await person('Maya Lopez', NY);
    const sale = await buy(maya, pkg);
    const locked = { purchase_id: sale, status: 'active', locked_out_at: on(2, '09:00') };
    await prisma.dunningState.create({ data: locked as never });
    await tick(on(3, '09:00'));
    expect(await state(sale)).toEqual(['a day 3: pending', 'b day 30: pending']);
    await add(pkg, 'c welcome', { day: 1 });
    await add(pkg, 'd right away');
    await prisma.dunningState.delete({ where: { purchase_id: sale } });
    await entitled(sale, maya, on(22, '12:00'));
    await tick(on(22, '12:01'));
    expect([await chat(maya), await state(sale)]).toEqual([
      [],
      ['a day 3: skipped', 'b day 30: pending'],
    ]);
    await tick(on(30, '09:00'));
    expect(await chat(maya)).toEqual(['b day 30']);
  });

  const worker = stub<{ dispatch(row: ScheduledDrop, now: Date): Promise<string> }>(cron);
  type Held = { pkg: string; piece: string; sale: string };
  it.each<[string, (h: Held) => Promise<unknown>, string[], string]>([
    [
      'Kim changes the words',
      ({ pkg, piece }) => contents.patch(kim, pkg, piece, { display_caption: 'New.' }),
      ['New.'],
      'delivered',
    ],
    ['Kim removes it', ({ pkg, piece }) => contents.softDelete(kim, pkg, piece), [], 'canceled'],
    ['pin: Maya gets the money back', ({ sale }) => refund(sale), [], 'canceled'],
    [
      'pin: Kim takes the waiting pieces off, a row already taken goes out as before',
      ({ sale }) => fanout.cancelPendingForPurchase(sale, 'partial_refund_decision'),
      ['Old.'],
      'delivered',
    ],
  ])(
    'attack d, in the second the dispatcher holds the row: %s',
    async (_what, change, said, end) => {
      const pkg = await newPackage();
      const piece = await add(pkg, 'Old.', { day: 2 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const { id } = await prisma.scheduledDrop.findFirstOrThrow({
        where: { client_purchase_id: sale },
      });
      const taken = await prisma.scheduledDrop.update({
        where: { id },
        data: { status: 'dispatching', locked_at: on(2, '09:00'), fire_at: on(2, '09:00') },
      });
      await change({ pkg, piece, sale });
      await worker.dispatch(taken, on(2, '09:00'));
      const row = await prisma.scheduledDrop.findUniqueOrThrow({ where: { id } });
      expect([await chat(maya), row.status]).toEqual([said, end]);
    },
  );

  it('10d: Maya has checked in on Day 7: the check-in does not come; Ana, who has not, gets it', async () => {
    const pkg = await newPackage();
    await add(pkg, 'How was week one?', { day: 7, at: '20:30', check: true });
    const [maya, ana] = [await person('Maya Lopez', NY), await person('Ana Ruiz', NY)];
    const sales = [await buy(maya, pkg), await buy(ana, pkg)];
    const date = new Date((MONDAY + 6) * 86_400_000);
    await prisma.checkIn.create({ data: { user_id: maya, coach_id: kim, date, soreness: 0 } });
    await tick(on(7, '20:30'));
    expect([await chat(maya), await chat(ana)]).toEqual([[], ['How was week one?']]);
    expect(await state(sales[0])).toEqual(['How was week one?: skipped']);
  });

  it('20: a package bought a second time does not welcome twice', async () => {
    const pkg = await newPackage();
    await add(pkg, 'a right away');
    await add(pkg, 'b day 1', { day: 1 });
    const maya = await person('Maya Lopez', NY);
    await buy(maya, pkg);
    await tick(on(1, '23:01'));
    const second = await buy(maya, pkg, on(8, '12:00'));
    await tick(on(8, '12:01'));
    expect([await chat(maya), await state(second)]).toEqual([['a right away', 'b day 1'], []]);
  });

  describe('attack j: the zone inside the purchase', () => {
    const sales = (who: string) => prisma.clientPurchase.count({ where: { client_user_id: who } });

    it('a database error in that read undoes the purchase, like every read of it; the second try stands', async () => {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2 });
      const maya = await person('Maya Lopez', NY);
      let read = 0;
      const as = (tx: Prisma.TransactionClient) => {
        const findUnique = () => ((read += 1), tx.$queryRawUnsafe('SELECT 1 / 0'));
        const prefs = { findUnique };
        return new Proxy(tx, {
          get: (t, k) => (k === 'notificationPreferences' ? prefs : Reflect.get(t, k)),
        });
      };
      await expect(buy(maya, pkg, on(1, '23:00'), as)).rejects.toThrow();
      // The read of the client's zone, then of the coach's, on a transaction that is already lost.
      expect([read, await sales(maya)]).toEqual([2, 0]);
      const sale = await buy(maya, pkg);
      expect(await until(sale, maya, on(9, '12:00'))).toEqual(['day 2 9:00 Day two.']);
    });

    it.each([
      ['no zone of its own', null],
      ['a zone that does not exist', 'Mars/Base'],
    ])('%s: it stands, on the clock of the coach', async (_what, zone) => {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2 });
      const maya = await person('Maya Lopez', zone);
      await prisma.coachProfile.upsert({
        where: { user_id: kim },
        create: { user_id: kim, timezone: NY, invite_code: `days-${kim}` },
        update: { timezone: NY },
      });
      const sale = await buy(maya, pkg);
      expect(await until(sale, maya, on(9, '12:00'))).toEqual(['day 2 9:00 Day two.']);
    });
  });

  // CHECKIN-ASKS-BE: Kim decides what a check-in asks. The card is read back from the chat's own table.
  describe('CHECKIN-ASKS-BE', () => {
    const HARDEST = 'What was the hardest part of the lighthouse week?';
    const ID = expect.stringMatching(/^[A-Za-z0-9]{8}$/);
    const picked = (over: object = {}) => ({
      ...{ ask: ['energy'], own: [{ kind: 'words', text: HARDEST }] },
      ...over,
    });
    const card = (own: object[], ask = ['energy']) => ({
      ...{ title: 'Check-in', note: null, ask },
      own: own.map((question) => ({ id: ID, kind: 'words', ...question })),
    });
    const asks = async (pkg: string, cadence_kind: string, time: object, check_in = picked()) =>
      (
        await contents.attach(kim, kim, pkg, {
          ...{ asset_type: 'auto_message', asset_id: 'check_in' },
          ...{ display_caption: 'How was the week?', cadence_kind },
          cadence_payload: { ...time, check_in },
        })
      ).id;
    /** What the check-ins in the chat of `who` ask. */
    const cards = async (who: string) =>
      (await messages(who)).map(
        (m) => m.card && [m.card.card_type, m.card.ref_id, m.card.snapshot],
      );
    const day = 'relative_to_purchase';

    type Way = (pkg: string, maya: string) => Promise<string>;
    const ways: Array<[string, Way]> = [
      [
        'right away',
        async (pkg, maya) => {
          const piece = await asks(pkg, 'immediate', {});
          await buy(maya, pkg);
          await tick(new Date());
          return piece;
        },
      ],
      [
        'on its day',
        async (pkg, maya) => {
          const piece = await asks(pkg, day, { offset_days: 1, at: '18:30' });
          await buy(maya, pkg);
          await tick(on(2, '18:30'));
          return piece;
        },
      ],
      [
        'on a date',
        async (pkg, maya) => {
          const release_at = on(3, '12:00').toISOString();
          const piece = await asks(pkg, 'fixed_calendar', { release_at });
          await buy(maya, pkg);
          await tick(on(3, '09:00'));
          return piece;
        },
      ],
      [
        'when a workout is done',
        async (pkg, maya) => {
          const plan = await prisma.workoutPlan.create({
            data: { coach_id: kim, name: 'Leg day', type: 'strength' },
          });
          const { id: depends_on_content_id } = await contents.attach(kim, kim, pkg, {
            ...{ asset_type: 'workout_plan', asset_id: plan.id },
            ...{ cadence_kind: day, cadence_payload: { offset_days: 20 } },
          });
          const piece = await asks(pkg, 'on_completion', { depends_on_content_id });
          await buy(maya, pkg);
          const done = { buyerUserId: maya, assetType: 'workout_plan', assetId: plan.id };
          expect((await new DripTriggerService(prisma).onContentCompleted(done)).flipped).toBe(1);
          await tick(new Date());
          return piece;
        },
      ],
      [
        'by the paper plane, to a client who bought before',
        async (pkg, maya) => {
          await add(pkg, 'Hello.', { day: 20 });
          await buy(maya, pkg);
          const piece = await asks(pkg, day, { offset_days: 1 });
          const push = new PackagePushService(prisma, packages, registry, notifications);
          await push.pushContentToExistingBuyers(kim, pkg, piece, {
            ...{ audience: 'all', fireAt: on(3, '00:00'), mode: 'push_existing', notify: true },
          });
          await tick(on(3, '09:00'));
          return piece;
        },
      ],
    ];
    it.each(ways)('5, attack e: %s, the card asks what Kim picked', async (_way, goes) => {
      const maya = await person('Maya Lopez', NY);
      const piece = await goes(await newPackage(), maya);
      expect(await cards(maya)).toEqual([['check_in', piece, card([{ text: HARDEST }])]]);
    });

    // The server runs on UTC and Kim lives in New York: Day 1, the hour and "checked in today" are those of neither.
    it.each<[string, string, string, number, boolean]>([
      ['Honolulu, Monday there, Tuesday on the server', 'Pacific/Honolulu', '23:00', 2, true],
      ['Tokyo, Tuesday there, Monday on the server', 'Asia/Tokyo', '12:00', 3, true],
      ['Honolulu, told by the phone after the purchase', 'Pacific/Honolulu', '12:00', 2, false],
    ])(
      '5, 4: a client in %s: the questions come on the own Day 2 at 18:30',
      async (_where, timezone, bought, day2, known) => {
        const pkg = await newPackage();
        const time = (at: string) => ({ offset_days: 1, at });
        const first = await asks(pkg, day, time('18:30'));
        const anyway = await asks(pkg, day, time('19:30'), picked({ when_done: 'send' }));
        const maya = await person('Maya Lopez', known ? timezone : null);
        const ben = await person('Ben Ito', known ? timezone : null);
        const sale = await buy(maya, pkg, on(1, bought));
        await buy(ben, pkg, on(1, bought));
        const said = { timezone, timezone_updated_at: new Date() };
        if (!known)
          await prisma.notificationPreferences.createMany({
            data: [maya, ben].map((user_id) => ({ user_id, ...said })),
          });
        // Ben checks in on that very day.
        const date = new Date((MONDAY + day2 - 1) * 86_400_000);
        await prisma.checkIn.create({ data: { user_id: ben, coach_id: kim, date, soreness: 0 } });
        const came = await until(sale, maya, on(6, '12:00'), timezone);
        expect(came).toEqual(['18:30', '19:30'].map((at) => `day ${day2} ${at} How was the week?`));
        const asked = [first, anyway].map((piece) => [
          'check_in',
          piece,
          card([{ text: HARDEST }]),
        ]);
        expect([await cards(maya), await cards(ben)]).toEqual([asked, [asked[1]]]);
      },
    );

    it('5, 4, ACCEPTANCE 2 and 3: Friday stays as it was asked, Ben gets it though he has checked in', async () => {
      const pkg = await newPackage();
      const send = picked({ when_done: 'send' });
      const piece = await asks(pkg, day, { offset_days: 4 }, send);
      const [maya, ben, ana] = [
        await person('Maya Lopez', NY),
        await person('Ben Ito', NY),
        await person('Ana Ruiz', NY),
      ];
      await buy(maya, pkg);
      await buy(ben, pkg);
      await buy(ana, pkg, on(3, '12:00'));
      const date = new Date((MONDAY + 4) * 86_400_000);
      await prisma.checkIn.create({ data: { user_id: ben, coach_id: kim, date, soreness: 0 } });
      await tick(on(5, '09:00'));
      const friday = [['check_in', piece, card([{ text: HARDEST }])]];
      expect([await cards(maya), await cards(ben)]).toEqual([friday, friday]);
      const stood = await prisma.coachPackageContent.findUniqueOrThrow({ where: { id: piece } });
      const [{ id }] = (stood.cadence_payload as { check_in: { own: Array<{ id: string }> } })
        .check_in.own;
      const own = [{ id, kind: 'yes_no', text: 'Was it a good week?' }];
      await contents.patch(kim, pkg, piece, {
        cadence_kind: day,
        cadence_payload: { offset_days: 4, check_in: { ask: [], own } },
      });
      await tick(on(7, '09:00'));
      expect([await cards(maya), await cards(ben)]).toEqual([friday, friday]);
      expect(await cards(ana)).toEqual([['check_in', piece, card(own, [])]]);
    });

    it.each<[string, (pkg: string, piece: string) => Promise<unknown>, object[]]>([
      [
        'Kim changes the question',
        (pkg, piece) =>
          contents.patch(kim, pkg, piece, {
            cadence_kind: day,
            cadence_payload: {
              offset_days: 1,
              check_in: picked({ own: [{ kind: 'words', text: 'New?' }] }),
            },
          }),
        [card([{ text: 'New?' }])],
      ],
      ['Kim removes it', (pkg, piece) => contents.softDelete(kim, pkg, piece), []],
    ])('5, attack b, in the second it is sent: %s', async (_what, change, asked) => {
      const pkg = await newPackage();
      const piece = await asks(pkg, day, { offset_days: 1 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const { id } = await prisma.scheduledDrop.findFirstOrThrow({
        where: { client_purchase_id: sale },
      });
      const taken = await prisma.scheduledDrop.update({
        where: { id },
        data: { status: 'dispatching', locked_at: on(2, '09:00') },
      });
      await change(pkg, piece);
      await worker.dispatch(taken, on(2, '09:00'));
      expect((await cards(maya)).map((c) => c && c[2])).toEqual(asked);
    });

    it("14b: a question stands in the package, the client's copy and the card: no push, no inbox, no audit, no log", async () => {
      const [out, err] = [process.stdout, process.stderr].map((stream) =>
        jest.spyOn(stream, 'write').mockReturnValue(true),
      );
      const text = 'Which staircase was the worst?';
      const own = [{ kind: 'words', text }];
      const maya = await person('Maya Lopez', NY);
      const said: string[] = [];
      try {
        const audited = new PackageContentsService(
          prisma,
          packages,
          scope,
          new AuditService(prisma),
        );
        const pkg = await newPackage();
        const piece = await asks(pkg, day, { offset_days: 1 }, picked({ own }));
        await buy(maya, pkg);
        await audited.pushToExisting(kim, pkg, piece, { push: true });
        await tick(on(2, '09:00'));
        const wrong = { own: [{ kind: 'words', text: `${text}\nAnd why?` }] };
        await asks(pkg, day, { offset_days: 1 }, picked(wrong)).catch((e) =>
          said.push(JSON.stringify(e.getResponse())),
        );
      } finally {
        said.push(...[...out.mock.calls, ...err.mock.calls].map(([line]) => String(line)));
        out.mockRestore();
        err.mockRestore();
      }
      expect(await cards(maya)).toEqual([['check_in', expect.any(String), card([{ text }])]]);
      expect(said.join('')).toContain('pushToExisting');
      expect(said.filter((line) => line.includes('staircase'))).toEqual([]);
      expect(phones.rings.filter((r) => r.who === maya)).toHaveLength(1);

      const tables = await prisma.$queryRaw<Array<{ name: string }>>`
        SELECT c.relname AS "name" FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
        WHERE n.nspname = 'public' AND c.relkind = 'r' ORDER BY 1`;
      const found: string[] = [];
      for (const { name } of tables) {
        const sql = `SELECT count(*)::int AS "n" FROM "${name}" t WHERE to_jsonb(t)::text LIKE $1`;
        const [{ n }] = await prisma.$queryRawUnsafe<Array<{ n: number }>>(sql, `%${text}%`);
        if (n > 0) found.push(name);
      }
      expect(found).toEqual(['CoachPackageContent', 'ScheduledDrop', 'coach_message_cards']);

      // Roman reads the words of a message, not its card.
      const now = new Date();
      const [from, to] = [-1, 1].map((n) => new Date(now.getTime() + n * 86_400_000));
      const roman = new RomanClientContextService(
        ...([prisma, new FakeSafetyIntakeSource(), grantAllEgress()] as const),
      );
      const read = {
        "Roman's facts": (await roman.buildFresh({ id: maya, role: 'student' }, now)).rendered,
        "Roman's history": await new RomanTimelineReader(prisma, grantAllEgress()).read(maya, {
          ...{ from, to, now },
        }),
        'the coach tools': await new ClientContextService(prisma).build(maya),
      };
      const holds = Object.entries(read).map(([name, value]) => {
        const all = JSON.stringify(value);
        return [name, all.includes('How was the week?'), all.includes('staircase')];
      });
      expect(holds).toEqual([
        ["Roman's facts", true, false],
        ["Roman's history", true, false],
        ['the coach tools', true, false],
      ]);
    });
  });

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

    it('LS 1479 r1: Maya is archived on day 3: a text that repeats without an end does not go on', async () => {
      const pkg = await newPackage();
      await text(pkg, 'How was today?', daily, true);
      const maya = await person('Maya Lopez', NY);
      await buy(maya, pkg);
      for (const n of [2, 3]) await tick(on(n, '07:00'));
      const archived_at = on(3, '12:00');
      await prisma.user.update({ where: { id: maya }, data: { archived_at } });
      const before = (await chat(maya)).length;
      for (let n = 4; n <= 30; n += 1) await tick(on(n, '07:00'));
      expect((await chat(maya)).length).toBe(before);
    });

    // STEP 6, THE ACCEPTANCE TABLE, printed before it compares.
    it('45 days: Maya joins on Monday at 23:00 in New York', async () => {
      const pkg = await newPackage();
      const mornings = { offset_days: 0, repeat: weekly(1, 4) };
      const table: string[] = [];
      const own: string[] = [];
      for (const [words, payload, check] of [
        ['Time to weigh in.', { ...mornings, at: '07:00' }, false],
        [
          'How was the week?',
          { offset_days: 6, at: '05:00', repeat: { every_days: 7 }, ends: { times: 6 } },
          true,
        ],
        [
          'How was today?',
          { offset_days: 0, at: '21:00', repeat: { every_days: 1 }, ends: { offset_days: 9 } },
          false,
        ],
      ] as const)
        own.push(
          await text(pkg, words, payload, check).catch(async () => {
            table.push(`Kim cannot save how often: ${words}`);
            return text(pkg, words, { offset_days: payload.offset_days, at: payload.at }, check);
          }),
        );
      const [weigh, week] = own;
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      let [said, rang] = [0, 0];
      const walk = async (end: Date) => {
        for (let i = 0; i < 200; i++) {
          const next = await prisma.scheduledDrop.findFirst({
            where: { client_purchase_id: sale, status: 'pending', fire_at: { lte: end } },
            orderBy: { fire_at: 'asc' },
          });
          if (!next) return;
          const now = new Date(Math.max(next.fire_at!.getTime(), phones.time.getTime()));
          await tick(now);
          const news = (await messages(maya)).slice(said);
          const rings = phones.rings.filter((ring) => ring.who === maya).slice(rang);
          said += news.length;
          rang += rings.length;
          for (const [n, { body, card }] of news.entries())
            table.push(
              `${reads(now)} | "${body}"${card ? ' with a card' : ''} | rings ${rings[n] ? reads(rings[n].at) : 'never'}`,
            );
        }
        throw new Error('it never ends');
      };
      const kimDoes = async (at: Date, what: string, act: () => Promise<unknown>) => {
        await walk(at);
        phones.time = at;
        const done = await act().then(
          () => what,
          () => `Kim cannot: ${what}`,
        );
        table.push(`${reads(at)} | ${done}`);
      };
      const sixty = { offset_days: 6, at: '05:00', repeat: { every_days: 7 }, ends: { times: 6 } };
      await kimDoes(on(12, '12:00'), 'Kim moves 7:00 to 6:30', () =>
        change(pkg, weigh, { ...mornings, at: '06:30' }),
      );
      await kimDoes(on(15, '12:00'), 'Kim pauses the check-in', () =>
        change(pkg, week, { ...sixty, paused: true }),
      );
      await kimDoes(on(24, '12:00'), 'Kim turns the check-in on', () => change(pkg, week, sixty));
      await kimDoes(on(30, '12:00'), 'Maya asks for the money back', () => refund(sale));
      await walk(on(45, '23:59'));
      process.stdout.write(table.map((line) => `TABLE ${line}\n`).join(''));

      const evening = (n: number) => `day ${n} 21:00 | "How was today?" | rings day ${n + 1} 8:00`;
      const morning = (n: number, at: string) =>
        `day ${n} ${at} | "Time to weigh in." | rings day ${n} 8:00`;
      const asked = (n: number) =>
        `day ${n} 5:00 | "How was the week?" with a card | rings day ${n} 8:00`;
      expect(table).toEqual([
        ...[evening(2), evening(3)],
        ...[morning(4, '7:00'), evening(4), evening(5), evening(6)],
        ...[asked(7), evening(7), morning(8, '7:00'), evening(8), evening(9), evening(10)],
        ...[morning(11, '7:00'), 'day 12 12:00 | Kim moves 7:00 to 6:30'],
        ...[asked(14), morning(15, '6:30'), 'day 15 12:00 | Kim pauses the check-in'],
        ...[morning(18, '6:30'), morning(22, '6:30')],
        'day 24 12:00 | Kim turns the check-in on',
        ...[morning(25, '6:30'), asked(28), morning(29, '6:30')],
        'day 30 12:00 | Maya asks for the money back',
      ]);
      const left = await prisma.scheduledDrop.groupBy({
        by: ['status'],
        where: { client_purchase_id: sale },
        _count: true,
        orderBy: { status: 'asc' },
      });
      expect(left.map((g) => `${g._count} ${g.status}`)).toEqual([
        ...['2 canceled', '20 delivered', '1 skipped'],
      ]);
    });

    it('5, attack a: two dispatchers, day after day: one message, one ring, one row that waits', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Morning.', daily);
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      for (let n = 2; n <= 8; n += 1) {
        await Promise.all([tick(on(n, '07:00'), cron, other), tick(on(n, '07:00'), cron, other)]);
        expect([(await chat(maya)).length, (await chain(sale)).slice(-2)]).toEqual([
          n - 1,
          [`day ${n} 7:00 delivered`, `day ${n + 1} 7:00 pending`],
        ]);
      }
      expect(phones.rings.filter((ring) => ring.who === maya)).toHaveLength(7);
      expect((await rowsOf(sale)).map((row) => planOf(row).n)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    });

    it.each([
      ['after the take', false],
      ['after the send, before the row is settled', true],
    ])(
      '5, attack a: a dispatcher dies %s: one message, one next row, one ring',
      async (_when, sent) => {
        const pkg = await newPackage();
        await text(pkg, 'Morning.', daily);
        const maya = await person('Maya Lopez', NY);
        const sale = await buy(maya, pkg);
        const real = worker.dispatch.bind(worker);
        const dies = jest.spyOn(worker, 'dispatch').mockImplementationOnce(async (row, now) => {
          if (sent) await real(row, now);
          throw new Error('killed');
        });
        await expect(tick(on(2, '07:00'))).rejects.toThrow('killed');
        dies.mockRestore();
        await settled();
        if (sent) {
          const { id } = (await rowsOf(sale))[0];
          const taken = { status: 'dispatching' as const, materialised_ref: null };
          await prisma.scheduledDrop.update({
            where: { id },
            data: { ...taken, locked_at: on(2, '07:00') },
          });
        }
        await tick(on(2, '07:06'), cron, other);
        await tick(on(2, '07:12'), cron, other);
        expect([await chat(maya), await chain(sale)]).toEqual([
          ['Morning.'],
          ['day 2 7:00 delivered', 'day 3 7:00 pending'],
        ]);
        expect(phones.rings.filter((ring) => ring.who === maya)).toHaveLength(1);
      },
    );

    it('8, attack b: locked for 20 days, then paid: nothing old, one new, its number as the rule says', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Morning.', { ...daily, ends: { times: 30 } });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const locked = { purchase_id: sale, status: 'active', locked_out_at: on(2, '06:00') };
      await prisma.dunningState.create({ data: locked as never });
      for (const n of [2, 3, 10]) await tick(on(n, '07:00'));
      expect(await chain(sale)).toEqual(['day 2 7:00 pending']);
      await prisma.dunningState.delete({ where: { purchase_id: sale } });
      await entitled(sale, maya, on(22, '12:00'));
      await tick(on(22, '12:01'));
      expect([await chat(maya), await chain(sale)]).toEqual([
        [],
        ['day 2 7:00 skipped', 'day 23 7:00 pending'],
      ]);
      expect(planOf((await rowsOf(sale))[1]).n).toBe(22);
    });

    it('9: a change wakes the waiting rows of this piece alone, and what the database keeps in its own order is the same', async () => {
      const pkg = await newPackage();
      const rhythm = { offset_days: 0, at: '07:00', repeat: { weekdays: [1, 4], every_weeks: 2 } };
      const piece = await text(pkg, 'a', { ...rhythm, ends: { times: 9 } });
      await text(pkg, 'b', { offset_days: 9 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const before = await rowsOf(sale);
      // The same settings, and then with a pause: nothing moves.
      const same = {
        ends: { times: 9 },
        repeat: { every_weeks: 2, weekdays: [4, 1] },
        ...{ at: '07:00', offset_days: 0 },
      };
      await change(pkg, piece, same);
      await change(pkg, piece, { ...same, paused: true });
      expect(await rowsOf(sale)).toEqual(before);
      await change(pkg, piece, { ...same, at: '06:30' });
      const woken = await rowsOf(sale);
      for (const [n, row] of woken.entries())
        if (row.content_id === piece)
          expect(row.fire_at!.getTime()).toBeLessThanOrEqual(Date.now());
        else expect(row).toEqual(before[n]);
      await tick(on(3, '12:00'), cron, other);
      expect([await chat(maya), await state(sale)]).toEqual([[], ['a: pending', 'b: pending']]);
      const [row] = (await rowsOf(sale)).filter((r) => r.content_id === piece);
      expect([reads(row.fire_at!), planOf(row).n, row.failure_reason]).toEqual([
        ...['day 4 6:30', 1, null],
      ]);
    });

    it('4, 9 pin: a row written before both changes, without a plan, is not woken', async () => {
      const pkg = await newPackage();
      const piece = await text(pkg, 'a', { offset_days: 3 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const [{ id }] = await rowsOf(sale);
      const old = { cadence_payload: { offset_days: 3 } };
      const before = await prisma.scheduledDrop.update({ where: { id }, data: old });
      await change(pkg, piece, { offset_days: 5 });
      expect(await rowsOf(sale)).toEqual([before]);
    });

    it('9: the rows wake in the transaction of the change: when they cannot, the settings stay as they were', async () => {
      const pkg = await newPackage();
      const piece = await text(pkg, 'a', daily);
      const sale = await buy(await person('Maya Lopez', NY), pkg);
      const before = [
        await prisma.coachPackageContent.findUnique({ where: { id: piece } }),
        await rowsOf(sale),
      ];
      const as = (tx: Prisma.TransactionClient) => {
        const rows = new Proxy(tx.scheduledDrop, {
          get: (t, k) =>
            k === 'updateMany' ? () => tx.$queryRawUnsafe('SELECT 1 / 0') : Reflect.get(t, k),
        });
        return new Proxy(tx, {
          get: (t, k) => (k === 'scheduledDrop' ? rows : Reflect.get(t, k)),
        });
      };
      const broken = new PackageContentsService(
        through(async () => null, as),
        packages,
        scope,
        audit,
      );
      await expect(change(pkg, piece, { ...daily, at: '06:30' }, broken)).rejects.toThrow();
      expect([
        await prisma.coachPackageContent.findUnique({ where: { id: piece } }),
        await rowsOf(sale),
      ]).toEqual(before);
    });

    it('9, attack c: five changes, to once and back, 20 clients under way, two dispatchers at the same time', async () => {
      const pkg = await newPackage();
      const piece = await text(pkg, 'Morning.', daily);
      const clients = await Promise.all(
        Array.from({ length: 20 }, (_, n) => person(`Client ${n}`, n % 2 ? NY : LA)),
      );
      const sales: string[] = [];
      for (const who of clients) sales.push(await buy(who, pkg));
      await tick(on(2, '07:00'), cron, other);
      await tick(on(2, '10:00'), cron, other);
      const once = { offset_days: 0, at: '06:30' };
      const settings = [
        { ...daily, at: '06:30' },
        once,
        { ...once, repeat: weekly(1, 4) },
        { ...once, at: '07:00' },
        daily,
      ];
      for (const [n, to] of settings.entries())
        await Promise.all([change(pkg, piece, to), tick(on(2, `12:0${n}`), cron, other)]);
      await tick(on(2, '12:06'), cron, other);
      for (const at of [on(3, '07:00'), on(3, '10:00')]) await tick(at, cron, other);
      for (const [n, sale] of sales.entries()) {
        const rows = await rowsOf(sale);
        const own = (r: ScheduledDrop) => reads(r.fire_at!, n % 2 ? NY : LA);
        expect(rows.map((row) => `${own(row)} ${row.status} ${planOf(row).n}`)).toEqual([
          'day 2 7:00 delivered 1',
          'day 3 7:00 delivered 2',
          'day 4 7:00 pending 3',
        ]);
        expect(await chat(clients[n])).toHaveLength(2);
      }
    });

    it.each<[string, (h: Held) => Promise<unknown>, string[]]>([
      [
        'Kim moves it to 6:30: it goes as it was, the next one by the new hour',
        ({ pkg, piece }) => change(pkg, piece, { ...daily, at: '06:30' }),
        ['delivered 7:00', 'delivered 6:30', 'pending 6:30'],
      ],
      [
        'Kim makes it go once: it goes, and no other',
        ({ pkg, piece }) => change(pkg, piece, { offset_days: 0, at: '07:00' }),
        ['delivered 7:00', 'canceled 7:00'],
      ],
      [
        'Kim removes it',
        ({ pkg, piece }) => contents.softDelete(kim, pkg, piece),
        ['canceled 7:00', 'canceled 7:00'],
      ],
      [
        'Kim pauses it: left out, and the chain goes on',
        ({ pkg, piece }) => change(pkg, piece, { ...daily, paused: true }),
        ['skipped 7:00', 'skipped 7:00', 'pending 7:00'],
      ],
      ['Maya gets the money back', ({ sale }) => refund(sale), ['canceled 7:00', 'canceled 7:00']],
    ])('attack d, in the second the dispatcher holds it: %s', async (_what, act, ends) => {
      const pkg = await newPackage();
      const piece = await text(pkg, 'Morning.', daily);
      const sale = await buy(await person('Maya Lopez', NY), pkg);
      const real = worker.dispatch.bind(worker);
      const held = jest.spyOn(worker, 'dispatch').mockImplementationOnce(async (row, now) => {
        await act({ pkg, piece, sale });
        return real(row, now);
      });
      await tick(on(2, '07:00'));
      held.mockRestore();
      await tick(on(2, '12:00'));
      await tick(on(3, '07:00'));
      const hour = (r: ScheduledDrop) => reads(r.fire_at!).split(' ')[2];
      expect((await rowsOf(sale)).map((r) => `${r.status} ${hour(r)}`)).toEqual(ends);
    });

    it('8: Kim takes the rest off after a partial refund while the dispatcher writes the next row: none is left', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Morning.', daily);
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const refundId = `re_${randomUUID()}`;
      await prisma.partialRefundDecision.create({
        data: { client_purchase_id: sale, stripe_refund_id: refundId },
      });
      const decisions = new PartialRefundDecisionService(prisma, fanout);
      let decided: Promise<unknown> = Promise.resolve();
      // The take has written the next row and has not closed yet; Kim decides in that moment.
      const slow = new DripDispatcherCron(
        through(async () => {
          decided = decisions.decide(kim, refundId, 'unassign_drops');
          await new Promise((resolve) => setTimeout(resolve, 300));
        }),
        registry,
        notifications,
      );
      await tick(on(2, '07:00'), slow);
      await decided;
      expect(await chain(sale)).toEqual(['day 2 7:00 delivered', 'day 3 7:00 canceled']);
    });

    it.each(['client', 'coach'] as const)(
      '8: the account of the %s is deleted in the second of the take: no row is left that waits',
      async (whose) => {
        const lee = await person('Lee', NY, null);
        const sold = await sell(lee, 'From Lee.', daily);
        const [first, second] = await underWay(lee, sold, 2, 2, '07:00');
        /** What the deletion of an account does to these rows, under the lock that it takes first. */
        const erase = (id: string, meanwhile = async () => {}) =>
          prisma.$transaction(
            async (tx) => {
              await tx.$queryRaw`SELECT 1 FROM "User" WHERE "id" = ${id} FOR UPDATE`;
              await meanwhile();
              await tx.user.update({ where: { id }, data: { deleted_at: new Date() } });
              await tx.scheduledDrop.updateMany({
                where: {
                  client_purchase:
                    whose === 'client' ? { client_user_id: id } : { coach_user_id: id },
                  status: { in: ['pending', 'dispatching'] },
                },
                data: { status: 'canceled' },
              });
            },
            { timeout: 20_000 },
          );
        const states = async (sale: string) => (await rowsOf(sale)).map((row) => row.status);
        if (whose === 'client') {
          // It has the account already: the text is left alone, and nobody waits for the deletion.
          await erase(first, () => tick(on(2, '07:00')));
          expect([await states(first), await chat(first)]).toEqual([['canceled'], []]);
          expect(await states(second)).toEqual(['delivered', 'pending']);
        }
        // It begins when the next row is written and the take has not closed yet.
        let erased: Promise<unknown> | undefined;
        const slow = new DripDispatcherCron(
          through(async () => {
            erased ??= erase(whose === 'client' ? second : lee);
            await new Promise((resolve) => setTimeout(resolve, 300));
          }),
          registry,
          notifications,
        );
        const n = whose === 'client' ? 3 : 2;
        await tick(on(n, '07:00'), slow);
        await erased;
        const rows = [...(await states(first)), ...(await states(second))];
        expect(rows).toContain('canceled');
        expect(rows).not.toContain('pending');
      },
    );

    it('5: when the next row cannot be written, the take is undone too, and made again a minute later', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Morning.', daily);
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const as = (tx: Prisma.TransactionClient) => {
        const rows = new Proxy(tx.scheduledDrop, {
          get: (t, k) =>
            k === 'createMany' ? () => tx.$queryRawUnsafe('SELECT 1 / 0') : Reflect.get(t, k),
        });
        return new Proxy(tx, {
          get: (t, k) => (k === 'scheduledDrop' ? rows : Reflect.get(t, k)),
        });
      };
      const broken = new DripDispatcherCron(
        through(async () => null, as),
        registry,
        notifications,
      );
      await tick(on(2, '07:00'), broken);
      expect([await chat(maya), await chain(sale)]).toEqual([[], ['day 2 7:00 pending']]);
      await tick(on(2, '07:01'));
      expect([await chat(maya), await chain(sale)]).toEqual([
        ['Morning.'],
        ['day 2 7:00 delivered', 'day 3 7:00 pending'],
      ]);
    });

    it("attack i: 260 rows woken at once: another coach's due texts leave in the same minute", async () => {
      const lee = await person('Lee', NY, null);
      const [big, small] = [
        await sell(kim, 'Morning.', daily),
        await sell(lee, 'From Lee.', { offset_days: 1, at: '12:00' }),
      ];
      const kims = await underWay(kim, big, 260, 3, '07:00');
      const lees = await underWay(lee, small, 5, 2, '12:00');
      await change(big.pkg, big.piece.id, { ...daily, at: '06:30' });
      const left = (ids: string[]) =>
        prisma.scheduledDrop.count({
          where: {
            ...{ client_purchase_id: { in: ids }, status: 'pending' },
            fire_at: { lte: on(2, '12:00') },
          },
        });
      const minutes: number[][] = [];
      for (let i = 0; i < 10 && (await left(kims)) + (await left(lees)) > 0; i += 1) {
        await tick(on(2, '12:00'));
        minutes.push([await left(lees), await left(kims)]);
      }
      process.stdout.write(`ATTACK I, left of Lee's 5 and Kim's 260: ${JSON.stringify(minutes)}\n`);
      expect(minutes[0][0]).toBe(0);
      expect(minutes.length).toBeLessThanOrEqual(3);
      expect(await chat(lees[0])).toEqual(['From Lee.']);
      const rows = await prisma.scheduledDrop.findMany({
        where: { client_purchase_id: { in: kims } },
      });
      expect(new Set(rows.map((r) => `${r.status} ${reads(r.fire_at!)}`))).toEqual(
        new Set(['pending day 3 6:30']),
      );
      // The cases behind this one walk their days without these clients.
      await prisma.scheduledDrop.updateMany({
        where: { client_purchase_id: { in: [...kims, ...lees] }, status: 'pending' },
        data: { status: 'canceled' },
      });
    });

    it('13, check 6: the paper plane on a repeat, by two presses at once: each client has one, on the next date', async () => {
      const pkg = await newPackage();
      const [maya, ben] = [await person('Maya Lopez', NY), await person('Ben Ito', LA)];
      const sales = [await buy(maya, pkg), await buy(ben, pkg)];
      const piece = await text(pkg, 'Morning.', daily);
      const all = { audience: 'all' as const, mode: 'push_existing' as const };
      const press = () =>
        push.pushContentToExistingBuyers(kim, pkg, piece, {
          ...{ ...all, fireAt: new Date(), notify: true },
        });
      expect(await push.previewPush(kim, pkg, piece, all)).toMatchObject({ count: 2 });
      await Promise.all([press(), press()]);
      expect(await push.previewPush(kim, pkg, piece, all)).toMatchObject({ count: 0 });
      expect(await press()).toMatchObject({ scheduled: 0, skipped: 2 });
      const rows = (await Promise.all(sales.map(rowsOf))).flat();
      expect(rows.map((r) => [r.push_seq, r.status, planOf(r).n])).toEqual([
        [0, 'pending', 1],
        [0, 'pending', 1],
      ]);
    });

    it('11: the paper plane on a paused text: 409, and no row', async () => {
      const pkg = await newPackage();
      const sale = await buy(await person('Maya Lopez', NY), pkg);
      const piece = await text(pkg, 'Morning.', { ...daily, paused: true });
      const all = { audience: 'all' as const, mode: 'push_existing' as const };
      const press = push.pushContentToExistingBuyers(kim, pkg, piece, {
        ...{ ...all, fireAt: new Date(), notify: true },
      });
      await expect(press).rejects.toMatchObject({
        response: { error: 'MESSAGE_PAUSED' },
        status: 409,
      });
      expect(await rowsOf(sale)).toEqual([]);
    });

    it('15, attack h: bought a second time while the first one is live: one chain, by the newer purchase', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Morning.', daily);
      const maya = await person('Maya Lopez', NY);
      const first = await buy(maya, pkg);
      await tick(on(2, '07:00'));
      const second = await buy(maya, pkg, on(2, '12:00'));
      for (const n of [3, 4]) await tick(on(n, '07:00'), cron, other);
      expect([(await chat(maya)).length, await chain(first), await chain(second)]).toEqual([
        3,
        ['day 2 7:00 delivered', 'day 3 7:00 canceled'],
        ['day 3 7:00 delivered', 'day 4 7:00 delivered', 'day 5 7:00 pending'],
      ]);
    });

    it('LO B1: Kim archives Maya, whose plan has no end: nothing more comes; back on the list, the next one on its day', async () => {
      // The clients of the cases above still have their next one waiting, 260 of them in one case.
      await prisma.scheduledDrop.updateMany({
        where: { status: 'pending' },
        data: { status: 'canceled' },
      });
      const pkg = await newPackage();
      await text(pkg, 'Time to weigh in.', daily);
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      await tick(on(2, '07:00'));
      const archived = (archived_at: Date | null) =>
        prisma.user.update({ where: { id: maya }, data: { archived_at } });
      await archived(on(2, '12:00'));
      for (let n = 3; n <= 12; n += 1) await tick(on(n, '07:00'));
      const meanwhile = (await chat(maya)).length - 1;
      await archived(null);
      await tick(on(13, '07:00'));
      expect([meanwhile, (await chat(maya)).length]).toEqual([0, 2]);
      expect((await chain(sale)).pop()).toBe('day 14 7:00 pending');
    });

    it('archived for ten days, then back: the repeat goes on with its next date, what goes once still comes', async () => {
      const pkg = await newPackage();
      await text(pkg, 'Time to weigh in.', daily);
      await text(pkg, 'One week done.', { offset_days: 6, at: '12:00' });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      await tick(on(2, '07:00'));
      const archived = (archived_at: Date | null) =>
        prisma.user.update({ where: { id: maya }, data: { archived_at } });
      await archived(on(2, '12:00'));
      expect(await until(sale, maya, on(12, '12:00'))).toEqual(['day 7 12:00 One week done.']);
      await archived(null);
      expect(await until(sale, maya, on(14, '12:00'))).toEqual([
        'day 13 7:00 Time to weigh in.',
        'day 14 7:00 Time to weigh in.',
      ]);
      const rows = await rowsOf(sale);
      const left = rows.filter((r) => r.failure_reason === 'the client is archived');
      expect(left.map((r) => `${r.status} ${reads(r.fire_at!)}`)).toEqual(
        Array.from({ length: 10 }, (_, i) => `skipped day ${i + 3} 7:00`),
      );
      expect(rows.filter((r) => r.status === 'pending').map((r) => reads(r.fire_at!))).toEqual([
        'day 15 7:00',
      ]);
    });
  });
});
