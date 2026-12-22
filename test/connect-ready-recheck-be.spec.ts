/**
 * CONNECT-READY-RECHECK-BE (OR-DYN-9, #ALM-E157): the server asks Stripe once,
 * while it starts, whether Connect is usable. When that one call failed, every
 * coach and client read "Connect is off" until someone restarted the server.
 * A money request that finds the gate not ready because that call failed now
 * asks again and uses the fresh answer itself.
 *
 * c1-c9  the clock, the shared call, the failures and the heal
 * k1-k3  a missing or malformed key is never asked again
 * t1-t2  the real Stripe client: its own limit, and an answer that never ends
 * d      every money door that reads the gate, healed and still not ready
 * p1-p3  "Check again" on a plan the app is still confirming
 *
 * No Stripe call leaves this file: the client is a fake, or fetch is.
 */
import { HttpException, Logger } from '@nestjs/common';
import type { AuthedRequest } from '../src/auth/auth-request';
import { CheckoutService } from '../src/checkout/checkout.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import { ConnectController } from '../src/connect/connect.controller';
import { ConnectModule } from '../src/connect/connect.module';
import { ConnectModuleState } from '../src/connect/connect.module-state';
import {
  StripeConnectApiError,
  StripeConnectApiService,
} from '../src/connect/stripe-connect-api.service';

const SECOND = 1_000;
const BOOT_AT = new Date('2026-12-22T02:00:00.000Z');
const SLOW = 'This operation was aborted';
// Shaped like a real key, joined here so no key-like text sits in the file.
const KEY = ['sk', 'test', 'notARealKey123'].join('_');

const ENV = ['NODE_ENV', 'STRIPE_SECRET_KEY', 'FLY_APP_NAME'] as const;
const envBefore = new Map(ENV.map((k) => [k, process.env[k]]));
function restoreEnv() {
  for (const [k, v] of envBefore) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
}

let warn: jest.SpyInstance;
let log: jest.SpyInstance;
const lines = (spy: jest.SpyInstance) => spy.mock.calls.map((c) => String(c[0]));

beforeEach(() => {
  jest.useFakeTimers({ now: BOOT_AT });
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  restoreEnv();
});

/** Start the real module as production does: the boot call to Stripe runs. */
async function boot(stripe: unknown): Promise<ConnectModuleState> {
  const state = new ConnectModuleState();
  const mod: ConnectModule = Reflect.construct(ConnectModule, [state, stripe]);
  process.env.NODE_ENV = 'production';
  process.env.FLY_APP_NAME = 'example-app';
  try {
    const started = mod.onModuleInit();
    await jest.advanceTimersByTimeAsync(0);
    await started;
  } finally {
    process.env.NODE_ENV = 'test';
  }
  return state;
}

/** A Stripe client whose boot call failed; `ask` answers every later one. */
function slowAtBoot() {
  const ask = jest.fn<Promise<true>, []>().mockRejectedValueOnce(new Error(SLOW));
  ask.mockResolvedValue(true);
  return { ask, requestTimeoutMs: 10_000, requireSecret: () => KEY, assertPlatformEnabled: ask };
}

// The two fields the routes read of a signed-in request.
const REQ: AuthedRequest = Object.assign(Object.create(null), {
  user: { id: 'coach-1', role: 'coach' },
});

/** The older Get paid route, over a service that only records that it was reached. */
function getPaid(state: ConnectModuleState) {
  const reached = jest.fn(async () => ({ url: 'https://example.org/start', expires_at: 1 }));
  const ctrl: ConnectController = Reflect.construct(ConnectController, [
    state,
    { createOnboardingLink: reached },
  ]);
  return { reached, tap: () => outcome(ctrl.onboardingLink(REQ)) };
}

type Outcome = { status: number; body: unknown };
async function outcome(p: Promise<unknown>): Promise<Outcome> {
  try {
    return { status: 200, body: await p };
  } catch (err) {
    if (err instanceof HttpException) return { status: err.getStatus(), body: err.getResponse() };
    return { status: -1, body: String(err) };
  }
}

