/**
 * SWITCH-ON-BE: what each switch this PR turns on does, read from the PR's own
 * manifest (.github/fly-env-desired-state.json), never from a hard-coded "true".
 *
 *   PO5  plan renewal, guest pay page and coach payment actions are on.
 *   PO6  a coach who is not Stripe-ready: every buyer entry refuses before any
 *        Stripe write (pay page, guest checkout POST, the three in-app
 *        checkouts). Only the pay page case depends on a switch.
 *   PO7  the pay page never offers Google Pay (Express Checkout and the
 *        Payment Element), with the wallet sheet otherwise unchanged.
 *   PV-1 voice notes routes let a member through (guard chain of the handler).
 *   PV-2 voice notes are free for every member: a free-tier member can get an
 *        upload URL and post (REQUIRE_ENTITLEMENT stays unset).
 *   PR-1 live chat: a ping goes out on the private per-person topic.
 */
import 'reflect-metadata';
import * as http from 'node:http';
import * as vm from 'node:vm';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { ForbiddenException, HttpException, Logger, type INestApplication } from '@nestjs/common';
import { GUARDS_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { LANDING_PUBLIC_PREFIX_EXCLUDE } from '../src/landing-pages/public-route-prefix';
import { PrismaService } from '../src/prisma.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { ConnectService } from '../src/connect/connect.service';
import { ConnectModuleState } from '../src/connect/connect.module-state';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { StorefrontService } from '../src/storefront/storefront.service';
import { PayPageController } from '../src/storefront/pay-page.controller';
import { PAY_PAGE_COPY, renderPayPage } from '../src/storefront/pay-page.html';
import type { PublicPackageData } from '../src/storefront/storefront.types';
import { StorefrontPublicController } from '../src/storefront/storefront-public.controller';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { CheckoutRecoveryService } from '../src/storefront/checkout-recovery.service';
import { CheckoutIpRateLimiterService } from '../src/storefront/checkout-rate-limiter.service';
import { CheckoutCookieService } from '../src/storefront/checkout-cookie.service';
import { ThankYouService } from '../src/storefront/thank-you.service';
import { BuyerPasswordController } from '../src/storefront/buyer-password.controller';
import { BuyerPasswordService } from '../src/storefront/buyer-password.service';
import { SupabaseService } from '../src/supabase/supabase.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { CheckoutService } from '../src/checkout/checkout.service';
import { CheckoutController } from '../src/checkout/checkout.controller';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { SubscriptionCheckoutController } from '../src/checkout/subscription-checkout.controller';
import { PackagesService } from '../src/packages/packages.service';
import { CheckoutContractGate } from '../src/contracts/checkout-contract-gate.service';
import { isPlanRenewalEnabled } from '../src/checkout/plan-renewal/plan-renewal.cadence';
import { assertOn } from '../src/checkout/plan-renewal/plan-renewal.controller';
import {
  CoachPaymentActionsFeatureGuard,
  isCoachPaymentActionsEnabled,
} from '../src/checkout/coach-payment-actions.feature';
import { FeatureFlagsService } from '../src/feature-flags/feature-flags.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { RolesGuard } from '../src/auth/roles.guard';
import { CommunityFeatureFlagGuard } from '../src/community/community-feature-flag.guard';
import { CommunityVoiceEnabledGuard } from '../src/community/voice/community-voice-flag.guard';
import { CommunityVoiceController } from '../src/community/voice/community-voice.controller';
import { CommunityVoiceService } from '../src/community/voice/community-voice.service';
import { mintVoiceKey } from '../src/community/voice/voice-storage-key';
import { makeUser } from '../src/community/voice/__tests__/test-user.factory';
import { COMMUNITY_DISABLED_BODY } from '../src/community/dto/disabled-response.dto';
import { CommunityRealtimeService } from '../src/community/realtime/community-realtime.service';
import { AnalyticsService } from '../src/analytics/analytics.service';
import { COMMUNITY_BROADCAST_EVENTS } from '../src/community/community-events';
import type { MessageCreatedPayload } from '../src/community/realtime/community-realtime.types';
import { safetyWithBlocks } from './community/safety/safety-test-helpers';
import { stub } from './utils/trial-fakes';

// ── the PR's own manifest ─────────────────────────────────────────────────────
const manifestFlags: Record<string, string> = JSON.parse(
  readFileSync(join(__dirname, '..', '.github', 'fly-env-desired-state.json'), 'utf8'),
).flags;

const FROM_MANIFEST = [
  'FEATURE_PLAN_RENEWAL',
  'GUEST_PAY_PAGE_ENABLED',
  'FEATURE_COACH_PAYMENT_ACTIONS',
  'FEATURE_COMMUNITY_VOICE_NOTES',
  'FEATURE_COMMUNITY_REALTIME',
  'FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT',
  'FEATURE_COMMUNITY_API',
  'BILLING_ENFORCEMENT',
] as const;
const TOUCHED = [
  ...FROM_MANIFEST,
  'FEATURE_COMMUNITY_API_ALLOWLIST',
  'STRIPE_PUBLISHABLE_KEY',
  'FEATURE_COMMUNITY_TELEMETRY',
  'VOICE_KEY_SIGNING_SECRET',
  'STOREFRONT_BASE_URL',
];
const saved: Record<string, string | undefined> = {};
for (const k of TOUCHED) saved[k] = process.env[k];

function setEnv(name: string, value: string | undefined): void {
  if (value === undefined || value === 'unset') delete process.env[name];
  else process.env[name] = value;
}

/** process.env as production will have it after Env Sync applies this manifest. */
function applyManifest(): void {
  for (const k of FROM_MANIFEST) setEnv(k, manifestFlags[k]);
  delete process.env.FEATURE_COMMUNITY_API_ALLOWLIST;
  process.env.STRIPE_PUBLISHABLE_KEY = 'publishable-test';
  delete process.env.STOREFRONT_BASE_URL;
}

beforeEach(() => applyManifest());
afterEach(() => {
  jest.restoreAllMocks();
  for (const k of TOUCHED) setEnv(k, saved[k]);
});

// ── a Stripe fake that records every call ─────────────────────────────────────
function recordingStripe(): Record<string, jest.Mock> {
  const fake: Record<string, jest.Mock> = {};
  for (const name of Object.getOwnPropertyNames(StripeConnectApiService.prototype)) {
    if (name === 'constructor') continue;
    fake[name] = jest.fn(async () => {
      throw new Error(`Stripe ${name} must not be called`);
    });
  }
  return fake;
}
const stripeCalls = (fake: Record<string, jest.Mock>) =>
  Object.entries(fake)
    .filter(([, fn]) => fn.mock.calls.length > 0)
    .map(([name]) => name);

// ── PO5 / PO6: the storefront over real HTTP ──────────────────────────────────
const A = 'tokAAAAAAAAAAAAAAAAAA';
const B = 'tokBBBBBBBBBBBBBBBBBB';

type Row = Record<string, unknown>;
function pkg(token: string, connect: Row): Row {
  return {
    id: `pkg-${token}`,
    name: 'Monthly coaching',
    description: 'Weekly check-in call\nTraining plan updated every week',
    amount_cents: 14900,
    currency: 'usd',
    billing_type: 'recurring',
    interval: 'month',
    interval_count: 1,
    recurring_amount_cents: null,
    recurring_interval: null,
    recurring_interval_count: null,
    trial_days: 0,
    is_active: true,
    archived_at: null,
    published_at: new Date('2026-01-01'),
    share_token: token,
    share_link_enabled: true,
    share_link_expires_at: null,
    share_link_revoked_at: null,
    coach: {
      id: `coach-${token}`,
      name: 'Sam',
      email: 'sam@example.test',
      deletion_scheduled_at: null,
      deleted_at: null,
      profile: { avatar_url: null },
      coach_profile: { bio: 'Strength coach' },
      connect_account: connect,
    },
  };
}
const READY_ACCOUNT = {
  stripe_account_id: `acct_${A}`,
  charges_enabled: true,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
};
const NOT_READY_ACCOUNT = {
  stripe_account_id: 'acct_x',
  charges_enabled: false,
  payouts_enabled: true,
  details_submitted: true,
  disabled_reason: null,
  deauthorized_at: null,
};

type Reply = { status: number; type: string; body: string };
function send(port: number, method: 'GET' | 'POST', path: string, json?: unknown): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = json === undefined ? undefined : JSON.stringify(json);
    const req = http.request(
      {
        host: '127.0.0.1',
        port,
        method,
        path,
        headers: payload
          ? { 'content-type': 'application/json', 'content-length': Buffer.byteLength(payload) }
          : {},
      },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (c: string) => (body += c));
        res.on('end', () =>
          resolve({
            status: res.statusCode ?? 0,
            type: String(res.headers['content-type'] ?? ''),
            body,
          }),
        );
      },
    );
    req.on('error', reject);
    if (payload) req.write(payload);
    req.end();
  });
}

