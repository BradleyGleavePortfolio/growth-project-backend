jest.mock('../src/invite-grant/invite-grant.service', () => jest.requireActual('../src/invite-grant/invite-grant.service.curea'));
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

const CURE: string = 'A';
const PAUSES: Array<[string, Row, string, string]> = [
  ['a dispute', {}, DUNNING_V2_REVERSAL_REASON, 'dispute'],
  ['a dispute on record as lost', { status: 'chargeback_lost' }, DUNNING_V2_REVERSAL_REASON, 'dispute'],
  ['a refund in full', { status: 'refunded' }, 'charge_refunded', 'refund'],
];
/** What the pause writes (applyDisputePause, pauseAfterFullRefund). */
const pausedPlan = (plan: Row, reason: string) => ({
  plan: { status: 'active', entitlement_active: false, access_expires_at: ago(-20), ...plan },
  dunning: {
    entered_at: ago(2),
    locked_out_at: ago(2),
    step_index: 3,
    last_failure_reason: reason,
    billing_paused_at: ago(2),
  },
});
const THREE = [FREE, PLAN, OTHER];
const beside = [{ package_id: 'other' }];
const told = (code: string) => ({ status: 409, body: { code, purchase_id: 'cp-plan' } });
const forPause =
  CURE === 'A' ? { ok: { status: 'created' } } : told(CURE === 'B' ? 'PLAN_PAUSED' : 'PLAN_PAYMENT_OPEN');

