/**
 * PACKAGE-PIECES-KEPT-BE: a client who bought gets every piece the package promised at the purchase,
 * in that order, once, whatever the coach changes later; a day plan without a meal is refused; an
 * archived day plan does not undo a paid purchase. Coach Kim, clients Ana, Ben and Cleo (made up).
 * The real services end to end on the replayed migration chain, as the API runs them: Kim's edits go
 * through PackageContentsService and RealMealPlansService, a purchase is a row written here and the
 * real fan-out on it (no Stripe), a finish is the real completeAssignment with the real drip trigger,
 * and a "tick" is one run of the real dispatcher. `holds` reads what truly reached the client: the
 * assignments and messages themselves, a second copy shows twice.
 * "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import type { Prisma } from '@prisma/client';
import type { AuditService } from '../../src/audit/audit.service';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import type { CreateNotificationInput } from '../../src/notifications/notifications.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { MealPlanAssetResolver } from '../../src/packages/asset-resolvers/meal-plan.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { DripTriggerService } from '../../src/packages/drip-trigger.service';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagesService } from '../../src/packages/packages.service';
import {
  PurchaseFanoutService,
  type FanoutContext,
} from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('package-pieces-kept-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)(
  'PACKAGE-PIECES-KEPT-BE: a client who bought gets every piece',
  () => {
    const prisma = new PrismaService({
      datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
    });
    const told: CreateNotificationInput[] = [];
    const notifications = stub<never>({
      createNotification: async (n: CreateNotificationInput) => {
        told.push(n);
        return null;
      },
      sendPush: async () => null,
    });
    const scope = new SubCoachScopeService(prisma);
    const rscope = new ResolverSubCoachScope(scope);
    const quiet = new Proxy(
      {},
      { get: (_t, p) => (p === 'then' ? undefined : async () => undefined) },
    );
    const realtime = {
      channel: () => ({ httpSend: async () => ({ success: true }) }),
      removeChannel: async () => 'ok',
    };
    const supabase = Object.assign(Object.create(SupabaseService.prototype) as SupabaseService, {
      getClient: () => realtime,
    });
    const messaging = new MessagingService(
      prisma,
      supabase,
      ...stub<[never, never, never, never, never]>(Array(5).fill(quiet)),
    );
    const workouts = new WorkoutBuilderService(prisma, new DripTriggerService(prisma), scope);
    const registry = new AssignableAssetResolverRegistry([
      new MealPlanAssetResolver(prisma, rscope),
      new WorkoutAssetResolver(workouts, rscope, new ProgramDeliveryService(prisma)),
      new AutoMessageAssetResolver(messaging, rscope, prisma),
    ]);
    const contents = new PackageContentsService(
      prisma,
      new PackagesService(prisma, scope),
      scope,
      stub<AuditService>({ write: async () => undefined }),
    );
    const meals = new RealMealPlansService(prisma);
    const fanout = new PurchaseFanoutService(registry, undefined, notifications, prisma);
    const cron = new DripDispatcherCron(prisma, registry, notifications);
    const kim = randomUUID();
    let meal = '';

    const person = async (
      name: string,
      coach_id: string | null,
      id: string = randomUUID(),
      db: Prisma.TransactionClient = prisma,
    ) => {
      const role = id === kim ? 'coach' : 'student';
      await db.user.create({
        data: { id, supabase_id: id, email: `kept-${id}`, name, role, coach_id },
      });
      return id;
    };
    const workout = async (name: string) =>
      (await prisma.workoutPlan.create({ data: { coach_id: kim, name, type: 'strength' } })).id;
    const dayPlan = async (name: string, withMeal: boolean) =>
      (await meals.createPlan(kim, {
        name,
        slots: withMeal ? [{ meal_template_id: meal, slot_label: 'lunch' }] : [],
      }))!.id;
    const newPackage = async (name: string) =>
      (await prisma.coachPackage.create({ data: { coach_id: kim, name, amount_cents: 4900 } })).id;
    const NOW = 'immediate';
    const DONE = 'on_completion';
    /** Kim adds a piece as the app does: On completion is sent as {}. A message's asset id is only a placeholder. */
    const add = async (pkg: string, type: string, asset: string, when: string, title: string) =>
      (
        await contents.attach(kim, kim, pkg, {
          asset_type: type,
          asset_id: asset,
          cadence_kind: when,
          cadence_payload: {},
          display_title: title,
          ...(type === 'auto_message' && { display_caption: title }),
        })
      ).id;
    /** The package of the job: A Leg day (right away), B Arm day (On completion), M the message (On completion). */
    const chain = async () => {
      const pkg = await newPackage('Strong start');
      const work = { A: await workout('Leg day'), B: await workout('Arm day') };
      const A = await add(pkg, 'workout_plan', work.A, NOW, 'Leg day');
      const B = await add(pkg, 'workout_plan', work.B, DONE, 'Arm day');
      const M = await add(pkg, 'auto_message', 'message', DONE, 'Well done');
      return { pkg, work, piece: { A, B, M } };
    };

    type Way = {
      entrypoint: FanoutContext['entrypoint'];
      source?: string;
      before?: (tx: Prisma.TransactionClient) => Promise<unknown>;
    };
    const inApp: Way = { entrypoint: 'in_app_hosted' };
    /** The purchase: its row and the fan-out in one transaction, then the alerts after the commit. */
    const buy = async (who: string, pkg: string, { entrypoint, source, before }: Way = inApp) => {
      const id = randomUUID();
      await prisma.$transaction(
        async (tx) => {
          await before?.(tx);
          const purchase = await tx.clientPurchase.create({
            data: {
              id,
              client_user_id: who,
              coach_user_id: kim,
              package_id: pkg,
              status: 'paid',
              entitlement_active: true,
              amount_cents: source ? 0 : 4900,
              source,
              // The mark of a grant that somebody joined with.
              ...(source ? { grant_metadata: { new_client: true } } : {}),
              stripe_checkout_session_id: `cs_${id}`,
              idempotency_key: `idem-${id}`,
            },
          });
          await fanout.onPurchaseEntitled(
            purchase,
            { entrypoint, coachId: kim, clientId: who, purchaseTime: new Date() },
            tx,
          );
        },
        { timeout: 20_000 },
      );
      fanout.flushAlerts(id);
      await new Promise((r) => setTimeout(r, 20));
      return id;
    };
    /** The payment service tells the same purchase again. */
    const again = async (id: string, who: string) => {
      await prisma.$transaction(
        (tx) =>
          fanout.onPurchaseEntitled(
            { id },
            { entrypoint: 'in_app_hosted', coachId: kim, clientId: who },
            tx,
          ),
        { timeout: 20_000 },
      );
      fanout.flushAlerts(id);
    };
    const tick = () => cron.runOnce(new Date(Date.now() + 1000));
    /** The client finishes a workout they hold, on their phone; `key` again is the same finish sent twice. */
    const finish = async (who: string, plan: string, key: string = randomUUID()) => {
      const day = await prisma.clientWorkoutAssignment.findFirst({
        where: { client_id: who, workout_plan_id: plan },
      });
      return day
        ? workouts.completeAssignment(who, day.id, { idempotency_key: key }).then(() => 'finished')
        : 'not there to finish';
    };
    /** Everything that truly reached the client, by name; a second copy shows twice. */
    const holds = async (who: string) =>
      [
        ...(
          await prisma.clientWorkoutAssignment.findMany({
            where: { client_id: who },
            include: { workout_plan: true },
          })
        ).map((a) => a.workout_plan.name),
        ...(
          await prisma.dailyMealPlanAssignment.findMany({
            where: { client_id: who },
            include: { daily_meal_plan: true },
          })
        ).map((a) => a.daily_meal_plan.name),
        ...(await prisma.coachMessage.findMany({ where: { client_id: who } })).map(
          (m) => m.body ?? '',
        ),
      ].sort();
    /** Each row of the purchase: its title and where it stands. */
    const rows = async (id: string) =>
      Object.fromEntries(
        (await prisma.scheduledDrop.findMany({ where: { client_purchase_id: id } })).map((d) => [
          d.display_title ?? '',
          ['fired', 'delivered'].includes(d.status)
            ? 'there'
            : d.status !== 'pending'
              ? d.status
              : d.fire_at
                ? 'due'
                : 'waits',
        ]),
      );
    /** What Kim reads in the app about this purchase. */
    const kimHears = (id: string) =>
      told
        .filter((n) => n.user_id === kim && n.channel === 'inapp')
        .filter((n) => [n.payload?.purchase_id, n.payload?.client_purchase_id].includes(id))
        .map((n) => n.body);
    const refusal = (call: Promise<unknown>) =>
      call.then(
        () => 'added',
        (e: { getResponse?: () => { message?: string } }) =>
          e.getResponse?.()?.message ?? String(e),
      );
    const count = (pkg: string) =>
      prisma.coachPackageContent.count({ where: { package_id: pkg, removed_at: null } });
    const SENTENCE =
      'This day plan has no meals yet. Add at least one meal before adding it to a package.';

    beforeAll(async () => {
      await person('Kim', null, kim);
      meal = (
        await meals.createTemplate(kim, {
          name: 'Rice bowl',
          calories_kcal: 600,
          protein_g: 40,
          carbs_g: 70,
          fats_g: 15,
        })
      ).id;
    });
    afterAll(() => prisma.$disconnect());

    type Chain = Awaited<ReturnType<typeof chain>>;
    const changes: Array<[string, (c: Chain) => Promise<unknown>]> = [
      ['takes Leg day out', ({ pkg, piece }) => contents.softDelete(kim, pkg, piece.A)],
      [
        'takes Leg day out and pushes Arm day to those who bought',
        async ({ pkg, piece }) => {
          await contents.softDelete(kim, pkg, piece.A);
          await contents.pushToExisting(kim, pkg, piece.B, { push: true });
        },
      ],
      ['takes Arm day out', ({ pkg, piece }) => contents.softDelete(kim, pkg, piece.B)],
      [
        'puts the message first',
        ({ pkg, piece }) =>
          contents.reorder(kim, pkg, { content_ids: [piece.M, piece.A, piece.B] }),
      ],
      [
        'swaps Leg day and Arm day',
        ({ pkg, piece }) => contents.patch(kim, pkg, piece.B, { display_order: 0 }),
      ],
    ];
    it.each(changes)(
      'Kim %s after Ana bought: every finish sends exactly the next piece, once',
      async (_what, change) => {
        const c = await chain();
        const ana = await person('Ana', kim);
        const sale = await buy(ana, c.pkg);
        const seen = [await holds(ana)];
        await change(c);
        await again(sale, ana);
        for (const plan of [c.work.A, c.work.B]) {
          await finish(ana, plan);
          await tick();
          seen.push(await holds(ana));
        }
        await tick();
        seen.push(await holds(ana));
        const all = ['Arm day', 'Leg day', 'Well done'];
        expect(seen).toEqual([['Leg day'], ['Arm day', 'Leg day'], all, all]);
      },
    );

    it('pin: a second client who bought too and has not finished keeps waiting', async () => {
      const c = await chain();
      const [ana, ben] = [await person('Ana', kim), await person('Ben', kim)];
      await buy(ana, c.pkg);
      const bens = await buy(ben, c.pkg);
      await contents.softDelete(kim, c.pkg, c.piece.A);
      await finish(ana, c.work.A);
      await tick();
      expect([await holds(ben), await rows(bens)]).toEqual([
        ['Leg day'],
        { 'Leg day': 'there', 'Arm day': 'waits', 'Well done': 'waits' },
      ]);
    });

    it('pin: a client who buys after Arm day was taken out gets the message at the finish of Leg day', async () => {
      const c = await chain();
      await contents.softDelete(kim, c.pkg, c.piece.B);
      const ben = await person('Ben', kim);
      await buy(ben, c.pkg);
      await finish(ben, c.work.A);
      await tick();
      expect(await holds(ben)).toEqual(['Leg day', 'Well done']);
    });

    // PACKAGE-DAYS-BE takes this corner along (the DECISION on the job above): nobody can finish a message.
    it('a piece behind a message: Mid day is out, Ben buys, the message goes out too, Ben finishes Leg day: Arm day arrives', async () => {
      const pkg = await newPackage('Strong start');
      const [leg, mid, arm] = [
        await workout('Leg day'),
        await workout('Mid day'),
        await workout('Arm day'),
      ];
      await add(pkg, 'workout_plan', leg, NOW, 'Leg day');
      const hello = await add(pkg, 'auto_message', 'message', NOW, 'Welcome');
      const middle = await add(pkg, 'workout_plan', mid, DONE, 'Mid day');
      await add(pkg, 'workout_plan', arm, DONE, 'Arm day');
      await contents.softDelete(kim, pkg, middle);
      const ben = await person('Ben', kim);
      await buy(ben, pkg);
      await contents.softDelete(kim, pkg, hello);
      await finish(ben, leg);
      await tick();
      expect(await holds(ben)).toEqual(['Arm day', 'Leg day', 'Welcome']);
    });

    it('pin: a finish sent twice sends nothing twice', async () => {
      const c = await chain();
      const ana = await person('Ana', kim);
      await buy(ana, c.pkg);
      const key = randomUUID();
      for (let i = 0; i < 2; i++) {
        await finish(ana, c.work.A, key);
        await tick();
      }
      expect(await holds(ana)).toEqual(['Arm day', 'Leg day']);
    });

    // The trigger's rule for a named piece is on main today, so a release without this change reads the rows
    // of this one rightly. The names are written by hand here, so the case is green on main.
    it('pin: the way back, the trigger as it is on main reads rows that name the piece before them', async () => {
      const c = await chain();
      const ana = await person('Ana', kim);
      const sale = await buy(ana, c.pkg);
      for (const [content_id, before] of [
        [c.piece.B, c.piece.A],
        [c.piece.M, c.piece.B],
      ]) {
        await prisma.scheduledDrop.updateMany({
          where: { client_purchase_id: sale, content_id },
          data: { cadence_payload: { depends_on_content_id: before } },
        });
      }
      await contents.softDelete(kim, c.pkg, c.piece.A);
      await finish(ana, c.work.A);
      await tick();
      expect(await holds(ana)).toEqual(['Arm day', 'Leg day']);
    });

    const ways: Array<[string, (id: string) => Way]> = [
      ['in the app, joining Kim by it', () => inApp],
      [
        'as a guest',
        (id) => ({ entrypoint: 'storefront_guest', before: (tx) => person('Cleo', kim, id, tx) }),
      ],
      [
        'with a free code',
        (id) => ({
          entrypoint: 'invite_grant',
          source: 'invite_grant:free',
          before: (tx) => tx.user.update({ where: { id }, data: { coach_id: kim } }),
        }),
      ],
    ];
    it.each(ways)(
      'a package with an archived day plan, bought %s: the purchase stands and the rest arrives',
      async (_how, wayOf) => {
        const pkg = await newPackage('Full week');
        await add(pkg, 'workout_plan', await workout('Run day'), NOW, 'Run day');
        const plan = await dayPlan('Rest day food', true);
        await add(pkg, 'meal_plan', plan, NOW, 'Rest day food');
        await add(pkg, 'workout_plan', await workout('Swim day'), NOW, 'Swim day');
        await add(pkg, 'auto_message', 'message', NOW, 'Welcome');
        await meals.archivePlan(kim, plan);
        const cleo = randomUUID();
        const way = wayOf(cleo);
        if (way.entrypoint !== 'storefront_guest') await person('Cleo', null, cleo);

        const sale = await buy(cleo, pkg, way);
        const access = async () => [
          (await prisma.clientPurchase.findUniqueOrThrow({ where: { id: sale } }))
            .entitlement_active,
          (await prisma.user.findUniqueOrThrow({ where: { id: cleo } })).coach_id === kim,
        ];
        expect(await access()).toEqual([true, true]);
        await tick();
        const end = async () => [await rows(sale), await holds(cleo), kimHears(sale)];
        const expected = [
          { 'Run day': 'there', 'Rest day food': 'failed', 'Swim day': 'there', Welcome: 'there' },
          ['Run day', 'Swim day', 'Welcome'],
          [
            way.source
              ? 'Cleo is a new client. Free package: Full week.'
              : expect.stringContaining('just bought Full week'),
            expect.stringContaining('"Rest day food"'),
          ],
        ];
        expect(await end()).toEqual(expected);
        await again(sale, cleo);
        await tick();
        expect([await end(), await access()]).toEqual([expected, [true, true]]);
      },
    );

    it('a day plan without a meal is refused; one meal later it goes in', async () => {
      const pkg = await newPackage('Full week');
      const plan = await dayPlan('Rest day food', false);
      const put = () => refusal(add(pkg, 'meal_plan', plan, NOW, 'Rest day food'));
      expect([await put(), await count(pkg)]).toEqual([SENTENCE, 0]);
      await meals.updatePlan(kim, plan, {
        slots: [{ meal_template_id: meal, slot_label: 'lunch' }],
      });
      expect([await put(), await count(pkg)]).toEqual(['added', 1]);
    });

    // ACCEPTANCE: the coach and three clients, step by step. It prints one table of who holds what and what Kim
    // was told, on main and here, before it compares; a step that throws is written down and the walk goes on.
    it('the walk: Kim, Ana, Ben and Cleo', async () => {
      const table: string[] = [];
      let heard = 0;
      /** The client's own list, by the server, messages left out; the words for a waiting piece are the app's (dropRow.tsx). */
      const reads = async (who: string, sale: string) =>
        (
          await CheckoutService.prototype.listDropsForBuyer.call(
            stub<CheckoutService>({ prisma }),
            who,
            sale,
          )
        ).drops
          .filter((d) => d.status !== 'fired')
          .map(
            (d) =>
              `${d.display_title}: "${d.fire_at ? 'on its way' : 'Unlocks when you complete the previous step'}"`,
          )
          .sort();
      const has = async (who: string) => (await holds(who)).join(', ') || 'nothing';
      const step = (what: string, ...cells: string[]) => {
        const news = told
          .slice(heard)
          .filter((n) => n.user_id === kim && n.channel === 'inapp')
          .map((n) => n.body);
        heard = told.length;
        table.push([what, ...cells, `Kim is told: ${news.join(' / ') || 'nothing'}`].join(' | '));
      };
      heard = told.length;

      const c = await chain();
      const ana = await person('Ana', kim);
      const anas = await buy(ana, c.pkg);
      step(
        'a. Ana buys',
        `Ana holds ${await has(ana)}`,
        `Ana reads ${(await reads(ana, anas)).join(', ')}`,
      );
      await contents.softDelete(kim, c.pkg, c.piece.A);
      step('b. Kim takes Leg day out', `Ana holds ${await has(ana)}`);
      const ben = await person('Ben', kim);
      const bens = await buy(ben, c.pkg);
      step(
        'c. Ben buys now',
        `Ben holds ${await has(ben)}`,
        `Ben reads ${(await reads(ben, bens)).join(', ')}`,
      );
      const first = await finish(ana, c.work.A);
      await tick();
      step('d. Ana finishes Leg day', first, `Ana holds ${await has(ana)}`);
      const key = randomUUID();
      const second = await finish(ana, c.work.B, key);
      await tick();
      step('e1. Ana finishes Arm day', second, `Ana holds ${await has(ana)}`);
      await finish(ana, c.work.B, key);
      await tick();
      step(
        'e2. the same finish again, a second tick',
        `Ana holds ${await has(ana)}`,
        `Ben holds ${await has(ben)}`,
      );

      const pkg = await newPackage('Full week');
      await add(pkg, 'workout_plan', await workout('Run day'), NOW, 'Run day');
      await add(pkg, 'auto_message', 'message', NOW, 'Welcome');
      const plan = await dayPlan('Rest day food', false);
      const put = async () => refusal(add(pkg, 'meal_plan', plan, NOW, 'Rest day food'));
      step(
        'f1. Kim adds a day plan without meals',
        await put(),
        `the package holds ${await count(pkg)} pieces`,
      );
      if ((await count(pkg)) === 2) {
        await meals.updatePlan(kim, plan, {
          slots: [{ meal_template_id: meal, slot_label: 'lunch' }],
        });
        step('f2. one meal later', await put(), `the package holds ${await count(pkg)} pieces`);
      }
      await meals.archivePlan(kim, plan);
      const cleo = await person('Cleo', null);
      const sale = await buy(cleo, pkg).catch((e: Error) => `the purchase is undone: ${e.name}`);
      const state = async () => {
        const paid = await prisma.clientPurchase.findFirst({ where: { client_user_id: cleo } });
        const joined =
          (await prisma.user.findUniqueOrThrow({ where: { id: cleo } })).coach_id === kim;
        return `purchase ${paid ? 'stands' : 'undone'}, access ${paid?.entitlement_active && joined ? 'yes' : 'no'}`;
      };
      step('g1. Kim archives it, Cleo buys', await state(), `Cleo holds ${await has(cleo)}`);
      await tick();
      const plans = async () => (await rows(sale))['Rest day food'] ?? 'no row';
      step('g2. one tick', `Cleo holds ${await has(cleo)}`, `the plan's row: ${await plans()}`);
      if (await prisma.clientPurchase.count({ where: { id: sale } })) await again(sale, cleo);
      await tick();
      step(
        'g3. the purchase told again',
        await state(),
        `Cleo holds ${await has(cleo)}`,
        `the plan's row: ${await plans()}`,
      );

      process.stdout.write(table.map((line) => `WALK ${line}\n`).join(''));
      const waiting = 'Unlocks when you complete the previous step';
      expect(table).toEqual([
        `a. Ana buys | Ana holds Leg day | Ana reads Arm day: "${waiting}" | Kim is told: Ana just bought Strong start ($49.00)`,
        'b. Kim takes Leg day out | Ana holds Leg day | Kim is told: nothing',
        `c. Ben buys now | Ben holds nothing | Ben reads Arm day: "${waiting}" | Kim is told: Ben just bought Strong start ($49.00)`,
        'd. Ana finishes Leg day | finished | Ana holds Arm day, Leg day | Kim is told: nothing',
        'e1. Ana finishes Arm day | finished | Ana holds Arm day, Leg day, Well done | Kim is told: nothing',
        'e2. the same finish again, a second tick | Ana holds Arm day, Leg day, Well done | Ben holds nothing | Kim is told: nothing',
        `f1. Kim adds a day plan without meals | ${SENTENCE} | the package holds 2 pieces | Kim is told: nothing`,
        'f2. one meal later | added | the package holds 3 pieces | Kim is told: nothing',
        'g1. Kim archives it, Cleo buys | purchase stands, access yes | Cleo holds nothing | Kim is told: Cleo just bought Full week ($49.00)',
        'g2. one tick | Cleo holds Run day, Welcome | the plan\'s row: failed | Kim is told: One of your clients did not get "Rest day food" from their package. Open the client to give it to them.',
        "g3. the purchase told again | purchase stands, access yes | Cleo holds Run day, Welcome | the plan's row: failed | Kim is told: nothing",
      ]);
    });
  },
);
