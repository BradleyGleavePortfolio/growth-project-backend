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
import { renderWelcomeMessage } from '../../src/engagement/welcome-template';
import { renderThankYouPage } from '../../src/storefront/thank-you.html';
import { ThankYouService } from '../../src/storefront/thank-you.service';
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

  const say = (what: string, v: unknown) =>
    process.stdout.write(`LO2 ${what} | ${JSON.stringify(v)}\n`);

  // The coach reads the refusal and does what it says, word for word, until it is saved.
  const obey = async (
    typed: string,
    save: (text: string) => Promise<unknown>,
    hand: (w: string) => string,
  ) => {
    const heard: string[] = [];
    let text = typed;
    for (let i = 0; i < 5; i += 1) {
      try {
        await save(text);
        return { text, heard };
      } catch (e) {
        const said = (e as { getResponse(): { message: string } }).getResponse().message;
        heard.push(said);
        const [, wrong, write] =
          /^(\{[^{}]+\}) cannot be filled in\. Write (\{[^{}]+\}) for the client's name, or take the brackets out\.$/s.exec(
            said,
          ) ?? [];
        if (!wrong) throw new Error(`no way out in: ${said}`);
        text = wrong.includes('plan')
          ? text.replace(wrong, wrong.slice(1, -1))
          : text.replace(wrong, hand(write));
      }
    }
    throw new Error('never saved');
  };
  const hands: Array<[string, (w: string) => string]> = [
    ['as it says', (w) => w],
    ['with the capital an iPhone puts', (w) => w.replace('{f', '{F')],
    ['with a blank inside', (w) => w.replace('{', '{ ').replace('}', ' }')],
  ];
  const wrongs: Array<[string, string]> = [
    ['Hey {cleitnname}, good to have you.', 'Hey Maya, good to have you.'],
    ['Hey {{clent name}}.', 'Hey Maya.'],
    ["Hey {client's name}.", 'Hey Maya.'],
    ['Hey {CLIENTS NAME}.', 'Hey Maya.'],
    ['Your {plan name} is ready, {cleitnname}.', 'Your plan name is ready, Maya.'],
  ];
  it.each(hands)(
    'LO-R2 1: the refusal obeyed %s is saved and filled in, text and title, new and changed',
    async (_how, hand) => {
      const out: string[] = [];
      for (const [typed, want] of wrongs) {
        for (const where of ['display_caption', 'display_title'] as const) {
          for (const way of ['attach', 'patch'] as const) {
            const pkg = await newPackage();
            let save: (t: string) => Promise<unknown>;
            if (way === 'attach') {
              save = (t) => contents.attach(kim, kim, pkg, { ...body({}), [where]: t });
            } else {
              const id = await add(
                pkg,
                where === 'display_caption' ? { text: 'old' } : { title: 'old' },
              );
              save = (t) => contents.patch(kim, pkg, id, { [where]: t });
            }
            const { heard } = await obey(typed, save, hand);
            if (way === 'attach' && where === 'display_caption') say('refusal', heard);
            const maya = await person('Maya Lopez', kim);
            await buy(maya, pkg);
            out.push(
              ...(await chat(maya)).map((m) => (m === want ? 'ok' : `${where} ${way}: ${m}`)),
            );
          }
        }
      }
      expect(out).toEqual(Array(20).fill('ok'));
    },
  );

  const x59 = 'x'.repeat(59);
  const family = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}';
  const NAMES: Array<[string, string, string]> = [
    ['200 letters', 'x'.repeat(200), 'x'.repeat(60)],
    ['60 letters', 'x'.repeat(60), 'x'.repeat(60)],
    ['59 and an emoji and more', `${x59}\u{1F600}yz`, `${x59}\u{1F600}`],
    ['60 and an emoji', `${x59}x\u{1F600}`, `${x59}x`],
    ['80 emoji', '\u{1F600}'.repeat(80), '\u{1F600}'.repeat(60)],
    ['40 emoji, 80 half characters', '\u{1F600}'.repeat(40), '\u{1F600}'.repeat(40)],
    ['59 and a family joined', `${x59}${family}`, `${x59}\u{1F468}`],
    ['58 and a family joined', `${'x'.repeat(58)}${family}`, `${'x'.repeat(58)}\u{1F468}\u200D`],
    ['59 and a flag', `${x59}\u{1F1FA}\u{1F1F8}`, `${x59}\u{1F1FA}`],
    ['59 and a skin tone', `${x59}\u{1F44D}\u{1F3FD}`, `${x59}\u{1F44D}`],
    ['59, e and its mark', `${x59}e\u0301s`, `${x59}e`],
    ['58, e and its mark', `${'x'.repeat(58)}e\u0301s`, `${'x'.repeat(58)}e\u0301`],
    ['200 marks on one letter', `Z${'\u0301'.repeat(200)}`, `Z${'\u0301'.repeat(59)}`],
    [
      'signs beyond the first plane',
      '\u{20BB7}\u{29E3D}'.repeat(40),
      '\u{20BB7}\u{29E3D}'.repeat(30),
    ],
    ['a short name with a family', `Maya${family}`, `Maya${family}`],
    ['a short name with a mark', 'Ame\u0301lie', 'Ame\u0301lie'],
  ];
  it('LO-R2 4: names at the cut, in the purchase, at the tick, in one push to all, in the welcome', async () => {
    const pkg = await newPackage();
    const piece = await add(pkg, { text: 'Hi {first name}.' });
    await add(pkg, { text: 'Day two, {first name}.', day: 1 });
    const who: string[] = [];
    const bad: string[] = [];
    for (const [, name] of NAMES) {
      const id = await person(`${name} Lopez`, kim);
      who.push(id);
      await buy(id, pkg).catch((e: Error) => bad.push(e.message.slice(-160)));
    }
    await tick(clock(1, 10));
    const again = { audience: 'all', mode: 'resend', notify: true, fireAt: new Date() } as const;
    const told = await pushes
      .pushContentToExistingBuyers(kim, pkg, piece, again)
      .catch((e: Error) => e.message);
    await settled();
    say('push', told);
    const got: unknown[] = [];
    const want: unknown[] = [];
    for (const [i, [what, name, cut]] of NAMES.entries()) {
      got.push([what, await chat(who[i]), rings(who[i]).length, (await inbox(who[i])).length]);
      want.push([what, [`Hi ${cut}.`, `Day two, ${cut}.`, `Hi ${cut}.`], 3, 3]);
      got.push(
        renderWelcomeMessage(null, { clientName: `${name} Lopez`, coachName: `${name} Kim` }),
      );
      want.push(
        `Hi ${cut}, it's ${cut}. Welcome in. Your plan and targets are ready. Message me here anytime.`,
      );
    }
    say(
      'names',
      NAMES.map(([what, , cut], i) => [
        what,
        Array.from(cut).length,
        JSON.stringify(got[2 * i]).includes(cut),
      ]),
    );
    expect(bad).toEqual([]);
    expect(got).toEqual(want);
  });

  it('LO-R2 3: the page after paying, drawn whole', async () => {
    const lists = stub<CheckoutService>({ prisma });
    const listDropsForBuyer = CheckoutService.prototype.listDropsForBuyer.bind(lists);
    const pages = new ThankYouService(prisma, stub<CheckoutService>({ listDropsForBuyer }));
    const own = { coach_id: kim, name: 'Strength base', is_template: true };
    const program = await prisma.workoutProgram.create({
      data: { ...own, owner_user_id: kim, weeks: 1, days_per_week: 1 },
    });
    await prisma.workoutPlan.create({
      data: { ...own, type: 'strength', program_id: program.id, week_index: 0, day_index: 0 },
    });
    const html = async (sale: string) =>
      renderThankYouPage(await pages.buildViewModel(`cs_${sale}`));
    const plain = (page: string) =>
      page
        .replace(/^[\s\S]*<body>|<\/body>[\s\S]*$/g, '')
        .replace(/<[^>]+>/g, '\n')
        .replace(/\s*\n\s*/g, ' / ')
        .trim();
    const sold = async (pieces: Piece[], more: object = {}) => {
      const pkg = await newPackage();
      for (const p of pieces) await add(pkg, p);
      const maya = await person('Maya Lopez', kim);
      const sale = await buy(maya, pkg);
      if (Object.keys(more).length)
        await prisma.clientPurchase.update({ where: { id: sale }, data: more });
      return sale;
    };
    const hi: Piece = { text: 'Hi {first name}.' };
    const later: Piece = { text: 'How was week one?', day: 6 };
    const checkin: Piece = { text: 'How was week one?', day: 6, thing: 'check_in' };
    const file = (day?: number): Piece => ({
      type: 'workout_program',
      thing: program.id,
      title: 'Strength base',
      day,
    });
    const cases: Record<string, string> = {
      'messages alone': await sold([hi, later]),
      'one message, sent': await sold([hi]),
      'one check-in that waits': await sold([checkin]),
      'messages alone, a plan that renews': await sold([hi, later], {
        billing_type: 'recurring',
        current_period_end: new Date('2027-01-24T20:00:00Z'),
      }),
      'messages and a program that waits': await sold([hi, later, file(3)]),
      'messages and a program right away': await sold([hi, file()]),
      'a program that waits, no message': await sold([file(3)]),
      'nothing at all': await sold([]),
    };
    const drawn: Record<string, string> = {};
    for (const [what, sale] of Object.entries(cases)) {
      drawn[what] = await html(sale);
      say(`page, ${what}`, plain(drawn[what]));
    }
    const block = /\n?\s*<section class="block calm">.*?<\/section>/;
    const waits = (p: string) => p.includes('finalising your deliverables');
    expect(
      Object.entries(drawn)
        .filter(([, p]) => waits(p))
        .map(([w]) => w),
    ).toEqual(['nothing at all']);
    const bare = (p: string) => p.replace(block, '').replace(/\s+/g, ' ');
    expect(bare(drawn['messages alone'])).toBe(bare(drawn['nothing at all']));
    expect(drawn['messages and a program that waits']).toMatch(/Coming up[\s\S]*Strength base/);
    for (const p of Object.values(drawn))
      expect(p).not.toMatch(/Hi |week one|undefined|null|\{first/);

    // The coach adds a program to that same purchase later: it stands on the page then.
    const sale = cases['one message, sent'];
    const row = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: sale } });
    const id = await add(row.package_id, file());
    const now = {
      audience: 'all',
      mode: 'push_existing',
      notify: true,
      fireAt: new Date(),
    } as const;
    await pushes
      .pushContentToExistingBuyers(kim, row.package_id, id, now)
      .catch((e: Error) => say('push of a program', e.message));
    await settled();
    say('page, one message and then a program from the coach', plain(await html(sale)));
    expect(await html(sale)).toMatch(/Strength base/);
  });
});