const OFF_TODAY: Outcome = {
  status: 503,
  body: { error: 'CONNECT_NOT_CONFIGURED', message: SLOW },
};

describe('CONNECT-READY-RECHECK-BE the clock and the shared call', () => {
  it('c1 59 seconds after the start: no second call to Stripe, the same 503 at once', async () => {
    const stripe = slowAtBoot();
    const { tap, reached } = getPaid(await boot(stripe));
    await jest.advanceTimersByTimeAsync(59 * SECOND);
    expect(await tap()).toEqual(OFF_TODAY);
    expect(stripe.ask).toHaveBeenCalledTimes(1);
    expect(reached).not.toHaveBeenCalled();
  });

  it('c2 60 seconds after the start: one more call, and that same tap goes through', async () => {
    const stripe = slowAtBoot();
    const { tap, reached } = getPaid(await boot(stripe));
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    expect(await tap()).toMatchObject({ status: 200 });
    expect(stripe.ask).toHaveBeenCalledTimes(2);
    expect(reached).toHaveBeenCalledTimes(1);
  });

  it('c3 ten taps at once share one call, and all ten go through', async () => {
    const stripe = slowAtBoot();
    const { tap, reached } = getPaid(await boot(stripe));
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    let answer: (v: true) => void = () => undefined;
    stripe.ask.mockReturnValueOnce(new Promise<true>((resolve) => (answer = resolve)));
    const taps = Array.from({ length: 10 }, () => tap());
    // The answer comes 5 seconds later: every tap waits for it, none asks again.
    await jest.advanceTimersByTimeAsync(5 * SECOND);
    expect(reached).not.toHaveBeenCalled();
    answer(true);
    expect((await Promise.all(taps)).map((t) => t.status)).toEqual(Array(10).fill(200));
    expect(stripe.ask).toHaveBeenCalledTimes(2);
  });

  it('c4 a refused re-check: the same 503 and words, then 59 s quiet, then one more call heals', async () => {
    const stripe = slowAtBoot();
    const state = await boot(stripe);
    const { tap, reached } = getPaid(state);
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    stripe.ask.mockRejectedValueOnce(
      new StripeConnectApiError('another refusal', 503, 'api_key_expired', null),
    );
    expect(await tap()).toEqual(OFF_TODAY);
    expect(state.ready).toBe(false);
    expect(stripe.ask).toHaveBeenCalledTimes(2);

    await jest.advanceTimersByTimeAsync(59 * SECOND);
    expect(await tap()).toEqual(OFF_TODAY);
    expect(stripe.ask).toHaveBeenCalledTimes(2);
    expect(reached).not.toHaveBeenCalled();

    await jest.advanceTimersByTimeAsync(1 * SECOND);
    expect(await tap()).toMatchObject({ status: 200 });
    expect(stripe.ask).toHaveBeenCalledTimes(3);
  });

  it('c5 an answer that never comes: 503 after the limit, a late yes is ignored, the next minute heals', async () => {
    const stripe = slowAtBoot();
    const state = await boot(stripe);
    const { tap } = getPaid(state);
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    let answer: (v: true) => void = () => undefined;
    stripe.ask.mockReturnValueOnce(new Promise<true>((resolve) => (answer = resolve)));
    const settled = jest.fn();
    const waiting = tap().then((o) => (settled(), o));
    await jest.advanceTimersByTimeAsync(10_999);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(await waiting).toEqual(OFF_TODAY);

    answer(true);
    await jest.advanceTimersByTimeAsync(0);
    expect(state.ready).toBe(false);
    expect(lines(log)).toEqual([]);

    // The minute runs from the start of the last call: 11 s are already gone.
    await jest.advanceTimersByTimeAsync(48_999);
    expect(await tap()).toEqual(OFF_TODAY);
    await jest.advanceTimersByTimeAsync(1);
    expect(await tap()).toMatchObject({ status: 200 });
    expect(stripe.ask).toHaveBeenCalledTimes(3);
  });

  it('c6 a re-check that heals logs one line, clears the reason and never asks again', async () => {
    const stripe = slowAtBoot();
    const state = await boot(stripe);
    const { tap } = getPaid(state);
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    await Promise.all([tap(), tap(), tap()]);
    expect(state).toMatchObject({ ready: true, reason: null });
    await jest.advanceTimersByTimeAsync(24 * 3600 * SECOND);
    expect(await tap()).toMatchObject({ status: 200 });
    expect(stripe.ask).toHaveBeenCalledTimes(2);
    expect(lines(log)).toEqual(['Stripe Connect platform re-check passed; routes enabled.']);
  });

  it('c7 once ready it stays ready, whatever Stripe answers later', async () => {
    const stripe = slowAtBoot();
    const state = await boot(stripe);
    const { tap } = getPaid(state);
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    await tap();
    stripe.ask.mockRejectedValue(new Error('down'));
    await jest.advanceTimersByTimeAsync(3600 * SECOND);
    expect(await tap()).toMatchObject({ status: 200 });
    expect(state.ready).toBe(true);
  });

  it('c8 the start itself logs the same line as before and asks once', async () => {
    const stripe = slowAtBoot();
    const state = await boot(stripe);
    expect(state).toMatchObject({ ready: false, reason: SLOW });
    expect(lines(warn)).toEqual([`Connect routes disabled: ${SLOW}`]);
    expect(stripe.ask).toHaveBeenCalledTimes(1);
  });

  it('c9 a good start needs no re-check', async () => {
    const stripe = slowAtBoot();
    stripe.ask.mockReset().mockResolvedValue(true);
    const { tap } = getPaid(await boot(stripe));
    await jest.advanceTimersByTimeAsync(3600 * SECOND);
    expect(await tap()).toMatchObject({ status: 200 });
    expect(stripe.ask).toHaveBeenCalledTimes(1);
  });
});