describe('SWITCH-ON-BE: the storefront paths over HTTP', () => {
  let app: INestApplication;
  let moduleRef: TestingModule;
  let port = 0;
  const stripe = recordingStripe();
  const rows: Record<string, Row> = {
    [A]: pkg(A, READY_ACCOUNT),
    [B]: pkg(B, NOT_READY_ACCOUNT),
  };
  const generateLink = jest.fn(async () => ({
    data: { properties: { action_link: 'https://sb.example/auth/v1/verify?token=t&type=invite' } },
    error: null,
  }));
  const refreshNotReady = jest.fn(async (row: unknown) => row);

  beforeAll(async () => {
    moduleRef = await Test.createTestingModule({
      controllers: [PayPageController, StorefrontPublicController, BuyerPasswordController],
      providers: [
        StorefrontService,
        GuestCheckoutService,
        {
          provide: PrismaService,
          useValue: {
            coachPackage: {
              findUnique: jest.fn(async ({ where }: { where: { share_token?: string } }) =>
                where.share_token ? (rows[where.share_token] ?? null) : null,
              ),
            },
          },
        },
        { provide: StripeConnectApiService, useValue: stripe },
        {
          provide: SupabaseService,
          useValue: { getClient: () => ({ auth: { admin: { generateLink } } }) },
        },
        { provide: ConfigService, useValue: { get: (k: string) => process.env[k] } },
        { provide: NotificationsService, useValue: {} },
        { provide: CheckoutService, useValue: {} },
        { provide: FeePolicyService, useValue: {} },
        { provide: ConnectService, useValue: { refreshNotReady } },
        { provide: CheckoutRecoveryService, useValue: {} },
        {
          provide: CheckoutIpRateLimiterService,
          useValue: { checkAndIncrement: async () => ({ allowed: true }) },
        },
        {
          provide: CheckoutCookieService,
          useValue: { setSessionCookie: jest.fn(async () => undefined) },
        },
        { provide: ThankYouService, useValue: {} },
        {
          provide: BuyerPasswordService,
          useValue: { setPassword: jest.fn(async () => ({ saved: true })) },
        },
      ],
    }).compile();
    app = moduleRef.createNestApplication();
    app.setGlobalPrefix('api', { exclude: [...LANDING_PUBLIC_PREFIX_EXCLUDE] });
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    const addr = app.getHttpServer().address();
    port = typeof addr === 'object' && addr ? addr.port : 0;
  });

  afterAll(async () => {
    await app?.close();
  });

  beforeEach(() => {
    for (const fn of Object.values(stripe)) fn.mockClear();
    generateLink.mockClear();
  });

  describe('PO5: the guest pay page is on', () => {
    it('GET /p/:token answers the page for a ready coach', async () => {
      const res = await send(port, 'GET', `/p/${A}`);
      expect([res.status, res.type.startsWith('text/html')]).toEqual([200, true]);
      expect(res.body).toContain('Monthly coaching');
      expect(res.body).not.toContain(`Cannot GET /p/${A}`);
    });

    it('GET /p/:token/done is mounted (its own page, not the unmounted JSON 404)', async () => {
      const res = await send(port, 'GET', `/p/${A}/done`);
      expect(res.type.startsWith('text/html')).toBe(true);
      expect(res.body).not.toContain('Cannot GET');
    });

    it('the set-password POST is mounted', async () => {
      const res = await send(
        port,
        'POST',
        `/api/v1/packages/public/join/${A}/checkout/set-password`,
        {
          access_token: 'x',
          password: 'longpassword1',
        },
      );
      expect([res.status, JSON.parse(res.body)]).toEqual([200, { saved: true }]);
    });

    it('the invite link lands on /p/<token>?confirmed=1', async () => {
      const real: any = moduleRef.get(GuestCheckoutService);
      await real.generateInviteLink('ann@example.test', 'tok A/1');
      expect(generateLink).toHaveBeenCalledWith({
        type: 'invite',
        email: 'ann@example.test',
        options: { redirectTo: expect.stringContaining('/p/tok%20A%2F1?confirmed=1') },
      });
    });
  });

  describe('PO6: a coach who is not Stripe-ready, every switch from the manifest', () => {
    it('GET /p/:token answers the not-ready page: 404, no package, no script', async () => {
      const res = await send(port, 'GET', `/p/${B}`);
      expect(res.status).toBe(404);
      expect(res.type.startsWith('text/html')).toBe(true);
      expect(res.body).toContain(PAY_PAGE_COPY.notReady.replace(/'/g, '&#39;'));
      expect(res.body).not.toContain('Monthly coaching');
      expect(res.body).not.toContain('<script');
      expect(stripeCalls(stripe)).toEqual([]);
    });

    it('POST the guest checkout answers 404 PACKAGE_UNAVAILABLE and calls no Stripe method', async () => {
      const res = await send(port, 'POST', `/api/v1/packages/public/join/${B}/checkout`, {
        guest_name: 'Ann Buyer',
        guest_phone: '+14155550100',
        guest_email: 'ann@example.test',
        idempotency_key: randomUUID(),
      });
      expect(res.status).toBe(404);
      expect(JSON.parse(res.body)).toMatchObject({
        error: 'PACKAGE_UNAVAILABLE',
        message: 'This coach is not currently accepting new clients.',
      });
      expect(stripeCalls(stripe)).toEqual([]);
    });
  });
});

// ── PO6: the three in-app checkouts ───────────────────────────────────────────
describe('SWITCH-ON-BE PO6: in-app checkout for a coach who is not Stripe-ready', () => {
  const CLIENT = '0b0b0b0b-0000-4000-8000-000000000001';
  const COACH = '0c0c0c0c-0000-4000-8000-000000000002';
  const ONE_TIME = '0d0d0d0d-0000-4000-8000-000000000003';
  const RECURRING = '0e0e0e0e-0000-4000-8000-000000000004';
  const base = {
    coach_id: COACH,
    amount_cents: 4900,
    currency: 'usd',
    is_active: true,
    archived_at: null,
    published_at: new Date('2026-01-01'),
    recurring_amount_cents: null,
    recurring_interval: null,
    recurring_interval_count: null,
    trial_days: 0,
    share_token: null,
  };
  const pkgs: Record<string, Row> = {
    [ONE_TIME]: {
      ...base,
      id: ONE_TIME,
      billing_type: 'one_time',
      interval: null,
      interval_count: null,
    },
    [RECURRING]: {
      ...base,
      id: RECURRING,
      billing_type: 'recurring',
      interval: 'month',
      interval_count: 1,
      stripe_price_id: 'price_rec_4900',
    },
  };
  const users: Record<string, Row> = {
    [CLIENT]: { id: CLIENT, email: 'ann@example.test', name: 'Ann Buyer', coach_id: COACH },
    [COACH]: { id: COACH, email: 'sam@example.test', name: 'Sam' },
  };
  let account: Row | null = null;
  const stripe = recordingStripe();
  let sessions: CheckoutController;
  let subscriptions: SubscriptionCheckoutController;
  const req: any = { user: { id: CLIENT, role: 'student' } };

  beforeAll(async () => {
    const state = new ConnectModuleState();
    state.ready = true;
    const moduleRef = await Test.createTestingModule({
      controllers: [CheckoutController, SubscriptionCheckoutController],
      providers: [
        CheckoutService,
        SubscriptionCheckoutService,
        {
          provide: PrismaService,
          useValue: {
            user: {
              findUnique: jest.fn(
                async ({ where }: { where: { id: string } }) => users[where.id] ?? null,
              ),
            },
            connectAccount: { findUnique: jest.fn(async () => account) },
            // PAY-ONCE-2-BE: no web payment waits for its account step.
            guestCheckout: { findFirst: jest.fn(async () => null) },
            clientPurchase: {
              findUnique: jest.fn(async () => null),
              findFirst: jest.fn(async () => null),
            },
          },
        },
        { provide: StripeConnectApiService, useValue: stripe },
        { provide: PackagesService, useValue: { getById: async (id: string) => pkgs[id] ?? null } },
        { provide: ConnectModuleState, useValue: state },
        { provide: FeePolicyService, useValue: {} },
        {
          provide: CheckoutContractGate,
          useValue: { evaluate: async () => ({ ok: true, reason: 'contracts_disabled' }) },
        },
        {
          provide: ConnectService,
          useValue: { refreshNotReady: jest.fn(async (row: unknown) => row) },
        },
      ],
    })
      // The handlers are called directly; the sign-in guard is not part of
      // what this case proves.
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: () => true })
      .compile();
    sessions = moduleRef.get(CheckoutController);
    subscriptions = moduleRef.get(SubscriptionCheckoutController);
  });

  beforeEach(() => {
    for (const fn of Object.values(stripe)) fn.mockClear();
  });

  async function refusal(call: () => Promise<unknown>): Promise<[number, unknown]> {
    const err = await call().then(
      () => null,
      (e: unknown) => e,
    );
    expect(err).toBeInstanceOf(HttpException);
    const ex = err as HttpException;
    return [ex.getStatus(), (ex.getResponse() as { error?: string }).error];
  }

  const calls: [string, () => Promise<unknown>][] = [
    [
      'POST /v1/checkout/sessions',
      () =>
        sessions.createSession(req, {
          package_id: ONE_TIME,
          success_url: 'https://app.example/s',
          cancel_url: 'https://app.example/c',
        } as any),
    ],
    [
      'POST /v1/checkout/payment-intent',
      () =>
        sessions.createPaymentIntent(req, { package_id: ONE_TIME, idempotency_key: 'k1' } as any),
    ],
    [
      'POST /v1/checkout/subscription-intent',
      () =>
        subscriptions.createSubscriptionIntent(req, {
          package_id: RECURRING,
          idempotency_key: 'k2',
        } as any),
    ],
  ];

  it.each(calls)(
    '%s answers 409 COACH_NOT_PAYOUT_READY and calls no Stripe method',
    async (_route, call) => {
      account = {
        stripe_account_id: 'acct_notready',
        coach_user_id: COACH,
        charges_enabled: true,
        payouts_enabled: false,
        details_submitted: true,
        disabled_reason: null,
        deauthorized_at: null,
      };
      expect(await refusal(call)).toEqual([409, 'COACH_NOT_PAYOUT_READY']);
      expect(stripeCalls(stripe)).toEqual([]);
    },
  );

  it.each(calls)(
    '%s answers 409 COACH_NOT_CONNECTED with no account and calls no Stripe method',
    async (_route, call) => {
      account = null;
      expect(await refusal(call)).toEqual([409, 'COACH_NOT_CONNECTED']);
      expect(stripeCalls(stripe)).toEqual([]);
    },
  );
});

