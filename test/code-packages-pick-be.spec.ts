// CODE-PACKAGES-PICK-BE (#ALM-E109) — a client who enters a coach's code
// sees ALL that coach's paid packages and picks one. A paid join answer
// (checkout_required) keeps `package` (the default: the code's usable pick,
// else the coach's oldest usable package) and adds `options`: every usable
// paid package of that coach, the default first, then oldest first, each
// quoted for THIS client. Both join checkouts take any listed package for
// that code (listed = accepted). Free and prepaid joins stay on the grant
// path with no `options`; the house coach takes the same path. These specs
// run the real attach path, the real join checkouts and a mock Stripe, on
// the world of test/joinquote-144-join-quote.spec.ts.
import { ConflictException, Logger, NotFoundException } from '@nestjs/common';
import type { CoachPackage, ConnectCustomer } from '@prisma/client';
import { CheckoutService, quoteEach } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { keyOtherPlan } from '../src/checkout/subscription-errors';
import { reservedMarker, retryMarker } from '../src/checkout/subscription-plan';
import { InviteCodesService, paidJoinAllowed } from '../src/invite-codes/invite-codes.service';
import { ClientPackagesController } from '../src/packages/packages.controller';
import { TrialCheckoutCapability } from '../src/packages/trials/trial-checkout-capability';
import { type TrialOffer, TrialUsageService } from '../src/packages/trials/trial-usage.service';
import {
  makeCheckoutHelpers,
  makeFakePrisma,
  makeFakeStripe,
  matchWhere,
} from './support/b-recur-fakes';
import { makeTrialUsageTable, stub } from './utils/trial-fakes';

const CLIENT = '11111111-1111-4111-8111-111111111111';
const COACH = '22222222-2222-4222-8222-222222222222';
const OTHER_COACH = '55555555-5555-4555-8555-555555555555';
const KEY = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const LINK = 'GP-SAMLNK'; // the coach's link (CoachProfile code, no package of its own)
const ROW = 'GP-ROW001'; // a per-row invite code
const DAY = 86_400_000;
const NOW = new Date('2026-10-14T17:30:00.000Z');
const iso = (ms: number) => new Date(NOW.getTime() + ms).toISOString();
const MONTH_ON = '2026-11-14T17:30:00.000Z';

function pkg(id: string, created: string, over: Record<string, unknown> = {}): CoachPackage {
  return stub<CoachPackage>({
    id,
    coach_id: COACH,
    name: `Plan ${id}`,
    description: null,
    amount_cents: 4900,
    currency: 'usd',
    billing_type: 'recurring',
    interval: 'month',
    interval_count: 1,
    recurring_amount_cents: null,
    recurring_interval: null,
    recurring_interval_count: null,
    recurring_stripe_price_id: null,
    stripe_price_id: null,
    duration_periods: null,
    trial_days: 0,
    is_active: true,
    archived_at: null,
    published_at: new Date('2026-09-01'),
    requires_contract: false,
    contract_template_id: null,
    created_at: new Date(created),
    ...over,
  });
}
// Coach C: three usable paid packages, P1 the oldest.
const P1 = pkg('p1-monthly', '2026-01-01');
const P2 = pkg('p2-once', '2026-02-01', {
  billing_type: 'one_time',
  interval: null,
  amount_cents: 9900,
});
const P3 = pkg('p3-trial', '2026-03-01', { trial_days: 14 });
// ...and the rest of the coach's packages, none of them a paid join option.
const ARCHIVED = pkg('p-archived', '2025-10-01', { archived_at: new Date('2026-09-02') });
const INACTIVE = pkg('p-inactive', '2025-11-01', { is_active: false });
const DRAFT = pkg('p-draft', '2025-12-01', { published_at: null });
const GATED = pkg('p-gated', '2026-01-15', {
  requires_contract: true,
  contract_template_id: 'ct-1',
});
const FREE = pkg('p-free', '2026-04-01', {
  billing_type: 'one_time',
  interval: null,
  amount_cents: 0,
});
const THEIRS = pkg('p-theirs', '2025-01-01', { coach_id: OTHER_COACH, amount_cents: 1500 });
// Seeded out of age order, so only the read's order can put P1 first.
const ALL = [P3, FREE, ARCHIVED, P1, GATED, INACTIVE, P2, DRAFT];

/** Prisma's orderBy, each key in the direction it asks (C1 on b#1297: a reversed read must show). */
const byOrder = (orderBy: object | object[]) => (a: CoachPackage, b: CoachPackage) => {
  for (const [key, dir] of [orderBy].flat().flatMap((o) => Object.entries(o))) {
    const x: unknown = Reflect.get(a, key);
    const y: unknown = Reflect.get(b, key);
    const c =
      x instanceof Date && y instanceof Date
        ? x.getTime() - y.getTime()
        : String(x).localeCompare(String(y));
    if (c !== 0) return dir === 'desc' ? -c : c;
  }
  return 0;
};
const quoteOf = (due: number, next: string | null, trialEnd: string | null) => ({
  due_today_cents: due,
  currency: 'usd',
  first_charge_at: next,
  trial_end: trialEnd,
});
const QUOTE = {
  [P1.id]: quoteOf(4900, MONTH_ON, null),
  [P2.id]: quoteOf(9900, null, null),
  [P3.id]: quoteOf(0, iso(14 * DAY), iso(14 * DAY)),
};

/** The answer's `options`, read by key (this spec compiles at the base, before the key exists). */
function optionsOf(
  join: object | null | undefined,
): Array<{ id: string; quote: unknown }> | undefined {
  const value: unknown = join ? Reflect.get(join, 'options') : undefined;
  return Array.isArray(value) ? value : undefined;
}
const ids = (join: object | null | undefined) => optionsOf(join)?.map((o) => o.id);

