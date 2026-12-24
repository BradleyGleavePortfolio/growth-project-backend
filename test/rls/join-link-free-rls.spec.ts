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
  const [KIM, LEE] = [`jlf-kim-${run}`, `jlf-lee-${run}`];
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
    const id = `jlf-${name}-${run}`;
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

  let friend = '';
  let again: unknown; // what the friend reads when signing in again before anything is for sale
  let second = '';
  let monthly = { id: '' };
  let once = { id: '' };
  const FREE = 'Getting started $0';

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

  it('day one: the first friend of each coach joins free, and one package is made for it', async () => {
    friend = await newClient('friend');
    expect(await reads(friend)).toBe(`just in: ${FREE}`);
    expect(await reads(await newClient('lee-friend'), LEE)).toBe(`just in: ${FREE}`);
    expect((await written(friend)).packages.map((p) => p.name)).toEqual(['Getting started']);
    again = await enter(friend);
    expect(again).toMatchObject({ already_attached: true, grant: { status: 'already_active' } });
  });

  it('day two: Kim sells $49 a month and $199 once; the second client sees both, Lee stays as it was', async () => {
    monthly = await sell(KIM, {
      name: 'Monthly plan',
      amount_cents: 4900,
      billing_type: 'recurring',
      interval: 'month',
    });
    once = await sell(KIM, { name: 'Twelve weeks', amount_cents: 19900 });
    second = await newClient('second');
    expect(await reads(second)).toBe('to pay: Monthly plan $49, Twelve weeks $199');
    expect(await written(second)).toMatchObject({ purchases: [], joins: 0 });
    expect(await prisma.user.findUnique({ where: { id: second } })).toMatchObject({
      coach_id: null,
    });
    expect(await reads(await newClient('lee-second'), LEE)).toBe(`just in: ${FREE}`);
  });

  it('listed = accepted: the checkout takes both, starts the $199 payment, and refuses the free one', async () => {
    const auto = await prisma.coachPackage.findFirstOrThrow({
      where: { coach_id: KIM, name: 'Getting started' },
    });
    expect(await Promise.all([monthly, once, auto].map((p) => gate(p)))).toEqual([
      true,
      true,
      false,
    ]);
    const buy = (package_id: string) =>
      checkout.createPaymentIntentForClient(second, {
        package_id,
        idempotency_key: randomUUID(),
        join_code: LINKS[KIM],
      });
    await expect(buy(once.id)).resolves.toBeDefined();
    expect(stripe.createPaymentIntent.mock.calls.map(([a]) => a.amount)).toEqual([19900]);
    await expect(buy(auto.id)).rejects.toMatchObject({ status: 404 });
  });

  it('the friend signs in again with the saved code: simply in, nothing to pay, nothing written', async () => {
    const before = await written(friend);
    expect(before.purchases).toHaveLength(1);
    for (let i = 0; i < 2; i += 1) expect(await reads(friend)).toBe(`already in: ${FREE}`);
    expect(await enter(friend)).toEqual(again); // word for word
    expect(await written(friend)).toEqual(before);
  });

  it('Kim puts the free one away, then sells a free first week: the friend is still simply in', async () => {
    const auto = await prisma.coachPackage.findFirstOrThrow({
      where: { coach_id: KIM, name: 'Getting started' },
    });
    await packages.archive(KIM, auto.id);
    expect(await reads(friend)).toBe(`already in: ${FREE}`);
    for (const p of [monthly, once]) await packages.archive(KIM, p.id);
    await sell(KIM, { name: 'First week', amount_cents: 0 });
    const before = await written(friend);
    expect(await reads(friend)).toBe(`already in: ${FREE}`);
    expect(await written(friend)).toEqual(before);
    expect(await reads(await newClient('third'))).toBe('just in: First week $0');
  });

  it('a client who holds a paid package Kim has put away is simply in too', async () => {
    const old = await sell(KIM, { name: 'Old plan', amount_cents: 29900 });
    await sell(KIM, { name: 'New plan', amount_cents: 39900 });
    await packages.archive(KIM, old.id);
    const paid = await newClient('paid');
    await prisma.user.update({ where: { id: paid }, data: { coach_id: KIM } });
    await prisma.clientPurchase.create({
      data: {
        client_user_id: paid,
        coach_user_id: KIM,
        package_id: old.id,
        amount_cents: 29900,
        status: 'paid',
        entitlement_active: true,
        stripe_checkout_session_id: `cs_${randomUUID()}`,
        idempotency_key: `idem-${randomUUID()}`,
      },
    });
    const before = await written(paid);
    expect(await reads(paid)).toBe('already in: Old plan $299');
    expect(await written(paid)).toEqual(before);
  });

  it('the friend whose free plan waits for the agreement is asked for that, never for money', async () => {
    agreements(true);
    try {
      const waits = await newClient('waits');
      expect(await enter(waits, LEE)).toMatchObject({ grant: { status: 'pending_consent' } });
      const today = await enter(waits, LEE);
      await sell(LEE, { name: 'Lee plan', amount_cents: 9900 });
      const before = await written(waits, LEE);
      const after = await enter(waits, LEE);
      expect(after).toMatchObject({
        already_attached: true,
        grant: { status: 'pending_consent', recovery: { action: 'grant_consent' } },
        join: { status: 'granted', package: { name: 'Getting started' } },
      });
      expect(after).toEqual(today); // word for word what this client read before the sale
      expect(await written(waits, LEE)).toEqual(before);
    } finally {
      agreements(false);
    }
  });
});