describe('LO second look: a plan on pause', () => {
  it.each(PAUSES)('d1 %s, beside another live plan: both doors', async (_n, plan, reason, kind) => {
    const world = { packages: THREE, link: bound, owes: pausedPlan(plan, reason), holds: beside };
    for (const door of ['claim', 'claimCode'] as const) {
      const w = await build(world);
      expect(await w.app()).toBe('open');
      expect(await w.status()).toMatchObject({
        state: 'past_due',
        kind,
        lock_waived: true,
        purchase_id: 'cp-plan',
        amount_cents: null,
        update_card_url: null,
        update_payment_route: null,
        cancel_route: null,
        restart_by: 'coach',
      });
      expect(await w.stops('POST', '/api/v1/packages/free/claim-free')).toBe(false);
      const start = w.rows();
      expect(await (door === 'claim' ? w.claim() : w.claimCode(LINK))).toMatchObject(forPause);
      if (CURE !== 'A') expect(w.rows()).toBe(start);
    }
  });

  it.each(PAUSES)('d2 %s, beside another live plan: the link answers that plan', async (_n, plan, reason) => {
    const w = await build({ packages: THREE, link: bound, owes: pausedPlan(plan, reason), holds: beside });
    const start = w.rows();
    expect(await w.enter(LINK)).toMatchObject({ in_already: true, package: 'other', grant: 'already_active' });
    expect(w.rows()).toBe(start);
  });

  it.each(PAUSES)('d3 %s, and nothing else held: the lock stands at every door', async (_n, plan, reason) => {
    const w = await build({ link: bound, owes: pausedPlan(plan, reason) });
    expect(await w.app()).toBe('locked');
    expect(await w.stops('POST', '/api/v1/packages/free/claim-free')).toBe(true);
    expect(await w.stops('POST', `/api/v1/invite-codes/${LINK}/claim-grant`)).toBe(true);
    const start = w.rows();
    expect(await w.enter(LINK)).toEqual({ ...IN, package: 'free' });
    expect(w.rows()).toBe(start);
    expect(await w.app()).toBe('locked');
  });

  it('d4 after the coach restarts the plan the free package is given', async () => {
    const w = await build({ packages: THREE, link: bound, owes: pausedPlan({}, DUNNING_V2_REVERSAL_REASON), holds: beside });
    w.pays();
    expect(await w.claim()).toMatchObject({ ok: { status: 'created' } });
  });

  it('d5 a card that failed, beside another live plan: told, and the status says payment too', async () => {
    const w = await build({ packages: THREE, link: bound, holds: beside });
    const s = await w.status();
    expect(s).toMatchObject({ state: 'past_due', kind: 'payment', lock_waived: true, purchase_id: 'cp-plan' });
    expect(s.update_card_url).toEqual(expect.any(String));
    expect(await w.claim()).toMatchObject(told('PLAN_PAYMENT_OPEN'));
    expect(await w.claimCode(LINK)).toMatchObject(told('PLAN_PAYMENT_OPEN'));
  });

  // The rows written by the real service, not by this file.
  it.each(['dispute', 'refund'])('d6 %s, written by the real pause', async (kind) => {
    const fake = new FakePrisma();
    const plan = { client_user_id: CLIENT, coach_user_id: COACH_A, billing_type: 'recurring', amount_cents: 4900, currency: 'usd', status: 'active', entitlement_active: true, access_expires_at: null, source: null };
    fake.seed('clientPurchase', { ...plan, id: 'p1', package_id: 'plan', stripe_subscription_id: 'sub_1', idempotency_key: 'k1' });
    fake.seed('clientPurchase', { ...plan, id: 'p2', package_id: 'other', stripe_subscription_id: 'sub_2', idempotency_key: 'k2' });
    fake.seed('connectTransfer', { id: 'tr1', source_stripe_charge_id: 'ch_1', purchase_id: 'p1' });
    const stripe = {
      pauseSubscriptionCollection: async () => ({ status: 'active' }),
      listOpenInvoices: async () => [],
      markInvoiceUncollectible: async () => ({}),
      retrieveSubscription: async () => ({ status: 'active' }),
    };
    const sent = { dispatchStep: async () => ({}), dispatchStepDetailed: async () => ({ decision: {}, results: {} }) };
    const svc: DunningV2Service = Reflect.construct(DunningV2Service, [fake.client(), new DunningV2Telemetry(), sent, stripe]);
    const grants: InviteGrantService = Reflect.construct(InviteGrantService, [fake.client(), fakeAudit()]);
    const pkg = Object.assign(Object.create(null), FREE);
    expect(await grants.unpaidPlanBeside(CLIENT, pkg)).toBeNull();
    if (kind === 'refund') await svc.pauseAfterFullRefund('p1');
    else await svc.detectAndHandleLateReversal({ chargeId: 'ch_1', disputeId: 'dp_1', reversedChargeAt: new Date() });
    expect(await svc.getClientStatus(CLIENT)).toMatchObject({ kind, lock_waived: true, purchase_id: 'p1', update_card_url: null });
    expect(await grants.unpaidPlanBeside(CLIENT, pkg)).toBe(CURE === 'A' ? null : 'p1');
  });
});

