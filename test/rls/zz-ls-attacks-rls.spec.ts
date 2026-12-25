/**
 * PACKAGE-WORDS-BE: a package's own message carries the client's first name, rings once and can be a check-in with
 * its card. Live on the replayed migration chain, with the real services end to end as the API runs them: coach Kim
 * writes through PackageContentsService, a purchase is a row written here with the real fan-out on it (no Stripe),
 * "a tick" is one run of the real dispatcher, a push is the real PackagePushService, and the message goes through
 * MessagingService, its emitter, NotificationsService and PushDeliveryService. `chat`, `inbox` and `rings` read what
 * truly reached the client; only the clock of the push service is ours, and nothing is sent to a phone.
 * Clients Maya, Ben and Ana are made up and live in a zone without summer time (UTC-7).
 * "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import type { Prisma, ScheduledDrop } from '@prisma/client';
import { executeErasureManifest } from '../../src/account-deletion/account-deletion.manifest';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PushDeliveryService } from '../../src/notifications/push/push-delivery.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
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
  throw new Error('package-words-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

/** `hour` o'clock on the client's clock (UTC-7), `day` days after today, the day everybody buys. */
const TODAY = Math.floor(Date.now() / 86_400_000);
const clock = (day: number, hour: number) =>
  new Date((TODAY + day) * 86_400_000 + (hour + 7) * 3_600_000);
const reads = (at: Date) =>
  `day ${Math.floor((at.getTime() - 7 * 3_600_000) / 86_400_000) - TODAY} at ${(at.getUTCHours() + 17) % 24}:00`;

