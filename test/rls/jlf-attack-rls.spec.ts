import { randomUUID } from 'crypto';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { InviteCodesService, paidJoinAllowed } from '../../src/invite-codes/invite-codes.service';
import { attachPaidJoinTx } from '../../src/invite-codes/join-package';
import { InviteGrantService } from '../../src/invite-grant/invite-grant.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { TrialCheckoutCapability } from '../../src/packages/trials/trial-checkout-capability';
import { TrialUsageService } from '../../src/packages/trials/trial-usage.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
const DB_URL = liveTestDatabaseUrl();
describe('JLF attacks', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=8') } } });
  const run = randomUUID().slice(0, 8);
  const audit = { write: async () => undefined };
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, audit, new PurchaseFanoutService(undefined, undefined, undefined, prisma)]);
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [prisma, { capture: () => undefined }, {}, audit, grants, new TrialUsageService(prisma, new TrialCheckoutCapability())]);
  const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [prisma, { createCustomer: async () => ({ id: `cus_${randomUUID()}` }), createPaymentIntent: async () => ({ id: `pi_${randomUUID()}`, client_secret: 's' }), createEphemeralKey: async () => ({ secret: 'e' }) }, packages, { ready: true }, { planFor: async () => ({ application_fee_cents: 98, head_coach_split_cents: 0, head_coach_id: null }) }, { evaluate: async () => ({ ok: true }) }, undefined]);
  let n = 0;
  const coach = async (pay = true) => {
    const id = `jla-c${++n}-${run}`; const code = `GP-A${n}${run}`.toUpperCase();
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}\u0040example.com`, name: 'Kim', role: 'coach' } });
    await prisma.coachProfile.create({ data: { user_id: id, invite_code: code } });
    if (pay) await prisma.connectAccount.create({ data: { coach_user_id: id, stripe_account_id: `acct_${id}`, charges_enabled: true, payouts_enabled: true, details_submitted: true } });
    return { id, code };
  };
  const client = async () => {
    const id = `jla-p${++n}-${run}`;
    await prisma.user.create({ data: { id, supabase_id: id, email: `${id}\u0040example.com`, name: 'Ana', role: 'student' } });
    return id;
  };
  const sell = async (c: string, name: string, cents: number) => packages.publish(c, (await packages.create(c, { name, amount_cents: cents })).id);
  const enter = (who: string, code: string) => invites.attachUserToCoachByCode(who, code);
  const was = process.env.FEATURE_CONTRACTS_ENABLED;
  beforeAll(() => { process.env.FEATURE_CONTRACTS_ENABLED = 'false'; });
  afterAll(async () => { if (was === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED; else process.env.FEATURE_CONTRACTS_ENABLED = was; await prisma.$disconnect(); });

  it('a1 six first clients at one moment, three rounds: all in; however many were made, all step back; all six stay simply in', async () => {
    for (let round = 0; round < 3; round += 1) {
      const c = await coach(); const people = await Promise.all(Array.from({ length: 6 }, client));
      const res = await Promise.all(people.map((p) => enter(p, c.code)));
      expect(res.map((r) => r.join?.status)).toEqual(Array(6).fill('granted'));
      const made = await prisma.coachPackage.count({ where: { coach_id: c.id } });
      console.log(`round ${round}: ${made} automatic made`);
      const p = await sell(c.id, 'Plan', 19900);
      const next = await enter(await client(), c.code);
      expect(next.join?.options?.map((o) => o.id)).toEqual([p.id]);
      expect(next.coach_id).toBeNull();
      const again = await Promise.all(people.map((x) => enter(x, c.code)));
      again.forEach((r, i) => expect(r).toMatchObject({ already_attached: true, grant: { status: 'already_active', package_id: res[i].join?.package.id }, join: { status: 'granted', package: { id: res[i].join?.package.id } } }));
      expect(await prisma.clientPurchase.count({ where: { coach_user_id: c.id } })).toBe(6);
      expect(await prisma.coachPackage.count({ where: { coach_id: c.id } })).toBe(made + 1);
    }
  });
  it('a2 Get paid unfinished: the list is shown, the payment is refused, nothing is written, the free one is not given', async () => {
    const c = await coach(false); await enter(await client(), c.code); const p = await sell(c.id, 'Plan', 19900);
    const who = await client(); const res = await enter(who, c.code);
    expect(res.join?.options?.map((o) => o.id)).toEqual([p.id]);
    const err = await checkout.createPaymentIntentForClient(who, { package_id: p.id, idempotency_key: randomUUID(), join_code: c.code }).catch((e: { response?: { error?: string } }) => e.response?.error);
    expect(err).toBe('COACH_NOT_CONNECTED');
    expect(await prisma.clientPurchase.count({ where: { client_user_id: who } })).toBe(0);
  });
  it('a3 pays, is attached by the payment, enters the code again: in with what was bought; a free client who then buys too', async () => {
    const c = await coach(); const friend = await client(); await enter(friend, c.code);
    const p = await sell(c.id, 'Plan', 19900); const who = await client(); await enter(who, c.code);
    const buy = async (person: string) => {
      await prisma.$transaction((tx) => attachPaidJoinTx(tx, person, c.id));
      await prisma.clientPurchase.create({ data: { client_user_id: person, coach_user_id: c.id, package_id: p.id, amount_cents: 19900, status: 'paid', entitlement_active: true, stripe_checkout_session_id: `cs_${randomUUID()}`, idempotency_key: randomUUID() } });
    };
    await buy(who); await buy(friend);
    for (const x of [who, friend]) expect(await enter(x, c.code)).toMatchObject({ already_attached: true, join: { status: 'granted', package: { id: p.id } } });
  });
  it('a4 a block between the two: the code again stays a plain success, nothing is given or asked', async () => {
    const c = await coach(); const friend = await client(); await enter(friend, c.code); await sell(c.id, 'Plan', 19900);
    await prisma.userBlock.create({ data: { blocker_id: friend, blocked_id: c.id } });
    const res = await enter(friend, c.code);
    expect(res).toMatchObject({ already_attached: true }); expect(res).not.toHaveProperty('join'); expect(res).not.toHaveProperty('grant');
  });
  it('a5 the free plan taken back by the coach: no longer held, and never given again by the link', async () => {
    const c = await coach(); const friend = await client(); await enter(friend, c.code); await sell(c.id, 'Plan', 19900);
    await prisma.clientPurchase.updateMany({ where: { client_user_id: friend }, data: { status: 'revoked', entitlement_active: false } });
    expect(await enter(friend, c.code)).toMatchObject({ already_attached: true, join: { status: 'checkout_required' } });
    expect(await prisma.clientPurchase.count({ where: { client_user_id: friend } })).toBe(1);
  });
  it('a6 the gate at the moment of the sale: what the list says is what the gate takes, for thirty mixed packages', async () => {
    const c = await coach(); await enter(await client(), c.code);
    const all = [];
    for (let i = 0; i < 15; i += 1) { all.push(await sell(c.id, `P${i}`, i % 5 === 4 ? 0 : 1999 + i)); }
    const draft = await packages.create(c.id, { name: 'draft', amount_cents: 5000 }); const off = await sell(c.id, 'off', 5000); await packages.archive(c.id, off.id);
    const res = await enter(await client(), c.code); const listed = new Set(res.join?.options?.map((o) => o.id));
    const auto = await prisma.coachPackage.findFirstOrThrow({ where: { coach_id: c.id, name: 'Getting started' } });
    for (const p of [...all, draft, off, auto]) expect([p.name, await paidJoinAllowed(prisma, { email: null }, { id: p.id, coach_id: c.id }, c.code)]).toEqual([p.name, listed.has(p.id)]);
    expect(listed.size).toBe(12);
  });
});
