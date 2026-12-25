/**
 * COACH-COUNT-BE (#1404), LS lens round 2, live: every order of ended, running and waiting
 * purchases, two packages with one program, a payment lock that takes the access away, a program
 * dated after the end of its purchase, and the business name on every kind of invite.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteLandingService } from '../../src/invite-landing/invite-landing.service';
import { AssignableAssetResolverRegistry } from '../../src/packages/asset-resolvers/assignable-asset-resolver.registry';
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
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('btest-ls-1404-r2: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
const DAY = 864e5;
const inDays = (n: number) => new Date(Date.now() + n * DAY);
jest.setTimeout(240_000);

const KINDS = [
  'ended',
  'runs',
  'noEnd',
  'between',
  'relocked',
  'grace',
  'locked',
  'refunded',
  'canceled',
] as const;
type Kind = (typeof KINDS)[number];
const LIVE: readonly Kind[] = ['runs', 'noEnd', 'grace'];
const COMES_BACK: readonly Kind[] = ['between', 'relocked'];
const AUDIENCE: readonly Kind[] = [...LIVE, ...COMES_BACK];
const some = (has: readonly Kind[], of: readonly Kind[]) => has.some((k) => of.includes(k));

(DB_URL ? describe : describe.skip)('LS round 2', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } },
  });
  const scope = new SubCoachScopeService(prisma);
  const registry = new AssignableAssetResolverRegistry([
    new WorkoutAssetResolver(
      stub<never>({}),
      new ResolverSubCoachScope(scope),
      new ProgramDeliveryService(prisma),
    ),
  ]);
  const push = new PackagePushService(prisma, new PackagesService(prisma, scope), registry);
  const cron = new DripDispatcherCron(prisma, registry);
  const K = randomUUID();
  const flag = process.env.FEATURE_DUNNING_V2;

  const user = (id: string, role: 'coach' | 'student', coach_id: string | null, name: string) => ({
    id,
    supabase_id: id,
    email: `${id}@example.test`,
    name,
    role,
    coach_id,
  });
  beforeAll(async () => {
    process.env.FEATURE_DUNNING_V2 = 'true';
    await prisma.user.create({ data: user(K, 'coach', null, 'Coach K') });
  });
  afterAll(async () => {
    if (flag === undefined) delete process.env.FEATURE_DUNNING_V2;
    else process.env.FEATURE_DUNNING_V2 = flag;
    await prisma.$disconnect();
  });

  const purchaseOf = (kind: Kind): object => {
    const once = { billing_type: 'one_time', status: 'paid', entitlement_active: true };
    const plan = {
      billing_type: 'recurring',
      status: 'active',
      entitlement_active: true,
      current_period_end: inDays(20),
      access_expires_at: inDays(21),
    };
    const over = new Date(Date.now() - 60_000);
    return {
      ended: { ...once, access_expires_at: inDays(-7) },
      runs: { ...once, access_expires_at: inDays(60) },
      noEnd: once,
      between: { ...plan, current_period_end: over, access_expires_at: over },
      relocked: { ...plan, status: 'past_due' },
      grace: { ...plan, status: 'past_due', current_period_end: over, access_expires_at: over },
      locked: { ...plan, status: 'past_due', entitlement_active: false },
      refunded: { ...once, status: 'refunded', entitlement_active: false },
      canceled: { ...plan, status: 'canceled', entitlement_active: false, access_expires_at: over },
    }[kind];
  };
  /** Clients who hold these purchases, bought in this order. */
  const people = async (rows: Array<Array<{ pkg: string; kind: Kind }>>) => {
    const ids = rows.map(() => randomUUID());
    await prisma.user.createMany({ data: ids.map((id) => user(id, 'student', K, 'Client')) });
    const all = rows.flatMap((held, i) =>
      held.map(({ pkg, kind }, n) => {
        const id = randomUUID();
        return { id, kind, client: ids[i], pkg, n };
      }),
    );
    for (const p of [...all].sort((a, b) => a.n - b.n)) {
      await prisma.clientPurchase.create({
        data: {
          id: p.id,
          client_user_id: p.client,
          coach_user_id: K,
          package_id: p.pkg,
          amount_cents: 10000,
          idempotency_key: p.id,
          stripe_checkout_session_id: `cs_${p.id}`,
          ...purchaseOf(p.kind),
        } as never,
      });
    }
    const cycles = all.filter((p) => ['relocked', 'grace', 'locked'].includes(p.kind));
    await prisma.dunningState.createMany({
      data: cycles.map((p) => ({
        purchase_id: p.id,
        status: 'active',
        locked_out_at: p.kind === 'grace' ? null : new Date(),
      })),
    });
    return { ids, all };
  };
  /** What a payment does: the lock goes, the access and a new period come. */
  const everybodyPays = async (all: Array<{ id: string; kind: Kind }>) => {
    const ids = all
      .filter((p) => ['between', 'relocked', 'grace', 'locked'].includes(p.kind))
      .map((p) => p.id);
    await prisma.dunningState.updateMany({
      where: { purchase_id: { in: ids } },
      data: { status: 'resolved', locked_out_at: null },
    });
    await prisma.clientPurchase.updateMany({
      where: { id: { in: ids } },
      data: {
        status: 'active',
        entitlement_active: true,
        current_period_end: inDays(30),
        access_expires_at: inDays(31),
      },
    });
  };
  const newPackage = async () =>
    (await prisma.coachPackage.create({ data: { coach_id: K, name: 'Plan', amount_cents: 10000 } }))
      .id;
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
        data: { package_id, asset_type, asset_id, cadence_kind: 'immediate', cadence_payload: {} },
      })
    ).id;
  const count = async (pkg: string, content: string, mode: 'push_existing' | 'resend') =>
    push.previewPush(K, pkg, content, { audience: 'active', mode });
  const press = (
    pkg: string,
    content: string,
    fireAt = new Date(),
    mode: 'push_existing' | 'resend' = 'push_existing',
  ) =>
    push.pushContentToExistingBuyers(
      K,
      pkg,
      content,
      { fireAt, audience: 'active', notify: false, mode },
      randomUUID(),
    );
  /** The number before the press, and the press: the same for today. */
  const pressCounted = async (pkg: string, content: string) => {
    const before = await count(pkg, content, 'push_existing');
    const sent = await press(pkg, content);
    expect([sent.scheduled, sent.already_on_program]).toEqual([
      before.count,
      before.already_on_program,
    ]);
    return sent.scheduled;
  };
  const deliverAll = async () => {
    for (let tick = 0; tick < 40; tick++) if (!(await cron.runOnce()).claimed) return;
    throw new Error('the dispatcher did not come to an end');
  };
  const copies = async (ids: string[], cloned_from_id: string) => {
    const rows = await prisma.workoutProgram.groupBy({
      by: ['client_id'],
      where: { client_id: { in: ids }, cloned_from_id },
      _count: { _all: true },
    });
    const by = new Map(rows.map((r) => [r.client_id, r._count._all]));
    return ids.map((id) => by.get(id) ?? 0);
  };
  const wrong = (got: number[], held: Kind[][], due: (h: Kind[]) => number) =>
    got.flatMap((n, i) =>
      n === due(held[i]) ? [] : [`${held[i].join(' > ')}: ${n}, due ${due(held[i])}`],
    );

  it('one client, one package, one to three purchases of nine kinds in every order: one copy', async () => {
    const held: Kind[][] = KINDS.flatMap((a) => [
      [a],
      ...KINDS.flatMap((b) => [[a, b], ...KINDS.map((c) => [a, b, c])]),
    ]);
    expect(held.length).toBe(819);
    // Two shops, so that one press stays under the limit of purchases.
    for (const part of [held.slice(0, 410), held.slice(410)]) {
      const [pkg, master] = [await newPackage(), await program()];
      const { ids, all } = await people(part.map((h) => h.map((kind) => ({ pkg, kind }))));
      const content = await piece(pkg, master);
      const inIt = part.filter((h) => some(h, AUDIENCE)).length;
      expect(await pressCounted(pkg, content)).toBe(inIt);
      await deliverAll();
      expect(wrong(await copies(ids, master), part, (h) => +some(h, LIVE))).toEqual([]);
      await everybodyPays(all);
      await deliverAll();
      expect(wrong(await copies(ids, master), part, (h) => +some(h, AUDIENCE))).toEqual([]);
      // A second press after everybody paid: those who were locked out get it, nobody gets two.
      await pressCounted(pkg, content);
      await deliverAll();
      const due = (h: Kind[]) => +some(h, [...AUDIENCE, 'locked']);
      expect(wrong(await copies(ids, master), part, due)).toEqual([]);
    }
  });

  it.each([
    ['both presses, then the deliveries', false],
    ['a delivery after each press', true],
  ])('two packages with one program, every pair: one copy (%s)', async (_name, between) => {
    const master = await program();
    const [one, two] = [await newPackage(), await newPackage()];
    const held: Kind[][] = KINDS.flatMap((a) => KINDS.map((b) => [a, b]));
    const { ids, all } = await people(
      held.map(([a, b]) => [
        { pkg: one, kind: a },
        { pkg: two, kind: b },
      ]),
    );
    const [first, second] = [await piece(one, master), await piece(two, master)];
    await pressCounted(one, first);
    if (between) await deliverAll();
    await pressCounted(two, second);
    await deliverAll();
    expect(wrong(await copies(ids, master), held, (h) => Math.min(1, +some(h, LIVE)))).toEqual(
      // N1 of round 1: a program that waits on a plan that comes back holds the client back.
      held
        .filter(([a, b]) => COMES_BACK.includes(a) && LIVE.includes(b))
        .map((h) => `${h.join(' > ')}: 0, due 1`),
    );
    await everybodyPays(all);
    await deliverAll();
    expect(wrong(await copies(ids, master), held, (h) => +some(h, AUDIENCE))).toEqual([]);
  });

  it('four presses at once from two packages, an ended purchase first: one copy each', async () => {
    const master = await program();
    const [one, two] = [await newPackage(), await newPackage()];
    const row: Array<{ pkg: string; kind: Kind }> = [
      { pkg: one, kind: 'ended' },
      { pkg: two, kind: 'ended' },
      { pkg: one, kind: 'runs' },
      { pkg: two, kind: 'runs' },
      { pkg: one, kind: 'noEnd' },
    ];
    const { ids } = await people(Array.from({ length: 12 }, () => row));
    const [a, b] = [await piece(one, master), await piece(two, master)];
    const sent = await Promise.all([press(one, a), press(two, b), press(one, a), press(two, b)]);
    // A press that lost only finds the pieces of the one that won.
    expect(Math.max(...sent.map((s) => s.scheduled))).toBe(12);
    await deliverAll();
    expect(await copies(ids, master)).toEqual(ids.map(() => 1));
  });

  it('a resend after a rebuy goes once, on a purchase that runs, and not while days are open', async () => {
    const [pkg, master] = [await newPackage(), await program()];
    const { ids, all } = await people([
      [
        { pkg, kind: 'ended' },
        { pkg, kind: 'runs' },
        { pkg, kind: 'runs' },
      ],
    ]);
    const content = await piece(pkg, master);
    // All three had it once, long ago.
    const past = inDays(-30);
    await prisma.scheduledDrop.createMany({
      data: all.map((p) => ({
        client_purchase_id: p.id,
        content_id: content,
        asset_type: 'workout_program',
        asset_id: master,
        cadence_kind: 'immediate',
        cadence_payload: {},
        fire_at: past,
        status: 'delivered',
        materialised_ref: `old:${p.id}`,
      })),
    });
    expect((await count(pkg, content, 'resend')).count).toBe(1);
    expect((await press(pkg, content, new Date(), 'resend')).scheduled).toBe(1);
    const again = await prisma.scheduledDrop.findMany({
      where: { content_id: content, push_seq: { gt: 0 } },
    });
    expect(again.map((d) => all.find((p) => p.id === d.client_purchase_id)?.kind)).toEqual([
      'runs',
    ]);
    await deliverAll();
    expect(await copies(ids, master)).toEqual([1]);
    expect((await press(pkg, content, new Date(), 'resend')).scheduled).toBe(0);
  });

  it('a file reaches each purchase that runs or comes back, and no other', async () => {
    const pkg = await newPackage();
    const { all } = await people(KINDS.map((kind) => [{ pkg, kind }]));
    const file = await piece(pkg, randomUUID(), 'pdf');
    const before = await count(pkg, file, 'push_existing');
    const sent = await press(pkg, file, inDays(1));
    expect([before.count, sent.scheduled]).toEqual([AUDIENCE.length, AUDIENCE.length]);
    const on = await prisma.scheduledDrop.findMany({ where: { content_id: file } });
    expect(on.map((d) => all.find((p) => p.id === d.client_purchase_id)?.kind).sort()).toEqual(
      [...AUDIENCE].sort(),
    );
  });

  it('C1: a program that waits while the lock holds the plan is on its way: one copy after the client paid', async () => {
    const master = await program();
    const [one, two] = [await newPackage(), await newPackage()];
    const { ids, all } = await people([
      [
        { pkg: one, kind: 'grace' },
        { pkg: two, kind: 'runs' },
      ],
    ]);
    const [a, b] = [await piece(one, master), await piece(two, master)];
    expect((await press(one, a, inDays(3))).scheduled).toBe(1); // dated in three days
    // Day 10: what the lock writes (dunning-v2.service.ts, the two writes of one transaction).
    await prisma.dunningState.update({
      where: { purchase_id: all[0].id },
      data: { locked_out_at: new Date() },
    });
    await prisma.clientPurchase.update({
      where: { id: all[0].id },
      data: { entitlement_active: false },
    });
    await press(two, b);
    await deliverAll();
    await prisma.scheduledDrop.updateMany({
      where: { content_id: a },
      data: { fire_at: new Date() }, // the day comes
    });
    await everybodyPays(all);
    await deliverAll();
    expect(await copies(ids, master)).toEqual([1]);
  });

  it('C2: a program dated after the end of its purchase never comes, so it holds nobody back', async () => {
    const master = await program();
    const [one, two] = [await newPackage(), await newPackage()];
    const { ids, all } = await people([
      [
        { pkg: one, kind: 'runs' },
        { pkg: two, kind: 'runs' },
      ],
    ]);
    await prisma.clientPurchase.update({
      where: { id: all[0].id },
      data: { access_expires_at: inDays(2) },
    });
    const [a, b] = [await piece(one, master), await piece(two, master)];
    await press(one, a, inDays(5));
    expect((await press(two, b)).scheduled).toBe(1);
    await deliverAll();
    expect(await copies(ids, master)).toEqual([1]);
  });

  it('N1: for a day after both periods end, the plan that is paid is taken before the locked one', async () => {
    const [pkg, master] = [await newPackage(), await program()];
    const { all } = await people([
      [
        { pkg, kind: 'relocked' },
        { pkg, kind: 'between' },
      ],
    ]);
    // The second plan is paid and renews in 20 days.
    await prisma.clientPurchase.update({
      where: { id: all[1].id },
      data: { current_period_end: inDays(20), access_expires_at: inDays(21) },
    });
    const content = await piece(pkg, master);
    await press(pkg, content, inDays(30));
    const [drop] = await prisma.scheduledDrop.findMany({ where: { content_id: content } });
    expect(drop.client_purchase_id).toBe(all[1].id);
  });

  describe('the invite page', () => {
    const quiet = new Proxy({}, { get: (_t, p) => (p === 'then' ? undefined : async () => null) });
    const mail = { send: async () => ({ status: 'logged', providerMessageId: null }) };
    const codes = new InviteCodesService(
      prisma,
      stub<never>(quiet),
      stub<never>(mail),
      stub<never>(quiet),
    );
    const landing = new InviteLandingService(codes);
    const team = new TeamService(prisma, stub<never>(null), stub<never>(null));
    const coach = async (name: string, head: string | null = null) => {
      const id = randomUUID();
      await prisma.user.create({ data: user(id, 'coach', head, name) });
      return id;
    };
    const read = async (code: string) => {
      const p = await codes.previewCode(code);
      return p.valid ? [p.coach_name, p.business_name] : 'no page';
    };

    it('every kind of code shows the name of its own coach, also after a new name', async () => {
      const [a, b] = [await coach('Ann'), await coach('Ben')];
      const helper = await coach('Sam', a);
      await prisma.teamSubCoachAssignment.create({
        data: { head_coach_id: a, sub_coach_id: helper },
      });
      // An assistant coach who once had a business.
      await prisma.coachProfile.create({
        data: {
          user_id: helper,
          invite_code: `TGP-${randomUUID().slice(0, 7).toUpperCase()}`,
          business_name: 'Old Shop',
        },
      });
      const old = (await codes.getOrCreateDefaultForCoach(a)).invite_code;
      const [of, other] = [
        [
          (await codes.createForCoach(a, {})).code,
          (await codes.createForCoach(helper, {})).code,
          (await codes.bulkInvite(a, [{ email: `${randomUUID()}@example.test` }])).created[0].code,
        ],
        (await codes.createForCoach(b, {})).code,
      ];
      expect(await Promise.all([old, ...of, other].map(read))).toEqual([
        ...Array.from({ length: 4 }, () => ['Ann', null]),
        ['Ben', null],
      ]);
      await team.upsertProfile(a, { business_name: 'Ann & <b>Co</b>' });
      await team.upsertProfile(b, { business_name: 'Ben Fit' });
      await codes.rotateDefaultCode(a, DAY, old);
      const now = (await codes.getOrCreateDefaultForCoach(a)).invite_code;
      expect(now).not.toBe(old);
      expect(await Promise.all([now, old, ...of, of[0].toLowerCase(), other].map(read))).toEqual([
        ...Array.from({ length: 6 }, () => ['Ann', 'Ann & <b>Co</b>']),
        ['Ben', 'Ben Fit'],
      ]);
      await team.upsertProfile(a, { business_name: 'Second Name' });
      expect(await Promise.all([now, old, ...of].map(read))).toEqual(
        Array.from({ length: 5 }, () => ['Ann', 'Second Name']),
      );
      await team.upsertProfile(a, { business_name: 'Ann & <b>Co</b>' });
      const page = await codes.previewCode(of[0]);
      const html = landing.renderValid({
        code: of[0],
        coach_name: page.valid ? page.coach_name : '',
        business_name: page.valid ? page.business_name : '',
        accent_color: null,
        logo_url: null,
        deep_link_url: 'tgp://join/x',
        app_store_url: 'https://example.com/a',
        play_store_url: 'https://example.com/b',
        android_package: 'x',
        platform: 'ios',
        nonce: 'n',
      });
      expect(html).toContain('<p class="biz">Ann &amp; &lt;b&gt;Co&lt;/b&gt;</p>');
    });

    it('a code that is over names nobody, and a coach without a profile row has a page without the line', async () => {
      const a = await coach('Ann');
      const code = await codes.createForCoach(a, {});
      expect(await read(code.code)).toEqual(['Ann', null]);
      await team.upsertProfile(a, { business_name: 'Saved' }); // makes the row
      expect(await read(code.code)).toEqual(['Ann', 'Saved']);
      await prisma.inviteCode.update({ where: { id: code.id }, data: { revoked: true } });
      const late = await codes.createForCoach(a, {});
      await prisma.inviteCode.update({ where: { id: late.id }, data: { expires_at: inDays(-1) } });
      const used = await codes.createForCoach(a, { max_uses: 1 });
      await prisma.inviteCode.update({ where: { id: used.id }, data: { used_count: 1 } });
      expect(await Promise.all([code, late, used].map((c) => read(c.code)))).toEqual([
        'no page',
        'no page',
        'no page',
      ]);
    });
  });
});
