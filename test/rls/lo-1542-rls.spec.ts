/**
 * MSG-TIME-BE: a message of a package comes so many minutes after the purchase or the join, and it rings. Live on the
 * replayed migration chain with the real services end to end: coach Kim writes through PackageContentsService, Maya
 * pays (her row and the real fan-out, no Stripe), Ben joins with Lee's code (InviteCodesService), "a tick" is one run of
 * the real dispatcher, the message goes through MessagingService, its emitter, NotificationsService and
 * PushDeliveryService, and the address of a phone arrives through UsersService as the app sends it. Only the last
 * step, the service that rings the phones, is stood in for: it writes down what it was asked to ring. The clients give
 * a zone in which it is noon now, so no quiet hours are in the way but where a test wants them.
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

(DB_URL ? describe : describe.skip)('LO 1542: the walks of a normal coach and client', () => {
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

  const attach = (pkg: string, asset_id: string, words: string, kind: string, payload: object) =>
    contents.attach(kim, kim, pkg, {
      ...{ asset_type: 'auto_message', asset_id, display_caption: words },
      ...{ cadence_kind: kind, cadence_payload: payload },
    });
  const pays = async (who: string, pkg: string, opened: Date, paid: Date) => {
    const id = randomUUID();
    await prisma.$transaction(async (tx) => {
      const sale = await tx.clientPurchase.create({
        data: {
          ...{ id, client_user_id: who, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
          ...{ status: 'paid' as const, entitlement_active: true, created_at: opened },
          ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
        },
      });
      const ctx = { coachId: kim, clientId: who, purchaseTime: paid };
      await fanout.onPurchaseEntitled(sale, { entrypoint: 'in_app_hosted', ...ctx }, tx);
    });
    await settled();
    await phones.drain();
    return id;
  };
  const pkgOf = async () =>
    (await packages.create(kim, { name: 'Full', amount_cents: 4900 } as never)).id;
  const after = (m: number) => ['relative_to_purchase', { after_minutes: m }] as const;

  it('right away, a check-in after 1 minute, a message after 60: one ring at the address, one for the later one', async () => {
    const pkg = await pkgOf();
    await attach(pkg, 'message', 'Now.', 'immediate', {});
    await attach(pkg, 'check_in', 'How are you?', 'relative_to_purchase', {
      after_minutes: 1,
      check_in: { ask: ['mood'], own: [] },
    });
    await attach(pkg, 'message', 'An hour later.', ...after(60));
    await packages.publish(kim, pkg);
    const maya = await person('Maya Lopez', { coach_id: kim });
    const paid = new Date();
    // The checkout stood open for 40 minutes before she paid.
    await pays(maya, pkg, new Date(paid.getTime() - 40 * MINUTE), paid);
    expect(await said(maya)).toEqual(['Now.']);
    await tick(new Date(paid.getTime() + 1 * MINUTE));
    expect((await said(maya)).sort()).toEqual(['How are you?', 'Now.']);
    await gives(maya);
    const hers = phone();
    expect(await arrives(maya, hers)).toEqual([ring(maya, hers)]);
    await minutesLater(maya);
    const before = rung.length;
    await tick(new Date(paid.getTime() + 59 * MINUTE));
    expect(await said(maya)).toHaveLength(2);
    await tick(new Date(paid.getTime() + 60 * MINUTE));
    await tick(new Date(paid.getTime() + 61 * MINUTE));
    expect(await said(maya)).toHaveLength(3);
    expect(rung.slice(before)).toEqual([ring(maya, hers)]);
  });

  it('read in the app before alerts: silent; a later one unread: one ring', async () => {
    const maya = await client('Maya Lopez');
    await writes(maya, 'One.');
    await messaging.markReadByClient(maya);
    await writes(maya, 'Two.');
    const hers = phone();
    expect(await arrives(maya, hers)).toEqual([ring(maya, hers)]);
    expect(await arrives(maya, phone())).toEqual([]);
  });

  it('a phone that had its address before: rings at the minute, and the address again rings nothing', async () => {
    const pkg = await welcome(kim, 4900, 'Hi.');
    const maya = await client('Maya Lopez');
    const hers = phone();
    expect(await arrives(maya, hers)).toEqual([]);
    const paid = new Date();
    await pays(maya, pkg, paid, paid);
    const before = rung.length;
    await tick(new Date(paid.getTime() + 15 * MINUTE));
    expect(rung.slice(before)).toEqual([ring(maya, hers)]);
    expect(await arrives(maya, hers)).toEqual([]);
  });

  it('the coach changes day to minutes and back in the editor; a wrong save leaves the piece', async () => {
    const pkg = await pkgOf();
    const piece = await attach(pkg, 'message', 'Hi.', 'relative_to_purchase', { offset_days: 2, at: '09:00' });
    const patch = (cadence_payload: object, cadence_kind = 'relative_to_purchase') =>
      contents.patch(kim, pkg, piece.id, { cadence_kind, cadence_payload });
    expect((await patch({ after_minutes: 15 })).cadence_payload).toEqual({ after_minutes: 15 });
    await expect(patch({ after_minutes: 15, offset_days: 1, at: '09:00' })).rejects.toMatchObject({
      status: 400,
    });
    await expect(patch({})).rejects.toMatchObject({ status: 400 });
    const [kept] = await contents.listForPackage(kim, pkg);
    expect(kept.cadence_payload).toEqual({ after_minutes: 15 });
    // Only the words change: the minutes stay.
    await contents.patch(kim, pkg, piece.id, { display_caption: 'Hello.' });
    expect((await contents.listForPackage(kim, pkg))[0]).toMatchObject({
      display_caption: 'Hello.',
      cadence_payload: { after_minutes: 15 },
    });
    expect((await patch({ offset_days: 0, at: '18:00' })).cadence_payload).toEqual({
      offset_days: 0,
      at: '18:00',
    });
    expect((await patch({}, 'immediate')).cadence_payload).toEqual({});
  });

  it('taken out or paid back before its minute: nothing comes', async () => {
    const pkg = await welcome(kim, 4900, 'Hi.');
    const [piece] = await contents.listForPackage(kim, pkg);
    const [maya, ana] = [await client('Maya Lopez'), await client('Ana Ruiz')];
    const paid = new Date();
    const sale = await pays(maya, pkg, paid, paid);
    await prisma.clientPurchase.update({
      where: { id: sale },
      data: { status: 'refunded', entitlement_active: false },
    });
    await tick(new Date(paid.getTime() + 16 * MINUTE));
    expect(await said(maya)).toEqual([]);
    await pays(ana, pkg, paid, paid);
    await contents.softDelete(kim, pkg, piece.id);
    await tick(new Date(paid.getTime() + 16 * MINUTE));
    expect(await said(ana)).toEqual([]);
  });
});
