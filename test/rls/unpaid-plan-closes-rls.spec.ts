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
import { closedUnpaidPlans } from '../../src/checkout/dunning-v2/unpaid-plan-pieces';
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
  // SHOP-V1-BE-1: the food of a plan nobody paid for is not on the shopping list either.
  shopping: ['Oats'],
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
  shopping: [],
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
    const meal = await meals.createTemplate(sam, {
      ...{ name: 'Oats', ...food },
      items: [{ name: 'Oats', grams: 50 }],
    });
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
    const list = await call(w.riley, 'GET', '/me/shopping-list');
    const foods: { name: string }[] = list.json.items ?? [];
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
        shopping: list.status !== 200 ? 'locked' : [...new Set(foods.map((food) => food.name))],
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

  it('1, 2, 10: open on day 9, closed on day 10, all of it back once paid, and no row of a piece ever written', async () => {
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

  it('3: a file, a single workout and a meal plan that the free package holds too stay', async () => {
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

  it('2: a program that Sam sent a second time closes with the first', async () => {
    const w = await world();
    const mine = { client_id: w.riley };
    // The first copy is taken off, so Riley may be sent the program again.
    await prisma.workoutProgram.updateMany({
      where: { ...mine, delivery_key: { startsWith: `pkg:p=${w.plan}` } },
      data: { archived_at: new Date() },
    });
    const { content_id, client_purchase } = await prisma.scheduledDrop.findFirstOrThrow({
      where: { client_purchase_id: w.plan, asset_type: 'workout_program' },
      include: { client_purchase: true },
    });
    await app
      .get(PackagePushService)
      .pushContentToExistingBuyers(w.sam, client_purchase.package_id, content_id, {
        ...{ audience: 'all', mode: 'resend', notify: false, fireAt: new Date() },
      });
    await app.get(DripDispatcherCron).runOnce(new Date(Date.now() + 1000));
    const again = { ...mine, delivery_key: { startsWith: 'pkg:drop=' } };
    expect(await prisma.workoutProgram.count({ where: again })).toBe(1);
    await unpaid(w, 10);
    expect((await sees(w)).workouts).toEqual(CLOSED.workouts);
  });

  describe('4: the end of the plan never opens it again', () => {
    const cancel = (w: World) =>
      send(w.riley, 'POST', `/v1/checkout/subscriptions/${w.plan}/cancel`, {});
    const coachEnds = (w: World) =>
      send(w.sam, 'POST', `/v1/coach/clients/${w.riley}/payments/${w.plan}/cancel`, {
        idempotency_key: randomUUID(),
      });
    const takeBack = (w: World) =>
      send(w.sam, 'POST', '/v1/entitlements/grants/revoke', { client_user_id: w.riley });

    it.each<[string, number, (w: World) => Promise<unknown>]>([
      ['the payment service ends it on day 14', 14, (w) => ends(w.sub)],
      ['the client ends it on day 12', 12, cancel],
      ['the coach ends it on day 12', 12, coachEnds],
    ])('%s', async (_name, day, end) => {
      const w = await world();
      await unpaid(w, day);
      expect(await sees(w)).toEqual(CLOSED);
      await end(w);
      const { status } = await prisma.dunningState.findFirstOrThrow({
        where: { purchase_id: w.plan },
      });
      expect(status).toBe('abandoned');
      expect(await sees(w)).toEqual(CLOSED);
      jest.setSystemTime(on(day + 2));
      expect(await sees(w)).toEqual(CLOSED);
      expect((await fields(w)).plan_closed).toBe(false);
    });

    it('ended by the payment service: the app is told which plan, since when and what stays; never to pay it', async () => {
      const w = await world();
      await unpaid(w, 14);
      expect((await home(w)).ended_unpaid).toBeNull();
      await ends(w.sub);
      const told = {
        ...{ purchase_id: w.plan, plan_name: PLAN, kept_plan_name: FREE, coach_name: 'Sam' },
        ...{ amount_cents: 4900, currency: 'usd' },
        failed_at: new Date(T0).toISOString(),
        ended_at: expect.stringMatching(/^2026-10-19T/),
      };
      // An app that does not know the field goes on showing nothing: no card can bring this plan back.
      const at = await home(w);
      expect(at).toMatchObject({ state: 'none', purchase_id: null, plan_closed: false });
      expect({ ...at.ended_unpaid, failed_at: told.failed_at }).toEqual(told);
      expect(at.ended_unpaid.failed_at).toMatch(/^2026-10-05T/);
      // A plan bought again from the same coach ends it, a free package does not.
      await buy(w.sam, w.riley, await pack(w.sam, 'Another gift', []), null);
      expect((await home(w)).ended_unpaid).toMatchObject({ kept_plan_name: 'Another gift' });
      await buy(w.sam, w.riley, await pack(w.sam, PLAN, []), `sub_${randomUUID()}`);
      expect((await home(w)).ended_unpaid).toBeNull();
    });

    it('ended unpaid, and the old bill is paid after all: it is told no more, and what is open stays as it was', async () => {
      const w = await world();
      const receipt = {
        purchase_id: w.plan,
        coach_user_id: w.sam,
        platform_bps: 0,
        gross_cents: 4900,
      };
      // The month before was paid: that is not the bill that failed.
      await prisma.chargeSettlement.create({
        data: {
          ...{ ...receipt, stripe_charge_id: `ch_before_${w.plan}` },
          created_at: new Date('2026-09-05T16:10:00Z'),
        },
      });
      await unpaid(w, 14);
      await ends(w.sub);
      expect((await home(w)).ended_unpaid).toMatchObject({ purchase_id: w.plan });
      const before = await sees(w);
      expect(before).toEqual(CLOSED);
      jest.setSystemTime(on(15));
      const paid = { ...invoice(w.sub), amount_paid: 4900, status: 'paid' };
      await tell('invoice.paid', w.sub, { ...paid, charge: `ch_late_${w.plan}` });
      expect(await home(w)).toMatchObject({ state: 'none', ended_unpaid: null });
      expect(await sees(w)).toEqual(before);
    });

    const latePaid = (sub: string, o: object = {}) =>
      tell('invoice.paid', sub, {
        ...{ ...invoice(sub), amount_paid: 4900, status: 'paid', charge: `ch_late_${sub}` },
        ...o,
      });
    it('LS2: of two unpaid plans that ended only the paid one is told no more', async () => {
      const w = await world();
      const sub2 = `sub_${randomUUID()}`;
      const two = await buy(w.sam, w.riley, await pack(w.sam, 'Second plan', []), sub2);
      // The engine stamps created_at with the real clock, not the one of the test.
      const bought = { id: two };
      const row2 = await prisma.clientPurchase.findUniqueOrThrow({ where: bought });
      process.stdout.write(`LS2 stamp purchase ${row2.created_at.toISOString()}\n`);
      const created_at = new Date('2026-10-02T15:00:00Z');
      await prisma.clientPurchase.update({ where: bought, data: { created_at } });
      await unpaid(w, 0);
      jest.setSystemTime(on(1));
      await fail(sub2);
      await until(14);
      await ends(w.sub);
      await ends(sub2);
      expect((await home(w)).ended_unpaid).toMatchObject({ purchase_id: w.plan });
      jest.setSystemTime(on(15));
      await latePaid(w.sub);
      expect((await home(w)).ended_unpaid).toMatchObject({ purchase_id: two });
      await latePaid(sub2);
      expect(await home(w)).toMatchObject({ state: 'none', ended_unpaid: null });
    });
    it('LS2: a payment of another client, and an invoice of nothing, silence nothing', async () => {
      const [w, x] = [await world(), await world()];
      await unpaid(w, 14);
      await ends(w.sub);
      jest.setSystemTime(Date.parse('2026-10-02T14:00:00Z'));
      await unpaid(x, 14);
      await ends(x.sub);
      jest.setSystemTime(on(15));
      await latePaid(x.sub);
      expect((await home(x)).ended_unpaid).toBeNull();
      expect((await home(w)).ended_unpaid).toMatchObject({ purchase_id: w.plan });
      await latePaid(w.sub, { amount_paid: 0, charge: null });
      expect((await home(w)).ended_unpaid).toMatchObject({ purchase_id: w.plan });
    });
    it('LS2: the charge cannot be read at first; the same event twice; a late failure after it', async () => {
      const w = await world();
      await unpaid(w, 14);
      await ends(w.sub);
      jest.setSystemTime(on(15));
      const readCharge = pay.retrieveCharge;
      pay.retrieveCharge = async () => {
        throw new Error('unavailable');
      };
      try {
        await latePaid(w.sub);
      } finally {
        pay.retrieveCharge = readCharge;
      }
      const receipts = { where: { purchase_id: w.plan } };
      expect(await prisma.chargeSettlement.findMany(receipts)).toMatchObject([
        { status: 'awaiting_fee' },
      ]);
      expect((await home(w)).ended_unpaid).toBeNull();
      await latePaid(w.sub);
      expect(await prisma.chargeSettlement.count(receipts)).toBe(1);
      await fail(w.sub, 4);
      await until(30);
      expect(await home(w)).toMatchObject({ state: 'none', ended_unpaid: null });
      expect((await sees(w)).content).toEqual(CLOSED.content);
    });
    it('LS2: paid once within the days, failed again and ended: the earlier payment does not hide it', async () => {
      const w = await world();
      await unpaid(w, 2);
      subs.set(w.sub, 'active');
      await latePaid(w.sub, { charge: `ch_first_${w.sub}` });
      expect(await home(w)).toMatchObject({ state: 'none', ended_unpaid: null });
      const receipt = await prisma.chargeSettlement.findFirstOrThrow({
        where: { purchase_id: w.plan },
      });
      process.stdout.write(`LS2 stamp receipt ${receipt.created_at.toISOString()}\n`);
      await prisma.chargeSettlement.update({ where: { id: receipt.id }, data: { created_at: on(2) } });
      subs.set(w.sub, 'past_due');
      jest.setSystemTime(on(5));
      await fail(w.sub);
      await until(20);
      await ends(w.sub);
      expect((await home(w)).ended_unpaid).toMatchObject({
        purchase_id: w.plan,
        failed_at: expect.stringMatching(/^2026-10-10T/),
      });
      await latePaid(w.sub);
      expect((await home(w)).ended_unpaid).toBeNull();
    });

    it('ended by the client, or moved to another coach since: nothing is told', async () => {
      const [w, gone] = [await world(), await world()];
      await unpaid(w, 12);
      await cancel(w);
      expect((await home(w)).ended_unpaid).toBeNull();
      jest.setSystemTime(Date.parse('2026-10-02T14:00:00Z'));
      await unpaid(gone, 14);
      await ends(gone.sub);
      expect((await home(gone)).ended_unpaid).not.toBeNull();
      await prisma.clientPurchase.update({
        where: { id: gone.plan },
        data: { moved_away_at: new Date() },
      });
      expect((await home(gone)).ended_unpaid).toBeNull();
    });

    it('a plan that ended while it was locked stays closed, also without a date of its end', async () => {
      const w = await world();
      await unpaid(w, 14);
      await ends(w.sub);
      const where = { purchase_id: w.plan };
      await prisma.dunningState.update({ where, data: { abandoned_at: null } });
      expect(await sees(w)).toEqual(CLOSED);
    });

    it('the coach ends it on day 12 and takes the free package back in the same step', async () => {
      const w = await world();
      await unpaid(w, 12);
      await coachEnds(w);
      await takeBack(w);
      const seen = await sees(w);
      expect(seen.workouts).toEqual(CLOSED.workouts);
      expect(seen.one).toEqual(CLOSED.one);
      expect([seen.meal_today, seen.meal_old_shape]).toEqual(['none', 'none']);
      expect(seen.content.plan).toBe('closed_unpaid');
    });

    it('pin: ended on day 3 by the client it stays as today', async () => {
      const w = await world();
      await unpaid(w, 3);
      await cancel(w);
      expect(await sees(w)).toEqual(OPEN);
      jest.setSystemTime(on(12));
      expect(await sees(w)).toEqual(OPEN);
    });
  });

  describe('5: as today', () => {
    it('a full refund is not a missing payment: its files stay, also when the plan ends on day 14', async () => {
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

    it('10: a full refund names the plan and is not called closed for want of payment', async () => {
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

    it('pin: a dispute', async () => {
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

    it('pin: a renewal that waits because Sam cannot take payments', async () => {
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

    it('pin: a wholly locked client, page by page, and the switch off', async () => {
      const locked = await world({ free: false });
      await unpaid(locked, 11);
      const { state, lock_waived } = await home(locked);
      expect([state, lock_waived]).toEqual(['locked', false]);
      expect(await sees(locked)).toEqual({
        ...OPEN,
        workouts: { 'done Base one': 1, 'Base day': 8, 'Arm day': 1 },
        one: { arm: 200, base: 200, done: 200 },
        files: { 'Meal guide': 403, 'Squat video': 403 },
        ...{ exercise_video: 'locked', shopping: 'locked' },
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

    it('1, 3: with no other package the PDF and the video open, and nothing else changes', async () => {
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
        ...{ exercise_video: 'locked', shopping: 'locked' },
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

    it('1, 2: of a package paid once and refunded the file opens beside an unpaid plan, and its workout stays', async () => {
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

    it('pin: 1: with nothing but a package paid once and refunded the file opens, as one of a plan that ended does', async () => {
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

    it.each(['unpaid', 'disputed'])(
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

    it('2, 7: only a delivered piece of the own purchase opens a file, and what was not delivered never comes', async () => {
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

    it('4, 5: with a live package beside it all but the files closes at once, and the restart by the coach opens it without a write', async () => {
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

    it('4: what the free package holds too stays, and so does what Sam gives by hand', async () => {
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

    it('pin: 2, 5: a file the refunded plan and an unpaid one both gave opens, and only the unpaid one is named', async () => {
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

    it('4, 5: a plan that ended unpaid and is refunded later is no unpaid plan any more: its files are back', async () => {
      const w = await world();
      await unpaid(w, 12);
      await ends(w.sub);
      expect(await sees(w)).toEqual(CLOSED);
      await refund(w.plan);
      expect(await statusOf(w.plan)).toBe('refunded');
      expect(await sees(w)).toEqual(REFUNDED);
    });

    it.each(['keep', 'remove'])(
      'UNPAID-CHOICE-BE: ended unpaid, then refunded in full: Sam is asked, chooses "%s", and the files stay open',
      async (choice) => {
        const w = await world();
        await unpaid(w, 12);
        await ends(w.sub);
        await refund(w.plan);
        const { json } = await call(w.sam, 'GET', '/v1/coach/unpaid-choices');
        expect(json.items).toMatchObject([{ id: w.plan, plan_ended: true, state: 'waiting' }]);
        expect(await sees(w)).toEqual(REFUNDED);
        const at = `/v1/coach/unpaid-choices/${w.plan}`;
        expect((await call(w.sam, 'POST', at, { choice })).status).toBe(200);
        expect(await statusOf(w.plan)).toBe('refunded');
        expect((await call(w.sam, 'GET', '/v1/coach/unpaid-choices')).json.total).toBe(0);
        const files = [w.files['Meal guide'], w.files['Squat video']];
        expect([await opens(w, files[0]), await opens(w, files[1])]).toEqual([200, 200]);
        if (choice === 'keep') expect(await sees(w)).toEqual(REFUNDED);
      },
    );

    it('pin: 6: a part of the money back changes nothing, now and when the plan is unpaid', async () => {
      const w = await world({ free: false });
      const guide = w.files['Meal guide'];
      jest.setSystemTime(on(0));
      const before = await sees(w);
      await refund(w.plan, 1900);
      expect([await statusOf(w.plan), await sees(w)]).toEqual(['active', before]);
      await unpaid(w, 10);
      expect(await opens(w, guide)).toBe(403);
    });

    it('6: a refund that fails after the access ended changes nothing', async () => {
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

    it('8: when the database does not answer the question there is no file, but the answer of a fault', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await unpaid(w, 10);
      const silent = jest.spyOn(prisma.clientAssetGrant, 'findFirst');
      silent.mockRejectedValue(new Error('no answer'));
      const got = await call(w.riley, 'GET', link(w.files['Meal guide'])).finally(() =>
        silent.mockRestore(),
      );
      expect([got.status, got.json.url]).toEqual([500, undefined]);
      expect(await opens(w, w.files['Meal guide'])).toBe(403);
    });
  });

  it('6: a workout begun on day 9 and finished on day 11 counts and stands in the history', async () => {
    const w = await world();
    await unpaid(w, 11);
    await finish(w, w.one.base, on(9));
    const { workouts, one } = await sees(w);
    expect(workouts).toEqual({ ...CLOSED.workouts, 'done Base day': 1 });
    expect(one).toEqual({ ...CLOSED.one, base: 200 });
  });

  it('7: what the coach gives by hand after day 10 the client has', async () => {
    const w = await world();
    await unpaid(w, 11);
    const day = w.days('Arm day')[0].scheduled_for.toISOString();
    const give = (path: string, body: object) =>
      send(w.sam, 'POST', `${path}/assignments/several`, { client_ids: [w.riley], ...body });
    const [workout, meal] = [
      await give(`/workout-plans/${w.arm}`, { scheduled_for: day }),
      await give(`/coach/daily-meal-plans/${w.lean}`, {
        starts_on: on(11).toISOString().slice(0, 10),
      }),
    ];
    expect([workout.summary.assigned, meal.summary.assigned]).toEqual([1, 1]);
    const start = { client_ids: [w.riley], start_date: '2026-10-19' };
    const extra = await program(w.sam, 'By hand', 'Extra', w.exercise);
    await app.get(ProgramLibraryService).bulkAssign(w.sam, extra, start, randomUUID());
    const seen = await sees(w);
    expect(seen.workouts).toEqual({ ...CLOSED.workouts, 'Arm day': 1, Extra: 9 });
    expect([seen.meal_today, seen.meal_old_shape]).toEqual(['Lean days', 'Lean days']);
    // A copy of a program without a key of its delivery is not one of a package.
    const where = { client_id: w.riley, cloned_from_id: extra };
    await prisma.workoutProgram.updateMany({ where, data: { delivery_key: null } });
    expect((await sees(w)).workouts).toEqual(seen.workouts);
  });

  it('8: the reminder of day 11 names the workout of the free package, and no notice names a closed one', async () => {
    const w = await world();
    await unpaid(w, 11);
    const today = (name: string) =>
      w.days(name).find((d) => d.scheduled_for.toISOString().startsWith('2026-10-16'))!.id;
    const remind = app
      .get(WorkoutReminderService)
      .processClient(w.riley, null, 'morning', new Date());
    expect(await remind).toBe('sent');
    const told = await prisma.notification.findFirst({
      where: { user_id: w.riley, kind: 'workout_reminder' },
    });
    expect(told?.deep_link).toBe(`tgp://workouts/${today('First step')}`);
    // "Your coach updated your meal plan" goes to the clients who see it today.
    const lean = await prisma.dailyMealPlanAssignment.findMany({ where: { client_id: w.riley } });
    expect(lean).toHaveLength(1);
    expect(await inForceToday(prisma, lean)).toEqual([]);
    expect(await switchedOff(() => inForceToday(prisma, lean))).toHaveLength(1);
    // "Your coach updated your workout": Sam changes both workouts of today; only the one Riley can open is told.
    const due = (assignmentId: string) =>
      workoutChangeStillDue(prisma, w.riley, { assignmentId, was: 'before' }, new Date());
    expect([await due(today('Base day')), await due(today('First step'))]).toEqual([false, true]);
    const change = { clientId: w.riley, zone: 'America/Los_Angeles' };
    const links: string[] = [];
    const inbox = {
      createNotification: async (n: { deep_link?: string }) => void links.push(n.deep_link ?? ''),
      sendPush: async () => undefined,
    };
    const { tellWorkoutChange } = await import('../../src/workout-builder/workout-change-notice');
    const was = new Map([
      [today('Base day'), 'a'],
      [today('First step'), 'b'],
    ]);
    await tellWorkoutChange(prisma, inbox as never, { ...change, was });
    expect(links).toEqual([`tgp://workouts/${today('First step')}`]);
  });

  describe('9: Roman and the Copilot on day 11', () => {
    let w: World;
    const open: Record<string, string> = {};
    const text = async (what: Promise<unknown>) => JSON.stringify(await what);
    /** Each reader of the table; what it said on day 9 of the plan it may not say on day 11. */
    const readers: Record<string, [plan: RegExp, ask: () => Promise<string>]> = {
      'Roman: past days': [
        /"scheduled":1\d/,
        async () => {
          const { context } = await app
            .get(RomanClientContextService)
            .build({ id: w.riley, role: 'student' });
          return JSON.stringify(context);
        },
      ],
      'Roman: days to come and the meal plan': [
        /Base day|Lean days/,
        () => text(app.get(RomanClientContextService).build({ id: w.riley, role: 'student' })),
      ],
      'Roman: the timeline': [
        /Base day/,
        () =>
          text(
            app
              .get(RomanTimelineReader)
              .read(w.riley, { from: new Date(T0 - 5 * DAY), to: new Date(), now: new Date() }),
          ),
      ],
      'the coach side context': [
        /Base day/,
        () => text(app.get(ClientContextService).build(w.riley)),
      ],
      'the workout context': [
        /"adherence_pct_4w":[5-9][,}]/,
        () => text(app.get(WorkoutContextService).build({ coachId: w.sam, clientId: w.riley })),
      ],
      'the assistant context': [
        /Lean days/,
        () => text(app.get(ClientAIContextService).buildFresh(w.riley)),
      ],
      'the Copilot: sessions it may move': [
        /Base day/,
        async () => {
          const { context } = await app
            .get(RomanClientContextService)
            .build({ id: w.riley, role: 'student' });
          return text(app.get(CopilotTurnService).facts(w.riley, context));
        },
      ],
      'the Copilot: the week': [/"total":[4-9]/, () => text(app.get(CopilotService).week(w.riley))],
    };
    beforeAll(async () => {
      w = await world();
      await unpaid(w, 9);
      for (const [name, [, ask]] of Object.entries(readers)) open[name] = await ask();
      await until(11);
    });

    it.each(Object.keys(readers))('%s', async (name) => {
      const [plan, ask] = readers[name];
      expect(open[name]).toMatch(plan);
      expect(await ask()).not.toMatch(plan);
    });

    it('Roman adjusts the next workout Riley can open', async () => {
      const connection = await prisma.wearableConnection.create({
        data: { user_id: w.riley, provider: 'OURA', status: 'connected' },
      });
      const sample = (metric: string, value: number, back: number) => ({
        ...{ user_id: w.riley, connection_id: connection.id, provider: 'OURA', metric, value },
        ...{ bucket: 'SLEEP_RECOVERY', unit: 'x', dedup_key: randomUUID() },
        ...{
          start_at: new Date(Date.now() - back * DAY),
          end_at: new Date(Date.now() - back * DAY),
        },
      });
      const nights = [0, 1, 2].flatMap((back) => [
        sample('SLEEP_TOTAL_MIN', 250, back),
        sample('READINESS_SCORE', 40, back),
      ]);
      for (let back = 4; back < 14; back++) nights.push(sample('READINESS_SCORE', 80, back));
      await prisma.wearableSample.createMany({ data: nights as never });
      await app.get(RomanAdjustService).refreshForCoach(w.sam, new Date(), true);
      const [proposal] = await prisma.workoutAdjustmentProposal.findMany({
        where: { client_id: w.riley },
        select: { assignment: { select: { workout_plan: { select: { name: true } } } } },
      });
      expect(proposal?.assignment.workout_plan.name).toBe('First step');
    });

    it('a suggestion to move a closed session is stale, for the edit and for the approval', async () => {
      const mover = app.get(ClientPathChangeMaterializer);
      const move = async (name: string) => {
        const next = w.days(name).find((d) => d.scheduled_for > new Date())!;
        const [from_at, to_at] = [next.scheduled_for, on(13)].map((d) => d.toISOString());
        const payload = {
          kind: 'move_session',
          assignment_id: next.id,
          workout: name,
          from_at,
          to_at,
        };
        const who = { requester_id: w.riley, subject_user_id: w.riley, tenant_coach_id: w.sam };
        const draft = await prisma.aiActionDraft.create({
          data: { ...who, capability: 'client_path_change', status: 'pending', payload } as never,
        });
        const say = (p: Promise<unknown>) =>
          p.then(
            () => 'moved',
            (e: Error & { response?: { code?: string } }) => e.response?.code ?? e.message,
          );
        return [await say(mover.edit(draft, { to_at })), await say(mover.materialize(draft))];
      };
      expect(await move('Base day')).toEqual(['COPILOT_PLAN_CHANGED', 'COPILOT_PLAN_CHANGED']);
      expect(await move('First step')).toEqual(['moved', 'moved']);
    });
  });

  it('10: with a second paid plan the one longest unpaid is named, and what is kept is the newest live one', async () => {
    const w = await world();
    const second = await buy(
      w.sam,
      w.riley,
      await pack(w.sam, 'Running club', []),
      `sub_${randomUUID()}`,
    );
    expect(second).toBeTruthy();
    await unpaid(w, 10);
    expect(await fields(w)).toEqual({
      plan_closed: true,
      plan_name: PLAN,
      kept_plan_name: 'Running club',
    });
  });

  describe("a closed copy is nobody else's reason (UNPAID-CHOICE-BE, points a to f)", () => {
    /** The program of the paid plan, as Sam has it in the library. */
    const base = async (w: World) =>
      (
        await prisma.scheduledDrop.findFirstOrThrow({
          where: { client_purchase_id: w.plan, asset_type: 'workout_program' },
        })
      ).asset_id;
    const running = async (w: World) => {
      const sub = `sub_${randomUUID()}`;
      const id = await buy(w.sam, w.riley, await pack(w.sam, 'Running club', []), sub);
      return { id, sub };
    };

    it('a: the program sent into the free package reaches the client whose own copy is closed', async () => {
      const w = await world();
      const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({
        where: { id: w.free! },
      });
      const piece = await app.get(PackageContentsService).attach(w.sam, w.sam, package_id, {
        ...{ asset_type: 'workout_program', asset_id: await base(w), display_title: 'Base' },
        ...{ cadence_kind: 'immediate', cadence_payload: {} },
      });
      const push = app.get(PackagePushService);
      const [audience, mode] = ['all', 'push_existing'] as const;
      const count = () => push.previewPush(w.sam, package_id, piece.id, { audience, mode });
      await unpaid(w, 9);
      expect(await count()).toMatchObject({ count: 0, already_on_program: 1 });
      await until(11);
      expect(await count()).toMatchObject({ count: 1, already_on_program: 0 });
      const how = { audience, mode, notify: false, fireAt: new Date() };
      expect(
        await push.pushContentToExistingBuyers(w.sam, package_id, piece.id, how),
      ).toMatchObject({ scheduled: 1, already_on_program: 0 });
      await app.get(DripDispatcherCron).runOnce(new Date(Date.now() + 1000));
      const seen = { ...CLOSED.workouts, 'Base one': 1, 'Base day': 8 };
      expect((await sees(w)).workouts).toEqual(seen);
      expect(await count()).toMatchObject({ count: 0, already_on_program: 1 });
    });

    it('b: the whole program given by hand is not "already in progress" for a closed copy', async () => {
      const w = await world();
      const program = await base(w);
      const start = { client_ids: [w.riley], start_date: '2026-10-19' };
      const give = async () =>
        (await app.get(ProgramLibraryService).bulkAssign(w.sam, program, start, randomUUID()))
          .results[0].status;
      await unpaid(w, 9);
      expect(await give()).toBe('already_assigned');
      await until(11);
      expect(await give()).toBe('assigned');
      const seen = { ...CLOSED.workouts, 'Base one': 1, 'Base day': 8 };
      expect((await sees(w)).workouts).toEqual(seen);
      expect(await give()).toBe('already_assigned');
    });

    it('c: a closed day is not moved, skipped or finished by its id, and nothing is written on it', async () => {
      const w = await world();
      await unpaid(w, 9);
      const [moved, left] = [w.days('Base day')[5].id, w.days('Base day')[6].id];
      const day = { scheduled_for: on(12).toISOString() };
      await send(w.riley, 'PATCH', `/assignments/${moved}`, day);
      await send(w.riley, 'PATCH', `/assignments/${left}`, { skip: true });
      await until(11);
      const before = await rows(w);
      const to = async (path: string, body: object) =>
        (await call(w.riley, 'PATCH', `/assignments/${path}`, body)).status;
      const done = (started_at?: string) => ({ idempotency_key: randomUUID(), started_at });
      const { base: closed, arm } = w.one;
      expect({
        move: await to(closed, day),
        skip: await to(closed, { skip: true }),
        'skip what was left on day 9': await to(left, { skip: true }),
        'finish without a beginning': await to(`${closed}/complete`, done()),
        'finish what began today': await to(`${arm}/complete`, done(on(11).toISOString())),
      }).toEqual({
        ...{ move: 404, skip: 404, 'skip what was left on day 9': 404 },
        ...{ 'finish without a beginning': 404, 'finish what began today': 404 },
      });
      expect(await rows(w)).toBe(before);
      // The free package's days move, and what began on day 9 is finished; the same finish again is the same answer.
      expect(await to(w.first, day)).toBe(200);
      const begun = done(on(9).toISOString());
      expect(await to(`${closed}/complete`, begun)).toBe(200);
      expect(await to(`${closed}/complete`, begun)).toBe(200);
      expect(await to(`${closed}/complete`, done(on(9).toISOString()))).toBe(409);
    });

    it('d: a decline that arrives while a full refund is on its way makes it no missing payment: its files stay', async () => {
      const w = await world();
      await unpaid(w, 3);
      await app.get(DunningV2Service).pauseAfterFullRefund(w.plan);
      await fail(w.sub, 2);
      expect(await sees(w)).toEqual(REFUNDED);
      expect((await home(w)).kind).toBe('refund');
      await until(14);
      expect(await sees(w)).toEqual(REFUNDED);
      // A row whose mark was lost before: the lock is older than day 10 of the failure, so it closes nothing either.
      const where = { purchase_id: w.plan };
      await prisma.dunningState.update({ where, data: { last_failure_reason: 'card_declined' } });
      expect(await sees(w)).toEqual(OPEN);
      await ends(w.sub);
      expect(await sees(w)).toEqual(OPEN);
    });

    it('pin e: two unpaid plans stand in the order of their first failed payment', async () => {
      const w = await world();
      const club = await running(w);
      // The older cycle is the younger row, and it is written last.
      await unpaid(w, 1);
      await settle(w.sub);
      await fail(club.sub);
      await until(4);
      subs.delete(w.sub);
      await fail(w.sub);
      await until(15);
      await fail(club.sub, 2);
      const plans = await closedUnpaidPlans(prisma, w.riley);
      expect(plans.map((p) => p.package_name)).toEqual(['Running club', PLAN]);
    });

    it('pin e: only what was delivered keeps a file open, not a piece of another plan that never came', async () => {
      const w = await world({ shared: true });
      await unpaid(w, 10);
      expect((await sees(w)).files['Meal guide']).toBe(200);
      await prisma.scheduledDrop.updateMany({
        where: { client_purchase_id: w.free!, asset_type: 'pdf', asset_id: w.files['Meal guide'] },
        data: { status: 'failed' },
      });
      expect((await sees(w)).files['Meal guide']).toBe(404);
    });

    it('f: with two closed plans the Home names the one unpaid longest', async () => {
      const w = await world();
      const club = await running(w);
      await unpaid(w, 3);
      await tell('invoice.payment_failed', club.sub, {
        ...{ ...invoice(club.sub), attempt_count: 1, status: 'open', amount_due: 1500 },
      });
      await until(14);
      const { purchase_id, plan_name, amount_cents, failed_at, plan_closed } = await home(w);
      expect({ purchase_id, plan_name, amount_cents, plan_closed }).toEqual({
        ...{ purchase_id: w.plan, plan_name: PLAN, amount_cents: 4900, plan_closed: true },
      });
      expect(failed_at).toBe(on(0).toISOString());
      const [first] = await closedUnpaidPlans(prisma, w.riley);
      expect(first.purchase_id).toBe(purchase_id);
    });
  });

  it('my workouts asks one query more for a client without a failed payment, on an index', async () => {
    const w = await world();
    const count = async () => {
      asked.length = 0;
      await read(w.riley, '/assignments/me');
      return asked.filter((q) => /ClientWorkoutAssignment|Workout|DunningState/.test(q.query));
    };
    const [today, before] = [await count(), await switchedOff(count)];
    process.stdout.write(
      `QUERIES of my workouts: before ${before.length}, after ${today.length}\n`,
    );
    expect(today.length).toBe(before.length + 1);
    const [added] = today.filter((q) => q.query.includes('DunningState'));
    // Enough clients that the planner has a reason to use the index.
    const many = Array.from({ length: 4000 }, () => ({ id: randomUUID(), u: randomUUID() }));
    const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
    await prisma.user.createMany({
      data: many.map(({ u }) => ({
        id: u,
        supabase_id: u,
        email: `${u}@example.org`,
        name: 'Any',
        role: 'student' as const,
      })),
    });
    await prisma.clientPurchase.createMany({
      data: many.map(({ id, u }) => ({
        ...{
          id,
          client_user_id: u,
          coach_user_id: w.sam,
          package_id,
          amount_cents: 1,
          status: 'active',
        },
        ...{ stripe_checkout_session_id: id, idempotency_key: id },
      })),
    });
    await prisma.dunningState.createMany({
      data: many.map(({ id }) => ({ purchase_id: id, status: 'active', entered_at: on(0) })),
    });
    await prisma.$executeRawUnsafe('ANALYZE "ClientPurchase", "DunningState"');
    const plan = await prisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(
      `EXPLAIN ${added.query}`,
      ...JSON.parse(added.params),
    );
    const lines = plan.map((l) => l['QUERY PLAN']).join('\n');
    process.stdout.write(`${lines.replace(/^/gm, 'EXPLAIN ')}\n`);
    expect(lines).toMatch(/Index Scan .*ClientPurchase|Bitmap Index Scan on "ClientPurchase/);
    expect(lines).not.toMatch(/Seq Scan/);
  });
});
