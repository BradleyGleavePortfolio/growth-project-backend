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
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { keyOtherPlan } from '../src/checkout/subscription-errors';
import { InviteCodesService, paidJoinAllowed } from '../src/invite-codes/invite-codes.service';
import { ClientPackagesController } from '../src/packages/packages.controller';
import { TrialCheckoutCapability } from '../src/packages/trials/trial-checkout-capability';
import { TrialUsageService } from '../src/packages/trials/trial-usage.service';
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
function world(rows: CoachPackage[], code: Record<string, unknown> = {}) {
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
  type SubDeps = ConstructorParameters<typeof SubscriptionCheckoutService>;
  const capability = new TrialCheckoutCapability();
  const subscriptions = new SubscriptionCheckoutService(
    prisma,
    stripe,
    stub<SubDeps[2]>(packages),
    stub<SubDeps[3]>({ ready: true }),
    stub<SubDeps[4]>(feePolicy),
    stub<SubDeps[5]>(helpers),
    capability,
  );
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

  const trials = new TrialUsageService(prisma, capability);
  const grants = {
    joinGrantActive: jest.fn(async () => true),
    grantForJoinTx: jest.fn(async () => ({ status: 'created', purchase_id: 'cp-grant' })),
    flushAfterCommit: jest.fn(),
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
  const join = (joinCode: string) => invites.attachUserToCoachByCode(CLIENT, joinCode);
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
  const gate = (p: Pick<CoachPackage, 'id' | 'coach_id'>, joinCode: string | undefined) =>
    paidJoinAllowed(prisma, { email: `${CLIENT}-email` }, p, joinCode);
  const offers = jest.spyOn(trials, 'offersForClient');
  return { prisma, stripe, piStripe, join, checkout, gate, offers, trials };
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
