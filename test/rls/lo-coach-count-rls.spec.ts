/** LO lens attack cases for COACH-COUNT-BE (made-up people). Throwaway: never merged. */
import { randomUUID } from 'crypto';
import { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import { CoachBriefService } from '../../src/coach/brief/coach-brief.service';
import { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CoachService } from '../../src/coach/coach.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { CoachConnectService } from '../../src/coach-connect/coach-connect.service';
import { BroadcastScopeService } from '../../src/broadcasts/broadcast-scope.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteLandingService } from '../../src/invite-landing/invite-landing.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SubCoachAnalyticsService } from '../../src/sub-coaches/sub-coach-analytics.service';
import { TeamService } from '../../src/team/team.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { ProgramLibraryService } from '../../src/workout-builder/program-library.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true')
  throw new Error('lo-coach-count-rls: no TEST_DATABASE_URL');
const DAY = 864e5;

(DB_URL ? describe : describe.skip)('LO lens: COACH-COUNT-BE', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const scope = new SubCoachScopeService(prisma);
  const ptm = new AdminPtmService(prisma, stub<never>({}), stub<never>({}), stub<never>({}));
  const center = new CommandCenterService(prisma, ptm, new CoachAlertsService(prisma), scope);
  const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
  const bare = <T extends object>(proto: T, deps: object = {}): T =>
    Object.assign(Object.create(proto) as T, { prisma, ...deps });
  const delivery = new ProgramDeliveryService(prisma);
  const registry = new AssignableAssetResolverRegistry([
    new WorkoutAssetResolver(stub<never>({}), new ResolverSubCoachScope(scope), delivery),
  ]);
  const push = new PackagePushService(prisma, new PackagesService(prisma, scope), registry);
  const cron = new DripDispatcherCron(prisma, registry);
  const library = new ProgramLibraryService(prisma, stub<never>({}), delivery, scope);
  const coach = bare(CoachService.prototype, { subCoachScope: scope, audit: quiet });
  const team = new TeamService(prisma, stub<never>(null), stub<never>(null));
  const messaging = bare(MessagingService.prototype, { subCoachScope: scope, safety: null });
  const connect = bare(CoachConnectService.prototype, {
    analytics: {
      getCoachEarnings: async () => ({
        as_seller: { posted_cents: 0, net_cents: 0 },
        as_head_coach: { posted_cents: 0 },
      }),
    },
  });

  const person = async (role: 'coach' | 'student', coach_id: string | null = null) => {
    const id = randomUUID();
    await prisma.user.create({
      data: { id, supabase_id: id, email: `${id}@example.test`, name: 'Own Name', role, coach_id },
    });
    return id;
  };
  const newPackage = async (coach_id: string) =>
    (await prisma.coachPackage.create({ data: { coach_id, name: 'Plan', amount_cents: 10000 } }))
      .id;
  const buy = async (
    client: string,
    package_id: string,
    coach_user_id: string,
    more: object = {},
  ) => {
    const id = randomUUID();
    await prisma.clientPurchase.create({
      data: {
        id,
        client_user_id: client,
        coach_user_id,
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
  const program = async (coach_id: string, weeks = 2) => {
    const master = await prisma.workoutProgram.create({
      data: { coach_id, owner_user_id: coach_id, name: 'Weeks', weeks, days_per_week: 1 },
    });
    for (let week_index = 0; week_index < weeks; week_index += 1) {
      await prisma.workoutPlan.create({
        data: {
          coach_id,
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
  const piece = async (package_id: string, asset_id: string) =>
    (
      await prisma.coachPackageContent.create({
        data: {
          package_id,
          asset_type: 'workout_program',
          asset_id,
          cadence_kind: 'immediate',
          cadence_payload: {},
        },
      })
    ).id;
  const byHand = (head: string, clientId: string, masterProgramId: string, startAt = new Date()) =>
    delivery.deliver({
      masterProgramId,
      tenantCoachId: head,
      actingUserId: head,
      authorKind: 'coach',
      clientId,
      startAt,
      deliveryKey: `hand:${randomUUID()}`,
      source: 'bulk_assign',
    });
  const copies = (client_id: string, cloned_from_id: string) =>
    prisma.workoutProgram.count({ where: { client_id, cloned_from_id } });
  const send = (head: string, pkg: string, content: string, fireAt = new Date()) =>
    push.pushContentToExistingBuyers(
      head,
      pkg,
      content,
      { audience: 'active', mode: 'push_existing', notify: false, fireAt },
      randomUUID(),
    );
  const preview = (head: string, pkg: string, content: string) =>
    push.previewPush(head, pkg, content, { audience: 'active', mode: 'push_existing' });
  afterAll(() => prisma.$disconnect());

  describe('twelve clients, two archived', () => {
    let head: string;
    let clients: string[];
    let pkg: string;
    beforeAll(async () => {
      head = await person('coach');
      clients = await Promise.all(Array.from({ length: 12 }, () => person('student', head)));
      pkg = await newPackage(head);
      for (const id of clients) {
        await buy(id, pkg, head);
        await prisma.coachMessage.create({
          data: { coach_id: head, client_id: id, sender_id: id, body: 'Hello' },
        });
      }
    });
    const numbers = async () => {
      const over = await center.getOverview(head, { home: true });
      await team.upsertProfile(head, { business_name: 'Twelve' });
      return {
        clients: (await coach.getClients(head)).length,
        roster: over.roster_size,
        unread: over.unread_messages,
        replies: over.home?.rings.replies.received,
        inbox: (await center.getInbox(head, { limit: 50 })).threads.length,
        money: (await connect.getMetrics(head)).active_clients,
        settings: (await team.getProfile(head)).clients_assigned,
        brief: (await bare(CoachBriefService.prototype).resolveClientScope(head, 'solo_coach'))
          .length,
        broadcast: (await new BroadcastScopeService(scope, prisma).resolve(head)).clientIds.length,
      };
    };
    const all = (n: number) => ({
      clients: n,
      roster: n,
      unread: n,
      replies: n,
      inbox: n,
      money: n,
      settings: n,
      brief: n,
      broadcast: n,
    });

    it('every page says 12, 10 after the archive, 12 after it is undone', async () => {
      expect(await numbers()).toEqual(all(12));
      for (const id of clients.slice(0, 2)) await coach.archiveClient(head, id);
      expect(await numbers()).toEqual(all(10));
      for (const id of clients.slice(0, 2)) await coach.unarchiveClient(head, id);
      expect(await numbers()).toEqual(all(12));
    });

    it('the Messages page counts the same unread as Home while two are archived', async () => {
      for (const id of clients.slice(0, 2)) await coach.archiveClient(head, id);
      try {
        const home = (await center.getOverview(head)).unread_messages;
        const page = await messaging.unreadCountForCoach(head);
        expect({ home, page: page.total }).toEqual({ home: 10, page: 10 });
      } finally {
        for (const id of clients.slice(0, 2)) await coach.unarchiveClient(head, id);
      }
    });

    it('the program goes to the nine who do not have it; nobody has a day twice', async () => {
      const master = await program(head);
      const content = await piece(pkg, master);
      for (const id of clients.slice(0, 3)) await byHand(head, id, master);
      for (const id of clients.slice(2, 4)) await coach.archiveClient(head, id);
      try {
        const before = await preview(head, pkg, content);
        const sent = await send(head, pkg, content);
        expect(before.count).toBe(sent.scheduled);
        expect(before.already_on_program).toBe(sent.already_on_program);
        await cron.runOnce();
        expect(await Promise.all(clients.map((c) => copies(c, master)))).toEqual(
          clients.map(() => 1),
        );
        // How many it was, with one client who has it and one who has not in the archive.
        expect(before).toEqual({ count: 9, already_delivered: 0, already_on_program: 3 });
        const row = (await library.listPrograms(head, {})).items.find((p) => p.id === master);
        expect({ program_card: row?.assigned_count }).toEqual({ program_card: 10 });
      } finally {
        for (const id of clients.slice(2, 4)) await coach.unarchiveClient(head, id);
      }
    });
  });

  describe('the count before the press and a later date', () => {
    it('says as many as will get it, with the program due from another package in between', async () => {
      const head = await person('coach');
      const [a, b] = [await person('student', head), await person('student', head)];
      const master = await program(head);
      const [one, two] = [await newPackage(head), await newPackage(head)];
      const [first, second] = [await piece(one, master), await piece(two, master)];
      for (const id of [a, b]) await buy(id, one, head);
      await buy(a, two, head);
      await send(head, two, second, new Date(Date.now() + 20 * DAY));
      const before = await preview(head, one, first);
      const sent = await send(head, one, first, new Date(Date.now() + 10 * DAY));
      expect({ before: before.count, sent: sent.scheduled }).toEqual({ before: 1, sent: 1 });
    });

    it('a locked plan whose drop is not delivered now holds its client back', async () => {
      const head = await person('coach');
      const a = await person('student', head);
      const master = await program(head);
      const [one, two] = [await newPackage(head), await newPackage(head)];
      const [first, second] = [await piece(one, master), await piece(two, master)];
      await buy(a, one, head);
      const locked = await buy(a, two, head);
      await prisma.dunningState.create({
        data: { purchase_id: locked, status: 'active', locked_out_at: new Date(Date.now() - DAY) },
      });
      await send(head, two, second);
      await cron.runOnce();
      expect(await copies(a, master)).toBe(0);
      expect((await preview(head, one, first)).count).toBe(1);
    });
  });

  describe('one assistant coach, one number', () => {
    it('the assistant coach page and the team list agree', async () => {
      const head = await person('coach');
      const sub = await person('coach', head);
      await prisma.teamSubCoachAssignment.create({
        data: { head_coach_id: head, sub_coach_id: sub },
      });
      for (let i = 0; i < 2; i += 1) {
        const id = await person('student', head);
        await prisma.subCoachAssignment.create({
          data: { head_coach_id: head, sub_coach_id: sub, client_id: id },
        });
      }
      const page = await new SubCoachAnalyticsService(prisma).bulkAssignedCounts([sub]);
      const list = (await team.listMembers(head))[0].assigned_clients;
      expect({ page: page.get(sub) ?? 0, list }).toEqual({ page: 2, list: 2 });
    });
  });

  describe('the business name on the invite page', () => {
    const codes = new InviteCodesService(
      prisma,
      stub<never>(quiet),
      stub<never>(quiet),
      stub<never>(quiet),
    );
    const named = async () => {
      const id = await person('coach');
      await codes.getOrCreateDefaultForCoach(id);
      await team.upsertProfile(id, { business_name: 'New Business Name' });
      return id;
    };
    const shown = async (code: string) => {
      const page = await codes.previewCode(code);
      return page.valid ? { coach: page.coach_name, business: page.business_name } : 'no page';
    };
    const right = { coach: 'Own Name', business: 'New Business Name' };

    it('pin: by the coach link', async () => {
      const id = await named();
      expect(await shown((await codes.getOrCreateDefaultForCoach(id)).invite_code)).toEqual(right);
    });
    it('by a code the coach makes on the Codes page', async () => {
      const id = await named();
      const { code } = await codes.createForCoach(id, {});
      expect(await shown(code)).toEqual(right);
    });
    it('by the coach link of yesterday, still open after a rotation', async () => {
      const id = await named();
      const { invite_code } = await codes.getOrCreateDefaultForCoach(id);
      await codes.rotateDefaultCode(id, 24 * 3600 * 1000, invite_code);
      expect(await shown(invite_code)).toEqual(right);
    });
    it('the page itself holds the name, for a made code', async () => {
      const id = await named();
      const { code } = await codes.createForCoach(id, {});
      const landing = new InviteLandingService(codes);
      const p = await landing.preview(code);
      if (!p.valid) throw new Error('no page');
      const html = landing.renderValid({
        code,
        coach_name: p.coach_name,
        business_name: p.business_name,
        accent_color: null,
        logo_url: null,
        deep_link_url: 'x',
        app_store_url: 'x',
        play_store_url: 'x',
        android_package: 'x',
        platform: 'ios',
        nonce: 'x',
      });
      expect(html).toContain('New Business Name');
    });
  });
});
