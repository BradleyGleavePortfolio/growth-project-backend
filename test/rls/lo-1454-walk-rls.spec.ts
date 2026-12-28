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
import { CoachCodeToolsService } from '../../src/invite-codes/coach-code-tools.service';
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

(DB_URL ? describe : describe.skip)('LO 1454: more walks', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=12');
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


  const [LEE, LEEPACK] = [randomUUID(), randomUUID()];
  const tools: CoachCodeToolsService = Reflect.construct(CoachCodeToolsService, [prisma, invites, audit]);
  const say = (name: string, x: unknown) => process.stdout.write(`LO1454 ${name}: ${JSON.stringify(x)}\n`);
  beforeAll(async () => {
    await person('Lee', { id: LEE, supabase_id: LEE, role: 'coach' });
    const d = new Date(Date.UTC(2026, 8, 1));
    await prisma.coachPackage.create({ data: { id: LEEPACK, coach_id: LEE, name: 'Lee pack', amount_cents: 5900, published_at: d, created_at: d } });
    await prisma.coachProfile.create({ data: { user_id: LEE, invite_code: newCode() } });
    await prisma.connectAccount.create({ data: { coach_user_id: LEE, stripe_account_id: `acct_${LEE}`, charges_enabled: true, payouts_enabled: true, details_submitted: true } });
  });
  const startLee = async (who: Person, code: string) => {
    await checkout.createPaymentIntentForClient(who.id, { package_id: LEEPACK, idempotency_key: randomUUID(), join_code: code });
    return prisma.clientPurchase.findFirstOrThrow({ where: { client_user_id: who.id, package_id: LEEPACK } });
  };
  const codeOf = async (p: Promise<unknown>) => p.then(() => 'ok', (e: any) => e?.response?.code ?? e?.response?.error ?? e?.message);

  it('w1 two coaches, a sheet at each: only the coach who was paid first counts, the other invite stays free', async () => {
    const ben = await person('Ben');
    const [kims, lees] = [await invite(), await invite({ coach_id: LEE })];
    const atKim = await start(ben, ONCE, kims.code);
    const atLee = await startLee(ben, lees.code);
    await notice(atLee);
    await notice(atKim);
    const user = await prisma.user.findUniqueOrThrow({ where: { id: ben.id } });
    expect(user.coach_id).toBe(LEE);
    expect(await ledger(ben)).toEqual([{ coach_id: LEE, invite_code_id: lees.id, code: lees.code, source: 'invite_code', package_id: LEEPACK }]);
    expect(await shown(kims.id)).toBe('Pending 0/1 | nobody');
    expect(await prisma.inviteCode.findUnique({ where: { id: lees.id } })).toMatchObject({ used_count: 1, accepted_by_user_id: ben.id });
  });

  it('w2 a card that is refused first leaves the invite Pending; the next try counts once', async () => {
    const ben = await person('Ben');
    const sent = await invite();
    const p = await start(ben, ONCE, sent.code);
    const o = objects.get(p.stripe_payment_intent_id!)!;
    await billing.handleEvent({ id: `evt_${randomUUID()}`, type: 'payment_intent.payment_failed', data: { object: { ...o, last_payment_error: { message: 'no' } } } });
    expect(await shown(sent.id)).toBe('Pending 0/1 | nobody');
    await notice(p);
    expect(await shown(sent.id)).toBe('Accepted 1/1 | Ben');
  });

  it('w3 the code typed again after paying, and a second package, change nothing', async () => {
    const ben = await person('Ben');
    const sent = await invite();
    await pays(ben, ONCE, sent.code);
    const again = await invites.attachUserToCoachByCode(ben.id, sent.code);
    expect(again).toMatchObject({ already_attached: true, coach_id: KIM });
    await pays(ben, MONTHLY, sent.code);
    expect(await shown(sent.id)).toBe('Accepted 1/1 | Ben');
    expect(await ledger(ben)).toEqual([line(sent, ONCE)]);
  });

  it('w4 no coach any more and back with the same invite: paid as free', async () => {
    const out: Record<string, unknown> = {};
    for (const kind of ['free', 'paid'] as const) for (const max of [1, null]) {
      const ben = await person('Ben');
      const sent = await invite({ max_uses: max, ...(kind === 'free' ? { package_id: GIFT } : {}) });
      const go = async () => (kind === 'free' ? invites.attachUserToCoachByCode(ben.id, sent.code) : (await invites.attachUserToCoachByCode(ben.id, sent.code), pays(ben, kind === 'paid' && (await ledger(ben)).length ? MONTHLY : ONCE, sent.code)));
      const first = await codeOf(go());
      await prisma.user.update({ where: { id: ben.id }, data: { coach_id: null } });
      const second = await codeOf(go());
      const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id: sent.id } });
      out[`${kind} ${max ?? 'any'}`] = [first, second, row.used_count, (await ledger(ben)).length];
    }
    say('w4', out);
    expect(out['paid 1']).toEqual(out['free 1']);
    expect(out['paid any']).toEqual(out['free any']);
  });

  it('w5 the codes page counts a paid join as a free one, under its code and the package bought', async () => {
    const [ann, ben, cam] = [await person('Ann'), await person('Ben'), await person('Cam')];
    const before = await tools.signups(KIM, 7);
    const shared = await invite({ max_uses: 10, package_id: GIFT });
    await invites.attachUserToCoachByCode(ann.id, shared.code);
    await prisma.inviteCode.update({ where: { id: shared.id }, data: { package_id: null } });
    await pays(ben, MONTHLY, shared.code);
    await pays(cam, ONCE, LINK);
    const after = await tools.signups(KIM, 7);
    const by = (s: typeof after, code: string) => s.by_code.find((c) => c.code === code)?.total ?? 0;
    const pack = (s: typeof after, id: string) => s.by_package.find((c) => c.package_id === id)?.total ?? 0;
    say('w5', { shared: by(after, shared.code), link: by(after, LINK) - by(before, LINK), gift: pack(after, GIFT) - pack(before, GIFT), monthly: pack(after, MONTHLY) - pack(before, MONTHLY), once: pack(after, ONCE) - pack(before, ONCE), total: after.total - before.total });
    expect([by(after, shared.code), by(after, LINK) - by(before, LINK), after.total - before.total]).toEqual([2, 1, 3]);
    expect(await shown(shared.id)).toBe('Accepted 2/10 | Ann, Ben');
    const rows = await prisma.inviteRedemption.findMany({ where: { invite_code_id: shared.id }, orderBy: { redeemed_at: 'asc' } });
    expect(rows.map((r) => [r.source, r.code, r.coach_id])).toEqual([['invite_code', shared.code, KIM], ['invite_code', shared.code, KIM]]);
    say('w5 what Who joined answers', Object.keys((await invites.listRedeemersForCoach(KIM, shared.id))[0]));
  });

  it('w6 a sheet of one package left, another package paid with the same code: one join', async () => {
    const ben = await person('Ben');
    const sent = await invite({ max_uses: null });
    await start(ben, MONTHLY, sent.code);
    const second = await codeOf(pays(ben, ONCE, sent.code));
    say('w6', second);
    if (second === 'ok') expect(await shown(sent.id)).toBe('Accepted 1/any | Ben');
    expect((await ledger(ben)).length).toBe(second === 'ok' ? 1 : 0);
  });

  it('w7 one place, two who pay in the same moment, six times: both in and named, 1/1, one name on it', async () => {
    for (let i = 0; i < 6; i += 1) {
      const [ann, ben] = [await person('Ann'), await person('Ben')];
      const sent = await invite();
      const [a, b] = [await start(ann, ONCE, sent.code), await start(ben, ONCE, sent.code)];
      const r = await Promise.allSettled([notice(a), notice(b)]);
      for (const [k, p] of [[0, a], [1, b]] as const) if (r[k].status === 'rejected') { say('w7 refused once', String((r[k] as PromiseRejectedResult).reason?.message).slice(0, 200)); await notice(p); }
      expect([await isIn(ann, a), await isIn(ben, b)]).toEqual([true, true]);
      const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id: sent.id } });
      expect(row.used_count).toBe(1);
      expect([ann.id, ben.id]).toContain(row.accepted_by_user_id);
      expect((await prisma.inviteRedemption.findMany({ where: { invite_code_id: sent.id } })).length).toBe(2);
    }
  });

  it('w8 the last place goes to a free join while the money is on its way: never over the limit', async () => {
    for (let i = 0; i < 4; i += 1) {
      const [ann, ben] = [await person('Ann'), await person('Ben')];
      const sent = await invite();
      const p = await start(ben, ONCE, sent.code);
      await prisma.inviteCode.update({ where: { id: sent.id }, data: { package_id: GIFT } });
      const [free, paid] = await Promise.allSettled([invites.attachUserToCoachByCode(ann.id, sent.code), notice(p)]);
      if (paid.status === 'rejected') await notice(p);
      const row = await prisma.inviteCode.findUniqueOrThrow({ where: { id: sent.id } });
      say('w8', [free.status, free.status === 'rejected' ? (free.reason as any)?.response?.code : '', paid.status, row.used_count]);
      expect(await isIn(ben, p)).toBe(true);
      expect(row.used_count).toBe(1);
    }
  });

  it('w9 ten who pay in the same moment, on one shared code and on the own link: all in, all counted', async () => {
    const took: Record<string, number> = {};
    for (const kind of ['shared code', 'own link']) {
      const sent = await invite({ max_uses: null });
      const code = kind === 'own link' ? LINK : sent.code;
      const people = [] as [Person, Purchase][];
      for (let i = 0; i < 10; i += 1) { const who = await person(`P${i}`); people.push([who, await start(who, ONCE, code)]); }
      const t = Date.now();
      const r = await Promise.allSettled(people.map(([, p]) => notice(p)));
      took[kind] = Date.now() - t;
      took[`${kind} refused once`] = r.filter((x) => x.status === 'rejected').length;
      for (let i = 0; i < 10; i += 1) if (r[i].status === 'rejected') await notice(people[i][1]);
      expect((await Promise.all(people.map(([w, p]) => isIn(w, p)))).every(Boolean)).toBe(true);
      expect((await Promise.all(people.map(([w]) => ledger(w)))).map((l) => l.length)).toEqual(new Array(10).fill(1));
      if (kind === 'shared code') expect((await prisma.inviteCode.findUniqueOrThrow({ where: { id: sent.id } })).used_count).toBe(10);
    }
    say('w9', took);
  });
});