describe('CONNECT-READY-RECHECK-BE a key that cannot heal without a restart', () => {
  it.each([
    ['k1 no key', undefined, 'STRIPE_SECRET_KEY is unset'],
    ['k2 an empty key', '', 'STRIPE_SECRET_KEY is unset'],
    ['k3 a malformed key', 'not a key', 'does not look like a Stripe secret key'],
  ])('%s: the same 503 all day, and Stripe is never called', async (_n, key, words) => {
    const fetchSpy = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response('{}'));
    if (key === undefined) delete process.env.STRIPE_SECRET_KEY;
    else process.env.STRIPE_SECRET_KEY = key;
    const stripe = new StripeConnectApiService();
    const ask = jest.spyOn(stripe, 'assertPlatformEnabled');
    const { tap, reached } = getPaid(await boot(stripe));
    for (const wait of [0, 60, 3600, 24 * 3600]) {
      await jest.advanceTimersByTimeAsync(wait * SECOND);
      expect(await tap()).toEqual({
        status: 503,
        body: { error: 'CONNECT_NOT_CONFIGURED', message: expect.stringContaining(words) },
      });
    }
    expect(ask).not.toHaveBeenCalled();
    expect(fetchSpy).not.toHaveBeenCalled();
    expect(reached).not.toHaveBeenCalled();
  });
});

