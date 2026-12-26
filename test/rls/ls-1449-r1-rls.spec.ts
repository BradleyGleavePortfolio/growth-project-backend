// @ts-nocheck
// Review seat LS round 1 of #1449, throwaway: never merge.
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

  const CASES = new Map<string, () => Promise<unknown>>();
  const named = (name: string, fn: () => Promise<unknown>) => {
    CASES.set(name, fn);
    it(name, fn);
  };
  const namedEach = (xs: string[]) => (name: string, fn: (x: string) => Promise<unknown>) =>
    xs.forEach((x) => named(name.replace('%s', x), () => fn(x)));
    named('a full refund is not a missing payment: its files stay, also when the plan ends on day 14', async () => {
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
  named('my workouts asks one query more for a client without a failed payment, on an index', async () => {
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

    named('1, 3: with no other package the PDF and the video open, and nothing else changes', async () => {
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

    named('1, 2: of a package paid once and refunded the file opens beside an unpaid plan, and its workout stays', async () => {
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

    named('pin: 1: with nothing but a package paid once and refunded the file opens, as one of a plan that ended does', async () => {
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

    namedEach(['unpaid', 'disputed'])(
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

    named('2, 7: only a delivered piece of the own purchase opens a file, and what was not delivered never comes', async () => {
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

    named('4, 5: with a live package beside it all but the files closes at once, and the restart by the coach opens it without a write', async () => {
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

    named('4: what the free package holds too stays, and so does what Sam gives by hand', async () => {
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

    named('pin: 2, 5: a file the refunded plan and an unpaid one both gave opens, and only the unpaid one is named', async () => {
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

    named('4, 5: a plan that ended unpaid and is refunded later is no unpaid plan any more: its files are back', async () => {
      const w = await world();
      await unpaid(w, 12);
      await ends(w.sub);
      expect(await sees(w)).toEqual(CLOSED);
      await refund(w.plan);
      expect(await statusOf(w.plan)).toBe('refunded');
      expect(await sees(w)).toEqual(REFUNDED);
    });

    named('pin: 6: a part of the money back changes nothing, now and when the plan is unpaid', async () => {
      const w = await world({ free: false });
      const guide = w.files['Meal guide'];
      jest.setSystemTime(on(0));
      const before = await sees(w);
      await refund(w.plan, 1900);
      expect([await statusOf(w.plan), await sees(w)]).toEqual(['active', before]);
      await unpaid(w, 10);
      expect(await opens(w, guide)).toBe(403);
    });

    named('6: a refund that fails after the access ended changes nothing', async () => {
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

    named('8: when the database does not answer the question there is no file, but the answer of a fault', async () => {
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

    const say = (what: string, x: unknown) => process.stdout.write(`LSOBS ${what}: ${JSON.stringify(x)}\n`);
    const answer = async (who: string, id: string) => {
      const { status, json } = await call(who, 'GET', link(id));
      return [status, json?.code ?? json?.error, String(json?.message).replace(id, 'ID')];
    };
    const bank = async (purchase: string, type: string, status: string) => {
      const data = { stripe_payment_intent_id: `pi_${purchase}` };
      await prisma.clientPurchase.update({ where: { id: purchase }, data });
      await tell(`charge.dispute.${type}`, '', {
        ...{ id: `dp_${purchase}`, charge: `ch_${purchase}`, status, amount: 4900, reason: 'general' },
        payment_intent: `pi_${purchase}`,
      });
    };
    const declined = (sub: string) =>
      tell('invoice.payment_failed', sub, {
        ...{ ...invoice(sub), attempt_count: 1, status: 'open' },
        last_payment_error: { message: 'Your card was declined.', code: 'card_declined' },
      });
    const files = (w: World) =>
      Promise.all(['Meal guide', 'Squat video'].map((f) => opens(w, w.files[f])));

    it('X1 the whole table of routes, asked live for a refunded and for an unpaid locked client', async () => {
      const { DunningLockoutGuard } = await import('../../src/checkout/dunning-v2/dunning-lockout.guard');
      const server = app.getHttpAdapter().getInstance();
      const stack = (server._router ?? server.router).stack;
      const routes: Array<[string, string]> = stack.flatMap((l) =>
        l.route ? Object.keys(l.route.methods).map((m) => [m.toUpperCase(), String(l.route.path)]) : [],
      );
      const guard = new DunningLockoutGuard(prisma);
      const admitted = async (w: World) => {
        const got: string[] = [];
        for (const [method, path] of routes) {
          const sent = path.replace(/:[A-Za-z_]+(\([^)]*\))?/g, w.files['Meal guide']);
          const request = { method, path: sent, user: { id: w.riley } };
          const context = { switchToHttp: () => ({ getRequest: () => request }) };
          if (await guard.canActivate(context as never).catch(() => false)) got.push(`${method} ${path}`);
        }
        return got;
      };
      const [a, b] = [await world({ free: false }), await world({ free: false })];
      jest.setSystemTime(on(0));
      await fail(b.sub);
      await refund(a.plan);
      await until(10);
      expect([(await home(a)).state, (await home(b)).state]).toEqual(['locked', 'locked']);
      const [r, u] = [await admitted(a), await admitted(b)];
      say('routes', [routes.length, r.length, u.length]);
      expect(routes.length).toBeGreaterThan(500);
      expect(r.filter((x) => !u.includes(x))).toEqual(['GET /v1/client/media/:id/signed-url']);
      expect(u.filter((x) => !r.includes(x))).toEqual([]);
    });

    it('X2 no wrong file opens and every refusal says the same: another client, another coach, not bought, unknown', async () => {
      const w = await world({ free: false });
      const other = await world({ free: false });
      const casey = await person('student', 'Casey', w.sam);
      const [hers, unsold] = [await file(w.sam, 'pdf', 'Casey sheet'), await file(w.sam, 'pdf', 'Unsold')];
      const theirs = await buy(w.sam, casey, await pack(w.sam, 'Casey plan', [['pdf', hers, 'Casey sheet']]), `sub_${randomUUID()}`);
      jest.setSystemTime(on(0));
      for (const p of [w.plan, other.plan, theirs]) await refund(p);
      expect(await files(w)).toEqual([200, 200]);
      const unknown = await answer(w.riley, randomUUID());
      for (const id of [hers, unsold, other.files['Meal guide'], other.files['Squat video']])
        expect(await answer(w.riley, id)).toEqual(unknown);
      expect((await call(casey, 'GET', link(hers))).status).toBe(200);
      expect(await answer(casey, w.files['Meal guide'])).toEqual(unknown);
      const free = await world();
      jest.setSystemTime(on(0));
      await refund(free.plan);
      const none = await answer(free.riley, randomUUID());
      expect(none[0]).toBe(404);
      for (const id of [hers, unsold, w.files['Meal guide']]) expect(await answer(free.riley, id)).toEqual(none);
      say('words', [unknown, none]);
    });

    it('X3a an inquiry of the bank, then the money back in full, then the inquiry closes', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await bank(w.plan, 'created', 'warning_needs_response');
      const asked = [await statusOf(w.plan), await files(w), (await home(w)).kind];
      expect(asked[1]).toEqual([403, 403]);
      await refund(w.plan);
      const back = [await statusOf(w.plan), await files(w), (await home(w)).kind, (await home(w)).state];
      await bank(w.plan, 'closed', 'warning_closed');
      const closed = [await statusOf(w.plan), await files(w), (await home(w)).kind];
      jest.setSystemTime(on(14));
      await ends(w.sub);
      const ended = [await statusOf(w.plan), await files(w), (await sees(w)).workouts];
      say('inquiry then refund', { asked, back, closed, ended });
      expect([back[1], closed[1], ended[1]]).toEqual([[200, 200], [200, 200], [200, 200]]);
      expect(ended[2]).toEqual({ 'done Base one': 1 });
    });

    it('X3b the money back in full, then a dispute that is lost: a renewing plan, and one paid once beside an unpaid plan', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      await bank(w.plan, 'created', 'needs_response');
      const open = [await statusOf(w.plan), await files(w), (await home(w)).kind];
      await bank(w.plan, 'closed', 'lost');
      const lost = [await statusOf(w.plan), await files(w), (await home(w)).kind];
      const v = await world({ free: false });
      const guide = await file(v.sam, 'pdf', 'Travel guide');
      const once = await more(v, 'Travel pack', [['pdf', guide, 'Travel guide']], null);
      await prisma.clientPurchase.update({ where: { id: once }, data: { amount_cents: 4900, source: null } });
      await unpaid(v, 10);
      await refund(once);
      const paidOnce = [await statusOf(once), await opens(v, guide)];
      await bank(once, 'created', 'needs_response');
      const disputed = [await statusOf(once), await opens(v, guide)];
      await bank(once, 'closed', 'lost');
      const over = [await statusOf(once), await opens(v, guide)];
      say('refund then dispute', { open, lost, paidOnce, disputed, over });
      expect([open[1], lost[1]]).toEqual([[200, 200], [200, 200]]);
      expect([paidOnce[1], disputed[1], over[1]]).toEqual([200, 200, 403]);
    });

    it('X4a started again by the coach, a later renewal the bank declines is an ordinary missing payment', async () => {
      const w = await world();
      jest.setSystemTime(on(0));
      await refund(w.plan);
      await send(w.sam, 'POST', `/v1/coach/purchases/${w.plan}/dispute-restart`, {});
      jest.setSystemTime(on(30));
      await declined(w.sub);
      expect([await sees(w), (await home(w)).kind]).toEqual([OPEN, 'payment']);
      await until(40);
      expect(await sees(w)).toEqual(CLOSED);
    });

    it('X4b started again by the coach, a later renewal that fails with no words of the bank is one too', async () => {
      const w = await world();
      const alone = await world({ free: false });
      const seen: Record<string, unknown> = {};
      for (const x of [w, alone]) {
        jest.setSystemTime(on(0));
        await refund(x.plan);
        await send(x.sam, 'POST', `/v1/coach/purchases/${x.plan}/dispute-restart`, {});
        expect((await sees(x)).workouts['Base day']).toBe(8);
      }
      jest.setSystemTime(on(30));
      for (const x of [w, alone]) await fail(x.sub);
      const day0 = [await sees(w), await sees(alone), (await home(w)).kind, (await home(alone)).kind];
      await until(41);
      const day11 = [await files(w), await files(alone), (await home(alone)).state, (await home(alone)).kind];
      say('restart, then a renewal without words', { day0, day11 });
      expect(day0[0]).toEqual(OPEN);
      expect(day0[1].workouts).toEqual({ 'done Base one': 1, 'Base day': 8, 'Arm day': 1 });
      expect([day11[0], day11[1]]).toEqual([[404, 404], [403, 403]]);
    });

    it('X4c the same renewal, paid on day 3: what the client has then', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      await send(w.sam, 'POST', `/v1/coach/purchases/${w.plan}/dispute-restart`, {});
      jest.setSystemTime(on(30));
      await fail(w.sub);
      jest.setSystemTime(on(33));
      await settle(w.sub);
      const day3 = [await home(w), (await sees(w)).workouts];
      await until(41);
      const day11 = [await home(w), await files(w), (await sees(w)).workouts];
      say('the same, paid on day 3', { day3, day11 });
    });

    it('X5 the coach takes the file out of the library, archives the client, deletes the account: it still opens', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      jest.setSystemTime(on(1));
      const got: Record<string, unknown> = {};
      await prisma.coachMediaAsset.updateMany({ where: { coach_id: w.sam }, data: { archived_at: new Date() } });
      got.archivedFile = await files(w);
      await prisma.user.update({ where: { id: w.riley }, data: { archived_at: new Date() } });
      got.archivedClient = await files(w);
      await prisma.user.update({ where: { id: w.sam }, data: { deleted_at: new Date() } });
      got.coachGone = await files(w);
      say('gone', got);
      expect(got).toEqual({ archivedFile: [200, 200], archivedClient: [200, 200], coachGone: [200, 200] });
    });

    it('X6 the refund at the same moment as a new purchase of the same package: the new one is whole, the old closes', async () => {
      for (let i = 0; i < 3; i++) {
        const w = await world({ free: false });
        const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
        jest.setSystemTime(on(0));
        const sub = `sub_${randomUUID()}`;
        const [, second] = i === 0
          ? [await refund(w.plan), await buy(w.sam, w.riley, package_id, sub)]
          : await Promise.all([refund(w.plan), buy(w.sam, w.riley, package_id, sub)]);
        const now = await sees(w);
        say(`bought again ${i}`, { workouts: now.workouts, files: now.files, meal: [now.meal_today, now.meal_old_shape], state: (await home(w)).state });
        expect(now.files).toEqual({ 'Meal guide': 200, 'Squat video': 200 });
        expect(now.workouts['Arm day']).toBe(1);
        expect((now.workouts['Base day'] ?? 0) + (now.workouts['Base one'] ?? 0)).toBe(9);
        expect([now.meal_today, now.meal_old_shape]).toEqual(['Lean days', 'Lean days']);
        await fail(sub);
        await until(11);
        const later = [await files(w), (await home(w)).kind, await statusOf(second)];
        say(`bought again and unpaid ${i}`, later);
        expect(later[0]).toEqual([200, 200]);
      }
    });

    it('X7 the refund at the same moment as a delivery: the file opens when and only when it was delivered', async () => {
      const tally: Record<string, number> = {};
      const due = async (w: World, title: string) => {
        const asset_id = await file(w.sam, 'pdf', title);
        const { id } = await prisma.scheduledDrop.create({
          data: { client_purchase_id: w.plan, content_id: randomUUID(), asset_type: 'pdf', asset_id, cadence_kind: 'day_offset', cadence_payload: {}, fire_at: on(-1), status: 'pending' },
        });
        return { id, asset_id };
      };
      const look = async (w: World, d: { id: string; asset_id: string }) => {
        const { status } = await prisma.scheduledDrop.findUniqueOrThrow({ where: { id: d.id } });
        const got = await opens(w, d.asset_id);
        tally[`${status} ${got}`] = (tally[`${status} ${got}`] ?? 0) + 1;
        expect(got).toBe(status === 'delivered' ? 200 : 403);
        expect(await files(w)).toEqual([200, 200]);
      };
      for (let i = 0; i < 5; i++) {
        const w = await world({ free: false });
        const d = await due(w, `Late ${i}`);
        jest.setSystemTime(on(0));
        const wait = (ms: number) => new Promise((done) => setTimeout(done, ms));
        await Promise.all([refund(w.plan), wait(i * 12).then(() => app.get(DripDispatcherCron).runOnce(new Date()))]);
        await app.get(DripDispatcherCron).runOnce(new Date());
        await look(w, d);
      }
      // The refund lands while the piece is on its way.
      const w = await world({ free: false });
      const d = await due(w, 'On its way');
      jest.setSystemTime(on(0));
      const real = prisma.coachMediaAsset.findUnique.bind(prisma.coachMediaAsset);
      const spy = jest.spyOn(prisma.coachMediaAsset, 'findUnique');
      spy.mockImplementationOnce((async (q: never) => {
        await refund(w.plan);
        return real(q);
      }) as never);
      await app.get(DripDispatcherCron).runOnce(new Date()).finally(() => spy.mockRestore());
      const { status } = await prisma.scheduledDrop.findUniqueOrThrow({ where: { id: d.id } });
      say('race', { tally, onItsWay: [status, await statusOf(w.plan)] });
      await look(w, d);
    });

    it('X8 any one question that fails on the way: never a file of an unpaid plan, and the refunded one comes back', async () => {
      const [w, r] = [await world({ free: false }), await world({ free: false })];
      jest.setSystemTime(on(0));
      await fail(w.sub);
      await refund(r.plan);
      await until(10);
      const got: Record<string, unknown> = {};
      for (const [table, fn] of [
        ['clientAssetGrant', 'findFirst'], ['scheduledDrop', 'findFirst'], ['clientPurchase', 'findMany'],
        ['dunningState', 'findMany'], ['scheduledDrop', 'findMany'], ['clientAssetGrant', 'findUnique'],
        ['coachMediaAsset', 'findUnique'], ['dunningState', 'findFirst'],
      ] as const) {
        const pair: unknown[] = [];
        for (const x of [w, r]) {
          const spy = jest.spyOn(prisma[table] as never, fn as never) as jest.SpyInstance;
          spy.mockRejectedValue(new Error('no answer'));
          const { status, text } = await call(x.riley, 'GET', link(x.files['Meal guide'])).finally(() => spy.mockRestore());
          pair.push(`${status}${text.includes('example.org') ? ' LINK' : ''}${text.includes('no answer') ? ' TELLS' : ''}`);
        }
        got[`${table}.${fn}`] = pair;
      }
      const spy = jest.spyOn(prisma.dunningState, 'findFirst');
      spy.mockRejectedValueOnce(new Error('no answer'));
      const once = await call(w.riley, 'GET', link(w.files['Meal guide'])).finally(() => spy.mockRestore());
      got['the lock itself, once'] = once.status;
      say('faults, unpaid and refunded', got);
      expect([await files(w), await files(r)]).toEqual([[403, 403], [200, 200]]);
      for (const [k, v] of Object.entries(got)) if (Array.isArray(v)) expect([k, String(v[0]).includes('LINK')]).toEqual([k, false]);
    });

    it('X9 a file two locked plans gave; two parts that make the whole; the whole but one cent', async () => {
      const w = await world({ free: false });
      const sub = `sub_${randomUUID()}`;
      await more(w, 'Running club', [['pdf', w.files['Meal guide'], 'Meal guide']], sub);
      jest.setSystemTime(on(0));
      await fail(sub);
      const part = async (amount: number, sum: number, n: number) => {
        await prisma.clientPurchase.update({ where: { id: w.plan }, data: { stripe_payment_intent_id: `pi_${w.plan}` } });
        await tell('charge.refunded', '', {
          ...{ id: `ch_${w.plan}`, amount: 4900, amount_refunded: sum },
          refunds: { data: [...(n > 1 ? [{ id: `re1_${w.plan}`, amount: 4899, status: 'succeeded' }] : []), { id: `re${n}_${w.plan}`, amount, status: 'succeeded' }], has_more: false },
        });
      };
      await part(4899, 4899, 1);
      await fail(w.sub);
      await until(10);
      expect([await statusOf(w.plan), await files(w)]).toEqual(['past_due', [403, 403]]);
      await part(1, 4900, 2);
      say('parts', [await statusOf(w.plan), await files(w), (await home(w)).kind]);
      expect([await statusOf(w.plan), await files(w)]).toEqual(['refunded', [200, 200]]);
    });

    it('X10 as the API role, under row security, the same question opens nothing that is not the own', async () => {
      const { refundKeepsFile } = await import('../../src/checkout/dunning-v2/unpaid-plan-pieces');
      const [w, o] = [await world({ free: false }), await world({ free: false })];
      jest.setSystemTime(on(0));
      await refund(w.plan);
      await refund(o.plan);
      const as = (who: string, client: string, id: string) =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe('SET LOCAL ROLE authenticated');
          await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', $1, true)`, who);
          await tx.$executeRawUnsafe(`SELECT set_config('request.jwt.claims', $1, true)`, JSON.stringify({ sub: who, role: 'authenticated' }));
          return refundKeepsFile(tx, client, id);
        }).catch((e) => `refused ${String(e.message).match(/permission denied[^\n]*|row-level[^\n]*/)?.[0] ?? 'other'}`);
      const got = {
        own: await as(w.riley, w.riley, w.files['Meal guide']),
        foreignFile: await as(w.riley, w.riley, o.files['Meal guide']),
        foreignClient: await as(w.riley, o.riley, o.files['Meal guide']),
      };
      say('row security', got);
      expect([got.foreignFile, got.foreignClient]).not.toContain(true);
      expect(await refundKeepsFile(prisma, w.riley, w.files['Meal guide'])).toBe(true);
      expect(await refundKeepsFile(prisma, w.riley, o.files['Meal guide'])).toBe(false);
      expect(await refundKeepsFile(prisma, o.riley, w.files['Meal guide'])).toBe(false);
    });

    const N = {
      alone: '1, 3: with no other package the PDF and the video open, and nothing else changes',
      once: '1, 2: of a package paid once and refunded the file opens beside an unpaid plan, and its workout stays',
      second: '2: beside a second plan that is unpaid only the files of the refunded one open',
      own: '2, 7: only a delivered piece of the own purchase opens a file, and what was not delivered never comes',
      live: '4, 5: with a live package beside it all but the files closes at once, and the restart by the coach opens it without a write',
      both: 'pin: 2, 5: a file the refunded plan and an unpaid one both gave opens, and only the unpaid one is named',
      later: '4, 5: a plan that ended unpaid and is refunded later is no unpaid plan any more: its files are back',
      part: 'pin: 6: a part of the money back changes nothing, now and when the plan is unpaid',
      day14: 'a full refund is not a missing payment: its files stay, also when the plan ends on day 14',
      query: 'my workouts asks one query more for a client without a failed payment, on an index',
      fault: '8: when the database does not answer the question there is no file, but the answer of a fault',
    };
    it.each([
      ['P1', 'later'], ['P2', 'once'], ['P3', 'day14'], ['P4', 'live'], ['P5', 'once'], ['P6', 'live'], ['P7', 'live'],
      ['P8', 'live'], ['P9', 'later'], ['P10', 'live'], ['P11', 'live'], ['P12', 'alone'], ['P14', 'live'], ['P15', 'live'],
      ['P16', 'both'], ['P17', 'later'], ['P18', 'own'], ['P19', 'own'], ['P20', 'own'], ['P21', 'alone'], ['P22', 'own'],
      ['P23', 'own'], ['P24', 'second'], ['P25', 'part'], ['P26', 'part'], ['P27', 'live'], ['P28', 'live'], ['P29', 'live'],
      ['G5', 'fault'], ['G6', 'fault'], ['G7', 'alone'], ['P13', 'query'],
    ] as Array<[string, keyof typeof N]>)('undone alone: %s turns red: %s', async (b, key) => {
      const run = CASES.get(N[key]);
      expect(run).toBeDefined();
      process.env.BRK = b;
      let red = '';
      try {
        await run!();
      } catch (e) {
        red = String((e as Error).message).replace(/\x1b\[[0-9;]*m/g, '').split('\n').map((l) => l.trim()).filter((l) => /^[-+] |Expected|Received|rejects|Error/.test(l)).slice(0, 4).join(' ~ ') || 'red';
      } finally {
        delete process.env.BRK;
        process.env.FEATURE_DUNNING_V2 = 'true';
      }
      process.stdout.write(`LSBRK ${b} | ${N[key]} | ${red ? `RED ${red}` : 'GREEN'}\n`);
      expect(red).not.toBe('');
    });

  });
});
