/** LO lens: every answer of the sign-in service, through the REAL auth client over a fake network. Throwaway. */
import { HttpException } from '@nestjs/common';
import { ThrottlerStorageService } from '@nestjs/throttler';
import { AuthController } from '../../src/auth/auth.controller';
import { AuthService } from '../../src/auth/auth.service';
import {
  LoginThrottleResetService,
  resolveAccountFailureLimit,
} from '../../src/throttler/login-throttle-reset.service';

const cast = <T>(v: unknown): T => v as T;
const json = (status: number, body: object) => async () =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', 'x-supabase-api-version': '2024-01-01' },
  });
const page = (status: number) => async () =>
  new Response('<html>Bad gateway</html>', { status, headers: { 'content-type': 'text/html' } });
const wrong = json(400, { code: 'invalid_credentials', message: 'Invalid login credentials' });
const good = json(200, {
  access_token: 'tok',
  refresh_token: 'rt',
  expires_in: 3600,
  token_type: 'bearer',
  user: { id: 'u-1', email: 'known@example.test', aud: 'authenticated', role: 'authenticated' },
});

describe('LO lens: the sign-in service answers', () => {
  const store = new ThrottlerStorageService();
  const realFetch = global.fetch;
  let answer: () => Promise<Response> = wrong;
  let asked = 0;
  const audit = { write: jest.fn(async () => undefined) };
  beforeAll(() => {
    process.env.SUPABASE_URL = 'https://sign-in.example.test';
    process.env.SUPABASE_ANON_KEY = 'anon';
    global.fetch = cast(async () => {
      asked += 1;
      return answer();
    });
  });
  afterAll(() => {
    global.fetch = realFetch;
    store.onApplicationShutdown();
  });
  beforeEach(() => {
    asked = 0;
    audit.write.mockClear();
  });
  const limit = resolveAccountFailureLimit();
  const build = () => {
    const reset = new LoginThrottleResetService(store);
    const row = (email: string) => ({
      id: 'u-1',
      email,
      name: 'N',
      role: 'student',
      profile: null,
    });
    const prisma = {
      user: {
        findUnique: jest.fn(
          async ({ where }: { where: { email?: string; supabase_id?: string } }) =>
            where.supabase_id || where.email?.startsWith('known')
              ? row(where.email ?? 'known@example.test')
              : null,
        ),
        findFirst: jest.fn(async () => null),
      },
    };
    const auth = new AuthService(
      cast(prisma),
      cast({}),
      cast({ capture: jest.fn(), identify: jest.fn() }),
      cast(audit),
      cast({}),
      cast({}),
      reset,
    );
    const controller = new AuthController(auth, cast({}), reset);
    const req = cast<Parameters<AuthController['login']>[1]>({
      headers: { 'fly-client-ip': '198.51.100.7' },
      ip: '198.51.100.7',
    });
    const say = async (run: Promise<unknown>) => {
      try {
        await run;
        return 'ok';
      } catch (e) {
        if (!(e instanceof HttpException)) return `thrown ${(e as Error).name}`;
        const r = e.getResponse() as { message?: string; code?: string };
        return [e.getStatus(), r.code, typeof r === 'string' ? r : r.message]
          .filter(Boolean)
          .join(' ');
      }
    };
    return {
      login: (email: string) => say(controller.login({ email, password: 'pw-123456' }, req)),
      extension: (email: string) =>
        say(controller.extensionLogin({ email, password: 'pw-123456' }, req)),
    };
  };
  const WRONG = '401 Invalid email or password';
  const DOWN =
    '503 login_temporarily_unavailable Sign-in is temporarily unavailable. Please try again shortly.';
  let n = 0;
  const known = () => `known-${(n += 1)}@example.test`;
  const stranger = () => `nobody-${(n += 1)}@example.test`;

  const refused: Array<[string, () => Promise<Response>, string]> = [
    ['400 wrong password', wrong, WRONG],
    ['401', json(401, { message: 'Invalid API key' }), WRONG],
    ['403 banned', json(403, { code: 'user_banned', message: 'User is banned' }), WRONG],
    ['408', json(408, { message: 'Timeout' }), WRONG],
    ['422', json(422, { code: 'validation_failed', message: 'Unprocessable' }), WRONG],
    [
      '400 not confirmed',
      json(400, { code: 'email_not_confirmed', message: 'Email not confirmed' }),
      '401 Email not confirmed. Please check your inbox and verify your email first.',
    ],
  ];
  it.each(refused)('%s: a refusal, word for word, counted and audited', async (_n, a, words) => {
    const { login, extension } = build();
    answer = a;
    const [one, two] = [known(), stranger()];
    expect(await login(one)).toBe(words);
    expect(await login(two)).toBe(words);
    expect(await extension(two)).toBe(words);
    await new Promise((r) => setTimeout(r, 20));
    expect(audit.write).toHaveBeenCalledTimes(3);
    for (let i = 1; i < limit; i += 1) await login(one);
    const seen = asked;
    answer = good;
    expect(await login(one)).toMatch(/^429 /);
    expect(asked).toBe(seen);
  });

  const down: Array<[string, () => Promise<Response>]> = [
    ['429', json(429, { code: 'over_request_rate_limit', message: 'Request rate limit reached' })],
    ['500', json(500, { code: 'unexpected_failure', message: 'Database error' })],
    ['500 that says confirm your email', json(500, { message: 'email confirm service down' })],
    ['502 page', page(502)],
    ['503', json(503, { message: 'Down' })],
    ['504', json(504, { message: 'Timeout' })],
    ['522 page', page(522)],
    ['500 page', page(500)],
    ['200 without a session', json(200, {})],
    [
      'no answer',
      async () => {
        throw new TypeError('fetch failed');
      },
    ],
    [
      'a timeout',
      async () => {
        throw new DOMException('The operation timed out', 'TimeoutError');
      },
    ],
  ];
  it.each(down)(
    '%s: 503, the same for a known and an unknown address, not counted',
    async (_n, a) => {
      const { login, extension } = build();
      const [one, two] = [known(), stranger()];
      answer = wrong;
      for (let i = 0; i < limit - 1; i += 1) expect(await login(one)).toBe(WRONG);
      await new Promise((r) => setTimeout(r, 20));
      audit.write.mockClear();
      answer = a;
      for (let i = 0; i < 4; i += 1) {
        expect(await login(one)).toBe(DOWN);
        expect(await extension(one)).toBe(DOWN);
        expect(await login(two)).toBe(DOWN);
      }
      await new Promise((r) => setTimeout(r, 20));
      expect(audit.write).not.toHaveBeenCalled();
      // The count of before still stands: the next wrong one locks.
      answer = wrong;
      expect(await login(one)).toBe(WRONG);
      answer = good;
      expect(await login(one)).toMatch(/^429 /);
    },
  );

  it('a fault does not open the lock of an account that is locked', async () => {
    const { login } = build();
    const one = known();
    answer = wrong;
    for (let i = 0; i < limit; i += 1) await login(one);
    answer = down[1][1];
    expect(await login(one)).toMatch(/^429 /);
    answer = good;
    expect(await login(one)).toMatch(/^429 /);
  });
});
