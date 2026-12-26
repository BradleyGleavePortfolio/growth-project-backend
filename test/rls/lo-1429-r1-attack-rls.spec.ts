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

(DB_URL ? describe : describe.skip)('LO attack', () => {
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
  const MIN = 60_000;
  const say = (label: string, value: unknown) =>
    process.stdout.write(`LO ${label} | ${JSON.stringify(value)}\n`);
  const sweepAt = async (at: number) => {
    jest.setSystemTime(at);
    await app.get(DunningV2Service).runSweep(new Date());
  };
  /** What Riley logged and trained, whole, as the app reads it. */
  const own = async (w: World) => {
    const done = await read(w.riley, `/assignments/${w.done}`);
    const food = await read(w.riley, '/log/daily?date=2026-10-14');
    const weight = await read(w.riley, '/weight/history');
    const checks = await call(w.riley, 'GET', '/check-ins');
    const { items } = await read(w.riley, '/assignments/me?limit=100');
    return {
      done,
      food: food.entries,
      weight,
      checks: [checks.status, checks.json],
      finished: items.filter((a: { completed_at: string | null }) => a.completed_at),
    };
  };
  const logFood = async (w: World) => {
    const item = await prisma.foodItem.create({
      data: {
        ...{ name: 'Oats', serving_description: 'one bowl', serving_size_grams: 100 },
        ...{ calories: 380, protein_g: 13, carbs_g: 60, fat_g: 7 },
      },
    });
    const slot = await prisma.dailyMealPlanSlot.findFirstOrThrow({
      where: { daily_meal_plan_id: w.lean },
    });
    const body = {
      ...{ date: '2026-10-14', meal_type: 'lunch', food_item_id: item.id },
      plan_slot_id: slot.id,
    };
    return send(w.riley, 'POST', '/log/food', body);
  };
  const cycle = (w: World) =>
    prisma.dunningState.findFirstOrThrow({ where: { purchase_id: w.plan } });

  it('A: the hour of day 10, one minute before and after', async () => {
    const w = await world();
    await unpaid(w, 9);
    const entered = (await cycle(w)).entered_at!.getTime();
    const lock = entered + 10 * DAY;
    await sweepAt(lock - MIN);
    const before = await sees(w);
    jest.setSystemTime(lock + MIN);
    const noSweep = await sees(w);
    const lateHome = await home(w);
    await sweepAt(lock + MIN);
    const after = await sees(w);
    say('A home between the hour and the sweep', [lateHome.state, lateHome.lock_waived, lateHome.plan_closed, lateHome.lockout_at]);
    say('A home after', await home(w));
    expect(before).toEqual(OPEN);
    expect(noSweep).toEqual(OPEN);
    expect(after).toEqual(CLOSED);
  });

  it.each([10, 25])('B: paid on day %i, everything back, every row as it was, own things never gone', async (day) => {
    const w = await world();
    const rowsBefore = await rows(w);
    await unpaid(w, 9);
    await logFood(w);
    const mine = await own(w);
    expect(mine.food).toHaveLength(1);
    await until(day);
    jest.setSystemTime(Date.now() + 5 * MIN);
    expect(await sees(w)).toEqual(CLOSED);
    expect(await own(w)).toEqual(mine);
    say(`B sam on day ${day}`, await call(w.sam, 'GET', `/v1/coach/clients/${w.riley}/payments`).then((r) => [r.status, JSON.stringify(r.json).slice(0, 900)]));
    await settle(w.sub);
    expect(await sees(w)).toEqual(OPEN);
    expect(await own(w)).toEqual(mine);
    expect(await rows(w)).toBe(rowsBefore);
    expect(await prisma.clientPurchase.findUnique({ where: { id: w.plan }, select: { entitlement_active: true } })).toEqual({ entitlement_active: true });
  });

  it('C: a second failure a month later: its own ten days, closed on its day 10, back once paid', async () => {
    const w = await world();
    await unpaid(w, 12);
    await settle(w.sub);
    expect(await sees(w)).toEqual(OPEN);
    subs.set(w.sub, 'past_due');
    jest.setSystemTime(on(30));
    await fail(w.sub);
    expect(await sees(w)).toEqual(OPEN);
    await until(39);
    expect(await sees(w)).toEqual(OPEN);
    expect((await home(w)).state).toBe('past_due');
    await until(41);
    expect(await sees(w)).toEqual(CLOSED);
    await settle(w.sub);
    expect(await sees(w)).toEqual(OPEN);
    // Paid, and ended by the client a day later: no failure is left, so nothing closes.
    jest.setSystemTime(on(43));
    await ends(w.sub);
    expect(await sees(w)).toEqual(OPEN);
  });

  it('D: the free package comes on day 15 to a wholly locked client', async () => {
    const w = await world({ free: false });
    await unpaid(w, 14);
    const locked = await home(w);
    const step = await program(w.sam, 'First weeks', 'First step', 'walk');
    jest.setSystemTime(on(15));
    const free = await buy(w.sam, w.riley, await pack(w.sam, FREE, [['workout_program', step, 'First weeks'], ['pdf', w.files['Welcome sheet'], 'Welcome sheet']]), null);
    const seen = await sees({ ...w, free } as World);
    say('D home', [locked.state, (await home(w)).state, await fields(w)]);
    say('D seen', seen);
    expect(locked.state).toBe('locked');
    expect(seen.workouts).toEqual({ 'done Base one': 1, 'First step': 9 });
    expect(seen.files).toEqual(CLOSED.files);
    expect(seen.meal_today).toBe('none');
    expect(await fields(w)).toEqual({ plan_closed: true, plan_name: PLAN, kept_plan_name: FREE });
    await settle(w.sub);
    expect((await sees({ ...w, free } as World)).workouts).toEqual(OPEN.workouts);
  });

  it('E: the plan ended unpaid on day 14 and the same plan is bought again on day 20', async () => {
    const w = await world();
    await unpaid(w, 14);
    await ends(w.sub);
    expect(await sees(w)).toEqual(CLOSED);
    jest.setSystemTime(on(20));
    const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
    const again = await buy(w.sam, w.riley, package_id, `sub_${randomUUID()}`);
    const seen = await sees(w);
    const news = await read(w.riley, `/v1/checkout/purchases/${again}/drops`);
    say('E seen', seen);
    say('E new content', news.drops.map((d: Record<string, unknown>) => [d.asset_type, d.status]));
    expect(seen.workouts).toEqual({ 'done Base one': 1, 'First step': 9, 'Base one': 1, 'Base day': 8, 'Arm day': 1 });
    expect(seen.files).toEqual(OPEN.files);
    expect([seen.meal_today, seen.meal_old_shape, seen.exercise_video]).toEqual(['Lean days', 'Lean days', 'plays']);
    expect(news.closed_unpaid).toBeUndefined();
  });

  it('F: the coach account stops working after the lock, then the card fails again', async () => {
    const w = await world();
    await unpaid(w, 11);
    expect(await sees(w)).toEqual(CLOSED);
    await prisma.connectAccount.delete({ where: { coach_user_id: w.sam } });
    await fail(w.sub, 4);
    const held = await cycle(w);
    say('F held', [held.last_failure_reason, held.locked_out_at, held.entered_at]);
    expect(await sees(w)).toEqual(OPEN);
    await until(25);
    expect(await sees(w)).toEqual(OPEN);
    // The account works again and the card still fails: a new ten days, then closed.
    await prisma.connectAccount.create({ data: { coach_user_id: w.sam, stripe_account_id: `acct_${w.sam}`, ...ACCOUNT } });
    jest.setSystemTime(on(26));
    await fail(w.sub, 5);
    await until(35);
    const day9 = await sees(w);
    await until(37);
    const closed = await sees(w);
    say('F after', [(await cycle(w)).last_failure_reason, day9.workouts, closed.workouts]);
    expect(day9).toEqual(OPEN);
    expect(closed).toEqual(CLOSED);
  });

  it('G: a full refund, and then a late decline of the open bill (look)', async () => {
    const w = await world();
    await unpaid(w, 3);
    await app.get(DunningV2Service).pauseAfterFullRefund(w.plan);
    const paused = [(await cycle(w)).last_failure_reason, (await sees(w)).workouts];
    await fail(w.sub, 3);
    const c = await cycle(w);
    say('G', { paused, reason: c.last_failure_reason, locked: c.locked_out_at, seen: (await sees(w)).workouts, home: await fields(w) });
  });

  it('H: the last bill is paid after the plan has ended (look)', async () => {
    const w = await world();
    await unpaid(w, 14);
    await ends(w.sub);
    jest.setSystemTime(on(16));
    await tell('invoice.paid', w.sub, { ...invoice(w.sub), amount_paid: 4900, status: 'paid' });
    const c = await cycle(w);
    const p = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
    say('H', { status: c.status, resolved: c.resolved_at, plan: [p.status, p.entitlement_active], seen: (await sees(w)).workouts, home: (await home(w)).state });
  });

  it('I: the four things found and not mended, and the finish of a closed day', async () => {
    const w = await world();
    await unpaid(w, 11);
    const to = (path: string, body: object) => call(w.riley, 'PATCH', path, body);
    const moved = await to(`/assignments/${w.one.base}`, { scheduled_for: '2026-10-20T00:00:00.000Z' });
    const skipped = await to(`/assignments/${w.one.arm}`, { skip: true });
    say('I move', [moved.status, moved.text.slice(0, 400)]);
    say('I skip', [skipped.status, skipped.text.slice(0, 400)]);
    const slot = await prisma.dailyMealPlanSlot.findFirstOrThrow({ where: { daily_meal_plan_id: w.lean } });
    const logged = await logFood(w);
    const list = await call(w.riley, 'POST', '/lists/grocery/bulk', { items: [{ name: 'Oats', source_plan_slot_id: slot.id }] });
    say('I food', Object.keys(logged));
    say('I list', [list.status, list.text.slice(0, 200)]);
    const master = await prisma.workoutProgram.findFirstOrThrow({ where: { coach_id: w.sam, name: 'Strength base', is_template: true } });
    const byHand = (extra: object) => app.get(ProgramLibraryService).bulkAssign(w.sam, master.id, { client_ids: [w.riley], start_date: '2026-10-19', ...extra } as never, randomUUID());
    say('I by hand', await byHand({}));
    say('I by hand again', await byHand({ allow_repeat: true }));
    say('I seen', (await sees(w)).workouts);
  });

  it('J: another package holds the program of the closed plan and Sam sends it to its buyers', async () => {
    const w = await world();
    await unpaid(w, 11);
    const master = await prisma.workoutProgram.findFirstOrThrow({ where: { coach_id: w.sam, name: 'Strength base', is_template: true } });
    const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.free! } });
    const content = await app.get(PackageContentsService).attach(w.sam, w.sam, package_id, {
      ...{ asset_type: 'workout_program', asset_id: master.id, display_title: 'Strength base', cadence_kind: 'immediate', cadence_payload: {} },
    });
    const push = (mode: 'push_existing' | 'resend') =>
      app.get(PackagePushService).pushContentToExistingBuyers(w.sam, package_id, (content as { id: string }).id, { audience: 'all', mode, notify: false, fireAt: new Date() } as never).catch((e: Error) => e.message);
    say('J send', await push('push_existing'));
    say('J resend', await push('resend'));
    await app.get(DripDispatcherCron).runOnce(new Date(Date.now() + 1000));
    say('J seen', (await sees(w)).workouts);
  });

  it('K: 1 and 40 purchases without a missing payment: one query more, by index', async () => {
    const w = await world();
    const count = async (path: string) => {
      asked.length = 0;
      await read(w.riley, path);
      return [...asked];
    };
    const paths = ['/assignments/me', `/assignments/${w.one.base}`, '/me/meal-plan/today', '/meal-plans', `/v1/client/media/${w.files['Meal guide']}/signed-url`, `/v1/checkout/purchases/${w.plan}/drops`, `/exercise-catalog/${w.exercise}`];
    const measure = async (label: string) => {
      for (const path of paths) {
        const [now, was] = [await count(path), await switchedOff(() => count(path))];
        const ds = now.filter((q) => q.query.includes('"DunningState"'));
        say(`K ${label} ${path.replace(/[0-9a-f-]{36}/, ':id')}`, { off: was.length, on: now.length, dunning: ds.length });
      }
    };
    await measure('2 purchases');
    const { package_id } = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: w.plan } });
    const many = Array.from({ length: 38 }, () => randomUUID());
    await prisma.clientPurchase.createMany({ data: many.map((id) => ({ ...{ id, client_user_id: w.riley, coach_user_id: w.sam, package_id, amount_cents: 1, status: 'canceled' }, ...{ stripe_checkout_session_id: id, idempotency_key: id } })) });
    await measure('40 purchases');
    asked.length = 0;
    await read(w.riley, '/assignments/me');
    const added = asked.find((q) => q.query.includes('"DunningState"') && q.query.includes('resolved_at'))!;
    await prisma.$executeRawUnsafe('ANALYZE "ClientPurchase", "DunningState"');
    await prisma.$executeRawUnsafe('SET enable_seqscan = off');
    const plan = await prisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(`EXPLAIN (ANALYZE, BUFFERS) ${added.query}`, ...JSON.parse(added.params));
    plan.forEach((l) => process.stdout.write(`LO K plan ${l['QUERY PLAN']}\n`));
    // Closed: how many queries does the same page ask then.
    await unpaid(w, 11);
    await measure('closed, 40 purchases');
  });

  it('L: two unpaid plans; and when the question itself fails', async () => {
    const w = await world();
    const running = await program(w.sam, 'Running', 'Run day', 'run');
    const sub2 = `sub_${randomUUID()}`;
    await buy(w.sam, w.riley, await pack(w.sam, 'Running club', [['workout_program', running, 'Running']]), sub2);
    await unpaid(w, 6);
    await fail(sub2);
    await until(11);
    const one = await sees(w);
    say('L day 11', [one.workouts, await fields(w)]);
    expect(one.workouts).toEqual({ ...CLOSED.workouts, 'Run day': 9 });
    await until(17);
    const both = await sees(w);
    say('L day 17', [both.workouts, await fields(w)]);
    expect(both.workouts).toEqual(CLOSED.workouts);
    await settle(sub2);
    expect((await sees(w)).workouts).toEqual({ ...CLOSED.workouts, 'Run day': 9 });
    // The question fails: every page of a client in good standing.
    const good = await world();
    const ask = jest.spyOn(prisma.dunningState, 'findMany').mockRejectedValue(new Error('no answer'));
    const codes: Record<string, unknown> = {};
    for (const path of ['/assignments/me', `/assignments/${good.one.base}`, '/me/meal-plan/today', '/meal-plans', `/v1/client/media/${good.files['Meal guide']}/signed-url`, `/v1/checkout/purchases/${good.plan}/drops`, `/exercise-catalog/${good.exercise}`, '/messages', '/v1/checkout/dunning']) {
      const res = await call(good.riley, 'GET', path);
      codes[path.replace(/[0-9a-f-]{36}/, ':id')] = [res.status, path.startsWith('/exercise') ? !!res.json?.playbackUrl : undefined];
    }
    ask.mockRestore();
    say('L fails', codes);
  });

});
