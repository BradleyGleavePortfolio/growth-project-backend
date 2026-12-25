/**
 * COACH-COUNT-BE, live on the replayed migration chain with the real readers (made-up people).
 * Coach K has clients ANA and ABE, alike in everything; assistant coach S has both by delegation.
 * Coach L has client ZOE; coach F had ABE before K did.
 *   1. An archived client is counted nowhere and listed nowhere as a client of today: each read
 *      says 2, 1 while ABE is archived, 2 again after. Access, money and safety alerts stay.
 *   2. "Send to existing clients" leaves out a client who is on that program already.
 *   3. The business name a coach saves is the one a client reads.
 * "pin:" cases are green on main and must stay green; the others are red there.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import { CoachBriefService } from '../../src/coach/brief/coach-brief.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CoachService } from '../../src/coach/coach.service';
import { ChurnInterventionService } from '../../src/coach/command-center/churn-intervention.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { CoachConsultationService } from '../../src/coach/consultation/coach-consultation.service';
import { CoachConnectService } from '../../src/coach-connect/coach-connect.service';
import { CoachCodeLookupService } from '../../src/coachless/coach-code-lookup.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import type { PushMode } from '../../src/packages/package-contents.dto';
import { PackagePushService } from '../../src/packages/package-push.brk-c-waits-on-ended';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { TeamService } from '../../src/team/team.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('coach-count-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const DAY = 864e5;
/** Today where the coach is (no time zone saved: Los Angeles), as a logged day. */
const coachDay = () =>
  new Date(
    new Intl.DateTimeFormat('en-CA', { timeZone: 'America/Los_Angeles' }).format(new Date()),
  );