// ── PO5: the plan renewal and coach payment action switches ───────────────────
describe('SWITCH-ON-BE PO5: plan renewal and coach payment actions are on', () => {
  it('plan renewal reads on and its routes pass', () => {
    expect(isPlanRenewalEnabled()).toBe(true);
    expect(() => assertOn()).not.toThrow();
  });

  it('coach payment actions let a coach through; the flag is on for a coach and off for a client', () => {
    expect(isCoachPaymentActionsEnabled()).toBe(true);
    expect(new CoachPaymentActionsFeatureGuard().canActivate()).toBe(true);
    const flags = new FeatureFlagsService();
    expect([
      flags.evaluate({ userId: 'coach-1', role: 'coach' }).coach_payment_actions,
      flags.evaluate({ userId: 'client-1', role: 'student' }).coach_payment_actions,
    ]).toEqual([true, false]);
  });
});

// ── PO7: no Google Pay on the pay page ────────────────────────────────────────
describe('SWITCH-ON-BE PO7: the pay page never offers Google Pay', () => {
  const page: PublicPackageData = {
    package_id: 'pkg-1',
    package_name: 'Monthly coaching',
    description: null,
    price_cents: 14900,
    currency: 'usd',
    billing_cycle: 'one_time',
    trial_days: null,
    features: [],
    coach: { display_name: 'Sam', bio: null, avatar_url: null, verified: true },
    stripe_publishable_key: 'publishable-test',
    share_link_enabled: true,
    due_today_cents: 14900,
    recurring: null,
  };
  const html = renderPayPage(page, {
    token: A,
    lp: null,
    onBehalfOf: 'acct_x',
    nonce: 'n0',
    returnUrl: `https://app.example/p/${A}/done`,
  });

  // The page's own script with stand-ins for the DOM, Stripe.js and fetch
  // (the same harness as test/gc-phone.spec.ts).
  async function boot() {
    const js = [...html.matchAll(/<script nonce="[^"]+">([\s\S]*?)<\/script>/g)].pop()?.[1] ?? '';
    const cfg =
      /<script type="application\/json" id="cfg">([\s\S]*?)<\/script>/.exec(html)?.[1] ?? '{}';
    const on: Record<string, (e: unknown) => Promise<void>> = {};
    const nodes: Record<string, Record<string, unknown>> = {};
    const ids = [
      'cfg',
      'f1',
      'e1',
      'b1',
      'm1',
      'pay',
      'go',
      'msg',
      'nm',
      'ph',
      'pe',
      'ce',
      'or',
      'express',
      'f2',
      'b2',
      'm2',
      'cd',
      'rs',
      'ch',
      's3',
      'hey',
      'sum',
      'to',
      'inc0',
    ];
    for (const id of ids) {
      nodes[id] = {
        value: '',
        textContent: id === 'cfg' ? cfg : '',
        setAttribute() {},
        focus() {},
        select() {},
        addEventListener: (t: string, h: never) => (on[`${id}:${t}`] = h),
      };
    }
    const options: Record<string, unknown> = {};
    const sandbox: Record<string, unknown> = {
      document: { getElementById: (id: string) => nodes[id] },
      addEventListener() {},
      location: { origin: 'https://app.example' },
      crypto: { randomUUID },
      sessionStorage: { getItem: () => null, setItem() {}, removeItem() {} },
      fetch: async (url: string) => {
        if (url.endsWith('/check-email'))
          return { ok: true, json: async () => ({ account: 'new' }) };
        return { ok: true, json: async () => ({}) };
      },
      Stripe: () => ({
        elements: () => ({
          create: (type: string, o: unknown) => ((options[type] = o), { on() {}, mount() {} }),
          submit: async () => ({}),
        }),
        confirmPayment: async () => ({}),
      }),
    };
    sandbox.window = sandbox;
    vm.runInNewContext(js, sandbox);
    Object.assign(nodes.e1, { value: 'ann@example.test' });
    await on['f1:submit']({ preventDefault() {} });
    return options;
  }

  it('Express Checkout says never to Google Pay, Link, PayPal and Amazon Pay; the card form keeps its wallets off', async () => {
    const options = await boot();
    const express = JSON.parse(JSON.stringify(options.expressCheckout)) as {
      paymentMethods: unknown;
    };
    const card = JSON.parse(JSON.stringify(options.payment)) as { wallets: unknown };
    expect(express.paymentMethods).toEqual({
      link: 'never',
      paypal: 'never',
      amazonPay: 'never',
      googlePay: 'never',
    });
    expect(card.wallets).toEqual({ applePay: 'never', googlePay: 'never', link: 'never' });
  });
});

// ── PV-1 / PV-2: voice notes ──────────────────────────────────────────────────
const WS_A = '11111111-1111-1111-1111-111111111111';
const COHORT_A = '33333333-3333-3333-3333-333333333333';
const NOTE_A = '44444444-4444-4444-4444-444444444444';
const COACH_A_ID = '55555555-5555-5555-5555-555555555555';
const MEMBER_ID = '66666666-6666-6666-6666-666666666666';

describe('SWITCH-ON-BE PV-1: a member gets through the voice notes guard chain', () => {
  const handlers = ['issueUploadUrl', 'create', 'markHeard', 'consent', 'markConsentSeen'] as const;

  const handlerOf = (name: string) =>
    (CommunityVoiceController.prototype as unknown as Record<string, () => unknown>)[name];
  const ctxFor = (handler: () => unknown): any => {
    const req = { user: { id: MEMBER_ID, role: 'student' } };
    return {
      switchToHttp: () => ({ getRequest: () => req }),
      getHandler: () => handler,
      getClass: () => CommunityVoiceController,
    };
  };
  // A guard's answer, or the status and body it refused with.
  const outcome = (guard: () => boolean): unknown => {
    try {
      return guard();
    } catch (e) {
      return e instanceof HttpException ? [e.getStatus(), e.getResponse()] : e;
    }
  };

  it.each(handlers)(
    '%s: a member passes the role, community and voice guards (auth runs first)',
    (name) => {
      const handler = handlerOf(name);
      expect(Reflect.getMetadata(GUARDS_METADATA, handler)).toEqual([
        JwtAuthGuard,
        RolesGuard,
        CommunityFeatureFlagGuard,
        CommunityVoiceEnabledGuard,
      ]);
      const ctx = ctxFor(handler);
      expect([
        outcome(() => new RolesGuard(new Reflector()).canActivate(ctx)),
        outcome(() => new CommunityFeatureFlagGuard(new Reflector()).canActivate(ctx)),
        outcome(() => new CommunityVoiceEnabledGuard().canActivate(ctx)),
      ]).toEqual([true, true, true]);
    },
  );

  it('with the switch unset the voice guard answers 503 community.disabled (so the pin above is a real one)', () => {
    delete process.env.FEATURE_COMMUNITY_VOICE_NOTES;
    const ctx = ctxFor(handlerOf('create'));
    expect(outcome(() => new CommunityVoiceEnabledGuard().canActivate(ctx))).toEqual([
      503,
      COMMUNITY_DISABLED_BODY,
    ]);
  });
});

describe('SWITCH-ON-BE PV-2: voice notes are free for every member', () => {
  const VALID_CREATE = {
    storage_key: '',
    cohort_id: COHORT_A,
    conversation_id: undefined,
    duration_ms: 5000,
    bytes: 120000,
    mime_type: 'audio/mp4' as const,
  };
  const note = {
    id: NOTE_A,
    workspace_id: WS_A,
    cohort_id: COHORT_A,
    conversation_id: null,
    author_id: MEMBER_ID,
    storage_key: `${MEMBER_ID}/1700000000-abc.m4a`,
    duration_ms: 5000,
    bytes: BigInt(120000),
    mime_type: 'audio/mp4',
    waveform_peaks: null,
    created_at: new Date('2026-03-01T00:00:00.000Z'),
    soft_deleted_at: null,
    removed_by_user_id: null,
  };
  const freeMember = Object.assign(makeUser({ id: MEMBER_ID, role: 'student' }), {
    plan_tier: 'free',
  });

  function service(): CommunityVoiceService {
    const access = {
      findWorkspace: jest.fn().mockResolvedValue({ id: WS_A }),
      findCohort: jest.fn().mockResolvedValue({ id: COHORT_A, workspace_id: WS_A }),
      isWorkspaceCoach: jest.fn().mockResolvedValue(false),
      canAccessWorkspace: jest.fn().mockResolvedValue(true),
      canAccessCohort: jest.fn().mockResolvedValue(true),
      assertCanPost: jest.fn().mockResolvedValue(undefined),
      listAccessibleCohortIds: jest.fn().mockResolvedValue([COHORT_A]),
      membershipInWorkspace: jest.fn().mockResolvedValue(true),
    };
    const repo = {
      findByStorageKey: jest.fn().mockResolvedValue(null),
      createVoiceNote: jest.fn().mockResolvedValue({ row: note, replayed: false }),
      findById: jest.fn().mockResolvedValue(note),
      viewExtras: jest.fn().mockResolvedValue({
        coachId: COACH_A_ID,
        names: new Map<string, string | null>([[MEMBER_ID, 'Sam Rivers']]),
        fullName: () => false,
        heardAt: new Map<string, Date>(),
        chat: new Map<string, { parent_message_id: string | null }>(),
      }),
      isPublicRowOfMyClient: jest.fn().mockResolvedValue(false),
    };
    const upload = {
      createSignedUpload: jest.fn().mockResolvedValue({
        upload_url: 'https://signed.upload/put',
        public_url: `https://x/object/public/voice-notes/${MEMBER_ID}/1700000000-abc.m4a`,
        expires_at: '2026-03-01T00:10:00.000Z',
      }),
      createSignedUploadWithKey: jest.fn().mockResolvedValue({
        upload_url: 'https://signed.upload/put',
        public_url: `https://x/object/public/voice-notes/${MEMBER_ID}/1700000000-abc.m4a`,
        storage_key: `${MEMBER_ID}/1700000000-abc.m4a`,
        expires_at: '2026-03-01T00:10:00.000Z',
      }),
      statObject: jest
        .fn()
        .mockResolvedValue({ state: 'present', size: 120000, contentType: 'audio/mp4' }),
      createSignedDownload: jest.fn().mockResolvedValue('https://signed.download/get'),
      bucket: jest.fn().mockReturnValue('voice-notes'),
      ttlSeconds: jest.fn().mockReturnValue(600),
    };
    const realtime = {
      cohortShard: jest.fn().mockReturnValue(0),
      channels: { cohort: jest.fn().mockReturnValue('community:cohort:x:messages:0') },
      broadcastCommunityEvent: jest.fn().mockResolvedValue(undefined),
    };
    const analytics = { capture: jest.fn() };
    return new CommunityVoiceService(
      stub(access),
      stub(repo),
      stub(upload),
      stub(realtime),
      stub(analytics),
      safetyWithBlocks(),
    );
  }

  beforeEach(() => {
    process.env.FEATURE_COMMUNITY_TELEMETRY = 'true';
    process.env.VOICE_KEY_SIGNING_SECRET = 'test-voice-key-secret';
    VALID_CREATE.storage_key = mintVoiceKey(MEMBER_ID, 'm4a');
  });

  it('a free-tier member gets an upload URL and posts, with the manifest value of REQUIRE_ENTITLEMENT', async () => {
    const voice = service();
    await expect(
      voice.issueUploadUrl(freeMember, WS_A, {
        duration_ms: 5000,
        bytes: 120000,
        mime_type: 'audio/mp4',
      }),
    ).resolves.toMatchObject({ upload_url: 'https://signed.upload/put' });
    const made = await voice.create(freeMember, WS_A, VALID_CREATE);
    expect(made.voice_note.id).toBe(NOTE_A);
  });

  it('the same member is refused if REQUIRE_ENTITLEMENT were "true" (so the pin above is a real one)', async () => {
    process.env.FEATURE_COMMUNITY_VOICE_NOTES_REQUIRE_ENTITLEMENT = 'true';
    const voice = service();
    await expect(
      voice.issueUploadUrl(freeMember, WS_A, {
        duration_ms: 5000,
        bytes: 120000,
        mime_type: 'audio/mp4',
      }),
    ).rejects.toBeInstanceOf(ForbiddenException);
    await expect(voice.create(freeMember, WS_A, VALID_CREATE)).rejects.toBeInstanceOf(
      ForbiddenException,
    );
  });
});

// ── PR-1: live chat ───────────────────────────────────────────────────────────
describe('SWITCH-ON-BE PR-1: live chat sends on the private per-person topic', () => {
  const EVENT = COMMUNITY_BROADCAST_EVENTS.messageCreated;
  const META = { distinctId: 'u-1', channelKind: 'cohort' } as const;
  const PAYLOAD: MessageCreatedPayload = {
    id: 'm-1',
    cohortId: 'c-1',
    authorId: 'u-1',
    createdAt: '2026-10-02T00:00:00.000Z',
  };

  function harness() {
    jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const channels: { topic: string; config: unknown; httpSend: jest.Mock }[] = [];
    const client = {
      channel: jest.fn((topic: string, params: { config: unknown }) => {
        const ch = {
          topic,
          config: params.config,
          httpSend: jest.fn(async () => ({ success: true })),
        };
        channels.push(ch);
        return ch;
      }),
      removeChannel: jest.fn(async () => 'ok'),
    };
    const supabase: SupabaseService = Object.assign(Object.create(SupabaseService.prototype), {
      getClient: () => client,
    });
    const analytics: AnalyticsService = Object.assign(Object.create(AnalyticsService.prototype), {
      capture: jest.fn(),
    });
    const prisma = {
      $queryRaw: jest.fn(async () => []),
      communityWorkspace: { findUnique: jest.fn(async () => null) },
    };
    const realtime = new CommunityRealtimeService(supabase, analytics, stub<PrismaService>(prisma));
    return { channels, client, prisma, realtime };
  }

  it('a ping to a person opens their private topic and sends the event', async () => {
    const { channels, client, realtime } = harness();

    await realtime.broadcastCommunityEvent({ people: ['p-1'] }, EVENT, PAYLOAD, META);

    expect(channels.map((c) => [c.topic, c.config])).toEqual([
      ['community:user:p-1', { private: true }],
    ]);
    expect(channels[0].httpSend).toHaveBeenCalledWith(EVENT, PAYLOAD, { timeout: 1500 });
    expect(client.removeChannel).toHaveBeenCalledTimes(1);
  });

  it("with the switch at 'false' a new message sends no ping", async () => {
    process.env.FEATURE_COMMUNITY_REALTIME = 'false';
    const { client, prisma, realtime } = harness();

    await realtime.broadcastCommunityEvent({ people: ['p-1'] }, EVENT, PAYLOAD, META);

    expect(client.channel).not.toHaveBeenCalled();
    expect(prisma.$queryRaw).not.toHaveBeenCalled();
  });
});
