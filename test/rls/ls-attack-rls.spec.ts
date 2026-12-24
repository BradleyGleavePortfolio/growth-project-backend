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
import { PackagePushService } from '../../src/packages/package-push.service';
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
  'LS attack',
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


    const out = (name: string, v: unknown) =>
      process.stdout.write(`LSX ${name} | ${JSON.stringify(v)}\n`);
    /** Each row's title to the title of the piece it names ('-' for none, '?id' when the purchase has no such row). */
    const names = async (sale: string) => {
      const d = await prisma.scheduledDrop.findMany({ where: { client_purchase_id: sale } });
      const t = new Map(d.map((x) => [x.content_id, x.display_title ?? '']));
      return Object.fromEntries(
        d.map((x) => {
          const on = (x.cadence_payload as { depends_on_content_id?: string }).depends_on_content_id;
          return [x.display_title ?? '', on ? (t.get(on) ?? '?') : '-'];
        }),
      );
    };
    const walk = async (who: string, plans: string[]) => {
      const seen = [await holds(who)];
      for (const p of plans) {
        await finish(who, p);
        await tick();
        seen.push(await holds(who));
      }
      await tick();
      seen.push(await holds(who));
      return seen;
    };
    const put = async (pkg: string, over: Record<string, unknown>) =>
      (await contents.attach(kim, kim, pkg, { cadence_payload: {}, ...over })).id;
    const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

    it('race: a change in the same moment as the purchase, both orders', async () => {
      const L = 'Leg day', A = 'Arm day', W = 'Well done';
      const full = JSON.stringify([[L], [A, L], [A, L, W], [A, L, W]]);
      const kinds: Array<[string, (c: Awaited<ReturnType<typeof chain>>) => Promise<unknown>, string[]]> = [
        ['A out', (c) => contents.softDelete(kim, c.pkg, c.piece.A), [full, JSON.stringify([[], [], [], []])]],
        ['B out', (c) => contents.softDelete(kim, c.pkg, c.piece.B), [full, JSON.stringify([[L], [L, W], [L, W], [L, W]])]],
        ['M first', (c) => contents.reorder(kim, c.pkg, { content_ids: [c.piece.M, c.piece.A, c.piece.B] }), [full, JSON.stringify([[L], [A, L], [A, L], [A, L]])]],
        ['swap A B', (c) => contents.patch(kim, c.pkg, c.piece.B, { display_order: 0 }), [full, JSON.stringify([[L], [L, W], [L, W], [L, W]])]],
      ];
      const bad: string[] = [];
      for (const [name, change, ok] of kinds) {
        const got: Record<string, number> = {};
        for (let i = 0; i < 10; i++) {
          const c = await chain();
          const ana = await person('Ana', kim);
          const [sale] = await Promise.all([
            sleep(i % 2 ? 0 : i * 2).then(() => buy(ana, c.pkg)),
            sleep(i % 2 ? i * 2 : 0).then(() => change(c)),
          ]);
          const n = await names(sale);
          if (Object.values(n).includes('?')) bad.push(`${name}: names a piece the client has no row for`);
          const s = JSON.stringify(await walk(ana, [c.work.A, c.work.B]));
          got[s] = (got[s] ?? 0) + 1;
          if (!ok.includes(s)) bad.push(`${name}: ${s} ${JSON.stringify(n)}`);
        }
        out(`race ${name}`, got);
      }
      expect(bad).toEqual([]);
    });

    it('attach in the same moment as the purchase', async () => {
      const bad: string[] = [];
      const got: Record<string, number> = {};
      for (let i = 0; i < 8; i++) {
        const c = await chain();
        const ana = await person('Ana', kim);
        const [sale] = await Promise.all([
          sleep(i % 2 ? 0 : i).then(() => buy(ana, c.pkg)),
          sleep(i % 2 ? i : 0).then(() => add(c.pkg, 'auto_message', 'message', DONE, 'Extra')),
        ]);
        const n = JSON.stringify(await names(sale));
        got[n] = (got[n] ?? 0) + 1;
        if (n.includes('?')) bad.push(n);
      }
      out('race attach', got);
      expect(bad).toEqual([]);
    });

    it('the event played again after the removal, before the first tick, for a client who joins by it', async () => {
      const c = await chain();
      const ana = await person('Ana', null);
      const sale = await buy(ana, c.pkg);
      const before = [await rows(sale), await names(sale), await holds(ana)];
      await contents.softDelete(kim, c.pkg, c.piece.A);
      await again(sale, ana);
      await again(sale, ana);
      const after = [await rows(sale), await names(sale), await holds(ana)];
      const seen = await walk(ana, [c.work.A, c.work.B]);
      out('replay before tick', { before, after, seen, kim: kimHears(sale) });
      expect(seen[seen.length - 1]).toEqual(['Arm day', 'Leg day', 'Well done']);
      expect(seen[1]).toEqual(['Arm day', 'Leg day']);
    });

    it('two purchases of one client with a removal between, and a second client', async () => {
      const c = await chain();
      const [ana, ben] = [await person('Ana', kim), await person('Ben', kim)];
      const s1 = await buy(ana, c.pkg);
      const b1 = await buy(ben, c.pkg);
      await contents.softDelete(kim, c.pkg, c.piece.A);
      const s2 = await buy(ana, c.pkg);
      const n = [await names(s1), await names(s2), await names(b1)];
      const steps = [await rows(s1), await rows(s2)];
      await finish(ana, c.work.A);
      await tick();
      steps.push(await rows(s1), await rows(s2));
      await finish(ana, c.work.B);
      await tick();
      steps.push(await rows(s1), await rows(s2));
      out('two purchases', { n, steps, ana: await holds(ana), ben: [await holds(ben), await rows(b1)] });
      expect(await rows(s1)).toEqual({ 'Leg day': 'there', 'Arm day': 'there', 'Well done': 'there' });
      expect(await rows(b1)).toEqual({ 'Leg day': 'there', 'Arm day': 'waits', 'Well done': 'waits' });
    });

    it('two pieces on one place and gaps, by hand-made requests', async () => {
      const make = async (places: [number, number, number]) => {
        const pkg = await newPackage('By hand');
        const work = { A: await workout('Leg day'), B: await workout('Arm day') };
        await put(pkg, { asset_type: 'workout_plan', asset_id: work.A, cadence_kind: NOW, display_title: 'Leg day', display_order: places[0] });
        await put(pkg, { asset_type: 'workout_plan', asset_id: work.B, cadence_kind: DONE, display_title: 'Arm day', display_order: places[1] });
        await put(pkg, { asset_type: 'auto_message', asset_id: 'm', cadence_kind: DONE, display_title: 'Well done', display_caption: 'Well done', display_order: places[2] });
        const ana = await person('Ana', kim);
        const sale = await buy(ana, pkg);
        return { n: await names(sale), seen: await walk(ana, [work.A, work.B]) };
      };
      out('tie A B on 0, M on 1', await make([0, 0, 1]));
      out('tie B M on 1', await make([0, 1, 1]));
      const gap = await make([3, 9, 40]);
      out('gaps 3 9 40', gap);
      expect(gap.seen[3]).toEqual(['Arm day', 'Leg day', 'Well done']);
    });

    it('the same workout twice; a piece that names itself or a piece of no package', async () => {
      const pkg = await newPackage('Twice');
      const w = await workout('Leg day');
      await add(pkg, 'workout_plan', w, NOW, 'first');
      await add(pkg, 'auto_message', 'm', DONE, 'after first');
      await add(pkg, 'workout_plan', w, NOW, 'second');
      const last = await add(pkg, 'auto_message', 'm', DONE, 'after second');
      const ana = await person('Ana', kim);
      const sale = await buy(ana, pkg);
      out('same workout twice', { n: await names(sale), seen: await walk(ana, [w]) });
      for (const on of [last, randomUUID()]) {
        await contents.patch(kim, pkg, last, { cadence_kind: DONE, cadence_payload: { depends_on_content_id: on } });
        const ben = await person('Ben', kim);
        const s = await buy(ben, pkg);
        const seen = await walk(ben, [w]);
        const row = await prisma.scheduledDrop.findFirstOrThrow({ where: { client_purchase_id: s, content_id: last } });
        out(on === last ? 'names itself' : 'names a stranger', { n: await names(s), seen });
        expect(row.cadence_payload).toEqual({ depends_on_content_id: on });
        expect(row.fire_at).toBeNull();
      }
    });

    it('the piece before is a message: what mends it for a client who bought', async () => {
      const make = async () => {
        const pkg = await newPackage('Message before');
        const [w0, w2] = [await workout('Leg day'), await workout('Arm day')];
        await add(pkg, 'workout_plan', w0, NOW, 'Leg day');
        const m1 = await add(pkg, 'auto_message', 'm', NOW, 'Welcome');
        const p2 = await add(pkg, 'workout_plan', w2, NOW, 'Arm day');
        const x = await add(pkg, 'auto_message', 'm', DONE, 'Well done');
        await contents.softDelete(kim, pkg, p2);
        const dana = await person('Dana', kim);
        const sale = await buy(dana, pkg);
        return { pkg, w0, m1, x, dana, sale };
      };
      const a = await make();
      out('F1 names', await names(a.sale));
      await contents.softDelete(kim, a.pkg, a.m1);
      out('F1 message taken out, then finish', await walk(a.dana, [a.w0]));
      const b = await make();
      await contents.softDelete(kim, b.pkg, b.m1);
      await contents.pushToExisting(kim, b.pkg, b.x, { push: true });
      out('F1 message taken out, push-to-existing, then finish', await walk(b.dana, [b.w0]));
      const c = await make();
      await contents.patch(kim, c.pkg, c.x, { cadence_kind: NOW, cadence_payload: {} });
      await contents.pushToExisting(kim, c.pkg, c.x, { push: true });
      out('F1 set to right away, push-to-existing', await walk(c.dana, [c.w0]));
    });

    it('push-to-existing twice after a removal, and after the kind was changed there and back', async () => {
      const c = await chain();
      const ana = await person('Ana', kim);
      const sale = await buy(ana, c.pkg);
      await contents.softDelete(kim, c.pkg, c.piece.A);
      await contents.pushToExisting(kim, c.pkg, c.piece.B, { push: true });
      await contents.pushToExisting(kim, c.pkg, c.piece.B, { push: true });
      await contents.pushToExisting(kim, c.pkg, c.piece.M, { push: true });
      const n1 = await names(sale);
      const seen = await walk(ana, [c.work.A, c.work.B]);
      out('push twice after removal', { n1, seen });
      expect(seen[3]).toEqual(['Arm day', 'Leg day', 'Well done']);
      expect(seen[1]).toEqual(['Arm day', 'Leg day']);

      const d = await chain();
      const ben = await person('Ben', kim);
      const s = await buy(ben, d.pkg);
      const later = { cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 30 } };
      await contents.patch(kim, d.pkg, d.piece.B, later);
      await contents.pushToExisting(kim, d.pkg, d.piece.B, { push: true });
      const mid = [await names(s), await rows(s)];
      await contents.patch(kim, d.pkg, d.piece.B, { cadence_kind: DONE, cadence_payload: {} });
      await contents.pushToExisting(kim, d.pkg, d.piece.B, { push: true });
      const seen2 = await walk(ben, [d.work.A, d.work.B]);
      out('kind there and back', { mid, end: await names(s), seen2 });
      expect(seen2[3]).toEqual(['Arm day', 'Leg day', 'Well done']);
    });

    it('a finish sent twice at once, and of the workout given outside the package', async () => {
      const c = await chain();
      const ana = await person('Ana', kim);
      await buy(ana, c.pkg);
      const key = randomUUID();
      const both = await Promise.allSettled([finish(ana, c.work.A, key), finish(ana, c.work.A, key), finish(ana, c.work.A)]);
      await Promise.all([tick(), tick()]);
      const one = await holds(ana);
      const extra = (await workouts.assignPlan(kim, c.work.A, { client_id: ana, scheduled_for: new Date().toISOString() } as never)) as { id: string };
      await workouts.completeAssignment(ana, extra.id, { idempotency_key: randomUUID() });
      await tick();
      out('finish at once', { both: both.map((b) => b.status), one, extra: await holds(ana) });
      expect(one).toEqual(['Arm day', 'Leg day']);
      expect(await holds(ana)).toEqual(['Arm day', 'Leg day', 'Leg day']);
      const zed = await person('Zed', kim);
      const alone = (await workouts.assignPlan(kim, c.work.A, { client_id: zed, scheduled_for: new Date().toISOString() } as never)) as { id: string };
      await workouts.completeAssignment(zed, alone.id, { idempotency_key: randomUUID() });
      await tick();
      expect(await holds(zed)).toEqual(['Leg day']);
    });

    it('refunded, payment failed and recovered, and out of its paid window', async () => {
      const c = await chain();
      const [r, f, l] = [await person('Ria', kim), await person('Fay', kim), await person('Lou', kim)];
      const [sr, sf, sl] = [await buy(r, c.pkg), await buy(f, c.pkg), await buy(l, c.pkg)];
      await contents.softDelete(kim, c.pkg, c.piece.A);
      await fanout.cancelPendingForPurchase(sr, 'refund');
      await prisma.clientPurchase.update({ where: { id: sr }, data: { status: 'refunded', entitlement_active: false } });
      await fanout.cancelPendingForPurchase(sf, 'payment_failed');
      await fanout.restoreAfterPaymentRecovered(sf);
      await prisma.clientPurchase.update({ where: { id: sl }, data: { access_expires_at: new Date(Date.now() - 60_000) } });
      for (const who of [r, f, l]) await finish(who, c.work.A);
      await tick();
      const mid = [await holds(r), await holds(f), await holds(l)];
      await prisma.clientPurchase.update({ where: { id: sl }, data: { access_expires_at: null } });
      await tick();
      out('refund, recovered, locked', { mid, end: [await holds(r), await holds(f), await holds(l)], n: [await names(sr), await names(sf), await names(sl)] });
      expect(mid).toEqual([['Leg day'], ['Arm day', 'Leg day'], ['Leg day']]);
      expect(await holds(l)).toEqual(['Arm day', 'Leg day']);
    });

    it('dispute opened, won and lost, after a removal', async () => {
      const c = await chain();
      const [w, x] = [await person('Wes', kim), await person('Xan', kim)];
      const [sw, sx] = [await buy(w, c.pkg), await buy(x, c.pkg)];
      await contents.softDelete(kim, c.pkg, c.piece.A);
      await prisma.clientPurchase.updateMany({ where: { id: { in: [sw, sx] } }, data: { status: 'disputed' } });
      for (const who of [w, x]) await finish(who, c.work.A);
      await tick();
      const open = [await holds(w), await holds(x)];
      await prisma.clientPurchase.update({ where: { id: sw }, data: { status: 'paid', entitlement_active: true } });
      await fanout.cancelPendingForPurchase(sx, 'dispute');
      await prisma.clientPurchase.update({ where: { id: sx }, data: { status: 'chargeback_lost', entitlement_active: false } });
      const atLoss = await holds(x);
      await tick();
      for (const who of [w, x]) await finish(who, c.work.B);
      await tick();
      out('dispute', { open, won: await holds(w), atLoss, lost: await holds(x), n: await names(sw) });
      expect(await holds(w)).toEqual(['Arm day', 'Leg day', 'Well done']);
      expect(await holds(x)).toEqual(atLoss);
    });

    it('two archived plans first, in the middle and last, a client who has Kim already, and the event again', async () => {
      const pkg = await newPackage('Full week');
      const d = [await dayPlan('Food 1', true), await dayPlan('Food 2', true), await dayPlan('Food 3', true), await dayPlan('Food 4', true)];
      const w = await workout('Run day');
      await add(pkg, 'meal_plan', d[0], NOW, 'Food 1');
      await add(pkg, 'workout_plan', w, NOW, 'Run day');
      await add(pkg, 'meal_plan', d[1], NOW, 'Food 2');
      await add(pkg, 'auto_message', 'm', DONE, 'After food');
      await add(pkg, 'meal_plan', d[2], NOW, 'Food 3');
      await add(pkg, 'auto_message', 'm', NOW, 'Welcome');
      await add(pkg, 'meal_plan', d[3], NOW, 'Food 4');
      for (const x of [d[0], d[1], d[3]]) await meals.archivePlan(kim, x);
      const ana = await person('Ana', kim);
      const sale = await buy(ana, pkg);
      const at = [await rows(sale), await holds(ana)];
      await again(sale, ana);
      await tick();
      await again(sale, ana);
      await tick();
      const end = [await rows(sale), await holds(ana), kimHears(sale)];
      const attempts = (await prisma.scheduledDrop.findMany({ where: { client_purchase_id: sale, status: 'failed' } })).map((x) => [x.attempt_count, x.failure_reason?.slice(0, 40)]);
      out('three archived', { at, end, attempts, n: await names(sale) });
      expect(await holds(ana)).toEqual(['Food 3', 'Run day', 'Welcome']);
      expect(kimHears(sale)).toHaveLength(4);
      expect(attempts.map((a) => a[0])).toEqual([1, 1, 1]);
    });

    it('a plan archived in the same moment as the purchase', async () => {
      const got: Record<string, number> = {};
      for (let i = 0; i < 14; i++) {
        const pkg = await newPackage('Full week');
        const plan = await dayPlan('Food', true);
        await add(pkg, 'workout_plan', await workout('Run day'), NOW, 'Run day');
        await add(pkg, 'meal_plan', plan, NOW, 'Food');
        await add(pkg, 'auto_message', 'm', NOW, 'Welcome');
        const joins = i % 3 === 0;
        const ana = await person('Ana', joins ? null : kim);
        const [sale] = await Promise.all([
          sleep(i % 2 ? 0 : i).then(() => buy(ana, pkg)),
          sleep(i % 2 ? i * 2 : 0).then(() => meals.archivePlan(kim, plan)),
        ]);
        await tick();
        const r = await rows(sale);
        const k = JSON.stringify([r, kimHears(sale).length, await holds(ana)]);
        got[k] = (got[k] ?? 0) + 1;
        expect([r['Run day'], r.Welcome]).toEqual(['there', 'there']);
        expect(kimHears(sale)).toHaveLength(r.Food === 'failed' ? 2 : 1);
      }
      out('archive race', got);
    });

    it('every other error still undoes everything, also behind an archived plan', async () => {
      const left = async (who: string, pkg: string) => [
        await prisma.clientPurchase.count({ where: { client_user_id: who } }),
        await prisma.scheduledDrop.count({ where: { client_purchase: { package_id: pkg } } }),
        (await prisma.user.findUniqueOrThrow({ where: { id: who } })).coach_id,
      ];
      const make = async (spoil: (id: string) => Promise<unknown>) => {
        const pkg = await newPackage('Spoiled');
        const plan = await dayPlan('Food', true);
        await add(pkg, 'meal_plan', plan, NOW, 'Food');
        const bad = await add(pkg, 'auto_message', 'm', NOW, 'Welcome');
        await meals.archivePlan(kim, plan);
        await spoil(bad);
        return pkg;
      };
      const blank = await make((id) => prisma.coachPackageContent.update({ where: { id }, data: { display_title: ' ', display_caption: ' ' } }));
      const strange = await make((id) => prisma.coachPackageContent.update({ where: { id }, data: { asset_type: 'strange' } }));
      const file = await make((id) => prisma.coachPackageContent.update({ where: { id }, data: { asset_type: 'pdf', asset_id: randomUUID() } }));
      const res: unknown[] = [];
      for (const [pkg, coach] of [[blank, kim], [strange, null], [file, null]] as Array<[string, string | null]>) {
        const who = await person('Ana', coach);
        const e = await buy(who, pkg).then(() => 'stands', (x: Error) => x.name);
        res.push([e, ...(await left(who, pkg)).map((v) => (v === kim ? 'kim' : v))]);
      }
      out('other errors', res);
      expect(res).toEqual([
        ['AutoMessageBodyMissingError', 0, 0, 'kim'],
        ['UnknownAssignableAssetTypeError', 0, 0, null],
        [expect.any(String), 0, 0, null],
      ]);
    });

    it('a purchase after a rolled back first try, with a removal between', async () => {
      const c = await chain();
      const z = await add(c.pkg, 'auto_message', 'm', NOW, 'Welcome');
      await prisma.coachPackageContent.update({ where: { id: z }, data: { display_title: ' ', display_caption: ' ' } });
      const ana = await person('Ana', kim);
      const first = await buy(ana, c.pkg).then(() => 'stands', (e: Error) => e.name);
      const kept = await holds(ana);
      await prisma.coachPackageContent.update({ where: { id: z }, data: { display_title: 'Welcome', display_caption: 'Welcome' } });
      await contents.softDelete(kim, c.pkg, c.piece.B);
      const sale = await buy(ana, c.pkg);
      const seen = await walk(ana, [c.work.A]);
      out('second try', { first, kept, n: await names(sale), seen });
      expect((await rows(sale))['Well done']).toBe('there');
    });

    it('the refusal: other coaches, a team member, an archived empty plan, a plan emptied later', async () => {
      const pkg = await newPackage('Full week');
      const lee = randomUUID();
      await prisma.user.create({ data: { id: lee, supabase_id: lee, email: `kept-${lee}`, name: 'Lee', role: 'coach' } });
      const sub = randomUUID();
      await prisma.user.create({ data: { id: sub, supabase_id: sub, email: `kept-${sub}`, name: 'Sam', role: 'coach', coach_id: kim } });
      await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: kim, sub_coach_id: sub } as never });
      const lees = (await meals.createPlan(lee, { name: 'Lee food', slots: [] }))!.id;
      const empty = await dayPlan('Empty', false);
      const gone = await dayPlan('Gone', false);
      await meals.archivePlan(kim, gone);
      const one = await dayPlan('One', true);
      const by = async (actor: string, plan: string) => {
        const m = await refusal(contents.attach(actor, kim, pkg, { asset_type: 'meal_plan', asset_id: plan, cadence_kind: NOW, cadence_payload: {} }));
        return m.replace(plan, '<id>');
      };
      const got = [await by(kim, lees), await by(kim, gone), await by(kim, randomUUID()).then((m) => m.replace(/[0-9a-f-]{36}/, '<id>')), await by(sub, empty), await by(sub, lees), await by(lee, empty), await by(kim, empty)];
      const n0 = await count(pkg);
      const ok = [await by(sub, one), await count(pkg)];
      await meals.updatePlan(kim, one, { slots: [] });
      const nf = 'No meal_plan asset <id> owned by this coach';
      out('refusal', { got, n0, ok });
      expect(got).toEqual([nf, nf, nf, SENTENCE, nf, nf, SENTENCE]);
      expect([n0, ...ok]).toEqual([0, 'added', 1]);
    });


    it('push-to-existing on a longer package in a mixed order names the nearest piece, whatever order the rows come in', async () => {
      const pkg = await newPackage('Long');
      const ids: string[] = [];
      for (let i = 0; i < 7; i++) ids.push(await add(pkg, 'workout_plan', await workout(`W${i}`), NOW, `W${i}`));
      const x = await add(pkg, 'auto_message', 'm', NOW, 'X');
      await contents.patch(kim, pkg, x, { cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 9 } });
      const ana = await person('Ana', kim);
      const sale = await buy(ana, pkg);
      const o = [ids[5], ids[2], ids[6], ids[0], x, ids[4], ids[1], ids[3]];
      await contents.reorder(kim, pkg, { content_ids: o });
      await prisma.coachPackageContent.update({ where: { id: ids[5] }, data: { display_caption: 'touched last' } });
      await contents.patch(kim, pkg, x, { cadence_kind: DONE, cadence_payload: {} });
      await contents.pushToExisting(kim, pkg, x, { push: true });
      out('mixed order', await names(sale));
      expect((await names(sale)).X).toBe('W0');
    });

    it('a day plan before the piece, a free grant told twice at once', async () => {
      const pkg = await newPackage('Food before');
      const w = await workout('Leg day');
      await add(pkg, 'workout_plan', w, NOW, 'Leg day');
      const food = await add(pkg, 'meal_plan', await dayPlan('Food', true), NOW, 'Food');
      await add(pkg, 'auto_message', 'm', DONE, 'Well done');
      const ana = await person('Ana', kim);
      const sale = await buy(ana, pkg);
      await contents.softDelete(kim, pkg, food);
      out('F1 day plan before, taken out, then finish', [await names(sale), await walk(ana, [w])]);
      const c = await chain();
      const ben = await person('Ben', null);
      const s = await buy(ben, c.pkg);
      const r = await Promise.allSettled([again(s, ben), again(s, ben), tick(), contents.softDelete(kim, c.pkg, c.piece.A)]);
      const seen = await walk(ben, [c.work.A, c.work.B]);
      out('told twice at once with a tick and a removal', { r: r.map((v) => v.status), seen });
      expect(seen[3]).toEqual(['Arm day', 'Leg day', 'Well done']);
    });

    describe('a piece sent today by its bare midnight', () => {
      const push = new PackagePushService(prisma, new PackagesService(prisma, scope), registry, notifications);
      const at = (now: string) =>
        jest.useFakeTimers({
          now: new Date(now),
          doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'performance', 'hrtime'],
        });
      afterEach(() => jest.useRealTimers());
      const setup = async () => {
        const c = await chain();
        const ana = await person('Ana', kim);
        const sale = await buy(ana, c.pkg);
        const x = await add(c.pkg, 'workout_plan', await workout('Core day'), DONE, 'Core day');
        const send = (now: string, day: string, key?: string) => {
          at(now);
          return push
            .pushContentToExistingBuyers(kim, c.pkg, x, { audience: 'all', fireAt: new Date(day), mode: 'push_existing', notify: true }, key)
            .then((r) => JSON.stringify(r), (e: { getResponse?: () => { error?: string } }) => e.getResponse?.()?.error ?? String(e));
        };
        const row = async () => {
          const d = await prisma.scheduledDrop.findMany({ where: { client_purchase_id: sale, content_id: x } });
          return d.map((y) => [y.fire_at?.toISOString(), y.status, y.push_seq, y.cadence_payload]);
        };
        return { ana, sale, send, row, x, c };
      };

      it('evening in New York: once, at once, the date kept, the same key and another key', async () => {
        const s = await setup();
        const key = randomUUID();
        const now = '2026-12-24T00:30:00Z';
        const day = '2026-12-23T05:00:00Z';
        const r = await Promise.all([s.send(now, day, key), s.send(now, day, key)]);
        r.push(await s.send(now, day, key), await s.send(now, day, randomUUID()));
        const h = await holds(s.ana);
        await cron.runOnce(new Date('2026-12-24T00:31:00Z'));
        await cron.runOnce(new Date('2026-12-25T00:31:00Z'));
        out('today twice', { r, h, row: await s.row(), end: await holds(s.ana) });
        expect(await s.row()).toHaveLength(1);
        expect((await holds(s.ana)).filter((t) => t === 'Core day')).toHaveLength(1);
        expect((await s.row())[0][0]).toBe('2026-12-23T05:00:00.000Z');
      });

      it('tomorrow by its midnight never goes out a day early', async () => {
        const s = await setup();
        const r = await s.send('2026-12-24T00:30:00Z', '2026-12-24T05:00:00Z', randomUUID());
        const seen: unknown[] = [r];
        for (const t of ['2026-12-24T00:31:00Z', '2026-12-24T04:59:00Z', '2026-12-24T05:00:00Z', '2026-12-24T05:01:00Z']) {
          await cron.runOnce(new Date(t));
          seen.push((await holds(s.ana)).filter((x) => x === 'Core day').length);
        }
        out('tomorrow', seen);
        expect(seen.slice(1)).toEqual([0, 0, 1, 1]);
      });

      it('the edges: yesterday at one, at two, the clock days, Sydney, Kiribati, a date without a time', async () => {
        const cases: Array<[string, string, string]> = [
          ['New York 01:00, yesterday', '2026-12-24T06:00:00Z', '2026-12-23T05:00:00Z'],
          ['New York 01:59, yesterday', '2026-12-24T06:59:00Z', '2026-12-23T05:00:00Z'],
          ['New York 02:01, yesterday', '2026-12-24T07:01:00Z', '2026-12-23T05:00:00Z'],
          ['New York 23:59 on 11-01, today', '2026-11-02T04:59:00Z', '2026-11-01T04:00:00Z'],
          ['New York 23:59 on 03-14, today', '2027-03-15T03:59:00Z', '2027-03-14T05:00:00Z'],
          ['Sydney 23:59 on 04-04 (25 hours), today', '2027-04-04T13:59:00Z', '2027-04-03T13:00:00Z'],
          ['Sydney 00:30, today', '2026-12-23T13:30:00Z', '2026-12-23T13:00:00Z'],
          ['Kiribati 23:59, today', '2026-12-23T09:59:00Z', '2026-12-22T10:00:00Z'],
          ['Los Angeles 23:59, today', '2026-12-24T07:59:00Z', '2026-12-23T08:00:00Z'],
          ['Los Angeles 23:59, today as a date without a time', '2026-12-24T07:59:00Z', '2026-12-23'],
        ];
        const seen: string[][] = [];
        for (const [name, now, day] of cases) {
          const s = await setup();
          seen.push([name, await s.send(now, day, randomUUID())]);
          jest.useRealTimers();
        }
        out('edges', seen);
        const yes = '{"scheduled":1,"skipped":0}';
        expect(seen.filter(([n]) => n.includes('today') && !n.includes('without')).every(([, r]) => r === yes)).toBe(true);
      });
    });
  },
);
