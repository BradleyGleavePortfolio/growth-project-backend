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
import { PackagePushService } from '../../src/packages/package-push.service';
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
  'LO 1387 attack',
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

    const push = new PackagePushService(prisma, new PackagesService(prisma, scope), registry, notifications);
    const reads = async (who: string, sale: string) =>
      (await CheckoutService.prototype.listDropsForBuyer.call(stub<CheckoutService>({ prisma }), who, sale)).drops
        .map((d) => `${d.display_title ?? 'a message'}=${d.status === 'fired' ? 'there' : d.fire_at ? 'shortly' : 'unlocks after the previous step'}`)
        .sort();
    const say = (what: string, ...x: unknown[]) => process.stdout.write(`LOWALK ${what} | ${x.map((v) => JSON.stringify(v)).join(' | ')}\n`);
    /** A chain with names of its own. */
    const named = async (tag: string, work?: { A: string; B: string }) => {
      const pkg = await newPackage(`Pack ${tag}`);
      const w = work ?? { A: await workout(`Leg ${tag}`), B: await workout(`Arm ${tag}`) };
      const A = await add(pkg, 'workout_plan', w.A, NOW, `Leg ${tag}`);
      const B = await add(pkg, 'workout_plan', w.B, DONE, `Arm ${tag}`);
      const M = await add(pkg, 'auto_message', 'message', DONE, `Done ${tag}`);
      return { pkg, work: w, piece: { A, B, M } };
    };

    it('W1 two packages, Leg out of one and Arm out of the other, a piece added, a second client', async () => {
      const [p, q] = [await named('1'), await named('2')];
      const ana = await person('Ana', kim);
      const [s1, s2] = [await buy(ana, p.pkg), await buy(ana, q.pkg)];
      say('W1 Ana bought both', await holds(ana), await reads(ana, s1), await reads(ana, s2));
      await contents.softDelete(kim, p.pkg, p.piece.A);
      await tick();
      await contents.softDelete(kim, q.pkg, q.piece.B);
      const core = await workout('Core 1');
      await add(p.pkg, 'workout_plan', core, NOW, 'Core 1');
      await tick();
      const ben = await person('Ben', kim);
      const [b1, b2] = [await buy(ben, p.pkg), await buy(ben, q.pkg)];
      say('W1 Ben bought both', await holds(ben), await reads(ben, b1), await reads(ben, b2));
      const seen: string[][] = [await holds(ana)];
      for (const w of [q.work.A, p.work.A, q.work.B, p.work.B]) {
        await finish(ana, w);
        await tick();
        seen.push(await holds(ana));
      }
      await tick();
      say('W1 Ana, step by step', ...seen);
      const bens: string[][] = [await holds(ben)];
      for (const w of [core, q.work.A]) {
        await finish(ben, w);
        await tick();
        bens.push(await holds(ben));
      }
      say('W1 Ben, step by step', ...bens, await reads(ben, b1), await reads(ben, b2));
      expect(seen).toEqual([
        ['Leg 1', 'Leg 2'],
        ['Arm 2', 'Leg 1', 'Leg 2'],
        ['Arm 1', 'Arm 2', 'Leg 1', 'Leg 2'],
        ['Arm 1', 'Arm 2', 'Done 2', 'Leg 1', 'Leg 2'],
        ['Arm 1', 'Arm 2', 'Done 1', 'Done 2', 'Leg 1', 'Leg 2'],
      ]);
      expect(await holds(ana)).toEqual(seen[4]);
      expect(bens).toEqual([['Core 1', 'Leg 2'], ['Core 1', 'Leg 2'], ['Core 1', 'Done 2', 'Leg 2']]);
    });

    it('W2 the same two workouts in two packages, Leg out of one', async () => {
      const p = await named('s');
      const q = await named('s', p.work);
      const ana = await person('Ana', kim);
      await buy(ana, p.pkg);
      await buy(ana, q.pkg);
      await contents.softDelete(kim, p.pkg, p.piece.A);
      const seen = [await holds(ana)];
      for (const w of [p.work.A, p.work.B]) {
        await finish(ana, w);
        await tick();
        seen.push(await holds(ana));
      }
      say('W2 same workouts twice', ...seen);
      expect(seen[2]).toEqual(['Arm s', 'Arm s', 'Done s', 'Done s', 'Leg s', 'Leg s']);
    });

    it('W3 bought while a message stood before the piece; Kim then takes the message out', async () => {
      const pkg = await newPackage('Window');
      const w = { X: await workout('Leg w'), W: await workout('Mid w'), B: await workout('Arm w') };
      await add(pkg, 'workout_plan', w.X, NOW, 'Leg w');
      const msg = await add(pkg, 'auto_message', 'message', NOW, 'Hello w');
      const mid = await add(pkg, 'workout_plan', w.W, NOW, 'Mid w');
      await add(pkg, 'workout_plan', w.B, DONE, 'Arm w');
      await contents.softDelete(kim, pkg, mid);
      const ben = await person('Ben', kim);
      const sale = await buy(ben, pkg);
      say('W3 Ben bought', await holds(ben), await reads(ben, sale));
      await contents.softDelete(kim, pkg, msg);
      const cleo = await person('Cleo', kim);
      await buy(cleo, pkg);
      for (const who of [ben, cleo]) {
        await finish(who, w.X);
        await tick();
      }
      say('W3 after the message is out and Leg is finished: Ben, Cleo', await holds(ben), await holds(cleo));
      expect(await holds(cleo)).toEqual(['Arm w', 'Leg w']);
      expect(await holds(ben)).toEqual(['Arm w', 'Hello w', 'Leg w']);
    });

    it('W4 Kim repairs a piece nothing sends: right away, pushed to those who bought', async () => {
      const c = await named('r');
      await contents.softDelete(kim, c.pkg, c.piece.A);
      const ben = await person('Ben', kim);
      await buy(ben, c.pkg);
      await contents.patch(kim, c.pkg, c.piece.B, { cadence_kind: NOW, cadence_payload: {} });
      await contents.pushToExisting(kim, c.pkg, c.piece.B, { push: true });
      await tick();
      const seen = [await holds(ben)];
      await finish(ben, c.work.B);
      await tick();
      seen.push(await holds(ben));
      say('W4 repair', ...seen);
      expect(seen).toEqual([['Arm r'], ['Arm r', 'Done r']]);
    });

    it('W5 an archived day plan due later: one try, one alert, the piece after it still goes out', async () => {
      const pkg = await newPackage('Later');
      const plan = await dayPlan('Food l', true);
      const run = await workout('Run l');
      await contents.attach(kim, kim, pkg, { asset_type: 'meal_plan', asset_id: plan, cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 1 }, display_title: 'Food l' });
      await add(pkg, 'workout_plan', run, NOW, 'Run l');
      await add(pkg, 'auto_message', 'message', DONE, 'Done l');
      const cleo = await person('Cleo', null);
      const sale = await buy(cleo, pkg);
      await meals.archivePlan(kim, plan);
      await tick();
      const before = [await reads(cleo, sale), kimHears(sale)];
      for (const d of [2, 3, 4]) await cron.runOnce(new Date(Date.now() + d * 86_400_000));
      const row = await prisma.scheduledDrop.findFirstOrThrow({ where: { client_purchase_id: sale, asset_type: 'meal_plan' } });
      await finish(cleo, run);
      await tick();
      say('W5 later', ...before, await reads(cleo, sale), await holds(cleo), kimHears(sale), [row.status, row.attempt_count, row.failure_reason]);
      expect([row.status, row.attempt_count]).toEqual(['failed', 1]);
      expect(kimHears(sale).filter((b) => b?.includes('Food l'))).toHaveLength(1);
      expect(await holds(cleo)).toEqual(['Done l', 'Run l']);
    });

    it('W6 what the client and Kim read around an archived plan, bought while joining', async () => {
      const pkg = await newPackage('Archived');
      const plan = await dayPlan('Food a', true);
      const run = await workout('Run a');
      await add(pkg, 'workout_plan', run, NOW, 'Run a');
      await add(pkg, 'meal_plan', plan, NOW, 'Food a');
      await meals.archivePlan(kim, plan);
      const again404 = await contents
        .attach(kim, kim, pkg, { asset_type: 'meal_plan', asset_id: plan, cadence_kind: NOW, cadence_payload: {} })
        .catch((e: { getResponse: () => unknown }) => e.getResponse());
      const cleo = await person('Cleo', null);
      const sale = await buy(cleo, pkg);
      const at = [await reads(cleo, sale)];
      const clientHears = () => told.filter((n) => n.user_id === cleo && n.channel === 'inapp').map((n) => n.body);
      await tick();
      at.push(await reads(cleo, sale));
      say('W6 archived', again404, ...at, clientHears(), kimHears(sale));
      expect(at).toEqual([['Food a=shortly', 'Run a=shortly'], ['Run a=there']]);
      expect(clientHears()).toEqual(['New content unlocked: Run a']);
    });

    it('W7 Kim sends a piece today in the evening, by the bare midnight', async () => {
      const pkg = await newPackage('Evening');
      await add(pkg, 'workout_plan', await workout('Leg e'), NOW, 'Leg e');
      const ana = await person('Ana', kim);
      const sale = await buy(ana, pkg);
      const H = 3_600_000;
      const out: unknown[] = [];
      const send = async (title: string, back: number, key?: string, type = 'workout_plan') => {
        const id = await add(pkg, type, type === 'workout_plan' ? await workout(title) : 'message', NOW, title);
        const fireAt = new Date(Date.now() - back);
        const go = () =>
          push
            .pushContentToExistingBuyers(kim, pkg, id, { audience: 'active', fireAt, mode: 'push_existing', notify: true }, key)
            .then((r) => JSON.stringify({ scheduled: r.scheduled, skipped: r.skipped }), (e: { getResponse?: () => { error: string } }) => e.getResponse?.().error ?? String(e));
        const answers = [await go(), ...(key ? [await go()] : [])];
        const rowsOf = await prisma.scheduledDrop.findMany({ where: { client_purchase_id: sale, content_id: id } });
        const kept = rowsOf.map((r) => [r.status, r.fire_at?.getTime() === fireAt.getTime()]);
        out.push([title, answers, kept]);
        return [answers, kept];
      };
      // New York 19:30, Los Angeles 16:30, the end of the longest day, a slow phone, one minute too old, and tomorrow.
      expect(await send('NY', 19.5 * H, randomUUID())).toEqual([Array(2).fill('{"scheduled":1,"skipped":0}'), [['fired', true]]]);
      expect(await send('LA', 16.5 * H, undefined, 'auto_message')).toEqual([['{"scheduled":1,"skipped":0}'], [['fired', true]]]);
      await send('longest', 25 * H - 60_000);
      await send('slow phone', 26 * H - 60_000);
      expect(await send('too old', 26 * H + 60_000)).toEqual([['FIRE_AT_IN_PAST'], []]);
      expect(await send('tomorrow', -4.5 * H)).toEqual([['{"scheduled":1,"skipped":0}'], [['pending', true]]]);
      await tick();
      await again(sale, ana);
      await tick();
      say('W7 evening', ...out, await holds(ana));
      expect(await holds(ana)).toEqual(['LA', 'Leg e', 'NY', 'longest', 'slow phone']);
    });

    it('W8 the last meal taken out after the plan went in, and a plan of another coach', async () => {
      const pkg = await newPackage('Meals');
      const plan = await dayPlan('Food m', true);
      await add(pkg, 'meal_plan', plan, NOW, 'Food m');
      await meals.updatePlan(kim, plan, { slots: [] });
      const cleo = await person('Cleo', kim);
      const sale = await buy(cleo, pkg);
      say('W8 emptied later', await holds(cleo), await reads(cleo, sale));
      const other = await person('Other', null);
      await prisma.user.update({ where: { id: other }, data: { role: 'coach' } });
      const theirs = (await prisma.dailyMealPlan.create({ data: { coach_id: other, name: 'Theirs' } })).id;
      const no = await add(pkg, 'meal_plan', theirs, NOW, 'x').catch((e: { getResponse: () => unknown }) => e.getResponse());
      say('W8 of another coach', no);
      expect(no).toEqual({ error: 'ASSET_NOT_FOUND', message: `No meal_plan asset ${theirs} owned by this coach` });
    });
  },
);
