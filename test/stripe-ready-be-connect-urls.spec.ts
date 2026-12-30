/**
 * STRIPE-READY-BE (owner list item 23, #ALM-E130, #ALM-E128): the Stripe
 * Connect return and refresh addresses.
 *
 * U1-U7  the server builds both addresses from FLY_APP_NAME when they are
 *        unset; an explicit setting wins; neither gives today's 503; only
 *        https values are accepted.
 * U8     the built paths really route to the return and refresh pages
 *        (global prefix "api" as in main.ts).
 * U9     the boot check reads the same resolution (no "unset" warning when
 *        FLY_APP_NAME builds them; the warning stays when nothing does).
 * O1-O3  the order fix: no Stripe Express account is created when the
 *        addresses cannot be resolved.
 */
import 'reflect-metadata';
import * as fs from 'fs';
import * as http from 'http';
import * as path from 'path';
import { Logger, type INestApplication } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { CoachConnectService } from '../src/coach-connect/coach-connect.service';
import {
  CONNECT_APP_REFRESH_URL,
  CONNECT_APP_RETURN_URL,
  ConnectOnboardingReturnController,
} from '../src/connect/connect-onboarding-return.controller';
import { ConnectModule } from '../src/connect/connect.module';
import { ConnectModuleState } from '../src/connect/connect.module-state';
import { ConnectService } from '../src/connect/connect.service';
import { StripeConnectApiError } from '../src/connect/stripe-connect-api.service';

const KEYS = [
  'STRIPE_CONNECT_RETURN_URL',
  'STRIPE_CONNECT_REFRESH_URL',
  'FLY_APP_NAME',
  'NODE_ENV',
] as const;
type Key = (typeof KEYS)[number];

