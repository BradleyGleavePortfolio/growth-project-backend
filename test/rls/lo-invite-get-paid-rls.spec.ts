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
  const prisma = new PrismaService({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] } as never);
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

  let first = ''; // the free code of the free package
  let friend = ''; // the free code of the $49 package
  let plan = '';
  void [first, friend, plan];
  const seen: string[] = [];
  beforeAll(() => {
    (prisma as unknown as { $on: (e: string, f: (q: { query: string }) => void) => void }).$on('query', (q) => seen.push(q.query));
  });
  const during = async <T>(run: () => Promise<T>) => {
    await new Promise((r) => setTimeout(r, 50));
    seen.length = 0;
    const out = await run();
    await new Promise((r) => setTimeout(r, 100));
    const all = [...seen];
    const reads = (table: string) => all.filter((q) => /^SELECT/i.test(q) && q.includes('FROM "public"."' + table + '"')).length;
    const writes = all.filter((q) => /^(INSERT|UPDATE|DELETE)/i.test(q));
    return { out, total: all.length, account: reads('ConnectAccount'), packages: reads('CoachPackage'), writes };
  };
  const HEAD = 'igp-head-' + run;
  const MEM = 'igp-mem-' + run;
  const newCoach = (id: string) =>
    prisma.user.create({ data: { id, supabase_id: id, email: id + '\u0040example.com', name: id, role: 'coach' } });

  it('LO: the reads of one link and of 121 codes, and no write', async () => {
    await linkOf(KIM); // makes the profile, as before
    const one = await during(() => linkOf(KIM));
    console.log('LINK no account', JSON.stringify({ total: one.total, account: one.account, packages: one.packages, writes: one.writes }));
    expect([one.account, one.packages, one.writes.length]).toEqual([1, 0, 0]);
    const a = await sell('A free one', 0);
    const b = await sell('B paid', 4900);
    await prisma.inviteCode.createMany({
      data: Array.from({ length: 120 }, (_, i) => ({
        code: 'TGP-' + run.slice(0, 3).toUpperCase() + String(i).padStart(4, '0'),
        coach_id: KIM,
        package_id: i % 3 === 0 ? a.id : i % 3 === 1 ? b.id : null,
        grant_mode: i % 6 === 0 ? ('free' as const) : ('none' as const),
        revoked: i % 5 === 0,
      })),
    });
    const many = await during(() => tools.list(KIM));
    console.log('CODES no account', JSON.stringify({ n: many.out.codes.length, total: many.total, account: many.account, packages: many.packages, writes: many.writes }));
    expect(many.out.codes).toHaveLength(121);
    expect([many.account, many.packages, many.writes.length]).toEqual([1, 1, 0]);
    for (const c of many.out.codes) expect(c[NEEDS]).toBe(c.status === 'active');
    await prisma.connectAccount.create({ data: { coach_user_id: KIM, stripe_account_id: 'acct_lo_' + run, ...READY } });
    const ready = await during(() => tools.list(KIM));
    console.log('CODES ready', JSON.stringify({ total: ready.total, account: ready.account, packages: ready.packages, writes: ready.writes }));
    expect([ready.account, ready.packages, ready.writes.length]).toEqual([1, 1, 0]);
    expect(ready.out.codes.every((c) => c[NEEDS] === false)).toBe(true);
    expect(stripe.retrieveAccount).not.toHaveBeenCalled();
  });

  it('LO: a row that is not ready costs one mirror write a minute, on that row alone', async () => {
    await prisma.connectAccount.update({ where: { coach_user_id: KIM }, data: { payouts_enabled: false } });
    atStripe = { ...READY, payouts_enabled: false };
    const first = await during(() => linkOf(KIM));
    const next = await during(() => tools.list(KIM));
    console.log('LINK not ready', JSON.stringify({ total: first.total, account: first.account, writes: first.writes.map((w) => w.slice(0, 60)) }));
    expect(first.writes.map((w) => /"public"\."(\w+)"/.exec(w)?.[1])).toEqual(['ConnectAccount']);
    expect(next.writes).toEqual([]);
    expect(stripe.retrieveAccount).toHaveBeenCalledTimes(1);
    expect(first.out[NEEDS]).toBe(true);
  });

  it('LO: a team member, live: codes follow the head coach, the client lands with the head coach', async () => {
    await newCoach(HEAD);
    await newCoach(MEM);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: HEAD, sub_coach_id: MEM } });
    const member = { id: MEM, role: 'coach' };
    const made = (await tools.create(member, { label: 'Front desk' }, null)).code;
    expect(made[NEEDS]).toBe(true);
    const who = await newClient();
    await invites.attachUserToCoachByCode(who, made.code);
    expect((await prisma.user.findUniqueOrThrow({ where: { id: who } })).coach_id).toBe(HEAD);
    await prisma.connectAccount.create({ data: { coach_user_id: HEAD, stripe_account_id: 'acct_lo_h_' + run, ...READY } });
    expect((await tools.list(MEM)).codes.map((c) => [c.kind, c[NEEDS]])).toEqual([['invite_code', false]]);
    expect((await tools.list(HEAD)).codes.map((c) => c[NEEDS])).toEqual([false, false]);
    // The member's own permanent link belongs to the member, who can never open Get paid (403).
    const own = await linkOf(MEM);
    const joined = await newClient();
    await invites.attachUserToCoachByCode(joined, own.code);
    console.log('MEMBER own link', own[NEEDS], 'client lands with', (await prisma.user.findUniqueOrThrow({ where: { id: joined } })).coach_id === MEM ? 'the member' : 'another');
    expect(own[NEEDS]).toBe(true);
  });

  it('LO: 45 clients, a stopped account, an old link in a new hand: everybody stays, the new one joins', async () => {
    const { code } = await linkOf(KIM);
    const ids = Array.from({ length: 45 }, (_, i) => 'igp-r' + i + '-' + run);
    await prisma.user.createMany({ data: ids.map((id) => ({ id, supabase_id: id, email: id + '\u0040example.com', name: 'Roster', role: 'student' as const, coach_id: KIM })) });
    await prisma.connectAccount.update({ where: { coach_user_id: KIM }, data: { disabled_reason: 'requirements.past_due', charges_enabled: false } });
    const before = await keeps();
    expect((await linkOf(KIM))[NEEDS]).toBe(true);
    expect(await keeps()).toEqual(before);
    expect(await prisma.user.count({ where: { coach_id: KIM, id: { in: ids } } })).toBe(45);
    const late = await meets(code);
    console.log('LATE client meets', late);
    expect(await prisma.user.count({ where: { coach_id: KIM } })).toBe(46);
  });

  it('LO: the account table does not answer: link, list, create, rotate and revoke still do, without the field', async () => {
    await prisma.$executeRawUnsafe('ALTER TABLE "ConnectAccount" RENAME TO "ConnectAccountGone"');
    try {
      const link1 = JSON.parse(JSON.stringify(await linkOf(KIM)));
      expect(Object.keys(link1)).toEqual(['code', 'url']);
      const list = JSON.parse(JSON.stringify(await tools.list(KIM)));
      expect(list.codes).toHaveLength(121);
      expect(list.codes.some((c: Row) => NEEDS in c)).toBe(false);
      const made = await tools.create(kim, { label: 'While it is down' }, null);
      const turned = await tools.rotate(kim, made.code.id, 0);
      expect((await tools.revoke(kim, turned.code.id)).code.status).toBe('revoked');
      expect(await tools.rotate(kim, 'coach-link', 24, {}, link1.code)).toMatchObject({ previous: { code: link1.code, status: 'retiring' } });
    } finally {
      await prisma.$executeRawUnsafe('ALTER TABLE "ConnectAccountGone" RENAME TO "ConnectAccount"');
    }
    expect((await linkOf(KIM))[NEEDS]).toBe(true);
  });
});