describe('LO second look: the doors while a payment is open', () => {
  const DOORS = ['attach', 'sign-up', 'google', 'apple', 'role step', 'redeem'];
  it.each(DOORS.flatMap((d) => DEFAULTS.map((x) => [d, ...x] as const)))(
    'a1 day 5, %s, %s: the plan is the package held and nothing is written',
    async (door, _n, world, code) => {
      const w = await build({ ...world, owes: unpaid(5) });
      const start = w.rows();
      expect(await w.enter(code, door)).toMatchObject({ in_already: true, join: 'granted', package: 'plan', grant: 'already_active' });
      expect(w.rows()).toBe(start);
      expect(await w.app()).toBe('open');
    },
  );

  it('a2 the whole way: day 0, every door, both claims, day ten, every door again, the payment', async () => {
    const w = await build({ link: bound, owes: unpaid(0) });
    const doors = DOORS.filter((d) => d !== 'redeem');
    for (const d of doors) expect(await w.enter(LINK, d)).toMatchObject({ package: 'plan' });
    expect(await w.claim()).toMatchObject(PLAN_HELD);
    expect(await w.claimCode(LINK)).toMatchObject(PLAN_HELD);
    w.dayTen();
    const start = w.rows();
    for (const d of doors) expect(await w.enter(LINK, d)).toEqual({ ...IN, package: 'free' });
    expect(w.rows()).toBe(start);
    expect(await w.app()).toBe('locked');
    w.pays();
    expect(await w.app()).toBe('open');
    for (const d of doors) expect(await w.enter(LINK, d)).toMatchObject({ package: 'plan', grant: 'already_active' });
    expect(w.held()).toEqual(['plan']);
  });

  it('a3 three doors at one moment: nothing is written', async () => {
    const w = await build({ link: bound, owes: unpaid(5) });
    const start = w.rows();
    const all = await Promise.all([w.claim(), w.claimCode(LINK), w.enter(LINK), w.claim()]);
    expect(all).toMatchObject([PLAN_HELD, PLAN_HELD, { package: 'plan' }, PLAN_HELD]);
    expect(w.rows()).toBe(start);
  });

  it('a4 owes nothing: given once, then held at every door', async () => {
    const w = await build({ link: bound, owes: null });
    expect(await w.claim()).toMatchObject({ ok: { status: 'created' } });
    expect(await w.claim()).toMatchObject({ ok: { status: 'already_active' } });
    expect(await w.claimCode(LINK)).toMatchObject({ ok: { status: 'already_active' } });
    expect(await w.enter(LINK, 'google')).toMatchObject({ package: 'free', grant: 'already_active' });
    expect(w.held()).toEqual(['free']);
  });

  it('a5 locked, and the coach picks a package for a code: it opens the app, and the default is still not added', async () => {
    const w = await build({ packages: THREE, code: { package_id: 'other', grant_mode: 'free' } });
    expect(await w.app()).toBe('locked');
    expect(await w.enter(ROW, 'google')).toMatchObject({ package: 'other', grant: 'created' });
    expect(await w.app()).toBe('open');
    expect(await w.claim()).toMatchObject(PLAN_HELD);
    expect(await w.status()).toMatchObject({ kind: 'payment', lock_waived: true });
  });

  it('a6 Stripe calls it unpaid and access is off: told, and the payment opens the app', async () => {
    const open = unpaid(5);
    const w = await build({ link: bound, owes: { ...open, plan: { ...open.plan, status: 'unpaid', entitlement_active: false } } });
    const start = w.rows();
    expect((await w.status()).state).toBe('past_due');
    expect(await w.claim()).toMatchObject(PLAN_HELD);
    expect(await w.enter(LINK)).toEqual({ ...IN, package: 'free' });
    expect(w.rows()).toBe(start);
    w.pays();
    expect(await w.enter(LINK)).toMatchObject({ package: 'plan', grant: 'already_active' });
  });

  it('a7 a free package the coach took back stays taken back', async () => {
    const back = { package_id: 'free', status: 'revoked', entitlement_active: false, source: 'free_package_claim', idempotency_key: `grant:free:${CLIENT}` };
    const w = await build({ link: bound, owes: unpaid(5), holds: [back] });
    const start = w.rows();
    expect(await w.claim()).toMatchObject({ ok: { status: 'revoked_not_regranted' } });
    expect(await w.claimCode(LINK)).toMatchObject({ ok: { status: 'revoked_not_regranted' } });
    expect(w.rows()).toBe(start);
    w.dayTen();
    expect(await w.app()).toBe('locked');
  });
});
describe('LOCK-HOLDS-BE - a payment lock ends by paying', () => {
  it.each(['attach', 'sign-up', 'google', 'apple', 'role step', 'redeem'])(
    'p1 %s: the client is in already, nothing is written, and the payment opens the app',
    async (door) => {
      const w = await build();
      expect(await w.app()).toBe('locked');
      const before = w.rows();
      expect(await w.enter(LINK, door)).toEqual({ ...IN, package: 'free' });
      expect(w.rows()).toBe(before);
      expect(await w.app()).toBe('locked');
      w.pays();
      expect(await w.app()).toBe('open');
      expect(await w.enter(LINK)).toMatchObject({ package: 'plan', grant: 'already_active' });
      expect(w.held()).toEqual(['plan']);
    },
  );

  it.each<[string, World, string, string]>([
    ['the automatic one', { packages: [AUTO, { ...PLAN, ...AWAY }] }, LINK, 'auto'],
    ["the coach's own free one", {}, ROW, 'free'],
    ['the one the set-up put on the link', { link: bound }, LINK, 'free'],
    ['the same on the link before this one', { code: before }, ROW, 'free'],
    [
      'the one that steps in for a package put away',
      {
        packages: [FREE, PLAN, { ...OTHER, ...AWAY }],
        code: { package_id: 'other', grant_mode: 'free' },
      },
      ROW,
      'free',
    ],
    [
      'any, after the plan was read again from Stripe',
      { owes: { ...LOCKED, plan: { ...LOCKED.plan, entitlement_active: true } } },
      LINK,
      'free',
    ],
    [
      'any, while a dispute pauses the plan',
      { owes: unpaid(12, { last_failure_reason: DUNNING_V2_REVERSAL_REASON }) },
      LINK,
      'free',
    ],
  ])('p2 the default package, %s: the lock stands', async (_name, world, code, id) => {
    const w = await build(world);
    expect(await w.app()).toBe('locked');
    const before = w.rows();
    expect(await w.enter(code)).toEqual({ ...IN, package: id });
    expect(w.rows()).toBe(before);
    expect(await w.app()).toBe('locked');
  });

  it('p3 a free package that waits for the agreement goes on waiting', async () => {
    const waits = { package_id: 'free', status: 'pending_consent', entitlement_active: false };
    const w = await build({
      holds: [{ ...waits, source: 'invite_grant:free', idempotency_key: `grant:free:${CLIENT}` }],
    });
    const before = w.rows();
    expect(await w.enter(LINK)).toEqual({ ...IN, package: 'free' });
    expect(w.rows()).toBe(before);
    expect(await w.app()).toBe('locked');
  });

  it('p5 a plan with the coach before is locked: the lock stands here too', async () => {
    const owes = { ...LOCKED, plan: { ...LOCKED.plan, coach_user_id: COACH_B } };
    const w = await build({ owes });
    const start = w.rows();
    expect(await w.enter(LINK)).toEqual({ ...IN, package: 'free' });
    expect(w.rows()).toBe(start);
    expect(await w.app()).toBe('locked');
  });

  it('p4 two requests at one moment: both read the same, and nothing is given', async () => {
    const w = await build({ link: bound });
    const before = w.rows();
    const both = await Promise.all([w.enter(LINK), w.enter(LINK)]);
    expect(both).toEqual([
      { ...IN, package: 'free' },
      { ...IN, package: 'free' },
    ]);
    expect(w.rows()).toBe(before);
    expect(await w.app()).toBe('locked');
  });
});