/** One coach C, a coachless client, C's link and one row code; the package reads behave as Prisma. */
function world(
  rows: CoachPackage[],
  code: Record<string, unknown> = {},
  link: Record<string, unknown> = {},
) {
  const prisma = makeFakePrisma();
  prisma.packageTrialUsage = makeTrialUsageTable();
  prisma._users.push(
    { id: CLIENT, email: `${CLIENT}-email`, name: 'Client', role: 'student', coach_id: null },
    { id: COACH, email: 'coach-email', name: 'Sam Rivera', role: 'coach', coach_id: null },
    { id: OTHER_COACH, email: 'other-email', name: 'Alex', role: 'coach', coach_id: null },
  );
  prisma._packages.push(...[...rows, THEIRS].map((r) => ({ ...r })));
  prisma._accounts.push({
    coach_user_id: COACH,
    stripe_account_id: 'acct_coach',
    charges_enabled: true,
    payouts_enabled: true,
    details_submitted: true,
    disabled_reason: null,
    deauthorized_at: null,
  });
  const codes: Array<Record<string, any>> = [
    {
      id: 'row-1',
      code: ROW,
      coach_id: COACH,
      revoked: false,
      expires_at: null,
      max_uses: null,
      used_count: 0,
      intended_email: null,
      package_id: null,
      grant_mode: 'none',
      ...code,
    },
  ];
  const role = (id: string) => prisma._users.find((u: { id: string }) => u.id === id)?.role;
  prisma.user.updateMany = jest.fn(async ({ where, data }: any) => {
    const hits = prisma._users.filter((u: any) => matchWhere(u, where));
    for (const u of hits) Object.assign(u, data);
    return { count: hits.length };
  });
  prisma.coachProfile = {
    findUnique: jest.fn(async ({ where }: any) =>
      where.invite_code === LINK
        ? {
            user_id: COACH,
            invite_code: LINK,
            invite_code_package_id: null,
            invite_code_grant_mode: 'none',
            ...link,
            user: { id: COACH, role: role(COACH) },
          }
        : null,
    ),
  };
  prisma.inviteCode = {
    findUnique: jest.fn(async ({ where }: any) => {
      const c = codes.find((x) => (where.code ? x.code === where.code : x.id === where.id));
      return c ? { ...c, coach: { id: c.coach_id, name: 'Sam', role: role(c.coach_id) } } : null;
    }),
    updateMany: jest.fn(async ({ where, data }: any) => {
      const hits = codes.filter((c) => c.id === where.id);
      for (const c of hits) {
        if (data.used_count) c.used_count += data.used_count.increment;
        else Object.assign(c, data);
      }
      return { count: hits.length };
    }),
  };
  prisma.coachSubscription = { findUnique: jest.fn(async () => ({ status: 'active' })) };
  // Package reads as Prisma answers them: plain keys, NOT, and orderBy in the direction it asks.
  const read = ({ where, orderBy }: any): CoachPackage[] => {
    const { NOT, ...plain } = where ?? {};
    const hits = prisma._packages.filter(
      (p: CoachPackage) => matchWhere(p, plain) && !(NOT && matchWhere(p, NOT)),
    );
    return orderBy ? [...hits].sort(byOrder(orderBy)) : hits;
  };
  prisma.coachPackage.findFirst = jest.fn(async (args: any) => read(args)[0] ?? null);
  prisma.coachPackage.findMany = jest.fn(async (args: any) => read(args));
  prisma.coachPackage.create = jest.fn(async ({ data }: any) => {
    const made = { ...pkg(`p-made-${prisma._packages.length}`, NOW.toISOString()), interval: null };
    prisma._packages.push(Object.assign(made, data));
    return made;
  });
  prisma.inviteRedemption = {
    create: jest.fn(async ({ data }: any) => ({ id: 'red-1', ...data })),
  };

  const stripe = makeFakeStripe();
  const helpers = makeCheckoutHelpers(prisma);
  helpers.ensurePriceForPackage.mockImplementation(async (p: CoachPackage) => `price_one_${p.id}`);
  helpers.ensureRecurringPriceForPackage.mockImplementation(
    async (p: CoachPackage) => `price_rec_${p.id}`,
  );
  const packages = {
    getById: jest.fn(
      async (id: string) => prisma._packages.find((p: CoachPackage) => p.id === id) ?? null,
    ),
  };
  const feePolicy = {
    planFor: jest.fn(async () => ({
      application_fee_cents: 98,
      head_coach_split_cents: 0,
      head_coach_id: null,
    })),
  };
  const piStripe: any = {
    createPaymentIntent: jest.fn(async () => ({ id: 'pi_1', client_secret: 'pi_1_secret' })),
    createEphemeralKey: jest.fn(async () => ({ secret: 'ek_1' })),
  };
  type PiDeps = ConstructorParameters<typeof CheckoutService>;
  const oneTime = new CheckoutService(
    prisma,
    stub<PiDeps[1]>(piStripe),
    stub<PiDeps[2]>(packages),
    stub<PiDeps[3]>({ ready: true }),
    stub<PiDeps[4]>(feePolicy),
    stub<PiDeps[5]>({ evaluate: jest.fn(async () => ({ ok: true })) }),
  );
  jest
    .spyOn(oneTime, 'ensureCustomer')
    .mockResolvedValue(stub<ConnectCustomer>({ stripe_customer_id: 'cus_1' }));
  type SubDeps = ConstructorParameters<typeof SubscriptionCheckoutService>;
  const capability = new TrialCheckoutCapability();
  const subscriptions = new SubscriptionCheckoutService(
    prisma,
    stripe,
    stub<SubDeps[2]>(packages),
    stub<SubDeps[3]>({ ready: true }),
    stub<SubDeps[4]>(feePolicy),
    // PACKAGE-PAY-GUARD-BE: as in the app, payment-intent reads a subscription attempt through
    // the subscription checkout (useSubscriptionRead).
    stub<SubDeps[5]>({
      ...helpers,
      useSubscriptionRead: oneTime.useSubscriptionRead.bind(oneTime),
    }),
    capability,
  );

  const trials = new TrialUsageService(prisma, capability);
  const grants = {
    joinGrantActive: jest.fn(async () => true),
    grantForJoinTx: jest.fn(async () => ({ status: 'created', purchase_id: 'cp-grant' })),
    grantForAttachedCode: jest.fn(async () => ({ status: 'already_active', purchase_id: 'cp-g' })),
    flushAfterCommit: jest.fn(),
    unpaidPlanBeside: jest.fn(async () => null), // no payment is open
  };
  type InvDeps = ConstructorParameters<typeof InviteCodesService>;
  const invites = new InviteCodesService(
    prisma,
    stub<InvDeps[1]>({ capture: jest.fn() }),
    stub<InvDeps[2]>({}),
    stub<InvDeps[3]>({ write: jest.fn() }),
    stub<InvDeps[4]>(grants),
    trials,
  );
  /** POST /auth/attach-invite-code (every accept point runs this attach). */
  const join = (joinCode: string, who = CLIENT) => invites.attachUserToCoachByCode(who, joinCode);
  /** The join screen's "Continue to payment": subscription-intent (renewing) or payment-intent (one-time). */
  const checkout = (p: CoachPackage, joinCode: string | undefined) =>
    p.billing_type === 'one_time'
      ? oneTime.createPaymentIntentForClient(CLIENT, {
          package_id: p.id,
          idempotency_key: KEY,
          join_code: joinCode,
        })
      : subscriptions.createSubscriptionIntent(CLIENT, {
          package_id: p.id,
          idempotency_key: KEY,
          join_code: joinCode,
        });
  /** The checkout gate itself, for this client and this code. */
  const gate = async (p: Pick<CoachPackage, 'id' | 'coach_id'>, joinCode: string | undefined) =>
    !!(await paidJoinAllowed(prisma, { email: `${CLIENT}-email` }, p, joinCode));
  const offers = jest.spyOn(trials, 'offersForClient');
  return {
    prisma,
    stripe,
    piStripe,
    invites,
    join,
    checkout,
    gate,
    offers,
    trials,
    subscriptions,
    grants,
  };
}

beforeEach(() => {
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'setTimeout', 'setInterval', 'queueMicrotask'],
  });
  jest.setSystemTime(NOW);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

