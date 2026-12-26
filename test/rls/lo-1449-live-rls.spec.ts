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

  describe('LO round 1', () => {
    const refund = async (purchase: string, amount = 4900, part = '', total = amount) => {
      const data = { stripe_payment_intent_id: `pi_${purchase}` };
      await prisma.clientPurchase.update({ where: { id: purchase }, data });
      const back = { id: `re_${purchase}${part}`, amount, status: 'succeeded' };
      const first = part === '_b' ? [{ id: `re_${purchase}_a`, amount: total - amount, status: 'succeeded' }] : [];
      await tell('charge.refunded', '', {
        ...{ id: `ch_${purchase}`, amount: 4900, amount_refunded: total },
        refunds: { data: [...first, back], has_more: false },
      });
    };
    const state = async (purchase: string) => {
      const p = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: purchase }, include: { dunning: true } });
      return [p.status, p.entitlement_active, p.dunning?.status, p.dunning?.last_failure_reason, !!p.dunning?.locked_out_at, !!p.dunning?.resolved_at].join('/');
    };
    const link = (id: string) => `/v1/client/media/${id}/signed-url`;
    const answer = async (w: World, id: string) => {
      const { status, json } = await call(w.riley, 'GET', link(id));
      return status === 200 ? '200' : `${status} ${json?.code ?? json?.error ?? ''} ${json?.message ?? ''}`.trim();
    };
    const opens = async (w: World, id: string) => (await call(w.riley, 'GET', link(id))).status;
    const more = async (w: World, name: string, pieces: Piece[], sub: string | null) =>
      buy(w.sam, w.riley, await pack(w.sam, name, pieces), sub);
    const dispute = (purchaseId: string) =>
      app.get(DunningV2Service).handleLateReversal({
        ...{ purchaseId, reversedChargeAt: new Date() },
        ...{ disputeId: `dp_${purchaseId}`, chargeId: `ch_${purchaseId}` },
      });
    const disputeEvent = (purchase: string, type: string, status: string) =>
      tell(type, '', { id: `du_${purchase}`, charge: `ch_${purchase}`, amount: 4900, status, balance_transactions: [] });
    const restart = async (w: World) => (await call(w.sam, 'POST', `/v1/coach/purchases/${w.plan}/dispute-restart`, {})).text;
    const coachEnds = async (w: World) =>
      (await call(w.sam, 'POST', `/v1/coach/clients/${w.riley}/payments/${w.plan}/cancel`, { idempotency_key: randomUUID() })).status;
    const late = async (w: World, day: number) => {
      const asset_id = await file(w.sam, 'pdf', 'Week two');
      const drop = { asset_type: 'pdf', cadence_kind: 'day_offset', cadence_payload: {} };
      const { id } = await prisma.scheduledDrop.create({
        data: { ...drop, client_purchase_id: w.plan, content_id: randomUUID(), asset_id, fire_at: on(day), status: 'pending' },
      });
      return { asset_id, id };
    };
    const dropOf = async (id: string) => {
      const d = await prisma.scheduledDrop.findUniqueOrThrow({ where: { id } });
      return `${d.status} ${d.failure_reason ?? ''}`.trim();
    };
    const brief = (s: Awaited<ReturnType<typeof sees>>) => ({ w: s.workouts, meal: s.meal_today, files: s.files, video: s.exercise_video, content: s.content });

    let bad: string[] = [];
    const note = (label: string, got: unknown) => process.stdout.write(`LO | ${label} | ${JSON.stringify(got)}\n`);
    const want = (label: string, got: unknown, right: unknown) => {
      const canon = (x) => Array.isArray(x) ? x.map(canon) : x && typeof x === 'object' ? Object.fromEntries(Object.keys(x).sort().map((k) => [k, canon(x[k])])) : x;
      const [a, b] = [JSON.stringify(canon(got)), JSON.stringify(canon(right))];
      process.stdout.write(`LO ${a === b ? 'ok' : 'NOT'} | ${label} | ${a}${a === b ? '' : ` | right: ${b}`}\n`);
      if (a !== b) bad.push(label);
    };
    beforeEach(() => void (bad = []));
    const soft = (name: string, run: () => Promise<void>) =>
      it(name, async () => {
        await run();
        expect(bad).toEqual([]);
      });

    soft('L1 a day, a month and a year after the refund, nothing else bought; then the coach ends the plan', async () => {
      const w = await world({ free: false });
      const next = await late(w, 5);
      const begun = on(0);
      jest.setSystemTime(on(1));
      note('before', brief(await sees(w)));
      await refund(w.plan);
      note('after the refund', await state(w.plan));
      for (const day of [1, 30, 365]) {
        jest.setSystemTime(on(day));
        await app.get(DripDispatcherCron).runOnce(new Date());
        await app.get(DunningV2Service).runSweep(new Date());
        want(`day ${day} pdf, video`, [await opens(w, w.files['Meal guide']), await opens(w, w.files['Squat video'])], [200, 200]);
        want(`day ${day} the drop to come`, [await dropOf(next.id), await opens(w, next.asset_id)], ['canceled canceled:refund', 403]);
        note(`day ${day} answer for the drop to come`, await answer(w, next.asset_id));
        if (day === 1) {
          const half = await call(w.riley, 'PATCH', `/assignments/${w.one.base}/complete`, {
            ...{ idempotency_key: randomUUID(), started_at: begun.toISOString(), post_rpe: 7 },
          });
          want('the workout half done is finished', half.status, 200);
        }
        const at = await home(w);
        note(`day ${day} home`, { state: at.state, kind: at.kind, reason: at.reason, restart_by: at.restart_by, plan_closed: at.plan_closed });
        const s = await sees(w);
        note(`day ${day} sees`, brief(s));
      }
      for (const [name, path] of Object.entries({
        purchases: '/v1/checkout/purchases', drops: `/v1/checkout/purchases/${w.plan}/drops`, export: '/me/data-export/status',
        entitlement: '/v1/checkout/entitlement', packages: '/v1/checkout/packages',
      })) {
        const got = await call(w.riley, 'GET', path);
        note(`route ${name}`, `${got.status} ${got.text.slice(0, 500)}`);
      }
      jest.setSystemTime(on(370));
      note('the coach ends the plan', [await coachEnds(w), await state(w.plan)]);
      const s = await sees(w);
      want('files after the end', s.files, { 'Meal guide': 200, 'Squat video': 200 });
      want('workouts and meal after the end', [s.workouts, s.meal_today], [{ 'done Base one': 1, 'done Base day': 1 }, 'none']);
    });

    soft('L2 the same package bought again, alone and beside a free package, then unpaid, then paid', async () => {
      for (const free of [false, true]) {
        const w = await world({ free });
        jest.setSystemTime(on(0));
        await refund(w.plan);
        const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
        jest.setSystemTime(on(2));
        const sub = `sub_${randomUUID()}`;
        const again = await buy(w.sam, w.riley, package_id, sub);
        const s = await sees({ ...w, plan: again });
        note(`free ${free} bought again`, brief(s));
        want(`free ${free} days of the new copy`, [s.workouts['Base one'], s.workouts['Base day'], s.workouts['Arm day'], s.meal_today], [1, 8, 1, 'Lean days']);
        want(`free ${free} files`, [s.files['Meal guide'], s.files['Squat video'], s.exercise_video], [200, 200, 'plays']);
        want(`free ${free} old copy by id`, [s.one.base, s.one.arm, s.one.done], [404, 404, 200]);
        jest.setSystemTime(on(3));
        await fail(sub);
        await until(8);
        want(`free ${free} in the days of grace`, (await sees({ ...w, plan: again })).workouts['Base day'], 8);
        await until(14);
        note(`free ${free} unpaid`, [(await home(w)).state, (await home(w)).kind, brief(await sees({ ...w, plan: again }))]);
        want(`free ${free} unpaid: files the refunded plan gave too`, [await opens(w, w.files['Meal guide']), await opens(w, w.files['Squat video'])], [200, 200]);
        await settle(sub);
        const p = await sees({ ...w, plan: again });
        want(`free ${free} paid again`, [p.workouts['Base day'], p.meal_today, p.files['Meal guide'], (await home(w)).kind], [8, 'Lean days', 200, 'refund']);
      }
    });

    soft('L3 the refund fails after all, and the coach starts the plan again; the drop to come', async () => {
      for (const free of [false, true]) {
        const w = await world({ free });
        jest.setSystemTime(on(0));
        const before = brief(await sees(w));
        const next = await late(w, 5);
        await refund(w.plan);
        await tell('charge.refund.updated', '', { id: `re_${w.plan}`, charge: `ch_${w.plan}`, status: 'failed' });
        note(`free ${free} failed refund`, [await state(w.plan), brief(await sees(w))]);
        want(`free ${free} files after the failed refund`, await opens(w, w.files['Meal guide']), 200);
        jest.setSystemTime(on(2));
        note(`free ${free} restart`, await restart(w));
        want(`free ${free} all is open again`, brief(await sees(w)), before);
        want(`free ${free} exercise video`, (await sees(w)).exercise_video, 'plays');
        jest.setSystemTime(on(6));
        await app.get(DripDispatcherCron).runOnce(new Date());
        note(`free ${free} the drop to come after the restart`, [await dropOf(next.id), await answer(w, next.asset_id), await state(w.plan)]);
      }
    });

    soft('L4 restarted, and a later renewal fails: with a message, and without one', async () => {
      for (const [name, message] of [['with a message', 'Your card was declined.'], ['without one', undefined]] as const) {
        for (const free of [true, false]) {
          const w = await world({ free });
          jest.setSystemTime(on(0));
          const before = brief(await sees(w));
          await refund(w.plan);
          jest.setSystemTime(on(2));
          await restart(w);
          want(`${name} free ${free} restarted`, brief(await sees(w)), before);
          jest.setSystemTime(on(7));
          subs.set(w.sub, 'past_due');
          await tell('invoice.payment_failed', w.sub, {
            ...{ ...invoice(w.sub), id: `in_${w.sub}`, attempt_count: 1, status: 'open' },
            ...(message && { last_payment_error: { message, code: 'card_declined' } }),
          });
          const at = await home(w);
          note(`${name} free ${free} day 0`, [await state(w.plan), at.state, at.kind, at.reason, at.access_ended, at.update_card_url]);
          want(`${name} free ${free} the day the payment fails all is open`, brief(await sees(w)), before);
          jest.setSystemTime(on(10));
          await app.get(DunningV2Service).runSweep(new Date());
          want(`${name} free ${free} three days later`, brief(await sees(w)), before);
          await settle(w.sub);
          const then = await home(w);
          note(`${name} free ${free} paid`, [await state(w.plan), then.state, then.kind]);
          want(`${name} free ${free} paid: all is open`, brief(await sees(w)), before);
        }
      }
    });

    soft('L5 one plan refunded and one unpaid, through the days, and paid', async () => {
      const w = await world({ free: false });
      const run = await file(w.sam, 'pdf', 'Run sheet');
      const [day] = training(w.sam, 'Run day', w.exercise, [[0, 0]]);
      const { id: jog } = await prisma.workoutPlan.create({ data: { ...day, week_index: null, day_index: null } });
      const sub = `sub_${randomUUID()}`;
      await more(w, 'Running club', [['pdf', run, 'Run sheet'], ['workout_plan', jog, 'Run day']], sub);
      jest.setSystemTime(on(0));
      await refund(w.plan);
      await fail(sub);
      const look = async () => {
        const s = await sees(w);
        return { run: await opens(w, run), guide: await opens(w, w.files['Meal guide']), days: s.workouts, meal: s.meal_today, home: [(await home(w)).state, (await home(w)).kind, (await home(w)).plan_name, (await home(w)).plan_closed] };
      };
      await until(3);
      const d3 = await look();
      want('day 3', [d3.run, d3.guide, d3.days, d3.meal], [200, 200, { 'done Base one': 1, 'Run day': 1 }, 'none']);
      note('day 3', d3.home);
      await until(10);
      const d10 = await look();
      want('day 10', [d10.run, d10.guide], [403, 200]);
      note('day 10', d10);
      await settle(sub);
      const paid = await look();
      want('paid', [paid.run, paid.guide, paid.days, paid.meal], [200, 200, { 'done Base one': 1, 'Run day': 1 }, 'none']);
      note('paid', paid.home);
    });

    soft('L6 refunded and disputed, in both orders, open and lost; and paid once', async () => {
      for (const order of ['refund first', 'dispute first']) {
        const w = await world({ free: false });
        jest.setSystemTime(on(0));
        await prisma.clientPurchase.update({ where: { id: w.plan }, data: { stripe_payment_intent_id: `pi_${w.plan}` } });
        const steps = [() => refund(w.plan), () => disputeEvent(w.plan, 'charge.dispute.created', 'needs_response')];
        if (order === 'dispute first') steps.reverse();
        for (const step of steps) {
          await step();
          note(`${order}`, [await state(w.plan), await opens(w, w.files['Meal guide']), (await home(w)).kind]);
        }
        want(`${order}: both, the file`, await opens(w, w.files['Meal guide']), 200);
        await disputeEvent(w.plan, 'charge.dispute.closed', 'lost');
        note(`${order}: lost`, [await state(w.plan), await opens(w, w.files['Meal guide']), (await home(w)).kind]);
      }
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await dispute(w.plan);
      want('a dispute alone', await opens(w, w.files['Meal guide']), 403);
    });

    soft('L7 the money back in two parts, a plan that had ended, late events of the payment service', async () => {
      const w = await world();
      jest.setSystemTime(on(0));
      await refund(w.plan, 1900, '_a');
      want('one part', brief(await sees(w)), brief(OPEN as never));
      await refund(w.plan, 3000, '_b', 4900);
      note('both parts', await state(w.plan));
      want('both parts', brief(await sees(w)), brief(REFUNDED as never));
      subs.set(w.sub, 'active');
      await tell('customer.subscription.updated', w.sub, { id: w.sub, status: 'active', current_period_end: T0 / 1000 + 40 * 86_400 });
      note('the subscription is told of as active', await state(w.plan));
      want('and nothing changes', brief(await sees(w)), brief(REFUNDED as never));
      await settle(w.sub);
      note('an older payment is told of again', await state(w.plan));
      want('and nothing changes either', brief(await sees(w)), brief(REFUNDED as never));
      note('the coach ends it', [await coachEnds(w), await state(w.plan)]);
      want('ended after all that', brief(await sees(w)), brief(REFUNDED as never));

      const v = await world({ free: false });
      jest.setSystemTime(on(3));
      await ends(v.sub);
      want('ended in the ordinary way', [(await sees(v)).workouts['Base day'], await opens(v, v.files['Meal guide'])], [8, 200]);
      await refund(v.plan);
      note('refunded after its end', await state(v.plan));
      const s = await sees(v);
      want('refunded after its end', [s.workouts, s.meal_today, s.files], [{ 'done Base one': 1 }, 'none', { 'Meal guide': 200, 'Squat video': 200 }]);
    });

    soft('L8 what the coach sends to all buyers after the refund does not reach the refunded one', async () => {
      const w = await world({ free: false });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
      const extra = await file(w.sam, 'pdf', 'New sheet');
      const content = await app.get(PackageContentsService).attach(w.sam, w.sam, package_id, {
        ...{ asset_type: 'pdf', asset_id: extra, display_title: 'New sheet', cadence_kind: 'immediate', cadence_payload: {} },
      } as never) as { id: string };
      const push = async () =>
        app.get(PackagePushService).pushContentToExistingBuyers(w.sam, package_id, content.id, {
          ...{ audience: 'all' as const, mode: 'push_existing' as const, notify: false, fireAt: new Date() },
        });
      note('sent', await push().catch((e: Error) => e.message));
      await app.get(DripDispatcherCron).runOnce(new Date(Date.now() + 1000));
      const rowsOf = () => prisma.scheduledDrop.findMany({ where: { content_id: content.id }, select: { status: true, failure_reason: true, materialised_ref: true } });
      note('its drop', await rowsOf());
      want('it stays closed', await opens(w, extra), 403);
      note('the coach ends it', [await coachEnds(w), await state(w.plan)]);
      const second = await file(w.sam, 'pdf', 'Second sheet');
      const c2 = await app.get(PackageContentsService).attach(w.sam, w.sam, package_id, {
        ...{ asset_type: 'pdf', asset_id: second, display_title: 'Second sheet', cadence_kind: 'immediate', cadence_payload: {} },
      } as never) as { id: string };
      note('sent after the end', await app.get(PackagePushService).pushContentToExistingBuyers(w.sam, package_id, c2.id, {
        ...{ audience: 'all' as const, mode: 'push_existing' as const, notify: false, fireAt: new Date() },
      }).catch((e: Error) => e.message));
      await app.get(DripDispatcherCron).runOnce(new Date(Date.now() + 1000));
      note('after the end', [await answer(w, second), await opens(w, w.files['Meal guide'])]);
    });

    soft('L9 the question under row security: the server role is answered, a signed-in role is not', async () => {
      const w = await world();
      jest.setSystemTime(on(0));
      await refund(w.plan);
      const { closedPieces, refundKeepsFile } = await import('../../src/checkout/dunning-v2/unpaid-plan-pieces');
      const as = (role: string, id: string) =>
        prisma.$transaction(async (tx) => {
          await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
          await tx.$executeRawUnsafe(`SELECT set_config('app.current_user_id', '${w.riley}', true)`);
          return refundKeepsFile(tx, w.riley, id);
        }).catch((e: Error) => (/permission denied/.test(e.message) ? 'refused' : e.message.slice(-160)));
      note('rows of the two tables', await prisma.$queryRawUnsafe(
        `SELECT relname, relrowsecurity, relforcerowsecurity FROM pg_class WHERE relname IN ('ClientAssetGrant','ScheduledDrop','ClientPurchase','DunningState') ORDER BY 1`));
      want('service_role', await as('service_role', w.files['Meal guide']), true);
      want('service_role, a file of the free package', await as('service_role', w.files['Welcome sheet']), false);
      const closedAs = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe('SET LOCAL ROLE service_role');
        return closedPieces(tx, w.riley);
      });
      const plain = await closedPieces(prisma, w.riley);
      note('closed', [plain.ids.length, plain.program_keys.length]);
      want('service_role closes the same', [[...closedAs.ids].sort(), closedAs.program_keys], [[...plain.ids].sort(), plain.program_keys]);
      for (const role of ['authenticated', 'anon']) {
        const got = await as(role, w.files['Meal guide']);
        want(`${role} is told nothing`, got === false || got === 'refused', true);
        note(role, got);
      }
    });

    soft('L10 another client, the coach and an unknown file: what each is told', async () => {
      const w = await world({ free: false });
      const v = await world({ free: false });
      jest.setSystemTime(on(0));
      await refund(w.plan);
      await refund(v.plan);
      const guide = w.files['Meal guide'];
      note('own', await answer(w, guide));
      const said = [await answer(v, guide), await answer(w, randomUUID()), await answer(w, w.files['Welcome sheet'])];
      note('said', said);
      want('the same to all', new Set(said).size, 1);
      const coach = await call(w.sam, 'GET', link(guide));
      note('coach', `${coach.status} ${coach.json?.error ?? coach.json?.code ?? ''}`);
      const upper = await call(w.riley, 'GET', link(guide.toUpperCase()));
      note('upper case', upper.status);
      want('with a question mark behind', (await call(w.riley, 'GET', `${link(guide)}?a=1`)).status, 200);
      for (const path of [`/v1/client/media/${guide}`, `${link(guide)}/`, `/v1//client/media/${guide}/signed-url`, `/v1/coach/media/${guide}/signed-url`, `/V1/client/media/${v.files['Meal guide']}/signed-url`])
        want(`not opened ${path.replace(/[0-9a-f-]{36}/g, 'id')}`, (await call(w.riley, 'GET', path)).status === 200, false);
      await prisma.coachMediaAsset.update({ where: { id: guide }, data: { archived_at: new Date() } });
      want('put away by the coach since', await opens(w, guide), 200);
    });

    soft('L11 beside a free package: a workout begun before the refund is finished after it, one never begun is not', async () => {
      const w = await world();
      const [begun, never] = [w.days('Base day')[2].id, w.days('Base day')[3].id];
      jest.setSystemTime(on(1));
      await refund(w.plan);
      const end = async (id: string, at: Date) =>
        (await call(w.riley, 'PATCH', `/assignments/${id}/complete`, { idempotency_key: randomUUID(), started_at: at.toISOString(), post_rpe: 7 })).status;
      want('begun the day before', await end(begun, on(0)), 200);
      note('begun after the refund', await end(never, new Date()));
      const s = await sees(w);
      note('sees', brief(s));
      want('the finished one stands', s.workouts['done Base day'] >= 1, true);
      const drops = await read(w.riley, `/v1/checkout/purchases/${w.plan}/drops`);
      for (const d of drops.drops) {
        const path = d.asset_type.startsWith('workout') ? `/assignments/${d.materialised_ref}` : ['pdf', 'video'].includes(d.asset_type) ? link(d.asset_id) : '/me/meal-plan/today';
        const got = await call(w.riley, 'GET', path);
        note(`the list names ${d.asset_type} ${d.display_title} ${d.status}`, `${got.status} ${got.text.slice(0, 160)}`);
      }
      const list = await read(w.riley, '/v1/checkout/purchases');
      note('purchases', JSON.stringify(list).slice(0, 900));
    });
  });
});