describe('LOCK-HOLDS-BE - what a coach gives on purpose goes on counting', () => {
  const packages = [FREE, PLAN, OTHER];
  it.each<[string, World, string, string]>([
    ['a free package', { code: { package_id: 'free', grant_mode: 'free' } }, ROW, 'free'],
    [
      'a paid package for free',
      { code: { package_id: 'other', grant_mode: 'free' } },
      ROW,
      'other',
    ],
    ['a prepaid one', { code: { package_id: 'other', grant_mode: 'prepaid' } }, ROW, 'other'],
    [
      'a prepaid one, on the link',
      { link: { invite_code_package_id: 'other', invite_code_grant_mode: 'prepaid' } },
      LINK,
      'other',
    ],
  ])('u1 %s picked for that very code: given, and it counts', async (_name, world, code, id) => {
    const w = await build({ packages, ...world });
    expect(await w.app()).toBe('locked');
    expect(await w.enter(code)).toMatchObject({ join: 'granted', package: id, grant: 'created' });
    expect(w.held()).toEqual(['plan', id]);
    expect(await w.app()).toBe('open');
  });

  it('u2 given by hand, or in good order before the lock came: it counts, and nothing is added', async () => {
    const w = await build();
    await w.grants.grant(byHand);
    expect(await w.app()).toBe('open');
    const before = w.rows();
    expect(await w.enter(LINK)).toMatchObject({ package: 'free', grant: 'already_active' });
    expect(w.rows()).toBe(before);
    expect(await w.app()).toBe('open');
  });
});