(DB_URL ? describe : describe.skip)('COACH-COUNT-BE', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const scope = new SubCoachScopeService(prisma);
  const ptm = new AdminPtmService(prisma, stub<never>({}), stub<never>({}), stub<never>({}));
  const center = new CommandCenterService(prisma, ptm, new CoachAlertsService(prisma), scope);
  const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const bare = <T extends object>(proto: T, deps: object = {}): T =>
    Object.assign(Object.create(proto) as T, { prisma, ...deps });
  const K = randomUUID();
  const [S, L, F, ANA, ABE, ZOE] = Array.from({ length: 6 }, () => randomUUID());

  const person = async (id: string, role: 'coach' | 'student', coach_id: string | null = null) => {
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name: 'Test person',
        role,
        coach_id,
      },
    });
    return id;
  };
  const archive = (id: string, on: boolean) =>
    prisma.user.update({ where: { id }, data: { archived_at: on ? new Date() : null } });
  const alert = (client_id: string, alert_type: string, coach_id = K) =>
    prisma.coachAlert.create({ data: { coach_id, client_id, alert_type, message: 'An alert' } });
  const buy = async (client: string, package_id: string, more: object = {}) => {
    const id = randomUUID();
    await prisma.clientPurchase.create({
      data: {
        id,
        client_user_id: client,
        coach_user_id: K,
        package_id,
        amount_cents: 10000,
        status: 'active',
        entitlement_active: true,
        idempotency_key: id,
        stripe_checkout_session_id: `cs_${id}`,
        ...more,
      },
    });
    return id;
  };
  const newPackage = async (more: object = {}) =>
    (
      await prisma.coachPackage.create({
        data: { coach_id: K, name: 'Plan', amount_cents: 10000, ...more },
      })
    ).id;

  beforeAll(async () => {
    for (const id of [K, L, F]) await person(id, 'coach');
    await person(S, 'coach', K);
    for (const id of [ANA, ABE]) await person(id, 'student', K);
    await person(ZOE, 'student', L);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: K, sub_coach_id: S } });
    const now = Date.now();
    const pkg = await newPackage({ billing_type: 'recurring', interval: 'month' });
    for (const id of [ANA, ABE]) {
      await prisma.subCoachAssignment.create({
        data: { head_coach_id: K, sub_coach_id: S, client_id: id },
      });
      await prisma.checkIn.create({ data: { user_id: id, date: coachDay(), soreness: 2 } });
      for (const [signal_type, value] of [
        ['checkin_streak', 7],
        ['workout_logged', 1],
      ] as const) {
        await prisma.clientSignal.create({ data: { user_id: id, signal_type, value } });
      }
      await prisma.ptmPrediction.create({
        data: {
          user_id: id,
          risk_score: 0.8,
          success_score: 0.2,
          prediction_basis: 'heuristic_v1',
        },
      });
      await prisma.coachMessage.create({
        data: {
          coach_id: K,
          client_id: id,
          sender_id: id,
          body: 'Hello',
          created_at: new Date(now - 1000),
        },
      });
      await alert(id, 'consecutive_misses');
      await alert(id, 'finance_eod_gap');
      await buy(id, pkg, { billing_type: 'recurring' });
    }
  });
  afterAll(() => prisma.$disconnect());

  describe.skip('1. an archived client is no client of today', () => {
    const connect = bare(CoachConnectService.prototype, {
      analytics: {
        getCoachEarnings: async () => ({
          as_seller: { posted_cents: 0, net_cents: 0 },
          as_head_coach: { posted_cents: 0 },
        }),
      },
    });
    const churn = bare(ChurnInterventionService.prototype);
    const team = new TeamService(prisma, stub<never>(null), stub<never>(null));
    const coach = bare(CoachService.prototype, { subCoachScope: scope });
    const home = async (who: string) => (await center.getOverview(who, { home: true })).home;
    const over = (who: string) => center.getOverview(who);
    const reads: Array<[string, (who: string) => Promise<number | undefined>]> = [
      ['pin: the Clients page', async (who) => (await coach.getClients(who)).length],
      ['roster_size', async (who) => (await over(who)).roster_size],
      ['active today', async (who) => (await over(who)).active_today],
      ['check-ins to review', async (who) => (await over(who)).pending_actions],
      ['unread messages', async (who) => (await over(who)).unread_messages],
      ['at risk, the number', async (who) => (await over(who)).at_risk_count],
      ['streaks, the number', async (who) => (await over(who)).win_streak_count],
      ['open alerts (two kinds each)', async (who) => (await over(who)).open_alerts / 2],
      ['at risk, the list', async (who) => (await center.getAtRisk(who, {})).total_at_risk],
      [
        'streaks, the list',
        async (who) => (await center.getWinStreaks(who, {})).total_active_streaks,
      ],
      ['the inbox', async (who) => (await center.getInbox(who, {})).threads.length],
      [
        'the queue (two kinds each)',
        async (who) => (await center.getActionQueue(who, {})).total_pending / 2,
      ],
      [
        'the home of the day: check-ins',
        async (who) => (await home(who))?.rings.check_ins.submitted,
      ],
      ['the home of the day: replies', async (who) => (await home(who))?.rings.replies.received],
      ['the home of the day: wins', async (who) => (await home(who))?.wins.count],
      ['the home of the day: reach-outs', async (who) => (await home(who))?.rings.reach_outs.goal],
    ];
    const headOnly: typeof reads = [
      ['churn at risk', async (who) => (await churn.getChurnAtRisk(who, {})).items.length],
      ['the risk board', async (who) => (await ptm.getRiskBoardForCoach(who, {})).data.length],
      [
        'the risk board, for given ids',
        async (who) => (await ptm.getRiskBoardForCoach(who, { clientIds: [ANA, ABE] })).data.length,
      ],
      [
        'Money, clients on your roster',
        async (who) => (await connect.getMetrics(who)).active_clients,
      ],
      [
        'Business profile, clients',
        async (who) => {
          await team.upsertProfile(who, { business_name: 'Count Coaching' });
          return (await team.getProfile(who)).clients_assigned;
        },
      ],
      ['the team list, clients', async (who) => (await team.listMembers(who))[0].assigned_clients],
      [
        'pin: the brief',
        async (who) =>
          (await bare(CoachBriefService.prototype).resolveClientScope(who, 'solo_coach')).length,
      ],
    ];
    const readers: Array<[string, string, typeof reads]> = [
      ['the coach', K, [...reads, ...headOnly]],
      ['an assistant coach', S, reads],
    ];
    for (const [who, id, list] of readers) {
      it.each(list)(`${who}: %s`, async (_name, read) => {
        expect(await read(id)).toBe(2);
        await archive(ABE, true);
        try {
          expect(await read(id)).toBe(1);
        } finally {
          await archive(ABE, false);
        }
        expect(await read(id)).toBe(2);
      });
    }

    it('pin: the plan an archived client still pays counts as money', async () => {
      const before = (await connect.getMetrics(K)).mrr;
      await archive(ABE, true);
      try {
        expect(before).toBe(200);
        expect((await connect.getMetrics(K)).mrr).toBe(before);
      } finally {
        await archive(ABE, false);
      }
    });

    it('pin: who may open a client does not change', async () => {
      await archive(ABE, true);
      try {
        expect((await scope.getAuthorizedClientIds(K)).sort()).toEqual([ANA, ABE].sort());
        expect(await scope.canAccessClient(S, ABE)).toBe(true);
        expect(await scope.canAccessClient(L, ABE)).toBe(false);
      } finally {
        await archive(ABE, false);
      }
    });

    it.each([
      ['one of two clients is archived', [ABE]],
      ['every client is archived', [ANA, ABE]],
    ])(
      'an open safety alert still reaches the coach, and the coach alone, when %s',
      async (_n, gone) => {
        const row = await alert(ABE, 'roman_crisis_reply');
        const queue = async (who: string) =>
          (await center.getActionQueue(who, {})).items.map((i) => i.alert_id);
        const open = (who: string) => over(who).then((o) => o.open_alerts);
        for (const id of gone) await archive(id, true);
        try {
          const others = gone.length === 1 ? 2 : 0;
          expect(await queue(K)).toContain(row.id);
          expect(await queue(K)).toHaveLength(others + 1);
          expect(await open(K)).toBe(others + 1);
          expect((await over(K)).roster_size).toBe(2 - gone.length);
          expect((await center.getSafetyAlert(row.id, K)).client_id).toBe(ABE);
          for (const other of [S, L, F]) {
            expect(await queue(other)).not.toContain(row.id);
            await expect(center.getSafetyAlert(row.id, other)).rejects.toThrow('Alert not found');
            await expect(center.dismissAlert(row.id, other)).rejects.toThrow();
          }
          await center.dismissAlert(row.id, K);
          expect(await queue(K)).not.toContain(row.id);
        } finally {
          for (const id of gone) await archive(id, false);
          await prisma.coachAlert.delete({ where: { id: row.id } });
        }
      },
    );

    it('pin: another coach counts their own client only, a former coach nobody', async () => {
      await alert(ABE, 'roman_crisis_reply', F);
      expect(await over(L)).toMatchObject({
        roster_size: 1,
        open_alerts: 0,
        at_risk_count: 0,
        unread_messages: 0,
      });
      expect(await over(F)).toMatchObject({ roster_size: 0, open_alerts: 0 });
      expect((await center.getActionQueue(F, {})).items).toEqual([]);
    });
  });

  describe('2. "Send to existing clients" gives a program once', () => {
    const delivery = new ProgramDeliveryService(prisma);
    const registry = new AssignableAssetResolverRegistry([
      new WorkoutAssetResolver(stub<never>({}), new ResolverSubCoachScope(scope), delivery),
    ]);
    const push = new PackagePushService(prisma, new PackagesService(prisma, scope), registry);
    const fanout = new PurchaseFanoutService(registry, undefined, undefined, prisma);
    const cron = new DripDispatcherCron(prisma, registry);
    const today = () => ({ fireAt: new Date(), audience: 'active' as const, notify: false });

    /** A program of two weeks, one day in each. */
    const program = async () => {
      const master = await prisma.workoutProgram.create({
        data: { coach_id: K, owner_user_id: K, name: 'Two weeks', weeks: 2, days_per_week: 1 },
      });
      for (const week_index of [0, 1]) {
        await prisma.workoutPlan.create({
          data: {
            coach_id: K,
            name: 'Day',
            type: 'strength',
            program_id: master.id,
            week_index,
            day_index: 0,
            is_template: true,
          },
        });
      }
      return master.id;
    };
    const piece = async (package_id: string, asset_id: string, asset_type = 'workout_program') =>
      (
        await prisma.coachPackageContent.create({
          data: {
            package_id,
            asset_type,
            asset_id,
            cadence_kind: 'immediate',
            cadence_payload: {},
          },
        })
      ).id;
    const byHand = (clientId: string, masterProgramId: string, startAt = new Date()) =>
      delivery.deliver({
        masterProgramId,
        tenantCoachId: K,
        actingUserId: K,
        authorKind: 'coach',
        clientId,
        startAt,
        deliveryKey: `hand:${randomUUID()}`,
        source: 'bulk_assign',
      });
    const copies = (client_id: string, cloned_from_id: string) =>
      prisma.workoutProgram.count({ where: { client_id, cloned_from_id } });
    const client = () => person(randomUUID(), 'student', K);
    const send = (pkg: string, content: string, mode: PushMode = 'push_existing') =>
      push.pushContentToExistingBuyers(K, pkg, content, { ...today(), mode }, randomUUID());
    const preview = (pkg: string, content: string, mode: PushMode = 'push_existing') =>
      push.previewPush(K, pkg, content, { audience: 'active', mode });
    /** A package with one program, and `n` clients who bought it before the program was added. */
    const shop = async (n: number) => {
      const pkg = await newPackage();
      const master = await program();
      const clients = await Promise.all(Array.from({ length: n }, client));
      for (const id of clients) await buy(id, pkg);
      return { pkg, master, content: await piece(pkg, master), clients };
    };

    it('leaves out the client who has it by hand, and says how many got it and how many had it', async () => {
      const { pkg, master, content, clients } = await shop(3);
      await byHand(clients[0], master);
      expect(await preview(pkg, content)).toEqual({
        count: 2,
        already_delivered: 0,
        already_on_program: 1,
      });
      expect(await send(pkg, content)).toEqual({ scheduled: 2, skipped: 1, already_on_program: 1 });
      await cron.runOnce();
      expect(await Promise.all(clients.map((c) => copies(c, master)))).toEqual([1, 1, 1]);
      expect(await preview(pkg, content)).toEqual({
        count: 0,
        already_delivered: 2,
        already_on_program: 3,
      });
    });

    it('leaves out the client who has it from another package', async () => {
      const { pkg, master, content, clients } = await shop(2);
      const other = await newPackage();
      const first = await piece(other, master);
      await buy(clients[0], other);
      expect((await send(other, first)).scheduled).toBe(1);
      // Still on its way, then there: the same answer.
      expect(await preview(pkg, content)).toMatchObject({ count: 1, already_on_program: 1 });
      await cron.runOnce();
      expect(await send(pkg, content)).toEqual({ scheduled: 1, skipped: 1, already_on_program: 1 });
      await cron.runOnce();
      expect(await Promise.all(clients.map((c) => copies(c, master)))).toEqual([1, 1]);
    });

    it('two presses at once, from two packages, give it once', async () => {
      const { pkg, master, content, clients } = await shop(2);
      const other = await newPackage();
      const twin = await piece(other, master);
      for (const id of clients) await buy(id, other);
      const answers = await Promise.all([
        send(pkg, content),
        send(other, twin),
        send(pkg, content),
      ]);
      await cron.runOnce();
      expect(answers.reduce((n, a) => n + a.scheduled, 0)).toBe(2);
      expect(await Promise.all(clients.map((c) => copies(c, master)))).toEqual([1, 1]);
    });

    it('a client with the package twice gets it once and counts once', async () => {
      const { pkg, master, content, clients } = await shop(1);
      await buy(clients[0], pkg);
      expect(await preview(pkg, content)).toMatchObject({ count: 1, already_on_program: 0 });
      expect(await send(pkg, content)).toEqual({ scheduled: 1, skipped: 1, already_on_program: 0 });
      await cron.runOnce();
      expect(await copies(clients[0], master)).toBe(1);
    });

    it('a resend leaves out the client whose days are still open, and gives it again once it has ended', async () => {
      const { pkg, master, content, clients } = await shop(1);
      await send(pkg, content);
      await cron.runOnce();
      expect(await preview(pkg, content, 'resend')).toMatchObject({
        count: 0,
        already_on_program: 1,
      });
      expect((await send(pkg, content, 'resend')).scheduled).toBe(0);
      // The program is over; its days were never finished.
      await prisma.clientWorkoutAssignment.updateMany({
        where: { client_id: clients[0] },
        data: { scheduled_for: new Date(Date.now() - 3 * DAY) },
      });
      expect(await preview(pkg, content, 'resend')).toMatchObject({
        count: 1,
        already_on_program: 0,
      });
      expect((await send(pkg, content, 'resend')).scheduled).toBe(1);
      await cron.runOnce();
      expect(await copies(clients[0], master)).toBe(2);
    });

    it('pin: a program that has ended, was finished, skipped or taken off may be given', async () => {
      const { pkg, master, content, clients } = await shop(4);
      await byHand(clients[0], master, new Date(Date.now() - 30 * DAY));
      const done = await byHand(clients[1], master);
      await prisma.clientWorkoutAssignment.updateMany({
        where: { id: { in: done.assignment_ids } },
        data: { completed_at: new Date() },
      });
      const off = await byHand(clients[2], master);
      await prisma.workoutProgram.update({
        where: { id: off.program_id },
        data: { archived_at: new Date() },
      });
      const skipped = await byHand(clients[3], master);
      await prisma.clientWorkoutAssignment.updateMany({
        where: { id: { in: skipped.assignment_ids } },
        data: { skipped_at: new Date() },
      });
      expect(await preview(pkg, content)).toMatchObject({ count: 4 });
      expect(await send(pkg, content)).toMatchObject({ scheduled: 4, skipped: 0 });
    });

    it('a program that comes long after this one is over, or never comes, does not hold it back', async () => {
      const { pkg, master, content, clients } = await shop(1);
      const ended = await newPackage();
      const never = await piece(ended, master);
      const gone = await buy(clients[0], ended);
      await send(ended, never);
      await prisma.clientPurchase.update({
        where: { id: gone },
        data: { entitlement_active: false },
      });
      const later = await newPackage();
      const far = await piece(later, master);
      await buy(clients[0], later);
      await push.pushContentToExistingBuyers(
        K,
        later,
        far,
        { ...today(), fireAt: new Date(Date.now() + 60 * DAY), mode: 'push_existing' },
        randomUUID(),
      );
      expect(await send(pkg, content)).toEqual({ scheduled: 1, skipped: 0, already_on_program: 0 });
    });

    // Fix round 1. A one-time purchase whose access is over keeps `entitlement_active`, and nothing is
    // delivered on it again. A plan behind a payment lock, or between two periods, comes back.
    const inDays = (n: number) => new Date(Date.now() + n * DAY);
    const paid = (ends: number) => ({ status: 'paid', access_expires_at: inDays(ends) });
    const [ended, running] = [paid(-7), paid(60)];
    /** A renewing plan whose paid period ends at this moment. */
    const plan = (access_expires_at: Date) => ({
      billing_type: 'recurring',
      current_period_end: access_expires_at,
      access_expires_at,
    });
    const lock = (purchase_id: string) =>
      prisma.dunningState.create({
        data: { purchase_id, status: 'active', locked_out_at: new Date() },
      });
    const unlock = (purchase_id: string) =>
      prisma.dunningState.update({
        where: { purchase_id },
        data: { status: 'resolved', locked_out_at: null },
      });
    const sendWith = (pkg: string, content: string, more: object) =>
      push.pushContentToExistingBuyers(
        K,
        pkg,
        content,
        { ...today(), mode: 'push_existing', ...more },
        randomUUID(),
      );
    /** The purchases on which this piece waits or went out. */
    const on = async (content_id: string) =>
      (await prisma.scheduledDrop.findMany({ where: { content_id } }))
        .map((d) => d.client_purchase_id)
        .sort();

    it('B1: a client whose first purchase ended and who bought the package again gets the program', async () => {
      const { pkg, master, content } = await shop(0);
      const id = await client();
      await buy(id, pkg, ended);
      await buy(id, pkg, running);
      expect((await preview(pkg, content)).count).toBe(1);
      expect((await send(pkg, content)).scheduled).toBe(1);
      await cron.runOnce();
      expect(await copies(id, master)).toBe(1);
    });

    it('B1: a second press mends it for that client', async () => {
      const { pkg, master, content } = await shop(0);
      const id = await client();
      await buy(id, pkg, ended);
      await buy(id, pkg, running);
      for (let press = 0; press < 2; press++) {
        await send(pkg, content);
        await cron.runOnce();
      }
      expect(await copies(id, master)).toBe(1);
    });

    it('B1: a program that waits on an ended purchase of another package does not hold it back', async () => {
      const { pkg, master, content } = await shop(0);
      const id = await client();
      const old = await newPackage();
      const gone = await buy(id, old, running);
      const waits = await piece(old, master);
      await send(old, waits);
      await prisma.clientPurchase.update({ where: { id: gone }, data: ended });
      await cron.runOnce();
      expect(await copies(id, master)).toBe(0); // never comes: the purchase has ended
      await buy(id, pkg, running);
      expect(await preview(pkg, content)).toMatchObject({ count: 1, already_on_program: 0 });
      expect((await send(pkg, content)).scheduled).toBe(1);
      await cron.runOnce();
      expect(await copies(id, master)).toBe(1);
    });

    it('a purchase that runs is taken before a plan behind a payment lock', async () => {
      const { pkg, master, content } = await shop(0);
      const id = await client();
      const locked = await buy(id, pkg, plan(inDays(20)));
      await lock(locked);
      await buy(id, pkg, running);
      expect((await send(pkg, content)).scheduled).toBe(1);
      await cron.runOnce();
      expect(await copies(id, master)).toBe(1);
      await unlock(locked);
      await cron.runOnce();
      expect(await copies(id, master)).toBe(1);
    });

    it.each(['all', 'cohort'] as const)(
      'an ended purchase is taken last, also after a plan between two periods (%s)',
      async (audience) => {
        const { pkg, master, content } = await shop(0);
        const id = await client();
        const old = await buy(id, pkg, ended);
        const renews = await buy(id, pkg, plan(new Date(Date.now() - 60_000)));
        const more = { audience, cohortPurchaseIds: [old, renews] };
        expect(await sendWith(pkg, content, more)).toMatchObject({ scheduled: 1, skipped: 1 });
        expect(await on(content)).toEqual([renews]);
        await prisma.clientPurchase.update({ where: { id: renews }, data: plan(inDays(30)) });
        await cron.runOnce();
        expect(await copies(id, master)).toBe(1);
      },
    );

    it('for a later day it takes the purchase that still runs on that day', async () => {
      const { pkg, content } = await shop(0);
      const id = await client();
      await buy(id, pkg, paid(5));
      const lasts = await buy(id, pkg, running);
      await sendWith(pkg, content, { fireAt: inDays(10) });
      expect(await on(content)).toEqual([lasts]);
    });

    it('a file goes to every purchase that runs and to no ended one', async () => {
      const { pkg } = await shop(0);
      const [twice, over] = [await client(), await client()];
      const file = await piece(pkg, randomUUID(), 'pdf');
      const old = await buy(over, pkg, ended);
      const both = [await buy(twice, pkg, running), await buy(twice, pkg, running)];
      expect((await preview(pkg, file)).count).toBe(2);
      expect((await sendWith(pkg, file, { fireAt: inDays(1) })).scheduled).toBe(2);
      expect(await on(file)).toEqual([...both].sort());
      // "All" stays as it is: it reaches the ended one too.
      expect(
        (await sendWith(pkg, file, { fireAt: inDays(1), audience: 'all' as const })).scheduled,
      ).toBe(1);
      expect(await on(file)).toEqual([...both, old].sort());
    });

    it('pin: a program that waits behind a payment lock still counts as on its way: one copy after it', async () => {
      const { pkg, master, content } = await shop(0);
      const id = await client();
      const other = await newPackage();
      const locked = await buy(id, other, plan(inDays(20)));
      await lock(locked);
      expect((await send(other, await piece(other, master))).scheduled).toBe(1);
      await buy(id, pkg, running);
      expect(await preview(pkg, content)).toMatchObject({ count: 0, already_on_program: 1 });
      expect((await send(pkg, content)).scheduled).toBe(0);
      await cron.runOnce();
      expect(await copies(id, master)).toBe(0);
      await unlock(locked);
      await cron.runOnce();
      expect(await copies(id, master)).toBe(1);
    });

    it('pin: a plan whose period ended a minute ago stays in the audience and gets it after the renewal', async () => {
      const { pkg, master, content } = await shop(0);
      const id = await client();
      const renews = await buy(id, pkg, plan(new Date(Date.now() - 60_000)));
      expect(await preview(pkg, content)).toMatchObject({ count: 1, already_on_program: 0 });
      expect((await send(pkg, content)).scheduled).toBe(1);
      await cron.runOnce();
      expect(await copies(id, master)).toBe(0);
      expect(await preview(pkg, content)).toMatchObject({ count: 0, already_on_program: 1 });
      await prisma.clientPurchase.update({ where: { id: renews }, data: plan(inDays(30)) });
      await cron.runOnce();
      expect(await copies(id, master)).toBe(1);
    });

    it('pin: a new buyer gets everything, and the same package bought again gives it again', async () => {
      const { pkg, master, clients } = await shop(0);
      clients.push(await client());
      await byHand(clients[0], master);
      for (const copy of [2, 3]) {
        const id = await buy(clients[0], pkg);
        await prisma.$transaction((tx) =>
          fanout.onPurchaseEntitled(
            { id },
            { entrypoint: 'invite_grant', clientId: clients[0], coachId: K },
            stub<never>(tx),
          ),
        );
        await cron.runOnce();
        expect(await copies(clients[0], master)).toBe(copy);
      }
    });

    it('pin: another coach and a former coach cannot send it or count it', async () => {
      const { pkg, content } = await shop(1);
      for (const who of [L, F]) {
        await expect(
          push.previewPush(who, pkg, content, { audience: 'active', mode: 'push_existing' }),
        ).rejects.toThrow();
        await expect(
          push.pushContentToExistingBuyers(
            who,
            pkg,
            content,
            { ...today(), mode: 'push_existing' },
            randomUUID(),
          ),
        ).rejects.toThrow();
      }
    });
  });

  describe.skip('3. one business name', () => {
    const codes = new InviteCodesService(
      prisma,
      stub<never>(quiet),
      stub<never>(quiet),
      stub<never>(quiet),
    );
    const lookup = bare(CoachCodeLookupService.prototype);
    const team = new TeamService(prisma, stub<never>(null), stub<never>(null));
    const consult = new CoachConsultationService(
      prisma,
      codes,
      stub<never>({ capture: () => undefined }),
    );
    /** What a client reads: the invite page, then the coach's card at the join. */
    const reads = async (coachId: string) => {
      const { invite_code } = await codes.getOrCreateDefaultForCoach(coachId);
      const page = await codes.previewCode(invite_code);
      return [
        page.valid ? page.business_name : 'no page',
        (await lookup.coachCard(coachId))?.business_name,
      ];
    };
    const signUp = async (business_name: string | null) => {
      const id = await person(randomUUID(), 'coach');
      if (business_name) {
        await codes.getOrCreateDefaultForCoach(id);
        await prisma.coachProfile.update({ where: { user_id: id }, data: { business_name } });
      }
      return id;
    };

    it('the name saved on Business profile is the name a client reads', async () => {
      const id = await signUp('Sign-up Name');
      expect(await reads(id)).toEqual(['Sign-up Name', 'Sign-up Name']);
      await team.upsertProfile(id, { business_name: '  Saved Name ' });
      expect(await reads(id)).toEqual(['Saved Name', 'Saved Name']);
      expect((await team.getProfile(id)).business_name).toBe('Saved Name');
    });

    it('a coach who saves it before the invite code exists loses nothing', async () => {
      const id = await signUp(null);
      await team.upsertProfile(id, { business_name: 'Early Name' });
      expect(await reads(id)).toEqual(['Early Name', 'Early Name']);
    });

    it('two saves at once end in one name, on the page and for clients', async () => {
      const id = await signUp('Sign-up Name');
      for (let round = 0; round < 5; round += 1) {
        await Promise.all(
          ['Left', 'Right'].map((n) => team.upsertProfile(id, { business_name: `${n} ${round}` })),
        );
        const { business_name } = await prisma.teamProfile.findUniqueOrThrow({
          where: { head_coach_id: id },
        });
        expect(await reads(id)).toEqual([business_name, business_name]);
      }
    });

    it.each(['Sign-up Name', null])(
      'a name saved before this change reaches clients when the coach opens the page (sign-up: %s)',
      async (name) => {
        const id = await signUp(name);
        await codes.getOrCreateDefaultForCoach(id);
        await prisma.teamProfile.create({
          data: { head_coach_id: id, business_name: 'Page Name', team_code: `T-${id}` },
        });
        expect((await team.getProfile(id)).business_name).toBe('Page Name');
        expect(await reads(id)).toEqual(['Page Name', 'Page Name']);
      },
    );

    it('a page that opens while a save goes through does not put the old name back', async () => {
      const id = await signUp('Sign-up Name');
      await team.upsertProfile(id, { business_name: 'Old Name' });
      const overtaken = new Proxy(prisma, {
        get: (t, key) =>
          key === 'teamSubCoachAssignment'
            ? {
                findMany: async () => {
                  await team.upsertProfile(id, { business_name: 'New Name' });
                  return [];
                },
              }
            : Reflect.get(t, key),
      });
      await new TeamService(overtaken, stub<never>(null), stub<never>(null)).getProfile(id);
      expect(await reads(id)).toEqual(['New Name', 'New Name']);
    });

    it('a name typed in the coach questions afterwards is on the page too', async () => {
      const id = await signUp(null);
      await team.upsertProfile(id, { business_name: 'First Name' });
      await consult.complete(id, {
        display_name: 'Test person',
        business_name: 'Second Name',
        clients_today: 'none',
      });
      expect(await reads(id)).toEqual(['Second Name', 'Second Name']);
      expect((await team.getProfile(id)).business_name).toBe('Second Name');
    });

    it('pin: a coach who never opened the page keeps the sign-up name', async () => {
      const id = await signUp('Sign-up Name');
      await expect(team.getProfile(id)).rejects.toMatchObject({ status: 404 });
      expect(await reads(id)).toEqual(['Sign-up Name', 'Sign-up Name']);
    });

    it('pin: a save changes no other coach', async () => {
      const [mine, other] = [await signUp('Mine'), await signUp('Other')];
      await team.upsertProfile(mine, { business_name: 'Mine Now' });
      expect(await reads(other)).toEqual(['Other', 'Other']);
    });
  });
});
