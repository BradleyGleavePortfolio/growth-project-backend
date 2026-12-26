jest.mock('../../src/checkout/dunning-v2/unpaid-plan-pieces', () => {
  const rule = jest.requireActual('../../src/checkout/dunning-v2/unpaid-plan-pieces');
  const flag = () => (globalThis as unknown as { __ls?: string }).__ls;
  const ask =
    (f: (...a: unknown[]) => Promise<unknown>, none: unknown) =>
    async (...a: unknown[]) => {
      if (flag() === 'fault') throw new Error('LS fault');
      return flag() === 'none' ? none : f(...a);
    };
  return {
    ...rule,
    closedUnpaidPlans: ask(rule.closedUnpaidPlans, []),
    closedPieces: ask(rule.closedPieces, rule.NOTHING_CLOSED),
    closedPiecesOf: ask(rule.closedPiecesOf, rule.NOTHING_CLOSED),
  };
});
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

  // ── LS cases ───────────────────────────────────────────────────────────
  const say = (what: string, x: unknown) =>
    void process.stdout.write(`LS| ${what} | ${typeof x === 'string' ? x : JSON.stringify(x)}\n`);
  const flags = globalThis as unknown as { __ls?: 'fault' | 'none' };
  const withFlag = async <T>(f: 'fault' | 'none', look: () => Promise<T>) => {
    flags.__ls = f;
    return look().finally(() => delete flags.__ls);
  };
  const packageOf = async (purchase: string) =>
    (await prisma.clientPurchase.findUniqueOrThrow({ where: { id: purchase } })).package_id;
  const short = async (w: World) => {
    const s = await sees(w);
    return { workouts: s.workouts, files: s.files, meal: s.meal_today, content: s.content };
  };

  it('L1: the same package bought again after the unpaid end is whole, and the old copy stays closed', async () => {
    const w = await world();
    await unpaid(w, 14);
    await ends(w.sub);
    expect(await sees(w)).toEqual(CLOSED);
    jest.setSystemTime(on(15));
    const again = await buy(w.sam, w.riley, await packageOf(w.plan), `sub_${randomUUID()}`);
    const s = await sees(w);
    say('L1 rebuy', s);
    expect(s.workouts).toEqual({ ...CLOSED.workouts, 'Base one': 1, 'Base day': 8, 'Arm day': 1 });
    expect(s.files).toEqual(OPEN.files);
    expect([s.meal_today, s.meal_old_shape, s.exercise_video]).toEqual(['Lean days', 'Lean days', 'plays']);
    expect((await read(w.riley, `/v1/checkout/purchases/${again}/drops`)).drops).toHaveLength(5);
  });

  it('L2: two unpaid plans with the same pieces: paying one opens what it holds, paying both opens all', async () => {
    const w = await world();
    const pieces: Piece[] = [
      ['pdf', w.files['Meal guide'], 'Meal guide'],
      ['workout_plan', w.arm, 'Arm day'],
      ['meal_plan', w.lean, 'Lean days'],
    ];
    const sub2 = `sub_${randomUUID()}`;
    await buy(w.sam, w.riley, await pack(w.sam, 'Running club', pieces), sub2);
    jest.setSystemTime(on(0));
    await fail(w.sub);
    await fail(sub2);
    await until(10);
    const both = await sees(w);
    say('L2 both unpaid', both);
    expect(both).toEqual(CLOSED);
    await settle(sub2);
    const one = await sees(w);
    say('L2 second paid', one);
    expect(one.workouts).toEqual({ ...CLOSED.workouts, 'Arm day': 1 });
    expect(one.files).toEqual({ 'Meal guide': 200, 'Squat video': 404, 'Welcome sheet': 200 });
    expect(one.meal_today).toBe('Lean days');
    say('L2 home after one paid', await home(w));
    await settle(w.sub);
    const all = await sees(w);
    expect(all.workouts).toEqual({ ...OPEN.workouts, 'Arm day': 2 });
    expect([all.files, all.meal_today]).toEqual([OPEN.files, 'Lean days']);
  });

  it('L3: money states after the lock: a dispute, a full refund, a hold of the coach account; and the end after them', async () => {
    for (const [name, act] of [
      ['dispute', (w: World) =>
        app.get(DunningV2Service).handleLateReversal({
          ...{ purchaseId: w.plan, reversedChargeAt: new Date() },
          ...{ disputeId: `dp_${w.plan}`, chargeId: `ch_${w.plan}` },
        })],
      ['full refund', (w: World) => app.get(DunningV2Service).pauseAfterFullRefund(w.plan)],
      ['coach account cannot take payments, retry fails', async (w: World) => {
        await prisma.connectAccount.delete({ where: { coach_user_id: w.sam } });
        await fail(w.sub, 2);
      }],
    ] as Array<[string, (w: World) => Promise<unknown>]>) {
      const w = await world();
      await unpaid(w, 11);
      expect((await sees(w)).workouts).toEqual(CLOSED.workouts);
      await act(w);
      const row = await prisma.dunningState.findFirstOrThrow({ where: { purchase_id: w.plan } });
      say(`L3 ${name}: row`, { status: row.status, locked: !!row.locked_out_at, why: row.last_failure_reason });
      say(`L3 ${name}: sees`, await short(w));
      jest.setSystemTime(on(13));
      await ends(w.sub);
      say(`L3 ${name}: sees after the end`, await short(w));
    }
  });

  it('L4: a payment lands while the app reads: never an error, and open from the first read after it', async () => {
    const w = await world();
    await unpaid(w, 11);
    let done = false;
    const codes: Record<string, number> = {};
    const loop = async (path: string) => {
      while (!done) {
        const r = await call(w.riley, 'GET', path);
        const n = path.endsWith('me?limit=100') ? `${r.status}/${r.json?.items?.length}` : `${r.status}`;
        codes[`${path.split('/')[1]} ${n}`] = (codes[`${path.split('/')[1]} ${n}`] ?? 0) + 1;
      }
    };
    const loops = [loop('/assignments/me?limit=100'), loop(`/v1/client/media/${w.files['Meal guide']}/signed-url`), loop('/me/meal-plan/today')];
    await settle(w.sub);
    const first = await sees(w);
    done = true;
    await Promise.all(loops);
    say('L4 answers while the payment lands', codes);
    expect(first).toEqual(OPEN);
    expect(Object.keys(codes).filter((c) => / 5\d\d/.test(c))).toEqual([]);
  });

  it('L5: an id the client knows: move, skip, finish, food log, shopping list', async () => {
    const w = await world();
    const slot = await prisma.dailyMealPlanSlot.findFirstOrThrow({ where: { daily_meal_plan_id: w.lean } });
    const food = await prisma.foodItem.create({
      data: { name: 'Porridge', serving_description: '100 g', serving_size_grams: 100, calories: 1, protein_g: 1, carbs_g: 1, fat_g: 1 } as never,
    });
    await unpaid(w, 11);
    const [a, b, c] = w.days('Base day').filter((d) => d.scheduled_for > new Date());
    const patch = async (id: string, body: object) => {
      const r = await call(w.riley, 'PATCH', `/assignments/${id}`, body);
      return { status: r.status, keys: Object.keys(r.json ?? {}), named: /Base day|squat/i.test(r.text) };
    };
    say('L5 move', await patch(a.id, { scheduled_for: '2026-10-18' }));
    say('L5 skip', await patch(b.id, { skip: true }));
    say('L5 one after the move', (await call(w.riley, 'GET', `/assignments/${a.id}`)).status);
    const fin = await call(w.riley, 'PATCH', `/assignments/${c.id}/complete`, {
      ...{ idempotency_key: randomUUID(), started_at: new Date().toISOString(), post_rpe: 7 },
    });
    say('L5 finish of a day never opened', { status: fin.status, named: /Base day/.test(fin.text) });
    say('L5 one after the finish', (await call(w.riley, 'GET', `/assignments/${c.id}`)).status);
    const log = await call(w.riley, 'POST', '/log/food', {
      ...{ date: '2026-10-16', meal_type: 'lunch', food_item_id: food.id, plan_slot_id: slot.id },
    });
    say('L5 food log with a closed slot', { status: log.status, slot: log.json?.plan_slot_id === slot.id, named: /Lean|Oats plan/.test(log.text) });
    const list = await call(w.riley, 'POST', '/lists/grocery/bulk', {
      items: [{ name: 'Oats', source_plan_slot_id: slot.id }],
    });
    say('L5 shopping list with a closed slot', { status: list.status, text: list.text.slice(0, 300) });
  });

  it('L6: the coach gives the closed program by hand, and adds it to another package', async () => {
    const w = await world();
    await unpaid(w, 11);
    const master = await prisma.workoutProgram.findFirstOrThrow({
      where: { owner_user_id: w.sam, name: 'Strength base', is_template: true },
    });
    const give = async (more: object) => {
      const res = await fetch(`${base}/v1/coach/programs/${master.id}/assign`, {
        method: 'POST',
        headers: {
          ...{ 'content-type': 'application/json', authorization: `Bearer ${w.sam}` },
          'idempotency-key': randomUUID(),
        },
        body: JSON.stringify({ client_ids: [w.riley], start_date: '2026-10-19', ...more }),
      });
      return res.json();
    };
    say('L6 give once', await give({}));
    // The coach puts the same program into the free package and sends it to the people who have it.
    const freePkg = await packageOf(w.free as string);
    const c = await app.get(PackageContentsService).attach(w.sam, w.sam, freePkg, {
      ...{ asset_type: 'workout_program', asset_id: master.id, display_title: 'Strength base' },
      ...{ cadence_kind: 'immediate', cadence_payload: {} },
    } as never);
    const content = (c as { id: string }).id;
    say('L6 push preview into the free package', await app.get(PackagePushService).previewPush(w.sam, freePkg, content, { audience: 'all', mode: 'push_existing' } as never));
    const again = await give({ allow_repeat: true });
    say('L6 give again (a second run)', again);
    const s = await sees(w);
    say('L6 sees', s.workouts);
    expect(s.workouts['Base day']).toBe(8);
  });

  it('L7: the question itself fails: what each reader answers a client who owes nothing', async () => {
    const w = await world();
    jest.setSystemTime(on(11));
    const paths = {
      'my workouts': '/assignments/me?limit=100',
      'one workout': `/assignments/${w.one.arm}`,
      'a finished workout': `/assignments/${w.done}`,
      'meal plan today': '/me/meal-plan/today',
      'meal plan old shape': '/meal-plans',
      'file': `/v1/client/media/${w.files['Meal guide']}/signed-url`,
      'content list': `/v1/checkout/purchases/${w.plan}/drops`,
      'exercise video': `/exercise-catalog/${w.exercise}`,
      'home': '/v1/checkout/dunning',
      'copilot page': '/client/copilot',
    };
    for (const [name, path] of Object.entries(paths)) {
      const ok = await call(w.riley, 'GET', path);
      const bad = await withFlag('fault', () => call(w.riley, 'GET', path));
      say(`L7 ${name}`, `${ok.status} -> ${bad.status} ${bad.status === 200 ? JSON.stringify({ was: ok.json?.playbackUrl ?? null, now: bad.json?.playbackUrl ?? null }) : bad.text.slice(0, 120)}`);
    }
    const outcome = (p: () => Promise<unknown>) => p().then((x) => JSON.stringify(x)?.length ?? 0, (e: Error) => `throws ${e.message}`);
    const inner: Record<string, () => Promise<unknown>> = {
      'Roman context': () => app.get(RomanClientContextService).build({ id: w.riley, role: 'student' }),
      'Roman timeline': () => app.get(RomanTimelineReader).read(w.riley, { from: new Date(T0 - 5 * DAY), to: new Date(), now: new Date() }),
      'coach context': () => app.get(ClientContextService).build(w.riley),
      'workout context': () => app.get(WorkoutContextService).build({ coachId: w.sam, clientId: w.riley }),
      'assistant context': () => app.get(ClientAIContextService).buildFresh(w.riley),
      'copilot week': () => app.get(CopilotService).week(w.riley),
      'reminder': () => app.get(WorkoutReminderService).processClient(w.riley, null, 'morning', new Date()),
      'Roman adjust': () => app.get(RomanAdjustService).refreshForCoach(w.sam, new Date(), true),
      'meal plan in force': () => inForceToday(prisma, [{ id: 'x', client_id: w.riley }] as never),
    };
    for (const [name, ask] of Object.entries(inner))
      say(`L7 inner ${name}`, { fault: await withFlag('fault', () => outcome(ask)), fine: await outcome(ask) });
  });

  it('L8: what the question costs a client who owes nothing, with 2 purchases and with 41', async () => {
    const w = await world();
    jest.setSystemTime(on(11));
    const paths = ['/assignments/me', `/assignments/${w.one.arm}`, '/me/meal-plan/today', '/meal-plans', `/v1/client/media/${w.files['Meal guide']}/signed-url`, `/v1/checkout/purchases/${w.plan}/drops`, `/exercise-catalog/${w.exercise}`, '/v1/checkout/dunning'];
    const cost = async (n: string) => {
      for (const path of paths) {
        const count = async () => {
          asked.length = 0;
          await call(w.riley, 'GET', path);
          return asked.length;
        };
        await count();
        const [now, without] = [await count(), await withFlag('none', count)];
        say(`L8 ${n} ${path.replace(/[0-9a-f-]{36}/g, ':id')}`, { with: now, without });
      }
    };
    await cost('2 purchases');
    const package_id = await packageOf(w.plan);
    const more = Array.from({ length: 39 }, () => randomUUID());
    const other = Array.from({ length: 4000 }, () => ({ id: randomUUID(), u: randomUUID() }));
    await prisma.user.createMany({
      data: other.map(({ u }) => ({ id: u, supabase_id: u, email: `${u}@example.org`, name: 'Any', role: 'student' as const })),
    });
    const bought = (id: string, u: string) => ({
      ...{ id, client_user_id: u, coach_user_id: w.sam, package_id, amount_cents: 1, status: 'active' },
      ...{ stripe_checkout_session_id: id, idempotency_key: id },
    });
    await prisma.clientPurchase.createMany({
      data: [...more.map((id) => bought(id, w.riley)), ...other.map(({ id, u }) => bought(id, u))],
    });
    await prisma.dunningState.createMany({
      data: [
        ...more.map((id) => ({ purchase_id: id, status: 'resolved', entered_at: on(-30), resolved_at: on(-25) })),
        ...other.map(({ id }, i) => ({ purchase_id: id, status: i % 2 ? 'active' : 'abandoned', entered_at: on(0), locked_out_at: i % 4 ? on(10) : null })),
      ],
    });
    await prisma.$executeRawUnsafe('ANALYZE "ClientPurchase", "DunningState"');
    await cost('41 purchases');
    asked.length = 0;
    await call(w.riley, 'GET', '/assignments/me');
    const [q] = asked.filter((x) => x.query.includes('DunningState'));
    const plan = await prisma.$queryRawUnsafe<Array<{ 'QUERY PLAN': string }>>(`EXPLAIN (ANALYZE, BUFFERS) ${q.query}`, ...JSON.parse(q.params));
    for (const l of plan) say('L8 plan', l['QUERY PLAN']);
    expect(plan.map((l) => l['QUERY PLAN']).join('\n')).not.toMatch(/Seq Scan/);
  });

  it('L9: a client who moved to another coach: the new coach\'s plan is whole, the old one stays closed', async () => {
    const w = await world();
    await unpaid(w, 11);
    const max = await person('coach', 'Max');
    await prisma.coachProfile.create({ data: { user_id: max, invite_code: `up-${max}`, timezone: 'America/Los_Angeles' } });
    await prisma.connectAccount.create({ data: { coach_user_id: max, stripe_account_id: `acct_${max}`, ...ACCOUNT } });
    await prisma.user.update({ where: { id: w.riley }, data: { coach_id: max } });
    say('L9 moved, nothing bought yet', await short(w));
    const pieces: Piece[] = [
      ['workout_program', await program(max, 'Max base', 'Max day', w.exercise), 'Max base'],
      ['pdf', await file(max, 'pdf', 'Max sheet'), 'Max sheet'],
      ['meal_plan', await mealPlan(max, 'Max meals'), 'Max meals'],
    ];
    const bought = await buy(max, w.riley, await pack(max, 'Max plan', pieces), `sub_${randomUUID()}`);
    const s = await sees(w);
    say('L9 with the new plan', s);
    say('L9 home', await home(w));
    expect(s.workouts['Max day']).toBe(9);
    expect(s.workouts['Base day']).toBeUndefined();
    expect((await read(w.riley, `/v1/checkout/purchases/${bought}/drops`)).drops).toHaveLength(3);
    expect(JSON.stringify(await read(w.riley, '/me/meal-plan/today'))).toContain('Max meals');
  });

  it('L10: every GET route of the server, asked by the client on day 9 and on day 11: who still names the plan', async () => {
    const w = await world();
    await unpaid(w, 9);
    const mine = { client_id: w.riley };
    const meal = await prisma.dailyMealPlanAssignment.findFirstOrThrow({ where: mine });
    const copies = await prisma.workoutProgram.findMany({ where: { ...mine, delivery_key: { startsWith: `pkg:p=${w.plan}` } } });
    const planOf = await prisma.clientWorkoutAssignment.findUniqueOrThrow({ where: { id: w.one.base } });
    const grant = await prisma.clientAssetGrant.findFirstOrThrow({ where: { ...mine } });
    const ids = [w.one.arm, w.one.base, w.arm, w.lean, meal.id, planOf.workout_plan_id, copies[0].id, w.files['Meal guide'], w.files['Squat video'], grant.id, w.plan, w.exercise, w.riley, w.sam, '2026-10-16'];
    const inst = app.getHttpAdapter().getInstance() as { router: { stack: Array<{ route?: { path: string; methods: Record<string, boolean> } }> } };
    const routes = [...new Set(inst.router.stack.flatMap((l) => (l.route?.methods.get && typeof l.route.path === 'string' ? [l.route.path] : [])))];
    say('L10 routes', routes.length);
    const NAMES = ['Base day', 'Arm day', 'Lean days', 'Strength base', 'Meal guide', 'Squat video', 'Oats', 'files.example.org', 'video.example.org'];
    const crawl = async () => {
      const seen: Record<string, string> = {};
      const codes: Record<string, number> = {};
      const one = async (route: string) => {
        const params = (route.match(/:\w+/g) ?? []).length;
        if (params > 2 || /stream|sse|\*/.test(route)) return;
        const paths = params === 0 ? [route, `${route}?limit=50`] : ids.map((id) => route.replace(/:\w+/g, () => id));
        if (params === 2)
          for (const lead of [w.riley, w.plan, w.sam]) paths.push(...ids.map((id) => route.replace(/:\w+/, lead).replace(/:\w+/, id)));
        for (const u of paths) {
          const got = await fetch(`${base}${u}`, { headers: { authorization: `Bearer ${w.riley}` }, redirect: 'manual', signal: AbortSignal.timeout(4000) })
            .then(async (r) => ({ status: r.status, text: await r.text() }))
            .catch((e: Error) => ({ status: 0, text: e.name }));
          codes[got.status] = (codes[got.status] ?? 0) + 1;
          if (got.status === 0) say('L10 no answer', route);
          if (got.status === 0 || (got.status === 403 && /role|coach|owner|forbidden/i.test(got.text))) return;
          if (got.status !== 200) continue;
          const hit = NAMES.filter((n) => got.text.includes(n));
          const closedIds = [w.one.arm, w.one.base, meal.id].filter((id) => got.text.includes(id) && !u.includes(id));
          if (hit.length || closedIds.length)
            seen[route] = [...new Set([...(seen[route]?.split(', ') ?? []), ...hit, ...(closedIds.length ? ['an id'] : [])])].join(', ');
        }
      };
      const queue = [...routes];
      await Promise.all(Array.from({ length: 4 }, async () => { for (let r = queue.shift(); r; r = queue.shift()) await one(r); }));
      return { seen, codes };
    };
    const nine = await crawl();
    say('L10 codes day 9', nine.codes);
    await until(11);
    const eleven = await crawl();
    say('L10 codes day 11', eleven.codes);
    for (const r of [...new Set([...Object.keys(nine.seen), ...Object.keys(eleven.seen)])].sort())
      say(`L10 ${r}`, `day 9: ${nine.seen[r] ?? '-'} || day 11: ${eleven.seen[r] ?? '-'}`);
  });

  it('L11: the coach page and the wholly locked client: the content list, and a plan that waits a next period', async () => {
    const w = await world();
    await unpaid(w, 11);
    const notes = await prisma.notification.findMany({ where: { user_id: w.riley }, select: { kind: true, body: true, deep_link: true } });
    say('L11 rows of the bell', notes.map((n) => `${n.kind}: ${n.body} ${n.deep_link?.replace(/[0-9a-f-]{36}/g, ':id')}`));
    // The program ended by the client keeping the paid period, then the renewal can no longer fail: nothing closes.
    const v = await world();
    jest.setSystemTime(on(0));
    await ends(v.sub);
    await until(12);
    say('L11 an ordinary end without a failed payment', await short(v));
    expect((await sees(v)).workouts).toEqual(OPEN.workouts);
  });
});
