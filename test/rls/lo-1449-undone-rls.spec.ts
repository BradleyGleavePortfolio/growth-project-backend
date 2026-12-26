// @ts-nocheck
/**
 * UNPAID-PLAN-CLOSES-BE: a plan nobody paid for closes to the client by itself on day 10 and comes back by itself when
 * it is paid; nothing is erased (owner #203-E232, #203-E233). Riley, coached by Sam (made up), has the free package
 * "Getting started" and the plan "Strength Coaching", whose renewal fails on day 0. Over HTTP through the real
 * AppModule on the replayed migration chain: the packages are filled, bought and delivered by the real services, the
 * money comes as payment events to the real BillingService and the lock is the real day 10 sweep. Stand-ins: the
 * sign-in check (the bearer token is the user's id), the rate limit, the payment service, file storage and video links.
 * "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
jest.mock('../../src/checkout/dunning-v2/unpaid-plan-pieces', () => jest.requireActual('../../src/checkout/dunning-v2/lo-mut-pieces'));
jest.mock('../../src/checkout/dunning-v2/dunning-lockout.guard', () => jest.requireActual('../../src/checkout/dunning-v2/lo-mut-guard'));
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'node:net';
import { type INestApplication, ValidationPipe } from '@nestjs/common';
import { SchedulerRegistry } from '@nestjs/schedule';
import { Test } from '@nestjs/testing';
import { AiEgressService } from '../../src/ai-egress/ai-egress.service';
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { ClientContextService } from '../../src/ai/context/client-context.service';
import { WorkoutContextService } from '../../src/ai/context/workout-context.service';
import { ClientPathChangeMaterializer } from '../../src/ai/gateway/materialisers/client-path-change.materialiser';
import { AppModule } from '../../src/app.module';
import { JwksVerifierService } from '../../src/auth/jwks.service';
import { BillingService } from '../../src/billing/billing.service';
import { DunningV2Service } from '../../src/checkout/dunning-v2/dunning-v2.service';
import { STORAGE_PROVIDER } from '../../src/coach-media/storage-provider';
import { StripeConnectApiService } from '../../src/connect/stripe-connect-api.service';
import { ConsentScope, ConsentService } from '../../src/consent/consent.service';
import { CopilotTurnService } from '../../src/copilot/copilot-turn';
import { CopilotService } from '../../src/copilot/copilot.service';
import { WorkoutReminderService } from '../../src/engagement/workout-reminder.service';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackageContentsService } from '../../src/packages/package-contents.service';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { RealMealPlansService } from '../../src/real-meal-plans/real-meal-plans.service';
import { RomanAdjustService } from '../../src/roman-adjust/roman-adjust.service';
import { RomanClientContextService } from '../../src/roman/context/roman-client-context.service';
import { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { inForceToday } from '../../src/real-meal-plans/meal-plan-notice';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { UserThrottlerGuard } from '../../src/throttler/user-throttler.guard';
import { MuxService } from '../../src/video/mux.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { workoutChangeStillDue } from '../../src/workout-builder/workout-change-notice';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const MUTANTS = [["p1", "an unpaid plan is not a refunded one", "4, 5: with a live package"], ["p2", "refunded by the status", "1, 2: of a package"], ["p3", "refunded by the mark", "a full refund is not a missing"], ["p4", "the mark until the restart", "4, 5: with a live package"], ["p5", "renewing only", "1, 2: of a package"], ["p6", "first question: a refund", "4, 5: with a live package"], ["p7", "first question: a missing payment", "1, 2, 10"], ["p16", "first question: of these clients", "4, 5: with a live package"], ["p17", "first question: the switch", "4, 5: with a live package"], ["p8", "plans of this client", "4, 5: with a live package"], ["p9", "refunded by then", "4, 5: with a live package"], ["p10", "not for a wholly locked client", "1, 3"], ["p11", "the refunded plan closes", "4, 5: with a live package"], ["p12", "its files stay", "4, 5: with a live package"], ["p13", "only files stay", "4, 5: with a live package"], ["p14p", "a video is a file", "4, 5: with a live package"], ["p14v", "a pdf is a file", "4, 5: with a live package"], ["p15", "such a file counts as kept", "pin: 2, 5"], ["k1", "the own grant", "2, 7"], ["k2", "this file", "2, 7"], ["k3", "not taken away", "2, 7"], ["k4", "a grant at all", "1, 3"], ["k5", "a purchase of this client", "2, 7"], ["k6", "refunded at all", "2: beside"], ["k7", "delivered", "2, 7"], ["k8", "the drop of this grant", "2: beside"], ["g4", "a fault opens", "8:"], ["g5", "a fault looks like a refusal", "8:"], ["g6", "the file is never asked", "1, 3"]];
const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('unpaid-plan-closes-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
jest.setTimeout(300_000);

const DAY = 86_400_000;
/** Day 0: the renewal fails, 09:00 in Los Angeles. */
const T0 = Date.parse('2026-10-05T16:00:00Z');
const on = (day: number) => new Date(T0 + day * DAY + 600_000);
const PLAN = 'Strength Coaching';
const FREE = 'Getting started';

/** Sam's own account can take payments; one that cannot makes a renewal wait and starts no ten days. */
const ACCOUNT = { charges_enabled: true, payouts_enabled: true, details_submitted: true };

/** What Riley's app is answered with the plan open: on day 9, after the payment, and for ever without this job. */
const OPEN = {
  workouts: { 'done Base one': 1, 'Base day': 8, 'Arm day': 1, 'First step': 9 },
  one: { arm: 200, base: 200, done: 200, first: 200 },
  meal_today: 'Lean days',
  meal_old_shape: 'Lean days',
  files: { 'Meal guide': 200, 'Squat video': 200, 'Welcome sheet': 200 },
  exercise_video: 'plays',
  content: { plan: 5, free: 2 },
  chat: ['Glad you are here', 'Week one is yours'],
};
/** From day 10 on: what the plan gave is gone, what was trained, the chat and the free package are not. */
const CLOSED = {
  workouts: { 'done Base one': 1, 'First step': 9 },
  one: { arm: 404, base: 404, done: 200, first: 200 },
  meal_today: 'none',
  meal_old_shape: 'none',
  files: { 'Meal guide': 404, 'Squat video': 404, 'Welcome sheet': 200 },
  exercise_video: 'none',
  content: { plan: 'closed_unpaid', free: 2 },
  chat: OPEN.chat,
};
/** After a full refund of the plan (REFUND-KEEPS-FILES-BE): the same is gone, but every file that was delivered opens. */
const REFUNDED = { ...CLOSED, files: OPEN.files, content: OPEN.content };