async function withEnv(
  values: Partial<Record<Key, string | undefined>>,
  fn: () => Promise<void> | void,
) {
  const before: Partial<Record<Key, string | undefined>> = {};
  for (const k of KEYS) before[k] = process.env[k];
  for (const k of KEYS) {
    if (k === 'NODE_ENV' && !(k in values)) continue;
    const v = values[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    await fn();
  } finally {
    for (const k of KEYS) {
      if (before[k] === undefined) delete process.env[k];
      else process.env[k] = before[k];
    }
  }
}

const ROW = {
  id: 'ca-1',
  coach_user_id: 'coach-1',
  stripe_account_id: 'acct_test_coach1',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  disabled_reason: null,
  deauthorized_at: null,
};

function stripeFake() {
  return {
    createExpressAccount: jest.fn(async () => ({
      id: 'acct_test_new',
      country: 'US',
      default_currency: 'usd',
      charges_enabled: false,
      payouts_enabled: false,
      details_submitted: false,
      requirements: null,
    })),
    createAccountLink: jest.fn(async (_args: { refreshUrl: string; returnUrl: string }) => ({
      url: 'https://connect.stripe.com/setup/e/test',
      expires_at: 1_900_000_000,
    })),
    isConfigured: () => true,
  };
}

function prismaFake(row: typeof ROW | null) {
  let saved = row;
  return {
    connectAccount: {
      findUnique: jest.fn(async () => saved),
      create: jest.fn(async ({ data }: { data: Record<string, unknown> }) => {
        saved = { ...ROW, ...data } as typeof ROW;
        return saved;
      }),
    },
    user: { findUnique: jest.fn(async () => ({ email: null })) },
  };
}

async function linkArgs(env: Partial<Record<Key, string | undefined>>) {
  const stripe = stripeFake();
  const svc = new ConnectService(prismaFake(ROW) as never, stripe as never);
  let out: { refreshUrl: string; returnUrl: string } | null = null;
  let error: unknown = null;
  await withEnv(env, async () => {
    try {
      await svc.createOnboardingLink('coach-1');
      out = stripe.createAccountLink.mock.calls[0][0];
    } catch (err) {
      error = err;
    }
  });
  return { out: out as { refreshUrl: string; returnUrl: string } | null, error };
}

describe('STRIPE-READY-BE Connect return and refresh addresses', () => {
  it('U1 unset + FLY_APP_NAME: the server builds both https addresses itself', async () => {
    const { out, error } = await linkArgs({ FLY_APP_NAME: 'backend-spring-lake-3890' });
    expect(error).toBeNull();
    expect(out).toEqual(
      expect.objectContaining({
        returnUrl: 'https://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/return',
        refreshUrl: 'https://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/refresh',
      }),
    );
  });

  it('U2 an explicit https setting wins over the built one (each key on its own)', async () => {
    const { out, error } = await linkArgs({
      FLY_APP_NAME: 'backend-spring-lake-3890',
      STRIPE_CONNECT_RETURN_URL: 'https://app.example.org/connect/done',
    });
    expect(error).toBeNull();
    expect(out?.returnUrl).toBe('https://app.example.org/connect/done');
    expect(out?.refreshUrl).toBe(
      'https://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/refresh',
    );
  });

  it("U3 neither set: today's 503 configuration_missing, unchanged, and no Stripe call", async () => {
    const stripe = stripeFake();
    const svc = new ConnectService(prismaFake(ROW) as never, stripe as never);
    await withEnv({}, async () => {
      const err = await svc.createOnboardingLink('coach-1').catch((e) => e);
      expect(err).toBeInstanceOf(StripeConnectApiError);
      expect(err).toMatchObject({ httpStatus: 503, stripeCode: 'configuration_missing' });
      expect((err as Error).message).toBe(
        'STRIPE_CONNECT_REFRESH_URL is unset — Stripe Connect onboarding links cannot be issued. Set it in env (mobile deep link or HTTPS URL).',
      );
    });
    expect(stripe.createAccountLink).not.toHaveBeenCalled();
  });

  const GOOD = {
    STRIPE_CONNECT_RETURN_URL: 'https://app.example.org/connect/return',
    STRIPE_CONNECT_REFRESH_URL: 'https://app.example.org/connect/refresh',
  };
  it.each([
    [
      'an http value',
      {
        STRIPE_CONNECT_RETURN_URL:
          'http://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/return',
      },
    ],
    ['an app-scheme value', { STRIPE_CONNECT_REFRESH_URL: 'tgp://connect/onboarding/refresh' }],
    ['a malformed value', { STRIPE_CONNECT_RETURN_URL: 'https://' }],
    ['a value with spaces', { STRIPE_CONNECT_REFRESH_URL: 'https://bad host/x' }],
  ])(
    'U4 %s is refused with a 503 (never sent to Stripe), even when FLY_APP_NAME could build one',
    async (_n, env) => {
      const { out, error } = await linkArgs({
        FLY_APP_NAME: 'backend-spring-lake-3890',
        ...GOOD,
        ...env,
      });
      expect(out).toBeNull();
      expect(error).toBeInstanceOf(StripeConnectApiError);
      expect(error).toMatchObject({ httpStatus: 503 });
    },
  );

  it.each([['Bad_Name'], ['a b'], ['evil.com/x'], ['']])(
    'U5 a FLY_APP_NAME that is not a Fly app name (%p) builds nothing: the 503 stays',
    async (name) => {
      const { out, error } = await linkArgs({ FLY_APP_NAME: name });
      expect(out).toBeNull();
      expect(error).toMatchObject({ httpStatus: 503, stripeCode: 'configuration_missing' });
    },
  );

  it('U6 the 503 names no value: no address, app name or secret is echoed', async () => {
    const { error } = await linkArgs({
      ...GOOD,
      STRIPE_CONNECT_RETURN_URL: 'http://private.example.org/x?token=abc',
    });
    expect(error).toMatchObject({ httpStatus: 503 });
    expect((error as Error).message).not.toContain('private.example.org');
    expect((error as Error).message).not.toContain('token=abc');
  });

  it('U7 the env registry rows say the server builds them (not "returns 503" alone)', async () => {
    const { ENV_RULES } = await import('../src/common/env-validation');
    for (const name of ['STRIPE_CONNECT_RETURN_URL', 'STRIPE_CONNECT_REFRESH_URL']) {
      const row = ENV_RULES.find((r) => r.name === name);
      expect(row?.default).toContain('FLY_APP_NAME');
    }
  });
});

describe('STRIPE-READY-BE U8 the built paths route to the return and refresh pages', () => {
  let app: INestApplication;
  let base = '';
  beforeAll(async () => {
    const mod = await Test.createTestingModule({
      controllers: [ConnectOnboardingReturnController],
    }).compile();
    app = mod.createNestApplication();
    // main.ts: app.setGlobalPrefix('api', { exclude: [...] }) and no exclude names the connect pages.
    const main = fs.readFileSync(path.join(__dirname, '..', 'src', 'main.ts'), 'utf8');
    expect(main).toContain("app.setGlobalPrefix('api', {");
    expect(main).not.toMatch(/'v1\/connect/);
    app.setGlobalPrefix('api');
    await app.listen(0);
    base = `http://127.0.0.1:${(app.getHttpServer().address() as { port: number }).port}`;
  });
  afterAll(async () => {
    await app?.close();
  });

  const get = (p: string) =>
    new Promise<{ status: number; location?: string }>((resolve, reject) => {
      http
        .get(`${base}${p}`, (res) => {
          res.resume();
          res.on('end', () =>
            resolve({ status: res.statusCode ?? 0, location: res.headers.location }),
          );
        })
        .on('error', reject);
    });

  it('GET <built return path> answers 302 to the app return link; <built refresh path> to the refresh link', async () => {
    const { out } = await linkArgs({ FLY_APP_NAME: 'backend-spring-lake-3890' });
    expect(out).not.toBeNull();
    const ret = await get(new URL(out!.returnUrl).pathname);
    expect(ret).toEqual({ status: 302, location: CONNECT_APP_RETURN_URL });
    const ref = await get(new URL(out!.refreshUrl).pathname);
    expect(ref).toEqual({ status: 302, location: CONNECT_APP_REFRESH_URL });
  });

  it('docs/connect-setup.md step 7 names the same two paths and says the owner sets nothing', () => {
    const doc = fs.readFileSync(path.join(__dirname, '..', 'docs', 'connect-setup.md'), 'utf8');
    const step7 = doc.slice(doc.indexOf('### 7.'), doc.indexOf('### 8.'));
    expect(step7).toContain('/api/v1/connect/onboarding/return');
    expect(step7).toContain('/api/v1/connect/onboarding/refresh');
    expect(step7).toContain('FLY_APP_NAME');
    expect(step7).not.toContain('fly secrets set');
  });
});

describe('STRIPE-READY-BE U9 the boot check reads the same resolution', () => {
  async function bootWarnings(env: Partial<Record<Key, string | undefined>>) {
    const state = new ConnectModuleState();
    const stripe = {
      requireSecret: jest.fn(),
      assertPlatformEnabled: jest.fn(async () => undefined),
    };
    const mod = new ConnectModule(state, stripe as never);
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
    const log = jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
    try {
      await withEnv({ ...env, NODE_ENV: 'production' }, () => mod.onModuleInit());
      return { state, warnings: warn.mock.calls.map((c) => String(c[0])) };
    } finally {
      warn.mockRestore();
      log.mockRestore();
    }
  }

  it('FLY_APP_NAME set, both unset: routes on and no "unset" warning', async () => {
    const { state, warnings } = await bootWarnings({ FLY_APP_NAME: 'backend-spring-lake-3890' });
    expect(state.ready).toBe(true);
    expect(warnings.filter((w) => w.includes('STRIPE_CONNECT_'))).toEqual([]);
  });

  it('nothing set: the boot log still warns for each address', async () => {
    const { state, warnings } = await bootWarnings({});
    expect(state.ready).toBe(true);
    expect(warnings.some((w) => w.includes('STRIPE_CONNECT_REFRESH_URL'))).toBe(true);
    expect(warnings.some((w) => w.includes('STRIPE_CONNECT_RETURN_URL'))).toBe(true);
  });

  it('an http value: the boot log warns that it is refused', async () => {
    const { warnings } = await bootWarnings({
      FLY_APP_NAME: 'backend-spring-lake-3890',
      STRIPE_CONNECT_RETURN_URL:
        'http://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/return',
    });
    expect(warnings.some((w) => w.includes('STRIPE_CONNECT_RETURN_URL'))).toBe(true);
  });
});

describe('STRIPE-READY-BE order fix: no Express account without the addresses', () => {
  function coachConnect(row: typeof ROW | null) {
    const stripe = stripeFake();
    const prisma = prismaFake(row);
    const connect = new ConnectService(prisma as never, stripe as never);
    const svc = new CoachConnectService(
      prisma as never,
      connect,
      stripe as never,
      { ready: true, reason: null } as never,
      { refresh: jest.fn() } as never,
      {} as never,
    );
    return { svc, stripe, prisma, connect };
  }

  it('O1 Get paid (POST /coach/connect/onboarding-link), no account yet, addresses unresolvable: 503 and Stripe account create is never called', async () => {
    const { svc, stripe, prisma } = coachConnect(null);
    await withEnv({}, async () => {
      const err = await svc.createOnboardingLink('coach-1').catch((e) => e);
      expect(err).toMatchObject({ httpStatus: 503, stripeCode: 'configuration_missing' });
    });
    expect(stripe.createExpressAccount).not.toHaveBeenCalled();
    expect(prisma.connectAccount.create).not.toHaveBeenCalled();
    expect(stripe.createAccountLink).not.toHaveBeenCalled();
  });

  it('O2 an http address: refused before the account is created', async () => {
    const { svc, stripe } = coachConnect(null);
    await withEnv(
      {
        FLY_APP_NAME: 'backend-spring-lake-3890',
        STRIPE_CONNECT_REFRESH_URL: 'http://x.example.org/r',
      },
      async () => {
        const err = await svc.createOnboardingLink('coach-1').catch((e) => e);
        expect(err).toMatchObject({ httpStatus: 503 });
      },
    );
    expect(stripe.createExpressAccount).not.toHaveBeenCalled();
  });

  it('O3 FLY_APP_NAME set: the account is created once and the link carries the built addresses', async () => {
    const { svc, stripe } = coachConnect(null);
    await withEnv({ FLY_APP_NAME: 'backend-spring-lake-3890' }, async () => {
      const out = await svc.createOnboardingLink('coach-1');
      expect(out.url).toBe('https://connect.stripe.com/setup/e/test');
    });
    expect(stripe.createExpressAccount).toHaveBeenCalledTimes(1);
    expect(stripe.createAccountLink).toHaveBeenCalledWith(
      expect.objectContaining({
        returnUrl: 'https://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/return',
        refreshUrl: 'https://backend-spring-lake-3890.fly.dev/api/v1/connect/onboarding/refresh',
      }),
    );
  });

  it('O4 the older route (POST /v1/connect/accounts/onboarding-link) checks the addresses before it reads the account row', async () => {
    const stripe = stripeFake();
    const svc = new ConnectService(prismaFake(null) as never, stripe as never);
    await withEnv({}, async () => {
      const err = await svc.createOnboardingLink('coach-1').catch((e) => e);
      expect(err).toMatchObject({ httpStatus: 503, stripeCode: 'configuration_missing' });
    });
  });
});