describe('LOCK-HOLDS-BE - a client without a lock', () => {
  it('u3 a client who owes nothing and holds nothing is given the default package', async () => {
    const w = await build({ owes: null });
    expect(await w.enter(LINK)).toMatchObject({
      in_already: true,
      package: 'free',
      grant: 'created',
    });
    expect(w.held()).toEqual(['free']);
    expect(await w.app()).toBe('open');
  });

  it.each(DEFAULTS)(
    'u4 inside the ten days the plan is the package held; from day ten the lock holds until the payment (%s)',
    async (_name, world, code) => {
      const w = await build({ ...world, owes: unpaid(5) });
      const start = w.rows();
      expect(await w.enter(code)).toMatchObject({ package: 'plan', grant: 'already_active' });
      expect(w.rows()).toBe(start);
      expect(await w.app()).toBe('open');
      w.dayTen();
      expect(await w.app()).toBe('locked');
      expect(await w.enter(code)).toEqual({ ...IN, package: 'free' });
      expect(await w.app()).toBe('locked');
      w.pays();
      expect(await w.app()).toBe('open');
      expect(w.held()).toEqual(['plan']);
    },
  );

  it.each(DEFAULTS)(
    'u5 a live paid plan is the package held, and no second one is given (%s)',
    async (_name, world, code) => {
      const plan = { package_id: 'plan' };
      const paid = await build({ ...world, owes: null, holds: [plan] });
      const start = paid.rows();
      expect(await paid.enter(code)).toMatchObject({ package: 'plan', grant: 'already_active' });
      expect(paid.rows()).toBe(start);
      expect(await paid.app()).toBe('open');
      // Beside a plan that is locked: the other one keeps the app open.
      const holds = [{ package_id: 'other' }];
      const two = await build({ ...world, packages: [FREE, PLAN, OTHER], holds });
      expect(await two.app()).toBe('open');
      expect(await two.enter(code)).toMatchObject({ package: 'other', grant: 'already_active' });
      expect(two.held()).toEqual(['plan', 'other']);
      expect(await two.app()).toBe('open');
    },
  );

  it('u6 the very first join is in with the default package', async () => {
    const w = await build({ owes: null, coach: null });
    expect(await w.enter(LINK)).toMatchObject({
      in_already: false,
      join: 'granted',
      grant: 'created',
    });
    expect(user(w.db, CLIENT).coach_id).toBe(COACH_A);
    expect(await w.app()).toBe('open');
  });

  it('u7 a client of another coach is refused, nothing is written and the lock stands', async () => {
    const w = await build({ coach: COACH_B });
    const before = w.rows();
    expect(await outcome(w.enter(LINK))).toMatchObject({
      status: 409,
      body: { code: 'already_attached_to_different_coach' },
    });
    expect(w.rows()).toBe(before);
    expect(await w.app()).toBe('locked');
  });

  it('u8 two requests at one moment without a lock: one package, once', async () => {
    const w = await build({ owes: null });
    const both = await Promise.all([w.enter(LINK), w.enter(LINK)]);
    expect(both.map((b) => b.grant).sort()).toEqual(['already_active', 'created']);
    expect(w.held()).toEqual(['free']);
  });

  it('u9 with the switch of the ten days off there is no lock, so nothing changes', async () => {
    process.env.FEATURE_DUNNING_V2 = 'false';
    const w = await build();
    expect(await w.app()).toBe('open');
    expect(await w.enter(LINK)).toMatchObject({ package: 'free', grant: 'created' });
  });
});

