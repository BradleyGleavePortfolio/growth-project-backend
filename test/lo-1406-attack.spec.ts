// LOCK-HOLDS-BE (Source of Truth, Money and payments, PF-TRIAL10) - a payment lock ends by paying. A
// client whose payment is still open after ten days is locked out until it is paid, or until the
// coach gives access on purpose. Every case asks the real DunningLockoutGuard and the real answer of
// GET /v1/me/dunning-status, and they must agree. The real attach, grant, sign-in and redeem services
// run over the stateful double; only the sign-in providers are stand-ins. Synthetic ids only.
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { AuditService } from '../src/audit/audit.service';
import { AppleVerifierService } from '../src/auth/apple-verifier.service';
import { AuthService } from '../src/auth/auth.service';
import { GoogleVerifierService } from '../src/auth/google-verifier.service';
import { DUNNING_V2_REVERSAL_REASON } from '../src/checkout/dunning-v2/dunning-cycle';
import { DunningLockoutGuard } from '../src/checkout/dunning-v2/dunning-lockout.guard';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { DunningV2Telemetry } from '../src/checkout/dunning-v2/dunning-v2.telemetry';
import { CoachCodeLookupService } from '../src/coachless/coach-code-lookup.service';
import { CoachCodeRedemptionService } from '../src/coachless/coach-code-redemption.service';
import { FeaturedCoachService } from '../src/coachless/featured-coach.service';
import { EmailService } from '../src/email/email.service';
import { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { InviteGrantService } from '../src/invite-grant/invite-grant.service';
import { PrismaService } from '../src/prisma.service';
import {
  COACH_A,
  COACH_B,
  addRowCode,
  addUser,
  buildAttachDb,
  fakeAnalytics,
  fakeAudit,
  fakeEmail,
  fakeVerifier,
  outcome,
  user,
} from './support/attach-fixture';
import { FakePrisma } from './support/dunning-v2-fake-prisma';

const provider: { user: Record<string, unknown> } = { user: {} };
jest.mock('@supabase/supabase-js', () => ({
  ...jest.requireActual('@supabase/supabase-js'),
  createClient: jest.fn(() => ({
    auth: {
      getUser: async () => ({ data: { user: provider.user }, error: null }),
      signInWithIdToken: async () => ({
        data: { session: { access_token: 'at', refresh_token: 'rt' }, user: provider.user },
        error: null,
      }),
    },
  })),
}));

type Row = Record<string, unknown>;
const CLIENT = 'client-1';
const EMAIL = `${CLIENT}@example.test`;
const LINK = 'GP-AAAAAA'; // coach A's own link
const ROW = 'GP-ROW001'; // a code coach A made
const DAY = 86_400_000;
const ago = (days: number) => new Date(Date.now() - days * DAY);

const pack = (id: string, over: Row = {}): Row => ({
  id,
  coach_id: COACH_A,
  name: `Package ${id}`,
  description: null,
  amount_cents: 4900,
  currency: 'usd',
  billing_type: 'recurring',
  interval: 'month',
  interval_count: 1,
  duration_periods: null,
  trial_days: 0,
  is_active: true,
  archived_at: null,
  published_at: ago(100),
  requires_contract: false,
  contract_template_id: null,
  created_at: ago(100),
  ...over,
});
const free = { billing_type: 'one_time', interval: null, amount_cents: 0 };
const FREE = pack('free', free); // the coach's own free one
const AUTO = pack('auto', { ...free, name: 'Getting started' });
const PLAN = pack('plan'); // what the client bought
const OTHER = pack('other', { amount_cents: 9900 });
const AWAY = { is_active: false, archived_at: ago(1) };

/** The client's plan: its payment has been open for `days`, and from day ten on the lock stands. */
const unpaid = (days: number, over: Row = {}) => ({
  plan: {
    status: 'past_due',
    entitlement_active: days < 10,
    access_expires_at: ago(days - 1),
  } as Row,
  dunning: { entered_at: ago(days), locked_out_at: days < 10 ? null : ago(days - 10), ...over },
});
const LOCKED = unpaid(12);

type World = {
  packages?: Row[];
  link?: Row;
  code?: Row;
  owes?: { plan: Row; dunning: Row } | null;
  holds?: Row[];
  coach?: string | null;
};

async function build(w: World = {}) {
  const db = buildAttachDb();
  db.model('coachPackage');
  db.model('clientPurchase', [['id'], ['idempotency_key']]);
  db.model('dunningState');
  db.model('connectCustomer');
  db.model('featuredCoachConfig');
  db.model('userProfile');
  db.model('coachCodeRedemption', [['id'], ['user_id', 'idempotency_key']]);
  db.relations.profile = () => null;
  db.relations.coach_profile = (r) => db.state.coachProfile.find((p) => p.user_id === r.id) ?? null;
  // The two tables of the lock, read as Prisma reads them (the relation between them included).
  const read = (model: 'clientPurchase' | 'dunningState', op: string) => (args: object) => {
    const fake = new FakePrisma();
    fake.store.clientPurchase = db.state.clientPurchase;
    fake.store.dunningState = db.state.dunningState;
    return fake.client()[model][op](args);
  };
  db.clientPurchase.findMany = read('clientPurchase', 'findMany');
  db.dunningState.findMany = read('dunningState', 'findMany');
  db.dunningState.findFirst = read('dunningState', 'findFirst');

  db.state.coachPackage.push(...(w.packages ?? [FREE, PLAN]).map((p) => ({ ...p })));
  const link = { invite_code_package_id: null, invite_code_grant_mode: 'none', ...w.link };
  Object.assign(db.state.coachProfile.find((p) => p.user_id === COACH_A)!, link);
  addRowCode(db, {
    code: ROW,
    coach_id: COACH_A,
    package_id: null,
    grant_mode: 'none',
    successor_code: null,
    ...w.code,
  });
  addUser(db, { id: CLIENT, coach_id: w.coach === undefined ? COACH_A : w.coach, email: EMAIL });
  Object.assign(user(db, CLIENT), { supabase_id: 'sup-1' });
  const buy = (id: string, over: Row) =>
    db.state.clientPurchase.push({
      id: `cp-${id}`,
      client_user_id: CLIENT,
      coach_user_id: COACH_A,
      package_id: id,
      amount_cents: 4900,
      currency: 'usd',
      billing_type: 'recurring',
      stripe_subscription_id: `sub-${id}`,
      stripe_checkout_session_id: `cs-${id}`,
      idempotency_key: `buy-${id}`,
      source: null,
      status: 'active',
      entitlement_active: true,
      access_expires_at: null,
      created_at: ago(90),
      ...over,
    });
  const owes = w.owes === undefined ? LOCKED : w.owes;
  if (owes) {
    buy('plan', owes.plan);
    db.state.dunningState.push({
      id: 'ds-1',
      purchase_id: 'cp-plan',
      status: 'active',
      step_index: 3,
      client_canceled_at: null,
      last_failure_reason: 'card_declined',
      last_failed_amount_cents: 4900,
      billing_paused_at: null,
      ...owes.dunning,
    });
  }
  for (const h of w.holds ?? []) buy(String(h.package_id), h);

  provider.user = {
    id: 'sup-1',
    email: EMAIL,
    email_confirmed_at: '2026-12-01T00:00:00Z',
    app_metadata: { provider: 'google', providers: ['google'] },
    user_metadata: {},
    identities: [{ provider: 'google', identity_data: { email_verified: true } }],
  };
  const verifier = fakeVerifier();
  verifier.isConfigured.mockReturnValue(true);
  verifier.verify.mockResolvedValue({ sub: 'apple-1', email: EMAIL });
  const audit = fakeAudit();
  const module = await Test.createTestingModule({
    providers: [
      AuthService,
      InviteCodesService,
      InviteGrantService,
      CoachCodeLookupService,
      FeaturedCoachService,
      CoachCodeRedemptionService,
      DunningLockoutGuard,
      { provide: PrismaService, useValue: db },
      { provide: AnalyticsService, useValue: fakeAnalytics() },
      { provide: AuditService, useValue: audit },
      { provide: EmailService, useValue: fakeEmail() },
      { provide: AppleVerifierService, useValue: verifier },
      { provide: GoogleVerifierService, useValue: verifier },
    ],
  }).compile();
  const auth = module.get(AuthService);
  const invites = module.get(InviteCodesService);
  const redeem = module.get(CoachCodeRedemptionService);
  const guard = module.get(DunningLockoutGuard);
  const status: DunningV2Service = Reflect.construct(DunningV2Service, [
    db,
    new DunningV2Telemetry(),
  ]);

  const doors: Record<string, (c: string) => Promise<object>> = {
    attach: (c) => invites.attachUserToCoachByCode(CLIENT, c),
    'sign-up': (c) => auth['tryAttachInviteCode']('signupWithCode', CLIENT, c),
    google: (c) => auth.googleAuth('g-tok', c),
    apple: (c) => auth.appleAuth('a-tok', undefined, c),
    'role step': (c) => auth.selectRole(CLIENT, 'student', c),
    redeem: (c) =>
      redeem.redeem({
        userId: CLIENT,
        rawCode: c,
        idempotencyKey: randomUUID(),
      }),
  };
  /** What a person reads at any door: in already or not, and with which package. */
  const enter = async (code: string, door = 'attach') => {
    const a = await doors[door](code);
    const join = Reflect.get(a, 'invite_join') ?? Reflect.get(a, 'join');
    const grant = Reflect.get(a, 'invite_grant') ?? Reflect.get(a, 'grant');
    return {
      in_already: Reflect.get(a, 'already_attached') ?? false,
      join: join?.status,
      package: join?.package.id,
      options: join?.options,
      grant: grant?.status,
    };
  };
  /** The app as this client meets it now. The guard and the status must say the same. */
  const app = async (): Promise<'locked' | 'open'> => {
    const req = { method: 'GET', path: '/api/v1/clients/me/packages', user: { id: CLIENT } };
    const context: Partial<ExecutionContext> = {
      switchToHttp: () => ({
        getRequest: <T>(): T => Object.assign(Object.create(null), req),
        getResponse: <T>(): T => Object.create(null),
        getNext: <T>(): T => Object.create(null),
      }),
    };
    const stopped = await guard
      .canActivate(Object.assign(Object.create(null), context))
      .then(() => false)
      .catch((err: unknown) => {
        if (!(err instanceof HttpException)) throw err;
        expect(err.getResponse()).toMatchObject({ code: 'LOCKED_DUNNING' });
        return true;
      });
    expect((await status.getClientStatus(CLIENT)).state === 'locked').toBe(stopped);
    return stopped ? 'locked' : 'open';
  };
  const rows = () => {
    const { clientPurchase, inviteCode, inviteRedemption, coachPackage, dunningState } = db.state;
    const all = [clientPurchase, inviteCode, inviteRedemption, coachPackage, dunningState];
    // `updated_at` is left out: the double stamps it on an upsert that changes nothing.
    return JSON.stringify([...all, user(db, CLIENT).coach_id], (key, value) =>
      key === 'updated_at' ? undefined : value,
    );
  };
  /** What a payment writes: the plan is active again and its cycle is over. */
  const pays = () => {
    Object.assign(db.state.clientPurchase.find((p) => p.id === 'cp-plan')!, {
      status: 'active',
      entitlement_active: true,
      access_expires_at: ago(-30),
    });
    Object.assign(db.state.dunningState[0], {
      status: 'resolved',
      recovered_at: new Date(),
      locked_out_at: null,
    });
  };
  /** What the sweep of day ten writes. */
  const dayTen = () => {
    db.state.clientPurchase.find((p) => p.id === 'cp-plan')!.entitlement_active = false;
    db.state.dunningState[0].locked_out_at = new Date();
  };
  const held = () =>
    db.state.clientPurchase.filter((p) => p.client_user_id === CLIENT).map((p) => p.package_id);
  return { db, enter, app, rows, pays, dayTen, held, grants: module.get(InviteGrantService) };
}

const env = { ...process.env };
beforeEach(() => {
  process.env.FEATURE_DUNNING_V2 = 'true';
  process.env.FEATURE_CONTRACTS_ENABLED = 'false';
});
afterAll(() => {
  process.env = env;
});

const IN = { in_already: true, join: 'granted', options: undefined, grant: undefined };

// LO lens, round 1: attack cases over the harness of lock-holds-be.spec.ts.
const DOORS = ['attach', 'sign-up', 'google', 'apple', 'role step', 'redeem'];
const onLink = { invite_code_package_id: 'free', invite_code_grant_mode: 'free' };
/** Day ten: what the sweep writes. */
const dayTen = (w: Awaited<ReturnType<typeof build>>) => {
  w.db.state.clientPurchase.find((p) => p.id === 'cp-plan')!.entitlement_active = false;
  Object.assign(w.db.state.dunningState[0], { locked_out_at: new Date(), step_index: 3 });
};
const kinds: Array<[string, World, string, string]> = [
  ['the link of the set-up', { link: onLink }, LINK, 'free'],
  ['a link without a package', {}, LINK, 'free'],
  ['the automatic package', { packages: [AUTO, { ...PLAN, ...AWAY }] }, LINK, 'auto'],
  ['the automatic package on the link', { packages: [AUTO, PLAN], link: { invite_code_package_id: 'auto', invite_code_grant_mode: 'free' } }, LINK, 'auto'],
  ['the link before this one', { code: { package_id: 'free', grant_mode: 'free', successor_code: LINK } }, ROW, 'free'],
  ['the link before this one, turned off', { code: { package_id: 'free', grant_mode: 'free', successor_code: LINK, revoked: true } }, ROW, 'free'],
];

describe('LO attack A - the card failed ten days ago', () => {
  describe.each(kinds)('%s', (_n, world, code, id) => {
    it.each(DOORS)('a1 %s, three times over: in, nothing given, locked; the payment opens the app', async (door) => {
      const w = await build(world);
      const before = w.rows();
      for (let i = 0; i < 3; i++) {
        expect(await w.enter(code, door)).toEqual({ ...IN, package: id });
        expect(w.rows()).toBe(before);
        expect(await w.app()).toBe('locked');
      }
      w.pays();
      expect(await w.app()).toBe('open');
      const after = w.rows();
      expect(await w.enter(code, door)).toMatchObject({ in_already: true, join: 'granted', package: 'plan', grant: 'already_active' });
      expect(w.rows()).toBe(after);
    });
    it.each(DOORS)('a2 %s on day five, then day ten, then the payment', async (door) => {
      const w = await build({ ...world, owes: unpaid(5) });
      const before = w.rows();
      expect(await w.enter(code, door)).toMatchObject({ in_already: true, join: 'granted', package: 'plan', grant: 'already_active' });
      expect(w.rows()).toBe(before);
      expect(await w.app()).toBe('open');
      dayTen(w);
      expect(await w.app()).toBe('locked');
      expect(await w.enter(code, door)).toEqual({ ...IN, package: id });
      expect(await w.app()).toBe('locked');
      expect(w.held()).toEqual(['plan']);
      w.pays();
      expect(await w.app()).toBe('open');
    });
  });

  it('a3 all six doors at one moment: nothing is given', async () => {
    const w = await build({ link: onLink });
    const before = w.db.state.clientPurchase.length;
    await Promise.all(DOORS.map((d) => w.enter(LINK, d)));
    expect(w.db.state.clientPurchase).toHaveLength(before);
    expect(await w.app()).toBe('locked');
  });

  it('a4 lower case and without the dash', async () => {
    for (const typed of ['gp-aaaaaa', 'GPAAAAAA', ' gpaaaaaa ']) {
      const w = await build({ link: onLink });
      expect(await w.enter(typed)).toEqual({ ...IN, package: 'free' });
      expect(await w.app()).toBe('locked');
      expect(w.held()).toEqual(['plan']);
    }
  });

  it('a5 two plans locked: the lock stands, and paying one leaves the other', async () => {
    const w = await build({ packages: [FREE, PLAN, OTHER], holds: [{ package_id: 'other', status: 'past_due', entitlement_active: false }] });
    w.db.state.dunningState.push({ ...w.db.state.dunningState[0], id: 'ds-2', purchase_id: 'cp-other' });
    expect(await w.app()).toBe('locked');
    expect(await w.enter(LINK)).toEqual({ ...IN, package: 'free' });
    expect(w.held()).toEqual(['plan', 'other']);
    expect(await w.app()).toBe('locked');
  });

  it('a6 day ten falls between two entries: no free package from either', async () => {
    const w = await build({ link: onLink, owes: unpaid(9.9) });
    await Promise.all([w.enter(LINK), Promise.resolve().then(() => dayTen(w)), w.enter(LINK)]);
    expect(w.held()).toEqual(['plan']);
    expect(await w.app()).toBe('locked');
  });
});

describe('LO attack B - the client next door who owes nothing', () => {
  it.each(kinds.filter(([n]) => !n.includes('turned off')))('b1 %s: holds nothing, is given the package once, and reads the same after', async (_n, world, code, id) => {
    const w = await build({ ...world, owes: null });
    expect(await w.enter(code, 'google')).toMatchObject({ in_already: true, join: 'granted', package: id, grant: 'created' });
    expect(await w.app()).toBe('open');
    const before = w.rows();
    for (const d of DOORS) {
      expect(await w.enter(code, d)).toMatchObject({ in_already: true, join: 'granted', package: id, grant: 'already_active' });
    }
    expect(w.rows()).toBe(before);
    expect(w.held()).toEqual([id]);
  });

  it('b2 a plan that has ended is no plan held: the free package of the link is given', async () => {
    const w = await build({ link: onLink, owes: null, holds: [{ package_id: 'plan', status: 'canceled', entitlement_active: false, access_expires_at: ago(3) }] });
    expect(await w.enter(LINK)).toMatchObject({ package: 'free', grant: 'created' });
    expect(await w.app()).toBe('open');
  });

  it('b3 a one time plan whose window has ended: the free package of the link is given', async () => {
    const w = await build({ link: onLink, owes: null, holds: [{ package_id: 'plan', status: 'paid', access_expires_at: ago(3) }] });
    expect(await w.enter(LINK)).toMatchObject({ package: 'free', grant: 'created' });
  });

  it('b4 the first join of all through the link of the set-up: in, free, no word of being in already', async () => {
    for (const d of DOORS) {
      const w = await build({ link: onLink, owes: null, coach: null });
      expect(await w.enter(LINK, d)).toMatchObject({ in_already: false, join: 'granted', package: 'free', grant: 'created' });
      expect(w.held()).toEqual(['free']);
      expect(await w.enter(LINK, d === 'redeem' ? 'attach' : d)).toMatchObject({ in_already: true, package: 'free', grant: 'already_active' });
    }
  });
});

describe('LO attack C - the free month given on purpose', () => {
  const packages = [FREE, PLAN, OTHER];
  it.each(DOORS)('c1 %s: a code made for it opens the app, once, and says so again', async (door) => {
    const w = await build({ packages, code: { package_id: 'other', grant_mode: 'free' } });
    expect(await w.enter(ROW, door)).toMatchObject({ in_already: true, join: 'granted', package: 'other', grant: 'created' });
    expect(await w.app()).toBe('open');
    const before = w.db.state.clientPurchase.length;
    expect(await w.enter(ROW)).toMatchObject({ in_already: true, package: 'other', grant: 'already_active' });
    // and the coach's own link afterwards does not take it away
    await w.enter(LINK);
    expect(w.db.state.clientPurchase).toHaveLength(before);
    expect(await w.app()).toBe('open');
  });

  it('c2 the same free package on a code of its own counts, also inside the ten days', async () => {
    const w = await build({ link: onLink, code: { package_id: 'free', grant_mode: 'free' }, owes: unpaid(5) });
    expect(await w.enter(LINK)).toMatchObject({ package: 'plan', grant: 'already_active' });
    expect(await w.enter(ROW)).toMatchObject({ package: 'free', grant: 'created' });
    dayTen(w);
    expect(await w.app()).toBe('open');
  });

  it('c3 a code the coach turned off gives nothing', async () => {
    const w = await build({ packages, code: { package_id: 'other', grant_mode: 'free', revoked: true } });
    expect((await w.enter(ROW)).grant).not.toBe('created');
    expect(w.held()).toEqual(['plan']);
    expect(await w.app()).toBe('locked');
  });
});

describe('LO attack D - paid, and signs in again', () => {
  it.each(DOORS)('d1 %s with the link of the set-up: in with the plan, no free package beside it', async (door) => {
    const w = await build({ link: onLink, owes: null, holds: [{ package_id: 'plan', access_expires_at: ago(-20) }] });
    const before = w.rows();
    expect(await w.enter(LINK, door)).toMatchObject({ in_already: true, join: 'granted', package: 'plan', grant: 'already_active' });
    expect(w.rows()).toBe(before);
    expect(w.held()).toEqual(['plan']);
  });

  it('d2 a trial that runs is a plan held', async () => {
    const w = await build({ link: onLink, owes: null, holds: [{ package_id: 'plan', status: 'trialing', access_expires_at: ago(-5) }] });
    expect(await w.enter(LINK)).toMatchObject({ package: 'plan', grant: 'already_active' });
    expect(w.held()).toEqual(['plan']);
  });

  it('d3 a free package held beside the plan before: nothing is taken, nothing added', async () => {
    const w = await build({ link: onLink, owes: null, holds: [{ package_id: 'free', amount_cents: 0, billing_type: 'one_time', source: 'invite_grant:free', idempotency_key: `grant:free:${CLIENT}` }, { package_id: 'plan', access_expires_at: ago(-20) }] });
    const before = w.rows();
    expect(await w.enter(LINK)).toMatchObject({ in_already: true, join: 'granted', grant: 'already_active' });
    expect(w.rows()).toBe(before);
    expect(await w.app()).toBe('open');
  });
});

describe('LO attack E - the coach sells only paid packages (what stood before)', () => {
  it('e1 locked, the paid default: told in already, and the join says checkout', async () => {
    const w = await build({ packages: [PLAN] });
    const before = w.rows();
    expect(await w.enter(LINK, 'google')).toMatchObject({ in_already: true, join: 'checkout_required', package: 'plan' });
    expect(w.rows()).toBe(before);
    expect(await w.app()).toBe('locked');
  });
});