describe('CODE-PACKAGES-PICK-BE — a paid join lists every usable paid package of the coach', () => {
  it.each([LINK, ROW])(
    't1 %s: options [P1, P2, P3], the default first, each quoted for this client',
    async (joinCode) => {
      const w = world(ALL);
      const res = await w.join(joinCode);
      expect(res).toMatchObject({
        coach_id: null,
        join: {
          status: 'checkout_required',
          grant_mode: 'none',
          package: { id: P1.id, quote: QUOTE[P1.id] },
        },
      });
      expect(ids(res.join)).toEqual([P1.id, P2.id, P3.id]);
      const options = optionsOf(res.join) ?? [];
      expect(options[0]).toEqual(res.join?.package);
      for (const o of options) expect(o).toMatchObject({ is_free: false, quote: QUOTE[o.id] });
    },
  );

  it.each([
    ['P1', P1],
    ['P2', P2],
    ['P3', P3],
  ])('t2 both checkouts take %s for that code', async (_n, p) => {
    const w = world(ALL);
    await expect(w.gate(p, LINK)).resolves.toBe(true);
    await expect(w.gate(p, ROW)).resolves.toBe(true);
    await expect(w.checkout(p, LINK)).resolves.toBeDefined();
    if (p.billing_type === 'one_time') {
      expect(w.piStripe.createPaymentIntent.mock.calls[0][0]).toMatchObject({
        amount: 9900,
        currency: 'usd',
      });
    } else {
      expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
      expect(w.stripe.createSubscription.mock.calls[0][0].recurringPriceId).toContain(p.id);
    }
  });

  it('t3 refusals as today: nothing else is bought through a code', async () => {
    const w = world(ALL);
    for (const p of [ARCHIVED, INACTIVE, DRAFT, GATED, FREE, THEIRS]) {
      await expect(w.gate(p, LINK)).resolves.toBe(false);
      await expect(w.gate(p, ROW)).resolves.toBe(false);
    }
    // The gate reads the package row: a caller's coach_id never makes another coach's package one.
    await expect(w.gate({ id: THEIRS.id, coach_id: COACH }, LINK)).resolves.toBe(false);
    await expect(w.checkout(GATED, LINK)).rejects.toBeInstanceOf(NotFoundException);
    await expect(w.checkout(THEIRS, LINK)).rejects.toBeInstanceOf(NotFoundException);
    await expect(w.checkout(FREE, LINK)).rejects.toBeInstanceOf(NotFoundException);
    await expect(w.checkout(ARCHIVED, LINK)).rejects.toBeInstanceOf(NotFoundException);
    // No code, a bad code, or a code that does not take this client: refused for every package.
    for (const p of [P1, P2, P3]) {
      await expect(w.gate(p, undefined)).resolves.toBe(false);
      await expect(w.gate(p, 'GP-NOPE00')).resolves.toBe(false);
      await expect(w.checkout(p, undefined)).rejects.toBeInstanceOf(NotFoundException);
    }
    for (const over of [
      { expires_at: new Date(NOW.getTime() - DAY) },
      { intended_email: 'someone-else' },
    ]) {
      const v = world(ALL, over);
      for (const p of [P1, P2, P3]) await expect(v.gate(p, ROW)).resolves.toBe(false);
    }
  });

  it('t4 a coach with one usable paid package: options [it]', async () => {
    const w = world([P2, ARCHIVED, DRAFT, GATED, INACTIVE]);
    const res = await w.join(LINK);
    expect(res.join).toMatchObject({ status: 'checkout_required', package: { id: P2.id } });
    expect(ids(res.join)).toEqual([P2.id]);
  });

  it('t5 free, prepaid and $0 joins are granted with no options (and no paid checkout)', async () => {
    const cases: Array<[CoachPackage[], Record<string, unknown>, string, string]> = [
      [ALL, { package_id: FREE.id }, 'free', FREE.id], // a free pick beside paid ones
      [ALL, { package_id: P2.id, grant_mode: 'free' }, 'free', P2.id], // a free code
      [ALL, { package_id: P1.id, grant_mode: 'prepaid' }, 'prepaid', P1.id], // prepaid
      [
        [
          pkg('p-zero', '2025-06-01', {
            billing_type: 'one_time',
            interval: null,
            amount_cents: 0,
          }),
          P1,
          P2,
        ],
        {},
        'free',
        'p-zero',
      ], // $0 oldest
    ];
    for (const [rows, code, mode, id] of cases) {
      const w = world(rows, code);
      const res = await w.join(ROW);
      expect(res).toMatchObject({
        coach_id: COACH,
        join: { status: 'granted', grant_mode: mode, package: { id, quote: null } },
      });
      expect(res.join).not.toHaveProperty('options');
      expect(w.offers).not.toHaveBeenCalled();
      await expect(w.gate(P1, ROW)).resolves.toBe(false);
    }
  });

  it('t6 the code picked P2: options [P2, P1, P3], P2 once; an archived pick falls back to P1', async () => {
    const picked = world(ALL, { package_id: P2.id });
    const res = await picked.join(ROW);
    expect(res.join).toMatchObject({
      status: 'checkout_required',
      package: { id: P2.id, quote: QUOTE[P2.id] },
    });
    expect(ids(res.join)).toEqual([P2.id, P1.id, P3.id]);
    expect(optionsOf(res.join)?.[0]).toEqual(res.join?.package);

    const archived = world(ALL, { package_id: ARCHIVED.id });
    const back = await archived.join(ROW);
    expect(back.join).toMatchObject({ status: 'checkout_required', package: { id: P1.id } });
    expect(ids(back.join)).toEqual([P1.id, P2.id, P3.id]);
    await expect(archived.gate(ARCHIVED, ROW)).resolves.toBe(false);
  });

  it('t7 the house coach takes the same path: its one $49/mo package is options [it]', async () => {
    const before = process.env.HOUSE_COACH_USER_ID;
    process.env.HOUSE_COACH_USER_ID = COACH;
    try {
      const one = world([P1]);
      const res = await one.join(LINK);
      expect(res.join).toMatchObject({
        status: 'checkout_required',
        package: { id: P1.id, amount_cents: 4900 },
      });
      expect(ids(res.join)).toEqual([P1.id]);
      const two = world([P1, P2]);
      expect(ids((await two.join(LINK)).join)).toEqual([P1.id, P2.id]);
    } finally {
      if (before === undefined) delete process.env.HOUSE_COACH_USER_ID;
      else process.env.HOUSE_COACH_USER_ID = before;
    }
  });

  it('t8 a client who holds P3 enters the code again: granted with P3, no options, nothing to pay', async () => {
    const w = world(ALL);
    const me = w.prisma._users.find((u: { id: string }) => u.id === CLIENT);
    me.coach_id = COACH;
    w.prisma._purchases.push({
      id: 'cp-p3',
      client_user_id: CLIENT,
      coach_user_id: COACH,
      package_id: P3.id,
      entitlement_active: true,
      status: 'active',
      created_at: NOW,
    });
    const res = await w.join(LINK);
    expect(res).toMatchObject({
      coach_id: COACH,
      already_attached: true,
      join: { status: 'granted', package: { id: P3.id } },
    });
    expect(res.join).not.toHaveProperty('options');
    expect(w.offers).not.toHaveBeenCalled();
  });
});

describe("REFUND-WORDS-BE - the join answer carries the coach's own words on a plan", () => {
  // As long as a coach can save them (packages.dto.ts), the line breaks of both kinds kept.
  const WORDS = 'Weekly check-in\r\n\r\nRefunds: "Full refund" within 7 days.\n\n'.padEnd(
    1000,
    'Your plan, changed with you every week.\n',
  );
  const TOLD = pkg(P1.id, '2026-01-01', { description: WORDS });
  const SHORT = pkg(P3.id, '2026-03-01', { trial_days: 14, description: 'Two weeks to try it.' });

  it.each([LINK, ROW])(
    'w1 %s: a paid join, on its package and on each option: whole, and null without any',
    async (joinCode) => {
      expect(WORDS).toHaveLength(1000);
      const { join } = await world([TOLD, P2, SHORT]).join(joinCode);
      expect(join).toMatchObject({ status: 'checkout_required' });
      expect(optionsOf(join)).toMatchObject([
        { id: P1.id, description: WORDS },
        { id: P2.id, description: null },
        { id: P3.id, description: 'Two weeks to try it.' },
      ]);
      // The whole view: the words are all that is new.
      expect(join?.package).toEqual({
        id: P1.id,
        name: `Plan ${P1.id}`,
        description: WORDS,
        amount_cents: 4900,
        currency: 'usd',
        billing_type: 'recurring',
        interval: 'month',
        interval_count: 1,
        recurring_amount_cents: null,
        recurring_interval: null,
        recurring_interval_count: null,
        duration_periods: null,
        trial_days: 0,
        is_free: false,
        quote: QUOTE[P1.id],
      });
    },
  );

  it.each(['free', 'prepaid'])('w2 a %s code: the plan it gives', async (grant_mode) => {
    const told = await world([TOLD, P2], { package_id: P1.id, grant_mode }).join(ROW);
    expect(told.join).toMatchObject({
      status: 'granted',
      grant_mode,
      package: { id: P1.id, description: WORDS },
    });
    const none = await world([TOLD, P2], { package_id: P2.id, grant_mode }).join(ROW);
    expect(none.join?.package).toMatchObject({ id: P2.id, description: null });
  });

  it('w3 a client who holds a plan enters the code again: the words of the plan held', async () => {
    const w = world([P2, SHORT]);
    Object.assign(w.prisma._users[0], { coach_id: COACH });
    w.prisma._purchases.push({
      id: 'cp-held',
      client_user_id: CLIENT,
      coach_user_id: COACH,
      package_id: P3.id,
      status: 'active',
      entitlement_active: true,
      access_expires_at: null,
      dunning: null,
      created_at: new Date('2026-09-10'),
    });
    expect((await w.join(LINK)).join).toMatchObject({
      status: 'granted',
      package: { id: P3.id, description: 'Two weeks to try it.' },
    });
  });

  it('w4 what a code answers to a person without an account carries none of them', async () => {
    const { invites } = world([TOLD, P2], { package_id: P1.id });
    for (const code of [LINK, ROW]) {
      const answers = [
        await invites.previewCode(code),
        await invites.validate(code),
        await invites.acceptByToken(code),
      ];
      expect(JSON.stringify(answers)).not.toMatch(/Refunds|description/);
    }
  });
});