describe('LOCK-HOLDS-BE - a free package on the Plans page while a payment is open', () => {
  const CLAIM = '/api/v1/packages/free/claim-free';

  it.each([0, 5, 9])(
    'c1 day %i: the answer is the plan held, day ten locks, and the payment opens the app',
    async (day) => {
      const w = await build({ owes: unpaid(day) });
      const start = w.rows();
      expect(await w.stops('POST', CLAIM)).toBe(false);
      expect(await w.claim()).toMatchObject(PLAN_HELD);
      expect(w.rows()).toBe(start);
      expect(await w.app()).toBe('open');
      w.dayTen();
      expect(await w.app()).toBe('locked');
      w.pays();
      expect(await w.app()).toBe('open');
      expect(await w.claim()).toMatchObject({ ok: { status: 'created' } });
      expect(w.held()).toEqual(['plan', 'free']);
    },
  );

  it('c2 day ten: the guard closes the route, and beside another live plan the answer is the same', async () => {
    const w = await build();
    expect(await w.stops('POST', CLAIM)).toBe(true);
    expect(await w.claim()).toMatchObject(PLAN_HELD);
    const two = await build({ packages: [FREE, PLAN, OTHER], holds: [{ package_id: 'other' }] });
    expect(await two.stops('POST', CLAIM)).toBe(false);
    expect(await two.claim()).toMatchObject(PLAN_HELD);
    expect(two.held()).toEqual(['plan', 'other']);
  });

  it('c3 a client without an open payment is given it, also beside a paid plan', async () => {
    const none = await build({ owes: null });
    // The open payment of somebody else is not this client's.
    none.db.state.clientPurchase.push({ id: 'cp-x', client_user_id: 'x', coach_user_id: COACH_A });
    const cycle = { status: 'active', step_index: 1, client_canceled_at: null };
    none.db.state.dunningState.push({ id: 'ds-x', purchase_id: 'cp-x', ...cycle });
    expect(await none.claim()).toMatchObject({ ok: { status: 'created' } });
    const paid = await build({ owes: null, holds: [{ package_id: 'plan' }] });
    expect(await paid.claim()).toMatchObject({ ok: { status: 'created' } });
    expect(paid.held()).toEqual(['plan', 'free']);
  });

  it('c4 the free package of a second coach: refused to a client of the first, given once a client of the second', async () => {
    const theirs = { ...FREE, id: 'theirs', coach_id: COACH_B };
    const w = await build({ packages: [FREE, PLAN, theirs], owes: unpaid(5) });
    expect(await w.claim('theirs')).toMatchObject({ status: 404 });
    user(w.db, CLIENT).coach_id = COACH_B;
    expect(await w.claim('theirs')).toMatchObject({ ok: { status: 'created' } });
  });

  it('c5 a free package that is held already stays held, and nothing is added', async () => {
    const w = await build({ owes: unpaid(5) });
    await w.grants.grant(byHand);
    expect(await w.claim()).toMatchObject({ ok: { status: 'already_active' } });
    expect(w.held()).toEqual(['plan', 'free']);
  });

  it('c6 with the switch of the ten days off nothing changes', async () => {
    process.env.FEATURE_DUNNING_V2 = 'false';
    const w = await build({ owes: unpaid(5) });
    expect(await w.claim()).toMatchObject({ ok: { status: 'created' } });
  });

  it('c7 the id of the plan held is part of the answer that leaves the server', () => {
    const purchase_id = '44444444-4444-4444-8444-444444444444';
    expect(pickErrorDetails(409, 'PLAN_PAYMENT_OPEN', { purchase_id })).toEqual({ purchase_id });
  });
});

