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
import { clientWeek } from '../../src/coach/client-week';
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
import { takeOffPlan } from '../../src/workout-builder/planned-workout-removal';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { plannedDay } from '../../src/workout/planned-day';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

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
/** The day a workout stands on for the client, as the phone and the coach's page read it: here, on the Pacific coast. */
const PACIFIC = 'America/Los_Angeles';
const planned = (d: Date) => plannedDay(d, clientWeek(new Date(), PACIFIC).dayOf);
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

  /** One minute of the server's own clock: the tick as it runs there, which only a test run leaves out. */
  const minute = async () => {
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = 'live';
    await cron.tick().finally(() => (process.env.NODE_ENV = was));
  };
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
  /** `n` days after the client's own today. */
  const local = (n: number) => day(new Date(Date.parse(planned(new Date())) + n * DAY));
  /** The days of one program in the calendar, as the client reads them. */
  const days = async (who: string, name: string) => {
    const where = { client_id: who, workout_plan: { program: { name } } };
    const rows = await prisma.clientWorkoutAssignment.findMany({ where });
    return rows.map((r) => planned(r.scheduled_for)).sort();
  };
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

  describe('was right before', () => {
    it('(a) pays: the whole set once, the notice told twice, two at once, and once more later', async () => {
      const kim = await newCoach('Kim');
      const sold = await live(kim.id, 'Twelve weeks', { amount_cents: 4900 });
      const ann = await person('Ann Ash');
      expect(await join(ann, kim.link)).toBe('checkout_required: Twelve weeks');
      expect(await has(ann)).toEqual(NOTHING);
      const notice = await pays(ann, sold, kim.link);
      const same = randomUUID();
      await notice(same);
      await notice(same);
      await Promise.all([notice(), notice()]);
      await minute();
      expect(await has(ann)).toEqual(whole('Twelve weeks', 'Ann'));
      await notice();
      await minute();
      expect(await has(ann)).toEqual(whole('Twelve weeks', 'Ann'));
      expect(await prisma.clientPurchase.count({ where: { client_user_id: ann } })).toBe(1);
    });

    it("(b) joins without paying, the coach's only package holds the set; (d) archived and back", async () => {
      const mia = await newCoach('Mia');
      await live(mia.id, 'Start');
      const bea = await person('Bea Bell');
      expect(await join(bea, mia.link)).toBe('granted: Start, created');
      expect(await has(bea)).toEqual(whole('Start', 'Bea'));
      expect(await join(bea, mia.link)).toBe('granted: Start, already_active');
      await coach.archiveClient(mia.id, bea, 'coach');
      await minute();
      await coach.unarchiveClient(mia.id, bea, 'coach');
      await minute();
      expect(await has(bea)).toEqual(whole('Start', 'Bea'));
    });

    it('(c) given by the coach: a code paid outside the app, and a free code entered twice', async () => {
      const kim = await newCoach('Kim');
      const sold = await live(kim.id, 'Gift', { amount_cents: 4900 });
      const cleo = await person('Cleo Cox');
      expect(await join(cleo, await codeFor(kim.id, sold, 'prepaid'))).toBe(
        'granted: Gift, created',
      );
      expect(await has(cleo)).toEqual(whole('Gift', 'Cleo'));
      const cam = await person('Cam Cox', { coach_id: kim.id });
      const gift = await codeFor(kim.id, sold, 'free');
      await join(cam, gift);
      await join(cam, gift);
      expect(await has(cam)).toEqual(whole('Gift', 'Cam'));
    });

    it('(d) the time is over and the same package is bought again: a new program, no second welcome', async () => {
      const kim = await newCoach('Kim');
      const four = await live(kim.id, 'Four weeks', { amount_cents: 4900, duration_periods: 4 });
      const dee = await person('Dee Dow');
      await (
        await pays(dee, four, kim.link)
      )();
      await minute();
      const where = { client_user_id: dee };
      await prisma.clientPurchase.updateMany({ where, data: { access_expires_at: inDays(-7) } });
      await (
        await pays(dee, four)
      )();
      await minute();
      const { programs, chat } = await has(dee);
      expect({ programs, chat }).toEqual({
        programs: { 'Four weeks program': 8 },
        chat: [HELLO('Dee')],
      });
    });
  });

  describe('the welcome package', () => {
    it('chosen: everyone who joins free from now on is given it, once; who is here already is not', async () => {
      const lee = await newCoach('Lee');
      const ben = await person('Ben Bell');
      expect(await join(ben, lee.link)).toBe('granted: Getting started, created');
      // The set-up put a free package without a set on the coach's own link.
      const first = await live(lee.id, 'First package', {}, false);
      const own = { invite_code_package_id: first, invite_code_grant_mode: 'free' as const };
      await prisma.coachProfile.update({ where: { user_id: lee.id }, data: own });
      const welcome = await live(lee.id, 'Welcome');
      const ria = await person('Ria Roe');
      expect(await join(ria, lee.link)).toBe('granted: First package, created');
      expect(await has(ria)).toEqual(NOTHING);

      await packages.setWelcome(lee.id, welcome, true);
      const bob = await person('Bob Bell');
      expect(await join(bob, lee.link)).toBe('granted: Welcome, created');
      expect(await has(bob)).toEqual(whole('Welcome', 'Bob'));
      expect(await join(bob, lee.link)).toBe('granted: Welcome, already_active');
      expect(await join(ben, lee.link)).toBe('granted: Getting started, already_active');
      await join(ria, lee.link);
      expect([await has(bob), await has(ben), await has(ria)]).toEqual([
        whole('Welcome', 'Bob'),
        ...[NOTHING, NOTHING],
      ]);
      // A package the coach picked for one code is what that code gives.
      const cy = await person('Cy Cox');
      const code = await codeFor(lee.id, first, 'free');
      expect(await join(cy, code)).toBe('granted: First package, created');

      await packages.setWelcome(lee.id, welcome, false);
      expect(await join(await person('Ida Ito'), lee.link)).toBe('granted: First package, created');
    });

    it('never in the place of a payment, and never a package with a price', async () => {
      const kim = await newCoach('Kim');
      const sold = await live(kim.id, 'Sold', { amount_cents: 4900 });
      const welcome = await live(kim.id, 'Welcome');
      await packages.setWelcome(kim.id, welcome, true);
      const ann = await person('Ann Ash');
      expect(await join(ann, kim.link)).toBe('checkout_required: Sold');
      expect(await has(ann)).toEqual(NOTHING);
      const refused = { response: { code: 'PACKAGE_CANNOT_WELCOME' } };
      await expect(packages.setWelcome(kim.id, sold, true)).rejects.toMatchObject(refused);
      const draft = await packages.create(kim.id, { name: 'Draft', amount_cents: 0 });
      await expect(packages.setWelcome(kim.id, draft.id, true)).rejects.toMatchObject(refused);
      const lee = await newCoach('Lee');
      await expect(packages.setWelcome(lee.id, welcome, true)).rejects.toMatchObject({
        response: { code: 'PACKAGE_NOT_FOUND' },
      });
      await packages.update(kim.id, welcome, { amount_cents: 2900 });
      expect((await packages.getOwnedDetail(kim.id, welcome)).welcome).toBe(false);
    });

    it('one per coach, two chosen in the same moment', async () => {
      const kim = await newCoach('Kim');
      const two = [await live(kim.id, 'One', {}, false), await live(kim.id, 'Two', {}, false)];
      await Promise.all(two.map((id) => packages.setWelcome(kim.id, id, true)));
      const chosen = (await packages.listForCoach(kim.id)).filter((p) => p.welcome);
      expect(chosen).toHaveLength(1);
    });

    it('a program and a meal plan that run already stay alone: the new program waits, the meal plan is left out', async () => {
      const [old, lee] = [await newCoach('Old'), await newCoach('Lee')];
      await live(old.id, 'Before');
      const welcome = await live(lee.id, 'Welcome');
      await packages.setWelcome(lee.id, welcome, true);
      const eli = await person('Eli Eck');
      await join(eli, old.link);
      await prisma.user.update({ where: { id: eli }, data: { coach_id: null } });
      expect(await join(eli, lee.link)).toBe('granted: Welcome, created');
      expect(await has(eli)).toEqual({
        ...{ programs: { 'Before program': 4, 'Welcome program': 4 }, food: ['Before meals'] },
        chat: [HELLO('Eli'), HELLO('Eli')],
      });
      // Two weeks of the one before, then the new one.
      expect(await days(eli, 'Welcome program')).toEqual([14, 16, 21, 23].map(local));
      expect(await list(lee.id, welcome)).toEqual({
        'Eli Eck': {
          ...{ given: ['message'], coming: ['program', 'check-in'], failed: [] },
          left_out: ['Meal plan'],
        },
      });
    });

    it('a yes among the health questions: the set comes, and the coach is told once, as before', async () => {
      const lee = await newCoach('Lee');
      const welcome = await live(lee.id, 'Welcome');
      await packages.setWelcome(lee.id, welcome, true);
      const fay = await person('Fay Fox');
      const then = new Date();
      const flagged = { screening_any_yes: true, screening_flagged_at: then, completed_at: then };
      await prisma.clientOnboardingIntake.create({
        data: { client_id: fay, version: CONSULTATION_VERSION, answers: {}, ...flagged },
      });
      await join(fay, lee.link);
      await join(fay, lee.link);
      expect(await has(fay)).toEqual(whole('Welcome', 'Fay'));
      const notes = await prisma.notification.findMany({ where: { user_id: lee.id } });
      expect(notes.map((n) => n.body)).toEqual([FLAGGED_JOIN_ALERT_BODY]);
    });
  });

  describe('the end of the sign-up questions', () => {
    const joins = async (name: string) => {
      const mia = await newCoach('Mia');
      await live(mia.id, 'Start');
      const who = await person(name);
      await join(who, mia.link);
      return who;
    };
    const first = async (who: string) => {
      const order = { orderBy: { scheduled_for: 'asc' as const } };
      const d = await prisma.clientWorkoutAssignment.findFirst({
        where: { client_id: who },
        ...order,
      });
      return planned(d!.scheduled_for);
    };

    it("keeps the program of the coach's package, from the day the client picks; no second one", async () => {
      const gus = await joins('Gus Gray');
      const { program: shown } = await consults(gus);
      expect(await has(gus)).toEqual(whole('Start', 'Gus'));
      expect(await first(gus)).toBe(day(inDays(5)));
      expect(shown).toMatchObject({ name: 'Start program', weeks: 2, days_per_week: 2 });
      expect(shown.why).toEqual(['Your coach chose this program for you.']);
      expect(shown.start_date).toBe(day(inDays(5)));
    });

    it('a program somebody has touched keeps its days', async () => {
      const hal = await joins('Hal Hay');
      const where = { client_id: hal };
      const one = await prisma.clientWorkoutAssignment.findFirstOrThrow({
        where,
        orderBy: { scheduled_for: 'asc' },
      });
      await prisma.clientWorkoutAssignment.update({
        where: { id: one.id },
        data: { started_at: new Date() },
      });
      await consults(hal);
      expect(await first(hal)).toBe(planned(one.scheduled_for));
      expect(Object.keys((await has(hal)).programs)).toEqual(['Start program']);
    });

    it('a day the coach only moved by hand stays where the coach put it, and no day comes twice', async () => {
      const mia = await newCoach('Mia');
      await live(mia.id, 'Start');
      const ned = await person('Ned Nye');
      await join(ned, mia.link);
      const days = async () => {
        const rows = await prisma.clientWorkoutAssignment.findMany({
          where: { client_id: ned },
          orderBy: { id: 'asc' },
          select: { id: true, scheduled_for: true },
        });
        return rows.map((d) => ({ id: d.id, day: planned(d.scheduled_for) }));
      };
      const [one] = (await days()).sort((a, b) => a.day.localeCompare(b.day));
      const to = day(new Date(Date.parse(one.day) + DAY));
      const caller = { id: mia.id, role: 'coach' };
      const move = { id: one.id, from: one.day, to };
      await planDays.move(stub(caller), ned, move, randomUUID(), stub({}));
      const put = await days();
      expect(put).toHaveLength(4);
      expect(put).toContainEqual({ id: one.id, day: to });

      const { program: shown } = await consults(ned);
      expect(shown.name).toBe('Start program');
      expect(await days()).toEqual(put);
      expect(await has(ned)).toEqual(whole('Start', 'Ned'));
    });

    it('a yes among the health questions: the gentle program comes as before', async () => {
      const ivy = await joins('Ivy Ire');
      const { program: shown } = await consults(ivy, { P4: 'yes' });
      expect(shown.key).toBe('steady-foundations');
      expect(Object.keys((await has(ivy)).programs)).toHaveLength(2);
    });

    it('a yes among the health questions: the gentle program is alone, the welcome package starts after it', async () => {
      const lee = await newCoach('Lee');
      const welcome = await live(lee.id, 'Welcome');
      const more = { asset_type: 'workout_program', asset_id: await program(lee.id, 'More') };
      const [third, release_at] = [{ offset_days: 2 }, inDays(60).toISOString()];
      for (const on of [
        { cadence_kind: 'relative_to_purchase', cadence_payload: third },
        { cadence_kind: 'fixed_calendar', cadence_payload: { release_at } },
      ])
        await contents.attach(lee.id, lee.id, welcome, stub({ ...more, ...on }));
      await packages.setWelcome(lee.id, welcome, true);
      const ivy = await person('Ivy Ire');
      expect(await join(ivy, lee.link)).toBe('granted: Welcome, created');
      const coming = async () => {
        const drops = await prisma.scheduledDrop.findMany({
          where: { asset_id: more.asset_id, client_purchase: { client_user_id: ivy } },
          orderBy: { cadence_kind: 'desc' },
        });
        return drops.map((d) => +d.fire_at! / DAY);
      };
      const [joined, before] = [await first(ivy), await coming()];

      const { program: shown } = await consults(ivy, { P4: 'yes', C1: day(inDays(1)) });
      expect(shown.key).toBe('steady-foundations');
      const rows = await prisma.clientWorkoutAssignment.findMany({
        where: { client_id: ivy },
        orderBy: { scheduled_for: 'asc' },
        select: { scheduled_for: true, workout_plan: { select: { program: true } } },
      });
      const own = rows.map((r) => `${r.workout_plan.program?.name} ${planned(r.scheduled_for)}`);
      const gentle = own.filter((r) => r.startsWith(shown.name));
      expect(gentle[0]).toBe(`${shown.name} ${day(inDays(1))}`);
      // Four weeks of the gentle one, then the package's own, its days as far apart as the coach made them.
      const after = [29, 31, 36, 38].map((n) => `Welcome program ${day(inDays(n))}`);
      expect(own).toEqual([...gentle, ...after]);
      // What the package had still to give waits as long; a date of the coach's that is later anyway stays.
      const waits = (Date.parse(day(inDays(29))) - Date.parse(joined)) / DAY;
      const [moved, fixed] = await coming();
      expect([moved - before[0], fixed]).toEqual([waits, before[1]]);
      const { food, chat } = await has(ivy);
      expect({ food, chat }).toEqual({ food: ['Welcome meals'], chat: [HELLO('Ivy')] });
    });

    it('a package without a program: the consultation gives its own, as before', async () => {
      const lee = await newCoach('Lee');
      const jo = await person('Jo Jay');
      await join(jo, lee.link);
      const { program: shown } = await consults(jo);
      expect(shown.why).toHaveLength(3);
      expect(Object.keys((await has(jo)).programs)).toEqual([shown.name]);
    });
  });

  describe('who has a ready program when they join', () => {
    const WELCOME = 'Welcome program';
    const AFTER = [29, 31, 36, 38];
    const teaches = async () => {
      const lee = await newCoach('Lee');
      const welcome = await live(lee.id, 'Welcome');
      await packages.setWelcome(lee.id, welcome, true);
      return { ...lee, welcome };
    };
    /** Ends the sign-up questions without a coach: a ready program of four weeks, from tomorrow. */
    const trains = async (name: string, over: Json = {}) => {
      const who = await person(name);
      const { program: ready } = await consults(who, { C1: local(1), ...over });
      return { who, ready: ready.name };
    };
    const enters = (who: string, code: string) => invites.attachUserToCoachByCode(who, code);
    const readyDays = (client_id: string, name: string) =>
      prisma.clientWorkoutAssignment.findMany({
        where: { client_id, workout_plan: { program: { name } } },
        orderBy: { scheduled_for: 'asc' },
        select: { id: true, scheduled_for: true, workout_plan: { select: { program_id: true } } },
      });
    /** So many days go by for what the client has in the calendar, and since they joined. */
    const ago = async (who: string, n: number) => {
      await prisma.$executeRaw`UPDATE "ClientWorkoutAssignment"
        SET "scheduled_for" = "scheduled_for" - make_interval(days => ${n}::int) WHERE "client_id" = ${who}`;
      await prisma.$executeRaw`UPDATE "ClientPurchase"
        SET "created_at" = "created_at" - make_interval(days => ${n}::int) WHERE "client_user_id" = ${who}`;
      await prisma.$executeRaw`UPDATE "ScheduledDrop" AS d
        SET "fire_at" = d."fire_at" - make_interval(days => ${n}::int),
          "created_at" = d."created_at" - make_interval(days => ${n}::int)
        FROM "ClientPurchase" p WHERE p."id" = d."client_purchase_id" AND p."client_user_id" = ${who}`;
    };
    const takesOff = (coach_id: string, who: string, program_id: string) =>
      prisma.$transaction((tx) =>
        takeOffPlan(
          tx,
          { actorId: coach_id, tenantId: coach_id, clientId: who },
          { programIds: [program_id] },
        ),
      );

    it("the coach's welcome program starts when the ready one ends, once; the rest comes as at every joining", async () => {
      const lee = await teaches();
      const { who, ready } = await trains('Nora North');
      const before = await days(who, ready);
      expect(before[0]).toBe(local(1));
      expect(await join(who, lee.link)).toBe('granted: Welcome, created');
      await minute();
      expect(await days(who, ready)).toEqual(before);
      expect(await days(who, WELCOME)).toEqual(AFTER.map(local));
      const { food, chat } = await has(who);
      expect({ food, chat }).toEqual({ food: ['Welcome meals'], chat: [HELLO('Nora')] });
      const coming = ['program', 'check-in'];
      expect(await list(lee.id, lee.welcome)).toEqual({
        'Nora North': { ...GIVEN, given: ['meal plan', 'message'], coming },
      });
    });

    it('what the package gives later waits as long; a date of the coach that is later anyway stays', async () => {
      const lee = await teaches();
      const more = { asset_type: 'workout_program', asset_id: await program(lee.id, 'More') };
      const release_at = inDays(60).toISOString();
      for (const on of [
        { cadence_kind: 'relative_to_purchase', cadence_payload: { offset_days: 2 } },
        { cadence_kind: 'fixed_calendar', cadence_payload: { release_at } },
      ])
        await contents.attach(lee.id, lee.id, lee.welcome, stub({ ...more, ...on }));
      const bench = { exercise_external_id: 'bench', order: 0, sets: 3 };
      const exercises = { create: { ...bench, reps_or_duration_seconds: 8 } };
      const { id: asset_id } = await prisma.workoutPlan.create({
        data: { coach_id: lee.id, name: 'Test day', type: 'strength', exercises },
      });
      const once = { asset_type: 'workout_plan', asset_id, cadence_kind: 'immediate' };
      await contents.attach(lee.id, lee.id, lee.welcome, stub({ ...once, cadence_payload: {} }));
      const { who } = await trains('Nora North');
      await join(who, lee.link);
      const single = { client_id: who, workout_plan: { name: 'Test day' } };
      const [test] = await prisma.clientWorkoutAssignment.findMany({ where: single });
      expect(planned(test.scheduled_for)).toBe(local(29));
      const drops = await prisma.scheduledDrop.findMany({
        where: { asset_id: more.asset_id, client_purchase: { client_user_id: who } },
        orderBy: { cadence_kind: 'desc' },
      });
      expect(drops.map((d) => [d.status, planned(d.fire_at!)])).toEqual([
        ['pending', local(31)],
        ['pending', planned(new Date(release_at))],
      ]);
    });

    it('the coach takes the ready program off: the welcome program starts the next day', async () => {
      const lee = await teaches();
      const { who, ready } = await trains('Nora North');
      await join(who, lee.link);
      const [first] = await readyDays(who, ready);
      await takesOff(lee.id, who, first.workout_plan.program_id!);
      expect(await days(who, ready)).toEqual([]);
      expect(await days(who, WELCOME)).toEqual([1, 3, 8, 10].map(local));
    });

    it('not so after a yes among the health questions, nor once somebody has touched it', async () => {
      const lee = await teaches();
      const ivy = await trains('Ivy Ire', { P4: 'yes' });
      const hal = await trains('Hal Hay');
      for (const { who } of [ivy, hal]) await join(who, lee.link);
      const where = { client_id: hal.who, workout_plan: { program: { name: WELCOME } } };
      await prisma.clientWorkoutAssignment.updateMany({ where, data: { started_at: new Date() } });
      for (const { who, ready } of [ivy, hal]) {
        const [first] = await readyDays(who, ready);
        await takesOff(lee.id, who, first.workout_plan.program_id!);
        expect(await days(who, WELCOME)).toEqual(AFTER.map(local));
      }
    });

    it('the coach moves the last day of the ready program: the welcome program waits as much longer', async () => {
      const lee = await teaches();
      const { who, ready } = await trains('Nora North');
      await join(who, lee.link);
      const [last] = (await readyDays(who, ready)).reverse();
      const from = planned(last.scheduled_for);
      const to = day(new Date(Date.parse(from) + 3 * DAY));
      const caller = { id: lee.id, role: 'coach' };
      await planDays.move(stub(caller), who, { id: last.id, from, to }, randomUUID(), stub({}));
      expect(await days(who, WELCOME)).toEqual(AFTER.map((n) => local(n + 3)));
    });

    it('leaves the coach at once: nothing more comes from there; the next coach follows what is planned', async () => {
      const [lee, max] = [await teaches(), await teaches()];
      const [pia, two] = [await trains('Pia Penn'), await trains('Tom Tell')];
      await join(two.who, lee.link);
      await enters(pia.who, lee.link);
      const leave = { where: { id: { in: [pia.who, two.who] } }, data: { coach_id: null } };
      await prisma.user.updateMany(leave);
      await minute();
      expect(await days(pia.who, WELCOME)).toEqual([]);
      for (const { who } of [pia, two]) await join(who, max.link);
      expect(await days(pia.who, WELCOME)).toEqual(AFTER.map(local));
      // Two welcome programs never run side by side.
      const both = [...AFTER, 43, 45, 50, 52];
      expect(await days(two.who, WELCOME)).toEqual(both.map(local));
      const where = { client_id: two.who, workout_plan: { coach_id: lee.id } };
      const [old] = await prisma.clientWorkoutAssignment.findMany({
        where,
        select: { workout_plan: { select: { program_id: true } } },
      });
      await takesOff(max.id, two.who, old.workout_plan.program_id!);
      expect(await days(two.who, WELCOME)).toEqual(AFTER.map(local));
    });

    it('joined before this was built: it follows the ready one, or starts today when that is over', async () => {
      const lee = await teaches();
      const [nora, oda, ben] = [
        await trains('Nora North'),
        await trains('Oda Oak'),
        await trains('Ben Bell'),
      ];
      for (const { who } of [nora, oda, ben]) await enters(who, lee.link);
      await ago(nora.who, 10);
      await ago(oda.who, 40);
      // The coach read that it was left out, and gave one by hand since.
      const own = { masterProgramId: await program(lee.id, 'By hand'), tenantCoachId: lee.id };
      await new ProgramDeliveryService(prisma).deliver({
        ...{ ...own, actingUserId: lee.id, clientId: ben.who, startAt: inDays(30) },
        deliveryKey: `bulk:${randomUUID()}`,
        authorKind: 'coach',
        source: 'bulk_assign',
      });
      await minute();
      expect(await days(nora.who, WELCOME)).toEqual(AFTER.map((n) => local(n - 10)));
      expect(await days(oda.who, WELCOME)).toEqual([0, 2, 7, 9].map(local));
      expect(await days(ben.who, WELCOME)).toEqual([]);
      const { 'Ben Bell': read } = await list(lee.id, lee.welcome);
      expect(read.left_out).toEqual(['Program']);
    });
  });

  describe('an evening on the Pacific coast, when it is the next day in UTC already', () => {
    beforeAll(() => {
      // Only the date is held still, at the next 01:00 UTC: 5 or 6 in the afternoon there.
      const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
      const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
      jest.useFakeTimers({
        now: Date.parse(day(inDays(1))) + DAY / 24,
        doNotFake: [...timers, ...ticks, 'performance', 'hrtime'],
      });
    });
    afterAll(() => {
      jest.useRealTimers();
    });
    const joins = async (name: string) => {
      const mia = await newCoach('Mia');
      await live(mia.id, 'Start');
      const who = await person(name);
      await prisma.notificationPreferences.create({
        data: { user_id: who, timezone: PACIFIC, timezone_updated_at: new Date() },
      });
      await join(who, mia.link);
      return who;
    };
    const calendar = async (who: string) => {
      const rows = await prisma.clientWorkoutAssignment.findMany({ where: { client_id: who } });
      return rows.map((r) => planned(r.scheduled_for)).sort();
    };

    it('the program starts on the day the client picks, not the day before', async () => {
      const gus = await joins('Gus Gray');
      expect(await calendar(gus)).toEqual([0, 2, 7, 9].map(local));
      await consults(gus, { C1: local(1) });
      expect(await calendar(gus)).toEqual([1, 3, 8, 10].map(local));
    });

    it('the last day of a ready program is this evening: the welcome program does not start beside it', async () => {
      const lee = await newCoach('Lee');
      await packages.setWelcome(lee.id, await live(lee.id, 'Welcome'), true);
      const who = await person('Nora North');
      await prisma.notificationPreferences.create({
        data: { user_id: who, timezone: PACIFIC, timezone_updated_at: new Date() },
      });
      const { program: ready } = await consults(who, { C1: local(1) });
      const last = Date.parse((await days(who, ready.name)).reverse()[0]);
      const by = (last - Date.parse(local(0))) / DAY;
      await prisma.$executeRaw`UPDATE "ClientWorkoutAssignment"
        SET "scheduled_for" = "scheduled_for" - make_interval(days => ${by}::int) WHERE "client_id" = ${who}`;
      await join(who, lee.link);
      // Four weeks from the first day, which was so many days ago.
      const start = 29 - by;
      expect(start).toBeGreaterThan(0);
      expect(await days(who, 'Welcome program')).toEqual([0, 2, 7, 9].map((n) => local(start + n)));
    });

    it('the meal plan is on the food page the same evening', async () => {
      const bea = await joins('Bea Bell');
      const { assignments } = await meals.getTodayForClient(bea, local(0));
      expect(assignments.map((a) => a.daily_meal_plan.name)).toEqual(['Start meals']);
    });
  });

  it('the coach reads what each client was given, what is to come and what failed', async () => {
    const mia = await newCoach('Mia');
    const start = await live(mia.id, 'Start');
    await join(await person('Bea Bell'), mia.link);
    const template = { program: { coach_id: mia.id, is_template: true } };
    await prisma.workoutPlan.updateMany({ where: template, data: { archived_at: new Date() } });
    await join(await person('Eve Eddy'), mia.link);
    told.length = 0;
    // Ten hours hold the five tries of a piece, and never reach the check-in of day 3, whatever the hour is now.
    for (let i = 1; i < 6; i++) await cron.runOnce(new Date(Date.now() + i * 2 * 3_600_000));
    expect(await list(mia.id, start)).toEqual({
      'Bea Bell': GIVEN,
      'Eve Eddy': { ...GIVEN, given: ['meal plan', 'message'], failed: ['Program'] },
    });
    expect(told).toEqual([
      'One of your clients did not get "Program" from their package. Open the client to give it to them.',
    ]);
  });
});