// CODE-PACKAGES-FOLLOWUP-BE (C3 and N3 of the LS AUDIT on b#1297) — one package whose quote throws
// (a cadence that overflows a date; the DTO checks only that the count is at least 1) is left out
// of a paid join's options and of the coached package list, so the coach's other packages still
// answer. The join's own package keeps today's rule. Payment-intent refuses a key that started
// another package, as subscription-intent already does.
describe('CODE-PACKAGES-FOLLOWUP-BE — one malformed package never breaks the rest', () => {
  // The LS probe: year x 1,000,000 makes chargeQuote throw RangeError (Invalid time value).
  const BAD = pkg('p-bad-cadence', '2026-01-20', { interval: 'year', interval_count: 1_000_000 });
  const quiet = () => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const warnedAbout = (warn: ReturnType<typeof quiet>, id: string) =>
    warn.mock.calls.map(([m]) => String(m)).filter((m) => m.includes(id));

  it.each([LINK, ROW])(
    'q1 %s: a new paid join answers with the two good options and no error',
    async (joinCode) => {
      const w = world([P1, BAD, P2]);
      const warn = quiet();
      const res = await w.join(joinCode);
      expect(res).toMatchObject({
        coach_id: null,
        join: { status: 'checkout_required', package: { id: P1.id, quote: QUOTE[P1.id] } },
      });
      expect(ids(res.join)).toEqual([P1.id, P2.id]);
      expect(optionsOf(res.join)?.[1]).toMatchObject({ is_free: false, quote: QUOTE[P2.id] });
      // One warning line, naming the package id only (no client or coach).
      const lines = warnedAbout(warn, BAD.id);
      expect(lines).toHaveLength(1);
      expect(lines[0]).not.toContain(CLIENT);
      expect(lines[0]).not.toContain(COACH);
    },
  );

  it('q2 a re-entry that holds no listed package: the same answer, no error', async () => {
    const w = world([P1, BAD, P2]);
    const me = w.prisma._users.find((u: { id: string }) => u.id === CLIENT);
    me.coach_id = COACH;
    quiet();
    const res = await w.join(LINK);
    expect(res).toMatchObject({
      coach_id: COACH,
      already_attached: true,
      join: { status: 'checkout_required', package: { id: P1.id, quote: QUOTE[P1.id] } },
    });
    expect(ids(res.join)).toEqual([P1.id, P2.id]);
  });

  it('q3 the coached package list returns the good rows and leaves out the bad one', async () => {
    const w = world([P1, BAD, P2]);
    const me = w.prisma._users.find((u: { id: string }) => u.id === CLIENT);
    me.coach_id = COACH;
    type Deps = ConstructorParameters<typeof ClientPackagesController>;
    const listed = [P2, BAD, P1]; // listPublicForCoach answers newest first
    const catalog = new ClientPackagesController(
      stub<Deps[0]>({ listPublicForCoach: jest.fn(async () => listed) }),
      stub<Deps[1]>(w.prisma),
      w.trials,
    );
    const warn = quiet();
    const res = await catalog.list(
      stub<Parameters<ClientPackagesController['list']>[0]>({
        user: { id: CLIENT, coach_id: COACH },
      }),
    );
    expect(res.packages.map((p) => p.id)).toEqual([P2.id, P1.id]);
    expect(res.packages.map((p) => p.quote)).toEqual([QUOTE[P2.id], QUOTE[P1.id]]);
    expect(warnedAbout(warn, BAD.id)).toHaveLength(1);
  });

  it("q4 only the join's own package is bad: the answer is exactly main's (pinned; a follow-up)", async () => {
    const OLDEST = pkg('p-bad-oldest', '2025-12-15', {
      interval: 'year',
      interval_count: 1_000_000,
    });
    const cases: Array<[CoachPackage[], Record<string, unknown>, string]> = [
      [[OLDEST, P1, P2], {}, LINK], // the oldest usable package is the default
      [[OLDEST, P1, P2], {}, ROW],
      [[P1, BAD, P2], { package_id: BAD.id }, ROW], // the code picked it
    ];
    for (const [rows, code, joinCode] of cases) {
      await expect(world(rows, code).join(joinCode)).rejects.toBeInstanceOf(RangeError);
    }
  });

  it('q6 payment-intent: a key that started another package is refused as on subscription-intent; the same package replays', async () => {
    const P4 = pkg('p4-once', '2026-02-10', {
      billing_type: 'one_time',
      interval: null,
      amount_cents: 1900,
    });
    const w = world([P1, P2, P3, P4]);
    const refusal = keyOtherPlan();
    const refusedWith = async (p: Promise<unknown>) => {
      const err: unknown = await p.then(
        () => null,
        (e: unknown) => e,
      );
      expect(err).toBeInstanceOf(ConflictException);
      expect((err as ConflictException).getResponse()).toEqual(refusal.getResponse());
    };
    // subscription-intent today: the key that started P1 never starts P3.
    await w.checkout(P1, LINK);
    await refusedWith(w.checkout(P3, LINK));
    // payment-intent: the same.
    const first = await w.checkout(P2, LINK);
    await refusedWith(w.checkout(P4, LINK));
    // The same key for the same package still replays, with no second PaymentIntent.
    await expect(w.checkout(P2, LINK)).resolves.toEqual(first);
    expect(w.piStripe.createPaymentIntent).toHaveBeenCalledTimes(1);
  });
});

