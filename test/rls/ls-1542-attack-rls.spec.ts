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

(DB_URL ? describe : describe.skip)('LS-1542: attack', () => {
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


  const buy = async (pkg: string, who: string, at: Date, id = randomUUID(), opts: { fail?: boolean; twice?: boolean } = {}) => {
    const run = prisma.$transaction(async (tx) => {
      const sale = await tx.clientPurchase.upsert({
        where: { id },
        update: {},
        create: {
          ...{ id, client_user_id: who, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
          ...{ status: 'paid' as const, entitlement_active: true, created_at: at },
          ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
        },
      });
      const ctx = { coachId: kim, clientId: who, purchaseTime: at };
      await fanout.onPurchaseEntitled(sale, { entrypoint: 'in_app_hosted', ...ctx }, tx);
      if (opts.fail) throw new Error('undone');
    });
    if (opts.fail) await expect(run).rejects.toThrow('undone');
    else await run;
    return id;
  };
  const plus = (at: Date, minutes: number) => new Date(at.getTime() + minutes * MINUTE);
  const pieceOf = (pkg: string) => prisma.coachPackageContent.findFirstOrThrow({ where: { package_id: pkg } });
  const settle = tick;

  it('A: the webhook comes twice, the second time later, and two servers look at once: one message, one ring', async () => {
    const pkg = await welcome(kim, 4900, 'Hi.');
    const maya = await client('Maya');
    const at = new Date();
    const id = await buy(pkg, maya, at);
    await buy(pkg, maya, plus(at, 7), id);
    await settle(plus(at, 14));
    expect(await said(maya)).toEqual([]);
    const other = new DripDispatcherCron(prisma, registry, notifications);
    await Promise.all([cron.runOnce(plus(at, 15)), other.runOnce(plus(at, 15))]);
    await settle(plus(at, 16));
    await settle(plus(at, 23));
    expect(await said(maya)).toEqual(['Hi.']);
    expect(await prisma.pushOutbox.count({ where: { user_id: maya } })).toBe(1);
    const t = phone();
    expect(await arrives(maya, t)).toEqual([ring(maya, t)]);
  });

  it('B: the payment is undone and comes again ten minutes later: fifteen minutes from then, once', async () => {
    const pkg = await welcome(kim, 4900, 'Hi.');
    const maya = await client('Maya');
    const at = new Date();
    await buy(pkg, maya, at, randomUUID(), { fail: true });
    expect(await prisma.scheduledDrop.count({ where: { client_purchase: { client_user_id: maya } } })).toBe(0);
    await buy(pkg, maya, plus(at, 10));
    await settle(plus(at, 24));
    expect(await said(maya)).toEqual([]);
    await settle(plus(at, 25));
    await settle(plus(at, 26));
    expect(await said(maya)).toEqual(['Hi.']);
  });

  it('C: refunded, removed by the coach, left the coach, blocked: nothing', async () => {
    for (const how of ['refund', 'removed', 'left', 'blocked', 'late'] as const) {
      const pkg = await welcome(kim, 4900, 'Hi.');
      const maya = await client('Maya');
      const at = new Date();
      const id = await buy(pkg, maya, at);
      if (how === 'refund')
        await prisma.clientPurchase.update({ where: { id }, data: { status: 'refunded', entitlement_active: false } });
      if (how === 'removed') await contents.softDelete(kim, pkg, (await pieceOf(pkg)).id);
      if (how === 'left') await prisma.user.update({ where: { id: maya }, data: { coach_id: null } });
      if (how === 'blocked') await prisma.userBlock.create({ data: { blocker_id: maya, blocked_id: kim } });
      await settle(plus(at, how === 'late' ? 15 + 12 * 60 + 1 : 15));
      await settle(plus(at, how === 'late' ? 16 + 12 * 60 + 1 : 17));
      expect([how, await said(maya)]).toEqual([how, []]);
    }
  });

  it('D: the coach edits while it waits: new words; push to existing moves it on, never back', async () => {
    const pkg = await welcome(kim, 4900, 'Old.');
    const [maya, ben] = [await client('Maya'), await client('Ben')];
    const now = new Date();
    const id = (await pieceOf(pkg)).id;
    await buy(pkg, maya, now);
    await buy(pkg, ben, now);
    await prisma.purchaseFanout.updateMany({ where: { purchase: { client_user_id: ben } }, data: { created_at: plus(now, -40) } });
    const patch = (body: object) => contents.patch(kim, pkg, id, body);
    await patch({ cadence_kind: 'relative_to_purchase', cadence_payload: { after_minutes: 60 }, display_caption: 'New.' });
    await contents.pushToExisting(kim, pkg, id, undefined as never);
    const rows = await prisma.scheduledDrop.findMany({ where: { content_id: id }, include: { client_purchase: { include: { fanout: true } } } });
    for (const r of rows)
      expect(r.fire_at!.getTime() - r.client_purchase.fanout!.created_at.getTime()).toBe(60 * MINUTE);
    await patch({ cadence_kind: 'relative_to_purchase', cadence_payload: { after_minutes: 5 } });
    await contents.pushToExisting(kim, pkg, id, undefined as never);
    const after = await prisma.scheduledDrop.findMany({ where: { content_id: id } });
    console.info('D', after.map((r) => [(r.fire_at!.getTime() - now.getTime()) / MINUTE, JSON.stringify(r.cadence_payload)]));
    await settle(plus(now, 61));
    await settle(plus(now, 62));
    expect([await said(maya), await said(ben)]).toEqual([['New.'], ['New.']]);
  });

  it('E: another account takes the phone before the push leaves: nothing on it; her own sign-in rings once', async () => {
    const [maya, ana] = [await client('Maya'), await client('Ana')];
    await writes(maya, 'Hi.');
    const shared = phone();
    const before = rung.length;
    await users.updatePushToken(maya, shared);
    await users.updatePushToken(ana, shared);
    await phones.drain();
    expect(rung.slice(before)).toEqual([]);
    expect([await arrives(maya, shared), await arrives(ana, shared), await arrives(maya, shared)]).toEqual([
      [ring(maya, shared)],
      [],
      [],
    ]);
  });

  it('F: the answer is lost and the phone sends the same address again at once: one', async () => {
    const maya = await client('Maya');
    await writes(maya, 'Hi.');
    const t = phone();
    const before = rung.length;
    await Promise.all([1, 2, 3, 4].map(() => users.updatePushToken(maya, t)));
    await users.updatePushToken(maya, t);
    await phones.drain();
    await phones.drain();
    expect(rung.slice(before)).toEqual([ring(maya, t)]);
  });

  it('G: the look fails: the address is saved all the same', async () => {
    const maya = await client('Maya');
    await writes(maya, 'Hi.');
    const spy = jest.spyOn(prisma.coachMessage, 'findFirst').mockRejectedValueOnce(new Error('down') as never);
    const t = phone();
    await users.updatePushToken(maya, t);
    spy.mockRestore();
    expect((await prisma.user.findUniqueOrThrow({ where: { id: maya } })).expo_push_token).toBe(t);
  });

  it('H: a helper of Kim wrote it, nobody is blocked: it rings', async () => {
    const maya = await client('Maya');
    await writes(maya, 'Hi.');
    await writtenBy(maya, await person('Lee'));
    const t = phone();
    expect(await arrives(maya, t)).toEqual([ring(maya, t)]);
  });

  it('I: at night: the message is in the chat at its minute, the alert waits, and rings once in the morning', async () => {
    const pkg = await welcome(kim, 4900, 'Hi.');
    const maya = await client('Maya', 23);
    const at = new Date();
    await buy(pkg, maya, at);
    await settle(plus(at, 15));
    expect(await said(maya)).toEqual(['Hi.']);
    const t = phone();
    expect(await arrives(maya, t)).toEqual([]);
    expect(await prisma.pushOutbox.findMany({ where: { user_id: maya } })).toHaveLength(1);
    await arrives(maya, null);
    await arrives(maya, t);
    expect(await prisma.pushOutbox.findMany({ where: { user_id: maya } })).toHaveLength(1);
    await gives(maya, 12);
    await prisma.pushOutbox.updateMany({ where: { user_id: maya }, data: { not_before: new Date() } });
    const before = rung.length;
    await phones.drain();
    await phones.drain();
    expect(rung.slice(before)).toEqual([ring(maya, t)]);
  });

  it('J: what each wrong form answers on attach and on patch', async () => {
    const pkg = await welcome(kim, 4900, 'Hi.');
    const id = (await pieceOf(pkg)).id;
    const base = { asset_type: 'auto_message', asset_id: 'message', display_caption: 'x' };
    const out: unknown[] = [];
    for (const [kind, cadence_payload] of [
      ['relative_to_purchase', {}],
      ['relative_to_purchase', { at: '09:00' }],
      ['relative_to_purchase', { after_minutes: null }],
      ['relative_to_purchase', { after_minutes: 0 }],
      ['relative_to_purchase', { after_minutes: 1e9 }],
      ['relative_to_purchase', { after_minutes: 15, offset_days: 0 }],
      ['relative_to_purchase', { after_minutes: 15, other: 1 }],
      ['immediate', { after_minutes: 15 }],
      ['fixed_calendar', { after_minutes: 15, release_at: new Date().toISOString() }],
    ] as const) {
      const code = (e: { getStatus?: () => number; getResponse?: () => object }) => [e.getStatus?.(), (e.getResponse?.() as { error?: string })?.error];
      const body = { cadence_kind: kind, cadence_payload };
      out.push([
        kind, JSON.stringify(cadence_payload),
        await contents.attach(kim, kim, pkg, { ...base, ...body }).then(() => 'TAKEN', code),
        await contents.patch(kim, pkg, id, body).then(() => 'TAKEN', code),
      ]);
    }
    console.info('J ' + out.map((o) => JSON.stringify(o)).join('\n'));
    expect((await pieceOf(pkg)).cadence_payload).toEqual({ after_minutes: 15 });
    expect(out.flat(2)).not.toContain('TAKEN');
  });

  it('K: bought twice within the minutes', async () => {
    const pkg = await welcome(kim, 4900, 'Hi.');
    const maya = await client('Maya');
    const at = new Date();
    await buy(pkg, maya, at);
    await buy(pkg, maya, plus(at, 2));
    await settle(plus(at, 15));
    await settle(plus(at, 17));
    console.info('K', await said(maya));
  });
});