(DB_URL ? describe : describe.skip)('UNPAID-PLAN-CLOSES-BE', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const asked: Array<{ query: string; params: string }> = [];
  let app: INestApplication;
  let base = '';
  /** What the payment service says of a subscription; past due until told. */
  const subs = new Map<string, string>();
  const pay: Record<string, (id: string) => Promise<unknown>> = {
    retrieveSubscription: async (id) => ({
      ...{ id, status: subs.get(id) ?? 'past_due', latest_invoice: `in_${id}` },
      current_period_end: T0 / 1000 + 30 * 86_400,
    }),
    retrieveInvoice: async (id) => ({ id, status: 'open' }),
    listOpenInvoices: async () => [],
    retrieveAccount: async (id) => ({ id, ...ACCOUNT }),
    retrieveCharge: async (id) => ({
      ...{ id, amount: 4900, currency: 'usd', payment_intent: id.replace('ch_', 'pi_') },
      transfer_data: { destination: 'acct_sam' },
    }),
    resumeSubscriptionCollection: async () => ({
      ...{ status: 'active', current_period_end: T0 / 1000 + 60 * 86_400 },
    }),
    cancelSubscription: async (id) => ({ id, status: 'canceled' }),
  };
  const payments = new Proxy(pay, {
    get: (t, key) =>
      typeof key === 'symbol' || key === 'then' ? undefined : (t[key] ?? (async () => ({}))),
  });

  const call = async (who: string, method: string, path: string, body?: object) => {
    const headers = { 'content-type': 'application/json', authorization: `Bearer ${who}` };
    const res = await fetch(`${base}${path}`, {
      method,
      headers,
      body: body && JSON.stringify(body),
    });
    const text = await res.text();
    return { status: res.status, text, json: JSON.parse(text || 'null') };
  };
  const send = async (who: string, method: string, path: string, body: object) => {
    const res = await call(who, method, path, body);
    expect([path, res.status < 300 ? 'done' : res.text]).toEqual([path, 'done']);
    return res.json;
  };
  const read = async (who: string, path: string) => {
    const res = await call(who, 'GET', path);
    expect([path, res.status]).toEqual([path, 200]);
    return res.json;
  };

  const person = async (
    role: 'coach' | 'student',
    name: string,
    coach_id: string | null = null,
  ) => {
    const id = randomUUID();
    const email = `${name}-${id}@example.org`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name, role, coach_id } });
    return id;
  };
  const training = (
    coach_id: string,
    name: string,
    exercise: string,
    days: Array<[number, number]>,
  ) =>
    days.map(([week_index, day_index], i) => ({
      ...{
        coach_id,
        name: i === 0 && name === 'Base day' ? 'Base one' : name,
        week_index,
        day_index,
      },
      type: 'strength' as const,
      exercises: {
        create: {
          exercise_external_id: i === 0 && name === 'Base day' ? 'row' : exercise,
          ...{ order: 0, sets: 4, reps_or_duration_seconds: 8 },
        },
      },
    }));
  const DAYS = [0, 1, 2].flatMap((w) => [0, 2, 4].map((d): [number, number] => [w, d]));
  /** Three weeks of three days each. */
  const program = async (sam: string, name: string, day: string, exercise: string) => {
    const head = { coach_id: sam, owner_user_id: sam, name, weeks: 3, days_per_week: 3 };
    const { id } = await prisma.workoutProgram.create({ data: { ...head, is_template: true } });
    for (const d of training(sam, day, exercise, DAYS))
      await prisma.workoutPlan.create({ data: { ...d, program_id: id } });
    return id;
  };
  const file = async (coach_id: string, kind: 'pdf' | 'video', title: string) => {
    const at = {
      storage_key: randomUUID(),
      status: 'ready',
      provider: kind === 'video' ? 'mux' : 'supabase',
    };
    const mux_playback_id = kind === 'video' ? `play-${randomUUID()}` : null;
    const data = { coach_id, kind, title, ...at, mux_playback_id };
    return (await prisma.coachMediaAsset.create({ data })).id;
  };
  const mealPlan = async (sam: string, name: string) => {
    const meals = app.get(RealMealPlansService);
    const food = { calories_kcal: 400, protein_g: 20, carbs_g: 60, fats_g: 9 };
    const meal = await meals.createTemplate(sam, { name: 'Oats', ...food });
    const plan = await meals.createPlan(sam, {
      name,
      slots: [{ meal_template_id: meal.id, slot_label: 'lunch' }],
    });
    return plan!.id;
  };
  type Piece = [type: string, asset: string, title: string];
  const pack = async (sam: string, name: string, pieces: Piece[]) => {
    const { id } = await prisma.coachPackage.create({
      data: { coach_id: sam, name, amount_cents: 4900 },
    });
    for (const [asset_type, asset_id, display_title] of pieces)
      await app.get(PackageContentsService).attach(sam, sam, id, {
        ...{ asset_type, asset_id, display_title, cadence_kind: 'immediate', cadence_payload: {} },
        ...(asset_type === 'auto_message' && { display_caption: display_title }),
      });
    return id;
  };
  /** The purchase and its delivery as the server does it: at once, and the program by the next tick of the dispatcher. */
  const buy = async (sam: string, riley: string, pkg: string, sub: string | null) => {
    const id = randomUUID();
    const who = { client_user_id: riley, coach_user_id: sam, package_id: pkg };
    const paid = sub
      ? {
          status: 'active',
          billing_type: 'recurring',
          amount_cents: 4900,
          stripe_subscription_id: sub,
        }
      : { status: 'paid', billing_type: 'one_time', amount_cents: 0, source: 'invite_grant:free' };
    const keys = { stripe_checkout_session_id: `cs_${id}`, idempotency_key: `idem-${id}` };
    const ctx = { entrypoint: 'in_app_hosted' as const, coachId: sam, clientId: riley };
    await prisma.$transaction(
      async (tx) => {
        const data = { id, ...who, ...paid, ...keys, entitlement_active: true };
        const purchase = await tx.clientPurchase.create({ data });
        const when = { purchaseTime: new Date() };
        await app.get(PurchaseFanoutService).onPurchaseEntitled(purchase, { ...ctx, ...when }, tx);
      },
      { timeout: 20_000 },
    );
    await app.get(DripDispatcherCron).runOnce(new Date(Date.now() + 1000));
    return id;
  };

  type World = Awaited<ReturnType<typeof world>>;
  /** Riley's two packages, bought on day -3, and the first workout finished. `free: false`: the plan alone. */
  const world = async (o: { free?: boolean; shared?: boolean } = {}) => {
    jest.setSystemTime(Date.parse('2026-10-02T14:00:00Z'));
    const sam = await person('coach', 'Sam');
    const profile = { user_id: sam, invite_code: `up-${sam}`, timezone: 'America/Los_Angeles' };
    await prisma.coachProfile.create({ data: profile });
    const account = { coach_user_id: sam, stripe_account_id: `acct_${sam}` };
    await prisma.connectAccount.create({ data: { ...account, ...ACCOUNT } });
    const riley = await person('student', 'Riley', sam);
    const born = { user_id: riley, date_of_birth: new Date('1990-01-01') };
    await prisma.userProfile.create({ data: born });
    const zone = {
      user_id: riley,
      timezone: 'America/Los_Angeles',
      timezone_updated_at: new Date(),
    };
    await prisma.notificationPreferences.create({ data: zone });
    const { id: exercise } = await prisma.exerciseCatalogItem.create({
      data: {
        ...{ slug: `squat-${sam}`, name: 'Squat', category: 'legs', primary_muscle: 'quads' },
        ...{
          mux_playback_id: `demo-${sam}`,
          mux_playback_policy: 'signed',
          mux_asset_status: 'ready',
        },
      },
    });
    const [single] = training(sam, 'Arm day', exercise, [[0, 0]]);
    const arm = (
      await prisma.workoutPlan.create({ data: { ...single, week_index: null, day_index: null } })
    ).id;
    const lean = await mealPlan(sam, 'Lean days');
    const [guide, video, sheet] = [
      await file(sam, 'pdf', 'Meal guide'),
      await file(sam, 'video', 'Squat video'),
      await file(sam, 'pdf', 'Welcome sheet'),
    ];
    const both: Piece[] = o.shared
      ? [
          ['pdf', guide, 'Meal guide'],
          ['workout_plan', arm, 'Arm day'],
          ['meal_plan', lean, 'Lean days'],
        ]
      : [];
    const paid = await pack(sam, PLAN, [
      [
        'workout_program',
        await program(sam, 'Strength base', 'Base day', exercise),
        'Strength base',
      ],
      ['workout_plan', arm, 'Arm day'],
      ['meal_plan', lean, 'Lean days'],
      ['pdf', guide, 'Meal guide'],
      ['video', video, 'Squat video'],
      ['auto_message', 'message', 'Glad you are here'],
      ['auto_message', 'message', 'Week one is yours'],
    ]);
    const sub = `sub_${randomUUID()}`;
    const plan = await buy(sam, riley, paid, sub);
    jest.setSystemTime(Date.parse('2026-10-02T15:00:00Z'));
    const first = await program(sam, 'First weeks', 'First step', 'walk');
    const gift: Piece[] = [
      ['workout_program', first, 'First weeks'],
      ['pdf', sheet, 'Welcome sheet'],
    ];
    const free =
      o.free === false
        ? null
        : await buy(sam, riley, await pack(sam, FREE, [...gift, ...both]), null);
    const days = await prisma.clientWorkoutAssignment.findMany({
      where: { client_id: riley },
      orderBy: { scheduled_for: 'asc' },
      select: { id: true, scheduled_for: true, workout_plan: { select: { name: true } } },
    });
    const named = (name: string) => days.filter((d) => d.workout_plan.name === name);
    const w = {
      ...{ sam, riley, sub, plan, free, exercise, arm, lean, days: named },
      files: { 'Meal guide': guide, 'Squat video': video, 'Welcome sheet': sheet },
      one: { arm: named('Arm day')[0]?.id, base: named('Base day')[4]?.id },
      ...{ done: named('Base one')[0]?.id, first: named('First step')[5]?.id },
    };
    await finish(w, w.done);
    return w;
  };
  const finish = (w: { riley: string }, id: string, started_at = new Date()) =>
    send(w.riley, 'PATCH', `/assignments/${id}/complete`, {
      ...{ idempotency_key: randomUUID(), started_at: started_at.toISOString(), post_rpe: 7 },
    });

  /** A payment event for one subscription, as the payment service sends it. */
  const tell = async (type: string, sub: string, object: object) =>
    app.get(BillingService).handleEvent({
      ...{ id: `evt_${randomUUID()}`, type },
      data: { object: { subscription: sub, currency: 'usd', amount_due: 4900, ...object } },
    });
  const invoice = (sub: string) => ({ id: `in_${sub}`, billing_reason: 'subscription_cycle' });
  const fail = (sub: string, attempt_count = 1) =>
    tell('invoice.payment_failed', sub, { ...invoice(sub), attempt_count, status: 'open' });
  const settle = (sub: string) => {
    subs.set(sub, 'active');
    return tell('invoice.paid', sub, { ...invoice(sub), amount_paid: 4900, status: 'paid' });
  };
  const ends = (sub: string) => {
    subs.set(sub, 'canceled');
    const canceled_at = Math.floor(Date.now() / 1000);
    return tell('customer.subscription.deleted', sub, { id: sub, status: 'canceled', canceled_at });
  };
  /** The hourly job on each day from here to there. */
  const until = async (day: number) => {
    for (let d = Math.max(0, Math.ceil((Date.now() - T0) / DAY)); d <= day; d++) {
      jest.setSystemTime(on(d));
      await app.get(DunningV2Service).runSweep(new Date());
    }
  };
  /** The renewal fails on day 0; then the days pass. */
  const unpaid = async (w: World, day: number) => {
    jest.setSystemTime(on(0));
    await fail(w.sub);
    expect((await home(w)).state).toBe('past_due');
    await until(day);
  };

  /** Everything Riley's app asks for, in one look. */
  const sees = async (w: World) => {
    const code = async (path: string) => (await call(w.riley, 'GET', path)).status;
    const { items } = await read(w.riley, '/assignments/me?limit=100');
    const workouts: Record<string, number> = {};
    for (const a of items) {
      const name = `${a.completed_at ? 'done ' : ''}${a.workout_plan.name}`;
      workouts[name] = (workouts[name] ?? 0) + 1;
    }
    const one: Record<string, number> = {};
    for (const [key, id] of Object.entries({
      ...w.one,
      done: w.done,
      ...(w.free && { first: w.first }),
    }))
      one[key] = await code(`/assignments/${id}`);
    const meal = async (path: string) =>
      JSON.stringify(await read(w.riley, path)).includes('Lean days') ? 'Lean days' : 'none';
    const files: Record<string, number> = {};
    for (const [title, id] of Object.entries(w.files))
      if (w.free || title !== 'Welcome sheet')
        files[title] = await code(`/v1/client/media/${id}/signed-url`);
    const content = async (id: string) => {
      const got = await read(w.riley, `/v1/checkout/purchases/${id}/drops`);
      if ('closed_unpaid' in got) expect(got).toEqual({ drops: [], closed_unpaid: true });
      return 'closed_unpaid' in got ? 'closed_unpaid' : got.drops.length;
    };
    const demo = await call(w.riley, 'GET', `/exercise-catalog/${w.exercise}`);
    const chat = JSON.stringify(await read(w.riley, '/messages'));
    return {
      ...{ workouts, one, files },
      ...{
        meal_today: await meal('/me/meal-plan/today'),
        meal_old_shape: await meal('/meal-plans'),
      },
      exercise_video: demo.status !== 200 ? 'locked' : demo.json.playbackUrl ? 'plays' : 'none',
      content: { plan: await content(w.plan), ...(w.free && { free: await content(w.free) }) },
      chat: OPEN.chat.filter((line) => chat.includes(line)),
    };
  };
  const home = (w: World) => read(w.riley, '/v1/checkout/dunning');
  const fields = async (w: World) => {
    const { plan_closed, plan_name, kept_plan_name } = await home(w);
    return { plan_closed, plan_name, kept_plan_name };
  };
  /** Every row of every piece, column by column. */
  const rows = async ({ riley }: World) => {
    const [mine, orderBy] = [{ client_id: riley }, { id: 'asc' as const }];
    const days = { assignments: { some: mine } };
    return JSON.stringify([
      await prisma.clientWorkoutAssignment.findMany({ where: mine, orderBy }),
      await prisma.clientWorkoutAssignmentSnapshot.findMany({
        where: { assignment: mine },
        orderBy,
      }),
      await prisma.workoutPlan.findMany({ where: days, orderBy, include: { exercises: true } }),
      await prisma.workoutProgram.findMany({ where: mine, orderBy }),
      await prisma.dailyMealPlanAssignment.findMany({ where: mine, orderBy }),
      await prisma.clientAssetGrant.findMany({ where: mine, orderBy }),
      await prisma.coachMessage.findMany({ where: mine, orderBy }),
      await prisma.scheduledDrop.findMany({
        where: { client_purchase: { client_user_id: riley } },
        orderBy,
      }),
    ]);
  };
  const switchedOff = async <T>(look: () => Promise<T>) => {
    process.env.FEATURE_DUNNING_V2 = 'false';
    return look().finally(() => (process.env.FEATURE_DUNNING_V2 = 'true'));
  };

  beforeAll(async () => {
    process.env.FEATURE_DUNNING_V2 = 'true';
    process.env.FEATURE_COACH_PAYMENT_ACTIONS = 'true';
    // Only the date is held still.
    const timers = ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] as const;
    const ticks = ['setImmediate', 'clearImmediate', 'nextTick', 'queueMicrotask'] as const;
    jest.useFakeTimers({ now: T0, doNotFake: [...timers, ...ticks, 'performance', 'hrtime'] });
    jest.spyOn(UserThrottlerGuard.prototype, 'canActivate').mockResolvedValue(true);
    // Riley and Sam allow the assistant, and Riley shares everything with Sam.
    const all = async (ids: readonly (string | null | undefined)[]) =>
      new Set(ids.filter((id): id is string => !!id));
    jest.spyOn(AiEgressService.prototype, 'consentedClients').mockImplementation(all);
    jest.spyOn(AiEgressService.prototype, 'consentedCoaches').mockImplementation(all);
    jest
      .spyOn(ConsentService.prototype, 'grantedScopesByClient')
      .mockImplementation(
        async (_c, ids) =>
          new Map(ids.map((id) => [id, new Set<string>(Object.values(ConsentScope))])),
      );
    const verify = async (sub: string) => ({ sub });
    const link = { isConfigured: () => true };
    const realtime = {
      channel: () => ({ httpSend: async () => ({ success: true }) }),
      removeChannel: async () => 'ok',
    };
    const supabase = Object.create(SupabaseService.prototype) as SupabaseService;
    const ref = await Test.createTestingModule({ imports: [AppModule] })
      .overrideProvider(PrismaService)
      .useValue(prisma)
      .overrideProvider(JwksVerifierService)
      .useValue({ verify, verifyForDeletionReceipt: verify })
      .overrideProvider(StripeConnectApiService)
      .useValue(payments)
      .overrideProvider(SupabaseService)
      .useValue(Object.assign(supabase, { getClient: () => realtime }))
      .overrideProvider(STORAGE_PROVIDER)
      .useValue({
        ...link,
        id: 'fake',
        createSignedDownloadUrl: async () => 'https://files.example.org/x',
      })
      .overrideProvider(MuxService)
      .useValue({ ...link, mintPlaybackUrl: () => 'https://video.example.org/x' })
      .compile();
    app = ref.createNestApplication({ logger: false });
    const checks = { whitelist: true, forbidNonWhitelisted: true, transform: true };
    app.useGlobalPipes(new ValidationPipe(checks));
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
    const jobs = ref.get(SchedulerRegistry);
    jobs.getCronJobs().forEach((job) => void job.stop());
    jobs.getIntervals().forEach((name) => jobs.deleteInterval(name));
    jobs.getTimeouts().forEach((name) => jobs.deleteTimeout(name));
    (prisma as unknown as { $on(e: 'query', f: (q: (typeof asked)[number]) => void): void }).$on(
      'query',
      (q) => void asked.push(q),
    );
  });
  afterAll(async () => {
    jest.useRealTimers();
    jest.restoreAllMocks();
    delete process.env.FEATURE_DUNNING_V2;
    delete process.env.FEATURE_COACH_PAYMENT_ACTIONS;
    await app?.close();
    await prisma.$disconnect();
  });


  const CASES = [];
  const collect = Object.assign((name, fn) => void CASES.push([name, fn]), {
    each: (rows) => (name, fn) => rows.forEach((r) => CASES.push([name.replace('%s', String([].concat(r)[0])), () => fn(...[].concat(r))])),
  });
  collect('1, 2, 10: open on day 9, closed on day 10, all of it back once paid, and no row of a piece ever written', async () => {
    const w = await world();
    const before = await rows(w);
    const open = { plan_closed: false, plan_name: PLAN, kept_plan_name: null };
    await unpaid(w, 9);
    const day9 = [await sees(w), await home(w), await samSees(w)] as const;
    expect(day9[0]).toEqual(OPEN);
    expect(await fields(w)).toEqual(open);
    await until(10);
    const day10 = [await sees(w), await home(w), await samSees(w)] as const;
    expect(day10[0]).toEqual(CLOSED);
    expect(await fields(w)).toEqual({ plan_closed: true, plan_name: PLAN, kept_plan_name: FREE });
    expect(await rows(w)).toBe(before);
    // A page of the list is full although closed days stand between its own.
    const page = await read(w.riley, '/assignments/me?limit=3');
    expect([page.items.length, !!page.nextCursor]).toEqual([3, true]);
    const next = await read(
      w.riley,
      `/assignments/me?limit=3&cursor=${encodeURIComponent(page.nextCursor)}`,
    );
    expect(next.items.map((a: { workout_plan: { name: string } }) => a.workout_plan.name)).toEqual(
      Array(3).fill('First step'),
    );
    await until(12);
    await settle(w.sub);
    const paid = [await sees(w), await home(w), await samSees(w)] as const;
    expect(paid[0]).toEqual(OPEN);
    expect(await fields(w)).toEqual({ plan_closed: false, plan_name: null, kept_plan_name: null });
    expect(await rows(w)).toBe(before);
    walk(day9, day10, paid);
    const sam = (meals: number) => ({
      planned: '2 programs, 1 single',
      follows: `2 programs, meal plans: ${meals}`,
    });
    expect([day9[2], day10[2], paid[2]]).toEqual([sam(1), sam(0), sam(1)]);
    // The paid plan ends by itself weeks later: as today, it does not close for the failure that was paid.
    jest.setSystemTime(on(28));
    await ends(w.sub);
    expect((await sees(w)).workouts).toEqual(OPEN.workouts);
  });
  /** Sam's page of Riley: the file, the week, what Riley follows, what is planned and the days of the plan. */
  const samSees = async (w: World) => {
    const own = `/coach/clients/${w.riley}`;
    const paths = ['summary', 'timeline', 'week', 'planned-workouts', 'plan-days', 'follows'];
    const look = async () => {
      const got = await Promise.all(paths.map((path) => read(w.sam, `${own}/${path}`)));
      return Object.fromEntries(paths.map((path, i) => [path, got[i]]));
    };
    const [now, { follows: untouched, ...off }] = [await look(), await switchedOff(look)];
    const { follows, ...rest } = now;
    // To the letter what Sam reads without this job, but for the meal plan Riley follows today.
    expect(rest).toEqual(off);
    expect({ ...follows, meal_plans: untouched.meal_plans }).toEqual(untouched);
    const planned = rest['planned-workouts'];
    return {
      planned: `${planned.programs.length} programs, ${planned.single_workouts.length} single`,
      follows: `${follows.programs.length} programs, meal plans: ${follows.meal_plans.length}`,
    };
  };
  /** The walk in three columns, for the pull request. */
  const walk = (
    ...days: Array<readonly [Awaited<ReturnType<typeof sees>>, Record<string, unknown>, object]>
  ) => {
    const flat = ([riley, at, sam]: (typeof days)[number]) => {
      const { plan_closed, plan_name, kept_plan_name } = at;
      return { ...riley, home: { plan_closed, plan_name, kept_plan_name, kind: at.kind }, sam };
    };
    const [a, b, c] = days.map((d) => flat(d) as Record<string, unknown>);
    const line = (key: string) => [a, b, c].map((d) => JSON.stringify(d[key])).join(' | ');
    process.stdout.write(`WALK | day 9 | day 10 | paid\n`);
    for (const key of Object.keys(a)) process.stdout.write(`WALK ${key} | ${line(key)}\n`);
  };

  collect('3: a file, a single workout and a meal plan that the free package holds too stay', async () => {
    const w = await world({ shared: true });
    await unpaid(w, 10);
    const seen = await sees(w);
    expect(seen.workouts).toEqual({ 'done Base one': 1, 'First step': 9, 'Arm day': 1 });
    expect([seen.meal_today, seen.meal_old_shape]).toEqual(['Lean days', 'Lean days']);
    expect(seen.files).toEqual({ 'Meal guide': 200, 'Squat video': 404, 'Welcome sheet': 200 });
    expect(seen.content).toEqual({ plan: 'closed_unpaid', free: 5 });
    // The exercise's video plays again: the free package's own Arm day shows it.
    expect(seen.exercise_video).toBe('plays');
  });

  describe('5: as today', () => {
    collect('a full refund is not a missing payment: its files stay, also when the plan ends on day 14', async () => {
      const w = await world();
      jest.setSystemTime(on(0));
      await app.get(DunningV2Service).pauseAfterFullRefund(w.plan);
      await until(11);
      expect(await sees(w)).toEqual(REFUNDED);
      jest.setSystemTime(on(14));
      await ends(w.sub);
      const { status } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
      expect(status).toBe('canceled');
      expect(await sees(w)).toEqual(REFUNDED);
    });

    collect('10: a full refund names the plan and is not called closed for want of payment', async () => {
      const w = await world();
      jest.setSystemTime(on(0));
      await app.get(DunningV2Service).pauseAfterFullRefund(w.plan);
      await until(11);
      expect(await fields(w)).toEqual({
        plan_closed: false,
        plan_name: PLAN,
        kept_plan_name: null,
      });
    });

    collect('pin: a dispute', async () => {
      const w = await world();
      jest.setSystemTime(on(0));
      const dispute = {
        purchaseId: w.plan,
        reversedChargeAt: new Date(),
        disputeId: `dp_${w.plan}`,
      };
      await app.get(DunningV2Service).handleLateReversal({ ...dispute, chargeId: `ch_${w.plan}` });
      await until(11);
      expect(await sees(w)).toEqual(OPEN);
    });

    collect('pin: a renewal that waits because Sam cannot take payments', async () => {
      const w = await world();
      await prisma.connectAccount.delete({ where: { coach_user_id: w.sam } });
      jest.setSystemTime(on(0));
      await fail(w.sub);
      await until(12);
      expect((await home(w)).state).toBe('none');
      expect(await sees(w)).toEqual(OPEN);
      await ends(w.sub);
      expect(await sees(w)).toEqual(OPEN);
    });

    collect('pin: a wholly locked client, page by page, and the switch off', async () => {
      const locked = await world({ free: false });
      await unpaid(locked, 11);
      const { state, lock_waived } = await home(locked);
      expect([state, lock_waived]).toEqual(['locked', false]);
      expect(await sees(locked)).toEqual({
        ...OPEN,
        workouts: { 'done Base one': 1, 'Base day': 8, 'Arm day': 1 },
        one: { arm: 200, base: 200, done: 200 },
        files: { 'Meal guide': 403, 'Squat video': 403 },
        exercise_video: 'locked',
        content: { plan: 5 },
      });
      const w = await world();
      await unpaid(w, 10);
      expect(await switchedOff(() => sees(w))).toEqual(OPEN);
    });
  });

  describe('REFUND-KEEPS-FILES-BE: after a full refund the delivered files open, all else of the plan closes', () => {
    /** The coach gives money back, as the payment service tells it. */
    const refund = async (purchase: string, amount = 4900) => {
      const data = { stripe_payment_intent_id: `pi_${purchase}` };
      await prisma.clientPurchase.update({ where: { id: purchase }, data });
      const back = { id: `re_${purchase}`, amount, status: 'succeeded' };
      await tell('charge.refunded', '', {
        ...{ id: `ch_${purchase}`, amount: 4900, amount_refunded: amount },
        refunds: { data: [back], has_more: false },
      });
    };
    const statusOf = async (purchase: string) =>
      (await prisma.clientPurchase.findUniqueOrThrow({ where: { id: purchase } })).status;
    const link = (id: string) => `/v1/client/media/${id}/signed-url`;
    const opens = async (w: World, id: string) => (await call(w.riley, 'GET', link(id))).status;
    const more = async (w: World, name: string, pieces: Piece[], sub: string | null) =>
      buy(w.sam, w.riley, await pack(w.sam, name, pieces), sub);
    const dispute = (purchaseId: string) =>
      app.get(DunningV2Service).handleLateReversal({
        ...{ purchaseId, reversedChargeAt: new Date() },
        ...{ disputeId: `dp_${purchaseId}`, chargeId: `ch_${purchaseId}` },
      });

    collect('1, 3: with no other package the PDF and the video open, and nothing else changes', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      expect(await statusOf(w.plan)).toBe('refunded');
      await until(11);
      expect(await home(w)).toMatchObject({ state: 'locked', kind: 'refund', lock_waived: false });
      expect(await sees(w)).toEqual({
        ...OPEN,
        workouts: { 'done Base one': 1, 'Base day': 8, 'Arm day': 1 },
        one: { arm: 200, base: 200, done: 200 },
        files: { 'Meal guide': 200, 'Squat video': 200 },
        exercise_video: 'locked',
        content: { plan: 5 },
      });
      const { json: pdf } = await call(w.riley, 'GET', link(w.files['Meal guide']));
      const { json: video } = await call(w.riley, 'GET', link(w.files['Squat video']));
      expect([pdf.url, pdf.kind]).toEqual(['https://files.example.org/x', 'pdf']);
      expect([video.url, video.kind]).toEqual(['https://video.example.org/x', 'video']);
      // A file of Sam's that is not Riley's and one that nobody has: the same words, as before.
      const refusal = async (id: string) => {
        const { status, json } = await call(w.riley, 'GET', link(id));
        return [status, json.code, json.message];
      };
      const unknown = await refusal(randomUUID());
      expect(unknown.slice(0, 2)).toEqual([403, 'LOCKED_DUNNING']);
      expect(await refusal(w.files['Welcome sheet'])).toEqual(unknown);
    });

    collect('1, 2: of a package paid once and refunded the file opens beside an unpaid plan, and its workout stays', async () => {
      const w = await world({ free: false });
      const guide = await file(w.sam, 'pdf', 'Travel guide');
      const [day] = training(w.sam, 'Hotel day', w.exercise, [[0, 0]]);
      const alone = { ...day, week_index: null, day_index: null };
      const { id: hotel } = await prisma.workoutPlan.create({ data: alone });
      const pieces: Piece[] = [
        ['pdf', guide, 'Travel guide'],
        ['workout_plan', hotel, 'Hotel day'],
      ];
      const once = await more(w, 'Travel pack', pieces, null);
      const data = { amount_cents: 4900, source: null };
      await prisma.clientPurchase.update({ where: { id: once }, data });
      jest.setSystemTime(on(0));
      await refund(once);
      expect(await statusOf(once)).toBe('refunded');
      expect([await opens(w, guide), (await sees(w)).workouts['Hotel day']]).toEqual([200, 1]);
      await unpaid(w, 10);
      expect((await sees(w)).files).toEqual({ 'Meal guide': 403, 'Squat video': 403 });
      expect(await opens(w, guide)).toBe(200);
    });

    collect('pin: 1: with nothing but a package paid once and refunded the file opens, as one of a plan that ended does', async () => {
      const w = await world({ free: false });
      const guide = await file(w.sam, 'pdf', 'Travel guide');
      const once = await more(w, 'Travel pack', [['pdf', guide, 'Travel guide']], null);
      const data = { amount_cents: 4900, source: null };
      await prisma.clientPurchase.update({ where: { id: once }, data });
      jest.setSystemTime(on(0));
      await ends(w.sub);
      await refund(once);
      const live = { client_user_id: w.riley, entitlement_active: true };
      expect(await prisma.clientPurchase.count({ where: live })).toBe(0);
      expect(await statusOf(once)).toBe('refunded');
      expect([await opens(w, guide), await opens(w, w.files['Meal guide'])]).toEqual([200, 200]);
    });

    collect.each(['unpaid', 'disputed'])(
      '2: beside a second plan that is %s only the files of the refunded one open',
      async (how) => {
        const w = await world({ free: false });
        const [run, sub] = [await file(w.sam, 'pdf', 'Run sheet'), `sub_${randomUUID()}`];
        const club = await more(w, 'Running club', [['pdf', run, 'Run sheet']], sub);
        jest.setSystemTime(on(0));
        await refund(w.plan);
        expect([await opens(w, run), await opens(w, w.files['Meal guide'])]).toEqual([200, 200]);
        await (how === 'unpaid' ? fail(sub) : dispute(club));
        await until(11);
        expect([await opens(w, run), await opens(w, w.files['Meal guide'])]).toEqual([403, 200]);
        expect(await opens(w, w.files['Squat video'])).toBe(200);
      },
    );

    collect('2, 7: only a delivered piece of the own purchase opens a file, and what was not delivered never comes', async () => {
      const w = await world({ free: false });
      const [late, guide] = [await file(w.sam, 'pdf', 'Week two'), w.files['Meal guide']];
      const drop = { asset_type: 'pdf', cadence_kind: 'day_offset', cadence_payload: {} };
      const waits = { ...drop, client_purchase_id: w.plan, content_id: randomUUID() };
      const { id } = await prisma.scheduledDrop.create({
        data: { ...waits, asset_id: late, fire_at: on(5), status: 'pending' },
      });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      jest.setSystemTime(on(6));
      await app.get(DripDispatcherCron).runOnce(new Date());
      const { status } = await prisma.scheduledDrop.findUniqueOrThrow({ where: { id } });
      expect([status, await opens(w, late), await opens(w, guide)]).toEqual(['canceled', 403, 200]);
      const [mine, asked] = [{ client_id: w.riley, media_asset_id: guide }, { asset_id: guide }];
      const grant = await prisma.clientAssetGrant.findFirstOrThrow({ where: mine });
      const revoked = (revoked_at: Date | null) =>
        prisma.clientAssetGrant.update({ where: { id: grant.id }, data: { revoked_at } });
      await revoked(new Date());
      expect(await opens(w, guide)).toBe(403);
      await revoked(null);
      expect(await opens(w, guide)).toBe(200);
      // The piece itself did not arrive after all, and one of somebody else's refund names the same row.
      const where = { client_purchase_id: w.plan, ...asked };
      await prisma.scheduledDrop.updateMany({ where, data: { status: 'failed' } });
      const other = await world({ free: false });
      await refund(other.plan);
      await prisma.scheduledDrop.updateMany({
        where: { client_purchase_id: other.plan, asset_type: 'pdf' },
        data: { materialised_ref: grant.id },
      });
      expect(await opens(w, guide)).toBe(403);
    });

    collect('4, 5: with a live package beside it all but the files closes at once, and the restart by the coach opens it without a write', async () => {
      const w = await world();
      const before = await rows(w);
      jest.setSystemTime(on(0));
      await refund(w.plan);
      expect(await sees(w)).toEqual(REFUNDED);
      const named = { plan_closed: false, plan_name: PLAN, kept_plan_name: null };
      expect(await home(w)).toMatchObject({ ...named, kind: 'refund', lock_waived: true });
      expect(await switchedOff(() => sees(w))).toEqual(OPEN);
      // "Your coach updated your meal plan" does not go to Riley either.
      const lean = await prisma.dailyMealPlanAssignment.findMany({ where: { client_id: w.riley } });
      expect([lean.length, await inForceToday(prisma, lean)]).toEqual([1, []]);
      // Asked for the day before the refund, nothing was closed: a workout begun then can be finished.
      const { closedPieces } = await import('../../src/checkout/dunning-v2/unpaid-plan-pieces');
      const plansRead = jest.spyOn(prisma.clientPurchase, 'findMany');
      expect(await closedPieces(prisma, w.riley, on(-1))).toEqual({ ids: [], program_keys: [] });
      const about = plansRead.mock.calls.map(([q]) => JSON.stringify(q?.where).includes(w.riley));
      plansRead.mockRestore();
      expect(about).toEqual(about.map(() => true));
      // A decline that wrote over the mark of the refund does not make it a missing payment.
      const [where, mark] = [{ purchase_id: w.plan }, 'charge_refunded'];
      const { last_failure_reason: was } = await prisma.dunningState.findFirstOrThrow({ where });
      expect(was).toBe(mark);
      const said = (last_failure_reason: string) =>
        prisma.dunningState.update({ where, data: { last_failure_reason } });
      await said('card_declined');
      expect([await sees(w), await fields(w)]).toEqual([REFUNDED, named]);
      await said(mark);
      await until(11);
      expect(await sees(w)).toEqual(REFUNDED);
      await send(w.sam, 'POST', `/v1/coach/purchases/${w.plan}/dispute-restart`, {});
      expect(await sees(w)).toEqual(OPEN);
      expect(await rows(w)).toBe(before);
    });

    collect('4: what the free package holds too stays, and so does what Sam gives by hand', async () => {
      const w = await world({ shared: true });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      const seen = await sees(w);
      const kept = { 'done Base one': 1, 'First step': 9, 'Arm day': 1 };
      expect([seen.workouts, seen.files]).toEqual([kept, OPEN.files]);
      expect([seen.meal_today, seen.meal_old_shape]).toEqual(['Lean days', 'Lean days']);
      const start = { client_ids: [w.riley], start_date: '2026-10-19' };
      const extra = await program(w.sam, 'By hand', 'Extra', w.exercise);
      await app.get(ProgramLibraryService).bulkAssign(w.sam, extra, start, randomUUID());
      expect((await sees(w)).workouts).toEqual({ ...kept, Extra: 9 });
    });

    collect('pin: 2, 5: a file the refunded plan and an unpaid one both gave opens, and only the unpaid one is named', async () => {
      const w = await world();
      const [run, sub] = [await file(w.sam, 'pdf', 'Run sheet'), `sub_${randomUUID()}`];
      const pieces: Piece[] = [
        ['pdf', run, 'Run sheet'],
        ['pdf', w.files['Meal guide'], 'Meal guide'],
      ];
      await more(w, 'Running club', pieces, sub);
      jest.setSystemTime(on(0));
      await refund(w.plan);
      await fail(sub);
      await until(11);
      expect([await opens(w, run), await opens(w, w.files['Meal guide'])]).toEqual([404, 200]);
      expect((await sees(w)).content).toEqual(REFUNDED.content);
    });

    collect('4, 5: a plan that ended unpaid and is refunded later is no unpaid plan any more: its files are back', async () => {
      const w = await world();
      await unpaid(w, 12);
      await ends(w.sub);
      expect(await sees(w)).toEqual(CLOSED);
      await refund(w.plan);
      expect(await statusOf(w.plan)).toBe('refunded');
      expect(await sees(w)).toEqual(REFUNDED);
    });

    collect('pin: 6: a part of the money back changes nothing, now and when the plan is unpaid', async () => {
      const w = await world({ free: false });
      const guide = w.files['Meal guide'];
      jest.setSystemTime(on(0));
      const before = await sees(w);
      await refund(w.plan, 1900);
      expect([await statusOf(w.plan), await sees(w)]).toEqual(['active', before]);
      await unpaid(w, 10);
      expect(await opens(w, guide)).toBe(403);
    });

    collect('6: a refund that fails after the access ended changes nothing', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      const failed = { id: `re_${w.plan}`, charge: `ch_${w.plan}`, status: 'failed' };
      await tell('charge.refund.updated', '', failed);
      const where = { stripe_refund_id: failed.id };
      expect((await prisma.chargeRefund.findUniqueOrThrow({ where })).status).toBe('failed');
      expect([await statusOf(w.plan), (await home(w)).state]).toEqual(['refunded', 'locked']);
      expect(await opens(w, w.files['Meal guide'])).toBe(200);
    });

    collect('8: when the database does not answer the question there is no file, but the answer of a fault', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await unpaid(w, 10);
      const silent = jest.spyOn(prisma.clientAssetGrant, 'findFirst');
      silent.mockRejectedValue(new Error('no answer'));
      const got = await call(w.riley, 'GET', link(w.files['Meal guide'])).finally(() =>
        silent.mockRestore(),
      );
      expect([got.status, got.text.includes('example.org')]).toEqual([500, false]);
      expect(await opens(w, w.files['Meal guide'])).toBe(403);
    });
  });


  const tidy = () => {
    for (const f of [prisma.clientPurchase.findMany, prisma.clientAssetGrant.findFirst]) f.mockRestore?.();
    process.env.FEATURE_DUNNING_V2 = 'true';
  };
  const run = async (first) => {
    const order = [...CASES].sort((x, y) => Number(!x[0].startsWith(first)) - Number(!y[0].startsWith(first)));
    for (const [name, fn] of order) {
      try {
        await fn();
      } catch (e) {
        return [name, String(e.message).replace(/\x1b\[[0-9;]*m/g, '').split('\n').filter(Boolean).slice(0, 2).join(' ').slice(0, 140)];
      } finally {
        tidy();
      }
    }
    return null;
  };
  afterEach(() => void delete process.env.LO_MUT);
  it('nothing undone: every case is green', async () => {
    const red = await run('');
    process.stdout.write(`UNDONE nothing | ${CASES.length} cases | ${JSON.stringify(red)}\n`);
    expect(red).toBeNull();
  }, 900000);
  it.each(MUTANTS)('undone %s: a named case turns red', async (id, what, first) => {
    process.env.LO_MUT = id;
    const red = await run(first);
    process.stdout.write(`UNDONE ${id} ${what} | ${red ? `RED ${red[0]} | ${red[1]}` : 'STAYED GREEN'}\n`);
    expect(red).not.toBeNull();
  }, 900000);
});