// MONEY-FOLLOWUP-BE (#ALM-E130, #ALM-E128 item 23) — the should-fix items the checkers of b#1305 and
// b#1306 left on the paths clients pay through. F1 (LS-1305-1 C1, LO-1305-1 N2): only the date
// overflow (RangeError) is left out of the two lists, with its class on the warning line; any other
// error in a row's quote fails the answer, as before b#1305. F2 (LS-1305-1 N1): payment-intent's key
// check sits above the finished-payment answer. F3 (LS-1305-1 N2): the id tie-break of the join's
// reads. F5 (b#1305 follow-up 6) and F6: when two packages raced for one key, the loser never gets
// the other package's payment, on payment-intent and on subscription-intent's waits.
describe('MONEY-FOLLOWUP-BE — a quote bug shows, and one key never pays for two packages', () => {
  const BAD = pkg('p-bad-cadence', '2026-01-20', { interval: 'year', interval_count: 1_000_000 });
  const P4 = pkg('p4-once', '2026-02-10', {
    billing_type: 'one_time',
    interval: null,
    amount_cents: 1900,
  });
  // Another package of coach C at P1's exact terms ($49 a month, no trial).
  const TWIN = pkg('p1-twin', '2026-01-05');
  const OTHER_CLIENT = '66666666-6666-4666-8666-666666666666';
  const KEY2 = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
  const LINE = 'package quote failed, left out of the list: package=';
  const quiet = () => jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const lines = (warn: ReturnType<typeof quiet>) =>
    warn.mock.calls.map(([m]) => String(m)).filter((m) => m.startsWith(LINE));
  /** What a promise settles with: its value, or the error it rejects with. */
  const settle = (p: Promise<unknown>) =>
    p.then(
      (v) => v,
      (e: unknown) => e,
    );
  const expectKeyOtherPlan = (got: unknown) => {
    expect(got).toBeInstanceOf(ConflictException);
    expect((got as ConflictException).getResponse()).toEqual(keyOtherPlan().getResponse());
  };
  /** P2's trial offer for this client reads with a TypeError: a stand-in for a later bug in a quote. */
  const brokenOffer = (w: ReturnType<typeof world>) =>
    w.offers.mockImplementation(async (...args) => {
      const offers = await TrialUsageService.prototype.offersForClient.apply(w.trials, args);
      const broken = {
        get available(): boolean {
          throw new TypeError('a later bug');
        },
      };
      offers.set(P2.id, stub<TrialOffer>(broken));
      return offers;
    });
  /** GET /v1/clients/me/coach/packages for this client, coached by C, whose read answers `listed`. */
  const coachedList = (w: ReturnType<typeof world>, listed: CoachPackage[]) => {
    const me = w.prisma._users.find((u: { id: string }) => u.id === CLIENT);
    me.coach_id = COACH;
    type Deps = ConstructorParameters<typeof ClientPackagesController>;
    const catalog = new ClientPackagesController(
      stub<Deps[0]>({ listPublicForCoach: jest.fn(async () => listed) }),
      stub<Deps[1]>(w.prisma),
      w.trials,
    );
    return catalog.list(
      stub<Parameters<ClientPackagesController['list']>[0]>({
        user: { id: CLIENT, coach_id: COACH },
      }),
    );
  };

  it.each([
    ['TypeError', new TypeError('a later bug')],
    ['plain Error', new Error('a later bug')],
  ])('F1 quoteEach rethrows a %s from a row quote; no row is left out quietly', (_n, err) => {
    const warn = quiet();
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const quoteOf = (r: { id: string }) => {
      if (r.id === 'b') throw err;
      return null;
    };
    expect(() => quoteEach(rows, quoteOf)).toThrow(err);
    expect(lines(warn)).toEqual([]);
  });

  it('F1 quoteEach still leaves out a RangeError row; its one warning line names the class', () => {
    const warn = quiet();
    const rows = [{ id: 'a' }, { id: 'b' }, { id: 'c' }];
    const out = quoteEach(rows, (r) => {
      if (r.id === 'b') throw new RangeError('Invalid time value');
      return QUOTE[P1.id];
    });
    expect(out.map((o) => o.row.id)).toEqual(['a', 'c']);
    expect(lines(warn)).toEqual([`${LINE}b error=RangeError`]);
  });

  it.each(['the paid join', 'the coached list'])(
    'F1 through %s: a TypeError in another package quote fails the answer, never a shorter list',
    async (route) => {
      const w = world([P1, P2, P3]);
      brokenOffer(w);
      const warn = quiet();
      const answer = route === 'the paid join' ? w.join(LINK) : coachedList(w, [P3, P2, P1]);
      await expect(answer).rejects.toBeInstanceOf(TypeError);
      expect(lines(warn)).toEqual([]);
    },
  );

  it.each(['the paid join', 'the coached list'])(
    'F1 through %s: the date overflow is still left out, with RangeError and no person on the line',
    async (route) => {
      const w = world([P1, BAD, P2]);
      const warn = quiet();
      const answer =
        route === 'the paid join'
          ? (await w.join(LINK)).join
          : { options: (await coachedList(w, [P2, BAD, P1])).packages };
      expect(ids(answer)?.sort()).toEqual([P1.id, P2.id]);
      expect(lines(warn)).toEqual([`${LINE}${BAD.id} error=RangeError`]);
    },
  );

  it('F2 payment-intent: a key whose P2 payment finished, sent again for P4, answers keyOtherPlan, not the finished answer', async () => {
    const w = world([P1, P2, P3, P4]);
    await w.checkout(P2, LINK);
    const attempt = w.prisma._purchases.find(
      (r: { idempotency_key: string }) => r.idempotency_key === `pi-${CLIENT}-${KEY}`,
    );
    Object.assign(attempt, {
      status: 'paid',
      entitlement_active: true,
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
    });
    expectKeyOtherPlan(await settle(w.checkout(P4, LINK)));
    // The same key for P2 itself still gets the finished answer.
    const done = await settle(w.checkout(P2, LINK));
    expect(done).toBeInstanceOf(ConflictException);
    expect((done as ConflictException).getResponse()).toMatchObject({
      error: 'PAYMENT_ALREADY_COMPLETE',
    });
    expect(w.piStripe.createPaymentIntent).toHaveBeenCalledTimes(1);
  });

  it("F3 two usable packages made at the same instant: the join's reads break the tie by id, ascending; the coached list keeps its read's order", async () => {
    // Older than P1, and seeded b before a, so only the reads' `id: 'asc'` can put a first.
    const TIE_A = pkg('p-tie-a', '2025-12-20');
    const TIE_B = pkg('p-tie-b', '2025-12-20');
    const rows = [TIE_B, P2, TIE_A, P1];
    // The default package (findJoinPackage, join-package.ts:88): the oldest usable, a before b.
    const link = await world(rows).join(LINK);
    expect(link.join).toMatchObject({ status: 'checkout_required', package: { id: TIE_A.id } });
    expect(ids(link.join)).toEqual([TIE_A.id, TIE_B.id, P1.id, P2.id]);
    // The options after a picked package (findJoinOptions, join-package.ts:106): a before b.
    const picked = await world(rows, { package_id: P2.id }).join(ROW);
    expect(picked.join).toMatchObject({ package: { id: P2.id } });
    expect(ids(picked.join)).toEqual([P2.id, TIE_A.id, TIE_B.id, P1.id]);
    // The coached list adds no order of its own: listPublicForCoach orders by created_at only.
    const listed = await coachedList(world(rows), [P2, TIE_B, TIE_A, P1]);
    expect(listed.packages.map((p) => p.id)).toEqual([P2.id, TIE_B.id, TIE_A.id, P1.id]);
  });

  /**
   * F5: payment-intent's race loser. The winner's reservation under this client's key is in the
   * table, but this request's pre-read ran before that INSERT landed: it loses the INSERT and waits
   * for the winner (the B-661-2 house pattern in test/checkout.service.spec.ts).
   */
  const lostRaceTo = (w: ReturnType<typeof world>, over: Record<string, unknown>) => {
    const key = `pi-${CLIENT}-${KEY}`;
    w.prisma._purchases.push({
      id: 'cp-winner',
      client_user_id: CLIENT,
      coach_user_id: COACH,
      package_id: P2.id,
      amount_cents: 9900,
      currency: 'usd',
      billing_type: 'one_time',
      stripe_checkout_session_id: 'pi_winner',
      stripe_payment_intent_id: 'pi_winner',
      stripe_customer_id: 'cus_winner',
      stripe_client_secret: 'pi_winner_secret',
      stripe_ephemeral_key: 'ek_winner',
      status: 'pending',
      entitlement_active: false,
      idempotency_key: key,
      created_at: NOW,
      ...over,
    });
    const real = w.prisma.clientPurchase.findUnique.getMockImplementation();
    let reads = 0;
    w.prisma.clientPurchase.findUnique.mockImplementation(
      async (args: { where: { idempotency_key?: string } }) =>
        args.where.idempotency_key === key && ++reads === 1 ? null : real(args),
    );
  };

  it.each([
    ['P2, and this request is for P4', P4, {}],
    ['P2 under another coach id, and this request is for P2', P2, { coach_user_id: OTHER_COACH }],
    ['P2 for another client, and this request is for P2', P2, { client_user_id: OTHER_CLIENT }],
  ])(
    "F5 payment-intent's race loser, the winner's row is %s: keyOtherPlan, never the winner's payment",
    async (_n, p, over) => {
      const w = world([P1, P2, P3, P4]);
      lostRaceTo(w, over);
      expectKeyOtherPlan(await settle(w.checkout(p, LINK)));
      expect(w.prisma.clientPurchase.create).toHaveBeenCalledTimes(1); // the lost INSERT
      expect(w.piStripe.createPaymentIntent).not.toHaveBeenCalled();
    },
  );

  it("F5 (control) payment-intent's race loser for the winner's own package still gets its payment", async () => {
    const w = world([P1, P2, P3, P4]);
    lostRaceTo(w, {});
    await expect(w.checkout(P2, LINK)).resolves.toEqual({
      client_secret: 'pi_winner_secret',
      ephemeral_key: 'ek_winner',
      customer_id: 'cus_winner',
      publishable_key: expect.any(String),
    });
    expect(w.prisma.clientPurchase.create).toHaveBeenCalledTimes(1);
    expect(w.piStripe.createPaymentIntent).not.toHaveBeenCalled();
  });

  /**
   * F6: subscription-intent's waits for a winner (replayAttempt and tryReuse). The row under
   * `sub-<client>-<KEY>` is a P1 reservation still talking to Stripe. Right before the waiter's
   * first poll that reservation is gone (dropped after a failure before Stripe) and the key holds
   * `made`'s attempt instead: reserved and created on Stripe by subscription-intent itself.
   */
  const keyReservedAgain = async (
    made: CoachPackage,
    over: Record<string, unknown>,
    firstPoll: number,
  ) => {
    const w = world([P1, P2, P3, TWIN]);
    await w.checkout(made, LINK);
    const key = `sub-${CLIENT}-${KEY}`;
    const at = w.prisma._purchases.findIndex(
      (r: { idempotency_key: string }) => r.idempotency_key === key,
    );
    const winner = { ...w.prisma._purchases[at], ...over };
    w.prisma._purchases[at] = {
      ...winner,
      id: 'cp-in-flight',
      package_id: P1.id,
      coach_user_id: COACH,
      stripe_checkout_session_id: reservedMarker(key),
      stripe_subscription_id: null,
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
      checkout_terms: null,
      status: 'pending',
      updated_at: new Date(),
    };
    const real = w.prisma.clientPurchase.findUnique.getMockImplementation();
    let reads = 0;
    w.prisma.clientPurchase.findUnique.mockImplementation(
      async (args: { where: { idempotency_key?: string } }) => {
        if (args.where.idempotency_key === key && ++reads === firstPoll) {
          w.prisma._purchases[at] = winner;
        }
        return real(args);
      },
    );
    return { w, winner: { ...winner } };
  };
  type Route = [string, number, (w: ReturnType<typeof world>) => Promise<unknown>];
  const ROUTES: Route[] = [
    // The fast path reads the key once; the wait's first poll is the second read.
    ['the same key again (replayAttempt)', 2, (w) => w.checkout(P1, LINK)],
    // A new key finds the in-flight P1 attempt as the open attempt; the wait's poll is the first read.
    [
      'a new key (tryReuse)',
      1,
      (w) =>
        w.subscriptions.createSubscriptionIntent(CLIENT, {
          package_id: P1.id,
          idempotency_key: KEY2,
          join_code: LINK,
        }),
    ],
  ];

  it.each(
    ROUTES.flatMap(([route, firstPoll, send]) => [
      [route, 'TWIN', firstPoll, send, TWIN, {}] as const,
      [
        route,
        'P1 under another coach id',
        firstPoll,
        send,
        P1,
        { coach_user_id: OTHER_COACH },
      ] as const,
    ]),
  )(
    "F6 subscription-intent's wait on %s returns %s's attempt: keyOtherPlan, and that attempt is left alone",
    async (_route, _made, firstPoll, send, made, over) => {
      const { w, winner } = await keyReservedAgain(made, over, firstPoll);
      expectKeyOtherPlan(await settle(send(w)));
      expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1); // the winner's own
      expect(w.stripe.cancelSubscription).not.toHaveBeenCalled();
      expect(w.stripe.voidInvoice).not.toHaveBeenCalled();
      const after = w.prisma._purchases.find((r: { id: string }) => r.id === winner.id);
      expect(after).toMatchObject({
        status: winner.status,
        stripe_client_secret: winner.stripe_client_secret,
      });
    },
  );

  it.each(ROUTES)(
    "F6 (control) subscription-intent's wait on %s returns P1's own attempt: its payment, as today",
    async (_route, firstPoll, send) => {
      const { w, winner } = await keyReservedAgain(P1, {}, firstPoll);
      await expect(send(w)).resolves.toMatchObject({
        client_secret: winner.stripe_client_secret,
      });
      expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1);
    },
  );

  // PACKAGE-PAY-GUARD-BE (LS-1308-1 C1, LO-1308-1 N1) — F5 and F6 pin the check only in front of the
  // payment hand-back. These pin it in front of the other harms too: each turns red when the check
  // moves below the finished answer (M-A), below the late claim (M-B), or below the terms check and
  // the mint (M-B2).
  describe('PACKAGE-PAY-GUARD-BE — the key check comes right after each wait, before any other answer', () => {
    const paid = {
      status: 'paid',
      entitlement_active: true,
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
    };

    it("L1 payment-intent's race loser, the winner a paid P2 and this request for P4: keyOtherPlan, never P2's finished answer (M-A)", async () => {
      const w = world([P1, P2, P3, P4]);
      lostRaceTo(w, paid);
      expectKeyOtherPlan(await settle(w.checkout(P4, LINK)));
      expect(w.piStripe.createPaymentIntent).not.toHaveBeenCalled();
      // The winner's own package still gets its finished answer.
      const own = world([P1, P2, P3, P4]);
      lostRaceTo(own, paid);
      const done = await settle(own.checkout(P2, LINK));
      expect(done).toBeInstanceOf(ConflictException);
      expect((done as ConflictException).getResponse()).toMatchObject({
        error: 'PAYMENT_ALREADY_COMPLETE',
      });
    });

    it("L2 subscription-intent's replay wait returns P3's trial attempt, at other terms: keyOtherPlan, and P3's attempt is not retired (M-B2)", async () => {
      const { w, winner } = await keyReservedAgain(P3, {}, 2);
      expectKeyOtherPlan(await settle(w.checkout(P1, LINK)));
      expect(w.stripe.cancelSubscription).not.toHaveBeenCalled();
      expect(w.stripe.cancelSetupIntent).not.toHaveBeenCalled();
      const after = w.prisma._purchases.find((r: { id: string }) => r.id === winner.id);
      expect(after).toMatchObject({
        status: winner.status,
        stripe_client_secret: winner.stripe_client_secret,
      });
    });

    it("L3 subscription-intent's replay wait returns TWIN unbound, marked for retry: keyOtherPlan, TWIN's marker untouched, nothing minted (M-B, M-B2)", async () => {
      const key = `sub-${CLIENT}-${KEY}`;
      const unbound = {
        stripe_subscription_id: null,
        stripe_client_secret: null,
        stripe_ephemeral_key: null,
        stripe_checkout_session_id: retryMarker(key),
      };
      const { w, winner } = await keyReservedAgain(TWIN, unbound, 2);
      expectKeyOtherPlan(await settle(w.checkout(P1, LINK)));
      const after = w.prisma._purchases.find((r: { id: string }) => r.id === winner.id);
      expect(after).toMatchObject(unbound);
      expect(w.stripe.createSubscription).toHaveBeenCalledTimes(1); // TWIN's own, before the swap
    });
  });
});

