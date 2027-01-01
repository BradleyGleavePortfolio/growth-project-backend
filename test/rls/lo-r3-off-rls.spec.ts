/**
 * START-SELF-BE: what a client has one minute after they join, live on the replayed migration chain: the program in the
 * calendar, the meal plan on the food page, the first message in the chat, each exactly once. First what was right
 * before (paid, free, by a code, after a pause, a notice told twice or late), then what this change gives: the coach's
 * welcome package for everyone who joins without paying, one program after the consultation, and what each client was
 * given on the coach's list.
 *
 * The real services run on the superuser connection, as the API does; only Stripe, the realtime channel and the bell
 * are doubles. Gate: TEST_DATABASE_URL; no URL -> skip, except under CI=true (hard failure).
 */
import { randomBytes, randomUUID } from 'crypto';
import { readdirSync, readFileSync } from 'fs';
import { join as path } from 'path';
import { Logger } from '@nestjs/common';
import { BillingService } from '../../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { PurchaseSplitHandlerService } from '../../src/checkout/purchase-split-handler.service';
import { CoachService } from '../../src/coach/coach.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import {
  CONSULT_CONSENT_V20,
  consultConsentTextSha256,
} from '../../src/onboarding/consult-consent-copy';
import { CONSULTATION_VERSION } from '../../src/onboarding/consultation-answers';
import { parseFixture } from '../../src/onboarding/consultation-programs';
import { FLAGGED_JOIN_ALERT_BODY } from '../../src/onboarding/flagged-join-alert';
import { OnboardingService } from '../../src/onboarding/onboarding.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { AutoMessageAssetResolver } from '../../src/packages/asset-resolvers/auto-message.resolver';
import { MealPlanAssetResolver } from '../../src/packages/asset-resolvers/meal-plan.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { PlanDaysService } from '../../src/workout-builder/plan-days.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

