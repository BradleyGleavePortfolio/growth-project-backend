/**
 * PAID-JOIN-INVITE-BE: coach Kim emails Ben an invite, Ben pays for the package and is in. Live on the
 * replayed migration chain, each step reads what Kim's phone shows of the invite: its state (the rule of
 * the Invites page), its places, "Who joined" and what a revoke answers. The real join, both checkouts,
 * the webhook dispatcher, the fan-out and the grant service run on the superuser connection, as the API
 * does; Stripe is a double and is never called. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
jest.mock('../../src/packages/purchase-fanout.service', () => jest.requireActual('../../src/packages/purchase-fanout.service.mut_only_when_attached'));
import { randomBytes, randomUUID } from 'crypto';
import { Logger } from '@nestjs/common';
import { BillingService } from '../../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { PurchaseSplitHandlerService } from '../../src/checkout/purchase-split-handler.service';
import { SubscriptionCheckoutService } from '../../src/checkout/subscription-checkout.service';
import { InviteCodesService } from '../../src/invite-codes/invite-codes.service';
import {
  GRANT_PENDING_CONSENT_STATUS,
  InviteGrantService,
} from '../../src/invite-grant/invite-grant.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('paid-join-invite-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
type Json = Record<string, any>;
const newCode = () => `GP-${randomBytes(4).toString('hex').toUpperCase()}`;
const inDays = (n: number) => new Date(Date.now() + n * 86_400_000);

(DB_URL ? describe : describe.skip)('BREAK only_when_attached', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const [KIM, LINK] = [randomUUID(), newCode()];
  const [ONCE, MONTHLY, TRIAL, GIFT] = [1, 2, 3, 4].map(() => randomUUID());

  /** Stripe: a payment, or a plan with its first payment (or, on trial, its card). */
  const objects = new Map<string, Json>();
  const made = (id: string, o: Json) => objects.set(id, { id, ...o }).get(id)!;
  const plan = async (id: string) => {
    const sub = objects.get(id)!;
    const paid = objects.get(sub.first)?.status === 'succeeded';
    const invoice = { id: `in_${id}`, payment_intent: { ...objects.get(sub.first) } };
    return { ...sub, ...(paid && { status: 'active' }), latest_invoice: sub.first && invoice };
  };
  const api: Record<string, (a: any) => Promise<unknown>> = {
    createCustomer: async () => ({ id: `cus_${randomUUID()}` }),
    createProduct: async () => ({ id: `prod_${randomUUID()}` }),
    createPrice: async () => ({ id: `price-${randomUUID()}` }),
    createEphemeralKey: async () => ({ secret: 'ephemeral_x' }),
    createPaymentIntent: async (a) =>
      made(`pi_${randomUUID()}`, {
        ...{ status: 'requires_payment_method', client_secret: `secret_${randomUUID()}` },
        metadata: a.metadata,
      }),
    retrievePaymentIntent: async (id) => ({ ...objects.get(id) }),
    cancelPaymentIntent: async (id) => Object.assign(objects.get(id)!, { status: 'canceled' }),
    createSubscription: async (a) => {
      const id = `sub_${randomUUID()}`;
      const secret = `seti_${randomUUID()}`;
      const card = { id: secret, client_secret: `${secret}_x`, status: 'requires_payment_method' };
      const first = a.trialPeriodDays ? null : ((await api.createPaymentIntent(a as Json)) as Json);
      const start = Math.floor(Date.now() / 1000);
      made(id, {
        ...{ customer: a.customer, metadata: a.metadata, cancel_at_period_end: false },
        ...{ items: { data: [{ price: { id: a.recurringPriceId } }] }, current_period_end: start },
        ...(first
          ? { first: first.id, status: 'incomplete' }
          : { status: 'trialing', pending_setup_intent: card, trial_start: start }),
        ...(first ? {} : { trial_end: start + a.trialPeriodDays * 86_400 }),
      });
      return plan(id);
    },
    retrieveSubscription: plan,
    retrieveSubscriptionForCheckout: plan,
    listSubscriptionsForCustomer: async () => ({ data: [], has_more: false }),
    listOpenInvoices: async () => [],
  };
  const stripe = new Proxy(api, {
    get: (t, key) =>
      typeof key === 'symbol' || key === 'then' ? undefined : (t[key] ?? (async () => ({}))),
  });

  // Reflect.construct keeps the partial doubles untyped without a banned cast.
  const quiet = async () => undefined;
  const audit = { write: quiet, list: async () => [] };
  const fees = {
    planFor: async () => ({
      ...{ application_fee_cents: 198, head_coach_split_cents: 0, head_coach_id: null },
    }),
  };
  const settlements = {
    settleCharge: async () => ({ status: 'settled', ledger_entries: 0, transfers_enqueued: 0 }),
    settlePurchase: async () => [],
  };
  const grants: InviteGrantService = Reflect.construct(InviteGrantService, [prisma, audit]);
  const invites: InviteCodesService = Reflect.construct(InviteCodesService, [
    ...[prisma, { capture: () => undefined }, {}, audit, grants],
  ]);
  const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
  const checkout: CheckoutService = Reflect.construct(CheckoutService, [
    ...[prisma, stripe, packages, { ready: true }, fees, { evaluate: async () => ({ ok: true }) }],
  ]);
  const plans: SubscriptionCheckoutService = Reflect.construct(SubscriptionCheckoutService, [
    ...[prisma, stripe, packages, { ready: true }, fees, checkout],
  ]);
  const splits: PurchaseSplitHandlerService = Reflect.construct(PurchaseSplitHandlerService, [
    ...[prisma, stripe, {}, {}, { findDueTransfers: async () => [] }, settlements],
  ]);
  const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
  const handler: CheckoutWebhookHandlerService = Reflect.construct(CheckoutWebhookHandlerService, [
    ...[prisma, stripe, splits, undefined, undefined, fanout],
  ]);
  const billing: BillingService = Reflect.construct(BillingService, [
    ...[prisma, { capture: quiet, identify: quiet }, audit, undefined, handler],
  ]);

  const person = async (name: string, over: Json = {}) => {
    const id = randomUUID();
    const email = `${id}\u0040example.com`;
    const data = { id, supabase_id: id, email, name, role: 'student' as const, ...over };
    return prisma.user.create({ data });
  };
  type Person = Awaited<ReturnType<typeof person>>;
  const invite = (over: Json = {}) =>
    prisma.inviteCode.create({ data: { code: newCode(), coach_id: KIM, max_uses: 1, ...over } });
  /** The app's pay tap: the sheet is open, nothing is paid. The code is sent as a person types it. */
  const start = async (who: Person, package_id: string, code?: string, key = randomUUID()) => {
    const input = { package_id, idempotency_key: key, join_code: code?.toLowerCase() };
    if (package_id === ONCE) await checkout.createPaymentIntentForClient(who.id, input);
    else await plans.createSubscriptionIntent(who.id, input);
    return prisma.clientPurchase.findFirstOrThrow({
      where: { client_user_id: who.id, package_id },
      orderBy: { created_at: 'desc' },
    });
  };
  type Purchase = Awaited<ReturnType<typeof start>>;
  /** The money is there (or, on trial, the card): Stripe's notice, with an id of its own each time. */
  const notice = (p: Purchase, id = `evt_${randomUUID()}`) => {
    const sub = p.stripe_subscription_id;
    const object = objects.get(sub ?? p.stripe_payment_intent_id!)!;
    if (sub && object.trial_end) object.default_payment_method = 'pm_1';
    else objects.get(object.first ?? object.id)!.status = 'succeeded';
    const type = sub ? 'customer.subscription.updated' : 'payment_intent.succeeded';
    const data = { object: { ...object, ...(sub ? {} : { latest_charge: `ch_${object.id}` }) } };
    return billing.handleEvent({ id, type, data });
  };
  const pays = async (who: Person, package_id: string, code?: string) => {
    const p = await start(who, package_id, code);
    await notice(p);
    return p;
  };
  /** The invite as Kim's phone shows it: state and places | "Who joined". */
  const shown = async (id: string) => {
    const row = (await invites.listForCoach(KIM)).find((c) => c.id === id)!;
    const state = row.revoked ? 'Revoked' : row.accepted_at ? 'Accepted' : 'Pending';
    const names = (await invites.listRedeemersForCoach(KIM, id)).map((r) => r.name);
    return `${state} ${row.used_count}/${row.max_uses ?? 'any'} | ${names.join(', ') || 'nobody'}`;
  };
  const ledger = (who: Person) =>
    prisma.inviteRedemption.findMany({
      where: { client_user_id: who.id },
      select: { coach_id: true, invite_code_id: true, code: true, source: true, package_id: true },
    });
  /** In with Kim, and the package open. */
  const isIn = async (who: Person, p: Purchase) => {
    const user = await prisma.user.findUniqueOrThrow({ where: { id: who.id } });
    const row = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: p.id } });
    return user.coach_id === KIM && row.entitlement_active;
  };
  const line = (code: { id: string; code: string }, package_id: string) => ({
    ...{ coach_id: KIM, invite_code_id: code.id, code: code.code, source: 'invite_code' },
    package_id,
  });

  // As in production: the onboarding agreement is not asked for.
  const agreements = process.env.FEATURE_CONTRACTS_ENABLED;
  beforeAll(async () => {
    process.env.FEATURE_CONTRACTS_ENABLED = 'false';
    for (const level of ['error', 'warn', 'log'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    await person('Kim', { id: KIM, supabase_id: KIM, role: 'coach' });
    const day = (n: number) => new Date(Date.UTC(2026, 8, n));
    const sold = (id: string, n: number, over: Json) => ({
      ...{ id, coach_id: KIM, name: `Package ${n}`, amount_cents: 4900 },
      ...{ published_at: day(n), created_at: day(n), ...over },
    });
    const monthly = { billing_type: 'recurring', interval: 'month' };
    await prisma.coachPackage.createMany({
      data: [
        ...[sold(ONCE, 1, {}), sold(MONTHLY, 2, monthly)],
        ...[sold(TRIAL, 3, { ...monthly, trial_days: 14 }), sold(GIFT, 4, { amount_cents: 0 })],
      ],
    });
    await prisma.coachProfile.create({ data: { user_id: KIM, invite_code: LINK } });
    const ready = { charges_enabled: true, payouts_enabled: true, details_submitted: true };
    await prisma.connectAccount.create({
      data: { coach_user_id: KIM, stripe_account_id: `acct_${KIM}`, ...ready },
    });
  });
  afterAll(async () => {
    if (agreements === undefined) delete process.env.FEATURE_CONTRACTS_ENABLED;
    else process.env.FEATURE_CONTRACTS_ENABLED = agreements;
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  it('p1 an emailed invite: Pending while the sheet is open, Accepted with the money, and no longer revoked', async () => {
    const ben = await person('Ben');
    const sent = await invite({ intended_email: ben.email });
    const join = await invites.attachUserToCoachByCode(ben.id, sent.code);
    expect(join).toMatchObject({ coach_id: null, join: { status: 'checkout_required' } });
    const p = await start(ben, ONCE, sent.code);
    // The code as stored, not as typed; and never a source, which only free access has.
    expect(p).toMatchObject({
      source: null,
      grant_metadata: { join_code: sent.code, join_invite_code_id: sent.id },
    });
    expect([await shown(sent.id), await ledger(ben)]).toEqual(['Pending 0/1 | nobody', []]);
    await notice(p);
    expect(await isIn(ben, p)).toBe(true);
    expect(await shown(sent.id)).toBe('Accepted 1/1 | Ben');
    expect(await ledger(ben)).toEqual([line(sent, ONCE)]);
    await expect(invites.revokeForCoach(KIM, sent.id)).rejects.toMatchObject({
      status: 409,
      response: { code: 'invite_already_accepted' },
    });
  });

  it.each<[string, Json, string]>([
    ['turned off', { revoked: true, revoked_at: new Date() }, 'Revoked 1/1 | Ben'],
    ['run out', { expires_at: inDays(-1) }, 'Accepted 1/1 | Ben'],
  ])('p2 the invite was %s while Ben paid: the money wins', async (_case, data, expected) => {
    const ben = await person('Ben');
    const sent = await invite({ expires_at: inDays(1) });
    const p = await start(ben, ONCE, sent.code);
    await prisma.inviteCode.update({ where: { id: sent.id }, data });
    await notice(p);
    expect(await isIn(ben, p)).toBe(true);
    expect(await shown(sent.id)).toBe(expected);
    expect(await ledger(ben)).toEqual([line(sent, ONCE)]);
  });

  it('p3 one place, two who pay: both are in and named, the places stay at 1/1 and the first keeps the invite', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const sent = await invite();
    const [first, second] = [await start(ann, ONCE, sent.code), await start(ben, ONCE, sent.code)];
    await notice(first);
    await notice(second);
    expect([await isIn(ann, first), await isIn(ben, second)]).toEqual([true, true]);
    expect(await shown(sent.id)).toBe('Accepted 1/1 | Ann, Ben');
    expect(await prisma.inviteCode.findUnique({ where: { id: sent.id } })).toMatchObject({
      accepted_by_user_id: ann.id,
    });
    expect(await ledger(ben)).toEqual([line(sent, ONCE)]);
  });

  it('p4 the same notice twice, and two notices at once, count once', async () => {
    const [ann, ben] = [await person('Ann'), await person('Ben')];
    const sent = await invite({ max_uses: null });
    const first = await start(ann, ONCE, sent.code);
    for (let i = 0; i < 2; i += 1) await notice(first, `evt_${first.id}`);
    await notice(first);
    expect(await shown(sent.id)).toBe('Accepted 1/any | Ann');
    const second = await start(ben, ONCE, sent.code);
    const both = await Promise.allSettled([notice(second), notice(second)]);
    expect(both.map((r) => r.status)).toContain('fulfilled');
    await notice(second); // Stripe sends a refused one again
    expect(await shown(sent.id)).toBe('Accepted 2/any | Ann, Ben');
    expect(await prisma.inviteCode.findUnique({ where: { id: sent.id } })).toMatchObject({
      accepted_by_user_id: ann.id, // the first name stays
    });
    expect([await ledger(ann), await ledger(ben)].map((rows) => rows.length)).toEqual([1, 1]);
  });

  it('p5 a renewal counts nothing, nor does a plan that is paid again after a lock and brings Ben back', async () => {
    const ben = await person('Ben');
    const sent = await invite({ max_uses: null });
    const p = await pays(ben, MONTHLY, sent.code);
    objects.get(p.stripe_subscription_id!)!.current_period_end += 30 * 86_400;
    await notice(p);
    const locked = { status: 'past_due', entitlement_active: false };
    await prisma.clientPurchase.update({ where: { id: p.id }, data: locked });
    await prisma.user.update({ where: { id: ben.id }, data: { coach_id: null } });
    await notice(p);
    expect(await isIn(ben, p)).toBe(true);
    expect(await shown(sent.id)).toBe('Accepted 1/any | Ben');
    expect(await ledger(ben)).toEqual([line(sent, MONTHLY)]);
  });

  it('p6 the own link of the coach: the ledger names it as a free join does, and there is no place to take', async () => {
    const ben = await person('Ben');
    await pays(ben, ONCE, LINK);
    expect(await ledger(ben)).toEqual([
      { ...line({ id: '', code: LINK }, ONCE), invite_code_id: null, source: 'coach_link' },
    ]);
  });

  it('p7 a client who has a coach, at the start or by the time the money is there, and an old purchase without a code write nothing', async () => {
    const [ann, ben, cam] = [
      ...[await person('Ann', { coach_id: KIM }), await person('Ben'), await person('Cam')],
    ];
    const sent = await invite({ max_uses: null });
    const has = await start(ann, ONCE, sent.code);
    expect(has.grant_metadata).toBeNull();
    const old = await start(ben, ONCE, sent.code);
    await prisma.$executeRaw`UPDATE "ClientPurchase" SET grant_metadata = NULL WHERE id = ${old.id}`;
    const late = await start(cam, ONCE, sent.code);
    await prisma.user.update({ where: { id: cam.id }, data: { coach_id: KIM } });
    for (const p of [has, old, late]) await notice(p);
    expect([await isIn(ann, has), await isIn(ben, old), await isIn(cam, late)]).toEqual([
      ...[true, true, true],
    ]);
    expect(await shown(sent.id)).toBe('Pending 0/any | nobody');
    expect((await Promise.all([ann, ben, cam].map(ledger))).flat()).toEqual([]);
  });

  it('p8 a plan with a free trial counts when the trial starts', async () => {
    const ben = await person('Ben');
    const sent = await invite();
    const p = await start(ben, TRIAL, sent.code);
    expect([p.trial_days, await shown(sent.id)]).toEqual([14, 'Pending 0/1 | nobody']);
    await notice(p);
    expect(await isIn(ben, p)).toBe(true);
    expect(await shown(sent.id)).toBe('Accepted 1/1 | Ben');
    expect(await ledger(ben)).toEqual([line(sent, TRIAL)]);
  });

  it.each([
    ['a payment, the sheet of the same tap', ONCE, true],
    ['a plan, the sheet of the same tap', MONTHLY, true],
    ['a plan, a new tap', MONTHLY, false],
  ])('p9 a second invite while the sheet is open (%s): it counts', async (_case, pack, same) => {
    const ben = await person('Ben');
    const [old, sent] = [await invite(), await invite()];
    const key = randomUUID();
    const before = await start(ben, pack, old.code, key);
    const p = await start(ben, pack, sent.code, same ? key : randomUUID());
    expect(p.id).toBe(before.id);
    await notice(p);
    expect([await shown(old.id), await shown(sent.id)]).toEqual([
      ...['Pending 0/1 | nobody', 'Accepted 1/1 | Ben'],
    ]);
  });

  it('p10 no rule of free access takes the paid row for one: a waiting grant, a revoke, a free claim', async () => {
    const ben = await person('Ben');
    const sent = await invite();
    const p = await pays(ben, ONCE, sent.code);
    const row = () => prisma.clientPurchase.findUniqueOrThrow({ where: { id: p.id } });
    const paid = await row();
    expect(await grants.revoke({ id: KIM, role: 'coach' }, { client_user_id: ben.id })).toEqual({
      ...{ revoked: 0, purchase_ids: [] },
    });
    const me = { id: ben.id, role: 'student', coach_id: KIM };
    const gift = await grants.claimFreePackage(me, GIFT);
    expect([gift.status, gift.purchase_id === p.id]).toEqual(['created', false]);
    expect(await row()).toEqual(paid);
    const waits = { status: GRANT_PENDING_CONSENT_STATUS, entitlement_active: false };
    await prisma.clientPurchase.update({ where: { id: p.id }, data: waits });
    expect(await grants.activatePendingGrants(ben.id, KIM)).toEqual([]);
    expect(await row()).toMatchObject({ ...waits, grant_metadata: paid.grant_metadata });
  });
});
