/**
 * A sale of the web page on the replayed migration chain: a second try of the same web sale gives one workout.
 * Kim (made up) sells "Strong start": a workout and a welcome message, both at once. Maya is Kim's client already and
 * buys it on the web page. The real web checkout, its worker, fan-out, chat and workout builder run on the superuser
 * connection, as the API does; Stripe, the login service and the bell are doubles. The clock is moved.
 * "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { MessagingService } from '../../src/messaging/messaging.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { GuestCheckoutReconciliationService } from '../../src/storefront/guest-checkout-reconciliation.service';
import { GuestCheckoutService } from '../../src/storefront/guest-checkout.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('web-sale-once-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)(
  'a sale of the web page to somebody who is a client already',
  () => {
    const url = DB_URL.replace('connection_limit=1', 'connection_limit=8');
    const prisma = new PrismaService({ datasources: { db: { url } } });
    const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
    const [KIM, MAYA]: string[] = [randomUUID(), randomUUID()];
    const run = randomUUID().slice(0, 8);

    const scope = new SubCoachScopeService(prisma);
    const rscope = new ResolverSubCoachScope(scope);
    const messaging: MessagingService = Reflect.construct(MessagingService, [
      ...[prisma, quiet, quiet, quiet, quiet, quiet, quiet],
    ]);
    const fanout = new PurchaseFanoutService(
      new AssignableAssetResolverRegistry([
        new WorkoutAssetResolver(
          new WorkoutBuilderService(prisma, undefined, scope),
          rscope,
          new ProgramDeliveryService(prisma),
        ),
        new AutoMessageAssetResolver(messaging, rscope, prisma),
      ]),
      undefined,
      undefined,
      prisma,
    );
    /** How many tries still end without a sale. */
    let breaks = 0;
    const handOver = fanout.onPurchaseEntitled.bind(fanout);
    Reflect.set(fanout, 'onPurchaseEntitled', async (...sale: Parameters<typeof handOver>) => {
      await handOver(...sale);
      if (breaks > 0) {
        breaks -= 1;
        throw new Error('not kept');
      }
    });

    const admin = {
      createUser: async () => ({ data: { user: { id: MAYA } }, error: null }),
      generateLink: async () => ({ data: { properties: { action_link: null } }, error: null }),
    };
    const stripe = {
      retrievePaymentIntent: async (id: string) => ({ id, latest_charge: `ch_${id}` }),
      retrieveCharge: async (id: string) => ({ id, receipt_url: null }),
    };
    const web: GuestCheckoutService = Reflect.construct(GuestCheckoutService, [
      ...[prisma, stripe, { getClient: () => ({ auth: { admin } }) }, { get: () => undefined }],
      ...[{ createNotification: async () => undefined }, {}, {}, undefined, undefined, fanout],
    ]);
    Reflect.set(web, 'sendWelcomeEmail', async () => undefined);
    const worker = new GuestCheckoutReconciliationService(prisma, web);

    const later = (minutes: number) => jest.setSystemTime(Date.now() + minutes * 60_000);

    /** Maya's checkout of a package of its own, paid; the page was opened five minutes ago. */
    const paid = async () => {
      const pi = `pi_${randomUUID()}`;
      const { id: plan } = await prisma.workoutPlan.create({
        data: { coach_id: KIM, name: 'Legs', type: 'strength' },
      });
      const { id: pkg } = await prisma.coachPackage.create({
        data: { coach_id: KIM, name: 'Strong start', amount_cents: 4900 },
      });
      const { id: gift } = await prisma.coachPackageContent.create({
        data: { package_id: pkg, asset_type: 'workout_plan', asset_id: plan, cadence_payload: {} },
      });
      await prisma.coachPackageContent.create({
        data: {
          ...{
            package_id: pkg,
            asset_type: 'auto_message',
            asset_id: 'message',
            cadence_payload: {},
          },
          ...{ display_order: 1, display_caption: `Welcome to ${pi}` },
        },
      });
      const { id } = await prisma.guestCheckout.create({
        data: {
          ...{ idempotency_key: pi, stripe_payment_intent_id: pi, stripe_customer_id: `cus_${pi}` },
          ...{ guest_email: `maya-${run}@example.com`, guest_name: 'Maya', package_id: pkg },
          ...{ status: 'paid', created_at: new Date(Date.now() - 5 * 60_000) },
          expires_at: new Date(Date.now() + 86_400_000),
        },
      });
      return { id, pi, plan, pkg, gift };
    };
    type Sale = Awaited<ReturnType<typeof paid>>;
    /** What the sale is, and what Maya has of it. */
    const has = async ({ id, pi, plan, pkg }: Sale) => {
      const row = await prisma.guestCheckout.findUniqueOrThrow({ where: { id } });
      const sales = await prisma.clientPurchase.findMany({
        where: { package_id: pkg },
        include: { scheduled_drops: true },
      });
      const workouts = await prisma.clientWorkoutAssignment.findMany({
        where: { workout_plan_id: plan, client_id: MAYA },
      });
      const messages = await prisma.coachMessage.findMany({ where: { body: `Welcome to ${pi}` } });
      return {
        checkout: row.status,
        sales: sales.map((s) => [s.client_user_id, s.status, s.entitlement_active].join(' ')),
        pieces: sales.flatMap((s) => s.scheduled_drops.map((d) => d.materialised_ref)).sort(),
        handed: [...workouts, ...messages].map((g) => g.id).sort(),
        workouts: workouts.length,
        messages: messages.length,
      };
    };
    const ONCE = { checkout: 'converted', workouts: 1, messages: 1 };
    /** One sale, one workout and one message, and the sale names just these two. */
    const expectOnce = async (sale: Sale) => {
      const all = await has(sale);
      expect(all).toMatchObject({ ...ONCE, sales: [`${MAYA} paid true`] });
      expect(all.pieces).toEqual(all.handed);
    };

    beforeAll(async () => {
      for (const [id, role, coach_id, name] of [
        [KIM, 'coach', null, 'Kim'],
        [MAYA, 'student', KIM, 'Maya'],
      ] as const) {
        const email = `${name.toLowerCase()}-${run}@example.com`;
        await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
      }
      await prisma.connectAccount.create({
        data: { coach_user_id: KIM, stripe_account_id: `acct_${run}` },
      });
    });
    // The clock alone: every timer, and with them the database client, stays real.
    beforeEach(() => {
      jest.useFakeTimers({
        doNotFake: [
          ...(['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'nextTick'] as const),
          ...([
            'setImmediate',
            'clearImmediate',
            'queueMicrotask',
            'performance',
            'hrtime',
          ] as const),
        ],
      });
    });
    afterEach(() => void jest.useRealTimers());
    afterAll(() => prisma.$disconnect());

    it('a second try of the same web sale gives one workout and one welcome message', async () => {
      const sale = await paid();
      breaks = 1;
      await web.finishPaidCheckout(sale.pi);
      expect(await has(sale)).toMatchObject({ checkout: 'conversion_failed_retryable', sales: [] });
      later(2);
      await worker.run();
      await expectOnce(sale);
    });

    it('so do a third and a fourth', async () => {
      const sale = await paid();
      breaks = 3;
      await web.finishPaidCheckout(sale.pi);
      for (let i = 0; i < 3; i += 1) {
        later(2);
        await worker.run();
      }
      await expectOnce(sale);
    });

    it('a try waits for its turn, and the sale is delivered once', async () => {
      const sale = await paid();
      await prisma.workoutBuilderIdempotencyKey.create({
        data: {
          user_id: KIM,
          route_key: `workout-builder:assignPlan:${sale.plan}`,
          idempotency_key: `drip:workout:p=${sale.id}:c=${sale.gift}`,
          status: 'in_progress',
        },
      });
      await worker.run();
      expect(await has(sale)).toMatchObject({
        ...{ checkout: 'conversion_failed_retryable', sales: [], workouts: 0 },
      });
      later(2);
      await worker.run();
      await expectOnce(sale);
    });

    it('pin: two tries at the same moment', async () => {
      const sale = await paid();
      await Promise.all([web.finishPaidCheckout(sale.pi), web.reconcilePaidCheckout(sale.id)]);
      await expectOnce(sale);
      later(2);
      await worker.run();
      await expectOnce(sale);
    });

    it('pin: a sale that is there already is found, and nothing is given again', async () => {
      const sale = await paid();
      await web.finishPaidCheckout(sale.pi);
      await expectOnce(sale);
      await prisma.guestCheckout.update({ where: { id: sale.id }, data: { status: 'paid' } });
      await web.reconcilePaidCheckout(sale.id);
      await expectOnce(sale);
    });
  },
);
