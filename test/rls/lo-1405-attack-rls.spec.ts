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
import { ThankYouService } from '../../src/storefront/thank-you.service';
import { renderThankYouPage } from '../../src/storefront/thank-you.html';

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

(DB_URL ? describe : describe.skip)('LO attack on 1405, live', () => {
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


  const say = (line: string) => process.stdout.write(`LO ${line}\n`);
  /** One purchase id, played as often as a webhook is: `fail` breaks the settling of the row, after the send. */
  const play = async (who: string, pkg: string, id: string, fail: boolean, coach = kim) => {
    const at = clock(0, 10);
    phones.time = at;
    const as = (tx: Prisma.TransactionClient) => {
      if (!fail) return tx;
      const drops = new Proxy(tx.scheduledDrop, {
        get: (t, k) => (k === 'update' ? () => tx.$queryRawUnsafe('SELECT 1 / 0') : Reflect.get(t, k)),
      });
      return new Proxy(tx, { get: (t, k) => (k === 'scheduledDrop' ? drops : Reflect.get(t, k)) });
    };
    await prisma.$transaction(
      async (tx) => {
        const sale = await tx.clientPurchase.create({
          data: {
            ...{ id, client_user_id: who, coach_user_id: coach, package_id: pkg, amount_cents: 4900 },
            ...{ status: 'paid' as const, entitlement_active: true, created_at: at },
            ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
          },
        });
        await fanout.onPurchaseEntitled(
          sale,
          { entrypoint: 'in_app_hosted', coachId: coach, clientId: who, purchaseTime: at },
          as(tx),
        );
      },
      { timeout: 20_000 },
    );
    await settled();
  };

  it('6: a purchase undone after the send and played again: one message, one ring, one card, the first name of that send', async () => {
    const pkg = await newPackage();
    const piece = await add(pkg, { text: 'Hi {first name}, how are you?', thing: 'check_in' });
    const maya = await person('Maya Lopez', kim);
    const id = randomUUID();
    await expect(play(maya, pkg, id, true)).rejects.toThrow('division by zero');
    expect([await chat(maya), await prisma.clientPurchase.count({ where: { id } })]).toEqual([
      ['Hi Maya, how are you?'],
      0,
    ]);
    await prisma.user.update({ where: { id: maya }, data: { name: 'May Lopez' } });
    await play(maya, pkg, id, false);
    const [only, ...more] = await messages(maya);
    expect([only.body, only.card?.ref_id, more.length, rings(maya).length, await inbox(maya)]).toEqual([
      'Hi Maya, how are you?',
      piece,
      0,
      1,
      ['message_received'],
    ]);
    expect((await rowsOf(id)).map((r) => [r.status, r.materialised_ref])).toEqual([['fired', only.id]]);
  });

  it('2: rows of two clients handed on in the same instant, forty times: each the own name', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hey {first name}, {name}! Today', day: 1 });
    const who = await Promise.all(
      Array.from({ length: 40 }, (_, i) => person(`Name${i} Last`, kim)),
    );
    const rows: ScheduledDrop[] = [];
    for (const w of who) rows.push(...(await rowsOf(await buy(w, pkg))));
    const locked_at = new Date();
    await prisma.scheduledDrop.updateMany({
      where: { id: { in: rows.map((r) => r.id) } },
      data: { status: 'dispatching', locked_at },
    });
    const w2 = stub<{ dispatch(row: ScheduledDrop, now: Date): Promise<string> }>(cron);
    const out = await Promise.all(rows.map((r) => w2.dispatch({ ...r, status: 'dispatching' }, clock(1, 10))));
    expect(new Set(out)).toEqual(new Set(['delivered']));
    for (const [i, w] of who.entries()) expect(await chat(w)).toEqual([`Hey Name${i}, Name${i}! Today`]);
  });

  it('5: a push to 45 clients at once: own name, one message, one ring; what it costs inside its transaction', async () => {
    const pkg = await newPackage();
    const who = await Promise.all(Array.from({ length: 45 }, (_, i) => person(`P${i} Last`, kim)));
    for (const w of who) {
      const id = randomUUID();
      await prisma.clientPurchase.create({
        data: {
          ...{ id, client_user_id: w, coach_user_id: kim, package_id: pkg, amount_cents: 4900 },
          ...{ status: 'paid' as const, entitlement_active: true },
          ...{ stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` },
        },
      });
    }
    const cost: string[] = [];
    for (const [label, piece] of [
      ['plain text, no name', { text: 'Rest today.' }],
      ['with the name', { text: 'Rest today, {first name}.' }],
      ['a check-in with the name', { text: 'How was it, {first name}?', thing: 'check_in' }],
    ] as Array<[string, Piece]>) {
      const id = await add(pkg, piece);
      let n = 0;
      let inTx = true;
      const watched = new PrismaService({
        datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
        log: [{ emit: 'event', level: 'query' }],
      } as never);
      (watched as never as { $on(e: 'query', f: () => void): void }).$on('query', () => {
        if (inTx) n += 1;
      });
      const m = new MessagingService(watched, supabase, analytics, ptm, stub<never>({ emit: async () => undefined }), audit, ai);
      const sc = new SubCoachScopeService(watched);
      const reg = new AssignableAssetResolverRegistry([
        new AutoMessageAssetResolver(m, new ResolverSubCoachScope(sc), watched),
      ]);
      const push = new PackagePushService(watched, packages, reg, notifications);
      const began = Date.now();
      const res = await push.pushContentToExistingBuyers(kim, pkg, id, {
        ...{ audience: 'all', mode: 'push_existing', notify: true, fireAt: new Date() },
      } as never);
      inTx = false;
      cost.push(`${label}: ${res.scheduled} clients, ${n} statements (${(n / 45).toFixed(1)} each), ${Date.now() - began} ms`);
      await watched.$disconnect();
    }
    say(`COST ${cost.join(' | ')}`);
    const all = await Promise.all(who.map(chat));
    expect(all).toEqual(who.map((_, i) => ['Rest today.', `Rest today, P${i}.`, `How was it, P${i}?`]));
  }, 60_000);

  it('2: a long text full of names, a name with an emoji at the cut, a name of odd signs: the purchase stands', async () => {
    const reads: string[] = [];
    for (const name of ['x'.repeat(200), `${'y'.repeat(59)}\u{1F600} Last`, "O'Neil $1 $& \\ %s", '<b>Maya</b> L', '\u5c71\u7530 \u592a\u90ce']) {
      const pkg = await newPackage();
      await add(pkg, { text: '{name} '.repeat(285).trim() });
      const w = await person(name, kim);
      const said = await buy(w, pkg).then(
        async () => (await chat(w))[0] ?? 'NOTHING',
        (e: Error) => `UNDONE: ${e.message.slice(0, 200)}`,
      );
      reads.push(`${said.length} letters, begins ${JSON.stringify(said.slice(0, 70))}`);
    }
    say(`ODD ${reads.join(' | ')}`);
    expect(reads.filter((r) => r.includes('UNDONE') || r.includes('NOTHING'))).toEqual([]);
  });

  it('7: both chat pages give the check-in card with its piece; a message of the same package has none', async () => {
    process.env.FEATURE_COACH_BROADCASTS = 'true';
    const pkg = await newPackage();
    const piece = await add(pkg, { text: 'How was it?', thing: 'check_in' });
    await add(pkg, { text: 'Welcome.' });
    const maya = await person('Maya Lopez', kim);
    await buy(maya, pkg);
    const pages = [
      await messaging.listThreadForClient(maya, {}),
      await messaging.listThreadForCoach(kim, maya, {}),
    ] as unknown as Array<Array<{ body: string; card: unknown }> | { items: Array<{ body: string; card: unknown }> }>;
    for (const page of pages) {
      const list = Array.isArray(page) ? page : (Object.values(page).find(Array.isArray) as Array<{ body: string; card: unknown }>);
      const cards = Object.fromEntries(list.map((m) => [m.body, m.card ?? null]));
      expect(cards).toEqual({
        'How was it?': { card_type: 'check_in', ref_id: piece, snapshot: { title: 'Check-in', note: null } },
        'Welcome.': null,
      });
    }
  });

  it('5: what the coach is told when a message with a title fails for good; what a buyer of messages alone reads', async () => {
    const pkg = await newPackage();
    await add(pkg, { title: 'Welcome {first name}', text: 'Hey {first name}', day: 1 });
    const maya = await person('Maya Lopez', kim);
    const sale = await buy(maya, pkg);
    const checkout = stub<CheckoutService>({
      listDropsForBuyer: (who: string, id: string) =>
        CheckoutService.prototype.listDropsForBuyer.call(stub<CheckoutService>({ prisma }), who, id),
    });
    const html = renderThankYouPage(
      await new ThankYouService(prisma, checkout).buildViewModel(`cs_${sale}`),
    );
    const words = html.replace(/<style>[\s\S]*<\/style>/, '').replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ');
    say(`PAGE AFTER PAYING, a package of messages alone: ${words}`);
    await prisma.scheduledDrop.updateMany({
      where: { client_purchase_id: sale },
      data: { attempt_count: 4 },
    });
    const broken = new AssignableAssetResolverRegistry([
      new AutoMessageAssetResolver(
        stub<MessagingService>({ sendAsCoach: async () => { throw new Error('BLOCKED'); } }),
        rscope,
        prisma,
      ),
    ]);
    await new DripDispatcherCron(prisma, broken, notifications).runOnce(clock(1, 11));
    const told = await prisma.notification.findMany({ where: { user_id: kim, kind: 'coach_alert' } });
    say(`COACH ALERT with a title: ${told.map((n) => n.body).join(' / ')}`);
    expect(told).toHaveLength(1);
  });
});
