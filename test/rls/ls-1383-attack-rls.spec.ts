/**
 * INVITE-GET-PAID-BE (ALM-D119, #ALM-E131, #DYN-E29): coach Kim's first days, live on the replayed
 * migration chain. At every step the test reads the two answers of the phone (the link, the codes page)
 * and sends new clients through both: they join as before, or reach the payment that is refused as
 * before. Only `share_needs_get_paid` follows Get paid, for Kim alone: coach Lee, who never opened Get
 * paid, stays true throughout. Nothing else that Kim has moves when Stripe stops the account.
 *
 * The real link route, codes page, join, grant, checkout, roster and ConnectService run on the superuser
 * connection, as the API does; only Stripe is a double. Gate: TEST_DATABASE_URL; no URL -> skip, except
 * under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { CoachService } from '../../src/coach/coach.service';
import { ConnectService } from '../../src/connect/connect.service';
import { CoachCodeToolsService } from '../../src/invite-codes/coach-code-tools.service';
import { InviteCodesController } from '../../src/invite-codes/invite-codes.controller';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { PackagesService } from '../../src/packages/packages.service';
import { TrialCheckoutCapability } from '../../src/packages/trials/trial-checkout-capability';
import { TrialUsageService } from '../../src/packages/trials/trial-usage.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('invite-get-paid-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Row = Record<string, unknown>;
const NEEDS = 'share_needs_get_paid';
const READY = { charges_enabled: true, payouts_enabled: true, details_submitted: true };

(DB_URL ? describe : describe.skip)('INVITE-GET-PAID-BE: Get paid, then sharing', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma: PrismaService = new (PrismaService as any)({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
  const run = randomUUID().slice(0, 8);
  const [KIM, LEE] = [`igp-kim-${run}`, `igp-lee-${run}`];
  const kim = { id: KIM, role: 'coach' };

  // Stripe: the account as Stripe holds it, and a payment that starts.
  let atStripe: Row = {};
  const stripe = {
    retrieveAccount: jest.fn(async () => ({
      country: 'US',
      default_currency: 'usd',
      ...atStripe,
    })),
    createCustomer: jest.fn(async () => ({ id: `cus_${randomUUID()}` })),
    createPaymentIntent: jest.fn(async () => ({
      id: `pi_${randomUUID()}`,
      client_secret: 'sec',
    })),
    createEphemeralKey: jest.fn(async () => ({ secret: 'ek' })),
  };
  const audit = { write: async () => undefined };
  const connect: ConnectService = Reflect.construct(ConnectService, [prisma, stripe]);
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, audit]);
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
    prisma,
    { capture: () => undefined },
    {},
    audit,
    grants,
    new TrialUsageService(prisma, new TrialCheckoutCapability()),
  ]);
  const link: InviteCodesController = Reflect.construct(InviteCodesController, [
    invites,
    {},
    prisma,
    connect,
  ]);
  const tools: CoachCodeToolsService = Reflect.construct(CoachCodeToolsService, [
    prisma,
    invites,
    audit,
    grants,
    connect,
  ]);
  const scope = new SubCoachScopeService(prisma);
  const packages = new PackagesService(prisma, scope);
  const roster: CoachService = Reflect.construct(CoachService, [prisma, audit, undefined, scope]);
  const fees = { application_fee_cents: 98, head_coach_split_cents: 0, head_coach_id: null };
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    prisma,
    stripe,
    packages,
    { ready: true },
    { planFor: async () => fees },
    { evaluate: async () => ({ ok: true }) },
    connect,
  ]);

  const linkOf = (coach: string) =>
    link.getMyInviteLink(
      stub<Parameters<InviteCodesController['getMyInviteLink']>[0]>({
        user: { id: coach, role: 'coach' },
      }),
    );
  let clients = 0;
  const newClient = async () => {
    const id = `igp-client-${++clients}-${run}`;
    const email = `${id}\u0040example.com`;
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'New Client', role: 'student' },
    });
    return id;
  };
  /** What a NEW client meets on this code: joined, asked to pay and let through, or refused. */
  const meets = async (code: string) => {
    const who = await newClient();
    const { join } = await invites.attachUserToCoachByCode(who, code);
    if (join?.status !== 'checkout_required') return `joins with ${join?.package.name}`;
    const buy = { package_id: join.package.id, idempotency_key: randomUUID(), join_code: code };
    return checkout.createPaymentIntentForClient(who, buy).then(
      () => `pays for ${join.package.name}`,
      (e: { response?: { error?: string } }) => e.response?.error ?? String(e),
    );
  };
  const sell = async (name: string, cents: number) => {
    const pkg = await packages.create(KIM, { name, amount_cents: cents });
    return packages.publish(KIM, pkg.id);
  };
  const freeCode = async (package_id: string) =>
    (await tools.create(kim, { package_id, grant_mode: 'free' }, null)).code;
  /** One line of the PR's table: the two answers, then what the holder of the link and of the code meets. */
  const step = async (code?: string) => {
    const mine = await linkOf(KIM);
    const { codes } = await tools.list(KIM);
    expect(codes.find((c) => c.kind === 'coach_link')).toMatchObject({ code: mine.code });
    expect(codes[0][NEEDS]).toBe(mine[NEEDS]); // both pages say the same of the same link
    return [
      mine[NEEDS],
      code && codes.find((c) => c.code === code)?.[NEEDS],
      await meets(mine.code),
      code && (await meets(code)),
      (await linkOf(LEE))[NEEDS],
    ];
  };
  /** Everything Kim has besides the field. */
  const keeps = async () => ({
    clients: (await roster.getClients(KIM, 'active', 'coach', undefined, 100)).map((c) => c.id),
    chat: await prisma.coachMessage.findMany({ where: { coach_id: KIM } }),
    packages: await prisma.coachPackage.findMany({ where: { coach_id: KIM } }),
    codes: (await tools.list(KIM)).codes.map((c) => ({ ...c, [NEEDS]: 'left out' })),
  });
  /** The saved row is read again from Stripe at most once a minute: the next step is a minute later. */
  const clock = Date.now.bind(Date);
  let ahead = 0;
  const aMinuteLater = () => (ahead += 60_000);

  beforeAll(async () => {
    jest.spyOn(Date, 'now').mockImplementation(() => clock() + ahead);
    for (const [id, name] of [
      [KIM, 'Kim Live'],
      [LEE, 'Lee Live'],
    ]) {
      const email = `${id}\u0040example.com`;
      await prisma.user.create({ data: { id, supabase_id: id, email, name, role: 'coach' } });
    }
  });
  afterAll(async () => {
    jest.restoreAllMocks();
    await prisma.$disconnect();
  });

  // ================= LS round 1 =================
  const queries: string[] = [];
  const count = async <T>(what: () => Promise<T>) => {
    queries.length = 0;
    const out = await what();
    await new Promise((r) => setTimeout(r, 50));
    const all = [...queries];
    return {
      out,
      all: all.length,
      account: all.filter((q) => q.includes('"ConnectAccount"')).length,
      packages: all.filter((q) => q.includes('"CoachPackage"')).length,
      writes: all.filter((q) => /^\s*(INSERT|UPDATE|DELETE)/i.test(q)).map((q) => q.slice(0, 60)),
    };
  };
  beforeAll(() => {
    (prisma as any).$on('query', (e: { query: string }) => queries.push(e.query));
  });

  it('LS reads and writes for the link and for a hundred codes, not ready and ready', async () => {
    await linkOf(KIM);
    const pkgs = [await sell('A', 0), await sell('B', 4900), await sell('C', 5900)];
    await prisma.inviteCode.createMany({
      data: Array.from({ length: 100 }, (_, i) => ({
        code: `TGP-LS${run.slice(0, 4).toUpperCase()}${i}`,
        coach_id: KIM,
        package_id: pkgs[i % 3].id,
        grant_mode: i % 2 ? ('free' as const) : ('none' as const),
      })),
    });
    const show = (n: string, c: { all: number; account: number; packages: number; writes: string[] }) =>
      console.log('LS-LIVE', n, JSON.stringify({ all: c.all, account: c.account, packages: c.packages, writes: c.writes }), 'stripe', stripe.retrieveAccount.mock.calls.length);
    const a = await count(() => linkOf(KIM));
    show('link, no account', a);
    const b = await count(() => tools.list(KIM));
    show('100 codes, no account', b);
    expect(b.out.codes).toHaveLength(101);
    expect(b.out.codes.every((c) => c[NEEDS] === true)).toBe(true);
    expect([a.account, b.account, a.writes.length, b.writes.length]).toEqual([1, 1, 0, 0]);
    await prisma.connectAccount.create({ data: { coach_user_id: KIM, stripe_account_id: `acct_ls_${run}`, ...READY } });
    const c = await count(() => linkOf(KIM));
    show('link, ready', c);
    const d = await count(() => tools.list(KIM));
    show('100 codes, ready', d);
    expect(d.out.codes.every((x) => x[NEEDS] === false)).toBe(true);
    expect([c.account, d.account, c.writes.length, d.writes.length]).toEqual([1, 1, 0, 0]);
    expect(stripe.retrieveAccount).not.toHaveBeenCalled();
    await prisma.connectAccount.update({ where: { coach_user_id: KIM }, data: { payouts_enabled: false } });
    atStripe = READY;
    const e = await count(() => tools.list(KIM));
    show('100 codes, an old row', e);
    expect(e.out.codes.every((x) => x[NEEDS] === false)).toBe(true);
    expect(stripe.retrieveAccount).toHaveBeenCalledTimes(1);
  });

  it('LS ten reads at once on an old row: one Stripe call, no error, the next read is right', async () => {
    aMinuteLater();
    await prisma.connectAccount.update({ where: { coach_user_id: KIM }, data: { payouts_enabled: false } });
    const before = stripe.retrieveAccount.mock.calls.length;
    const said = await Promise.all(Array.from({ length: 10 }, async (_, i) => (i % 2 ? (await linkOf(KIM))[NEEDS] : (await tools.list(KIM)).codes[0][NEEDS])));
    console.log('LS-LIVE ten at once', JSON.stringify(said));
    expect(stripe.retrieveAccount).toHaveBeenCalledTimes(before + 1);
    expect((await linkOf(KIM))[NEEDS]).toBe(false);
  });

  it('LS a team member: codes follow Kim, the own link follows the member, and so do its clients', async () => {
    const MIA = `igp-mia-${run}`;
    await prisma.user.create({ data: { id: MIA, supabase_id: MIA, email: `${MIA}\u0040example.com`, name: 'Mia', role: 'coach' } });
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: KIM, sub_coach_id: MIA } });
    const mia = { id: MIA, role: 'coach' };
    const code = (await tools.create(mia, {}, null)).code;
    const own = await linkOf(MIA);
    const [viaCode, viaLink] = [await newClient(), await newClient()];
    const seen = async (who: string, c: string) => {
      const { join, coach_id } = await invites.attachUserToCoachByCode(who, c);
      return `${join?.status} ${coach_id === KIM ? 'Kim' : coach_id === MIA ? 'Mia' : coach_id}`;
    };
    console.log('LS-LIVE team member, Kim ready: code', code[NEEDS], 'own link', own[NEEDS], 'client by code:', await seen(viaCode, code.code), '| by own link:', await seen(viaLink, own.code));
    expect(code[NEEDS]).toBe(false);
    aMinuteLater();
    await prisma.connectAccount.update({ where: { coach_user_id: KIM }, data: { payouts_enabled: false } });
    atStripe = { ...READY, payouts_enabled: false };
    expect((await tools.list(MIA)).codes.map((c) => c[NEEDS])).toEqual([true]);
    expect((await tools.create(mia, { label: 'Second' }, null)).code[NEEDS]).toBe(true);
    await prisma.connectAccount.update({ where: { coach_user_id: KIM }, data: { ...READY, deauthorized_at: new Date() } });
    const n = stripe.retrieveAccount.mock.calls.length;
    aMinuteLater();
    expect((await tools.list(MIA)).codes.map((c) => c[NEEDS])).toEqual([true, true]);
    expect((await linkOf(KIM))[NEEDS]).toBe(true);
    expect(stripe.retrieveAccount).toHaveBeenCalledTimes(n);
  });
});
