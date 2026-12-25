/** LO lens round 2: who gets a delivery, how many copies, and whose name the invite page shows. */
import { randomUUID } from 'crypto';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteLandingController } from '../../src/invite-landing/invite-landing.controller';
import { InviteLandingService } from '../../src/invite-landing/invite-landing.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
import { MediaAssetResolver } from '../../src/packages/asset-resolvers/media-asset.resolver';
import { ResolverSubCoachScope } from '../../src/packages/asset-resolvers/sub-coach-scope.helper';
import { WorkoutAssetResolver } from '../../src/packages/asset-resolvers/workout.resolver';
import { DripDispatcherCron } from '../../src/packages/drip-dispatcher.cron';
import { PackagePushService } from '../../src/packages/package-push.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { TeamService } from '../../src/team/team.service';
import { ProgramDeliveryService } from '../../src/workout-builder/program-delivery.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo1404r2: no TEST_DATABASE_URL');
const DAY = 864e5;
const inDays = (n: number) => new Date(Date.now() + n * DAY);

(DB_URL ? describe : describe.skip)('LO round 2 of 1404', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const before = process.env.FEATURE_DUNNING_V2;
  beforeAll(() => {
    process.env.FEATURE_DUNNING_V2 = 'true';
  });
  afterAll(async () => {
    if (before === undefined) delete process.env.FEATURE_DUNNING_V2;
    else process.env.FEATURE_DUNNING_V2 = before;
    await prisma.$disconnect();
  });
  const person = async (
    role: 'coach' | 'student',
    coach_id: string | null = null,
    more: object = {},
  ) => {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `${id}@example.test`,
        name: 'Own Name',
        role,
        coach_id,
        ...more,
      },
    });
    return id;
  };

  describe('the delivery', () => {
    const scope = new SubCoachScopeService(prisma);
    const acting = new ResolverSubCoachScope(scope);
    const delivery = new ProgramDeliveryService(prisma);
    const registry = new AssignableAssetResolverRegistry([
      new WorkoutAssetResolver(stub<never>({}), acting, delivery),
      new MediaAssetResolver(prisma, acting),
    ]);
    const push = new PackagePushService(prisma, new PackagesService(prisma, scope), registry);
    const cron = new DripDispatcherCron(prisma, registry);
    let K = '';
    beforeAll(async () => {
      K = await person('coach');
    });
    const newPackage = async () =>
      (await prisma.coachPackage.create({ data: { coach_id: K, name: 'Plan', amount_cents: 100 } }))
        .id;
    const program = async () => {
      const m = await prisma.workoutProgram.create({
        data: { coach_id: K, owner_user_id: K, name: 'Two weeks', weeks: 2, days_per_week: 1 },
      });
      for (const week_index of [0, 1]) {
        await prisma.workoutPlan.create({
          data: {
            coach_id: K,
            name: 'Day',
            type: 'strength',
            program_id: m.id,
            week_index,
            day_index: 0,
            is_template: true,
          },
        });
      }
      return m.id;
    };
    const pdf = async () =>
      (
        await prisma.coachMediaAsset.create({
          data: { coach_id: K, kind: 'pdf', title: 'A file', storage_key: 'k', provider: 'supabase' },
        })
      ).id;
    const piece = async (package_id: string, asset_type: string, asset_id: string) =>
      (
        await prisma.coachPackageContent.create({
          data: { package_id, asset_type, asset_id, cadence_kind: 'immediate', cadence_payload: {} },
        })
      ).id;
    const opts = (more: object = {}) => ({
      fireAt: new Date(),
      audience: 'active' as const,
      notify: false,
      mode: 'push_existing' as const,
      ...more,
    });
    const send = (pkg: string, content: string, more: object = {}) =>
      push.pushContentToExistingBuyers(K, pkg, content, opts(more), randomUUID());
    const preview = (pkg: string, content: string) =>
      push.previewPush(K, pkg, content, { audience: 'active', mode: 'push_existing' });
    const runAll = async () => {
      for (let i = 0; i < 4; i++) await cron.runOnce();
    };

    type State =
      | 'ended'
      | 'runs'
      | 'noEnd'
      | 'between'
      | 'grace'
      | 'locked'
      | 'lockedResync'
      | 'refunded'
      | 'canceled';
    const STATES: State[] = [
      'ended',
      'runs',
      'noEnd',
      'between',
      'grace',
      'locked',
      'lockedResync',
      'refunded',
      'canceled',
    ];
    const plan = (days: number) => ({
      billing_type: 'recurring',
      access_expires_at: inDays(days),
      current_period_end: inDays(days),
    });
    const DATA: Record<State, object> = {
      ended: { status: 'paid', access_expires_at: inDays(-7) },
      runs: { status: 'paid', access_expires_at: inDays(60) },
      noEnd: { status: 'paid', access_expires_at: null },
      between: { status: 'active', ...plan(-0.001) },
      grace: { status: 'past_due', ...plan(-1) },
      locked: { status: 'past_due', ...plan(-9), entitlement_active: false },
      lockedResync: { status: 'past_due', ...plan(-9) },
      refunded: { status: 'refunded', access_expires_at: inDays(60), entitlement_active: false },
      canceled: { status: 'canceled', ...plan(-3), entitlement_active: false },
    };
    const buy = async (client: string, package_id: string, state: State) => {
      const id = randomUUID();
      await prisma.clientPurchase.create({
        data: {
          id,
          client_user_id: client,
          coach_user_id: K,
          package_id,
          amount_cents: 100,
          entitlement_active: true,
          idempotency_key: id,
          stripe_checkout_session_id: `cs_${id}`,
          status: 'active',
          ...DATA[state],
        },
      });
      if (['grace', 'locked', 'lockedResync'].includes(state)) {
        await prisma.dunningState.create({
          data: {
            purchase_id: id,
            status: 'active',
            locked_out_at: state === 'grace' ? null : new Date(),
          },
        });
      }
      return id;
    };
    /** The client pays: the period moves on, the lock is gone. */
    const pays = async (purchase_id: string) => {
      await prisma.dunningState.updateMany({
        where: { purchase_id },
        data: { status: 'resolved', locked_out_at: null },
      });
      await prisma.clientPurchase.update({
        where: { id: purchase_id },
        data: { status: 'active', entitlement_active: true, ...plan(30) },
      });
    };
    const got = async (kind: string, client_id: string, asset: string) =>
      kind === 'pdf'
        ? prisma.clientAssetGrant.count({ where: { client_id, media_asset_id: asset } })
        : prisma.workoutProgram.count({ where: { client_id, cloned_from_id: asset } });

    it.each(['workout_program', 'pdf'])('the table of purchases: %s', async (kind) => {
      const pkg = await newPackage();
      const asset = kind === 'pdf' ? await pdf() : await program();
      const who = new Map<State, { client: string; purchase: string }>();
      for (const s of STATES) {
        const client = await person('student', K);
        who.set(s, { client, purchase: await buy(client, pkg, s) });
      }
      const old = await person('student', K, { archived_at: new Date() });
      await buy(old, pkg, 'runs');
      const content = await piece(pkg, kind, asset);
      const seen = await preview(pkg, content);
      const sent = await send(pkg, content);
      expect({ count: seen.count, scheduled: sent.scheduled }).toEqual({ count: 6, scheduled: 6 });
      const drops = async (s: State) =>
        prisma.scheduledDrop.count({ where: { client_purchase_id: who.get(s)?.purchase } });
      const table: Record<string, number[]> = {};
      await runAll();
      for (const s of STATES) {
        table[s] = [await drops(s), await got(kind, who.get(s)?.client ?? '', asset)];
      }
      expect(table).toEqual({
        ended: [0, 0],
        runs: [1, 1],
        noEnd: [1, 1],
        between: [1, 0],
        grace: [1, 1],
        locked: [0, 0],
        lockedResync: [1, 0],
        refunded: [0, 0],
        canceled: [0, 0],
      });
      expect(await got(kind, old, asset)).toBe(1);
      for (const s of ['between', 'locked', 'lockedResync'] as const) {
        await pays(who.get(s)?.purchase ?? '');
      }
      await runAll();
      for (const [s, n] of [
        ['between', 1],
        ['lockedResync', 1],
        ['locked', 0], // was not in the audience, so nothing waits
      ] as const) {
        expect([s, await got(kind, who.get(s)?.client ?? '', asset)]).toEqual([s, n]);
      }
      // The next press reaches the one who paid the lock off, and nobody else.
      expect((await preview(pkg, content)).count).toBe(1);
      expect((await send(pkg, content)).scheduled).toBe(1);
      await runAll();
      for (const s of ['runs', 'noEnd', 'between', 'grace', 'locked', 'lockedResync'] as const) {
        expect([s, await got(kind, who.get(s)?.client ?? '', asset)]).toEqual([s, 1]);
      }
    });

    it('any mix of purchases in two packages: count is sent, one copy, and nobody who runs is forgotten', async () => {
      let seed = 1404;
      const pick = <T>(xs: T[]): T => {
        seed = (seed * 1103515245 + 12345) % 2147483648;
        return xs[Math.floor((seed / 2147483648) * xs.length)];
      };
      const [X, Y] = [await newPackage(), await newPackage()];
      const master = await program();
      // The ordinary lock is a case of its own below.
      const mix = STATES.filter((s) => s !== 'locked');
      const people: Array<{ id: string; x: State[]; y: State[] }> = [];
      const all: string[] = [];
      for (let i = 0; i < 70; i++) {
        const id = await person('student', K);
        const some = () => Array.from({ length: pick([0, 1, 2, 3]) }, () => pick(mix));
        const p = { id, x: some(), y: some() };
        for (const s of p.x) all.push(await buy(id, X, s));
        for (const s of p.y) all.push(await buy(id, Y, s));
        people.push(p);
      }
      const [cx, cy] = [
        await piece(X, 'workout_program', master),
        await piece(Y, 'workout_program', master),
      ];
      const LIVE: State[] = ['runs', 'noEnd', 'grace'];
      const WAITS: State[] = ['between', 'lockedResync'];
      const inX = people.filter((p) => p.x.some((s) => [...LIVE, ...WAITS].includes(s)));
      const alsoY = people.filter(
        (p) => !inX.includes(p) && p.y.some((s) => [...LIVE, ...WAITS].includes(s)),
      );
      const a = await preview(X, cx);
      expect(a.count).toBe(inX.length);
      expect((await send(X, cx)).scheduled).toBe(a.count);
      const b = await preview(Y, cy);
      expect(b.count).toBe(alsoY.length);
      expect((await send(Y, cy)).scheduled).toBe(b.count);
      await runAll();
      const wrong: unknown[] = [];
      for (const p of people) {
        const n = await got('workout_program', p.id, master);
        const first = inX.includes(p) ? p.x : p.y;
        const due = first.some((s) => LIVE.includes(s)) ? 1 : 0;
        if (n !== due) wrong.push({ ...p, n, due });
      }
      expect(wrong).toEqual([]);
      // Everyone who waits pays now.
      const rows = await prisma.clientPurchase.findMany({
        where: { id: { in: all }, billing_type: 'recurring', status: { not: 'canceled' } },
      });
      for (const r of rows) await pays(r.id);
      await runAll();
      const counts = await Promise.all(
        [...inX, ...alsoY].map((p) => got('workout_program', p.id, master)),
      );
      expect(new Set(counts)).toEqual(new Set([1]));
      expect((await preview(X, cx)).count + (await preview(Y, cy)).count).toBe(0);
    }, 240_000);

    it('ORDINARY LOCK: a program that waits there, then the same from a second package, then paid', async () => {
      const [X, Y] = [await newPackage(), await newPackage()];
      const master = await program();
      const client = await person('student', K);
      const locks = await buy(client, X, 'grace');
      const cx = await piece(X, 'workout_program', master);
      await send(X, cx, { fireAt: inDays(1) });
      // Day 10: what DunningV2Service writes.
      await prisma.dunningState.update({
        where: { purchase_id: locks },
        data: { locked_out_at: new Date() },
      });
      await prisma.clientPurchase.update({
        where: { id: locks },
        data: { entitlement_active: false },
      });
      await prisma.scheduledDrop.updateMany({
        where: { client_purchase_id: locks },
        data: { fire_at: new Date() },
      });
      await buy(client, Y, 'runs');
      const cy = await piece(Y, 'workout_program', master);
      expect((await send(Y, cy)).scheduled).toBe(1);
      await runAll();
      expect(await got('workout_program', client, master)).toBe(1);
      await pays(locks);
      await runAll();
      expect(await got('workout_program', client, master)).toBe(1);
    });

    it('WAITS PAST ITS END: a drop dated after its purchase ends holds the client back', async () => {
      const [X, Y] = [await newPackage(), await newPackage()];
      const master = await program();
      const client = await person('student', K);
      const short = await buy(client, X, 'runs');
      await prisma.clientPurchase.update({
        where: { id: short },
        data: { access_expires_at: inDays(3) },
      });
      await send(X, await piece(X, 'workout_program', master), { fireAt: inDays(5) });
      await buy(client, Y, 'runs');
      const cy = await piece(Y, 'workout_program', master);
      expect(await preview(Y, cy)).toMatchObject({ count: 1, already_on_program: 0 });
    });
  });

  describe('the invite page', () => {
    const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
    const codes = new InviteCodesService(
      prisma,
      stub<never>(quiet),
      stub<never>({ send: async () => ({ status: 'sent' }) }),
      stub<never>(quiet),
    );
    const team = new TeamService(prisma, stub<never>(null), stub<never>(null));
    const page = new InviteLandingController(
      new InviteLandingService(codes),
      stub<never>({ guardInviteCodeLookup: async (_ip: string, f: () => unknown) => f() }),
    );
    const html = async (code: string) => {
      let body = '';
      const res = {
        setHeader: () => res,
        status: () => res,
        send: (s: string) => {
          body = s;
          return res;
        },
      };
      await page.joinHtml(code, stub<never>(res), 'iPhone', stub<never>({ headers: {}, ip: '1' }));
      return {
        biz: /<p class="biz">(.*?)<\/p>/.exec(body)?.[1] ?? null,
        ok: body.includes('state-valid'),
      };
    };
    const read = async (code: string) => {
      const p = await codes.previewCode(code);
      return p.valid ? [p.coach_id, p.business_name] : 'no page';
    };

    it('each code of each coach shows that coach, in the preview and on the page', async () => {
      const [A, B] = [await person('coach'), await person('coach')];
      for (const [id, name] of [
        [A, 'Ann & <b>Sons</b>'],
        [B, 'B Strength'],
      ] as const) {
        await team.upsertProfile(id, { business_name: name }); // no profile row before this
      }
      for (const [id, name, shown] of [
        [A, 'Ann & <b>Sons</b>', 'Ann &amp; &lt;b&gt;Sons&lt;/b&gt;'],
        [B, 'B Strength', 'B Strength'],
      ] as const) {
        const link = (await codes.getOrCreateDefaultForCoach(id)).invite_code;
        const made = (await codes.createForCoach(id, {})).code;
        const mail = (
          await codes.bulkInvite(id, [{ email: `${randomUUID()}@example.test`, name: 'New' }])
        ).created[0].code;
        const all = [link, made, mail];
        for (const c of all) expect([c, await read(c)]).toEqual([c, [id, name]]);
        await codes.rotateDefaultCode(id, DAY, link);
        const next = (await codes.getOrCreateDefaultForCoach(id)).invite_code;
        expect(next).not.toBe(link);
        for (const c of [...all, next, made.toLowerCase()]) {
          expect([c, await read(c)]).toEqual([c, [id, name]]);
        }
        for (const c of [...all, next]) expect(await html(c)).toEqual({ biz: shown, ok: true });
        // The name changes: every code follows. A link rotated away at once is no page.
        await team.upsertProfile(id, { business_name: 'Newer' });
        for (const c of [...all, next]) expect(await read(c)).toEqual([id, 'Newer']);
        await codes.rotateDefaultCode(id, 0, next);
        expect(await read(next)).toBe('no page');
        expect(await html(next)).toEqual({ biz: null, ok: false });
      }
    });

    it('a coach without a profile row: the page is there, without a business name', async () => {
      const C = await person('coach');
      const made = (await codes.createForCoach(C, {})).code;
      expect(await prisma.coachProfile.count({ where: { user_id: C } })).toBe(0);
      expect(await read(made)).toEqual([C, null]);
      expect(await html(made)).toEqual({ biz: null, ok: true });
    });
  });
});
