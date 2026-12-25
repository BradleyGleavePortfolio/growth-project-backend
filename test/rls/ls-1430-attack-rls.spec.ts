// @ts-nocheck
// LS-1430: throwaway attack cases of the review, never merged.
import { spawnSync } from 'child_process';
import { randomUUID } from 'crypto';
import { readFileSync, writeFileSync } from 'fs';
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
import { planPiece } from '../../src/packages/drip-fire-at';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagePushService } from '../../src/packages/package-push.service';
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
  throw new Error('ls-1430-attack-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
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

(DB_URL ? describe : describe.skip)('LS-1430: the attack, live', () => {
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
  const CHI = 'America/Chicago';
  const HNL = 'Pacific/Honolulu';
  const pushes = new PackagePushService(prisma, packages, registry, notifications);
  /** Only the date is ours; the timers stay real, so the database answers. */
  const REAL_TIMERS = [
    ...['hrtime', 'nextTick', 'performance', 'queueMicrotask', 'requestAnimationFrame'],
    ...['cancelAnimationFrame', 'requestIdleCallback', 'cancelIdleCallback', 'setImmediate'],
    ...['clearImmediate', 'setInterval', 'clearInterval', 'setTimeout', 'clearTimeout'],
  ] as never[];
  /** Kim presses the paper plane at `now` and picks `picked`. */
  const byHand = async (pkg: string, piece: string, picked: Date, now: Date) => {
    phones.time = now;
    jest.useFakeTimers({ now, doNotFake: REAL_TIMERS });
    try {
      const opts = { audience: 'active', mode: 'push_existing', fireAt: picked, notify: true };
      return await pushes.pushContentToExistingBuyers(kim, pkg, piece, opts as never);
    } finally {
      await settled();
      jest.useRealTimers();
    }
  };
  const ringsOf = (who: string, zone = NY) =>
    phones.rings.filter((r) => r.who === who).map((r) => reads(r.at, zone));
  const rowsOf = (sale: string) =>
    prisma.scheduledDrop.findMany({
      where: { client_purchase_id: sale },
      orderBy: { display_caption: 'asc' },
    });
  const probe = (what: string, value: unknown) =>
    process.stdout.write(`PROBE ${what}: ${JSON.stringify(value)}\n`);
  const thing = (pkg: string, asset_type: string, asset_id: string, title: string, when = {}) =>
    prisma.coachPackageContent.create({
      data: {
        ...{ package_id: pkg, asset_type, asset_id, display_title: title },
        ...{ cadence_kind: 'immediate', cadence_payload: {}, ...when },
      },
    });

  beforeAll(() => person('Kim', NY, null));
  afterAll(() => prisma.$disconnect());

  describe('(2) the day and the hour, against a second reading of the clock', () => {
    const wall = (at: Date, zone: string) => {
      const parts = new Intl.DateTimeFormat('en-CA', {
        ...{ timeZone: zone, hourCycle: 'h23', year: 'numeric', month: '2-digit' },
        ...{ day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit' },
      } as Intl.DateTimeFormatOptions).formatToParts(at);
      const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
      return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}:${p.second}`;
    };
    /** The first moment that reads `text` in `zone`, found by walking every second offset of a quarter hour. */
    const momentOf = (text: string, zone: string) => {
      const base = Date.parse(`${text.replace(' ', 'T')}Z`);
      for (let q = -14 * 4; q <= 14 * 4; q++) {
        const at = new Date(base + q * 900_000);
        if (wall(at, zone) === text) return at;
      }
      return null;
    };
    const next = (day: string, n: number) =>
      new Date(Date.parse(`${day}T00:00:00Z`) + n * 86_400_000).toISOString().slice(0, 10);

    it('128 purchases by 7 hours by 4 days in four zones, over both clock changes', () => {
      const wrong: string[] = [];
      let n = 0;
      for (const zone of [NY, LA, HNL, 'America/Phoenix'])
        for (const day of ['2027-01-04', '2027-03-12', '2027-03-13', '2027-03-14', '2027-11-05', '2027-11-06', '2027-11-07', '2027-12-30'])
          for (const time of ['23:00:00', '03:00:00', '08:59:00', '23:59:50']) {
            const bought = momentOf(`${day} ${time}`, zone)!;
            for (const at of ['00:00', '01:30', '02:30', '05:00', '09:00', '18:30', '23:59'])
              for (const offset_days of [0, 1, 2, 6]) {
                n += 1;
                const piece = (asset_type: string) => ({
                  ...{ asset_type, cadence_kind: 'relative_to_purchase' },
                  cadence_payload: { offset_days, ...(asset_type === 'auto_message' && { at }) },
                });
                const later = new Date(bought.getTime() + 15_000);
                const on = next(day, offset_days);
                const skipped = at === '02:30' && on === '2027-03-14' && (zone === NY || zone === LA);
                const want = skipped ? `${on} 03:30:00` : `${on} ${at}:00`;
                const [text, workout] = ['auto_message', 'workout_plan'].map(
                  (t) => planPiece(piece(t), bought, later, zone)!.fire_at!,
                );
                const mine = want > wall(bought, zone) ? want : `${day} ${time}`;
                const his = offset_days ? `${on} 00:00:00` : `${day} ${time}`;
                if (wall(text, zone) !== mine || text < bought)
                  wrong.push(`${zone} ${day} ${time} +${offset_days} ${at}: ${wall(text, zone)}, not ${mine}`);
                if (wall(workout, zone) !== his || workout < bought)
                  wrong.push(`${zone} ${day} ${time} +${offset_days} workout: ${wall(workout, zone)}, not ${his}`);
              }
          }
      probe('matrix cases', n);
      expect(wrong).toEqual([]);
    });
  });

  it('(12) ten days of Ana in Honolulu, coach Kim in New York', async () => {
    const plan = await prisma.workoutPlan.create({
      data: { coach_id: kim, name: 'Legs', type: 'strength' },
    });
    const pkg = await newPackage();
    await add(pkg, 'Welcome {first name}.');
    await add(pkg, 'a five', { day: 1, at: '05:00' });
    await add(pkg, 'c midnight', { day: 2, at: '00:00', check: true });
    await add(pkg, 'd nine', { day: 3 });
    const day = (n: number) => ({
      cadence_kind: 'relative_to_purchase',
      cadence_payload: { offset_days: n - 1 },
    });
    await thing(pkg, 'workout_plan', plan.id, 'Legs', day(4));
    const dated = (n: number, at: string) => ({
      cadence_kind: 'fixed_calendar',
      cadence_payload: { release_at: on(n, '09:00').toISOString(), at },
    });
    const words = (display_caption: string, n: number, at: string) =>
      prisma.coachPackageContent.create({
        data: {
          ...{ package_id: pkg, asset_type: 'auto_message', asset_id: 'message', display_caption },
          ...dated(n, at),
        },
      });
    await words('e date', 5, '23:59');
    await words('f over', 0, '18:30');
    await add(pkg, 'g seven', { day: 7, at: '05:00', check: true });
    await add(pkg, 'h eight', { day: 8, at: '05:00', check: true });
    await add(pkg, 'j last', { day: 10, at: '23:59' });
    const ana = await person('Ana Ruiz', HNL);
    const start = on(1, '03:00', HNL);
    const sale = await buy(ana, pkg, start);
    const date = new Date((MONDAY + 6) * 86_400_000);
    await prisma.checkIn.create({ data: { user_id: ana, coach_id: kim, date, soreness: 0 } });
    const table: string[] = [];
    let [said, rang, had] = [0, 0, 0];
    const look = async (at: Date) => {
      const all = await messages(ana);
      const rings = ringsOf(ana, HNL);
      const got = await prisma.clientWorkoutAssignment.count({ where: { client_id: ana } });
      const cells = [
        reads(at, HNL),
        [
          ...all.slice(said).map((m) => `${m.body}${m.card ? ` + ${m.card.card_type}` : ''}`),
          ...(got > had ? ['the workout'] : []),
        ].join(', ') || 'nothing',
        `rings ${rings.slice(rang).join(', ') || 'none'}`,
      ];
      [said, rang, had] = [all.length, rings.length, got];
      table.push(cells.join(' | '));
    };
    await look(start);
    for (let i = 0, now = start; i < 30; i++) {
      const due = await prisma.scheduledDrop.findFirst({
        where: { client_purchase_id: sale, status: 'pending', fire_at: { lte: on(12, '00:00') } },
        orderBy: { fire_at: 'asc' },
      });
      if (!due) break;
      now = new Date(Math.max(now.getTime(), due.fire_at!.getTime()));
      await tick(now);
      await look(now);
    }
    table.forEach((line) => process.stdout.write(`TABLE ${line}\n`));
    expect(table).toEqual([
      'day 1 3:00 | Welcome Ana. | rings day 1 8:00',
      'day 1 5:00 | a five | rings day 1 8:00',
      'day 2 0:00 | c midnight + check_in | rings day 2 8:00',
      'day 3 9:00 | d nine | rings day 3 9:00',
      'day 4 0:00 | the workout | rings day 4 8:00',
      'day 5 23:59 | e date | rings day 6 8:00',
      'day 7 5:00 | nothing | rings none',
      'day 8 5:00 | h eight + check_in | rings day 8 8:00',
      'day 10 23:59 | j last | rings day 11 8:00',
    ]);
  });

  describe('(5) the paper plane', () => {
    it.each([
      ['23:30', 'day 3 8:00'],
      ['06:10', 'day 2 8:00'],
    ])('"Right away" for today at %s: in the chat now, one ring at 8:00', async (time, ring) => {
      const pkg = await newPackage();
      const maya = await person('Maya Lopez', NY);
      await buy(maya, pkg);
      const piece = await add(pkg, 'Hi {first name}');
      const now = on(2, time);
      const answer = await byHand(pkg, piece, now, now);
      const atOnce = await chat(maya);
      for (const m of [1, 60, 9 * 60 + 40, 24 * 60]) await tick(new Date(now.getTime() + m * 60_000));
      expect([answer.scheduled, answer.skipped, atOnce, await chat(maya), ringsOf(maya)]).toEqual([
        ...[1, 0, ['Hi Maya'], ['Hi Maya'], [ring]],
      ]);
    });

    const four = async (pkg: string) => {
      const sales: Array<[string, string, string]> = [];
      for (const zone of [NY, CHI, LA, HNL]) {
        const who = await person(`Ben ${zone}`, zone);
        sales.push([zone, who, await buy(who, pkg)]);
      }
      return sales;
    };
    const planned = async (sales: Array<[string, string, string]>) =>
      Object.fromEntries(
        await Promise.all(
          sales.map(async ([zone, , sale]) => [zone, reads((await rowsOf(sale))[0].fire_at!, zone)]),
        ),
      );
    const same = (what: string) => ({ [NY]: what, [CHI]: what, [LA]: what, [HNL]: what });

    it.each([
      ['9:00 of that day where Kim is, as the phone of #1273 sends it', '09:00'],
      ['its midnight where Kim is, as the phone in the store sends it', '00:00'],
    ])('the text of 18:30 picked for Day 5, by %s', async (_how, clock) => {
      const pkg = await newPackage();
      const sales = await four(pkg);
      const piece = await add(pkg, 'Day text.', { day: 3, at: '18:30' });
      await byHand(pkg, piece, on(5, clock), on(2, '15:00'));
      const came = await planned(sales);
      probe(`picked for Day 5 at ${clock}`, came);
      expect(came).toEqual(same('day 5 18:30'));
    });

    it('"Right away" picked for tomorrow, by its midnight where Kim is: nobody has it today', async () => {
      const pkg = await newPackage();
      const sales = await four(pkg);
      const piece = await add(pkg, 'See you tomorrow is over.');
      await byHand(pkg, piece, on(3, '00:00'), on(2, '15:00'));
      const today = await Promise.all(sales.map(async ([zone, who]) => [zone, await chat(who)]));
      probe('picked for tomorrow, in the chat today at 15:00', today);
      expect(today).toEqual([NY, CHI, LA, HNL].map((zone) => [zone, []]));
    });

    it('every text row carries the mark of the hand, a workout goes as before, the answer counts', async () => {
      const pkg = await newPackage();
      const sales = await four(pkg);
      const plan = await prisma.workoutPlan.create({
        data: { coach_id: kim, name: 'Legs', type: 'strength' },
      });
      const workout = await thing(pkg, 'workout_plan', plan.id, 'Legs');
      const waits = {
        cadence_kind: 'on_completion',
        cadence_payload: { depends_on_content_id: workout.id },
      };
      const [now, picked] = [on(2, '15:00'), on(5, '09:00')];
      const seen: string[] = [];
      const send = async (name: string, id: string, at: Date) => {
        const answer = await byHand(pkg, id, at, now);
        const rows = await prisma.scheduledDrop.findMany({ where: { content_id: id } });
        const kinds = rows.map((r) => {
          const p = r.cadence_payload as { at?: string; plan?: { on: string; hand?: boolean } };
          const zone = sales.find((s) => s[2] === r.client_purchase_id)![0];
          return `${reads(r.fire_at!, zone)} hand ${p.plan?.hand ?? '-'} ${r.status}`;
        });
        seen.push(`${name}: ${answer.scheduled}/${answer.skipped} ${[...new Set(kinds)].sort().join('; ')}`);
      };
      await send('right away today', await add(pkg, 'a'), now);
      await send('right away later', await add(pkg, 'b'), picked);
      await send('a day', await add(pkg, 'c', { day: 3, at: '05:00' }), picked);
      await send('a check-in', await add(pkg, 'd', { day: 7, check: true }), picked);
      const done = await prisma.coachPackageContent.create({
        data: {
          ...{ package_id: pkg, asset_type: 'auto_message', asset_id: 'message' },
          ...{ display_caption: 'e', ...waits },
        },
      });
      await send('on completion', done.id, picked);
      await send('a workout', workout.id, picked);
      const [first] = await prisma.scheduledDrop.findMany({ where: { content_id: workout.id } });
      expect(first.fire_at).toEqual(picked);
      seen.forEach((line) => probe('hand', line));
      expect(seen.slice(0, 5)).toEqual([
        'right away today: 4/0 day 2 10:00 hand true fired; day 2 12:00 hand true fired; day 2 14:00 hand true fired; day 2 15:00 hand true fired',
        'right away later: 4/0 day 5 9:00 hand true pending',
        'a day: 4/0 day 5 5:00 hand true pending',
        'a check-in: 4/0 day 5 9:00 hand true pending',
        'on completion: 4/0 day 5 9:00 hand true pending',
      ]);
    });
  });

  describe('(4) the gate', () => {
    const late = 'more than 12 hours late';
    it.each([
      ['removed, in dispute, late, checked in', 4, 'canceled', 'the coach removed it'],
      ['in dispute, late, checked in', 3, 'skipped', 'the payment is in dispute'],
      ['late, checked in', 2, 'skipped', late],
      ['checked in', 1, 'skipped', 'the client has checked in today'],
      ['nothing in the way', 0, 'delivered', null],
    ])('%s', async (_what, how, status, failure_reason) => {
      const pkg = await newPackage();
      const piece = await add(pkg, 'How are you?', { day: 2, at: '20:30', check: true });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      if (how >= 1)
        for (const d of [1, 2]) {
          const date = new Date((MONDAY + d) * 86_400_000);
          await prisma.checkIn.create({ data: { user_id: maya, coach_id: kim, date, soreness: 0 } });
        }
      if (how >= 3) {
        const data = { status: 'disputed' as const };
        await prisma.clientPurchase.update({ where: { id: sale }, data });
      }
      if (how >= 4) await contents.softDelete(kim, pkg, piece);
      await prisma.scheduledDrop.updateMany({
        where: { client_purchase_id: sale },
        data: { status: 'pending' },
      });
      const before = await kimHears();
      await tick(how >= 2 ? on(3, '08:31') : on(2, '20:30'));
      const [row] = await rowsOf(sale);
      expect([row.status, row.failure_reason, (await chat(maya)).length]).toEqual([
        ...[status, failure_reason, how ? 0 : 1],
      ]);
      expect((await kimHears()) - before).toBe(0);
    });

    it('a client who is somewhere else at every tick gets it once, on that day', async () => {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const places = [HNL, 'Pacific/Pago_Pago', NY, LA, 'Europe/London', HNL, 'Pacific/Pago_Pago'];
      const moves: string[] = [];
      for (let i = 0; i < 60; i++) {
        const timezone = places[i % places.length];
        await prisma.notificationPreferences.update({ where: { user_id: maya }, data: { timezone } });
        const now = new Date(on(2, '09:00').getTime() + i * 15 * 60_000);
        await tick(now);
        const [row] = await rowsOf(sale);
        const said = `${row.status} ${reads(row.fire_at!)} ${row.attempt_count}`;
        if (moves[moves.length - 1] !== said) moves.push(said);
      }
      probe('moves', moves);
      expect([await chat(maya), ringsOf(maya).length]).toEqual([['Day two.'], 1]);
      expect(moves.length).toBeLessThanOrEqual(4);
    });

    it('(10) by the date of the client, not of the server', async () => {
      const pkg = await newPackage();
      await add(pkg, 'How was it?', { day: 7, at: '20:30', check: true });
      const [ana, ben] = [await person('Ana Ruiz', HNL), await person('Ben Ito', HNL)];
      await buy(ana, pkg);
      await buy(ben, pkg);
      const dated = (user_id: string, d: number) =>
        prisma.checkIn.create({
          data: { user_id, coach_id: kim, date: new Date((MONDAY + d) * 86_400_000), soreness: 0 },
        });
      await dated(ana, 6);
      await dated(ben, 7);
      await tick(on(7, '20:30', HNL));
      expect([await chat(ana), await chat(ben)]).toEqual([[], ['How was it?']]);
    });

    it('(9) a true failure: five tries, one word to the coach, nothing in the chat', async () => {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      const before = await kimHears();
      const down = jest.spyOn(messaging, 'sendAsCoach').mockRejectedValue(new Error('chat is down'));
      let now = on(2, '09:00');
      for (let i = 0; i < 8; i++) {
        await tick(now);
        const [row] = await rowsOf(sale);
        now = new Date(Math.max(row.next_retry_at?.getTime() ?? 0, now.getTime() + 60_000));
      }
      const tries = down.mock.calls.length;
      down.mockRestore();
      const [row] = await rowsOf(sale);
      expect([row.status, tries, (await kimHears()) - before, await chat(maya)]).toEqual([
        ...['failed', 5, 1, []],
      ]);
    });

    it('PROBE: the zone cannot be read in the dispatcher', async () => {
      const pkg = await newPackage();
      await add(pkg, 'Day two.', { day: 2 });
      const maya = await person('Maya Lopez', NY);
      const sale = await buy(maya, pkg);
      let read = 0;
      const prefs = { findUnique: () => ((read += 1), Promise.reject(new Error('blip'))) };
      const shaky = new Proxy(prisma, {
        get: (t, k) => (k === 'notificationPreferences' ? prefs : Reflect.get(t, k)),
      });
      await tick(on(2, '09:00'), new DripDispatcherCron(shaky, registry, notifications));
      const [row] = await rowsOf(sale);
      probe('zone read fails once at 9:00', [read, row.status, reads(row.fire_at!)]);
    });
  });

  describe('(3), (6) inside the purchase', () => {
    it('undone after the fan-out and told again: each text once', async () => {
      const pkg = await newPackage();
      await add(pkg, 'a right away');
      await add(pkg, 'b day 1', { day: 1 });
      await add(pkg, 'c day 2', { day: 2 });
      const maya = await person('Maya Lopez', NY);
      const [id, at] = [randomUUID(), on(1, '23:00')];
      phones.time = at;
      const row = {
        ...{ id, client_user_id: maya, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
        ...{ status: 'paid' as const, entitlement_active: true, created_at: at },
        ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
      };
      const ctx = { entrypoint: 'in_app_hosted' as const, coachId: kim, clientId: maya };
      const attempt = (fail: boolean) =>
        prisma.$transaction(
          async (tx) => {
            const sale = await tx.clientPurchase.create({ data: row });
            await fanout.onPurchaseEntitled(sale, { ...ctx, purchaseTime: at }, tx);
            if (fail) throw new Error('the payment service is told no');
          },
          { timeout: 20_000 },
        );
      await expect(attempt(true)).rejects.toThrow('told no');
      expect(await prisma.scheduledDrop.count({ where: { client_purchase_id: id } })).toBe(0);
      await attempt(false);
      await settled();
      await entitled(id, maya, at);
      await tick(on(1, '23:01'));
      await entitled(id, maya, on(1, '23:02'));
      await tick(on(2, '09:00'));
      await add(pkg, 'd added later', { day: 1 });
      await add(pkg, 'e added later');
      await entitled(id, maya, on(31, '23:00'));
      await tick(on(31, '23:01'));
      await tick(on(33, '12:00'));
      expect(await chat(maya)).toEqual(['a right away', 'b day 1', 'c day 2']);
      expect(ringsOf(maya)).toHaveLength(3);
    });

    it.each(['purchaseFanout.findUnique', 'scheduledDrop.findMany', 'notificationPreferences.findUnique'])(
      'a database error in %s: undone whole, the second try stands',
      async (name) => {
        const [model, method] = name.split('.');
        const pkg = await newPackage();
        await add(pkg, 'Day two.', { day: 2 });
        const maya = await person('Maya Lopez', NY);
        let read = 0;
        const as = (tx: Prisma.TransactionClient) =>
          new Proxy(tx, {
            get: (t, k) => {
              const real = Reflect.get(t, k);
              if (k !== model) return real;
              const broken = () => ((read += 1), tx.$queryRawUnsafe('SELECT 1 / 0'));
              return new Proxy(real as object, {
                get: (m, f) => (f === method && read === 0 ? broken : Reflect.get(m, f)),
              });
            },
          });
        await expect(buy(maya, pkg, on(1, '23:00'), as)).rejects.toThrow();
        const left = await prisma.clientPurchase.count({ where: { client_user_id: maya } });
        const sale = await buy(maya, pkg);
        const came = await until(sale, maya, on(9, '12:00'));
        expect([read, left, came]).toEqual([1, 0, ['day 2 9:00 Day two.']]);
      },
    );

    it('a block: the sale stands with everything else in it, and Kim hears nothing', async () => {
      const pkg = await newPackage();
      const meals = await prisma.dailyMealPlan.create({ data: { coach_id: kim, name: 'Meals' } });
      await add(pkg, 'a right away');
      await thing(pkg, 'meal_plan', meals.id, 'Meals');
      await add(pkg, 'b right away');
      const maya = await person('Maya Lopez', NY);
      await prisma.userBlock.create({ data: { blocker_id: kim, blocked_id: maya } });
      const before = await kimHears();
      const sale = await buy(maya, pkg);
      await tick(on(1, '23:01'));
      const rows = (await rowsOf(sale)).map((r) => `${r.display_caption ?? r.display_title}: ${r.status}`);
      expect([rows.sort(), await chat(maya), (await kimHears()) - before]).toEqual([
        ...[['Meals: fired', 'a right away: skipped', 'b right away: skipped'], [], 0],
      ]);
    });

    it('20 pieces: how many more statements than 2', async () => {
      const count = async (pieces: number) => {
        const pkg = await newPackage();
        for (let i = 0; i < pieces; i++) await add(pkg, `t${i}`, { day: 2 + i });
        const maya = await person('Maya Lopez', NY);
        const calls: string[] = [];
        const as = (tx: Prisma.TransactionClient) =>
          new Proxy(tx, {
            get: (t, k) => {
              const real = Reflect.get(t, k) as unknown;
              if (typeof k !== 'string' || k.startsWith('$') || !real || typeof real !== 'object')
                return real;
              return new Proxy(real, {
                get: (m, f) => {
                  const fn = Reflect.get(m, f) as unknown;
                  if (typeof fn !== 'function') return fn;
                  return (...args: unknown[]) => {
                    calls.push(`${k}.${String(f)}`);
                    return Reflect.apply(fn, m, args);
                  };
                },
              });
            },
          });
        await buy(maya, pkg, on(1, '23:00'), as);
        return calls;
      };
      const [two, twenty] = [await count(2), await count(20)];
      probe('statements of the fan-out', twenty);
      expect(twenty.length).toBe(two.length);
    });

    it('PROBE: the package bought again while the first text still waits', async () => {
      const pkg = await newPackage();
      await add(pkg, 'Day three.', { day: 3 });
      const maya = await person('Maya Lopez', NY);
      const first = await buy(maya, pkg);
      const second = await buy(maya, pkg, on(2, '12:00'));
      await until(first, maya, on(9, '12:00'));
      await until(second, maya, on(9, '12:00'));
      probe('bought twice within a day', await chat(maya));
    });
  });

  describe('(13) undone again', () => {
    const DIR = 'src/packages';
    const breaks: Array<[string, string, string, string]> = [
      ['created_at left out of the 12 hours', 'text-gate.ts', 'row.created_at.getTime()) > LATE_MS', '0) > LATE_MS'],
      ['the date of the server for a check-in', 'text-gate.ts', 'localDate(now, await clientZone(prisma, user_id))', 'now.toISOString().slice(0, 10)'],
      ['a dispute', 'text-gate.ts', "if (purchase.status === 'disputed')", "if (purchase.status === ('never' as string))"],
      ['no move for a client who flew west', 'drip-dispatcher.cron.ts', "if (priorStatus === 'pending' && (await heldForHour(this.prisma, candidate, now))) continue;", 'void heldForHour;'],
      ['no mark of the hand', 'drip-fire-at.ts', 'on, hand: true };', 'on };'],
      ['a date that is over', 'drip-fire-at.ts', 'if (on < day1) return null;', ''],
      ['earlier than the purchase', 'drip-fire-at.ts', 'return { fire_at: later(moment(on, at, zone), purchase), plan', 'return { fire_at: moment(on, at, zone), plan'],
      ['skipped comes back', 'purchase-fanout.service.ts', " &&\n        d.status !== 'skipped',", ','],
      ['a block undoes the sale', 'purchase-fanout.service.ts', 'if (isSourceGone(err) || isBlocked(drop, err)) continue;', 'void isBlocked;\n        if (isSourceGone(err)) continue;'],
      ['a welcome again after a lock, the row', 'purchase-fanout.service.ts', 'if (isText(c) && (fannedOutBefore || got.has(c.id)))', 'if (isText(c) && got.has(c.id))'],
      ['the hour taken from the row it read is not asked again', 'text-gate.ts', "where: { id: row.id, status: 'pending', fire_at: row.fire_at },", 'where: { id: row.id },'],
    ];
    it.each(breaks)(
      'break: %s',
      (what, file, from, to) => {
        const path = `${DIR}/${file}`;
        const good = readFileSync(path, 'utf8');
        expect(good.split(from)).toHaveLength(2);
        const out = `/tmp/ls1430-${Date.now()}.json`;
        try {
          writeFileSync(path, good.replace(from, () => to));
          spawnSync(
            'npx',
            ['jest', '--config', 'jest.config.js', 'test/package-days.spec.ts', '--json', `--outputFile=${out}`],
            { encoding: 'utf8', env: { ...process.env, TEST_DATABASE_URL: '', CI: '' }, timeout: 170_000 },
          );
        } finally {
          writeFileSync(path, good);
        }
        const report = JSON.parse(readFileSync(out, 'utf8')) as {
          numFailedTests: number;
          numPassedTests: number;
          testResults: Array<{ message: string; assertionResults: Array<{ status: string; title: string }> }>;
        };
        const red = report.testResults[0].assertionResults.filter((a) => a.status === 'failed');
        const none = red.length ? '' : report.testResults[0].message.slice(0, 300);
        process.stdout.write(
          `BREAK ${what} | ${report.numFailedTests} red of ${report.numFailedTests + report.numPassedTests} | ${red[0]?.title ?? none}\n`,
        );
        expect(report.numPassedTests + report.numFailedTests).toBeGreaterThan(50);
      },
      180_000,
    );
  });
});