jest.mock('../../src/workout-builder/plan-day-edits', () => ({
  ...jest.requireActual('../../src/workout-builder/plan-day-edits'),
  touchedByCoach: () => false,
}));
const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('start-self-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
/** What the doubles of the outside world are handed. */
type Json = Record<string, unknown>;
const DAY = 86_400_000;
const ROOT = path(__dirname, '../..');
const newCode = () => `GP-${randomBytes(4).toString('hex').toUpperCase()}`;
const day = (d: Date) => d.toISOString().slice(0, 10);
const inDays = (n: number) => new Date(Date.now() + n * DAY);
const HELLO = (first: string) => `Hi ${first}, good to have you here.`;

(DB_URL ? describe : describe.skip)('START-SELF-BE: a client starts by themselves', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const [q1, q2, q3, q4, q5] = stub<[never, never, never, never, never]>(Array(5).fill(quiet));
  const scope = new SubCoachScopeService(prisma);
  const rscope = new ResolverSubCoachScope(scope);
  const realtime = {
    channel: () => ({ httpSend: async () => ({ success: true }) }),
    removeChannel: async () => 'ok',
  };
  const supabase = Object.assign(Object.create(SupabaseService.prototype) as SupabaseService, {
    getClient: () => realtime,
  });
  const safety = new MessagesSafetyService(prisma, q1, q2);
  const messaging = new MessagingService(prisma, supabase, q1, q2, q3, q4, q5, safety, scope);
  const workouts = new WorkoutBuilderService(prisma, undefined, scope);
  const planDays = new PlanDaysService(prisma, workouts, q1);
  const registry = new AssignableAssetResolverRegistry([
    new WorkoutAssetResolver(workouts, rscope, new ProgramDeliveryService(prisma)),
    new MealPlanAssetResolver(prisma, rscope),
    new AutoMessageAssetResolver(messaging, rscope, prisma),
  ]);
  const told: string[] = [];
  const bell = stub<never>({
    createNotification: async (n: { body: string }) => void told.push(n.body),
    sendPush: async () => undefined,
  });
  const packages = new PackagesService(prisma, scope);
  const contents = new PackageContentsService(prisma, packages, scope, q1);
  const fanout = new PurchaseFanoutService(registry, undefined, undefined, prisma);
  const cron = new DripDispatcherCron(prisma, registry, bell);
  const meals = new RealMealPlansService(prisma, bell);
  const coach = new CoachService(prisma, q1, undefined, scope);
  const onboarding = new OnboardingService(prisma, workouts, scope);
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, quiet, fanout]);
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
    ...[prisma, { capture: () => undefined }, {}, quiet, grants],
  ]);

  // Stripe and the money around it: a payment intent is opened, and told paid by notice().
  const intents = new Map<string, Json>();
  const stripe = new Proxy<Json>(
    {
      createCustomer: async () => ({ id: `cus_${randomUUID()}` }),
      createEphemeralKey: async () => ({ secret: 'ephemeral' }),
      createPaymentIntent: async ({ metadata }: Json) => {
        const id = `pi_${randomUUID()}`;
        const pi = { id, status: 'requires_payment_method', client_secret: `s_${id}`, metadata };
        intents.set(id, pi);
        return pi;
      },
      retrievePaymentIntent: async (id: string) => ({ ...intents.get(id) }),
    },
    {
      get: (t, k) =>
        typeof k === 'symbol' || k === 'then' ? undefined : (t[k] ?? (async () => ({}))),
    },
  );
  const fee = { application_fee_cents: 98, head_coach_split_cents: 0, head_coach_id: null };
  const settlements = {
    settleCharge: async () => ({ status: 'settled', ledger_entries: 0, transfers_enqueued: 0 }),
    settlePurchase: async () => [],
  };
  const gate = { evaluate: async () => ({ ok: true }) };
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    ...[prisma, stripe, packages, { ready: true }, { planFor: async () => fee }, gate],
  ]);
  const splits: PurchaseSplitHandlerService = Reflect.construct(PurchaseSplitHandlerService, [
    ...[prisma, stripe, {}, {}, { findDueTransfers: async () => [] }, settlements],
  ]);
  const handler: CheckoutWebhookHandlerService = Reflect.construct(CheckoutWebhookHandlerService, [
    ...[prisma, stripe, splits, undefined, undefined, fanout],
  ]);
  const billing: BillingService = Reflect.construct(BillingService, [
    ...[prisma, { capture: async () => undefined, identify: async () => undefined }, quiet],
    ...[undefined, handler],
  ]);

  const person = async (name: string, over: { role?: 'coach'; coach_id?: string } = {}) => {
    const id = randomUUID();
    const own = { id, supabase_id: id, email: `self-${id}`, name };
    await prisma.user.create({ data: { ...own, role: 'student', ...over } });
    return id;
  };
  const newCoach = async (name: string) => {
    const id = await person(name, { role: 'coach' });
    const link = newCode();
    await prisma.coachProfile.create({ data: { user_id: id, invite_code: link } });
    const ready = { charges_enabled: true, payouts_enabled: true, details_submitted: true };
    await prisma.connectAccount.create({
      data: { coach_user_id: id, stripe_account_id: `acct_${id}`, ...ready },
    });
    return { id, link };
  };
  const program = async (coach_id: string, name: string) => {
    const own = { coach_id, name, is_template: true };
    const { id } = await prisma.workoutProgram.create({
      data: { ...own, owner_user_id: coach_id, weeks: 2, days_per_week: 2 },
    });
    const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
    const week = [0, 2];
    for (const [week_index, day_index] of [0, 1].flatMap((w) => week.map((d) => [w, d])))
      await prisma.workoutPlan.create({
        data: {
          ...{ ...own, type: 'strength', program_id: id, week_index, day_index },
          exercises: { create: bench },
        },
      });
    return id;
  };
  const foodPlan = async (coach_id: string, name: string) => {
    const macros = { calories_kcal: 400, protein_g: 20, carbs_g: 50, fats_g: 10 };
    const meal = await prisma.mealTemplate.create({ data: { coach_id, name: 'Oats', ...macros } });
    const slots = { create: { meal_template_id: meal.id, slot_label: 'breakfast' } };
    return (await prisma.dailyMealPlan.create({ data: { coach_id, name, slots } })).id;
  };
  /** A live package with a two-week program, a meal plan, a first message and a check-in on day 3, or with nothing. */
  const live = async (coach_id: string, name: string, over: Json = {}, filled = true) => {
    const made = { name, amount_cents: 0, ...over };
    const { id } = await packages.create(coach_id, made);
    const put = (asset_type: string, asset_id: string, more: Json = {}) =>
      contents.attach(
        ...[coach_id, coach_id, id],
        stub({ asset_type, asset_id, cadence_kind: 'immediate', cadence_payload: {}, ...more }),
      );
    if (filled) {
      await put('workout_program', await program(coach_id, `${name} program`));
      await put('meal_plan', await foodPlan(coach_id, `${name} meals`));
      await put('auto_message', 'message', { display_caption: HELLO('{first_name}') });
      const third = { offset_days: 2, at: '09:00' };
      const on = { cadence_kind: 'relative_to_purchase', cadence_payload: third };
      await put('auto_message', 'check_in', { display_caption: 'How was it?', ...on });
    }
    await packages.publish(coach_id, id);
    return id;
  };
  const codeFor = async (coach_id: string, package_id: string, grant_mode: 'free' | 'prepaid') => {
    const data = { code: newCode(), coach_id, package_id, grant_mode };
    return (await prisma.inviteCode.create({ data })).code;
  };

  const minute = () => cron.runOnce(new Date(Date.now() + 1000));
  /** Joins with a code, and one minute goes by. */
  const join = async (who: string, code: string) => {
    const { join: answer, grant } = await invites.attachUserToCoachByCode(who, code);
    await minute();
    return `${answer?.status}: ${answer?.package.name}${grant ? `, ${grant.status}` : ''}`;
  };
  /** Opens the payment; the answer tells it paid, each time with another notice, or with the one named. */
  const pays = async (who: string, package_id: string, join_code?: string) => {
    const body = { package_id, idempotency_key: randomUUID(), join_code };
    await checkout.createPaymentIntentForClient(who, body);
    const { stripe_payment_intent_id: pi } = await prisma.clientPurchase.findFirstOrThrow({
      where: { client_user_id: who, package_id },
      orderBy: { created_at: 'desc' },
    });
    return (id: string = randomUUID()) => {
      const paid = { ...intents.get(`${pi}`), status: 'succeeded', latest_charge: `ch_${pi}` };
      intents.set(`${pi}`, paid);
      const event = { id: `evt_${id}`, type: 'payment_intent.succeeded', data: { object: paid } };
      return billing.handleEvent(stub(event));
    };
  };
  /** What the client has: each workout in the calendar by its plan's program, the food page, the chat. */
  const has = async (who: string) => {
    const days = await prisma.clientWorkoutAssignment.findMany({
      where: { client_id: who },
      select: { workout_plan: { select: { program: { select: { name: true } } } } },
    });
    const programs: Record<string, number> = {};
    for (const { workout_plan: p } of days)
      programs[`${p.program?.name}`] = (programs[`${p.program?.name}`] ?? 0) + 1;
    const food = (await meals.getTodayForClient(who)).assignments.map(
      (a) => a.daily_meal_plan.name,
    );
    const chat = await prisma.coachMessage.findMany({ where: { client_id: who } });
    return { programs, food, chat: chat.map((m) => m.body) };
  };
  const whole = (name: string, first: string) => ({
    programs: { [`${name} program`]: 4 },
    food: [`${name} meals`],
    chat: [HELLO(first)],
  });
  const NOTHING = { programs: {}, food: [], chat: [] };
  /** The coach's list of a package: what each client was given. */
  const list = async (coach_id: string, package_id: string) => {
    const { subscribers } = await packages.listSubscribers(coach_id, package_id);
    return Object.fromEntries(subscribers.map((r) => [r.client.name, r.pieces]));
  };
  const SET = ['program', 'meal plan', 'message'];
  const GIVEN = { given: SET, coming: ['check-in'], failed: [], left_out: [] };
  /** The sign-up questions, answered and ended; `C1` is the first session day the client picks. */
  const consults = async (who: string, over: Json = {}) => {
    const copy_version = CONSULT_CONSENT_V20;
    const P0 = {
      ...{ agreed: true, agreed_at: new Date().toISOString(), plan_renewal_offers: false },
      ...{ copy_version, text_sha256: consultConsentTextSha256(copy_version) },
    };
    const no = Object.fromEntries(['P1', 'P2', 'P3', 'P4', 'P5', 'P6', 'P7'].map((k) => [k, 'no']));
    const answers = {
      ...{ G1: 'fat_loss', B1: 'female', B2: '1990-05-05', L1: 'moderate', T1: 'beginner' },
      ...{
        B3: { height_cm: 165, weight_lbs: 150, unit: 'imperial' },
        T3: 'no',
        S1: '3',
        S3: 'gym',
      },
      ...{ N1: 'none', N2: ['nothing'], ...no, C1: day(inDays(5)), ...over },
    };
    await onboarding.saveConsultation(who, { version: CONSULTATION_VERSION, answers: { P0 } });
    await onboarding.saveConsultation(who, { version: CONSULTATION_VERSION, answers });
    return onboarding.complete(who);
  };

  beforeAll(async () => {
    process.env.FEATURE_CONTRACTS_ENABLED = 'false';
    for (const level of ['warn', 'log', 'error'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    // The house programs, as the seed script stores them: the consultation ends with one.
    const only = (dir: string, name: RegExp) =>
      path(ROOT, dir, readdirSync(path(ROOT, dir)).filter((f) => name.test(f))[0]);
    const raw = readFileSync(only('seed', /-programs\.v1\.json$/), 'utf8');
    const move = { category: 'strength', primary_muscle: 'full body' };
    await prisma.exerciseCatalogItem.createMany({
      data: parseFixture(raw).exercise_slugs.map((slug) => ({ slug, name: slug, ...move })),
      skipDuplicates: true,
    });
    const seed: { seedConsultationPrograms: (...a: unknown[]) => Promise<unknown> } = await import(
      only('scripts', /^seed-.*-programs\.ts$/)
    );
    const house = await person('House', { role: 'coach' });
    const how = { env: {}, coachId: house, allMembersName: 'All', dryRun: false, house: true };
    await seed.seedConsultationPrograms(prisma, raw, how);
  }, 120_000);
  afterAll(() => prisma.$disconnect());

  describe('LO seat: a program the coach touched, at the end of the sign-up questions', () => {
    const rowsOf = async (who: string) => {
      const rows = await prisma.clientWorkoutAssignment.findMany({
        where: { client_id: who },
        orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
        select: {
          ...{ id: true, scheduled_for: true },
          workout_plan: { select: { program: { select: { name: true } } } },
        },
      });
      return rows.map((d) => ({
        id: d.id,
        day: day(d.scheduled_for),
        of: `${d.workout_plan.program?.name}`,
      }));
    };
    type Row = Awaited<ReturnType<typeof rowsOf>>[number];
    const plus = (d: string, n: number) => day(new Date(Date.parse(d) + n * DAY));
    const later = async () => {
      for (let i = 1; i < 6; i++) await cron.runOnce(new Date(Date.now() + i * DAY));
    };
    const start = async (name: string, welcome = false) => {
      const mia = await newCoach('Mia');
      const pack = await live(mia.id, 'Start');
      if (welcome) await packages.setWelcome(mia.id, pack, true);
      const who = await person(name);
      await join(who, mia.link);
      const rows = await rowsOf(who);
      expect(rows).toHaveLength(4);
      return { who, caller: stub<never>({ id: mia.id, role: 'coach' }), rows };
    };
    const move = (caller: never, who: string, a: Row, by: number, also: Row[] = []) =>
      planDays.move(
        ...[caller, who, { id: a.id, from: a.day, to: plus(a.day, by), also: also.map((d) => d.id) }],
        ...([randomUUID(), stub({})] as [string, never]),
      );

    it('LO1 any one day moved, or the whole rest with it: nothing else changes, later runs neither', async () => {
      for (const [n, rest] of [[0, 0], [1, 0], [3, 0], [0, 3], [1, 2]]) {
        const { who, caller, rows } = await start('Ona One');
        await move(caller, who, rows[n], 3, rows.slice(n + 1, n + 1 + rest));
        const put = await rowsOf(who);
        expect(put.filter((d, i) => JSON.stringify(d) !== JSON.stringify(rows[i])).length).toBeGreaterThan(0);
        await consults(who);
        expect(await rowsOf(who)).toEqual(put);
        await later();
        await consults(who).catch(() => undefined);
        expect(await rowsOf(who)).toEqual(put);
      }
    });

    it('LO2 moved there and back again: still the day of the coach', async () => {
      const { who, caller, rows } = await start('Tao Two');
      await move(caller, who, rows[0], 1);
      await move(caller, who, { ...rows[0], day: plus(rows[0].day, 1) }, -1);
      expect(await rowsOf(who)).toEqual(rows);
      await consults(who);
      expect(await rowsOf(who)).toEqual(rows);
    });

    it('LO3 only a note written on a day: the dates stay', async () => {
      const { who, caller, rows } = await start('Nia Note');
      const week = await planDays.readWeek(caller, who, rows[2].day, stub({}));
      const d = week.days.find((x) => x.id === rows[2].id)!;
      const sent = { version: d.version, note: 'Slow and clean.' };
      await planDays.saveDay(caller, who, d.id, sent, randomUUID(), stub({}));
      await consults(who);
      expect(await rowsOf(who)).toEqual(rows);
    });

    it('LO4 a day of the coach added by hand: none lost, none twice, one package program', async () => {
      const { who, caller, rows } = await start('Ada Add');
      const coach_id = (caller as unknown as { id: string }).id;
      const own = { coach_id, name: 'Extra', is_template: true };
      const bench = { exercise_external_id: 'bench', order: 0, sets: 3, reps_or_duration_seconds: 8 };
      const { id } = await prisma.workoutPlan.create({
        data: { ...own, type: 'strength', exercises: { create: bench } },
      });
      await planDays.add(
        ...[caller, who, { workout_plan_id: id, day: plus(rows[0].day, 1) }, randomUUID()],
        stub({}),
      );
      await consults(who);
      const now = await rowsOf(who);
      expect(now).toHaveLength(5);
      expect(now.filter((d) => d.of === 'undefined').map((d) => d.day)).toEqual([plus(rows[0].day, 1)]);
      const by = (Date.parse(day(inDays(5))) - Date.parse(rows[0].day)) / DAY;
      expect(now.filter((d) => d.of === 'Start program')).toEqual(
        rows.map((d) => ({ ...d, day: plus(d.day, by) })),
      );
    });

    it('LO5 a yes among the health questions, one welcome day moved: the coach\'s days stay, none lost', async () => {
      const { who, caller, rows } = await start('Yan Yes', true);
      await move(caller, who, rows[1], 1);
      const put = await rowsOf(who);
      const { program: shown } = await consults(who, { P4: 'yes', C1: day(inDays(1)) });
      await later();
      const now = await rowsOf(who);
      expect(now.filter((d) => d.of === 'Start program')).toEqual(put);
      expect(now.filter((d) => d.of === shown.name)).toHaveLength(now.length - 4);
      expect(new Set(now.map((d) => d.id)).size).toBe(now.length);
    });

    it('LO6 the move and the last answer in one moment: four days, each once, the gaps or the move kept', async () => {
      const seen: string[] = [];
      for (let i = 0; i < 6; i++) {
        const { who, caller, rows } = await start('Rae Race');
        const [moved, ended] = await Promise.allSettled([
          new Promise((r) => setTimeout(r, i * 15)).then(() => move(caller, who, rows[0], 1)),
          consults(who),
        ]);
        const now = await rowsOf(who);
        seen.push(`${moved.status} ${ended.status} ${rows.map((d) => d.day)} > ${now.map((d) => d.day)}`);
        expect(now.map((d) => d.id).sort()).toEqual(rows.map((d) => d.id).sort());
        expect(new Set(now.map((d) => d.of))).toEqual(new Set(['Start program']));
      }
      process.stdout.write(`LO6 ${seen.join(' | ')}\n`);
    });
  });
});