describe('CONNECT-READY-RECHECK-BE the real Stripe client', () => {
  /** Never answers; ends only when the client gives up, as fetch does. */
  const silent: typeof fetch = (_url, init) =>
    new Promise((_, reject) => {
      init?.signal?.addEventListener('abort', () => reject(new Error(SLOW)));
    });
  /** A refusal whose text never finishes arriving. */
  const halfAnswer: typeof fetch = async () =>
    Object.assign(new Response(null, { status: 500 }), {
      text: () => new Promise<string>(() => undefined),
    });

  it.each([
    ['t1 no answer at all: the client gives up after its own 10 seconds', silent, 10 * SECOND],
    ['t2 a refusal that never finishes: given up after 11 seconds', halfAnswer, 11 * SECOND],
  ])('%s', async (_n, hang, limit) => {
    process.env.STRIPE_SECRET_KEY = KEY;
    const refusal = JSON.stringify({ error: { message: 'busy' } });
    const fetchSpy = jest
      .spyOn(globalThis, 'fetch')
      .mockResolvedValueOnce(new Response(refusal, { status: 500 }));
    const state = await boot(new StripeConnectApiService());
    const { tap } = getPaid(state);
    const off = {
      status: 503,
      body: { error: 'CONNECT_NOT_CONFIGURED', message: expect.stringContaining('busy') },
    };
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    fetchSpy.mockImplementationOnce(hang);
    const settled = jest.fn();
    const waiting = tap().then((o) => (settled(), o));
    await jest.advanceTimersByTimeAsync(limit - 1);
    expect(settled).not.toHaveBeenCalled();
    await jest.advanceTimersByTimeAsync(1);
    expect(settled).toHaveBeenCalledTimes(1);
    expect(await waiting).toEqual(off);

    await jest.advanceTimersByTimeAsync(60 * SECOND);
    fetchSpy.mockResolvedValueOnce(new Response('{}', { status: 200 }));
    expect(await tap()).toMatchObject({ status: 200 });
    expect(fetchSpy).toHaveBeenCalledTimes(3);
    expect(JSON.stringify([warn.mock.calls, log.mock.calls])).not.toContain(KEY);
  });
});

/** Any call on it, at any depth, is recorded and ends the request there. */
function pastTheGate(reached: jest.Mock): unknown {
  const target = () => {
    reached();
    throw new Error('past the gate');
  };
  return new Proxy(target, { get: () => pastTheGate(reached) });
}

const GENERIC = { error: 'CONNECT_NOT_CONFIGURED', message: SLOW };
const NOTHING_CHARGED = {
  code: 'CONNECT_NOT_CONFIGURED',
  error: 'CONNECT_NOT_CONFIGURED',
  message: 'Payments are not switched on here yet, so this plan cannot start. Nothing was charged.',
};

type Door = (state: ConnectModuleState, beyond: unknown) => Promise<unknown>;
const legacy =
  (method: 'createAccount' | 'onboardingLink' | 'dashboardLink' | 'me'): Door =>
  (state, beyond) =>
    Reflect.apply(
      ConnectController.prototype[method],
      Reflect.construct(ConnectController, [state, beyond]),
      [REQ, {}],
    );
const oneTime = (state: ConnectModuleState, beyond: unknown): CheckoutService =>
  Reflect.construct(CheckoutService, [beyond, beyond, beyond, state, beyond, beyond]);
const plans = (
  state: ConnectModuleState,
  prisma: unknown,
  stripe: unknown = prisma,
): SubscriptionCheckoutService =>
  Reflect.construct(SubscriptionCheckoutService, [prisma, stripe, prisma, state, prisma, {}]);

const DOORS: Array<[string, Door, unknown]> = [
  [
    'POST /coach/connect/onboarding-link (Get paid)',
    (state, beyond) => {
      const svc: CoachConnectService = Reflect.construct(CoachConnectService, [
        ...[beyond, beyond, beyond, state, beyond, beyond],
      ]);
      return svc.createOnboardingLink('coach-1');
    },
    GENERIC,
  ],
  ['POST /v1/connect/accounts/create', legacy('createAccount'), GENERIC],
  ['POST /v1/connect/accounts/onboarding-link', legacy('onboardingLink'), GENERIC],
  ['POST /v1/connect/accounts/dashboard-link', legacy('dashboardLink'), GENERIC],
  ['GET /v1/connect/accounts/me', legacy('me'), GENERIC],
  [
    'POST /v1/checkout/sessions',
    (state, beyond) => oneTime(state, beyond).createCheckoutForClient('c-1', { package_id: 'p-1' }),
    GENERIC,
  ],
  [
    'POST /v1/checkout/payment-intent',
    (state, beyond) =>
      oneTime(state, beyond).createPaymentIntentForClient('c-1', {
        package_id: 'p-1',
        idempotency_key: 'k-1',
      }),
    GENERIC,
  ],
  [
    'POST /v1/checkout/billing-portal',
    (state, beyond) => oneTime(state, beyond).createBillingPortalSession('c-1'),
    GENERIC,
  ],
  [
    'POST /v1/checkout/subscription-intent',
    (state, beyond) =>
      plans(state, beyond).createSubscriptionIntent('c-1', {
        package_id: 'p-1',
        idempotency_key: 'k-1',
      }),
    NOTHING_CHARGED,
  ],
  [
    'POST /v1/checkout/subscriptions/:id/resume',
    (state, beyond) => plans(state, beyond).resumePlan('c-1', 'buy-1', 'k-1'),
    NOTHING_CHARGED,
  ],
];

