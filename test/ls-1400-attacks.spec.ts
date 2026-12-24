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
  const gate = (p: Pick<CoachPackage, 'id' | 'coach_id'>, joinCode: string | undefined) =>
    paidJoinAllowed(prisma, { email: `${CLIENT}-email` }, p, joinCode);
  const offers = jest.spyOn(trials, 'offersForClient');
  return { prisma, stripe, piStripe, join, checkout, gate, offers, trials, subscriptions, grants };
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


// LS round 1 attacks on 1400: free where the coach sells, or asked to pay where already in.
describe('LS-1400 attacks', () => {
  const once = { billing_type: 'one_time', interval: null };
  const AUTO = pkg('p-auto', '2025-05-01', { ...once, name: 'Getting started', amount_cents: 0 });
  const AUTO2 = { ...AUTO, id: 'p-auto-2', created_at: new Date('2025-05-02') };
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
  const listed = async (w: ReturnType<typeof world>, code: string) => {
    const res = await w.join(code);
    const list = res.join?.status === 'checkout_required' ? (ids(res.join) ?? []) : [];
    const taken: string[] = [];
    for (const p of w.prisma._packages) if (await w.gate(p, code)) taken.push(p.id);
    return { list: [...list].sort(), taken: taken.sort(), res };
  };

  // L1: what is listed is what the gate takes, over every kind of pick and package.
  const PICKS: Array<[string, Record<string, unknown>]> = [
    ['no pick', {}],
    ['a pick that is archived', { package_id: ARCHIVED.id, grant_mode: 'free' }],
    ['a prepaid pick that is archived', { package_id: ARCHIVED.id, grant_mode: 'prepaid' }],
    ['a pick with an agreement', { package_id: GATED.id, grant_mode: 'free' }],
    ['a pick of another coach', { package_id: THEIRS.id, grant_mode: 'free' }],
    ['the automatic one picked, free', { package_id: AUTO.id, grant_mode: 'free' }],
    ['a free pick on a paid one', { package_id: P2.id, grant_mode: 'free' }],
    ['a paid pick (by hand)', { package_id: P2.id }],
  ];
  const SETS: Array<[string, CoachPackage[]]> = [
    ['auto', [AUTO]],
    ['two autos', [AUTO2, AUTO]],
    ['auto and paid', [P3, AUTO, P1, P2]],
    ['two autos and paid', [AUTO2, P2, AUTO]],
    ['auto, own free oldest, paid', [AUTO, { ...FREE, created_at: new Date('2025-06-01') }, P1]],
    ['auto, paid, own free', [AUTO, P1, FREE]],
    ['auto and only an agreement one', [AUTO, GATED]],
    ['only an agreement one', [GATED]],
    ['everything', [AUTO, ...ALL, THEIRS]],
  ];
  const GRID = SETS.flatMap(([s, rows]) => PICKS.map(([p, code]) => ({ s, rows, p, code })));
  it.each(GRID)('L1 $s / $p: listed is accepted, nothing else', async ({ rows, code }) => {
    const w = world([...rows], code);
    const { list, taken, res } = await listed(w, ROW);
    expect(taken).toEqual(list);
    if (res.join?.status === 'granted') expect(w.grants.grantForJoinTx).toHaveBeenCalledTimes(1);
    else expect(w.grants.grantForJoinTx).not.toHaveBeenCalled();
    const v = world([...rows]);
    const link = await listed(v, LINK);
    expect(link.taken).toEqual(link.list);
  });

  // L2: the only way a coach puts a package on a code is free or prepaid: a client already in is given it.
  it.each(['free', 'prepaid'])(
    'L2 a %s code for the paid package, entered by a client who is in for free: given, never to pay',
    async (mode) => {
      const w = world([AUTO, P1, P2], { package_id: P2.id, grant_mode: mode });
      holds(w, { package_id: AUTO.id });
      const res = await w.join(ROW);
      expect(res.join).toMatchObject({ status: 'granted', grant_mode: mode, package: { id: P2.id } });
      expect(w.grants.grantForAttachedCode).toHaveBeenCalledWith(
        expect.objectContaining({
          redemption: 'replay',
          binding: expect.objectContaining({ package_id: P2.id, grant_mode: mode }),
        }),
      );
    },
  );

  it('L3 the client holds the younger of two automatic ones: simply in, no second one given', async () => {
    for (const rows of [[AUTO, AUTO2], [AUTO, AUTO2, P1]]) {
      const w = world(rows);
      holds(w, { package_id: AUTO2.id });
      const res = await w.join(LINK);
      expect(res).toMatchObject({
        already_attached: true,
        grant: { status: 'already_active', package_id: AUTO2.id },
        join: { status: 'granted', grant_mode: 'free', package: { id: AUTO2.id } },
      });
      expect(w.grants.grantForAttachedCode).not.toHaveBeenCalled();
    }
  });

  it('L4 names and prices next to the automatic one are the own ones of the coach', async () => {
    const intro = {
      ...AUTO,
      billing_type: 'one_time',
      recurring_amount_cents: 4900,
      recurring_interval: 'month',
      recurring_interval_count: 1,
    };
    for (const own of [
      { ...AUTO, name: 'Getting started ' },
      { ...AUTO, name: 'getting started' },
      { ...AUTO, billing_type: 'recurring', interval: 'month' },
      intro,
      { ...AUTO, amount_cents: 1 },
    ]) {
      const w = world([own, P1]);
      const res = await w.join(LINK);
      expect(res.join?.package.id).toBe(AUTO.id);
    }
  });

  it('L5 a paid holder where the own free one is the default is answered with the paid one, nothing given', async () => {
    const w = world([{ ...FREE, created_at: new Date('2025-06-01') }, P1]);
    holds(w, { package_id: P1.id });
    const res = await w.join(LINK);
    expect(res).toMatchObject({
      grant: { status: 'already_active', package_id: P1.id },
      join: { status: 'granted', grant_mode: 'none', package: { id: P1.id, is_free: false } },
    });
    expect(w.grants.grantForAttachedCode).not.toHaveBeenCalled();
  });

  it('L6 a plan under its own payment lock that is not listed is not called active', async () => {
    const w = world([AUTO, ARCHIVED, P1]);
    holds(w, {
      package_id: ARCHIVED.id,
      status: 'past_due',
      dunning: { status: 'active', locked_out_at: NOW },
    });
    const res = await w.join(LINK);
    expect(res.join).toMatchObject({ status: 'checkout_required', package: { id: P1.id } });
  });

  it('L7 the package held was deleted from file: no throw, the answer of a new join', async () => {
    const w = world([AUTO, P1]);
    holds(w, { package_id: 'gone' });
    const res = await w.join(LINK);
    expect(res.join).toMatchObject({ status: 'checkout_required', package: { id: P1.id } });
  });

  it('L8 the lost race, with a sale made in between: in with the free one, never to pay', async () => {
    const w = world([AUTO]);
    const tx = w.prisma.$transaction;
    w.prisma.$transaction = jest.fn(async (fn: any, ...rest: any[]) => {
      holds(w, { package_id: AUTO.id });
      w.prisma._packages.push(P1);
      return tx.call(w.prisma, fn, ...rest);
    });
    const res = await w.join(LINK);
    expect(res).toMatchObject({
      coach_id: COACH,
      already_attached: true,
      grant: { status: 'already_active', package_id: AUTO.id },
      join: { status: 'granted', package: { id: AUTO.id } },
    });
  });

  it('L9 a listed plan that has ended is still answered as held, as on main', async () => {
    const w = world([AUTO, P1, P2]);
    holds(w, { package_id: P2.id, access_expires_at: new Date(+NOW - DAY) });
    const res = await w.join(LINK);
    expect(res.join).toMatchObject({ status: 'granted', package: { id: P2.id } });
    expect(res).not.toHaveProperty('grant');
  });
});
