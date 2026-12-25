/**
 * LS round 2 on growth-project-backend#1405: names at the cut, the sentence of the refusal typed back, the page after
 * paying in other mixes. The set-up is the one of package-words-rls.spec.ts; the cases are the seat's own.
 */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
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
import { CoachWelcomeService } from '../../src/engagement/coach-welcome.service';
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

(DB_URL ? describe : describe.skip)('LS round 2, live', () => {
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
  const chat = async (who: string) => (await messages(who)).map((m) => m.body ?? '');
  const inbox = async (who: string) =>
    (await prisma.notification.findMany({ where: { user_id: who, channel: 'inapp' } })).map(
      (n) => n.kind,
    );
  const rings = (who: string) => phones.rings.filter((r) => r.who === who);
  const rowsOf = (sale: string) =>
    prisma.scheduledDrop.findMany({ where: { client_purchase_id: sale } });

  beforeAll(() => person('Kim', null, kim));
  afterAll(() => prisma.$disconnect());

  const x = (n: number) => 'x'.repeat(n);
  const FAMILY = '\u{1F468}\u200D\u{1F469}\u200D\u{1F467}\u200D\u{1F466}';
  const names: Array<[string, string]> = [
    ['59 letters', x(59)],
    ['60 letters', x(60)],
    ['61 letters', x(61)],
    ['59 letters and an emoji', `${x(59)}\u{1F600}`],
    ['60 letters and an emoji', `${x(60)}\u{1F600}`],
    ['58 letters and a joined emoji', `${x(58)}${FAMILY}`],
    ['59 letters and a letter with a mark of its own', `${x(59)}e\u0301yz`],
    ['59 letters and a flag', `${x(59)}\u{1F1E8}\u{1F1E6}`],
    ['59 letters and a thumb with a skin tone', `${x(59)}\u{1F44D}\u{1F3FD}`],
    ['59 letters and a key', `${x(59)}1\uFE0F\u20E3`],
    ['59 emoji', '\u{1F600}'.repeat(59)],
    ['61 emoji', '\u{1F600}'.repeat(61)],
    ['20 joined emoji', FAMILY.repeat(20)],
    ['61 signs outside the first plane', '\u{20BB7}'.repeat(61)],
    ['a letter with 80 marks', `a${'\u0301'.repeat(80)}`],
  ];
  const cut = (name: string) => Array.from(name).slice(0, 60).join('');
  const HALF = /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|\uFFFD/;

  it('A1: every name at the cut: a purchase, a tick and one push to all of them', async () => {
    const pkg = await newPackage();
    const now = await add(pkg, { text: 'Hi {first name}.' });
    await add(pkg, { text: '{First Name}, how was day one?', thing: 'check_in', day: 1 });
    const who: string[] = [];
    for (const [, name] of names) {
      const id = await person(`${name} Lopez`, kim);
      who.push(id);
      await buy(id, pkg);
    }
    await tick(clock(1, 10));
    const again = { audience: 'all', mode: 'resend', notify: true, fireAt: new Date() } as const;
    await pushes.pushContentToExistingBuyers(kim, pkg, now, again);
    await settled();
    const got = [];
    for (const [n, id] of who.entries()) {
      const said = await chat(id);
      got.push([
        names[n][0],
        said,
        said.some((s) => HALF.test(s)),
        rings(id).length,
        (await inbox(id)).length,
      ]);
    }
    expect(got).toEqual(
      names.map(([what, name]) => [
        what,
        [`Hi ${cut(name)}.`, `${cut(name)}, how was day one?`, `Hi ${cut(name)}.`],
        false,
        3,
        3,
      ]),
    );
  });

  it("A2: every name at the cut, as the client's and as the coach's, in the coach's welcome", async () => {
    const welcome = new CoachWelcomeService(prisma, messaging);
    const who: string[] = [];
    const at = new Date();
    for (const [, name] of names) {
      const coach_id = await person(`${name} Reyes`, null);
      const client_id = await person(`${name} Lopez`, coach_id);
      who.push(client_id);
      const past = new Date(at.getTime() - 3_600_000);
      await prisma.coachWelcomeMessageSetting.create({
        data: { coach_id, enabled: true, enabled_at: new Date(past.getTime() - 1000) },
      });
      await prisma.coachWelcomeMessageJob.create({
        data: { client_id, coach_id, completed_at: past, fire_at: past },
      });
    }
    const stats = await welcome.runOnce(at);
    await settled();
    expect(stats).toEqual(expect.objectContaining({ sent: names.length, retried: 0, failed: 0 }));
    const got = [];
    for (const [n, id] of who.entries()) got.push([names[n][0], await chat(id), rings(id).length]);
    expect(got).toEqual(
      names.map(([what, name]) => [
        what,
        [
          `Hi ${cut(name)}, it's ${cut(name)}. Welcome in. Your plan and targets are ready. Message me here anytime.`,
        ],
        1,
      ]),
    );
  });

  // A coach does what the refusal says, word for word, until the text is saved; then it is sent.
  it.each([
    ['Hey {cleitnname}, go.', 'Hey Maya, go.', 'Hey cleitnname, go.'],
    ['Hey {plan name}, go.', 'Hey Maya, go.', 'Hey plan name, go.'],
    ['Hey {{plan}}, go.', 'Hey Maya, go.', undefined],
    ['Hey [{plan}], go.', 'Hey [Maya], go.', 'Hey [plan], go.'],
    ["{first name's} week", 'Maya week', "first name's week"],
    ['{first\u200Bname} go', 'Maya go', 'first\u200Bname go'],
    ['{\u{1F600}} go', 'Maya go', '\u{1F600} go'],
    ['{a {b} c}', undefined, undefined],
    ['Hi {one} and {two}', 'Hi Maya and Maya', 'Hi one and two'],
    ['Hi {first name}, {two}', 'Hi Maya, Maya', 'Hi Maya, two'],
    ['{Vorname}, los', 'Maya, los', 'Vorname, los'],
    [`{${'y'.repeat(300)}}`, 'Maya', undefined],
  ])(
    'A3: "%s": what the refusal says to write is taken and filled in',
    async (typed, wrote, bare) => {
      const pkg = await newPackage();
      const maya = await person('Maya Lopez', kim);
      const said: string[] = [];
      const follow = async (how: (word: string, sentence: string) => string) => {
        let text = typed;
        for (let i = 0; i < 6; i++) {
          try {
            return await add(pkg, { text });
          } catch (e) {
            const { message, word } = (
              e as { getResponse(): { message: string; word: string } }
            ).getResponse();
            said.push(message);
            expect(text).toContain(word);
            expect(message.startsWith(`${word} cannot be filled in. `)).toBe(true);
            text = text.replace(word, () => how(word, message));
          }
        }
        throw new Error(`never saved: ${text}`);
      };
      // "Write {first name} for ..." is read out of the sentence itself.
      await follow(
        (_word, sentence) => /\. Write (\{[^}]*\}) for/.exec(sentence)?.[1] ?? 'NO WORD',
      );
      await follow((word) => word.slice(1, -1));
      await buy(maya, pkg);
      const got = await chat(maya);
      process.stdout.write(
        `TYPED ${JSON.stringify({ typed: typed.slice(0, 40), said: said.length, got })}\n`,
      );
      expect(got.length).toBe(2);
      if (wrote !== undefined) expect(got).toContain(wrote);
      if (bare !== undefined) expect(got).toContain(bare);
      expect(got.join('')).not.toMatch(/first_name|NO WORD/);
    },
  );

  it('A4: the page after paying in ten mixes', async () => {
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
    const text = { text: 'Hi {first name}.' };
    const later = { text: 'Day two.', day: 2 };
    const card = { text: 'How was week one?', thing: 'check_in', day: 6 };
    const file = { type: 'workout_program', thing: program.id, title: 'Strength base' };
    const plan = {
      billing_type: 'recurring',
      current_period_end: new Date('2027-01-24T20:00:00Z'),
    };
    const mixes: Array<[string, Piece[], object, boolean, string[]]> = [
      ['1 messages alone', [text, later, card], {}, false, []],
      ['2 a check-in alone', [card], {}, false, []],
      ['3 one message, a plan that renews', [text], plan, false, []],
      ['4 one message, free', [text], { amount_cents: 0 }, false, []],
      ['5 one message, sent a day later', [later], {}, true, []],
      [
        '6 messages and a file that waits',
        [text, card, { ...file, day: 3 }],
        {},
        false,
        ['Coming up'],
      ],
      ['7 messages and a file right away, before the tick', [text, file], {}, false, ['Coming up']],
      ['8 messages and a file right away, after it', [text, file], {}, true, ['Unlocked now']],
      ['9 a file alone', [{ ...file, day: 3 }], {}, false, ['Coming up']],
      ['10 nothing', [], {}, false, ['BLOCK']],
    ];
    const got = [];
    for (const [what, pieces, data, ticks] of mixes) {
      const pkg = await newPackage();
      for (const piece of pieces) await add(pkg, piece);
      const sale = await buy(await person('Maya Lopez', kim), pkg);
      await prisma.clientPurchase.update({ where: { id: sale }, data });
      if (ticks) await tick(clock(2, 10));
      const html = renderThankYouPage(await pages.buildViewModel(`cs_${sale}`));
      process.stdout.write(`PAGE ${what} ${Buffer.from(html).toString('base64')}\n`);
      const parts = [...html.matchAll(/<section[^>]*>(?:<h2>([^<]*)<\/h2>)?/g)].map(
        (m) => m[1] ?? 'BLOCK',
      );
      const whole =
        html.includes('Thanks for joining Week 1.') &&
        html.includes('<p class="package">Week 1</p>') &&
        html.includes('app to start your deliverables.') &&
        html.includes('$49.00') === !('amount_cents' in data) &&
        html.includes('Next charge') === 'billing_type' in data &&
        !/undefined|null|NaN|first_name|<ul><\/ul>|Coach message|How was|Hi Maya/.test(html);
      got.push([what, parts, whole]);
    }
    expect(got).toEqual(mixes.map(([what, , , , parts]) => [what, parts, true]));
  });
});
