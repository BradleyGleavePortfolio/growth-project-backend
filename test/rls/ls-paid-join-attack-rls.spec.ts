/**
 * PAID-JOIN-INVITE-BE: coach Kim emails Ben an invite, Ben pays for the package and is in. Live on the
 * replayed migration chain, each step reads what Kim's phone shows of the invite: its state (the rule of
 * the Invites page), its places, "Who joined" and what a revoke answers. The real join, both checkouts,
 * the webhook dispatcher, the fan-out and the grant service run on the superuser connection, as the API
 * does; Stripe is a double and is never called. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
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

(DB_URL ? describe : describe.skip)('LS attack: a paid join on its invite', () => {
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

  const invited = (id: string) => prisma.inviteCode.findUniqueOrThrow({ where: { id } });
  /** Stripe sends a refused notice again, up to six times. */
  const until = async (p: Purchase) => {
    for (let i = 0; i < 6; i += 1) {
      try {
        await notice(p);
        return i;
      } catch (err) {
        if (!/deadlock|P2034|Transaction|timed out|conflict/i.test(String(err))) throw err;
      }
    }
    throw new Error('never settled');
  };

  it('a1 eight who pay at one instant, three places: all in and named, 3/3, one first name', async () => {
    const sent = await invite({ max_uses: 3 });
    const all = await Promise.all([...'ABCDEFGH'].map((n) => person(n)));
    const sheets: Purchase[] = [];
    for (const who of all) sheets.push(await start(who, ONCE, sent.code));
    const tries = await Promise.all(sheets.map(until));
    expect(await Promise.all(all.map((w, i) => isIn(w, sheets[i])))).toEqual(all.map(() => true));
    const row = await invited(sent.id);
    expect([row.used_count, all.map((w) => w.id).includes(row.accepted_by_user_id!)]).toEqual([3, true]);
    expect((await Promise.all(all.map(ledger))).map((r) => r.length)).toEqual(all.map(() => 1));
    process.stdout.write(`a1 repeats ${tries.join()}\n`);
  });

  it('a2 the fan-out fails after the count: nothing is half written, and the next notice counts once', async () => {
    const ben = await person('Ben');
    const sent = await invite();
    const p = await start(ben, ONCE, sent.code);
    const piece = await prisma.coachPackageContent.create({
      data: {
        ...{ package_id: ONCE, asset_type: 'workout_program', asset_id: randomUUID(), display_order: 1 },
        ...{ cadence_kind: 'immediate', cadence_payload: {} },
      } as any,
    });
    await expect(notice(p)).rejects.toBeDefined();
    expect([await shown(sent.id), await ledger(ben), await isIn(ben, p)]).toEqual([
      'Pending 0/1 | nobody',
      [],
      false,
    ]);
    await prisma.coachPackageContent.delete({ where: { id: piece.id } });
    await notice(p);
    expect([await shown(sent.id), (await ledger(ben)).length]).toEqual(['Accepted 1/1 | Ben', 1]);
  });

  it('a3 the invite row is gone when the money comes: in, and the ledger keeps the code', async () => {
    const ben = await person('Ben');
    const sent = await invite();
    const p = await start(ben, ONCE, sent.code);
    await prisma.inviteCode.delete({ where: { id: sent.id } });
    await notice(p);
    expect(await isIn(ben, p)).toBe(true);
    expect(await ledger(ben)).toEqual([{ ...line(sent, ONCE), invite_code_id: null }]);
  });

  it('a4 one person, two paid sheets through two invites, both notices at one instant: one join, one count', async () => {
    for (let round = 0; round < 5; round += 1) {
      const ben = await person('Ben');
      const [one, two] = [await invite(), await invite()];
      const first = await start(ben, ONCE, one.code);
      const pi = made(`pi_${randomUUID()}`, { status: 'requires_payment_method', metadata: {} });
      const { id: _id, grant_metadata: _g, ...rest } = first as Json;
      const second = await prisma.clientPurchase.create({
        data: {
          ...(rest as any),
          idempotency_key: `pi-${ben.id}-${randomUUID()}`,
          stripe_checkout_session_id: `pi-reserved-${randomUUID()}`,
          stripe_payment_intent_id: (pi as Json).id,
          checkout_terms: undefined,
          grant_metadata: { join_code: two.code, join_invite_code_id: two.id },
        },
      });
      await Promise.all([until(first), until(second)]);
      const used = [(await invited(one.id)).used_count, (await invited(two.id)).used_count];
      expect(used.reduce((a, b) => a + b)).toBe(1);
      expect((await ledger(ben)).length).toBe(1);
      expect([await isIn(ben, first), await isIn(ben, second)]).toEqual([true, true]);
    }
  });

  it('a5 the client went to another coach while the sheet was open: that coach keeps them, no invite is counted', async () => {
    const lee = await person('Lee', { role: 'coach' });
    const ben = await person('Ben');
    const sent = await invite();
    const p = await start(ben, ONCE, sent.code);
    await prisma.user.update({ where: { id: ben.id }, data: { coach_id: lee.id } });
    await notice(p);
    const now = await prisma.user.findUniqueOrThrow({ where: { id: ben.id } });
    expect([now.coach_id, await shown(sent.id), await ledger(ben)]).toEqual([
      lee.id,
      'Pending 0/1 | nobody',
      [],
    ]);
  });

  it('a6 another coach’s code is refused at the checkout and writes nothing', async () => {
    const lee = await person('Lee', { role: 'coach' });
    const ben = await person('Ben');
    const theirs = await prisma.inviteCode.create({ data: { code: newCode(), coach_id: lee.id, max_uses: 1 } });
    await expect(start(ben, ONCE, theirs.code)).rejects.toMatchObject({ status: 404 });
    // The same key through a sheet that stands: refused, and the kept code stays the first one.
    const mine = await invite();
    const key = randomUUID();
    const p = await start(ben, ONCE, mine.code, key);
    await expect(start(ben, ONCE, theirs.code, key)).rejects.toMatchObject({ status: 404 });
    await notice(p);
    expect([await shown(mine.id), (await invited(theirs.id)).used_count]).toEqual(['Accepted 1/1 | Ben', 0]);
  });

  it('a7 a free join and a paid one on the last place at one instant: never 2/1, nobody waits for ever', async () => {
    for (let round = 0; round < 5; round += 1) {
      const [ann, ben] = [await person('Ann'), await person('Ben')];
      const sent = await invite();
      const p = await start(ben, ONCE, sent.code);
      await prisma.inviteCode.update({ where: { id: sent.id }, data: { package_id: GIFT, grant_mode: 'free' } });
      const [free] = await Promise.allSettled([
        invites.attachUserToCoachByCode(ann.id, sent.code),
        until(p),
      ]);
      expect(await isIn(ben, p)).toBe(true);
      expect((await invited(sent.id)).used_count).toBe(1);
      const annIn = (await prisma.user.findUniqueOrThrow({ where: { id: ann.id } })).coach_id === KIM;
      expect(annIn).toBe(free.status === 'fulfilled');
      process.stdout.write(`a7 ${free.status} ${free.status === 'rejected' ? JSON.stringify((free.reason as any).response ?? String(free.reason)).slice(0, 160) : ''}\n`);
    }
  });

  it('a8 let go by the coach and back through a new payment: a new join in the ledger, one name', async () => {
    const ben = await person('Ben');
    const sent = await invite({ max_uses: null });
    await pays(ben, ONCE, sent.code);
    await prisma.user.update({ where: { id: ben.id }, data: { coach_id: null } });
    await pays(ben, MONTHLY, sent.code);
    expect([await shown(sent.id), (await ledger(ben)).length]).toEqual(['Accepted 2/any | Ben', 2]);
  });

  it('a9 an emailed invite cannot be paid with by somebody else, and the full one refuses the next before any payment', async () => {
    const [ben, eve] = [await person('Ben'), await person('Eve')];
    const sent = await invite({ intended_email: ben.email });
    await expect(start(eve, ONCE, sent.code)).rejects.toMatchObject({ status: 404 });
    await pays(ben, ONCE, sent.code);
    await expect(start(eve, ONCE, sent.code)).rejects.toMatchObject({ status: 404 });
    // Ben types the code again: nothing changes.
    const again = await invites.attachUserToCoachByCode(ben.id, sent.code);
    expect(again).toMatchObject({ already_attached: true });
    expect([await shown(sent.id), (await ledger(ben)).length]).toEqual(['Accepted 1/1 | Ben', 1]);
  });

  it('a10 a metadata of another shape counts nothing and never stops the money', async () => {
    for (const odd of ['text', 7, [], { source: 'x' }, { join_code: '' }, { join_invite_code_id: randomUUID() }]) {
      const ben = await person('Ben');
      const p = await start(ben, ONCE, LINK);
      await prisma.clientPurchase.update({ where: { id: p.id }, data: { grant_metadata: odd as any } });
      await notice(p);
      expect([await isIn(ben, p), await ledger(ben)]).toEqual([true, []]);
    }
  });
});