// JOIN-LINK-FREE-BE (#ALM-E109) - a coach shares the link on day one, a friend joins, and the free
// "Getting started" package is made for that join. From the day the coach sells something, the link
// shows what the coach sells: the free one nobody chose is the default only while nothing else can
// be joined. Whoever is already a client keeps what they hold and is never asked to pay again.
describe('JOIN-LINK-FREE-BE - the free Getting started package steps back once the coach sells', () => {
  const once = { billing_type: 'one_time', interval: null };
  const AUTO = pkg('p-auto', '2025-05-01', { ...once, name: 'Getting started', amount_cents: 0 });
  const CODES = [LINK, ROW];
  const autoRows = (w: ReturnType<typeof world>) =>
    w.prisma._packages.filter(
      (p: CoachPackage) => p.name === 'Getting started' && p.amount_cents === 0,
    );

  it.each(CODES)('n1 %s: automatic and one paid package: the paid one is shown', async (code) => {
    const w = world([AUTO, P2]);
    const res = await w.join(code);
    expect(res).toMatchObject({
      coach_id: null,
      already_attached: false,
      join: { status: 'checkout_required', package: { id: P2.id, quote: QUOTE[P2.id] } },
    });
    expect(ids(res.join)).toEqual([P2.id]);
    expect(w.prisma.coachPackage.create).not.toHaveBeenCalled();
    expect(w.grants.grantForJoinTx).not.toHaveBeenCalled();
  });

  it.each(CODES)(
    'n2 %s: automatic and three paid: all three, oldest first; the checkout takes each and not the free one',
    async (code) => {
      const w = world([P3, AUTO, P2, P1]);
      const res = await w.join(code);
      expect(res.join).toMatchObject({ status: 'checkout_required', package: { id: P1.id } });
      expect(ids(res.join)).toEqual([P1.id, P2.id, P3.id]);
      for (const p of [P1, P2, P3]) await expect(w.gate(p, code)).resolves.toBe(true);
      await expect(w.gate(AUTO, code)).resolves.toBe(false);
      await expect(w.checkout(P2, code)).resolves.toBeDefined();
      await expect(w.checkout(AUTO, code)).rejects.toBeInstanceOf(NotFoundException);
    },
  );

  it.each(CODES)('n3 %s: automatic only: granted, and no second one is made', async (code) => {
    const w = world([AUTO]);
    const res = await w.join(code);
    expect(res).toMatchObject({
      coach_id: COACH,
      join: { status: 'granted', grant_mode: 'free', package: { id: AUTO.id, is_free: true } },
    });
    expect(res.join).not.toHaveProperty('options');
    expect(w.prisma.coachPackage.create).not.toHaveBeenCalled();
  });

  it.each(CODES)(
    'n4 %s: nothing at all: one is made, and the next client gets it',
    async (code) => {
      const w = world([]);
      w.prisma._users.push({ id: 'client-2', email: 'c2-email', role: 'student', coach_id: null });
      const first = await w.join(code);
      expect(first.join).toMatchObject({
        status: 'granted',
        package: { name: 'Getting started', amount_cents: 0, is_free: true },
      });
      const second = await w.join(code, 'client-2');
      expect(second.join?.package.id).toBe(first.join?.package.id);
      expect(w.prisma.coachPackage.create).toHaveBeenCalledTimes(1);
    },
  );

  it.each(CODES)(
    "n5 %s: automatic and the coach's own free one: the own one, at once, when it is the oldest of the coach's",
    async (code) => {
      const own = await world([AUTO, FREE]).join(code);
      expect(own.join).toMatchObject({
        status: 'granted',
        package: { id: FREE.id, is_free: true },
      });
      const younger = pkg('p-paid-later', '2026-05-01');
      const before = await world([AUTO, younger, FREE]).join(code);
      expect(before.join).toMatchObject({ status: 'granted', package: { id: FREE.id } });
      const after = await world([AUTO, FREE, P1]).join(code);
      expect(after.join).toMatchObject({ status: 'checkout_required', package: { id: P1.id } });
      expect(ids(after.join)).toEqual([P1.id]);
    },
  );

  it.each([
    ['archived', ARCHIVED],
    ['draft', DRAFT],
    ['turned off', INACTIVE],
    ['with an agreement to sign', GATED],
    ["another coach's", THEIRS],
  ])(
    'n6 automatic and a paid package that cannot be joined (%s): the automatic stays',
    async (_n, p) => {
      for (const code of CODES) {
        const w = world([AUTO, p]);
        const res = await w.join(code);
        expect(res).toMatchObject({
          coach_id: COACH,
          join: { status: 'granted', package: { id: AUTO.id } },
        });
        expect(w.prisma.coachPackage.create).not.toHaveBeenCalled();
        await expect(w.gate(p, code)).resolves.toBe(false);
      }
    },
  );

  it('n7 the coach picked the automatic one for the code or the link: free, whatever else is sold', async () => {
    const onRow = await world([AUTO, P1, P2], { package_id: AUTO.id }).join(ROW);
    const onLink = await world([AUTO, P1, P2], {}, { invite_code_package_id: AUTO.id }).join(LINK);
    for (const res of [onRow, onLink]) {
      expect(res).toMatchObject({
        coach_id: COACH,
        join: { status: 'granted', grant_mode: 'free', package: { id: AUTO.id } },
      });
      expect(res.join).not.toHaveProperty('options');
    }
  });

  it.each(['free', 'prepaid'])(
    'n8 a %s code on a paid package is given as before',
    async (mode) => {
      const w = world([AUTO, P1, P2], { package_id: P2.id, grant_mode: mode });
      const res = await w.join(ROW);
      expect(res).toMatchObject({
        coach_id: COACH,
        join: { status: 'granted', grant_mode: mode, package: { id: P2.id } },
      });
      await expect(w.gate(P1, ROW)).resolves.toBe(false);
    },
  );

  it("n9 renamed or repriced, it is the coach's own and stays the default", async () => {
    const renamed = { ...AUTO, name: 'Say hello' };
    const w = world([renamed, P1]);
    const free = await w.join(LINK);
    expect(free.join).toMatchObject({ status: 'granted', package: { id: AUTO.id } });
    expect(w.prisma.coachPackage.findMany).not.toHaveBeenCalled(); // one read, as before
    const repriced = { ...AUTO, amount_cents: 2900 };
    const paid = await world([repriced, P1]).join(LINK);
    expect(paid.join).toMatchObject({ status: 'checkout_required', package: { id: AUTO.id } });
    expect(ids(paid.join)).toEqual([AUTO.id, P1.id]);
  });

  it('n10 the house coach with an automatic one: the $49 option, as without it', async () => {
    const before = process.env.HOUSE_COACH_USER_ID;
    process.env.HOUSE_COACH_USER_ID = COACH;
    try {
      const res = await world([AUTO, P1]).join(LINK);
      expect(res.join).toMatchObject({ status: 'checkout_required', package: { id: P1.id } });
      expect(ids(res.join)).toEqual([P1.id]);
    } finally {
      if (before === undefined) delete process.env.HOUSE_COACH_USER_ID;
      else process.env.HOUSE_COACH_USER_ID = before;
    }
  });

  it('n11 two first clients at the same moment: both are in, and all that was made steps back later', async () => {
    const w = world([]);
    w.prisma._users.push({ id: 'client-2', email: 'c2-email', role: 'student', coach_id: null });
    w.prisma._users.push({ id: 'client-3', email: 'c3-email', role: 'student', coach_id: null });
    const both = await Promise.all([w.join(LINK), w.join(ROW, 'client-2')]);
    for (const res of both) {
      expect(res).toMatchObject({ coach_id: COACH, join: { status: 'granted' } });
      expect(res.join?.package.name).toBe('Getting started');
    }
    expect(autoRows(w)).toHaveLength(w.prisma._packages.length - 1); // all but the other coach's
    w.prisma._packages.push({ ...P1, created_at: new Date(NOW.getTime() + DAY) });
    const third = await w.join(LINK, 'client-3');
    expect(ids(third.join)).toEqual([P1.id]);
  });

  /** CLIENT is already this coach's client and holds these packages (oldest first). */
  const holds = (w: ReturnType<typeof world>, ...rows: Array<Record<string, unknown>>) => {
    w.prisma._users.find((u: { id: string }) => u.id === CLIENT).coach_id = COACH;
    rows.forEach((row, i) =>
      w.prisma._purchases.push({
        id: `cp-${i}`,
        client_user_id: CLIENT,
        coach_user_id: COACH,
        entitlement_active: true,
        access_expires_at: null,
        status: 'active',
        created_at: new Date(NOW.getTime() + i),
        ...row,
      }),
    );
  };
  /** The code again: simply in, with this package; nothing to pay, nothing written. */
  const simplyIn = async (w: ReturnType<typeof world>, code: string, id: string) => {
    const before = JSON.stringify([w.prisma._purchases, w.prisma._packages]);
    const res = await w.join(code);
    expect(res).toMatchObject({
      coach_id: COACH,
      already_attached: true,
      grant: { status: 'already_active', package_id: id },
      join: { status: 'granted', package: { id, quote: null } },
    });
    expect(res.join).not.toHaveProperty('options');
    expect(w.offers).not.toHaveBeenCalled();
    expect(w.grants.grantForAttachedCode).not.toHaveBeenCalled();
    expect(JSON.stringify([w.prisma._purchases, w.prisma._packages])).toBe(before);
    return res;
  };

  it.each(CODES)(
    'h1 %s: a client who came in free, after the coach sells: simply in',
    async (code) => {
      const w = world([AUTO, P1, P2]);
      holds(w, { package_id: AUTO.id });
      const res = await simplyIn(w, code, AUTO.id);
      expect(res.join).toMatchObject({ grant_mode: 'free', package: { is_free: true } });
    },
  );

  it('h2 the same when the coach has put the free one away, and when the code now picks a paid one', async () => {
    const away = world([{ ...AUTO, is_active: false, archived_at: NOW }, P1]);
    holds(away, { package_id: AUTO.id });
    await simplyIn(away, LINK, AUTO.id);
    const picked = world([AUTO, P1, P2], { package_id: P2.id });
    holds(picked, { package_id: AUTO.id });
    await simplyIn(picked, ROW, AUTO.id);
  });

  it("h3 the coach's own free one is the default now: no second package is given", async () => {
    const w = world([AUTO, FREE]);
    holds(w, { package_id: AUTO.id });
    await simplyIn(w, LINK, AUTO.id);
  });

  it.each(CODES)('h4 %s: a client who holds an archived paid package: simply in', async (code) => {
    const w = world([AUTO, ARCHIVED, P1, P2]);
    holds(w, { package_id: ARCHIVED.id });
    const res = await simplyIn(w, code, ARCHIVED.id);
    expect(res.join).toMatchObject({ grant_mode: 'none', package: { is_free: false } });
    // Two that the join does not offer: the one held longest.
    const two = world([AUTO, ARCHIVED, P1]);
    holds(
      two,
      { package_id: AUTO.id, created_at: NOW },
      { package_id: ARCHIVED.id, created_at: new Date(+NOW - DAY) },
    );
    await simplyIn(two, code, ARCHIVED.id);
  });

  it('h5 a free one and a listed paid one held: the paid one is answered, as before', async () => {
    const w = world([AUTO, P1, P2]);
    holds(w, { package_id: AUTO.id }, { package_id: P2.id });
    const res = await w.join(LINK);
    expect(res).toMatchObject({
      already_attached: true,
      grant: { status: 'already_active', package_id: P2.id },
      join: { status: 'granted', package: { id: P2.id } },
    });
    expect(res.join).not.toHaveProperty('options');
    // A listed one whose time is over is answered as before, and nobody calls it active.
    const over = world([AUTO, P1, P2]);
    holds(over, { package_id: P2.id, access_expires_at: new Date(+NOW - 1) });
    const ended = await over.join(LINK);
    expect(ended.join).toMatchObject({ status: 'granted', package: { id: P2.id } });
    expect(ended).not.toHaveProperty('grant');
  });

  it.each<[string, Array<Record<string, unknown>>]>([
    ['nothing', []],
    ['a plan that has ended', [{ package_id: ARCHIVED.id, access_expires_at: new Date(+NOW - 1) }]],
    ['a plan that was taken back', [{ package_id: AUTO.id, entitlement_active: false }]],
    [
      'a plan that is no longer listed and waits for its payment',
      [
        {
          package_id: ARCHIVED.id,
          status: 'past_due',
          dunning: { status: 'active', locked_out_at: NOW },
        },
      ],
    ],
    ['a plan of another coach', [{ package_id: THEIRS.id, coach_user_id: OTHER_COACH }]],
    ["another client's plan", [{ package_id: AUTO.id, client_user_id: 'client-2' }]],
  ])('h6 a client of this coach who holds %s keeps the answer of q2', async (_n, rows) => {
    const w = world([AUTO, ARCHIVED, P1, P2]);
    holds(w, ...rows);
    const res = await w.join(LINK);
    expect(res).toMatchObject({
      coach_id: COACH,
      already_attached: true,
      join: { status: 'checkout_required', package: { id: P1.id, quote: QUOTE[P1.id] } },
    });
    expect(ids(res.join)).toEqual([P1.id, P2.id]);
  });

  it('h7 automatic only, held: the replay grant answers as before; a code for a free package still gives it', async () => {
    const w = world([AUTO]);
    holds(w, { package_id: AUTO.id });
    expect(await w.join(LINK)).toMatchObject({
      already_attached: true,
      grant: { status: 'already_active', package_id: AUTO.id },
      join: { status: 'granted', package: { id: AUTO.id } },
    });
    expect(w.grants.grantForAttachedCode).toHaveBeenCalledTimes(1);
    const v = world([AUTO, FREE, P1], { package_id: FREE.id });
    holds(v, { package_id: AUTO.id });
    expect((await v.join(ROW)).join).toMatchObject({ status: 'granted', package: { id: FREE.id } });
    expect(v.grants.grantForAttachedCode).toHaveBeenCalledWith(
      expect.objectContaining({ binding: expect.objectContaining({ package_id: FREE.id }) }),
    );
  });

  it('h8 a free plan that waits for the agreement is held too: nothing to pay', async () => {
    const w = world([AUTO, P1]);
    holds(w, { package_id: AUTO.id, status: 'pending_consent', entitlement_active: false });
    const res = await w.join(LINK);
    expect(res).toMatchObject({
      already_attached: true,
      grant: { status: 'pending_consent', recovery: { action: 'grant_consent' } },
      join: { status: 'granted', package: { id: AUTO.id } },
    });
    expect(res.join).not.toHaveProperty('options');
  });
});