describe('LOCK-HOLDS-BE - the join page of the web while a payment is open', () => {
  const ON_LINK = DEFAULTS.slice(1);

  it.each([0, 5, 9].flatMap((day) => ON_LINK.map((d) => [day, ...d] as const)))(
    'w1 day %i, %s: the answer is the plan held, day ten locks, and the payment opens the app',
    async (day, _name, world, code) => {
      const w = await build({ ...world, owes: unpaid(day) });
      const start = w.rows();
      expect(await w.claimCode(code)).toMatchObject(PLAN_HELD);
      expect(w.rows()).toBe(start);
      w.dayTen();
      expect(await w.app()).toBe('locked');
      expect(await w.stops('POST', `/api/v1/invite-codes/${code}/claim-grant`)).toBe(true);
      w.pays();
      expect(await w.app()).toBe('open');
      expect(await w.claimCode(code)).toMatchObject({ ok: { status: 'created' } });
    },
  );

  it.each<[string, World, string]>([
    ['a free package', { code: { package_id: 'free', grant_mode: 'free' } }, ROW],
    ['a prepaid one', { code: { package_id: 'other', grant_mode: 'prepaid' } }, ROW],
    [
      'a prepaid one, on the link',
      { link: { invite_code_package_id: 'other', invite_code_grant_mode: 'prepaid' } },
      LINK,
    ],
  ])('w2 %s picked for that very code: given as before', async (_name, world, code) => {
    const w = await build({ packages: [FREE, PLAN, OTHER], owes: unpaid(5), ...world });
    expect(await w.claimCode(code)).toMatchObject({ ok: { status: 'created' } });
  });

  it('w3 a grant that waits for the agreement can still be claimed', async () => {
    const waits = { package_id: 'free', status: 'pending_consent', entitlement_active: false };
    const mine = { ...waits, idempotency_key: `grant:free:${CLIENT}` };
    const w = await build({ link: bound, owes: unpaid(5), holds: [mine] });
    expect(await w.claimCode(LINK)).toMatchObject({ ok: { status: 'created' } });
    expect(w.held()).toEqual(['plan', 'free']);
  });

  it('w4 one that is held already is answered as held, and nothing is added', async () => {
    const w = await build({ link: bound, owes: unpaid(5) });
    await w.grants.grant(byHand);
    expect(await w.claimCode(LINK)).toMatchObject({ ok: { status: 'already_active' } });
    expect(w.held()).toEqual(['plan', 'free']);
  });

  it('w5 without an open payment it is given', async () => {
    const w = await build({ link: bound, owes: null, holds: [{ package_id: 'plan' }] });
    expect(await w.claimCode(LINK)).toMatchObject({ ok: { status: 'created' } });
  });
});

// PLAN_PAYMENT_OPEN goes out only where the client owes a payment, as the status answer reads it.
describe('LOCK-HOLDS-BE - who is told that a payment is open, and who is not', () => {
  const both = async (owes: World['owes']) => {
    const plans = await build({ link: bound, owes });
    const web = await build({ link: bound, owes });
    const { state } = await plans.status();
    return { state, answers: [await plans.claim(), await web.claimCode(LINK)] };
  };

  it.each([
    ['no reason on record', { step_index: 0, last_failure_reason: null }],
    ['the card was declined', { step_index: 0, last_failure_reason: 'card_declined' }],
    ['the third try failed', { step_index: 3, last_failure_reason: 'insufficient_funds' }],
  ])('m1 told: %s', async (_name, over) => {
    const { state, answers } = await both(unpaid(1, over));
    expect(state).toBe('past_due');
    for (const answer of answers) expect(answer).toMatchObject(PLAN_HELD);
  });

  const paid = { status: 'active', entitlement_active: true, access_expires_at: ago(-30) };
  const ended = { status: 'canceled', entitlement_active: false, access_expires_at: ago(1) };
  it.each<[string, Row, Row]>([
    [
      "a renewal on hold, because the coach's Stripe account cannot take it",
      {},
      { step_index: -1, last_failure_reason: COACH_ACCOUNT_HOLD_REASON },
    ],
    ['a payment that went through a moment ago', paid, { status: 'resolved' }],
    ['a plan that ended', ended, { status: 'abandoned' }],
    ['a plan the client is ending', {}, { client_canceled_at: ago(1) }],
  ])('m2 not told, and the free package is given: %s', async (_name, plan, dunning) => {
    const open = unpaid(5, dunning);
    const { state, answers } = await both({ ...open, plan: { ...open.plan, ...plan } });
    expect(state).toBe('none');
    for (const answer of answers) expect(answer).toMatchObject({ ok: { status: 'created' } });
  });
});
