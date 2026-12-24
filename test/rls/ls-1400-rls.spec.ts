/**
 * JOIN-LINK-FREE-BE (#ALM-E109): coach Kim's first days, live on the replayed migration chain. Kim
 * shares the link before anything is for sale and a friend joins, so the free "Getting started" package
 * is made. Then Kim publishes $49 a month and $199 once: the next client enters the same link and sees
 * both, the checkouts take both, and the friend signs in again with the saved code and is simply in.
 * Coach Lee, who only ever has the free one, keeps today's answer throughout.
 *
 * The real join, grant and fan-out, both join checkouts and the packages service run on the superuser
 * connection, as the API does; only Stripe is a double. Gate: TEST_DATABASE_URL; no URL -> skip, except
 * under CI=true (hard failure).
 */
import { randomUUID } from 'crypto';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { InviteCodesService, paidJoinAllowed } from '../../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { PackagesService } from '../../src/packages/packages.service';
import { TrialCheckoutCapability } from '../../src/packages/trials/trial-checkout-capability';
import { TrialUsageService } from '../../src/packages/trials/trial-usage.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('join-link-free-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

(DB_URL ? describe : describe.skip)('JOIN-LINK-FREE-BE: the first friend, then the sale', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const run = randomUUID().slice(0, 8);
  const [KIM, LEE] = [`ls14-kim-${run}`, `ls14-lee-${run}`];
  const LINKS = { [KIM]: `GP-K${run}`.toUpperCase(), [LEE]: `GP-L${run}`.toUpperCase() };

  const stripe = {
    createCustomer: jest.fn(async () => ({ id: `cus_${randomUUID()}` })),
    createPaymentIntent: jest.fn(async (args: { amount: number }) => ({
      id: `pi_${randomUUID()}`,
      client_secret: `sec-${args.amount}`,
    })),
    createEphemeralKey: jest.fn(async () => ({ secret: 'ek' })),
  };
  const audit = { write: async () => undefined };
  const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, audit, fanout]);
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
    prisma,
    { capture: () => undefined },
    {},
    audit,
    grants,
    new TrialUsageService(prisma, new TrialCheckoutCapability()),
  ]);
  const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
  const fees = { application_fee_cents: 98, head_coach_split_cents: 0, head_coach_id: null };
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    prisma,
    stripe,
    packages,
    { ready: true },
    { planFor: async () => fees },
    { evaluate: async () => ({ ok: true }) },
    undefined,
  ]);

  const newClient = async (name: string) => {
    const id = `ls14-${name}-${run}`;
    const email = `${id}\u0040example.com`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name, role: 'student' } });
    return id;
  };
  /** Enter the coach's link, as a new client and as a returning sign-in with the saved code do. */
  const enter = (who: string, coach = KIM) => invites.attachUserToCoachByCode(who, LINKS[coach]);
  /** One line a person can read: in or not, with what, and what there is to pick from. */
  const reads = async (who: string, coach = KIM) => {
    const { join, coach_id, already_attached } = await enter(who, coach);
    const price = (p: { name: string; amount_cents: number }) =>
      `${p.name} $${p.amount_cents / 100}`;
    if (!join) return 'no package answer';
    const again = already_attached ? 'already in' : 'just in';
    return join.status === 'granted'
      ? `${coach_id === coach ? again : 'not in'}: ${price(join.package)}`
      : `to pay: ${(join.options ?? []).map(price).join(', ')}`;
  };
  const sell = async (coach: string, data: Parameters<PackagesService['create']>[1]) => {
    const made = await packages.create(coach, data);
    return packages.publish(coach, made.id);
  };
  const gate = (pkg: { id: string }, coach = KIM) =>
    paidJoinAllowed(prisma, { email: null }, { id: pkg.id, coach_id: coach }, LINKS[coach]);
  /** Everything a join can write for this person and this coach. */
  const written = async (who: string, coach = KIM) => ({
    purchases: await prisma.clientPurchase.findMany({ where: { client_user_id: who } }),
    joins: await prisma.inviteRedemption.count({ where: { client_user_id: who } }),
    packages: await prisma.coachPackage.findMany({
      where: { coach_id: coach },
      orderBy: { id: 'asc' },
    }),
  });

  // As in production: the onboarding agreement is not asked for, but where a case says so.
  const contracts = process.env.FEATURE_CONTRACTS_ENABLED;
  const agreements = (on: boolean) => (process.env.FEATURE_CONTRACTS_ENABLED = String(on));

  const FREE = 'Getting started $0';
  const codeOf = async (coach: string, package_id: string, grant_mode: 'free' | 'prepaid') =>
    (
      await prisma.inviteCode.create({
        data: { code: `GP-${randomUUID().slice(0, 8)}`.toUpperCase(), coach_id: coach, package_id, grant_mode },
      })
    ).code;
  const usedPay = (coach: string, who: string, package_id: string) =>
    prisma.clientPurchase.create({
      data: {
        client_user_id: who,
        coach_user_id: coach,
        package_id,
        amount_cents: 19900,
        status: 'paid',
        entitlement_active: true,
        stripe_checkout_session_id: `cs_${randomUUID()}`,
        idempotency_key: `idem-${randomUUID()}`,
      },
    });

  beforeAll(async () => {
    agreements(false);
    for (const [id, name] of [
      [KIM, 'Kim Live'],
      [LEE, 'Lee Live'],
    ]) {
      const email = `${id}\u0040example.com`;
      await prisma.user.create({ data: { id, supabase_id: id, email, name, role: 'coach' } });
      await prisma.coachProfile.create({ data: { user_id: id, invite_code: LINKS[id] } });
      await prisma.connectAccount.create({
        data: {
          coach_user_id: id,
          stripe_account_id: `acct_${id}`,
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
        },
      });
    }
  });
  afterAll(async () => {
    if (contracts === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
    else process.env.FEATURE_CONTRACTS_ENABLED = contracts;
    await prisma.$disconnect();
  });

  let friend = '';
  let once = { id: '' };
  let monthly = { id: '' };

  it('D1 one person taps twice at the same moment on a coach with nothing: in once, one package held', async () => {
    for (let i = 0; i < 3; i += 1) {
      const who = await newClient(`twice${i}`);
      const both = await Promise.all([enter(who, LEE), enter(who, LEE)]);
      for (const r of both)
        expect(r).toMatchObject({ coach_id: LEE, join: { status: 'granted', package: { name: 'Getting started' } } });
      const w = await written(who, LEE);
      expect(w.joins).toBe(1);
      expect(w.purchases).toHaveLength(1);
      const again = await enter(who, LEE);
      expect(again.join?.package.id).toBe(w.purchases[0].package_id);
      expect((await written(who, LEE)).purchases).toHaveLength(1);
    }
  });

  it('D2 the friend is in for free, then the sale: two new clients at one moment both pay, nothing written', async () => {
    friend = await newClient('friend');
    expect(await reads(friend)).toBe(`just in: ${FREE}`);
    monthly = await sell(KIM, { name: 'Monthly plan', amount_cents: 4900, billing_type: 'recurring', interval: 'month' });
    once = await sell(KIM, { name: 'Twelve weeks', amount_cents: 19900 });
    const [a, b] = [await newClient('a'), await newClient('b')];
    expect(await Promise.all([reads(a), reads(b)])).toEqual([
      'to pay: Monthly plan $49, Twelve weeks $199',
      'to pay: Monthly plan $49, Twelve weeks $199',
    ]);
    expect(await written(a)).toMatchObject({ purchases: [], joins: 0 });
  });

  it('D3 a free or prepaid code for the $199 package: the friend who is in for free is given it, once', async () => {
    for (const mode of ['free', 'prepaid'] as const) {
      const who = await newClient(`gift-${mode}`);
      await prisma.user.update({ where: { id: who }, data: { coach_id: KIM } });
      const auto = await prisma.coachPackage.findFirstOrThrow({ where: { coach_id: KIM, name: 'Getting started' } });
      await grants.grant({ clientUserId: who, coachUserId: KIM, packageId: auto.id, source: 'invite_grant:free', metadata: {} });
      const code = await codeOf(KIM, once.id, mode);
      const res = await invites.attachUserToCoachByCode(who, code);
      expect(res).toMatchObject({
        already_attached: true,
        grant: { status: 'created', package_id: once.id },
        join: { status: 'granted', grant_mode: mode, package: { id: once.id } },
      });
      await invites.attachUserToCoachByCode(who, code);
      expect((await written(who)).purchases).toHaveLength(2);
    }
  });

  it('D4 the friend buys $199, then enters the link again: in, with what was paid for; nothing written', async () => {
    await usedPay(KIM, friend, once.id);
    const before = await written(friend);
    expect(await reads(friend)).toBe('already in: Twelve weeks $199');
    expect(await written(friend)).toEqual(before);
  });

  it('D5 Kim takes the free one back: the link shows what is sold and gives nothing back', async () => {
    const who = await newClient('back');
    await prisma.user.update({ where: { id: who }, data: { coach_id: KIM } });
    const auto = await prisma.coachPackage.findFirstOrThrow({ where: { coach_id: KIM, name: 'Getting started' } });
    await grants.grant({ clientUserId: who, coachUserId: KIM, packageId: auto.id, source: 'invite_grant:free', metadata: {} });
    await grants.revoke({ id: KIM, role: 'coach' }, { client_user_id: who });
    const before = await written(who);
    expect(await reads(who)).toBe('to pay: Monthly plan $49, Twelve weeks $199');
    expect(await written(who)).toEqual(before);
  });

  it('D6 a prepaid code whose package is put away falls to what is sold, and the gate says the same', async () => {
    const old = await sell(KIM, { name: 'Old plan', amount_cents: 29900 });
    const code = await codeOf(KIM, old.id, 'prepaid');
    await packages.archive(KIM, old.id);
    const res = await invites.attachUserToCoachByCode(await newClient('old'), code);
    expect(res.join).toMatchObject({ status: 'checkout_required', package: { id: monthly.id } });
    const ok = (id: string) => paidJoinAllowed(prisma, { email: null }, { id, coach_id: KIM }, code);
    expect(await Promise.all([monthly.id, once.id, old.id].map(ok))).toEqual([true, true, false]);
  });

  it('D7 joins while the first sale is made: each is in with the free one or shown the sale, never half', async () => {
    const people = await Promise.all([0, 1, 2, 3, 4, 5].map((i) => newClient(`mid${i}`)));
    const [answers] = await Promise.all([
      Promise.all(people.map((p) => enter(p, LEE))),
      sell(LEE, { name: 'Lee plan', amount_cents: 9900 }),
    ]);
    for (const [i, res] of answers.entries()) {
      const w = await written(people[i], LEE);
      const user = await prisma.user.findUniqueOrThrow({ where: { id: people[i] } });
      if (res.join?.status === 'granted') {
        expect(user.coach_id).toBe(LEE);
        expect(w.purchases).toHaveLength(1);
        expect(await reads(people[i], LEE)).toBe(`already in: ${FREE}`);
      } else {
        expect(user.coach_id).toBeNull();
        expect(w).toMatchObject({ purchases: [], joins: 0 });
      }
    }
    expect(await reads(await newClient('late'), LEE)).toBe('to pay: Lee plan $99');
  });

  it('D8 Kim renames or prices the automatic one: it is the own one again, for link and gate', async () => {
    const auto = await prisma.coachPackage.findFirstOrThrow({ where: { coach_id: KIM, name: 'Getting started' } });
    await prisma.coachPackage.update({ where: { id: auto.id }, data: { amount_cents: 2900 } });
    expect(await reads(await newClient('priced'))).toBe(
      'to pay: Getting started $29, Monthly plan $49, Twelve weeks $199',
    );
    expect(await gate(auto)).toBe(true);
    await prisma.coachPackage.update({ where: { id: auto.id }, data: { amount_cents: 0 } });
    expect(await gate(auto)).toBe(false);
    expect(await reads(await newClient('back0'))).toBe('to pay: Monthly plan $49, Twelve weeks $199');
  });
});