/** The real push service; it writes its rows, on our clock, and nothing leaves for a phone. */
class Phones extends PushDeliveryService {
  autoDrain = false;
  time = clock(0, 10);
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

(DB_URL ? describe : describe.skip)('LS attacks', () => {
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
  const messaging = new MessagingService(prisma, supabase, analytics, ptm, emitter, audit, ai);
  const workouts = new WorkoutBuilderService(prisma, undefined, scope);
  const registry = new AssignableAssetResolverRegistry([
    new WorkoutAssetResolver(workouts, rscope, new ProgramDeliveryService(prisma)),
    new AutoMessageAssetResolver(messaging, rscope, prisma),
  ]);
  const packages = new PackagesService(prisma, scope);
  const contents = new PackageContentsService(prisma, packages, scope, audit);
  const fanout = new PurchaseFanoutService(registry, undefined, notifications, prisma);
  const cron = new DripDispatcherCron(prisma, registry, notifications);
  const pushes = new PackagePushService(prisma, packages, registry, notifications);
  const kim: string = randomUUID();

  const person = async (name: string, coach_id: string | null, id: string = randomUUID()) => {
    const role = coach_id ? 'student' : 'coach';
    await prisma.user.create({
      data: { id, supabase_id: id, email: `words-${id}@example.com`, name, role, coach_id },
    });
    await prisma.notificationPreferences.create({
      data: { user_id: id, timezone: 'America/Phoenix', timezone_updated_at: new Date() },
    });
    return id;
  };
  const newPackage = async (coach_id = kim) =>
    (await prisma.coachPackage.create({ data: { coach_id, name: 'Week 1', amount_cents: 4900 } }))
      .id;
  type Piece = { text?: string; title?: string; day?: number; type?: string; thing?: string };
  const body = ({ text, title, day, type = 'auto_message', thing = 'message' }: Piece) => ({
    asset_type: type,
    asset_id: thing,
    cadence_kind: day ? 'relative_to_purchase' : 'immediate',
    cadence_payload: day ? { offset_days: day } : {},
    ...(text && { display_caption: text }),
    ...(title && { display_title: title }),
  });
  /** Kim adds a piece as the app does: `day` days after the purchase, or right away. */
  const add = async (pkg: string, piece: Piece, coach = kim) =>
    (await contents.attach(coach, coach, pkg, body(piece))).id;
  const settled = () => new Promise((resolve) => setTimeout(resolve, 120));
  /** The purchase: its row and the fan-out in one transaction, then the alerts after the commit. */
  const buy = async (
    who: string,
    pkg: string,
    { at = clock(0, 10), coach = kim, as = (tx: Prisma.TransactionClient) => tx } = {},
  ) => {
    const id = randomUUID();
    phones.time = at;
    const row = {
      ...{ id, client_user_id: who, coach_user_id: coach, package_id: pkg, amount_cents: 4900 },
      ...{ status: 'paid' as const, entitlement_active: true, created_at: at },
      ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
    };
    const ctx = { coachId: coach, clientId: who, purchaseTime: at };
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
  /** One run of the dispatcher at `at`, or now if that is behind us. */
  const tick = async (at: Date) => {
    phones.time = at;
    await cron.runOnce(new Date(Math.max(at.getTime(), Date.now()) + 1000));
    await settled();
  };
  const messages = (who: string) =>
    prisma.coachMessage.findMany({
      where: { client_id: who },
      orderBy: { created_at: 'asc' },
      include: { card: true },
    });
  const chat = async (who: string) => (await messages(who)).map((m) => m.body);
  const inbox = async (who: string) =>
    (await prisma.notification.findMany({ where: { user_id: who, channel: 'inapp' } })).map(
      (n) => n.kind,
    );
  const rings = (who: string) => phones.rings.filter((r) => r.who === who);
  const rowsOf = (sale: string) =>
    prisma.scheduledDrop.findMany({ where: { client_purchase_id: sale } });

  beforeAll(() => person('Kim', null, kim));
  afterAll(() => prisma.$disconnect());

  const say = (what: string, value: unknown) =>
    process.stdout.write(`LSATT ${what} | ${JSON.stringify(value)}\n`);
  const kinds = (who: string) => rings(who).map((r) => r.kind);

  it('L1 a first name of 59 letters and an emoji, in a purchase', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}.' });
    const maya = await person(`${'x'.repeat(59)}\u{1F600}`, kim);
    const how = await buy(maya, pkg).then(
      () => 'bought',
      (e: Error) => `UNDONE ${e.name}: ${e.message.slice(-160)}`,
    );
    const sales = await prisma.clientPurchase.count({ where: { client_user_id: maya } });
    say('L1', { how, sales, chat: (await chat(maya)).map((b) => [b?.length, b?.slice(-4)]) });
    expect(sales).toBe(1);
  });

  it('L2 a client this very purchase attaches: one message, own name, one ring, one inbox row', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}.' });
    await add(pkg, { text: 'How do you feel, {name}?', thing: 'check_in' });
    const ana = await person('Ana Ruiz', kim);
    await prisma.user.update({ where: { id: ana }, data: { coach_id: null } });
    const sale = await buy(ana, pkg);
    say('L2 after the purchase', [await chat(ana), (await rowsOf(sale)).map((r) => r.status)]);
    await tick(clock(0, 10));
    await tick(clock(0, 11));
    say('L2 after the tick', [await chat(ana), kinds(ana), await inbox(ana)]);
    expect((await chat(ana)).sort()).toEqual(['Hi Ana.', 'How do you feel, Ana?']);
    expect(kinds(ana)).toEqual(['message_received', 'message_received']);
    expect(await inbox(ana)).toEqual(['message_received', 'message_received']);
  });

  it('L3 three clients buy at the same moment: three texts each, only the own name, the card of the check-in', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: '{name}, welcome.' });
    await add(pkg, { title: 'Hello {client name}' });
    const piece = await add(pkg, { text: 'Hey {name}, how are you?', thing: 'check_in' });
    const names = ['Maya', 'Ben', 'Cleo'];
    const who = await Promise.all(names.map((n) => person(`${n} Test`, kim)));
    await Promise.all(who.map((w) => buy(w, pkg)));
    const all = await Promise.all(who.map(messages));
    say('L3', all.map((ms) => ms.map((m) => [m.body, m.card?.card_type, m.card?.ref_id === piece])));
    names.forEach((n, i) => {
      expect(all[i].map((m) => m.body).sort()).toEqual([`${n}, welcome.`, `Hello ${n}`, `Hey ${n}, how are you?`].sort());
      expect(all[i].filter((m) => m.card).map((m) => [m.body, m.card?.ref_id])).toEqual([[`Hey ${n}, how are you?`, piece]]);
      expect(kinds(who[i])).toHaveLength(3);
    });
  });

  it('L4 a purchase undone after its message, the name changed, the same purchase played again: one message', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}.' });
    const maya = await person('Maya Lopez', kim);
    const id = randomUUID();
    const row = {
      ...{ id, client_user_id: maya, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
      ...{ status: 'paid' as const, entitlement_active: true, created_at: clock(0, 10) },
      ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
    };
    const play = (fails: boolean) =>
      prisma.$transaction(
        async (tx) => {
          const sale = await tx.clientPurchase.create({ data: row });
          const ctx = { coachId: kim, clientId: maya, purchaseTime: clock(0, 10) };
          await fanout.onPurchaseEntitled(sale, { entrypoint: 'in_app_hosted', ...ctx }, tx);
          if (fails) throw new Error('the server stops here');
        },
        { timeout: 20_000 },
      );
    phones.time = clock(0, 10);
    await expect(play(true)).rejects.toThrow('stops here');
    await prisma.user.update({ where: { id: maya }, data: { name: 'May Lopez' } });
    await play(false);
    await settled();
    await tick(clock(0, 11));
    say('L4', [await chat(maya), kinds(maya), await inbox(maya)]);
    expect([await chat(maya), kinds(maya).length]).toEqual([['Hi Maya.'], 1]);
  });

  it('L5 the coach sends a piece again and one client of the push cannot be reached: what the others get on each tap', async () => {
    const pkg = await newPackage();
    const piece = await add(pkg, { text: 'Hi {first name}.' });
    const [ana, ben] = [await person('Ana Ruiz', kim), await person('Ben Ito', kim)];
    for (const w of [ana, ben]) await buy(w, pkg);
    await prisma.user.update({ where: { id: ben }, data: { coach_id: null } });
    const taps: string[] = [];
    for (let i = 0; i < 2; i++) {
      const again = { audience: 'all', mode: 'resend', notify: true, fireAt: new Date() } as const;
      taps.push(
        await pushes.pushContentToExistingBuyers(kim, pkg, piece, again).then(
          (r) => JSON.stringify(r),
          (e: Error) => `${e.name}: ${e.message.slice(0, 120)}`,
        ),
      );
      await settled();
    }
    say('L5', { taps, ana: await chat(ana), rings: kinds(ana).length, ben: await chat(ben) });
  });

  it('L6 the thread gives the card out with its piece, to the client and to the coach', async () => {
    const pkg = await newPackage();
    const piece = await add(pkg, { text: 'How was week one?', thing: 'check_in' });
    const maya = await person('Maya Lopez', kim);
    await buy(maya, pkg);
    const read = async (flag: string) => {
      const before = process.env.FEATURE_COACH_BROADCASTS;
      process.env.FEATURE_COACH_BROADCASTS = flag;
      const a = (await messaging.listThreadForClient(maya, {})) as Array<{ card: unknown }>;
      const b = (await messaging.listThreadForCoach(kim, maya, {})) as Array<{ card: unknown }>;
      if (before === undefined) delete process.env.FEATURE_COACH_BROADCASTS;
      else process.env.FEATURE_COACH_BROADCASTS = before;
      return [a[0].card, b[0].card];
    };
    const on = await read('true');
    say('L6 on', on);
    say('L6 off', await read('false'));
    const card = { card_type: 'check_in', ref_id: piece, snapshot: { title: 'Check-in', note: null } };
    expect(on).toEqual([card, card]);
  });

  it('L7 two servers tick at the same moment: one message each, one ring each', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}.', day: 1 });
    const who = [await person('Ana Ruiz', kim), await person('Ben Ito', kim)];
    for (const w of who) await buy(w, pkg);
    const other = new DripDispatcherCron(prisma, registry, notifications);
    phones.time = clock(1, 10);
    const at = new Date(clock(1, 10).getTime() + 1000);
    await Promise.all([cron.runOnce(at), other.runOnce(at)]);
    await settled();
    const got = [];
    for (const w of who) got.push([await chat(w), kinds(w).length, (await inbox(w)).length]);
    say('L7', got);
    expect(got).toEqual([
      [['Hi Ana.'], 1, 1],
      [['Hi Ben.'], 1, 1],
    ]);
  });

  it('L8 a worker is killed between the insert and the ring: the message stays one; how often it rings', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}.', day: 1 });
    const maya = await person('Maya Lopez', kim);
    const [row] = await rowsOf(await buy(maya, pkg));
    await prisma.coachMessage.create({
      data: { coach_id: kim, client_id: maya, sender_id: kim, body: 'Hi Maya.', client_message_id: row.id, automated_by: 'package_message' },
    });
    await tick(clock(1, 10));
    say('L8', [await chat(maya), kinds(maya), await inbox(maya)]);
    expect(await chat(maya)).toEqual(['Hi Maya.']);
  });

  it('L9 2,000 letters of names and a name of 60 letters: the purchase stands', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: '{name} '.repeat(285) });
    const maya = await person('y'.repeat(80), kim);
    await buy(maya, pkg);
    const [body] = await chat(maya);
    say('L9', body?.length);
    expect(body?.length).toBe(285 * 61 - 1);
  });

  it('L10 new words sent to rows that wait: the name is filled in for each client', async () => {
    const pkg = await newPackage();
    const piece = await add(pkg, { text: 'Old {name}.', day: 1 });
    const who = [await person('Ana Ruiz', kim), await person('', kim)];
    for (const w of who) await buy(w, pkg);
    await contents.patch(kim, pkg, piece, { display_caption: 'Good morning [client name], new.' });
    const told = await contents
      .pushToExisting(kim, pkg, piece, { push: true })
      .then((r) => JSON.stringify(r), (e: Error) => e.message);
    await tick(clock(1, 10));
    say('L10', [told, await chat(who[0]), await chat(who[1])]);
    expect([await chat(who[0]), await chat(who[1])]).toEqual([
      ['Good morning Ana, new.'],
      ['Good morning there, new.'],
    ]);
  });
});
