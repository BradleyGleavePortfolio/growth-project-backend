// PRIVACY-COACH-BE, point 10 (#ALM-E180): /privacy names the provider that runs our short-term
// store. The cases run the server's own code against a stand-in store that writes down each entry
// and how long it lives, so a new entry, a longer life or a name in clear turns one of them red.
import { createHash } from 'crypto';
import { readFileSync, readdirSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { ConnectPreflightService } from '../src/storefront/connect-preflight.service';
import { CheckoutIdempotencyService } from '../src/storefront/checkout-idempotency.service';
import {
  CheckoutIpRateLimiterService,
  RATE_LIMIT_SCOPES,
} from '../src/storefront/checkout-rate-limiter.service';
import { CheckoutRecoveryService } from '../src/storefront/checkout-recovery.service';
import { FoodService } from '../src/food/food.service';
import { InHouseAntiBotProvider } from '../src/talent-marketplace/anti-bot/in-house-anti-bot.provider';
import { LeadRateLimiterService } from '../src/landing-pages/lead-rate-limiter.service';
import { LoginThrottleResetService } from '../src/throttler/login-throttle-reset.service';
import {
  OauthStateService,
  RedisOauthStateStore,
} from '../src/wearables/oauth/oauth-state.service';
import { buildThrottlerOptions } from '../src/throttler/throttler.config';
import { UserThrottlerGuard } from '../src/throttler/user-throttler.guard';
import {
  CLOUD_PROVIDER_ENV,
  CLOUD_SHARED_ENV,
  connectableCloudProviders,
} from '../src/wearables/connections/cloud-availability';
import { renderTrustPage } from '../src/public-pages/trust-pages.html';
import { withTransaction } from './support/transaction-double';

type Entry = { key: string; value: string; seconds: number };

jest.mock('ioredis', () => {
  const entries = new Map<string, { key: string; value: string; seconds: number }>();
  const put = (key: string, value: string, seconds: number) =>
    entries.set(key, { key, value, seconds });
  class Store {
    connect = async () => undefined;
    on = () => this;
    get = async (key: string) => entries.get(key)?.value ?? null;
    del = async (key: string) => Number(entries.delete(key));
    exists = async (key: string) => Number(entries.has(key));
    set = async (key: string, value: string, unit: string, life: number) => {
      put(key, value, unit === 'PX' ? life / 1000 : life);
      return 'OK';
    };
    incr = async (key: string) => {
      const next = Number(entries.get(key)?.value ?? 0) + 1;
      // No life yet: only expire() gives it one.
      put(key, String(next), entries.get(key)?.seconds ?? Infinity);
      return next;
    };
    expire = async (key: string, seconds: number) =>
      put(key, entries.get(key)?.value ?? '', seconds);
    pipeline = () => {
      const done: Array<Promise<unknown>> = [];
      return {
        incr: (key: string) => done.push(this.incr(key)),
        expire: (key: string, seconds: number) => done.push(this.expire(key, seconds)),
        exec: async () => (await Promise.all(done)).map((value) => [null, value]),
      };
    };
    // The request limits' own script: one counter with a life, and a block with a life when it is full.
    call = async (
      ...[, , , hits, blocked, , life, limit, block]: [
        string,
        string,
        number,
        string,
        string,
        string,
        number,
        number,
        number,
      ]
    ) => {
      const total = await this.incr(hits);
      put(hits, String(total), life / 1000);
      if (total > limit) put(blocked, '1', block / 1000);
      return [total, life, Number(total > limit), total > limit ? block : 0];
    };
  }
  return Object.assign(Store, { default: Store, Cluster: class {}, entries });
});
const Store: { new (): never; entries: Map<string, Entry> } = jest.requireMock('ioredis');

const ROOT = join(__dirname, '..');
const read = (path: string): string => readFileSync(join(ROOT, path), 'utf8');
const HOUR = 60 * 60;
const PERSON = { ip: '203.0.113.9', id: 'made-up-account', email: 'visitor@example.com' };
const config = {
  get: (name: string) =>
    name === 'NODE_ENV'
      ? 'test'
      : /SECRET/.test(name)
        ? 'm'.repeat(64)
        : 'redis://store.example.com',
};
/** A service of ours with stand-ins for its parts, connected to the stand-in store. */
async function start<T extends object>(
  type: new (...parts: never[]) => T,
  ...parts: unknown[]
): Promise<T> {
  const service: T & { onModuleInit?: () => Promise<void> } = Reflect.construct(type, parts);
  await service.onModuleInit?.();
  return service;
}
async function written(use: () => Promise<unknown>): Promise<Entry[]> {
  Store.entries.clear();
  await use();
  return [...Store.entries.values()];
}

const limits = async () => {
  const options = await buildThrottlerOptions('redis://store.example.com');
  return start(LoginThrottleResetService, Reflect.get(options, 'storage'));
};
const db = withTransaction({
  coachPackage: { findUnique: async () => ({ coach_id: 'coach' }) },
  emailSendLog: { count: async () => 0 },
  marketplaceAbuseSignal: { findMany: async () => [], create: async () => ({}) },
  foodItem: { findMany: async () => [] },
  $queryRaw: async () => [],
});

/** Every use of the store, with what it writes for one made-up person. */
const USES: Record<string, () => Promise<unknown>> = {
  'any request, counted by account or address': async () => {
    const options = await buildThrottlerOptions('redis://store.example.com');
    const guard = await start(
      UserThrottlerGuard,
      options,
      Reflect.get(options, 'storage'),
      new Reflector(),
    );
    for (const user of [{ id: PERSON.id }, undefined]) {
      await guard.canActivate(
        Object.assign(Object.create(null), {
          getHandler: () => start,
          getClass: () => UserThrottlerGuard,
          switchToHttp: () => ({
            getRequest: () => ({ user, headers: { 'fly-client-ip': PERSON.ip } }),
            getResponse: () => ({ header: () => undefined }),
          }),
        }),
      );
    }
  },
  'a sign-up with Google or Apple': async () =>
    (await limits()).consumeOAuthCoachSignupSlot(PERSON.ip),
  'a wrong password': async () => (await limits()).recordAccountFailure(PERSON.email),
  'a wrong invite code': async () =>
    (await limits()).guardInviteCodeLookup(
      PERSON.ip,
      async () => null,
      () => true,
      PERSON.id,
    ),
  'a try to buy on the web': async () =>
    (await start(CheckoutIpRateLimiterService, config)).checkAndIncrement(PERSON.ip, {
      scope: RATE_LIMIT_SCOPES.CreateIntent,
      maxAttempts: 5,
    }),
  'can this coach take payments': async () =>
    (
      await start(
        ConnectPreflightService,
        { retrieveAccount: async () => ({ charges_enabled: true }) },
        config,
      )
    ).getReadiness('payment-account'),
  'the code we email a buyer, and a wrong try': async () => {
    const codes = await start(CheckoutRecoveryService, db, config, { send: async () => undefined });
    await codes.sendBuyerCode('link', PERSON.email, 'Made Up Visitor');
    await expect(codes.verifyBuyerCode('link', PERSON.email, 'wrong')).rejects.toThrow();
  },
  'a used payment link': async () => {
    const links = await start(CheckoutRecoveryService, db, config);
    await Reflect.get(links, 'markJtiConsumedOrThrow').call(links, 'random');
  },
  'the same payment asked for twice': async () => {
    const twice = await start(CheckoutIdempotencyService, config, { encrypt: () => 'locked' });
    await twice.checkOrStore(twice.computeHash('link', PERSON.email, 'visit'), 'payment', 'open');
  },
  'a food search': async () =>
    (await start(FoodService, db, config)).search('Chicken Breast', 10, PERSON.id),
  'a form on a coach page': async () =>
    (await start(LeadRateLimiterService, config)).checkAndIncrement('page'),
  'an answer to a job post': async () =>
    (await start(InHouseAntiBotProvider, db, config)).evaluate({
      surface: 'apply',
      ip: PERSON.ip,
      identityKey: PERSON.email,
      userAgent: 'browser',
    }),
  'the start of a watch or ring connection': async () => {
    const states = new OauthStateService(new RedisOauthStateStore(new Store()));
    await states.issue(PERSON.id, 'OURA', 'https://example.com/back');
    await states.holdPendingLink('locked');
  },
};

beforeAll(() => {
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest
    .spyOn(global, 'fetch')
    .mockImplementation(async () => new Response('{"foods":[],"products":[]}'));
});
afterAll(() => jest.restoreAllMocks());

describe('/privacy: the provider that runs our short-term store', () => {
  const page = renderTrustPage('privacy');
  const list = page.slice(page.indexOf('<h2>Service providers</h2>'));
  const names = [...list.slice(0, list.indexOf('</ul>')).matchAll(/<li>([\s\S]*?)<\/li>/g)].map(
    (m) => m[1],
  );

  it('is named right after our host, with what it does, what it gets and for how long', () => {
    expect(names[1]).toMatch(/^Fly\.io — /);
    expect(names[2]).toBe(
      'Upstash — a short-term store that limits repeated requests, keeps recent food searches and checks the code we email during a web purchase. It receives IP addresses, TGP account IDs, email addresses in a scrambled form, searched words with no name attached, and payment references. Entries expire within 25 hours of their last use.',
    );
  });

  it('and the vendor record says how its entries go', () => {
    const row = read('docs/privacy/vendor-deletion-and-backups.md')
      .split('\n')
      .filter((line) => line.startsWith('| Upstash (short-term store)'));
    expect(row).toEqual([
      expect.stringContaining(
        'Nothing to delete by hand: every entry expires, at the latest 25 hours after its last use',
      ),
    ]);
  });
});

describe('what the server writes to that store', () => {
  it('only these files open it, so no use is missing below', () => {
    const files = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
      .filter((file) =>
        /(import|require)\('ioredis'\)|from 'ioredis'/.test(read(join('src', file))),
      );
    expect(files.sort()).toEqual([
      'exercise-catalog/exercise-video-provider.service.ts', // not loaded: the next case
      'food/food.service.ts',
      'landing-pages/lead-rate-limiter.service.ts',
      'observability/health-deep.controller.ts', // asks if it is up, writes nothing
      'storefront/checkout-idempotency.service.ts',
      'storefront/checkout-rate-limiter.service.ts',
      'storefront/checkout-recovery.service.ts',
      'storefront/connect-preflight.service.ts',
      'talent-marketplace/anti-bot/in-house-anti-bot.provider.ts',
      'throttler/throttler.config.ts',
      'wearables/oauth/oauth-state.service.ts',
    ]);
    const loaders = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.module.ts'))
      .filter((file) => read(join('src', file)).includes('ExerciseVideoProviderModule'));
    expect(loaders).toEqual(['exercise-catalog/exercise-video-provider.module.ts']);
  });

  it.each([
    ['any request, counted by account or address', [], [60]],
    ['a sign-up with Google or Apple', ['IP address'], [HOUR]],
    ['a wrong password', ['email, scrambled'], [HOUR / 4]],
    ['a wrong invite code', ['IP address', 'account ID'], [HOUR]],
    ['a try to buy on the web', ['IP address'], [3700]],
    ['can this coach take payments', ['payment reference'], [60]],
    ['the code we email a buyer, and a wrong try', [], [600]],
    ['a used payment link', [], [900]],
    ['the same payment asked for twice', ['payment reference'], [24 * HOUR]],
    ['a food search', ['searched words'], [24 * HOUR]],
    ['a form on a coach page', [], [25 * HOUR]],
    ['an answer to a job post', ['email, scrambled'], [600]],
    ['the start of a watch or ring connection', ['account ID'], [600, 300]],
  ])('%s', async (use, holds, seconds) => {
    const entries = await written(USES[use]);
    const text = entries.map((entry) => `${entry.key} ${entry.value}`).join('\n');
    const scrambled = createHash('sha256').update(PERSON.email).digest('hex').slice(0, 32);
    const found = Object.entries({
      'IP address': PERSON.ip,
      'account ID': PERSON.id,
      'email, scrambled': scrambled,
      'payment reference': 'payment',
      'searched words': 'chicken breast',
    }).filter(([, trace]) => text.includes(trace));
    expect(found.map(([name]) => name)).toEqual(holds);
    expect([...new Set(entries.map((entry) => entry.seconds))]).toEqual(seconds);
    expect(text).not.toMatch(/visitor|made up|open/i);
  });

  it('every request limit lasts an hour or less', () => {
    const windows = readdirSync(join(ROOT, 'src'), { recursive: true, encoding: 'utf8' })
      .filter((file) => file.endsWith('.ts') && !file.endsWith('.spec.ts'))
      .flatMap((file) => [...read(join('src', file)).matchAll(/\bttl: *([\d_]+)/g)])
      .map((m) => Number(m[1].replace(/_/g, '')));
    expect(windows.length).toBeGreaterThan(100);
    expect(Math.max(...windows)).toBe(HOUR * 1000);
  });

  it('our own pay page never asks for the check of the same payment, so the page does not claim it', () => {
    expect(read('src/storefront/guest-checkout.service.ts')).toContain(
      'this.idempotencyCache && dto.session_id\n',
    );
    const body = read('src/storefront/pay-page.html.ts');
    expect(body).toContain('idempotency_key:key(email),buyer_token:T||undefined}');
    expect(body).not.toContain('session_id');
  });

  it('nothing about health with a person attached: no watch or ring company can be connected today', () => {
    // The day a company is declared, the health page needs a line on this store.
    const { flags, secrets } = JSON.parse(read('.github/fly-env-desired-state.json'));
    const ids = Object.values(CLOUD_PROVIDER_ENV).map(([id]) => id);
    expect(ids.map((id) => ({ ...flags, ...secrets })[id])).toEqual(ids.map(() => 'unset'));
    // Without its ID a company is not offered, whatever else is set.
    const others = [...CLOUD_SHARED_ENV, ...Object.values(CLOUD_PROVIDER_ENV).flat()];
    const env = Object.fromEntries(others.filter((n) => !ids.includes(n)).map((n) => [n, 'set']));
    expect(connectableCloudProviders(() => true, env, true)).toEqual([]);
  });
});
