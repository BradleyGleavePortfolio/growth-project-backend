/**
 * MSG-TIME-BE: a message of a package comes so many minutes after the purchase or the join, and it rings. Live on the
 * replayed migration chain with the real services end to end: coach Kim writes through PackageContentsService, Maya
 * pays (her row and the real fan-out, no Stripe), Ben joins with Lee's code (InviteCodesService), "a tick" is one run of
 * the real dispatcher, the message goes through MessagingService, its emitter, NotificationsService and
 * PushDeliveryService, and the address of a phone arrives through UsersService as the app sends it. Only the last
 * step, the service that rings the phones, is stood in for: it writes down what it was asked to ring. The clients give
 * a zone in which it is noon now; one of them has picked quiet hours.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomBytes, randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import type { ExpoPushMessage } from 'expo-server-sdk';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { UsersService } from '../../src/users/users.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('message-minutes-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const MINUTE = 60_000;
/** A zone without summer time where the clock reads `hour` now. */
const zoneAt = (hour: number) => {
  const east = ((hour - new Date().getUTCHours() + 36) % 24) - 12;
  return east === 0 ? 'Etc/GMT' : `Etc/GMT${east > 0 ? '-' : '+'}${Math.abs(east)}`;
};
const phone = () => `ExponentPushToken[${randomBytes(11).toString('hex')}]`;

