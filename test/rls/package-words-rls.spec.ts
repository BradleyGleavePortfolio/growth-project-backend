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
import { renderThankYouPage } from '../../src/storefront/thank-you.html';
import { ThankYouService } from '../../src/storefront/thank-you.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { PICKED_21_TO_8 } from '../utils/picked-hours';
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

(DB_URL ? describe : describe.skip)('PACKAGE-WORDS-BE: a package message, live', () => {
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
  type Piece = {
    text?: string;
    title?: string;
    day?: number;
    at?: string;
    type?: string;
    thing?: string;
  };
  const body = ({ text, title, day, at, type = 'auto_message', thing = 'message' }: Piece) => ({
    asset_type: type,
    asset_id: thing,
    cadence_kind: day ? 'relative_to_purchase' : 'immediate',
    cadence_payload: day ? { offset_days: day, ...(at && { at }) } : {},
    ...(text && { display_caption: text }),
    ...(title && { display_title: title }),
  });
  /** Kim adds a piece as the app does: `day` days after the purchase, or right away. */
  const add = async (pkg: string, piece: Piece, coach = kim) =>
    (await contents.attach(coach, coach, pkg, body(piece))).id;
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

  // ACCEPTANCE: printed on main and here before it compares.
  it('the walk: Maya buys a package with a program, a hello and a check-in after 6 days', async () => {
    const own = { coach_id: kim, name: 'Strength base', is_template: true };
    const program = await prisma.workoutProgram.create({
      data: { ...own, owner_user_id: kim, weeks: 1, days_per_week: 1 },
    });
    await prisma.workoutPlan.create({
      data: { ...own, type: 'strength', program_id: program.id, week_index: 0, day_index: 0 },
    });
    const pkg = await newPackage();
    await add(pkg, { type: 'workout_program', thing: program.id, title: 'Strength base' });
    await add(pkg, { text: 'Hi {first name}, good to have you here.' });
    const piece = await add(pkg, { text: 'How was week one?', thing: 'check_in', day: 6 });
    const maya = await person('Maya Lopez', kim);

    const table: string[] = [];
    let seen = 0;
    const step = async (what: string) => {
      const news = (await messages(maya)).slice(seen);
      seen += news.length;
      const said = news.map((m) => {
        const named = m.card?.ref_id === piece ? 'of this piece' : 'of no piece';
        return `"${m.body}"${m.card ? ` with a ${m.card.card_type} card ${named}` : ''}`;
      });
      const rang = rings(maya).map((r) => `${r.kind} ${reads(r.at)}`);
      const list = (await inbox(maya)).sort().join(', ');
      table.push(`${what} | chat: ${said} | phone: ${rang.join(', ')} | inbox: ${list}`);
    };
    const sale = await buy(maya, pkg);
    await step('Maya buys on day 0 at 10:00');
    await tick(clock(0, 10));
    await step('a minute later');
    await tick(clock(6, 10));
    await step('day 6 at 10:00');
    const listed = await CheckoutService.prototype.listDropsForBuyer.call(
      stub<CheckoutService>({ prisma }),
      maya,
      sale,
    );
    table.push(`her Deliverables | ${listed.drops.map((d) => d.asset_type).sort()}`);
    process.stdout.write(table.map((line) => `WALK ${line}\n`).join(''));

    const hello = 'message_received day 0 at 10:00';
    const ready = 'drip_released day 0 at 10:00';
    expect(table).toEqual([
      `Maya buys on day 0 at 10:00 | chat: "Hi Maya, good to have you here." | phone: ${hello} | inbox: message_received`,
      `a minute later | chat:  | phone: ${hello}, ${ready} | inbox: drip_released, message_received`,
      `day 6 at 10:00 | chat: "How was week one?" with a check_in card of this piece | phone: ${hello}, ${ready}, message_received day 6 at 10:00 | inbox: drip_released, message_received, message_received`,
      'her Deliverables | workout_program',
    ]);
  });

  // QUIET-ZERO: the phone rings with it, unless the client picked quiet hours.
  it.each<[string, Partial<typeof PICKED_21_TO_8>, string]>([
    ['the phone rings with it, once', {}, '5:00'],
    ['the phone of who picked quiet hours until 8:00 rings at 8:00, once', PICKED_21_TO_8, '8:00'],
  ])(
    '21: due at 5:00 on the client clock, it is in the chat at 5:00; %s',
    async (_what, hours, rung) => {
      const pkg = await newPackage();
      // PACKAGE-DAYS-BE: the hour is the coach's now, not the one of the purchase.
      await add(pkg, { text: 'Today is a rest day.', day: 1, at: '05:00' });
      const maya = await person('Maya Lopez', kim);
      await prisma.notificationPreferences.update({ where: { user_id: maya }, data: hours });
      await buy(maya, pkg, { at: clock(0, 5) });
      await tick(clock(1, 5));
      const rang = rings(maya).map((r) => `${r.kind} ${reads(r.at)}`);
      expect([await chat(maya), rang, await inbox(maya)]).toEqual([
        ['Today is a rest day.'],
        [`message_received day 1 at ${rung}`],
        ['message_received'],
      ]);
    },
  );

  // Attack a. A worker takes a row, sends, writes the marker (first send only), then the row.
  const took = async (row: ScheduledDrop, marked: boolean) => {
    const purpose = 'auto_message';
    const key = { purpose, purchase_id: row.client_purchase_id, content_id: row.content_id };
    if (row.push_seq === 0 && !marked) {
      await prisma.dripResolverMarker.deleteMany({ where: key });
      await prisma.dripResolverMarker.create({ data: key });
    }
    const locked_at = new Date(clock(1, 10).getTime() - 600_000);
    const data = { status: 'dispatching', locked_at, materialised_ref: null };
    return prisma.scheduledDrop.update({ where: { id: row.id }, data });
  };
  const worker = stub<{ dispatch(row: ScheduledDrop, now: Date): Promise<string> }>(cron);
  const deaths: Array<[string, (row: ScheduledDrop) => Promise<unknown>]> = [
    ['a worker dies after it took the row', (row) => took(row, false)],
    [
      'a worker dies after the send',
      async (row) => {
        await tick(clock(1, 10));
        await took(row, false);
      },
    ],
    [
      'a worker dies before the row is settled',
      async (row) => {
        await tick(clock(1, 10));
        await took(row, true);
      },
    ],
    [
      'two workers hold the row at once',
      async (row) => {
        const taken = await took(row, false);
        await Promise.all([1, 2].map(() => worker.dispatch(taken, clock(1, 10))));
      },
    ],
  ];
  describe.each([0, 1])('16: send number %i of a piece', (push_seq) => {
    it.each(deaths)('%s: one message, one ring', async (_what, dies) => {
      const pkg = await newPackage();
      await add(pkg, { text: 'Today is a rest day.', day: 1 });
      const maya = await person('Maya Lopez', kim);
      const [{ id }] = await rowsOf(await buy(maya, pkg));
      await dies(await prisma.scheduledDrop.update({ where: { id }, data: { push_seq } }));
      await tick(clock(1, 10));
      const [row] = await prisma.scheduledDrop.findMany({ where: { id } });
      expect([await chat(maya), rings(maya).length, await inbox(maya), row.status]).toEqual([
        ['Today is a rest day.'],
        1,
        ['message_received'],
        'delivered',
      ]);
    });
  });

  it('14, attack b: 2,000 letters with ten names, a name alone, a title without a text', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: `${'{first name} '.repeat(10)}${'x'.repeat(1870)}` });
    await add(pkg, { text: '{first name}' });
    await add(pkg, { title: 'Welcome, {first name}.' });
    const maya = await person('Maya Lopez', kim);
    await buy(maya, pkg);
    expect((await chat(maya)).sort()).toEqual([
      'Maya',
      `${'Maya '.repeat(10)}${'x'.repeat(1870)}`,
      'Welcome, Maya.',
    ]);
  });

  it('14, attack b: two clients in one tick and in one push each read their own name', async () => {
    const pkg = await newPackage();
    const piece = await add(pkg, { text: 'Hi {first name}.', day: 1 });
    const [ben, ana] = [await person('Ben Ito', kim), await person('Ana Ruiz', kim)];
    for (const who of [ben, ana]) await buy(who, pkg);
    await tick(clock(1, 10));
    const again = { audience: 'all', mode: 'resend', notify: true, fireAt: new Date() } as const;
    await pushes.pushContentToExistingBuyers(kim, pkg, piece, again);
    // PACKAGE-DAYS-BE: a text on a day leaves by the dispatcher, at its hour of the picked day.
    for (const row of await prisma.scheduledDrop.findMany({
      where: { content_id: piece, push_seq: 1 },
    }))
      await tick(row.fire_at!);
    expect([await chat(ben), await chat(ana)]).toEqual([
      ['Hi Ben.', 'Hi Ben.'],
      ['Hi Ana.', 'Hi Ana.'],
    ]);
    expect([await inbox(ben), await inbox(ana)].flat()).toEqual(Array(4).fill('message_received'));
  });

  it('14, attack c: the database fails while the name is read in a purchase: all of it is undone', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}.' });
    const maya = await person('Maya Lopez', kim);
    /** The purchase's own connection, on which the resolver's read of the name fails. */
    const as = (tx: Prisma.TransactionClient) => {
      const findUnique = (args: Prisma.UserFindUniqueArgs) =>
        args.select?.name && !args.select.id
          ? tx.$queryRawUnsafe('SELECT 1 / 0')
          : tx.user.findUnique(args);
      const user = new Proxy(tx.user, {
        get: (t, k) => (k === 'findUnique' ? findUnique : Reflect.get(t, k)),
      });
      return new Proxy(tx, { get: (t, k) => (k === 'user' ? user : Reflect.get(t, k)) });
    };
    await expect(buy(maya, pkg, { as })).rejects.toThrow('division by zero');
    const sales = () => prisma.clientPurchase.count({ where: { client_user_id: maya } });
    expect([await sales(), await chat(maya)]).toEqual([0, []]);
    await buy(maya, pkg);
    expect([await sales(), await chat(maya)]).toEqual([1, ['Hi Maya.']]);
  });

  it('14, attack c: a client without a name reads "there"', async () => {
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}, good to have you here.' });
    const maya = await person('', kim);
    await buy(maya, pkg);
    expect(await chat(maya)).toEqual(['Hi there, good to have you here.']);
  });

  it('14: a first name of 59 letters and an emoji goes in whole, and the purchase stands', async () => {
    const name = `${'x'.repeat(59)}\u{1F600}`;
    const pkg = await newPackage();
    await add(pkg, { text: 'Hi {first name}.' });
    const maya = await person(`${name}yz Lopez`, kim);
    const sale = await buy(maya, pkg).catch((e: Error) => e.message);
    const sales = await prisma.clientPurchase.findMany({ where: { client_user_id: maya } });
    expect([sales.map((s) => s.id), await chat(maya), rings(maya).length]).toEqual([
      [sale],
      [`Hi ${name}.`],
      1,
    ]);
  });

  it('22: after paying for messages alone the page waits for no item; else it reads as before', async () => {
    const lists = stub<CheckoutService>({ prisma });
    const listDropsForBuyer = CheckoutService.prototype.listDropsForBuyer.bind(lists);
    const pages = new ThankYouService(prisma, stub<CheckoutService>({ listDropsForBuyer }));
    const maya = await person('Maya Lopez', kim);
    const always = ['Thanks for joining Week 1.', '$49.00', 'app to start your deliverables.'];
    const block = 'finalising your deliverables';
    /** The real page after a real purchase, `failed`: with a PDF beside the pieces that could not be given. */
    const shown = async (pieces: Piece[], failed = false) => {
      const pkg = await newPackage();
      for (const piece of pieces) await add(pkg, piece);
      const client_purchase_id = await buy(maya, pkg);
      if (failed) {
        const pdf = { asset_type: 'pdf', asset_id: 'gone', content_id: randomUUID() };
        const how = { cadence_kind: 'immediate', cadence_payload: {}, status: 'failed' };
        await prisma.scheduledDrop.create({ data: { client_purchase_id, ...pdf, ...how } });
      }
      const html = renderThankYouPage(await pages.buildViewModel(`cs_${client_purchase_id}`));
      return [...always, block].filter((part) => html.includes(part));
    };
    const texts = [{ text: 'Hi {first name}.' }, { text: 'How was week one?', day: 6 }];
    expect(await shown(texts)).toEqual(always);
    expect(await shown(texts, true)).toEqual([...always, block]);
    expect(await shown([])).toEqual([...always, block]);
  });

  it('13, attack d: a piece kept before this change goes out filled in, and is put right when it is opened', async () => {
    const pkg = await newPackage();
    const text = 'Hi {client name}, your {plan} is ready. [call me]';
    const old = await prisma.coachPackageContent.create({
      data: { package_id: pkg, ...body({ text }) },
    });
    const maya = await person('Maya Lopez', kim);
    await buy(maya, pkg);
    expect(await chat(maya)).toEqual(['Hi Maya, your {plan} is ready. [call me]']);
    const save = (display_caption: string) =>
      contents.patch(kim, pkg, old.id, { display_caption }).then(
        (row) => row.display_caption,
        (e: { getResponse?: () => { word?: string } }) => e.getResponse?.().word ?? String(e),
      );
    expect([await save(text), await save(text.replace('{plan}', 'plan'))]).toEqual([
      '{plan}',
      'Hi {first_name}, your plan is ready. [call me]',
    ]);
  });

  it('15 pin, attack e: a coach deletes the account: a waiting check-in is canceled, as a text is', async () => {
    const lee = await person('Lee', null);
    const pkg = await newPackage(lee);
    await add(pkg, { text: 'How was week one?', thing: 'check_in', day: 6 }, lee);
    await add(pkg, { text: 'Well done.', day: 6 }, lee);
    const maya = await person('Maya Lopez', lee);
    const sale = await buy(maya, pkg, { coach: lee });
    const gone = { userId: lee, email: `words-${lee}@example.com`, now: new Date() };
    await prisma.$transaction((tx) =>
      executeErasureManifest(tx, { ...gone, tombstoneEmail: `deleted-${lee}` }, []),
    );
    await tick(clock(6, 10));
    expect([(await rowsOf(sale)).map((r) => r.status), await chat(maya)]).toEqual([
      ['canceled', 'canceled'],
      [],
    ]);
  });
});