describe('CONNECT-READY-RECHECK-BE every money door asks again', () => {
  it.each(DOORS)('d healed: %s goes on in the same request', async (_name, door) => {
    const stripe = slowAtBoot();
    const state = await boot(stripe);
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    const reached = jest.fn();
    const out = await outcome(door(state, pastTheGate(reached)));
    expect(out.status).not.toBe(503);
    expect(reached).toHaveBeenCalledTimes(1);
    expect(stripe.ask).toHaveBeenCalledTimes(2);
  });

  it.each(DOORS)(
    'd still off: %s asks once and stops with the same 503',
    async (_n, door, body) => {
      const stripe = slowAtBoot();
      const state = await boot(stripe);
      stripe.ask.mockRejectedValue(new Error('still down'));
      await jest.advanceTimersByTimeAsync(60 * SECOND);
      const reached = jest.fn();
      expect(await outcome(door(state, pastTheGate(reached)))).toEqual({ status: 503, body });
      expect(reached).not.toHaveBeenCalled();
      expect(stripe.ask).toHaveBeenCalledTimes(2);
    },
  );
});

describe('CONNECT-READY-RECHECK-BE a plan the app is still confirming', () => {
  async function plan() {
    const stripe = slowAtBoot();
    const state = await boot(stripe);
    const row = {
      ...{ id: 'buy-1', client_user_id: 'c-1', coach_user_id: 'coach-1', package_id: 'p-1' },
      ...{ status: 'pending', billing_type: 'recurring', stripe_subscription_id: 'plan-1' },
      ...{ entitlement_active: false, trial_started_at: null, cancel_at_period_end: false },
      ...{ amount_cents: 4900, currency: 'usd', current_period_end: null, checkout_terms: null },
    };
    const prisma = {
      clientPurchase: { findFirst: jest.fn(async () => row) },
      coachPackage: { findUnique: jest.fn(async () => null) },
    };
    const read = jest.fn(async () => ({ id: 'plan-1', status: 'active' }));
    const svc = plans(state, prisma, { retrieveSubscriptionForCheckout: read });
    return { stripe, read, look: async () => (await svc.getPlan('c-1', 'buy-1')).checkout_state };
  }

  it('p1 inside the minute: "unknown" at once, as today', async () => {
    const { stripe, read, look } = await plan();
    await jest.advanceTimersByTimeAsync(59 * SECOND);
    expect(await look()).toBe('unknown');
    expect(stripe.ask).toHaveBeenCalledTimes(1);
    expect(read).not.toHaveBeenCalled();
  });

  it('p2 healed: the paid plan reads "paid" in the same request', async () => {
    const { read, look } = await plan();
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    expect(await look()).toBe('paid');
    expect(read).toHaveBeenCalledTimes(1);
  });

  it('p3 still off: one ask, then "unknown" as today', async () => {
    const { stripe, read, look } = await plan();
    stripe.ask.mockRejectedValue(new Error('still down'));
    await jest.advanceTimersByTimeAsync(60 * SECOND);
    expect(await look()).toBe('unknown');
    expect(stripe.ask).toHaveBeenCalledTimes(2);
    expect(read).not.toHaveBeenCalled();
  });
});
