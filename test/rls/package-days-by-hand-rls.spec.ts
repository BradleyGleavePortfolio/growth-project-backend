/**
 * LS-1430 round 1, B1: a day that a coach picks by hand is the day on the coach's own calendar. The phone in the
 * store sends that day as its midnight where the coach is (package-push.service.ts says so above its date guard).
 * Coach Kim is in New York; the clients live in New York, Chicago, Los Angeles and Honolulu. Live on the replayed
 * migration chain, with the real push, fan-out, chat and push service; nothing is sent to a phone.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { civilFromDayNumber, zonedParts, zonedWallTimeToUtc } from '../../src/broadcasts/tz';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('package-days-by-hand-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const NY = 'America/New_York';
const ZONES = [NY, 'America/Chicago', 'America/Los_Angeles', 'Pacific/Honolulu'];
/** Day 1: the first Monday that is at least two days ahead (day number 4 was a Monday). */
const TODAY = Math.floor(Date.now() / 86_400_000);
const MONDAY = TODAY + 2 + ((4 - ((TODAY + 2) % 7) + 7) % 7);
const on = (day: number, wall: string, zone = NY) => {
  const d = civilFromDayNumber(MONDAY + day - 1);
  const [hour, minute] = wall.split(':').map(Number);
  return zonedWallTimeToUtc(d.year, d.month, d.day, hour, minute, zone);
};
const reads = (at: Date, zone: string) => {
  const p = zonedParts(at, zone);
  const day = Date.UTC(p.year, p.month - 1, p.day) / 86_400_000 - MONDAY + 1;
  return `day ${day} ${p.hour}:${String(p.minute).padStart(2, '0')}`;
};

(DB_URL ? describe : describe.skip)('LS-1430 B1: the day a coach picks by hand, live', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const phones = new PushDeliveryService(prisma, stub<never>(quiet));
  phones.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, phones);
  const scope = new SubCoachScopeService(prisma);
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
    new AutoMessageAssetResolver(messaging, new ResolverSubCoachScope(scope), prisma),
  ]);
  const packages = new PackagesService(prisma, scope);
  const contents = new PackageContentsService(prisma, packages, scope, audit);
  const pushes = new PackagePushService(prisma, packages, registry, notifications);
  const kim: string = randomUUID();

  const person = async (id: string, name: string, timezone: string, coach_id: string | null) => {
    const role = coach_id ? 'student' : 'coach';
    const email = `hand-${id}@example.com`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
    await prisma.notificationPreferences.create({
      data: { user_id: id, timezone, timezone_updated_at: new Date() },
    });
    return id;
  };
  /** A package of Kim that one client in each zone bought on Day 1, before the text was in it. */
  const sold = async () => {
    const coach = { coach_id: kim, name: 'Week 1', amount_cents: 4900 };
    const { id: package_id } = await prisma.coachPackage.create({ data: coach });
    const buyers: Array<{ zone: string; who: string; sale: string }> = [];
    for (const zone of ZONES) {
      const who = await person(randomUUID(), `Client ${zone}`, zone, kim);
      const sale = randomUUID();
      await prisma.clientPurchase.create({
        data: {
          ...{ id: sale, client_user_id: who, coach_user_id: kim, package_id, amount_cents: 4900 },
          ...{ status: 'paid' as const, entitlement_active: true, created_at: on(1, '10:00') },
          ...{ stripe_checkout_session_id: `cs_${sale}`, idempotency_key: `idem-${sale}` },
        },
      });
      buyers.push({ zone, who, sale });
    }
    return { package_id, buyers };
  };
  const text = async (package_id: string, words: string, day?: number, at?: string) =>
    (
      await contents.attach(kim, kim, package_id, {
        asset_type: 'auto_message',
        asset_id: 'message',
        display_caption: words,
        cadence_kind: day ? 'relative_to_purchase' : 'immediate',
        cadence_payload: day ? { offset_days: day - 1, at } : {},
      })
    ).id;
  /** Kim presses the paper plane at `now`; only the date is ours, the timers stay real for the database. */
  const byHand = async (package_id: string, piece: string, fireAt: Date, now: Date) => {
    jest.useFakeTimers({
      now,
      doNotFake: [
        ...(['nextTick', 'queueMicrotask', 'performance', 'hrtime'] as const),
        ...(['setImmediate', 'clearImmediate', 'setInterval', 'clearInterval'] as const),
        ...(['setTimeout', 'clearTimeout'] as const),
      ],
    });
    try {
      const opts = { audience: 'active', mode: 'push_existing', fireAt, notify: true } as const;
      await pushes.pushContentToExistingBuyers(kim, package_id, piece, opts);
    } finally {
      jest.useRealTimers();
    }
  };

  beforeAll(() => person(kim, 'Kim', NY, null));
  afterAll(async () => {
    // The bell of a message runs on after the chat has it.
    await new Promise((resolve) => setTimeout(resolve, 500));
    await prisma.$disconnect();
  });

  it.each([
    ['pin: 9:00 of that day where Kim is, as the phone of the first update sends it', '09:00'],
    ['its midnight where Kim is, as the phone in the store sends it', '00:00'],
  ])('a text of 18:30 for Day 5, by %s: Day 5 at 18:30 where each client is', async (_, clock) => {
    const { package_id, buyers } = await sold();
    const piece = await text(package_id, 'Day text.', 3, '18:30');
    await byHand(package_id, piece, on(5, clock), on(2, '15:00'));
    const planned: string[] = [];
    for (const { zone, sale } of buyers) {
      const where = { client_purchase_id: sale };
      const { fire_at } = await prisma.scheduledDrop.findFirstOrThrow({ where });
      planned.push(`${zone} ${reads(fire_at ?? new Date(0), zone)}`);
    }
    expect(planned).toEqual(ZONES.map((zone) => `${zone} day 5 18:30`));
  });

  it('a "Right away" message for tomorrow, by its midnight where Kim is: nobody has it today', async () => {
    const { package_id, buyers } = await sold();
    const piece = await text(package_id, 'Today we begin.');
    await byHand(package_id, piece, on(3, '00:00'), on(2, '15:00'));
    const today: string[] = [];
    for (const { zone, who } of buyers) {
      const said = await prisma.coachMessage.findMany({ where: { client_id: who } });
      today.push(...said.map((m) => `${zone}: ${m.body}`));
    }
    expect(today).toEqual([]);
  });
});