(DB_URL ? describe : describe.skip)('MSG-TIME-BE: minutes after the purchase, and it rings', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const [q1, q2, q3, q4, q5] = stub<[never, never, never, never, never]>(Array(5).fill(quiet));
  const rung: Array<{ to: unknown; title?: string; link: unknown }> = [];
  const phones = new PushDeliveryService(
    prisma,
    stub<never>({
      send: async (all: ExpoPushMessage[]) => {
        rung.push(...all.map((m) => ({ to: m.to, title: m.title, link: m.data?.deepLink })));
        return all.map(() => ({ status: 'ok', id: randomUUID() }));
      },
      getReceipts: async () => ({}),
    }),
  );
  phones.autoDrain = false;
  const notifications = new NotificationsService(prisma, undefined, undefined, phones);
  const users = new UsersService(prisma, notifications);
  const scope = new SubCoachScopeService(prisma);
  const rscope = new ResolverSubCoachScope(scope);
  const realtime = {
    channel: () => ({ httpSend: async () => ({ success: true }) }),
    removeChannel: async () => 'ok',
  };
  const supabase = Object.assign(Object.create(SupabaseService.prototype) as SupabaseService, {
    getClient: () => realtime,
  });
  const emitter = new MessageReceivedEmitter(notifications);
  const messaging = new MessagingService(
    ...([prisma, supabase, q1, q2, emitter, q4, q5] as const),
    new MessagesSafetyService(prisma, q1, q3),
    scope,
  );
  const registry = new AssignableAssetResolverRegistry([
    new AutoMessageAssetResolver(messaging, rscope, prisma),
  ]);
  const packages = new PackagesService(prisma, scope);
  const contents = new PackageContentsService(prisma, packages, scope, q1);
  const fanout = new PurchaseFanoutService(registry, undefined, undefined, prisma);
  const cron = new DripDispatcherCron(prisma, registry, notifications);
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, quiet, fanout]);
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
    ...[prisma, { capture: () => undefined }, {}, quiet, grants],
  ]);

  /** What a message leaves running (the inbox row, the push): until the last of it is done. */
  let open = 0;
  const follow = (service: object, name: string) => {
    const real = Reflect.get(service, name) as (...args: unknown[]) => Promise<unknown>;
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
  follow(emitter, 'emit');
  const settled = async () => {
    do {
      await new Promise((resolve) => setTimeout(resolve, 5));
    } while (open > 0);
  };

  let kim = '';
  const link = `GP-${randomBytes(4).toString('hex').toUpperCase()}`;
  const person = async (name: string, over: { coach_id?: string; role?: 'coach' } = {}) => {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `minutes-${id}@example.com`,
        name,
        role: 'student',
        ...over,
      },
    });
    return id;
  };
  /** The phone of `who` gives its zone, as the app does when it opens. */
  const gives = (who: string, hour = 12) =>
    prisma.notificationPreferences.upsert({
      where: { user_id: who },
      create: { user_id: who, timezone: zoneAt(hour), timezone_updated_at: new Date() },
      update: { timezone: zoneAt(hour), timezone_updated_at: new Date() },
    });
  /** A client of Kim whose phone has given a zone in which it is `hour` now. */
  const client = async (name: string, hour = 12) => {
    const id = await person(name, { coach_id: kim });
    await gives(id, hour);
    return id;
  };
  const welcome = async (coach: string, amount_cents: number, words: string) => {
    const pkg = await packages.create(coach, { name: 'Week 1', amount_cents } as never);
    await contents.attach(coach, coach, pkg.id, {
      ...{ asset_type: 'auto_message', asset_id: 'message', display_caption: words },
      ...{ cadence_kind: 'relative_to_purchase', cadence_payload: { after_minutes: 15 } },
    });
    await packages.publish(coach, pkg.id);
    return pkg.id;
  };
  const tick = async (at: Date) => {
    await cron.runOnce(at);
    await settled();
    await phones.drain();
  };
  const said = async (who: string) =>
    (await prisma.coachMessage.findMany({ where: { client_id: who } })).map((m) => m.body);
  /** Kim writes to `who` now, and the push worker looks at it. */
  const writes = async (who: string, body: string) => {
    await messaging.sendAsCoach(kim, who, { body });
    await settled();
    await phones.drain();
  };
  const writtenBy = (who: string, sender_id: string) =>
    prisma.coachMessage.updateMany({ where: { client_id: who }, data: { sender_id } });
  /** The app of `who` sends this address; what rings then. */
  const arrives = async (who: string, token: string | null) => {
    const before = rung.length;
    await users.updatePushToken(who, token);
    await phones.drain();
    return rung.slice(before);
  };
  /** The last push of `who` is some minutes old: the next one in the same chat does not wait for it. */
  const minutesLater = (who: string) =>
    prisma.pushOutbox.updateMany({
      where: { user_id: who, status: 'sent' },
      data: { sent_at: new Date(Date.now() - 5 * MINUTE) },
    });
  const ring = (who: string, to: string) => ({
    ...{ to, title: 'New message', link: `tgp://messages/${who}` },
  });

  beforeAll(async () => {
    process.env.FEATURE_CONTRACTS_ENABLED = 'false';
    for (const level of ['warn', 'log'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    kim = await person('Kim', { role: 'coach' });
  });
  afterAll(() => prisma.$disconnect());

  it('Maya buys: 15 minutes later the message, then the address of her phone, and one push', async () => {
    const pkg = await welcome(kim, 4900, 'Hi {first_name}, good to have you here.');
    const maya = await person('Maya Lopez', { coach_id: kim });
    const id = randomUUID();
    const paid = new Date();
    await prisma.$transaction(async (tx) => {
      const sale = await tx.clientPurchase.create({
        data: {
          ...{ id, client_user_id: maya, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
          ...{ status: 'paid' as const, entitlement_active: true, created_at: paid },
          ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
        },
      });
      const ctx = { coachId: kim, clientId: maya, purchaseTime: paid };
      await fanout.onPurchaseEntitled(sale, { entrypoint: 'in_app_hosted', ...ctx }, tx);
    });
    await tick(new Date(paid.getTime() + 15 * MINUTE - 1));
    expect(await said(maya)).toEqual([]);
    await tick(new Date(paid.getTime() + 15 * MINUTE));
    expect(await said(maya)).toEqual(['Hi Maya, good to have you here.']);
    // No address yet: the push is dropped, and nothing rings.
    expect(await prisma.pushOutbox.findMany({ where: { user_id: maya } })).toMatchObject([
      { status: 'dropped', result_code: 'no-token' },
    ]);
    // She answers the questions; the phone gives its zone, then Home asks for alerts and she says yes.
    await gives(maya);
    const [hers, next] = [phone(), phone()];
    expect(await arrives(maya, hers)).toEqual([ring(maya, hers)]);

    // The app sends the address at every start, a second phone another one, she signs out and in, Ana uses the phone.
    const ana = await client('Ana Ruiz');
    for (const [who, token] of [
      [maya, hers],
      [maya, next],
      [maya, null],
      [maya, hers],
      [ana, hers],
      [maya, hers],
    ] as const)
      expect(await arrives(who, token)).toEqual([]);
    // One line in the bell, as before.
    expect(await prisma.notification.count({ where: { user_id: maya } })).toBe(1);
  });

  it('Ben joins with the code of Lee and pays nothing: the same', async () => {
    const lee = await person('Lee', { role: 'coach' });
    await prisma.coachProfile.create({ data: { user_id: lee, invite_code: link } });
    await welcome(lee, 0, 'Welcome, {first_name}.');
    const ben = await person('Ben Ito');
    await invites.attachUserToCoachByCode(ben, link);
    await settled();
    const joined = await prisma.clientPurchase.findFirstOrThrow({ where: { client_user_id: ben } });
    await tick(new Date(joined.created_at.getTime() + 14 * MINUTE));
    expect(await said(ben)).toEqual([]);
    await tick(new Date(Date.now() + 15 * MINUTE));
    expect(await said(ben)).toEqual(['Welcome, Ben.']);
    await gives(ben);
    const his = phone();
    expect([await arrives(ben, his), await arrives(ben, his)]).toEqual([[ring(ben, his)], []]);
  });

  it('three messages are waiting: one push; the next message rings as ever', async () => {
    const maya = await client('Maya Lopez');
    for (const words of ['One.', 'Two.', 'Three.']) await writes(maya, words);
    const hers = phone();
    expect(await arrives(maya, hers)).toEqual([ring(maya, hers)]);
    const before = rung.length;
    await minutesLater(maya);
    await writes(maya, 'Four.');
    expect(rung.slice(before)).toEqual([ring(maya, hers)]);
  });

  it('rung once, then signed out: signing in does not ring for it again, only for one that came meanwhile', async () => {
    const maya = await client('Maya Lopez');
    const hers = phone();
    await arrives(maya, hers);
    await writes(maya, 'It rang.');
    await minutesLater(maya);
    await arrives(maya, null);
    expect(await arrives(maya, hers)).toEqual([]);
    await arrives(maya, null);
    await writes(maya, 'While you were signed out.');
    expect([
      await arrives(maya, hers),
      await arrives(maya, null),
      await arrives(maya, hers),
    ]).toEqual([[ring(maya, hers)], [], []]);
  });

  it('two phones at the same moment: one push', async () => {
    const maya = await client('Maya Lopez');
    await writes(maya, 'Hello.');
    const before = rung.length;
    await Promise.all([1, 2, 3].map(() => users.updatePushToken(maya, phone())));
    await phones.drain();
    expect(rung.slice(before)).toHaveLength(1);
  });

  it.each<[string, (maya: string) => Promise<unknown>]>([
    ['she has read it', (maya) => messaging.markReadByClient(maya)],
    [
      'she has read it and only her own answer is unread',
      async (maya) => {
        await messaging.markReadByClient(maya);
        await messaging.sendAsClient(maya, { body: 'Thank you.' });
      },
    ],
    [
      'it is from yesterday',
      (maya) =>
        prisma.coachMessage.updateMany({
          where: { client_id: maya },
          data: { created_at: new Date(Date.now() - 24 * 60 * MINUTE - 1) },
        }),
    ],
    [
      'Kim took it back',
      (maya) =>
        prisma.coachMessage.updateMany({
          where: { client_id: maya },
          data: { deleted_at: new Date() },
        }),
    ],
    [
      'all alerts are off',
      (maya) =>
        prisma.notificationPreferences.update({ where: { user_id: maya }, data: { muted: true } }),
    ],
    [
      'alerts for messages are off',
      (maya) =>
        prisma.notificationPreferences.update({
          where: { user_id: maya },
          data: { message_push: false },
        }),
    ],
    [
      'she has blocked Kim',
      (maya) => prisma.userBlock.create({ data: { blocker_id: maya, blocked_id: kim } }),
    ],
    [
      'a helper of Kim wrote it and she has blocked Kim',
      async (maya) => {
        await writtenBy(maya, await person('Lee'));
        await prisma.userBlock.create({ data: { blocker_id: maya, blocked_id: kim } });
      },
    ],
    [
      'a helper of Kim wrote it and has blocked her',
      async (maya) => {
        const helper = await person('Lee');
        await writtenBy(maya, helper);
        await prisma.userBlock.create({ data: { blocker_id: helper, blocked_id: maya } });
      },
    ],
    [
      'she has gone to another coach',
      async (maya) =>
        prisma.user.update({
          where: { id: maya },
          data: { coach_id: await person('Lee', { role: 'coach' }) },
        }),
    ],
  ])('nothing rings when %s', async (_why, before) => {
    const maya = await client('Maya Lopez');
    await writes(maya, 'Hello.');
    await before(maya);
    expect(await arrives(maya, phone())).toEqual([]);
  });

  it('nothing rings when she has muted this chat since', async () => {
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
    try {
      const maya = await client('Maya Lopez');
      await writes(maya, 'Hello.');
      await prisma.coachThreadState.create({
        data: {
          ...{ user_id: maya, coach_id: kim, client_id: maya },
          muted_until: new Date(Date.now() + 60 * MINUTE),
        },
      });
      expect(await arrives(maya, phone())).toEqual([]);
    } finally {
      delete process.env.FEATURE_MESSAGING_CORE_V2;
    }
  });

  it('in the quiet hours she picked it waits for their end', async () => {
    const maya = await client('Maya Lopez', 23);
    await prisma.notificationPreferences.update({
      where: { user_id: maya },
      data: { quiet_hours_enabled: true, quiet_hours_start: '22:00', quiet_hours_end: '08:00' },
    });
    await writes(maya, 'Hello.');
    await prisma.pushOutbox.updateMany({
      where: { user_id: maya },
      data: { status: 'dropped', result_code: 'no-token' },
    });
    expect(await arrives(maya, phone())).toEqual([]);
    // One more message in the night: still one push in the morning.
    await writes(maya, 'And one more.');
    const waits = await prisma.pushOutbox.findMany({ where: { user_id: maya, status: 'pending' } });
    expect(waits).toMatchObject([{ deferred_reason: 'quiet_hours' }]);
  });
});
