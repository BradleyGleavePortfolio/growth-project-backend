// LS-1406: review cases for LOCK-HOLDS-BE, on the harness of test/lock-holds-be.spec.ts.
// LOCK-HOLDS-BE (Source of Truth, Money and payments, PF-TRIAL10) - a payment lock ends by paying. A
// client whose payment is still open after ten days is locked out until it is paid, or until the
// coach gives access on purpose. Every case asks the real DunningLockoutGuard and the real answer of
// GET /v1/checkout/dunning, and they must agree. The real attach, grant, sign-in and redeem services
// run over the stateful double; only the sign-in providers are stand-ins. Synthetic ids only.
import 'reflect-metadata';
import { HttpException, type ExecutionContext } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { AuditService } from '../src/audit/audit.service';
import { AppleVerifierService } from '../src/auth/apple-verifier.service';
import { AuthService } from '../src/auth/auth.service';
import { GoogleVerifierService } from '../src/auth/google-verifier.service';
import { COACH_ACCOUNT_HOLD_REASON } from '../src/checkout/dunning-v2/coach-account-hold';
import { DUNNING_V2_REVERSAL_REASON } from '../src/checkout/dunning-v2/dunning-cycle';
import { DunningLockoutGuard } from '../src/checkout/dunning-v2/dunning-lockout.guard';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { DunningV2Telemetry } from '../src/checkout/dunning-v2/dunning-v2.telemetry';
import { CoachCodeLookupService } from '../src/coachless/coach-code-lookup.service';
import { CoachCodeRedemptionService } from '../src/coachless/coach-code-redemption.service';
import { FeaturedCoachService } from '../src/coachless/featured-coach.service';
import { EmailService } from '../src/email/email.service';
import { pickErrorDetails } from '../src/filters/error-details';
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
  db.clientPurchase.findFirst = read('clientPurchase', 'findFirst');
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
  const dunning: DunningV2Service = Reflect.construct(DunningV2Service, [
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
        idempotencyKey: '33333333-3333-4333-8333-333333333333',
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
  /** Does the lock guard stop this client here? */
  const stops = (method: string, path: string): Promise<boolean> => {
    const req = { method, path, user: { id: CLIENT } };
    const context: Partial<ExecutionContext> = {
      switchToHttp: () => ({
        getRequest: <T>(): T => Object.assign(Object.create(null), req),
        getResponse: <T>(): T => Object.create(null),
        getNext: <T>(): T => Object.create(null),
      }),
    };
    return guard
      .canActivate(Object.assign(Object.create(null), context))
      .then(() => false)
      .catch((err: unknown) => {
        if (!(err instanceof HttpException)) throw err;
        expect(err.getResponse()).toMatchObject({ code: 'LOCKED_DUNNING' });
        return true;
      });
  };
  const status = () => dunning.getClientStatus(CLIENT);
  /** The app as this client meets it now. The guard and the status must say the same. */
  const app = async (): Promise<'locked' | 'open'> => {
    const stopped = await stops('GET', '/api/v1/clients/me/packages');
    expect((await status()).state === 'locked').toBe(stopped);
    return stopped ? 'locked' : 'open';
  };
  const grants = module.get(InviteGrantService);
  const me = () => ({ id: CLIENT, role: 'student', coach_id: user(db, CLIENT).coach_id });
  /** The free package tapped on the Plans page: POST /v1/packages/:id/claim-free. */
  const claim = (id = 'free') => outcome(grants.claimFreePackage(me(), id));
  /** The join page of the web, for a client: POST /v1/invite-codes/:code/claim-grant. */
  const claimCode = (code: string) => outcome(grants.claimGrantForCode(me(), code));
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
  return { db, enter, app, status, stops, claim, claimCode, rows, pays, dayTen, held, grants };
}

const env = { ...process.env };
beforeEach(() => {
  process.env.FEATURE_DUNNING_V2 = 'true';
  process.env.FEATURE_CONTRACTS_ENABLED = 'false';
});
afterAll(() => {
  process.env = env;
});

const bound = { invite_code_package_id: 'free', invite_code_grant_mode: 'free' };
const before = { package_id: 'free', grant_mode: 'free', successor_code: LINK };
/** The ways a free package is the default: the coach's oldest, on the link, on the link before it. */
const DEFAULTS: Array<[string, World, string]> = [
  ["the coach's own free one", {}, LINK],
  ['the one on the link', { link: bound }, LINK],
  ['the one on the link before this one', { code: before }, ROW],
];
const PLAN_HELD = { status: 409, body: { code: 'PLAN_PAYMENT_OPEN', purchase_id: 'cp-plan' } };
const byHand = {
  clientUserId: CLIENT,
  coachUserId: COACH_A,
  packageId: 'free',
  source: 'free_package_claim',
  metadata: {},
} as const;
const IN = { in_already: true, join: 'granted', options: undefined, grant: undefined };

const DOORS = ['attach', 'sign-up', 'google', 'apple', 'role step', 'redeem'];
const HELD = { in_already: true, join: 'granted', package: 'plan', grant: 'already_active' };
beforeEach(() => {
  process.env.FEATURE_DUNNING_V2 = 'true';
  process.env.FEATURE_CONTRACTS_ENABLED = 'false';
});

describe('LS-1406 - every door, every way a free package is the default', () => {
  const all = DOORS.flatMap((d) => DEFAULTS.map((x) => [d, ...x] as const));

  it.each(all)('s1 %s, %s: behind the lock nothing is given', async (door, _n, world, code) => {
    const w = await build(world);
    const start = w.rows();
    expect(await w.enter(code, door)).toEqual({ ...IN, package: 'free' });
    expect(w.rows()).toBe(start);
    expect(await w.app()).toBe('locked');
  });

  it.each(all)('s2 %s, %s: on day 5 the plan is answered', async (door, _n, world, code) => {
    const w = await build({ ...world, owes: unpaid(5) });
    const start = w.rows();
    expect(await w.enter(code, door)).toMatchObject(HELD);
    expect(w.rows()).toBe(start);
    w.dayTen();
    expect(await w.app()).toBe('locked');
    w.pays();
    expect(await w.app()).toBe('open');
  });

  it.each(DOORS)('s3 %s: a package picked for the code is given and counts', async (door) => {
    const world = {
      packages: [FREE, PLAN, OTHER],
      code: { package_id: 'other', grant_mode: 'free' },
    };
    for (const owes of [unpaid(5), LOCKED]) {
      const w = await build({ ...world, owes });
      expect(await w.enter(ROW, door)).toMatchObject({ package: 'other', grant: 'created' });
      if (owes !== LOCKED) w.dayTen();
      expect(await w.app()).toBe('open');
    }
  });

  it.each(DOORS)('s4 %s: the field is true for the clients of this coach alone', async (door) => {
    for (const coach of [COACH_A, null, COACH_B]) {
      for (const packages of [
        [FREE, PLAN],
        [PLAN, OTHER],
      ]) {
        const w = await build({ coach, packages, owes: null });
        const r = await outcome(w.enter(LINK, door));
        const said = 'ok' in r ? Reflect.get(Object(r.ok), 'in_already') : false;
        expect([coach, said]).toEqual([coach, coach === COACH_A]);
      }
    }
  });
});

describe('LS-1406 - odd states', () => {
  it('s5 four doors at one moment on day 5', async () => {
    const w = await build({ link: bound, owes: unpaid(5) });
    const start = w.rows();
    const [a, b, c, d] = await Promise.all([
      w.claim(),
      w.claimCode(LINK),
      w.enter(LINK),
      w.enter(LINK, 'google'),
    ]);
    expect([a, b]).toMatchObject([PLAN_HELD, PLAN_HELD]);
    expect([c, d]).toMatchObject([HELD, HELD]);
    expect(w.rows()).toBe(start);
  });

  it('s6 a weekly plan on day 9: unpaid, its period over', async () => {
    const o = unpaid(9);
    const owes = { plan: { ...o.plan, status: 'unpaid' }, dunning: o.dunning };
    const w = await build({ link: bound, owes });
    expect(await w.enter(LINK)).toMatchObject(HELD);
    expect(await w.claim()).toMatchObject(PLAN_HELD);
    w.dayTen();
    expect(await w.app()).toBe('locked');
  });

  it('s7 two locked plans', async () => {
    const holds = [{ package_id: 'other', status: 'past_due', entitlement_active: true }];
    const w = await build({ packages: [FREE, PLAN, OTHER], holds });
    const second = { ...w.db.state.dunningState[0], id: 'ds-2', purchase_id: 'cp-other' };
    w.db.state.dunningState.push(second);
    expect(await w.app()).toBe('locked');
    expect(await w.enter(LINK)).toEqual({ ...IN, package: 'free' });
    expect(w.held()).toEqual(['plan', 'other']);
  });

  const mine = {
    package_id: 'free',
    source: 'invite_grant:free',
    idempotency_key: `grant:free:${CLIENT}`,
  };
  it('s8 a free package the coach took back stays taken back', async () => {
    const gone = { ...mine, status: 'revoked', entitlement_active: false };
    const w = await build({ link: bound, holds: [gone] });
    const start = w.rows();
    expect(await w.enter(LINK)).toEqual({ ...IN, package: 'free' });
    expect(w.rows()).toBe(start);
    expect(await w.app()).toBe('locked');
  });

  it('s9 a free package whose time is over opens nothing', async () => {
    const holds = [{ ...mine, access_expires_at: ago(3) }];
    const w = await build({ link: bound, owes: unpaid(5), holds });
    await w.enter(LINK);
    await w.claim();
    w.dayTen();
    expect(await w.app()).toBe('locked');
  });

  it('s10 a second free package on day 5 is not added, the first one stays', async () => {
    const packages = [FREE, { ...FREE, id: 'free2' }, PLAN];
    const w = await build({ packages, owes: unpaid(5) });
    await w.grants.grant(byHand);
    expect(await w.claim('free2')).toMatchObject(PLAN_HELD);
    expect(w.held()).toEqual(['plan', 'free']);
    w.dayTen();
    expect(await w.app()).toBe('open');
  });

  // #PF-STRIPE: a renewal that waits on the coach's own payment account is not the client's open payment.
  const waiting = (over: Row = {}) => {
    const o = unpaid(12, {
      locked_out_at: null,
      step_index: -1,
      last_failure_reason: 'coach_account_not_ready',
      ...over,
    });
    return { plan: { ...o.plan, entitlement_active: true }, dunning: o.dunning };
  };
  it('s11 a renewal on hold: the claim answers as beside a paid plan, the code answers the plan', async () => {
    const w = await build({ link: bound, owes: waiting() });
    expect(await w.app()).toBe('open');
    expect(await w.enter(LINK)).toMatchObject(HELD);
    expect(await w.claim()).toMatchObject({ ok: { status: 'created' } });
    const v = await build({ link: bound, owes: waiting() });
    expect(await v.claimCode(LINK)).toMatchObject({ ok: { status: 'created' } });
  });

  it('s12 the hold is over and the card fails (no reason is kept): the payment is open', async () => {
    const owes = waiting({ last_failure_reason: null, step_index: 0, entered_at: ago(1) });
    const w = await build({ link: bound, owes });
    expect(await w.claim()).toMatchObject(PLAN_HELD);
    expect(await w.claimCode(LINK)).toMatchObject(PLAN_HELD);
  });

  it('s13 one renewal on hold and one card that failed: the failed one counts', async () => {
    const holds = [{ package_id: 'other', status: 'past_due' }];
    const w = await build({ packages: [FREE, PLAN, OTHER], owes: waiting(), holds });
    const failed = { ...w.db.state.dunningState[0], id: 'ds-2', purchase_id: 'cp-other' };
    w.db.state.dunningState.push({
      ...failed,
      step_index: 1,
      last_failure_reason: 'card_declined',
    });
    expect(await w.claim()).toMatchObject({ status: 409, body: { purchase_id: 'cp-other' } });
  });
});
